import type {
  AnswerResponsePayloadSchema,
  SyncAnswerItemSchema,
  SyncProctorEventItemSchema,
} from '@quizsentinel/contracts';
import type { z } from 'zod';

export const OFFLINE_DB_NAME = 'qs_exam_runtime_v1';
export const OFFLINE_STORE_NAME = 'encrypted_sessions';
export const MAX_OUTBOX_BATCHES = 500;
export const MAX_OFFLINE_BYTES = 10 * 1024 * 1024;

export type OfflineAnswerPayload = z.infer<typeof AnswerResponsePayloadSchema>;
export type OfflineSyncAnswerItem = z.infer<typeof SyncAnswerItemSchema>;
export type OfflineSyncProctorEventItem = z.infer<typeof SyncProctorEventItemSchema>;

export interface OfflineAnswerDraft extends OfflineSyncAnswerItem {
  readonly updated_at_ms: number;
}

export interface OfflineOutboxBatch {
  readonly client_seq: number;
  readonly client_time_ms: number;
  readonly answers: readonly OfflineSyncAnswerItem[];
  readonly proctoring_events: readonly OfflineSyncProctorEventItem[];
}

export interface OfflineSessionSnapshot {
  readonly sessionId: string;
  readonly clientSeq: number;
  readonly answers: Readonly<Record<string, OfflineAnswerDraft>>;
  readonly outbox: readonly OfflineOutboxBatch[];
  readonly updatedAtMs: number;
}

export interface EncryptedSessionRecord {
  readonly sessionId: string;
  readonly ivBase64: string;
  readonly ciphertextBase64: string;
  readonly updatedAtMs: number;
}

