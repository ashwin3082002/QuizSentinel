import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { ScanStatus } from '@quizsentinel/contracts';
import { DomainError, constantTimeEqual, generateUuidV7 } from '@quizsentinel/domain';
import type {
  CodeExecutionPort,
  CodeExecutionRequest,
  CodeTestCaseResult,
  MailMessage,
  MailerPort,
  MalwareScanResult,
  MalwareScannerPort,
  ObjectMetadata,
  ObjectStoragePort,
  RealtimeBusPort,
  RealtimeMessage,
  SafeHttpClientPort,
} from '@quizsentinel/ports';

// ---------------------------------------------------------------------------
// 1. Quarantine-First Object Storage Adapter
// ---------------------------------------------------------------------------

interface StoredObject {
  readonly key: string;
  readonly body: Uint8Array;
  readonly contentType: string;
  readonly sha256Hex: string;
}

function assertSafeObjectKey(key: string): void {
  if (
    key.length === 0 ||
    key.startsWith('/') ||
    key.includes('..') ||
    key.includes('\\')
  ) {
    throw new DomainError('INVALID_OBJECT_KEY', 400, `Unsafe object key '${key}'`);
  }
}

export function buildQuarantineObjectKey(orgId: string, fileId: string): string {
  return `orgs/${orgId}/uploads/quarantine/${fileId}`;
}

export function buildVerifiedObjectKey(orgId: string, fileId: string): string {
  return `orgs/${orgId}/uploads/verified/${fileId}`;
}

export class InMemoryOrLocalObjectStorageAdapter implements ObjectStoragePort {
  private readonly store = new Map<string, StoredObject>();
  private readonly baseUrl: string;
  private readonly signingSecret: string;

  constructor(options: { baseUrl?: string; signingSecret?: string } = {}) {
    this.baseUrl = options.baseUrl ?? 'https://storage.quizsentinel.local';
    this.signingSecret = options.signingSecret ?? randomBytes(32).toString('hex');
  }

  async putObject(params: {
    key: string;
    body: Uint8Array;
    contentType: string;
  }): Promise<ObjectMetadata> {
    assertSafeObjectKey(params.key);
    const copy = new Uint8Array(params.body);
    const sha256Hex = createHash('sha256').update(copy).digest('hex');
    this.store.set(params.key, {
      key: params.key,
      body: copy,
      contentType: params.contentType,
      sha256Hex,
    });
    return {
      key: params.key,
      byteSize: copy.byteLength,
      contentType: params.contentType,
      sha256Hex,
    };
  }

  async getObjectBytes(key: string): Promise<Uint8Array | null> {
    assertSafeObjectKey(key);
    const entry = this.store.get(key);
    return entry ? new Uint8Array(entry.body) : null;
  }

  async headObject(key: string): Promise<ObjectMetadata | null> {
    assertSafeObjectKey(key);
    const entry = this.store.get(key);
    if (!entry) {
      return null;
    }
    return {
      key: entry.key,
      byteSize: entry.body.byteLength,
      contentType: entry.contentType,
      sha256Hex: entry.sha256Hex,
    };
  }

  async deleteObject(key: string): Promise<void> {
    assertSafeObjectKey(key);
    this.store.delete(key);
  }

  async promoteQuarantinedObject(
    quarantineKey: string,
    verifiedKey: string,
  ): Promise<ObjectMetadata> {
    assertSafeObjectKey(quarantineKey);
    assertSafeObjectKey(verifiedKey);
    const entry = this.store.get(quarantineKey);
    if (!entry) {
      throw new DomainError(
        'QUARANTINE_OBJECT_NOT_FOUND',
        404,
        `Quarantined object '${quarantineKey}' does not exist`,
      );
    }
    this.store.set(verifiedKey, { ...entry, key: verifiedKey });
    this.store.delete(quarantineKey);
    return {
      key: verifiedKey,
      byteSize: entry.body.byteLength,
      contentType: entry.contentType,
      sha256Hex: entry.sha256Hex,
    };
  }

