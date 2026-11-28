import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '@quizsentinel/domain';
import type { CodeExecutionRequest, SafeHttpClientPort } from '@quizsentinel/ports';
import {
  CodeExecutionAdapter,
  InMemoryOrLocalObjectStorageAdapter,
  MailerAdapter,
  MalwareScannerAdapter,
  RealtimeBusAdapter,
  buildQuarantineObjectKey,
  buildVerifiedObjectKey,
  signServiceRequest,
  verifyServiceRequestSignature,
} from '@quizsentinel/adapters';

const ORG_ID = '01957d10-1000-7000-8000-000000000001';
const FILE_ID = '01957d10-1000-7000-8000-000000000002';

describe('InMemoryOrLocalObjectStorageAdapter', () => {
  it('stores, heads, promotes quarantined objects, generates presigned URLs, and rejects unsafe keys', async () => {
    const qKey = buildQuarantineObjectKey(ORG_ID, FILE_ID);
    const vKey = buildVerifiedObjectKey(ORG_ID, FILE_ID);
    expect(qKey).toBe(`orgs/${ORG_ID}/uploads/quarantine/${FILE_ID}`);
    expect(vKey).toBe(`orgs/${ORG_ID}/uploads/verified/${FILE_ID}`);

    const defaultStorage = new InMemoryOrLocalObjectStorageAdapter();
    expect(await defaultStorage.getObjectBytes(qKey)).toBeNull();
    expect(await defaultStorage.headObject(qKey)).toBeNull();

    const storage = new InMemoryOrLocalObjectStorageAdapter({
      baseUrl: 'https://cdn.example.edu',
      signingSecret: 'secret-key-123',
    });

    const bytes = new TextEncoder().encode('hello world');
    const meta = await storage.putObject({ key: qKey, body: bytes, contentType: 'text/plain' });
    expect(meta.byteSize).toBe(11);
    expect(meta.sha256Hex).toMatch(/^[0-9a-f]{64}$/);
    expect(await storage.headObject(qKey)).toEqual(meta);
    expect(new TextDecoder().decode((await storage.getObjectBytes(qKey))!)).toBe('hello world');

    // Promote quarantine -> verified
    const promoted = await storage.promoteQuarantinedObject(qKey, vKey);
    expect(promoted.key).toBe(vKey);
    expect(await storage.headObject(qKey)).toBeNull();
    expect(await storage.headObject(vKey)).toEqual(promoted);

    await expect(storage.promoteQuarantinedObject(qKey, vKey)).rejects.toThrow(DomainError);

    const putUrl = await storage.createPresignedPutUrl({
      key: qKey,
      contentType: 'application/pdf',
      expiresInSeconds: 300,
    });
    expect(putUrl).toContain('op=put');

    const getUrl = await storage.createPresignedGetUrl({
      key: vKey,
      expiresInSeconds: 300,
      downloadFilename: 'report.pdf',
    });
    expect(getUrl).toContain('filename=report.pdf');

    const getUrlNoName = await storage.createPresignedGetUrl({
      key: vKey,
      expiresInSeconds: 300,
    });
    expect(getUrlNoName).not.toContain('filename=');

    await storage.deleteObject(vKey);
    expect(await storage.headObject(vKey)).toBeNull();

    // Unsafe object keys
    await expect(storage.headObject('')).rejects.toThrow(DomainError);
    await expect(storage.headObject('/etc/passwd')).rejects.toThrow(DomainError);
    await expect(storage.headObject('orgs/../secret')).rejects.toThrow(DomainError);
    await expect(storage.headObject('orgs\\secret')).rejects.toThrow(DomainError);
  });
});

