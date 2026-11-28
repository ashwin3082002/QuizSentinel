import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type {
  ProctoringAction,
  ProctoringSeverity,
  SebUnsupportedOsPolicy,
  SebVerifyRequest,
} from '@quizsentinel/contracts';
import type { SebConfigTemplate } from '@quizsentinel/ports';
import { DomainError } from './errors.js';

export type SebOsPlatform =
  | 'windows'
  | 'macos'
  | 'ios'
  | 'ipados'
  | 'linux'
  | 'android'
  | 'chromeos'
  | 'unknown';

export type SebOsPolicyEvaluation =
  | { readonly allowed: true; readonly status: 'supported' }
  | {
      readonly allowed: true;
      readonly status: 'bypassed_policy_override';
      readonly auditEvent: 'SEB_BYPASSED_POLICY_OVERRIDE';
    }
  | {
      readonly allowed: false;
      readonly status: 'blocked';
      readonly reason: 'UNSUPPORTED_OS_FOR_SEB' | 'LAB_DEVICE_REQUIRED';
    };

const SUPPORTED_SEB_OS = new Set<SebOsPlatform>(['windows', 'macos', 'ios', 'ipados']);

export function evaluateSebOsPolicy(
  os: SebOsPlatform,
  policy: SebUnsupportedOsPolicy,
): SebOsPolicyEvaluation {
  if (SUPPORTED_SEB_OS.has(os)) {
    return { allowed: true, status: 'supported' };
  }
  if (policy === 'FALLBACK_BROWSER_PROCTORED') {
    return {
      allowed: true,
      status: 'bypassed_policy_override',
      auditEvent: 'SEB_BYPASSED_POLICY_OVERRIDE',
    };
  }
  return {
    allowed: false,
    status: 'blocked',
    reason: policy === 'LAB_DEVICE_REQUIRED' ? 'LAB_DEVICE_REQUIRED' : 'UNSUPPORTED_OS_FOR_SEB',
  };
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareSebKeys(a: string, b: string): number {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la !== lb) {
    return la < lb ? -1 : 1;
  }
  return a < b ? -1 : 1;
}

function canonicalizeSebValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeSebValue(item));
  }
  if (isPlainObject(value)) {
    const sortedKeys = Object.keys(value)
      .filter((k) => k !== 'originatorVersion')
      .sort(compareSebKeys);
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const child = canonicalizeSebValue(value[key]);
      if (isPlainObject(child) && Object.keys(child).length === 0) {
        continue;
      }
      if (child !== undefined) {
        out[key] = child;
      }
    }
    return out;
  }
  return value;
}

/**
 * Canonicalizes a SEB config object per the official SEB-JSON specification:
 * strips originatorVersion, drops empty dicts, sorts keys culture-invariantly case-insensitively,
 * and serializes as compact UTF-8 JSON without escaping '/'.
 */
export function canonicalizeSebJson(configObj: Record<string, unknown>): string {
  const canonical = canonicalizeSebValue(configObj);
  return JSON.stringify(canonical);
}

export function computeSebConfigKey(configObj: Record<string, unknown>): string {
  const json = canonicalizeSebJson(configObj);
  return bytesToHex(sha256(utf8ToBytes(json)));
}

export type PlistValue =
  | boolean
  | number
  | string
  | readonly PlistValue[]
  | { readonly [key: string]: PlistValue };

export function serializePlistValue(value: PlistValue, indent: string): string {
  if (typeof value === 'boolean') {
    return `${indent}${value ? '<true/>' : '<false/>'}`;
  }
  if (typeof value === 'number') {
    return `${indent}<integer>${Math.trunc(value)}</integer>`;
  }
  if (typeof value === 'string') {
    return `${indent}<string>${escapeXml(value)}</string>`;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return `${indent}<array/>`;
    }
    const items = value.map((item) => serializePlistValue(item, `${indent}  `)).join('\n');
    return `${indent}<array>\n${items}\n${indent}</array>`;
  }
  const entries = Object.entries(value as Record<string, PlistValue>);
  if (entries.length === 0) {
    return `${indent}<dict/>`;
  }
  const lines = entries.map(
    ([k, v]) => `${indent}  <key>${escapeXml(k)}</key>\n${serializePlistValue(v, `${indent}  `)}`,
  );
  return `${indent}<dict>\n${lines.join('\n')}\n${indent}</dict>`;
}

export interface GenerateSebPlistInput {
  readonly startUrl: string;
  readonly template: SebConfigTemplate;
}