  async createPresignedPutUrl(params: {
    key: string;
    contentType: string;
    expiresInSeconds: number;
  }): Promise<string> {
    assertSafeObjectKey(params.key);
    const exp = Math.floor(Date.now() / 1000) + params.expiresInSeconds;
    const payload = `PUT:${params.key}:${params.contentType}:${exp}`;
    const sig = createHmac('sha256', this.signingSecret).update(payload).digest('hex');
    return `${this.baseUrl}/${encodeURIComponent(params.key)}?op=put&ct=${encodeURIComponent(params.contentType)}&exp=${exp}&sig=${sig}`;
  }

  async createPresignedGetUrl(params: {
    key: string;
    expiresInSeconds: number;
    downloadFilename?: string;
  }): Promise<string> {
    assertSafeObjectKey(params.key);
    const exp = Math.floor(Date.now() / 1000) + params.expiresInSeconds;
    const payload = `GET:${params.key}:${exp}`;
    const sig = createHmac('sha256', this.signingSecret).update(payload).digest('hex');
    const fnParam = params.downloadFilename
      ? `&filename=${encodeURIComponent(params.downloadFilename)}`
      : '';
    return `${this.baseUrl}/${encodeURIComponent(params.key)}?op=get&exp=${exp}${fnParam}&sig=${sig}`;
  }
}

// ---------------------------------------------------------------------------
// 2. Malware Scanner Adapter (EICAR + Active SVG/HTML Blocking)
// ---------------------------------------------------------------------------

const EICAR_SIGNATURE =
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

const BLOCKED_ACTIVE_MIME_TYPES = new Set([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
]);

export class MalwareScannerAdapter implements MalwareScannerPort {
  async scanBytes(bytes: Uint8Array, declaredMimeType: string): Promise<MalwareScanResult> {
    const normalizedMime = declaredMimeType.toLowerCase().split(';')[0]!.trim();
    if (BLOCKED_ACTIVE_MIME_TYPES.has(normalizedMime)) {
      return {
        status: 'QUARANTINED' satisfies ScanStatus,
        engine: 'quizsentinel-av',
        signatureName: 'POLICY_ACTIVE_CONTENT_MIME',
      };
    }
    const textPreview = Buffer.from(bytes).toString('utf8');
    if (textPreview.includes(EICAR_SIGNATURE)) {
      return {
        status: 'QUARANTINED' satisfies ScanStatus,
        engine: 'quizsentinel-av',
        signatureName: 'Eicar-Test-Signature',
      };
    }
    const trimmedLower = textPreview.trimStart().slice(0, 64).toLowerCase();
    if (
      trimmedLower.startsWith('<svg') ||
      trimmedLower.startsWith('<!doctype html') ||
      trimmedLower.startsWith('<html') ||
      trimmedLower.startsWith('<script')
    ) {
      return {
        status: 'QUARANTINED' satisfies ScanStatus,
        engine: 'quizsentinel-av',
        signatureName: 'POLICY_POLYGLOT_ACTIVE_CONTENT',
      };
    }
    return {
      status: 'CLEAN' satisfies ScanStatus,
      engine: 'quizsentinel-av',
    };
  }
}

// ---------------------------------------------------------------------------
// 3. Mailer Adapter (Verified-Sender Domain Pre-Flight Gate + Delivery Log)
// ---------------------------------------------------------------------------

export interface DeliveredMailRecord {
  readonly messageId: string;
  readonly message: MailMessage;
  readonly sentAtMs: number;
}

function extractSenderDomain(fromAddress: string): string {
  const angleMatch = /<([^>]+)>/.exec(fromAddress);
  const email = (angleMatch ? angleMatch[1]! : fromAddress).trim();
  const atIndex = email.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === email.length - 1) {
    throw new DomainError('INVALID_SENDER_EMAIL', 422, `Invalid sender address '${fromAddress}'`);
  }
  return email.slice(atIndex + 1).toLowerCase();
}