describe('MalwareScannerAdapter', () => {
  it('quarantines active MIME types, EICAR signatures, and polyglot SVG/HTML/script payloads', async () => {
    const scanner = new MalwareScannerAdapter();
    const enc = (s: string) => new TextEncoder().encode(s);

    expect(await scanner.scanBytes(enc('<svg/>'), 'image/svg+xml; charset=utf-8')).toMatchObject({
      status: 'QUARANTINED',
      signatureName: 'POLICY_ACTIVE_CONTENT_MIME',
    });
    expect(await scanner.scanBytes(enc('<html></html>'), 'text/html')).toMatchObject({
      status: 'QUARANTINED',
      signatureName: 'POLICY_ACTIVE_CONTENT_MIME',
    });

    const eicar = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';
    expect(await scanner.scanBytes(enc(eicar), 'application/octet-stream')).toMatchObject({
      status: 'QUARANTINED',
      signatureName: 'Eicar-Test-Signature',
    });

    for (const polyglot of [
      '  <svg onload="alert(1)">',
      '<!DOCTYPE html><html>',
      '<html><body>hi</body></html>',
      '<script>alert(1)</script>',
    ]) {
      expect(await scanner.scanBytes(enc(polyglot), 'text/plain')).toMatchObject({
        status: 'QUARANTINED',
        signatureName: 'POLICY_POLYGLOT_ACTIVE_CONTENT',
      });
    }

    expect(await scanner.scanBytes(enc('%PDF-1.7 clean document'), 'application/pdf')).toEqual({
      status: 'CLEAN',
      engine: 'quizsentinel-av',
    });
  });
});

describe('MailerAdapter', () => {
  it('verifies transport/domain configuration, blocks unverified senders, and logs delivered emails', async () => {
    const unconfigured = new MailerAdapter({
      verifiedSenderDomains: ['acme.edu'],
      transportConfigured: false,
    });
    expect(await unconfigured.verifyConfiguration()).toEqual({
      ok: false,
      reason: 'SMTP/Mail transport is not configured',
    });
    await expect(
      unconfigured.send({
        to: 'a@b.com',
        from: 'noreply@acme.edu',
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
      }),
    ).rejects.toThrow(DomainError);

    const noDomains = new MailerAdapter({ verifiedSenderDomains: [] });
    expect(await noDomains.verifyConfiguration()).toEqual({
      ok: false,
      reason: 'No verified sender domains are configured',
    });

    const mailer = new MailerAdapter({ verifiedSenderDomains: ['Acme.EDU'] });
    expect(await mailer.verifyConfiguration()).toEqual({ ok: true });

    await expect(
      mailer.send({
        to: 'a@b.com',
        from: 'invalid-email',
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
      }),
    ).rejects.toThrow(DomainError);

    await expect(
      mailer.send({
        to: 'a@b.com',
        from: 'user@',
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
      }),
    ).rejects.toThrow(DomainError);

    await expect(
      mailer.send({
        to: 'a@b.com',
        from: 'evil@unverified.com',
        subject: 'Hi',
        html: '<p>Hi</p>',
        text: 'Hi',
      }),
    ).rejects.toThrow(DomainError);

    const sent = await mailer.send({
      to: 'student@example.edu',
      from: 'QuizSentinel <noreply@acme.edu>',
      subject: 'Exam Link',
      html: '<p>Start</p>',
      text: 'Start',
    });
    expect(sent.messageId).toBeTruthy();
    expect(mailer.getDeliveryLog()).toHaveLength(1);
  });
});