export function generateSebPlistXml(input: GenerateSebPlistInput): {
  readonly xml: string;
  readonly configKeyHash: string;
} {
  const { startUrl, template } = input;
  const dict: Record<string, PlistValue> = {
    allowAudioCapture: template.allow_audio_capture,
    allowDisplayBuiltin: template.allow_display_builtin,
    allowQuit: template.allow_quit,
    allowVideoCapture: template.allow_video_capture,
    allowedDisplaysMaxNumber: template.allowed_displays_max_number,
    browserWindowWebView: 3,
    enableURLFilter: template.enable_url_filter,
    examSessionClearCookiesOnEnd: true,
    sebConfigPurpose: 0,
    sendBrowserExamKey: true,
    startURL: startUrl,
  };

  if (template.quit_url !== undefined) {
    dict['quitURL'] = template.quit_url;
  }
  if (template.hashed_quit_password !== undefined) {
    dict['hashedQuitPassword'] = template.hashed_quit_password;
  }
  if (template.url_filter_rules.length > 0) {
    dict['URLFilterRules'] = template.url_filter_rules.map((pattern) => ({
      action: 1,
      active: true,
      expression: pattern,
      regex: false,
    }));
  }

  const configKeyHash = computeSebConfigKey(dict);
  const body = serializePlistValue(dict, '  ');
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    body,
    '</plist>',
  ].join('\n');

  return { xml, configKeyHash };
}

export function stripUrlFragment(url: string): string {
  const hashIndex = url.indexOf('#');
  return hashIndex >= 0 ? url.slice(0, hashIndex) : url;
}

