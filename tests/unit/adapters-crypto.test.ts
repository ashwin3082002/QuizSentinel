import { describe, expect, it, vi } from 'vitest';
import { DomainError } from '@quizsentinel/domain';
import type { SessionPort, SessionRecord } from '@quizsentinel/ports';
import {
  Argon2PasswordHasher,
  EnvelopeCryptoAdapter,
  OidcPkceHelper,
  PortableAuthAdapter,
  SsrfSafeHttpClient,
  SsrfSafeHttpValidator,
  TotpMfaProvider,
  UserDekRegistry,
  bytesToHex,
  formatEnvelopeAad,
  hashSha256Hex,
  hexToBytes,
  isBlockedIpAddress,
  maskSecretHint,
} from '@quizsentinel/adapters';

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
}));

describe('Argon2PasswordHasher', () => {
  it('hashes and verifies passwords with default and custom parameters and rejects malformed hashes', async () => {
    const defaultHasher = new Argon2PasswordHasher();
    const defaultHash = await defaultHasher.hash('CorrectHorseBatteryStaple!');
    expect(defaultHash.startsWith('$argon2id$v=19$m=19456,t=2,p=1$')).toBe(true);
    expect(await defaultHasher.verify('CorrectHorseBatteryStaple!', defaultHash)).toBe(true);

    const fastHasher = new Argon2PasswordHasher({ memoryKiB: 1024, iterations: 1, parallelism: 1 });
    const encoded = await fastHasher.hash('MySecretPass123!');
    expect(await fastHasher.verify('MySecretPass123!', encoded)).toBe(true);
    expect(await fastHasher.verify('WrongPass123!', encoded)).toBe(false);

    // Malformed PHC strings
    expect(await fastHasher.verify('x', 'not-phc')).toBe(false);
    expect(await fastHasher.verify('x', '$bcrypt$v=19$m=1024,t=1,p=1$aa$bb')).toBe(false);
    expect(await fastHasher.verify('x', '$argon2id$v=18$m=1024,t=1,p=1$aa$bb')).toBe(false);
    expect(await fastHasher.verify('x', '$argon2id$v=19$badparams$aa$bb')).toBe(false);
    expect(await fastHasher.verify('x', '$argon2id$v=19$m=1024,t=1,p=1$$bb')).toBe(false);
    expect(await fastHasher.verify('x', '$argon2id$v=19$m=1024,t=1,p=1$aa$')).toBe(false);
  });
});

describe('TotpMfaProvider', () => {
  it('generates Base32 secrets, verifies RFC 6238 codes across ±1 window, and manages backup codes', () => {
    const totp = new TotpMfaProvider();
    const defaultSecret = totp.generateSecret();
    expect(defaultSecret.length).toBe(32);

    // 3 bytes = 24 bits -> leaves trailing bits > 0 in encodeBase32
    const shortSecret = totp.generateSecret(3);
    expect(shortSecret.length).toBe(5);

    const nowMs = 1_740_000_000_000;
    const currentCode = totp.generateCode(defaultSecret, nowMs);
    expect(currentCode).toMatch(/^\d{6}$/);
    expect(totp.verifyCode(defaultSecret, currentCode, nowMs)).toBe(true);
    expect(totp.verifyCode(defaultSecret, currentCode, nowMs + 30_000)).toBe(true);
    expect(totp.verifyCode(defaultSecret, currentCode, nowMs - 30_000)).toBe(true);
    expect(totp.verifyCode(defaultSecret, currentCode, nowMs + 90_000)).toBe(false);
    expect(totp.verifyCode(defaultSecret, 'abc123', nowMs)).toBe(false);

    // Default nowMs path
    const liveCode = totp.generateCode(defaultSecret);
    expect(totp.verifyCode(defaultSecret, liveCode)).toBe(true);

    // Invalid Base32 secret
    expect(() => totp.generateCode('INVALID!1')).toThrow(DomainError);

    // Backup codes
    const defaultBackup = totp.generateBackupCodes();
    expect(defaultBackup.plainCodes).toHaveLength(8);
    const { plainCodes, hashedCodes } = totp.generateBackupCodes(3);
    expect(plainCodes).toHaveLength(3);

    const ok = totp.verifyBackupCode(`  ${plainCodes[1]!.toLowerCase()}  `, hashedCodes);
    expect(ok.valid).toBe(true);
    expect(ok.remainingHashes).toHaveLength(2);

    // Consumed code cannot be reused
    const reused = totp.verifyBackupCode(plainCodes[1]!, ok.remainingHashes);
    expect(reused.valid).toBe(false);
    expect(reused.remainingHashes).toHaveLength(2);
  });
});