describe('RealtimeBusAdapter', () => {
  it('enforces tenant channel scoping, delivers pub/sub events, trims buffer, and supports 1s coalesced ETag 304 sync', async () => {
    const defaultBus = new RealtimeBusAdapter();
    expect(await defaultBus.getDeltaSince('missing', 0)).toEqual([]);

    const bus = new RealtimeBusAdapter({
      mode: 'sse',
      endpointBase: '/rt',
      tokenSecret: 'rt-secret',
      maxBufferSize: 2,
    });

    await expect(
      bus.issueSubscriptionCredentials({
        orgId: ORG_ID,
        channel: 'org:other-org:assess:1',
        actorUserId: FILE_ID,
        ttlSeconds: 60,
      }),
    ).rejects.toThrow(DomainError);

    const creds = await bus.issueSubscriptionCredentials({
      orgId: ORG_ID,
      channel: `ws:org:${ORG_ID}:assess:1`,
      actorUserId: FILE_ID,
      ttlSeconds: 60,
    });
    expect(creds.mode).toBe('sse');
    expect(creds.endpoint).toContain('/rt?channel=');
    expect(creds.token).toContain('.');

    const orgCreds = await bus.issueSubscriptionCredentials({
      orgId: ORG_ID,
      channel: `org:${ORG_ID}:assess:1`,
      actorUserId: FILE_ID,
      ttlSeconds: 60,
    });
    expect(orgCreds.token).toContain('.');
    expect(await bus.publish(`org:${ORG_ID}:no-subs`, 'PING', {})).toBe(1);

    const ch = `org:${ORG_ID}:assess:1`;
    // Empty channel coalesced sync
    const emptySync = await bus.getCoalescedDeltaSync(ch, 0, undefined, 1_000_000);
    expect(emptySync.status).toBe(200);
    expect(emptySync.etag).toBe('"qs-0-1000"');
    const empty304 = await bus.getCoalescedDeltaSync(ch, 0, emptySync.etag, 1_000_000);
    expect(empty304.status).toBe(304);

    const received: number[] = [];
    const unsubscribe = bus.subscribe(ch, (msg) => received.push(msg.seq));

    expect(await bus.publish(ch, 'HEARTBEAT', { ok: true })).toBe(1);
    expect(await bus.publish(ch, 'FLAG', { count: 1 })).toBe(2);
    unsubscribe();
    expect(await bus.publish(ch, 'SUBMIT', { done: true })).toBe(3);

    expect(received).toEqual([1, 2]);
    // Buffer capped at maxBufferSize = 2 -> seq 2 and 3 remain
    expect((await bus.getDeltaSince(ch, 0)).map((m) => m.seq)).toEqual([2, 3]);

    const sync200 = await bus.getCoalescedDeltaSync(ch, 2);
    expect(sync200.status).toBe(200);
    expect(sync200.latestSeq).toBe(3);
    expect(sync200.events.map((e) => e.seq)).toEqual([3]);

    const sync304 = await bus.getCoalescedDeltaSync(ch, 2, sync200.etag);
    expect(sync304.status).toBe(304);
    expect(sync304.events).toEqual([]);
  });
});