export class MailerAdapter implements MailerPort {
  private readonly verifiedDomains: Set<string>;
  private readonly transportConfigured: boolean;
  private readonly deliveryLog: DeliveredMailRecord[] = [];

  constructor(options: {
    verifiedSenderDomains: readonly string[];
    transportConfigured?: boolean;
  }) {
    this.verifiedDomains = new Set(options.verifiedSenderDomains.map((d) => d.toLowerCase()));
    this.transportConfigured = options.transportConfigured ?? true;
  }

  async verifyConfiguration(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.transportConfigured) {
      return { ok: false, reason: 'SMTP/Mail transport is not configured' };
    }
    if (this.verifiedDomains.size === 0) {
      return { ok: false, reason: 'No verified sender domains are configured' };
    }
    return { ok: true };
  }

  async send(message: MailMessage): Promise<{ messageId: string }> {
    if (!this.transportConfigured) {
      throw new DomainError('MAIL_TRANSPORT_UNAVAILABLE', 503, 'Mail transport is not configured');
    }
    const domain = extractSenderDomain(message.from);
    if (!this.verifiedDomains.has(domain)) {
      throw new DomainError(
        'UNVERIFIED_SENDER_DOMAIN',
        422,
        `Sender domain '${domain}' is not verified for delivery`,
      );
    }
    const messageId = generateUuidV7();
    this.deliveryLog.push({
      messageId,
      message,
      sentAtMs: Date.now(),
    });
    return { messageId };
  }

  getDeliveryLog(): readonly DeliveredMailRecord[] {
    return this.deliveryLog;
  }
}

// ---------------------------------------------------------------------------
// 4. Realtime Bus Adapter (SSE/WS Subscribers + 1s Coalesced ETag Delta Sync)
// ---------------------------------------------------------------------------

export type RealtimeListener = (message: RealtimeMessage) => void;

export interface CoalescedDeltaResponse {
  readonly status: 200 | 304;
  readonly etag: string;
  readonly latestSeq: number;
  readonly events: readonly RealtimeMessage[];
}

export class RealtimeBusAdapter implements RealtimeBusPort {
  private readonly channels = new Map<string, RealtimeMessage[]>();
  private readonly seqCounters = new Map<string, number>();
  private readonly listeners = new Map<string, Set<RealtimeListener>>();
  private readonly lastCoalescedBucket = new Map<string, { bucket: number; seq: number }>();
  private readonly mode: 'ws' | 'sse' | 'delta_sync';
  private readonly endpointBase: string;
  private readonly tokenSecret: string;
  private readonly maxBufferSize: number;

  constructor(
    options: {
      mode?: 'ws' | 'sse' | 'delta_sync';
      endpointBase?: string;
      tokenSecret?: string;
      maxBufferSize?: number;
    } = {},
  ) {
    this.mode = options.mode ?? 'sse';
    this.endpointBase = options.endpointBase ?? '/api/v1/realtime';
    this.tokenSecret = options.tokenSecret ?? randomBytes(32).toString('hex');
    this.maxBufferSize = options.maxBufferSize ?? 1000;
  }

  async issueSubscriptionCredentials(params: {
    orgId: string;
    channel: string;
    actorUserId: string;
    ttlSeconds: number;
  }): Promise<{ mode: 'ws' | 'sse' | 'delta_sync'; endpoint: string; token: string }> {
    const prefixA = `ws:org:${params.orgId}:`;
    const prefixB = `org:${params.orgId}:`;
    if (!params.channel.startsWith(prefixA) && !params.channel.startsWith(prefixB)) {
      throw new DomainError(
        'CROSS_TENANT_CHANNEL',
        403,
        `Channel '${params.channel}' is not scoped to organization '${params.orgId}'`,
      );
    }
    const exp = Math.floor(Date.now() / 1000) + params.ttlSeconds;
    const payload = Buffer.from(
      JSON.stringify({
        orgId: params.orgId,
        channel: params.channel,
        actorUserId: params.actorUserId,
        exp,
      }),
      'utf8',
    ).toString('base64url');
    const sig = createHmac('sha256', this.tokenSecret).update(payload).digest('base64url');
    return {
      mode: this.mode,
      endpoint: `${this.endpointBase}?channel=${encodeURIComponent(params.channel)}`,
      token: `${payload}.${sig}`,
    };
  }

