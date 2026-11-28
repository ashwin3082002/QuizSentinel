import type { SebUnsupportedOsPolicy, SebVerifyRequest } from '@quizsentinel/contracts';
import {
  evaluateSebOsPolicy,
  type SebOsPlatform,
  type SebOsPolicyEvaluation,
} from '@quizsentinel/domain';
import { isIndexedDbAvailable } from './offline-store.js';

export interface SafeExamBrowserSecurityApi {
  readonly configKey?: string;
  readonly browserExamKey?: string;
  readonly updateKeys?: (callback: (configKey?: string, browserExamKey?: string) => void) => void;
}

export interface SafeExamBrowserGlobal {
  readonly version?: string;
  readonly security?: SafeExamBrowserSecurityApi;
}

export interface SebWindowLike {
  readonly SafeExamBrowser?: SafeExamBrowserGlobal;
  readonly location: { readonly href: string };
  readonly history: {
    replaceState(data: unknown, unused: string, url?: string | URL | null): void;
  };
  readonly navigator?: {
    readonly userAgent?: string;
    readonly maxTouchPoints?: number;
    readonly mediaDevices?: {
      readonly getUserMedia?: unknown;
    };
  };
}

export interface SebOsCompatibilityProbe {
  readonly os: SebOsPlatform;
  readonly isOfficialSebSupported: boolean;
  readonly policyEvaluation: SebOsPolicyEvaluation;
  readonly flagMessage: string | null;
}

export interface SebRuntimeProbe {
  readonly isInsideSeb: boolean;
  readonly hasJsApi: boolean;
  readonly sebVersion: string | null;
}

export interface SebCapturedKeys {
  readonly pageUrl: string;
  readonly cleanUrl: string;
  readonly ticket: string | null;
  readonly nonce: string | null;
  readonly configKeyHash: string | null;
  readonly browserExamKeyHash: string | null;
  readonly sebVersion: string | null;
  readonly jsApiAvailable: boolean;
  readonly timedOut: boolean;
}

export interface CaptureSebKeysOptions {
  readonly timeoutMs?: number;
  readonly win?: SebWindowLike;
}

export interface SystemCompatibilityProbe {
  readonly osProbe: SebOsCompatibilityProbe;
  readonly sebRuntime: SebRuntimeProbe;
  readonly indexedDbReady: boolean;
  readonly webCryptoReady: boolean;
  readonly cameraApiReady: boolean;
  readonly canProceed: boolean;
}

const DEFAULT_SEB_TIMEOUT_MS = 3000;

export function detectClientOs(userAgent: string, maxTouchPoints = 0): SebOsPlatform {
  const ua = userAgent.toLowerCase();
  if (ua.includes('ipad') || (ua.includes('macintosh') && maxTouchPoints > 1)) {
    return 'ipados';
  }
  if (ua.includes('iphone') || ua.includes('ipod')) {
    return 'ios';
  }
  if (ua.includes('android')) {
    return 'android';
  }
  if (ua.includes('cros')) {
    return 'chromeos';
  }
  if (ua.includes('windows') || ua.includes('win64') || ua.includes('win32')) {
    return 'windows';
  }
  if (ua.includes('macintosh') || ua.includes('mac os')) {
    return 'macos';
  }
  if (ua.includes('linux') || ua.includes('x11')) {
    return 'linux';
  }
  return 'unknown';
}

export function probeOsCompatibility(
  policy: SebUnsupportedOsPolicy = 'BLOCK_STRICT',
  userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '',
  maxTouchPoints = typeof navigator !== 'undefined' ? (navigator.maxTouchPoints ?? 0) : 0,
): SebOsCompatibilityProbe {
  const os = detectClientOs(userAgent, maxTouchPoints);
  const policyEvaluation = evaluateSebOsPolicy(os, policy);
  const isOfficialSebSupported = policyEvaluation.status === 'supported';

  let flagMessage: string | null = null;
  if (!isOfficialSebSupported) {
    if (os === 'linux' || os === 'android') {
      flagMessage = `Unsupported OS (${os}): Official Safe Exam Browser does not exist for ${os === 'linux' ? 'Linux' : 'Android'}.`;
    } else {
      flagMessage = `Unsupported OS (${os}): Safe Exam Browser requires Windows, macOS, or iOS/iPadOS.`;
    }
  }

  return {
    os,
    isOfficialSebSupported,
    policyEvaluation,
    flagMessage,
  };
}

export function detectSebRuntime(win?: SebWindowLike): SebRuntimeProbe {
  const target = win ?? (typeof window !== 'undefined' ? (window as unknown as SebWindowLike) : undefined);
  const seb = target?.SafeExamBrowser;
  const ua = target?.navigator?.userAgent ?? '';
  const hasJsApi = Boolean(seb?.security?.updateKeys);
  const isInsideSeb = hasJsApi || /\bSEB\b|SafeExamBrowser/i.test(ua);

  return {
    isInsideSeb,
    hasJsApi,
    sebVersion: seb?.version ?? null,
  };
}