describe('CodeExecutionAdapter and HMAC service signing', () => {
  const baseRequest: CodeExecutionRequest = {
    language: 'python',
    sourceCode: 'print(input())',
    spec: {
      allowed_languages: ['python'],
      starter_code: { python: '' },
      cpu_limit_ms: 500,
      wall_limit_ms: 1000,
      memory_limit_mb: 128,
      test_cases: [
        { test_id: 'tc1', stdin: '42', expected_stdout: '42', weight: 1, is_hidden: false },
      ],
    },
  };

  it('signs and verifies internal service-to-service HMAC headers with replay skew guard', () => {
    const nowMs = 1_740_000_000_000;
    const body = '{"hello":"world"}';
    const headers = signServiceRequest('api-1', 'svc-secret', body, nowMs, 'nonce-abc');
    expect(
      verifyServiceRequestSignature({
        serviceSecret: 'svc-secret',
        serviceId: 'api-1',
        timestampHeader: headers['X-QS-Timestamp']!,
        nonceHeader: headers['X-QS-Nonce']!,
        signatureHeader: headers['X-QS-Signature']!,
        body,
        nowMs,
      }),
    ).toBe(true);

    // Default nowMs/maxSkewMs + invalid/skewed timestamps
    const liveHeaders = signServiceRequest('api-1', 'svc-secret', body);
    expect(
      verifyServiceRequestSignature({
        serviceSecret: 'svc-secret',
        serviceId: 'api-1',
        timestampHeader: liveHeaders['X-QS-Timestamp']!,
        nonceHeader: liveHeaders['X-QS-Nonce']!,
        signatureHeader: liveHeaders['X-QS-Signature']!,
        body,
      }),
    ).toBe(true);

    expect(
      verifyServiceRequestSignature({
        serviceSecret: 'svc-secret',
        serviceId: 'api-1',
        timestampHeader: 'not-a-number',
        nonceHeader: 'n',
        signatureHeader: '0'.repeat(64),
        body,
        nowMs,
      }),
    ).toBe(false);

    expect(
      verifyServiceRequestSignature({
        serviceSecret: 'svc-secret',
        serviceId: 'api-1',
        timestampHeader: String(nowMs - 120_000),
        nonceHeader: 'n',
        signatureHeader: '0'.repeat(64),
        body,
        nowMs,
        maxSkewMs: 60_000,
      }),
    ).toBe(false);
  });

  it('executes code batches in local mode, handles timeouts, and delegates signed HTTP runner requests', async () => {
    const localRunner = new CodeExecutionAdapter({
      mode: 'local',
      evaluator: async ({ stdin }) => ({ stdout: `${stdin}\n`, stderr: '', exitCode: 0 }),
    });

    await expect(
      localRunner.executeBatch({ ...baseRequest, language: 'rust' }),
    ).rejects.toThrow(DomainError);

    const localRes = await localRunner.executeBatch(baseRequest);
    expect(localRes.timedOut).toBe(false);
    expect(localRes.results[0]!.passed).toBe(true);

    const customStdinRes = await localRunner.executeBatch({ ...baseRequest, customStdin: '99' });
    expect(customStdinRes.results[0]!.passed).toBe(false);
    expect(customStdinRes.results[0]!.stdout).toBe('99\n');

    const nonZeroExitRunner = new CodeExecutionAdapter({
      mode: 'local',
      evaluator: async () => ({ stdout: '42', stderr: 'err', exitCode: 1 }),
    });
    const nonZeroRes = await nonZeroExitRunner.executeBatch(baseRequest);
    expect(nonZeroRes.results[0]!.passed).toBe(false);

    // Timeout enforcement
    const slowRunner = new CodeExecutionAdapter({
      mode: 'local',
      evaluator: () => new Promise((resolve) => setTimeout(() => resolve({ stdout: '', stderr: '', exitCode: 0 }), 80)),
    });
    const timedOut = await slowRunner.executeBatch({
      ...baseRequest,
      spec: { ...baseRequest.spec, wall_limit_ms: 15 },
    });
    expect(timedOut).toEqual({ results: [], timedOut: true });

    // HTTP mode success and error
    const okClient: SafeHttpClientPort = {
      request: vi.fn(async (opts) => {
        expect(opts.headers?.['X-QS-Service-Id']).toBe('api');
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            results: [{ testId: 'tc1', passed: true, stdout: '42', stderr: '', exitCode: 0, durationMs: 5 }],
            timedOut: false,
          }),
        };
      }),
    };
    const httpRunner = new CodeExecutionAdapter({
      mode: 'http',
      runnerUrl: 'https://runner.example.internal/exec',
      serviceId: 'api',
      serviceSecret: 'sec',
      httpClient: okClient,
    });
    const httpRes = await httpRunner.executeBatch({ ...baseRequest, customStdin: '42' });
    expect(httpRes.results[0]!.passed).toBe(true);

    const failClient: SafeHttpClientPort = {
      request: async () => ({ status: 503, headers: {}, bodyText: 'unavailable' }),
    };
    const failingHttpRunner = new CodeExecutionAdapter({
      mode: 'http',
      runnerUrl: 'https://runner.example.internal/exec',
      serviceId: 'api',
      serviceSecret: 'sec',
      httpClient: failClient,
    });
    await expect(failingHttpRunner.executeBatch(baseRequest)).rejects.toThrow(DomainError);
  });
});