describe('OidcPkceHelper and PortableAuthAdapter', () => {
  it('generates and verifies S256 PKCE verifiers, challenges, state, and nonce', () => {
    const pkce = new OidcPkceHelper();
    const verifier = pkce.generateCodeVerifier();
    const customVerifier = pkce.generateCodeVerifier(48);
    expect(verifier.length).toBeGreaterThan(20);
    expect(customVerifier.length).toBeGreaterThan(verifier.length);

    const challenge = pkce.computeCodeChallengeS256(verifier);
    expect(pkce.verifyCodeChallengeS256(verifier, challenge)).toBe(true);
    expect(pkce.verifyCodeChallengeS256('wrong-verifier', challenge)).toBe(false);

    const { state, nonce } = pkce.generateStateAndNonce();
    expect(state.length).toBeGreaterThan(10);
    expect(nonce.length).toBeGreaterThan(10);
  });

  it('issues and verifies signed session tokens and enforces session epoch and expiry', async () => {
    const sessions = new Map<string, SessionRecord>();
    const sessionStore: SessionPort = {
      async getSession(id) {
        return sessions.get(id) ?? null;
      },
      async saveSession(rec) {
        sessions.set(rec.sessionId, rec);
      },
      async revokeSession(id) {
        sessions.delete(id);
      },
      async revokeAllUserSessions(uid) {
        for (const [k, v] of sessions.entries()) {
          if (v.userId === uid) sessions.delete(k);
        }
      },
    };

    expect(() => new PortableAuthAdapter(new Uint8Array(31), sessionStore)).toThrow(DomainError);

    const signingKey = new Uint8Array(32).fill(0x5a);
    const auth = new PortableAuthAdapter(signingKey, sessionStore);

    const validSession: SessionRecord = {
      sessionId: '01957d10-1000-7000-8000-000000000001',
      userId: '01957d10-1000-7000-8000-000000000002',
      activeOrgId: '01957d10-1000-7000-8000-000000000003',
      roles: ['CANDIDATE'],
      sessionEpoch: 2,
      mfaVerified: true,
      expiresAtMs: Date.now() + 60_000,
    };

    const token = await auth.issueAccessToken(validSession);
    expect(await auth.verifyBearerOrCookieToken(token)).toEqual(validSession);

    // Malformed / tampered tokens
    expect(await auth.verifyBearerOrCookieToken('nodot')).toBeNull();
    expect(await auth.verifyBearerOrCookieToken('.sig')).toBeNull();
    expect(await auth.verifyBearerOrCookieToken(`${token}tampered`)).toBeNull();

    // Valid signature over non-JSON payload, missing sid, and missing exp
    const { createHmac } = await import('node:crypto');
    const signPayload = (raw: string) => {
      const p = Buffer.from(raw, 'utf8').toString('base64url');
      const s = createHmac('sha256', signingKey).update(p).digest('base64url');
      return `${p}.${s}`;
    };
    expect(await auth.verifyBearerOrCookieToken(signPayload('not-json'))).toBeNull();
    expect(await auth.verifyBearerOrCookieToken(signPayload(JSON.stringify({})))).toBeNull();
    expect(
      await auth.verifyBearerOrCookieToken(signPayload(JSON.stringify({ sid: validSession.sessionId }))),
    ).toBeNull();

    // Token expired in claims
    const expiredToken = await auth.issueAccessToken({
      ...validSession,
      sessionId: '01957d10-1000-7000-8000-000000000009',
      expiresAtMs: Date.now() - 1000,
    });
    expect(await auth.verifyBearerOrCookieToken(expiredToken)).toBeNull();

    // Session expired in store even if token claim exp is in the future
    await sessionStore.saveSession({ ...validSession, expiresAtMs: Date.now() - 1000 });
    expect(await auth.verifyBearerOrCookieToken(token)).toBeNull();

    // Session epoch invalidated in store (e.g. password reset)
    await sessionStore.saveSession({ ...validSession, sessionEpoch: 3 });
    expect(await auth.verifyBearerOrCookieToken(token)).toBeNull();

    // Revoked session
    await sessionStore.revokeSession(validSession.sessionId);
    expect(await auth.verifyBearerOrCookieToken(token)).toBeNull();

    // TOTP delegation
    const secret = auth.generateTotpSecret();
    const code = new TotpMfaProvider().generateCode(secret);
    expect(auth.verifyTotpCode(secret, code)).toBe(true);
  });
});

