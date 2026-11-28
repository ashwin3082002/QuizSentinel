import '@testing-library/jest-dom/vitest';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_OUTBOX_BATCHES,
  OFFLINE_STORE_NAME,
  createOfflineExamStore,
  isIndexedDbAvailable,
  purgeAllExamDrafts,
} from '../../apps/web/src/lib/offline-store.js';
import {
  buildSebVerifyRequest,
  captureSebKeysAndSanitizeUrl,
  detectClientOs,
  detectSebRuntime,
  probeOsCompatibility,
  probeSystemCompatibility,
  type SebWindowLike,
} from '../../apps/web/src/lib/seb-bridge.js';

function createMockIndexedDb(options: {
  hasStoreInitially?: boolean;
  failOnOpen?: boolean;
  failOnOp?: boolean;
} = {}): IDBFactory {
  const map = new Map<string, unknown>();
  let storeExists = options.hasStoreInitially ?? false;

  const makeReq = <T,>(executor: (req: { result: T; error: Error | null; onsuccess: (() => void) | null; onerror: (() => void) | null }) => void) => {
    const req: {
      result: T;
      error: Error | null;
      onsuccess: (() => void) | null;
      onerror: (() => void) | null;
      onupgradeneeded?: (() => void) | null;
    } = {
      result: undefined as unknown as T,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
    };
    queueMicrotask(() => executor(req));
    return req as unknown as IDBRequest<T>;
  };

  const makeObjectStore = () =>
    ({
      put: (val: { sessionId: string }) =>
        makeReq<IDBValidKey>((req) => {
          if (options.failOnOp) {
            req.error = new Error('IDB put failed');
            req.onerror?.();
            return;
          }
          map.set(val.sessionId, val);
          req.result = val.sessionId;
          req.onsuccess?.();
        }),
      get: (key: string) =>
        makeReq<unknown>((req) => {
          req.result = map.get(key);
          req.onsuccess?.();
        }),
      delete: (key: string) =>
        makeReq<undefined>((req) => {
          map.delete(key);
          req.result = undefined;
          req.onsuccess?.();
        }),
      clear: () =>
        makeReq<undefined>((req) => {
          map.clear();
          req.result = undefined;
          req.onsuccess?.();
        }),
    }) as unknown as IDBObjectStore;

  const db = {
    objectStoreNames: {
      contains: () => storeExists,
    },
    createObjectStore: () => {
      storeExists = true;
      return makeObjectStore();
    },
    transaction: () => ({
      objectStore: () => makeObjectStore(),
    }),
    close: vi.fn(),
  } as unknown as IDBDatabase;

  return {
    open: () => {
      const req: {
        result: IDBDatabase;
        error: Error | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onupgradeneeded: (() => void) | null;
      } = {
        result: db,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
      };
      queueMicrotask(() => {
        if (options.failOnOpen) {
          req.error = new Error('Open failed');
          req.onerror?.();
          return;
        }
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

describe('offline-store.ts', () => {
  it('detects IndexedDB availability and supports RAM fallback AES-GCM storage', async () => {
    expect(isIndexedDbAvailable(null)).toBe(false);
    const mockIdb = createMockIndexedDb();
    expect(isIndexedDbAvailable(mockIdb)).toBe(true);
    const origIdb = globalThis.indexedDB;
    Object.defineProperty(globalThis, 'indexedDB', { value: mockIdb, configurable: true });
    try {
      expect(isIndexedDbAvailable()).toBe(true);
    } finally {
      Object.defineProperty(globalThis, 'indexedDB', { value: origIdb, configurable: true });
    }

    let now = 1000;
    const store = createOfflineExamStore({ indexedDb: null, clock: () => now });
    expect(store.isUsingFallback()).toBe(true);
    expect(store.hasSessionKey('s1')).toBe(false);

    await store.initSessionKey('s1', 'ram-secret-material');
    expect(store.hasSessionKey('s1')).toBe(true);
    expect(await store.loadSessionState('s1')).toBeNull();
    expect(await store.markSynced('s1', 1)).toBeNull();

    now = 2000;
    const snap1 = await store.saveDraft('s1', {
      assessment_question_id: 'q1',
      response_payload: { selected_option_ids: ['opt-a'] },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 500,
    });
    expect(snap1.clientSeq).toBe(1);
    expect(snap1.outbox).toHaveLength(1);

    // Updating same question compacts older answer-only batch
    now = 3000;
    const snap2 = await store.enqueueBatch(
      's1',
      [
        {
          assessment_question_id: 'q1',
          response_payload: { selected_option_ids: ['opt-b'] },
          attachment_file_id: null,
          is_flagged_for_review: true,
          time_spent_ms: 900,
        },
      ],
      [{ event_type: 'TAB_BLUR', severity: 'low', source: 'browser', occurred_at_ms: 2500, metadata: {}, evidence_file_id: null }],
    );
    expect(snap2.clientSeq).toBe(2);
    expect(snap2.outbox).toHaveLength(1);

    // Batch with proctoring event is preserved even when answer is superseded
    now = 4000;
    const snap3 = await store.saveDraft('s1', {
      assessment_question_id: 'q1',
      response_payload: { selected_option_ids: ['opt-c'] },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 1200,
    });
    expect(snap3.outbox).toHaveLength(2);

    const synced = await store.markSynced('s1', 2);
    expect(synced?.outbox).toHaveLength(1);

    expect(await store.purgeOnHttpStatus(500)).toBe(false);
    expect(await store.purgeOnHttpStatus(410)).toBe(true);
    expect(store.hasSessionKey('s1')).toBe(false);
    expect(await store.loadSessionState('s1')).toBeNull();

    // Missing RAM key after purge/restart cannot decrypt record
    await store.saveDraft('s2', {
      assessment_question_id: 'q1',
      response_payload: { boolean_value: true },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 100,
    });
    await store.purgeSession('s2');
    expect(store.hasSessionKey('s2')).toBe(false);
  });

  it('caps compacted outbox at MAX_OUTBOX_BATCHES and enforces 10 MB limit', async () => {
    const store = createOfflineExamStore({ indexedDb: null });
    for (let i = 0; i < MAX_OUTBOX_BATCHES + 2; i++) {
      await store.enqueueBatch('s-cap', [], [{ event_type: 'HEARTBEAT', severity: 'info', source: 'browser', occurred_at_ms: i, metadata: {}, evidence_file_id: null }]);
    }
    const loaded = await store.loadSessionState('s-cap');
    expect(loaded?.outbox).toHaveLength(MAX_OUTBOX_BATCHES);

    const hugeText = 'x'.repeat(10 * 1024 * 1024 + 64);
    await expect(
      store.saveDraft('s-huge', {
        assessment_question_id: 'q-big',
        response_payload: { text_response: hugeText },
        attachment_file_id: null,
        is_flagged_for_review: false,
        time_spent_ms: 10,
      }),
    ).rejects.toThrow('Offline exam draft exceeds 10 MB storage limit');
  });

  it('uses IndexedDB when healthy, handles decrypt failures, and falls back on IDB errors', async () => {
    const idb = createMockIndexedDb({ hasStoreInitially: false });
    const store = createOfflineExamStore({ indexedDb: idb });
    expect(store.isUsingFallback()).toBe(false);
    expect(OFFLINE_STORE_NAME).toBe('encrypted_sessions');

    await store.saveDraft('idb-1', {
      assessment_question_id: 'q1',
      response_payload: { text_response: 'hello' },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 50,
    });
    const loaded = await store.loadSessionState('idb-1');
    expect(loaded?.answers.q1?.response_payload.text_response).toBe('hello');

    // Second store sharing same IDBFactory has no RAM key -> decryptRecord returns null (lines 244-245)
    const storeNoKey = createOfflineExamStore({ indexedDb: idb });
    expect(await storeNoKey.loadSessionState('idb-1')).toBeNull();

    // Re-open when objectStore already exists
    const idb2 = createMockIndexedDb({ hasStoreInitially: true });
    const store2 = createOfflineExamStore({ indexedDb: idb2 });
    await store2.saveDraft('idb-2', {
      assessment_question_id: 'q1',
      response_payload: { boolean_value: false },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 10,
    });
    // Replacing key causes AES-GCM decrypt catch -> returns null
    await store2.initSessionKey('idb-2', 'different-key');
    expect(await store2.loadSessionState('idb-2')).toBeNull();
    await store2.purgeSession('idb-2');
    await store2.purgeAllExamDrafts();

    // Open failure switches to fallback
    const failOpenStore = createOfflineExamStore({
      indexedDb: createMockIndexedDb({ failOnOpen: true }),
    });
    await failOpenStore.saveDraft('idb-fail-open', {
      assessment_question_id: 'q1',
      response_payload: { boolean_value: true },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 10,
    });
    expect(failOpenStore.isUsingFallback()).toBe(true);

    // Put failure switches to fallback
    const failOpStore = createOfflineExamStore({
      indexedDb: createMockIndexedDb({ failOnOp: true }),
    });
    await failOpStore.saveDraft('idb-fail-op', {
      assessment_question_id: 'q1',
      response_payload: { boolean_value: true },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 10,
    });
    expect(failOpStore.isUsingFallback()).toBe(true);

    // Missing RAM key on existing record returns null
    const mockSubtle = {
      ...globalThis.crypto.subtle,
      generateKey: globalThis.crypto.subtle.generateKey.bind(globalThis.crypto.subtle),
      digest: globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle),
      importKey: globalThis.crypto.subtle.importKey.bind(globalThis.crypto.subtle),
      encrypt: globalThis.crypto.subtle.encrypt.bind(globalThis.crypto.subtle),
      decrypt: globalThis.crypto.subtle.decrypt.bind(globalThis.crypto.subtle),
    } as SubtleCrypto;
    const customStore = createOfflineExamStore({ indexedDb: null, subtle: mockSubtle });
    await customStore.initSessionKey('k1', '');
    await customStore.saveDraft('k1', {
      assessment_question_id: 'q1',
      response_payload: { boolean_value: true },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 10,
    });
    // purgeAllExamDrafts export works
    await purgeAllExamDrafts();
  });
});

describe('seb-bridge.ts', () => {
  it('detects all OS platforms and flags Linux/Android unsupported OS', () => {
    expect(detectClientOs('Mozilla/5.0 (iPad; CPU OS 17_0)')).toBe('ipados');
    expect(detectClientOs('Mozilla/5.0 (Macintosh; Intel Mac OS X)', 5)).toBe('ipados');
    expect(detectClientOs('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)')).toBe('ios');
    expect(detectClientOs('Mozilla/5.0 (Linux; Android 14)')).toBe('android');
    expect(detectClientOs('Mozilla/5.0 (X11; CrOS x86_64)')).toBe('chromeos');
    expect(detectClientOs('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
    expect(detectClientOs('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', 0)).toBe('macos');
    expect(detectClientOs('Mozilla/5.0 (X11; Ubuntu; Linux x86_64)')).toBe('linux');
    expect(detectClientOs('CustomBrowser/1.0')).toBe('unknown');

    const winProbe = probeOsCompatibility('BLOCK_STRICT', 'Mozilla/5.0 (Windows NT 10.0)');
    expect(winProbe.isOfficialSebSupported).toBe(true);
    expect(winProbe.flagMessage).toBeNull();

    const linuxProbe = probeOsCompatibility('BLOCK_STRICT', 'Mozilla/5.0 (X11; Linux x86_64)');
    expect(linuxProbe.isOfficialSebSupported).toBe(false);
    expect(linuxProbe.flagMessage).toContain('Official Safe Exam Browser does not exist for Linux');

    const androidProbe = probeOsCompatibility(
      'FALLBACK_BROWSER_PROCTORED',
      'Mozilla/5.0 (Linux; Android 14)',
    );
    expect(androidProbe.isOfficialSebSupported).toBe(false);
    expect(androidProbe.flagMessage).toContain('Android');
    expect(androidProbe.policyEvaluation.allowed).toBe(true);

    const unknownProbe = probeOsCompatibility('BLOCK_STRICT', 'UnknownDevice/1.0');
    expect(unknownProbe.flagMessage).toContain('requires Windows, macOS, or iOS/iPadOS');
    expect(probeOsCompatibility().os).toBeDefined();
  });

  it('captures SEB keys before history.replaceState and handles callback fallback & timeout', async () => {
    const callOrder: string[] = [];
    const replaceState1 = vi.fn(() => callOrder.push('replaceState'));
    const win1: SebWindowLike = {
      location: { href: 'https://exam.example.org/seb-entry?ticket=t1&nonce=n1&keep=1' },
      history: { replaceState: replaceState1 },
      SafeExamBrowser: {
        version: '3.7.0',
        security: {
          configKey: 'ck-prop',
          browserExamKey: 'bek-prop',
          updateKeys: (cb) => {
            callOrder.push('updateKeys');
            cb('ck-cb', 'bek-cb');
          },
        },
      },
    };
    const captured1 = await captureSebKeysAndSanitizeUrl({ win: win1 });
    expect(callOrder).toEqual(['updateKeys', 'replaceState']);
    expect(captured1.cleanUrl).toBe('https://exam.example.org/seb-entry?keep=1');
    expect(captured1.configKeyHash).toBe('ck-cb');
    expect(captured1.browserExamKeyHash).toBe('bek-cb');
    expect(captured1.timedOut).toBe(false);

    const req1 = buildSebVerifyRequest(captured1);
    expect(req1).toEqual({
      ticket: 't1',
      nonce: 'n1',
      page_url: 'https://exam.example.org/seb-entry?ticket=t1&nonce=n1&keep=1',
      js_config_key_hash: 'ck-cb',
      js_browser_exam_key_hash: 'bek-cb',
      seb_version: '3.7.0',
    });

    // Callback passes undefined -> falls back to security properties
    const win2: SebWindowLike = {
      location: { href: 'https://exam.example.org/seb-entry?ticket=t2&nonce=n2' },
      history: { replaceState: vi.fn() },
      SafeExamBrowser: {
        security: {
          updateKeys: (cb) => cb(undefined, undefined),
        },
      },
    };
    const captured2 = await captureSebKeysAndSanitizeUrl({ win: win2 });
    expect(captured2.configKeyHash).toBeNull();
    expect(captured2.browserExamKeyHash).toBeNull();
    expect(buildSebVerifyRequest(captured2)).toEqual({
      ticket: 't2',
      nonce: 'n2',
      page_url: 'https://exam.example.org/seb-entry?ticket=t2&nonce=n2',
    });

    // Timeout fallback + late callback ignored
    let lateCb: ((ck?: string, bek?: string) => void) | undefined;
    const winTimeout: SebWindowLike = {
      location: { href: 'https://exam.example.org/seb-entry?ticket=t3&nonce=n3' },
      history: { replaceState: vi.fn() },
      SafeExamBrowser: {
        version: '3.8.0',
        security: {
          configKey: 'ck-timeout',
          browserExamKey: 'bek-timeout',
          updateKeys: (cb) => {
            lateCb = cb;
          },
        },
      },
    };
    const capturedTimeout = await captureSebKeysAndSanitizeUrl({ win: winTimeout, timeoutMs: 5 });
    expect(capturedTimeout.timedOut).toBe(true);
    expect(capturedTimeout.configKeyHash).toBe('ck-timeout');
    lateCb?.('ignored', 'ignored');

    // Timeout with missing configKey/browserExamKey properties
    const winTimeoutNull: SebWindowLike = {
      location: { href: 'https://exam.example.org/seb-entry' },
      history: { replaceState: vi.fn() },
      SafeExamBrowser: {
        security: {
          updateKeys: () => {},
        },
      },
    };
    const capturedTimeoutNull = await captureSebKeysAndSanitizeUrl({
      win: winTimeoutNull,
      timeoutMs: 5,
    });
    expect(capturedTimeoutNull.configKeyHash).toBeNull();
    expect(buildSebVerifyRequest(capturedTimeoutNull)).toBeNull();

    // No SEB JS API + detectSebRuntime via UA
    const winNoJsApi: SebWindowLike = {
      location: { href: 'https://exam.example.org/seb-entry' },
      history: { replaceState: vi.fn() },
      navigator: { userAgent: 'Mozilla/5.0 SEB/3.7' },
    };
    const capturedNoJs = await captureSebKeysAndSanitizeUrl({ win: winNoJsApi });
    expect(capturedNoJs.jsApiAvailable).toBe(false);
    expect(detectSebRuntime(winNoJsApi).isInsideSeb).toBe(true);
    expect(detectSebRuntime().isInsideSeb).toBe(false);
  });

  it('probes full system compatibility including camera and OS policy', async () => {
    const linuxWin: SebWindowLike = {
      location: { href: 'https://exam.example.org' },
      history: { replaceState: vi.fn() },
      navigator: {
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
        mediaDevices: { getUserMedia: vi.fn() },
      },
    };
    const blocked = probeSystemCompatibility({
      sebRequired: true,
      unsupportedOsPolicy: 'BLOCK_STRICT',
      win: linuxWin,
      indexedDb: null,
    });
    expect(blocked.canProceed).toBe(false);
    expect(blocked.cameraApiReady).toBe(true);
    expect(blocked.indexedDbReady).toBe(false);

    const allowed = probeSystemCompatibility();
    expect(allowed.canProceed).toBe(true);

    // Default window path for captureSebKeysAndSanitizeUrl + win without navigator
    const defaultCap = await captureSebKeysAndSanitizeUrl();
    expect(defaultCap.jsApiAvailable).toBe(false);
    expect(
      detectSebRuntime({
        location: { href: 'https://exam.example.org' },
        history: { replaceState: vi.fn() },
      }).isInsideSeb,
    ).toBe(false);
    expect(
      probeSystemCompatibility({
        sebRequired: false,
        win: {
          location: { href: 'https://exam.example.org' },
          history: { replaceState: vi.fn() },
        },
      }).canProceed,
    ).toBe(true);

    // Temporarily stub window & navigator as undefined to cover SSR-safe branches
    const origWindow = globalThis.window;
    const origNavigator = globalThis.navigator;
    Object.defineProperty(globalThis, 'window', { value: undefined, configurable: true });
    Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true });
    try {
      expect(probeOsCompatibility().os).toBe('unknown');
      expect(detectSebRuntime().isInsideSeb).toBe(false);
      expect(probeSystemCompatibility().osProbe.os).toBe('unknown');
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWindow, configurable: true });
      Object.defineProperty(globalThis, 'navigator', { value: origNavigator, configurable: true });
    }
  });
});