  async publish(
    channel: string,
    eventType: string,
    payload: Record<string, unknown>,
  ): Promise<number> {
    const nextSeq = (this.seqCounters.get(channel) ?? 0) + 1;
    this.seqCounters.set(channel, nextSeq);
    const nowMs = Date.now();
    const msg: RealtimeMessage = {
      seq: nextSeq,
      channel,
      eventType,
      payload,
      timestampMs: nowMs,
    };
    const buf = this.channels.get(channel) ?? [];
    buf.push(msg);
    if (buf.length > this.maxBufferSize) {
      buf.shift();
    }
    this.channels.set(channel, buf);

    const bucket = Math.floor(nowMs / 1000);
    this.lastCoalescedBucket.set(channel, { bucket, seq: nextSeq });

    const subs = this.listeners.get(channel);
    if (subs) {
      for (const listener of subs) {
        listener(msg);
      }
    }
    return nextSeq;
  }

  async getDeltaSince(channel: string, sinceSeq: number): Promise<readonly RealtimeMessage[]> {
    const buf = this.channels.get(channel) ?? [];
    return buf.filter((msg) => msg.seq > sinceSeq);
  }

  async getCoalescedDeltaSync(
    channel: string,
    sinceSeq: number,
    ifNoneMatch?: string,
    nowMs = Date.now(),
  ): Promise<CoalescedDeltaResponse> {
    const latestSeq = this.seqCounters.get(channel) ?? 0;
    const currentBucket = Math.floor(nowMs / 1000);
    const coalesced = this.lastCoalescedBucket.get(channel);
    const digestSeq = coalesced ? coalesced.seq : latestSeq;
    const etag = `"qs-${digestSeq}-${coalesced ? coalesced.bucket : currentBucket}"`;
    if (ifNoneMatch === etag) {
      return { status: 304, etag, latestSeq, events: [] };
    }
    const events = await this.getDeltaSince(channel, sinceSeq);
    return { status: 200, etag, latestSeq, events };
  }

  subscribe(channel: string, listener: RealtimeListener): () => void {
    const subs = this.listeners.get(channel) ?? new Set<RealtimeListener>();
    subs.add(listener);
    this.listeners.set(channel, subs);
    return () => {
      subs.delete(listener);
    };
  }
}

// ---------------------------------------------------------------------------
// 5. Code Execution Adapter (Isolated Local Deterministic or Signed HTTP Runner)
// ---------------------------------------------------------------------------

export type LocalTestEvaluator = (input: {
  readonly language: string;
  readonly sourceCode: string;
  readonly stdin: string;
  readonly expectedStdout: string;
}) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export type CodeExecutionAdapterOptions =
  | {
      readonly mode: 'local';
      readonly evaluator: LocalTestEvaluator;
    }
  | {
      readonly mode: 'http';
      readonly runnerUrl: string;
      readonly serviceId: string;
      readonly serviceSecret: string;
      readonly httpClient: SafeHttpClientPort;
    };

export function signServiceRequest(
  serviceId: string,
  serviceSecret: string,
  body: string,
  timestampMs = Date.now(),
  nonce = randomBytes(16).toString('hex'),
): Record<string, string> {
  const signingPayload = `${serviceId}:${timestampMs}:${nonce}:${body}`;
  const signature = createHmac('sha256', serviceSecret).update(signingPayload).digest('hex');
  return {
    'Content-Type': 'application/json',
    'X-QS-Service-Id': serviceId,
    'X-QS-Timestamp': String(timestampMs),
    'X-QS-Nonce': nonce,
    'X-QS-Signature': signature,
  };
}