describe('EnvelopeCryptoAdapter and UserDekRegistry', () => {
  const kekV1 = { keyId: 'kek-v1', keyVersion: 1, keyMaterial: new Uint8Array(32).fill(0x11) };
  const kekV2 = { keyId: 'kek-v2', keyVersion: 2, keyMaterial: new Uint8Array(32).fill(0x22) };

  it('validates KEK configuration, wraps/unwraps DEKs, and performs dual-key envelope rotation', async () => {
    expect(() => new EnvelopeCryptoAdapter([], 'kek-v1')).toThrow(DomainError);
    expect(
      () => new EnvelopeCryptoAdapter([{ keyId: 'bad', keyVersion: 1, keyMaterial: new Uint8Array(16) }], 'bad'),
    ).toThrow(DomainError);
    expect(() => new EnvelopeCryptoAdapter([kekV1], 'missing')).toThrow(DomainError);

    const kms = new EnvelopeCryptoAdapter([kekV1], 'kek-v1');
    expect(kms.getActiveKeyId()).toBe('kek-v1');
    expect(formatEnvelopeAad('org1', 'user', 'u1', 1)).toBe('org1:user:u1:1');
    expect(maskSecretHint('abcd')).toBe('••••');
    expect(maskSecretHint('sk_live_123456')).toBe('••••3456');
    expect(kms.sha256Hex('hello')).toBe(hashSha256Hex('hello'));
    expect(bytesToHex(hexToBytes('deadbeef'))).toBe('deadbeef');
    expect(kms.hmacSha256Hex(new Uint8Array(16).fill(1), 'msg')).toMatch(/^[0-9a-f]{64}$/);

    const aad = formatEnvelopeAad('org1', 'integration', 'ses', 1);
    const encV1 = await kms.encryptEnvelope('super-secret-smtp-key', aad);
    expect(encV1.keyId).toBe('kek-v1');
    expect(await kms.decryptEnvelope(encV1.ciphertext, aad, encV1.keyId)).toBe(
      'super-secret-smtp-key',
    );

    // Tampered AAD or malformed envelope fails
    await expect(kms.decryptEnvelope(encV1.ciphertext, 'wrong:aad', encV1.keyId)).rejects.toThrow(
      DomainError,
    );
    await expect(kms.decryptEnvelope('not-base64-json', aad, encV1.keyId)).rejects.toThrow(
      DomainError,
    );

    // Invalid KEK registration and active-KEK retirement guards
    expect(() =>
      kms.registerAndActivateKek({ keyId: 'short', keyVersion: 3, keyMaterial: new Uint8Array(8) }),
    ).toThrow(DomainError);
    expect(() => kms.retireKek('kek-v1')).toThrow(DomainError);

    // Dual-key rotation
    kms.registerAndActivateKek(kekV2);
    expect(kms.getActiveKeyId()).toBe('kek-v2');
    // Old envelope still decrypts during dual-key window
    expect(await kms.decryptEnvelope(encV1.ciphertext, aad, encV1.keyId)).toBe(
      'super-secret-smtp-key',
    );
    const rewrapped = await kms.rewrapEnvelope(encV1.ciphertext, aad);
    expect(rewrapped.keyId).toBe('kek-v2');
    expect(rewrapped.keyVersion).toBe(2);

    // Retire old KEK
    kms.retireKek('kek-v1');
    await expect(kms.decryptEnvelope(encV1.ciphertext, aad, encV1.keyId)).rejects.toThrow(
      DomainError,
    );
    expect(await kms.decryptEnvelope(rewrapped.ciphertext, aad, rewrapped.keyId)).toBe(
      'super-secret-smtp-key',
    );

    // Direct wrap/unwrap error paths
    await expect(kms.unwrapDek('kek-v2', 'only-two.parts')).rejects.toThrow(DomainError);
    await expect(kms.unwrapDek('kek-v2', 'aa.bb.cc')).rejects.toThrow(DomainError);
  });

  it('encrypts, decrypts, and GDPR crypto-shreds per-user PII DEKs', async () => {
    const kms = new EnvelopeCryptoAdapter([kekV1], 'kek-v1');
    const registry = new UserDekRegistry(kms);

    expect(registry.isShredded('unknown-id')).toBe(true);
    await expect(registry.encryptPii('unknown-id', 'x', 'aad')).rejects.toThrow(DomainError);
    await expect(registry.decryptPii('unknown-id', 'a.b.c', 'aad')).rejects.toThrow(DomainError);
    const created = await registry.createUserDek();
    expect(registry.isShredded(created.userDekId)).toBe(false);

    const aad = 'org1:user:u1:1';
    const ct = await registry.encryptPii(created.userDekId, 'alice@example.edu', aad);
    expect(await registry.decryptPii(created.userDekId, ct, aad)).toBe('alice@example.edu');
    await expect(registry.decryptPii(created.userDekId, 'bad-ct', aad)).rejects.toThrow(DomainError);

    await registry.shredUserDek(created.userDekId);
    expect(registry.isShredded(created.userDekId)).toBe(true);
    await expect(registry.encryptPii(created.userDekId, 'x', aad)).rejects.toThrow(DomainError);
    await expect(registry.decryptPii(created.userDekId, ct, aad)).rejects.toThrow(DomainError);
  });
});