export function computeSebRequestHash(pageUrl: string, keyHex: string): string {
  const normalizedUrl = stripUrlFragment(pageUrl);
  return bytesToHex(sha256(utf8ToBytes(`${normalizedUrl}${keyHex}`)));
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bytesA = utf8ToBytes(a);
  const bytesB = utf8ToBytes(b);
  if (bytesA.length !== bytesB.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

export interface VerifySebRequestInput {
  readonly request: SebVerifyRequest;
  readonly expectedConfigKeyHash: string;
  readonly expectedTicket: string;
  readonly expectedNonce: string;
  readonly headerConfigKeyHash?: string;
  readonly headerBekHash?: string;
  readonly headerRequestUrl?: string;
  readonly allowedBekHashes?: readonly string[];
  readonly validationMode: 'dynamic_ck' | 'static_ck_bek';
}

function matchesBekAllowlist(
  bekHash: string,
  url: string,
  allowlist: readonly string[],
): boolean {
  const normalized = bekHash.toLowerCase();
  return allowlist.some((allowedKey) =>
    constantTimeEqual(normalized, computeSebRequestHash(url, allowedKey)),
  );
}

export function verifySebRequest(input: VerifySebRequestInput): {
  readonly verified: boolean;
  readonly reason?: string;
} {
  const { request, expectedConfigKeyHash, expectedTicket, expectedNonce } = input;
  if (!constantTimeEqual(request.ticket, expectedTicket)) {
    return { verified: false, reason: 'INVALID_LAUNCH_TICKET' };
  }
  if (!constantTimeEqual(request.nonce, expectedNonce)) {
    return { verified: false, reason: 'INVALID_CHALLENGE_NONCE' };
  }

  const jsCk = request.js_config_key_hash;
  const hdrCk = input.headerConfigKeyHash;

  if (jsCk === undefined && hdrCk === undefined) {
    return { verified: false, reason: 'MISSING_SEB_CONFIG_KEY_HASH' };
  }
  if (jsCk !== undefined) {
    const expectedJsCkHash = computeSebRequestHash(request.page_url, expectedConfigKeyHash);
    if (!constantTimeEqual(jsCk.toLowerCase(), expectedJsCkHash)) {
      return { verified: false, reason: 'JS_CONFIG_KEY_MISMATCH' };
    }
  }
  if (hdrCk !== undefined) {
    if (!input.headerRequestUrl) {
      return { verified: false, reason: 'MISSING_HEADER_REQUEST_URL' };
    }
    const expectedHdrCkHash = computeSebRequestHash(input.headerRequestUrl, expectedConfigKeyHash);
    if (!constantTimeEqual(hdrCk.toLowerCase(), expectedHdrCkHash)) {
      return { verified: false, reason: 'HEADER_CONFIG_KEY_MISMATCH' };
    }
  }

  if (input.validationMode === 'static_ck_bek') {
    const jsBek = request.js_browser_exam_key_hash;
    const hdrBek = input.headerBekHash;
    const allowlist = input.allowedBekHashes ?? [];
    if ((jsBek === undefined && hdrBek === undefined) || allowlist.length === 0) {
      return { verified: false, reason: 'MISSING_BEK_OR_ALLOWLIST' };
    }
    if (jsBek !== undefined && !matchesBekAllowlist(jsBek, request.page_url, allowlist)) {
      return { verified: false, reason: 'BEK_ALLOWLIST_MISMATCH' };
    }
    if (hdrBek !== undefined) {
      if (!input.headerRequestUrl) {
        return { verified: false, reason: 'MISSING_HEADER_REQUEST_URL' };
      }
      if (!matchesBekAllowlist(hdrBek, input.headerRequestUrl, allowlist)) {
        return { verified: false, reason: 'BEK_ALLOWLIST_MISMATCH' };
      }
    }
  }

  return { verified: true };
}

export interface ProctoringRule {
  readonly event_type: string;
  readonly threshold_count: number;
  readonly time_window_sec: number;
  readonly severity: ProctoringSeverity;
  readonly action: ProctoringAction;
}

export interface ProctoringEventSample {
  readonly eventType: string;
  readonly occurredAtMs: number;
}

export interface TriggeredProctoringAction {
  readonly eventType: string;
  readonly action: ProctoringAction;
  readonly severity: ProctoringSeverity;
  readonly countInWindow: number;
}

const ALLOWED_PROCTORING_ACTIONS = new Set<string>([
  'LOG_ONLY',
  'CANDIDATE_WARNING',
  'FLAG_FOR_REVIEW',
  'PAUSE_FOR_PROCTOR_UNLOCK',
]);

/**
 * Evaluates advisory proctoring rules over telemetry events.
 * Explicitly enforces VETO-05: AUTO_FAIL and AUTO_ZERO_SCORE are prohibited.
 */
export function evaluateProctoringPolicy(
  rules: readonly ProctoringRule[],
  events: readonly ProctoringEventSample[],
): TriggeredProctoringAction[] {
  const triggered: TriggeredProctoringAction[] = [];

  for (const rule of rules) {
    if (!ALLOWED_PROCTORING_ACTIONS.has(rule.action)) {
      throw new DomainError(
        'PROHIBITED_PROCTORING_ACTION',
        422,
        `Proctoring action '${String(rule.action)}' is prohibited; human review is mandatory`,
      );
    }
    const matching = events
      .filter((e) => e.eventType === rule.event_type)
      .sort((a, b) => a.occurredAtMs - b.occurredAtMs);
    if (matching.length === 0) {
      continue;
    }
    const latestTs = matching[matching.length - 1]!.occurredAtMs;
    const windowStart = latestTs - rule.time_window_sec * 1000;
    const countInWindow = matching.filter((e) => e.occurredAtMs >= windowStart).length;
    if (countInWindow >= rule.threshold_count) {
      triggered.push({
        eventType: rule.event_type,
        action: rule.action,
        severity: rule.severity,
        countInWindow,
      });
    }
  }

  return triggered;
}

export const GENESIS_HASH_HEX = '0'.repeat(64);

export interface HashChainEntryInput {
  readonly prevHash: string;
  readonly seq: number;
  readonly eventType: string;
  readonly occurredAtUtc: string;
  readonly payload: Record<string, unknown>;
  readonly evidenceSha256?: string;
}

export function computeHashChainEntry(input: HashChainEntryInput): string {
  const canonicalPayload = canonicalizeSebJson(input.payload);
  const material = `${input.prevHash}|${input.seq}|${input.eventType}|${input.occurredAtUtc}|${canonicalPayload}|${input.evidenceSha256 ?? ''}`;
  return bytesToHex(sha256(utf8ToBytes(material)));
}

export interface VerifiableHashChainEntry extends HashChainEntryInput {
  readonly entryHash: string;
}

export function verifyHashChain(entries: readonly VerifiableHashChainEntry[]): boolean {
  let expectedPrevHash = GENESIS_HASH_HEX;
  for (const entry of entries) {
    if (entry.prevHash !== expectedPrevHash) {
      return false;
    }
    const recomputed = computeHashChainEntry(entry);
    if (!constantTimeEqual(recomputed, entry.entryHash)) {
      return false;
    }
    expectedPrevHash = entry.entryHash;
  }
  return true;
}