export function verifyServiceRequestSignature(params: {
  serviceSecret: string;
  serviceId: string;
  timestampHeader: string;
  nonceHeader: string;
  signatureHeader: string;
  body: string;
  nowMs?: number;
  maxSkewMs?: number;
}): boolean {
  const ts = Number.parseInt(params.timestampHeader, 10);
  const now = params.nowMs ?? Date.now();
  const maxSkew = params.maxSkewMs ?? 60_000;
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkew) {
    return false;
  }
  const signingPayload = `${params.serviceId}:${ts}:${params.nonceHeader}:${params.body}`;
  const expected = createHmac('sha256', params.serviceSecret).update(signingPayload).digest('hex');
  return constantTimeEqual(expected, params.signatureHeader);
}

export class CodeExecutionAdapter implements CodeExecutionPort {
  constructor(private readonly options: CodeExecutionAdapterOptions) {}

  async executeBatch(request: CodeExecutionRequest): Promise<{
    results: readonly CodeTestCaseResult[];
    timedOut: boolean;
  }> {
    if (!request.spec.allowed_languages.includes(request.language)) {
      throw new DomainError(
        'UNSUPPORTED_LANGUAGE',
        422,
        `Language '${request.language}' is not allowed for this question`,
      );
    }

    if (this.options.mode === 'http') {
      const body = JSON.stringify({
        language: request.language,
        source_code: request.sourceCode,
        wall_limit_ms: request.spec.wall_limit_ms,
        cpu_limit_ms: request.spec.cpu_limit_ms,
        memory_limit_mb: request.spec.memory_limit_mb,
        network_enabled: false,
        test_cases: request.spec.test_cases.map((tc) => ({
          test_id: tc.test_id,
          stdin: request.customStdin ?? tc.stdin,
          expected_stdout: tc.expected_stdout,
        })),
      });
      const headers = signServiceRequest(this.options.serviceId, this.options.serviceSecret, body);
      const response = await this.options.httpClient.request({
        url: this.options.runnerUrl,
        method: 'POST',
        headers,
        body,
        timeoutMs: request.spec.wall_limit_ms,
      });
      if (response.status >= 400) {
        throw new DomainError(
          'CODE_RUNNER_ERROR',
          502,
          `Isolated code runner returned status ${response.status}`,
        );
      }
      return JSON.parse(response.bodyText) as {
        results: readonly CodeTestCaseResult[];
        timedOut: boolean;
      };
    }

    const { evaluator } = this.options;
    const deadlineMs = request.spec.wall_limit_ms;
    const runPromise = (async () => {
      const results: CodeTestCaseResult[] = [];
      for (const tc of request.spec.test_cases) {
        const started = Date.now();
        const stdin = request.customStdin ?? tc.stdin;
        const execOut = await evaluator({
          language: request.language,
          sourceCode: request.sourceCode,
          stdin,
          expectedStdout: tc.expected_stdout,
        });
        const durationMs = Math.max(0, Date.now() - started);
        results.push({
          testId: tc.test_id,
          passed: execOut.exitCode === 0 && execOut.stdout.trim() === tc.expected_stdout.trim(),
          stdout: execOut.stdout,
          stderr: execOut.stderr,
          exitCode: execOut.exitCode,
          durationMs,
        });
      }
      return { results, timedOut: false };
    })();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<{ results: readonly CodeTestCaseResult[]; timedOut: boolean }>(
      (resolve) => {
        timer = setTimeout(() => resolve({ results: [], timedOut: true }), deadlineMs);
      },
    );
    try {
      return await Promise.race([runPromise, timeoutPromise]);
    } finally {
      clearTimeout(timer);
    }
  }
}