export interface OfflineStoreOptions {
  readonly indexedDb?: IDBFactory | null;
  readonly subtle?: SubtleCrypto;
  readonly clock?: () => number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function resolveDefaultIndexedDb(): IDBFactory | null {
  return typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null;
}

export function isIndexedDbAvailable(idb: IDBFactory | null = resolveDefaultIndexedDb()): boolean {
  return idb !== null;
}

function promisifyRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openExamDatabase(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = idb.open(OFFLINE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(OFFLINE_STORE_NAME)) {
        db.createObjectStore(OFFLINE_STORE_NAME, { keyPath: 'sessionId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Compacts outbox batches by deduplicating answer items across batches (retaining
 * the latest response per assessment_question_id) and bounding batch count.
 */
function compactOutboxBatches(
  batches: readonly OfflineOutboxBatch[],
): OfflineOutboxBatch[] {
  const latestSeqByQuestion = new Map<string, number>();
  for (const batch of batches) {
    for (const ans of batch.answers) {
      latestSeqByQuestion.set(ans.assessment_question_id, batch.client_seq);
    }
  }

  const compacted: OfflineOutboxBatch[] = [];
  for (const batch of batches) {
    const keptAnswers = batch.answers.filter(
      (ans) => latestSeqByQuestion.get(ans.assessment_question_id) === batch.client_seq,
    );
    if (keptAnswers.length > 0 || batch.proctoring_events.length > 0) {
      compacted.push({
        client_seq: batch.client_seq,
        client_time_ms: batch.client_time_ms,
        answers: keptAnswers,
        proctoring_events: batch.proctoring_events,
      });
    }
  }

  if (compacted.length > MAX_OUTBOX_BATCHES) {
    return compacted.slice(compacted.length - MAX_OUTBOX_BATCHES);
  }
  return compacted;
}

export interface OfflineExamStore {
  initSessionKey(sessionId: string, secretMaterial?: string): Promise<void>;
  hasSessionKey(sessionId: string): boolean;
  saveDraft(
    sessionId: string,
    draft: OfflineSyncAnswerItem,
    proctoringEvents?: readonly OfflineSyncProctorEventItem[],
  ): Promise<OfflineSessionSnapshot>;
  enqueueBatch(
    sessionId: string,
    answers: readonly OfflineSyncAnswerItem[],
    proctoringEvents?: readonly OfflineSyncProctorEventItem[],
  ): Promise<OfflineSessionSnapshot>;
  loadSessionState(sessionId: string): Promise<OfflineSessionSnapshot | null>;
  markSynced(sessionId: string, ackSeq: number): Promise<OfflineSessionSnapshot | null>;
  purgeSession(sessionId: string): Promise<void>;
  purgeAllExamDrafts(): Promise<void>;
  purgeOnHttpStatus(status: number): Promise<boolean>;
  isUsingFallback(): boolean;
}

export function createOfflineExamStore(options: OfflineStoreOptions = {}): OfflineExamStore {
  const subtle = options.subtle ?? globalThis.crypto.subtle;
  const clock = options.clock ?? (() => Date.now());
  const idbFactory = options.indexedDb === undefined ? resolveDefaultIndexedDb() : options.indexedDb;

  // CryptoKey lives strictly in RAM; never written to IndexedDB, localStorage, or sessionStorage.
  const ramKeys = new Map<string, CryptoKey>();
  const memoryStore = new Map<string, EncryptedSessionRecord>();
  let fallbackActive = idbFactory === null;

  async function withStore<T>(
    mode: IDBTransactionMode,
    fn: (store: IDBObjectStore) => Promise<T>,
    fallbackFn: () => T,
  ): Promise<T> {
    if (idbFactory === null || fallbackActive) {
      return fallbackFn();
    }
    try {
      const db = await openExamDatabase(idbFactory);
      try {
        const tx = db.transaction(OFFLINE_STORE_NAME, mode);
        const store = tx.objectStore(OFFLINE_STORE_NAME);
        return await fn(store);
      } finally {
        db.close();
      }
    } catch {
      fallbackActive = true;
      return fallbackFn();
    }
  }

  async function initSessionKey(sessionId: string, secretMaterial?: string): Promise<void> {
    let key: CryptoKey;
    if (secretMaterial !== undefined && secretMaterial.length > 0) {
      const digest = await subtle.digest('SHA-256', textEncoder.encode(secretMaterial));
      key = await subtle.importKey(
        'raw',
        digest,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    } else {
      key = await subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    }
    ramKeys.set(sessionId, key);
  }

  async function getOrCreateKey(sessionId: string): Promise<CryptoKey> {
    const existing = ramKeys.get(sessionId);
    if (existing !== undefined) {
      return existing;
    }
    await initSessionKey(sessionId);
    return ramKeys.get(sessionId)!;
  }

  async function encryptSnapshot(snapshot: OfflineSessionSnapshot): Promise<EncryptedSessionRecord> {
    const plaintext = textEncoder.encode(JSON.stringify(snapshot));
    if (plaintext.byteLength > MAX_OFFLINE_BYTES) {
      throw new Error('Offline exam draft exceeds 10 MB storage limit');
    }
    const key = await getOrCreateKey(snapshot.sessionId);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const ciphertextBuf = await subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: textEncoder.encode(snapshot.sessionId),
      },
      key,
      plaintext,
    );
    return {
      sessionId: snapshot.sessionId,
      ivBase64: bytesToBase64(iv),
      ciphertextBase64: bytesToBase64(new Uint8Array(ciphertextBuf)),
      updatedAtMs: snapshot.updatedAtMs,
    };
  }

  async function decryptRecord(record: EncryptedSessionRecord): Promise<OfflineSessionSnapshot | null> {
    const key = ramKeys.get(record.sessionId);
    if (key === undefined) {
      return null;
    }
    try {
      const iv = base64ToBytes(record.ivBase64);
      const ciphertext = base64ToBytes(record.ciphertextBase64);
      const plaintextBuf = await subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: new Uint8Array(iv),
          additionalData: textEncoder.encode(record.sessionId),
        },
        key,
        ciphertext,
      );
      return JSON.parse(textDecoder.decode(plaintextBuf)) as OfflineSessionSnapshot;
    } catch {
      return null;
    }
  }

  async function writeRecord(record: EncryptedSessionRecord): Promise<void> {
    await withStore(
      'readwrite',
      async (store) => {
        await promisifyRequest(store.put(record));
      },
      () => {
        memoryStore.set(record.sessionId, record);
      },
    );
  }

  async function readRecord(sessionId: string): Promise<EncryptedSessionRecord | null> {
    return withStore(
      'readonly',
      async (store) => {
        const result = await promisifyRequest(store.get(sessionId) as IDBRequest<EncryptedSessionRecord | undefined>);
        return result ?? null;
      },
      () => memoryStore.get(sessionId) ?? null,
    );
  }

  async function loadSessionState(sessionId: string): Promise<OfflineSessionSnapshot | null> {
    const record = await readRecord(sessionId);
    if (record === null) {
      return null;
    }
    return decryptRecord(record);
  }

  async function enqueueBatch(
    sessionId: string,
    answers: readonly OfflineSyncAnswerItem[],
    proctoringEvents: readonly OfflineSyncProctorEventItem[] = [],
  ): Promise<OfflineSessionSnapshot> {
    const nowMs = clock();
    const existing = await loadSessionState(sessionId);
    const nextSeq = (existing?.clientSeq ?? 0) + 1;
    const nextAnswers: Record<string, OfflineAnswerDraft> = {
      ...(existing?.answers ?? {}),
    };
    for (const item of answers) {
      nextAnswers[item.assessment_question_id] = {
        ...item,
        updated_at_ms: nowMs,
      };
    }

    const nextOutbox = compactOutboxBatches([
      ...(existing?.outbox ?? []),
      {
        client_seq: nextSeq,
        client_time_ms: nowMs,
        answers,
        proctoring_events: proctoringEvents,
      },
    ]);

    const snapshot: OfflineSessionSnapshot = {
      sessionId,
      clientSeq: nextSeq,
      answers: nextAnswers,
      outbox: nextOutbox,
      updatedAtMs: nowMs,
    };

    const encrypted = await encryptSnapshot(snapshot);
    await writeRecord(encrypted);
    return snapshot;
  }

  async function saveDraft(
    sessionId: string,
    draft: OfflineSyncAnswerItem,
    proctoringEvents: readonly OfflineSyncProctorEventItem[] = [],
  ): Promise<OfflineSessionSnapshot> {
    return enqueueBatch(sessionId, [draft], proctoringEvents);
  }

  async function markSynced(sessionId: string, ackSeq: number): Promise<OfflineSessionSnapshot | null> {
    const existing = await loadSessionState(sessionId);
    if (existing === null) {
      return null;
    }
    const nowMs = clock();
    const updated: OfflineSessionSnapshot = {
      ...existing,
      outbox: existing.outbox.filter((batch) => batch.client_seq > ackSeq),
      updatedAtMs: nowMs,
    };
    const encrypted = await encryptSnapshot(updated);
    await writeRecord(encrypted);
    return updated;
  }

  async function purgeSession(sessionId: string): Promise<void> {
    ramKeys.delete(sessionId);
    memoryStore.delete(sessionId);
    await withStore(
      'readwrite',
      async (store) => {
        await promisifyRequest(store.delete(sessionId));
      },
      () => undefined,
    );
  }

  async function purgeAllExamDrafts(): Promise<void> {
    ramKeys.clear();
    memoryStore.clear();
    await withStore(
      'readwrite',
      async (store) => {
        await promisifyRequest(store.clear());
      },
      () => undefined,
    );
  }

  async function purgeOnHttpStatus(status: number): Promise<boolean> {
    if (status === 410) {
      await purgeAllExamDrafts();
      return true;
    }
    return false;
  }

  return {
    initSessionKey,
    hasSessionKey: (sessionId: string) => ramKeys.has(sessionId),
    saveDraft,
    enqueueBatch,
    loadSessionState,
    markSynced,
    purgeSession,
    purgeAllExamDrafts,
    purgeOnHttpStatus,
    isUsingFallback: () => fallbackActive,
  };
}

export const defaultOfflineExamStore = createOfflineExamStore();

export async function purgeAllExamDrafts(): Promise<void> {
  await defaultOfflineExamStore.purgeAllExamDrafts();
}