describe('SsrfSafeHttpValidator and SsrfSafeHttpClient', () => {
  it('blocks private, loopback, CGNAT, link-local, multicast, ULA, and invalid IP addresses', () => {
    expect(isBlockedIpAddress('0.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('10.20.30.40')).toBe(true);
    expect(isBlockedIpAddress('100.64.1.1')).toBe(true);
    expect(isBlockedIpAddress('127.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('169.254.169.254')).toBe(true);
    expect(isBlockedIpAddress('172.16.0.1')).toBe(true);
    expect(isBlockedIpAddress('192.168.1.10')).toBe(true);
    expect(isBlockedIpAddress('224.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);

    expect(isBlockedIpAddress('::')).toBe(true);
    expect(isBlockedIpAddress('::1')).toBe(true);
    expect(isBlockedIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('::ffff:93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('fe80::1%eth0')).toBe(true);
    expect(isBlockedIpAddress('fc00::1')).toBe(true);
    expect(isBlockedIpAddress('ff02::1')).toBe(true);
    expect(isBlockedIpAddress('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe(false);
    expect(isBlockedIpAddress('2001:db8::')).toBe(false);
    expect(isBlockedIpAddress('not-an-ip')).toBe(true);
  });

  it('validates HTTPS syntax, DNS resolution pinning, and safe HTTP client execution', async () => {
    const defaultValidator = new SsrfSafeHttpValidator();
    expect(() => defaultValidator.validateUrlSyntax('not a url')).toThrow(DomainError);
    expect(() => defaultValidator.validateUrlSyntax('http://example.com/hook')).toThrow(DomainError);
    expect(() => defaultValidator.validateUrlSyntax('https://user:pass@example.com')).toThrow(
      DomainError,
    );
    expect(() => defaultValidator.validateUrlSyntax('https://:pass@example.com')).toThrow(
      DomainError,
    );
    expect(() => defaultValidator.validateUrlSyntax('https://localhost/api')).toThrow(DomainError);
    expect(() => defaultValidator.validateUrlSyntax('https://svc.localhost/api')).toThrow(
      DomainError,
    );
    expect(() => defaultValidator.validateUrlSyntax('https://printer.local/api')).toThrow(
      DomainError,
    );
    expect(() => defaultValidator.validateUrlSyntax('https://169.254.169.254/latest')).toThrow(
      DomainError,
    );
    expect(() => defaultValidator.validateUrlSyntax('https://[::1]/admin')).toThrow(DomainError);

    // Default DNS lookup (mocked node:dns/promises)
    const defaultResolved = await defaultValidator.validateAndResolve('https://example.com/hook');
    expect(defaultResolved.resolvedIps).toEqual(['93.184.216.34']);

    // Literal public IPv4 and IPv6 bypass DNS
    const literalRes = await defaultValidator.validateAndResolve('https://93.184.216.34/hook');
    expect(literalRes.resolvedIps).toEqual(['93.184.216.34']);
    const literalV6Res = await defaultValidator.validateAndResolve(
      'https://[2606:4700:4700::1111]/hook',
    );
    expect(literalV6Res.resolvedIps).toEqual(['2606:4700:4700::1111']);

    // Empty DNS resolution and private DNS resolution are blocked
    const emptyDnsValidator = new SsrfSafeHttpValidator(async () => []);
    await expect(emptyDnsValidator.validateAndResolve('https://empty.example.com')).rejects.toThrow(
      DomainError,
    );
    const rebindValidator = new SsrfSafeHttpValidator(async () => ['10.0.0.5']);
    await expect(rebindValidator.validateAndResolve('https://rebind.example.com')).rejects.toThrow(
      DomainError,
    );

    // Safe HTTP client
    const defaultClient = new SsrfSafeHttpClient();
    expect(defaultClient).toBeInstanceOf(SsrfSafeHttpClient);

    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      expect(init?.redirect).toBe('error');
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const client = new SsrfSafeHttpClient(
      new SsrfSafeHttpValidator(async () => ['93.184.216.34']),
      mockFetch,
    );
    const res = await client.request({
      url: 'https://webhooks.example.com/events',
      method: 'POST',
      headers: { 'x-test': '1' },
      body: '{"event":"done"}',
      timeoutMs: 2500,
    });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.bodyText).toBe('{"ok":true}');

    // Default timeoutMs
    await client.request({ url: 'https://webhooks.example.com/ping', method: 'GET' });
  });
});