function stripSensitiveQueryParams(rawUrl: string): {
  readonly cleanUrl: string;
  readonly ticket: string | null;
  readonly nonce: string | null;
} {
  const parsed = new URL(rawUrl);
  const ticket = parsed.searchParams.get('ticket');
  const nonce = parsed.searchParams.get('nonce');
  parsed.searchParams.delete('ticket');
  parsed.searchParams.delete('nonce');
  return {
    cleanUrl: parsed.toString(),
    ticket,
    nonce,
  };
}

/**
 * Dual SEB JS API wrapper (FIX-2B):
 * 1. Captures window.location.href BEFORE mutating history.
 * 2. Calls SafeExamBrowser.security.updateKeys(cb) with a 3s timeout fallback.
 * 3. Reads configKey, browserExamKey, and version.
 * 4. Strips ticket/nonce via history.replaceState AFTER key capture.
 */
export async function captureSebKeysAndSanitizeUrl(
  options: CaptureSebKeysOptions = {},
): Promise<SebCapturedKeys> {
  const win = options.win ?? (window as unknown as SebWindowLike);
  const timeoutMs = options.timeoutMs ?? DEFAULT_SEB_TIMEOUT_MS;
  const pageUrl = win.location.href;
  const { cleanUrl, ticket, nonce } = stripSensitiveQueryParams(pageUrl);

  const seb = win.SafeExamBrowser;
  const security = seb?.security;
  const sebVersion = seb?.version ?? null;

  let configKeyHash: string | null = null;
  let browserExamKeyHash: string | null = null;
  let timedOut = false;
  const jsApiAvailable = typeof security?.updateKeys === 'function';

  if (jsApiAvailable) {
    await new Promise<void>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        timedOut = true;
        resolve();
      }, timeoutMs);

      security.updateKeys!((cbConfigKey?: string, cbBek?: string) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          configKeyHash = cbConfigKey ?? security.configKey ?? null;
          browserExamKeyHash = cbBek ?? security.browserExamKey ?? null;
          resolve();
        }
      });
    });

    if (timedOut) {
      configKeyHash = security.configKey ?? null;
      browserExamKeyHash = security.browserExamKey ?? null;
    }
  }

  // Strip launch ticket and challenge nonce from browser history only AFTER SEB key capture (FIX-2B).
  win.history.replaceState(null, '', cleanUrl);

  return {
    pageUrl,
    cleanUrl,
    ticket,
    nonce,
    configKeyHash,
    browserExamKeyHash,
    sebVersion,
    jsApiAvailable,
    timedOut,
  };
}

export function buildSebVerifyRequest(captured: SebCapturedKeys): SebVerifyRequest | null {
  if (!captured.ticket || !captured.nonce) {
    return null;
  }
  const req: SebVerifyRequest = {
    ticket: captured.ticket,
    nonce: captured.nonce,
    page_url: captured.pageUrl,
  };
  if (captured.configKeyHash !== null) {
    req.js_config_key_hash = captured.configKeyHash;
  }
  if (captured.browserExamKeyHash !== null) {
    req.js_browser_exam_key_hash = captured.browserExamKeyHash;
  }
  if (captured.sebVersion !== null) {
    req.seb_version = captured.sebVersion;
  }
  return req;
}

export function probeSystemCompatibility(options: {
  readonly sebRequired: boolean;
  readonly unsupportedOsPolicy?: SebUnsupportedOsPolicy;
  readonly win?: SebWindowLike;
  readonly indexedDb?: IDBFactory | null;
} = { sebRequired: false }): SystemCompatibilityProbe {
  const win = options.win ?? (typeof window !== 'undefined' ? (window as unknown as SebWindowLike) : undefined);
  const ua = win?.navigator?.userAgent ?? '';
  const maxTouch = win?.navigator?.maxTouchPoints ?? 0;

  const osProbe = probeOsCompatibility(
    options.unsupportedOsPolicy ?? 'BLOCK_STRICT',
    ua,
    maxTouch,
  );
  const sebRuntime = detectSebRuntime(win);
  const indexedDbReady = isIndexedDbAvailable(options.indexedDb);
  const webCryptoReady = typeof globalThis.crypto?.subtle !== 'undefined';
  const cameraApiReady = typeof win?.navigator?.mediaDevices?.getUserMedia === 'function';

  const canProceed =
    webCryptoReady &&
    (!options.sebRequired || osProbe.policyEvaluation.allowed);

  return {
    osProbe,
    sebRuntime,
    indexedDbReady,
    webCryptoReady,
    cameraApiReady,
    canProceed,
  };
}
