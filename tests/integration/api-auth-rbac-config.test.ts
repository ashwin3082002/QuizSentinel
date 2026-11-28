import { createHash, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import {
  Argon2PasswordHasher,
  CodeExecutionAdapter,
  EnvelopeCryptoAdapter,
  InMemoryOrLocalObjectStorageAdapter,
  MailerAdapter,
  MalwareScannerAdapter,
  PortableAuthAdapter,
  RealtimeBusAdapter,
  TotpMfaProvider,
  UserDekRegistry,
  createPostgresAdapter,
  createPostgresRoleRepository,
} from '@quizsentinel/adapters';
import {
  authNMiddleware,
  createApiApp,
  createOnErrorHandler,
  getNowMs,
  idempotencyMiddleware,
  rateLimitMiddleware,
  requireAuthSession,
  requireIdempotencyKey,
  requireTenantCtx,
} from '@quizsentinel/api';
import type { ApiDeps, AppEnv } from '@quizsentinel/api';
import { PROBLEM_JSON_CONTENT_TYPE, type UserEntity } from '@quizsentinel/contracts';
import { DomainError, generateUuidV7 } from '@quizsentinel/domain';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const BASE_TS = Date.now();

async function createTestApiHarness() {
  let now = BASE_TS;
  const pg = await createPostgresAdapter(new PGlite());
  const rolesRepo = await createPostgresRoleRepository(pg);
  const crypto = new EnvelopeCryptoAdapter(
    [
      { keyId: 'kek-v1', keyVersion: 1, keyMaterial: randomBytes(32) },
      { keyId: 'kek-v2', keyVersion: 2, keyMaterial: randomBytes(32) },
    ],
    'kek-v1',
  );
  const userDeks = new UserDekRegistry(crypto);
  const auth = new PortableAuthAdapter(randomBytes(32), pg.sessions);
  const hasher = new Argon2PasswordHasher({ memoryKiB: 1024, iterations: 1, parallelism: 1 });
  const totp = new TotpMfaProvider();
  const storage = new InMemoryOrLocalObjectStorageAdapter();
  const scanner = new MalwareScannerAdapter();
  const mailer = new MailerAdapter({ verifiedSenderDomains: ['quizsentinel.local'] });
  const realtime = new RealtimeBusAdapter();
  const codeRunner = new CodeExecutionAdapter({
    mode: 'local',
    evaluator: async () => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }),
  });

  const deps: ApiDeps = {
    pg,
    rolesRepo,
    auth,
    hasher,
    totp,
    crypto,
    userDeks,
    storage,
    scanner,
    mailer,
    realtime,
    codeRunner,
    internalJobSecret: 'test-internal-job-secret-32-bytes-ok',
    clock: () => now,
    allowDevOpenApi: false,
  };

  const app = createApiApp(deps);

  async function seedPlatformSuperAdmin(email: string, password: string): Promise<string> {
    const id = generateUuidV7(now);
    const { userDekId } = await userDeks.createUserDek();
    const emailHmac = crypto.hmacSha256Hex(
      Buffer.from(deps.internalJobSecret, 'utf8'),
      email.trim().toLowerCase(),
    );
    const passwordHash = await hasher.hash(password);
    const user: UserEntity = {
      id,
      external_auth_provider: 'platform',
      external_auth_subject: 'PLATFORM_SUPER_ADMIN',
      email_encrypted: await userDeks.encryptPii(userDekId, email, `${id}:users:${id}:1`),
      email_hmac: emailHmac,
      display_name_encrypted: await userDeks.encryptPii(
        userDekId,
        'Platform Operator',
        `${id}:users:${id}:1`,
      ),
      password_hash: passwordHash,
      mfa_enabled: false,
      mfa_secret_encrypted: null,
      user_dek_id: userDekId,
      session_epoch: 1,
      status: 'active',
      created_at_ms: now,
      updated_at_ms: now,
    };
    await pg.users.save(user);
    return id;
  }

  return {
    deps,
    app,
    advanceTime: (ms: number) => {
      now += ms;
      return now;
    },
    getNow: () => now,
    seedPlatformSuperAdmin,
  };
}

function jsonHeaders(token?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

describe('API Middleware, Auth, Orgs, Hybrid RBAC, Config & Integrations (Hono + PGlite)', () => {
  let h: Awaited<ReturnType<typeof createTestApiHarness>>;
  let superAdminToken = '';
  let orgId = '';
  let orgAdminToken = '';
  let orgAdminUserId = '';
  let orgAdminSecret = '';
  let orgAdminBackupCodes: string[] = [];
  let customRoleId = '';

  beforeAll(async () => {
    h = await createTestApiHarness();
    await h.seedPlatformSuperAdmin('superadmin@quizsentinel.local', 'SuperAdminPassword!123');
    const loginRes = await h.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: 'superadmin@quizsentinel.local',
        password: 'SuperAdminPassword!123',
      }),
    });
    expect(loginRes.status).toBe(200);
    const body = (await loginRes.json()) as { access_token: string };
    superAdminToken = body.access_token;
  });

  afterAll(async () => {
    await h.deps.pg.pglite.close();
  });

  it('covers healthz, readyz, 404 Problem Details, openapi gating, security headers, and payload/idempotency/rate-limit middleware', async () => {
    const health = await h.app.request('/api/v1/healthz');
    expect(health.status).toBe(200);
    expect(health.headers.get('x-content-type-options')).toBe('nosniff');
    expect(health.headers.get('referrer-policy')).toBe('no-referrer');
    expect(health.headers.get('x-frame-options')).toBe('DENY');
    expect(health.headers.get('x-request-id')).toBeTruthy();

    const customReqId = await h.app.request('/api/v1/healthz', {
      headers: { 'x-request-id': 'req-custom-123' },
    });
    expect(customReqId.headers.get('x-request-id')).toBe('req-custom-123');

    const ready = await h.app.request('/api/v1/readyz');
    expect(ready.status).toBe(200);

    // Unknown route -> 404 RFC 9457
    const missing = await h.app.request('/api/v1/does-not-exist');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain(PROBLEM_JSON_CONTENT_TYPE);

    // OpenAPI gated when allowDevOpenApi is false
    const openApiUnauth = await h.app.request('/api/v1/openapi.json');
    expect(openApiUnauth.status).toBe(401);

    const openApiAdmin = await h.app.request('/api/v1/openapi.json', {
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(openApiAdmin.status).toBe(200);

    // allowDevOpenApi: true skips auth check
    const devApp = createApiApp({ ...h.deps, allowDevOpenApi: true });
    const devOpenApi = await devApp.request('/api/v1/openapi.json');
    expect(devOpenApi.status).toBe(200);
    expect(getNowMs({ clock: undefined })).toBeGreaterThan(0);

    // Unsupported Media Type 415
    const badMedia = await h.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    expect(badMedia.status).toBe(415);

    // Content-Length > maxBytes -> 413
    const tooLargeHeader = await h.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '2000000' },
      body: '{}',
    });
    expect(tooLargeHeader.status).toBe(413);

    // Actual body > maxBytes on /sync (65_536 limit) -> 413
    const bigSyncBody = JSON.stringify({ pad: 'x'.repeat(70_000) });
    const tooLargeSync = await h.app.request('/api/v1/sessions/01957d10-1000-7000-8000-000000000001/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: bigSyncBody,
    });
    expect(tooLargeSync.status).toBe(413);

    // /questions/bulk uses 5MB limit (small payload passes payloadGuard and hits 401 authN)
    const bulkSmall = await h.app.request(
      '/api/v1/orgs/01957d10-1000-7000-8000-000000000001/questions/bulk',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    );
    expect(bulkSmall.status).toBe(401);

    // Invalid JSON -> 400 INVALID_JSON
    const badJson = await h.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    expect(badJson.status).toBe(400);

    // Empty Bearer token -> 401
    const emptyBearer = await h.app.request('/api/v1/me', {
      headers: { authorization: 'Bearer   ' },
    });
    expect(emptyBearer.status).toBe(401);

    // Invalid Bearer token -> 401
    const badBearer = await h.app.request('/api/v1/me', {
      headers: { authorization: 'Bearer invalid.token' },
    });
    expect(badBearer.status).toBe(401);

    // Micro-app exercising remaining middleware/context/error-handler branches directly
    const micro = new Hono<AppEnv>();
    micro.onError(createOnErrorHandler());
    micro.use('*', async (c, next) => {
      c.set('requestId', 'req-micro');
      c.set('authSession', null);
      c.set('tenantCtx', null);
      c.set('idempotencyKey', null);
      await next();
    });
    micro.use('/rl-authed/*', async (c, next) => {
      c.set('authSession', {
        sessionId: 's1',
        userId: 'u-rl-1',
        activeOrgId: '01957d10-1000-7000-8000-000000000001',
        roles: ['CANDIDATE'],
        sessionEpoch: 1,
        mfaVerified: true,
        expiresAtMs: BASE_TS + 60_000,
      });
      await next();
    });
    micro.use('/rl-authed/*', rateLimitMiddleware(h.deps, { limit: 2, windowSeconds: 60 }));
    micro.use('/rl/*', rateLimitMiddleware(h.deps, { limit: 1, windowSeconds: 60 }));
    micro.use('/idem-authed/*', async (c, next) => {
      c.set('authSession', {
        sessionId: 's2',
        userId: 'u-idem-1',
        activeOrgId: '01957d10-1000-7000-8000-000000000001',
        roles: ['CANDIDATE'],
        sessionEpoch: 1,
        mfaVerified: true,
        expiresAtMs: BASE_TS + 60_000,
      });
      await next();
    });
    micro.use('/idem-authed/*', idempotencyMiddleware(h.deps));
    micro.post('/idem-authed/ok', (c) => c.json({ ok: true }, 200));
    micro.use('/idem/*', idempotencyMiddleware(h.deps));
    micro.post('/idem/require', requireIdempotencyKey(), (c) => c.json({ ok: true }, 200));
    micro.post('/idem/500', (c) => c.json({ fail: true }, 500));
    micro.post('/idem/throw', () => {
      throw new Error('boom');
    });
    micro.get('/ctx/auth', (c) => c.json(requireAuthSession(c), 200));
    micro.get('/ctx/tenant', (c) => c.json(requireTenantCtx(c), 200));
    micro.get('/err/unknown-status', () => {
      throw new DomainError('TEAPOT', 418, 'I am a teapot');
    });
    micro.get('/err/zod-root', () => {
      z.string().parse(123);
      return new Response('ok');
    });
    micro.get('/rl/hit', (c) => c.json({ ok: true }, 200));
    micro.get('/rl-authed/hit', (c) => c.json({ ok: true }, 200));
    micro.get('/authn-direct', authNMiddleware(h.deps), (c) =>
      c.json({ userId: requireAuthSession(c).userId }, 200),
    );

    expect(
      (
        await micro.request('/authn-direct', {
          headers: { authorization: `Bearer ${superAdminToken}` },
        })
      ).status,
    ).toBe(200);
    expect((await micro.request('/ctx/auth')).status).toBe(401);
    expect((await micro.request('/ctx/tenant')).status).toBe(403);
    expect((await micro.request('/err/unknown-status')).status).toBe(418);
    expect((await micro.request('/err/zod-root')).status).toBe(422);

    // Rate limit hit + exceed (429) with x-forwarded-for and with authSession
    expect((await micro.request('/rl-authed/hit')).status).toBe(200);
    expect((await micro.request('/rl/hit', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(200);
    const rl429 = await micro.request('/rl/hit', { headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(rl429.status).toBe(429);
    expect(rl429.headers.get('retry-after')).toBeTruthy();

    // Idempotency middleware branches
    expect((await micro.request('/idem/require', { method: 'POST', body: '{}' })).status).toBe(400);
    const req1 = await micro.request('/idem/require', {
      method: 'POST',
      headers: { 'idempotency-key': 'k-micro-1' },
      body: '{"a":1}',
    });
    expect(req1.status).toBe(200);
    const replay = await micro.request('/idem/require', {
      method: 'POST',
      headers: { 'idempotency-key': 'k-micro-1' },
      body: '{"a":1}',
    });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');

    const mismatch = await micro.request('/idem/require', {
      method: 'POST',
      headers: { 'idempotency-key': 'k-micro-1' },
      body: '{"a":2}',
    });
    expect(mismatch.status).toBe(422);

    // 500 response & thrown error release idempotency key
    expect(
      (
        await micro.request('/idem/500', {
          method: 'POST',
          headers: { 'idempotency-key': 'k-micro-500' },
          body: '{}',
        })
      ).status,
    ).toBe(500);
    expect(
      (
        await micro.request('/idem/throw', {
          method: 'POST',
          headers: { 'idempotency-key': 'k-micro-throw' },
          body: '{}',
        })
      ).status,
    ).toBe(500);

    // Pre-seeded in_progress idempotency key -> 409
    const scopedInProgress = h.deps.crypto.sha256Hex('global|anon|POST|/idem/require|k-in-progress');
    await h.deps.pg.idempotency.checkOrAcquire(
      scopedInProgress,
      h.deps.crypto.sha256Hex('{}'),
      60,
    );
    const inProgRes = await micro.request('/idem/require', {
      method: 'POST',
      headers: { 'idempotency-key': 'k-in-progress' },
      body: '{}',
    });
    expect(inProgRes.status).toBe(409);

    // Direct middleware catch branch (when inner next() rejects) + authed idempotency key scope
    expect(
      (
        await micro.request('/idem-authed/ok', {
          method: 'POST',
          headers: { 'idempotency-key': 'k-authed-1' },
          body: '{}',
        })
      ).status,
    ).toBe(200);

    const idemMw = idempotencyMiddleware(h.deps);
    const fakeReq = new Request('http://localhost/idem-catch', { method: 'POST', body: '{}' });
    const fakeCtx = {
      req: {
        method: 'POST',
        path: '/idem-catch',
        header: (name: string) => (name.toLowerCase() === 'idempotency-key' ? 'k-catch-1' : undefined),
        param: () => undefined,
        raw: fakeReq,
      },
      get: () => null,
      set: () => {},
    } as unknown as Parameters<typeof idemMw>[0];
    await expect(
      idemMw(fakeCtx, () => Promise.reject(new Error('inner-next-failure'))),
    ).rejects.toThrow('inner-next-failure');

    // readyz 503 when query throws
    const brokenReadyApp = createApiApp({
      ...h.deps,
      pg: {
        ...h.deps.pg,
        pglite: {
          query: () => Promise.reject(new Error('db down')),
        } as unknown as PGlite,
      },
    });
    expect((await brokenReadyApp.request('/api/v1/readyz')).status).toBe(503);
  });

  it('covers platform org provisioning, invitations, registration, cookie/bearer auth, MFA, logout, and GDPR shred', async () => {
    // Non-super-admin cannot list platform orgs
    const nonSuperRes = await h.app.request('/api/v1/platform/orgs');
    expect(nonSuperRes.status).toBe(401);

    // Public signup disabled by default
    const regBlocked = await h.app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: 'public@example.com',
        password: 'VeryStrongPassword!123',
        display_name: 'Public User',
      }),
    });
    expect(regBlocked.status).toBe(403);

    // Create org via platform super admin
    const createOrgRes = await h.app.request('/api/v1/platform/orgs', {
      method: 'POST',
      headers: jsonHeaders(superAdminToken),
      body: JSON.stringify({
        slug: 'acme-uni',
        name: 'Acme University',
        data_residency_region: 'US',
        plan_tier: 'institution',
        admin_email: 'admin@acme.edu',
      }),
    });
    expect(createOrgRes.status).toBe(201);
    const orgPayload = (await createOrgRes.json()) as {
      organization: { id: string };
      admin_user_id: string;
    };
    orgId = orgPayload.organization.id;
    orgAdminUserId = orgPayload.admin_user_id;

    // Duplicate slug -> 409
    const dupOrgRes = await h.app.request('/api/v1/platform/orgs', {
      method: 'POST',
      headers: jsonHeaders(superAdminToken),
      body: JSON.stringify({
        slug: 'acme-uni',
        name: 'Dup',
        admin_email: 'admin@acme.edu',
      }),
    });
    expect(dupOrgRes.status).toBe(409);

    // List & update platform orgs (plus 404 on missing org)
    const listOrgsRes = await h.app.request('/api/v1/platform/orgs', {
      headers: { authorization: `Bearer ${superAdminToken}` },
    });
    expect(listOrgsRes.status).toBe(200);
    expect(((await listOrgsRes.json()) as { items: unknown[] }).items).toHaveLength(1);

    expect(
      (
        await h.app.request(`/api/v1/platform/orgs/${generateUuidV7(BASE_TS)}`, {
          method: 'PATCH',
          headers: jsonHeaders(superAdminToken),
          body: JSON.stringify({ name: 'Missing' }),
        })
      ).status,
    ).toBe(404);

    // Create second org reusing existing admin email, then suspend it
    const org2Res = await h.app.request('/api/v1/platform/orgs', {
      method: 'POST',
      headers: jsonHeaders(superAdminToken),
      body: JSON.stringify({
        slug: 'acme-secondary',
        name: 'Acme Secondary',
        admin_email: 'admin@acme.edu',
      }),
    });
    expect(org2Res.status).toBe(201);
    const org2Id = ((await org2Res.json()) as { organization: { id: string } }).organization.id;
    const suspRes = await h.app.request(`/api/v1/platform/orgs/${org2Id}`, {
      method: 'PATCH',
      headers: jsonHeaders(superAdminToken),
      body: JSON.stringify({ name: 'Acme Secondary Suspended', status: 'suspended' }),
    });
    expect(suspRes.status).toBe(200);
    // Single-field PATCH /platform/orgs/:orgId (name-only & status-only)
    expect(
      (
        await h.app.request(`/api/v1/platform/orgs/${org2Id}`, {
          method: 'PATCH',
          headers: jsonHeaders(superAdminToken),
          body: JSON.stringify({ name: 'Acme Secondary Renamed' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`/api/v1/platform/orgs/${org2Id}`, {
          method: 'PATCH',
          headers: jsonHeaders(superAdminToken),
          body: JSON.stringify({ status: 'active' }),
        })
      ).status,
    ).toBe(200);

    // Admin user was created without password; invite them OR set invite token on a new admin, OR test orgAdmin via invitation accept!
    // Wait: let's invite a second ORG_ADMIN and register with org_invite_token, AND accept invite for existing admin@acme.edu!
    const adminUser = (await h.deps.pg.users.findById(orgAdminUserId))!;
    const adminPasswordHash = await h.deps.hasher.hash('OrgAdminPass!123');
    await h.deps.pg.users.save({ ...adminUser, password_hash: adminPasswordHash });

    // Wrong password -> 401
    expect(
      (
        await h.app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ email: 'admin@acme.edu', password: 'WrongPassword!' }),
        })
      ).status,
    ).toBe(401);

    // Login as orgAdmin -> check __Host-qs_sid cookie & Cache-Control: no-store
    const adminLoginRes = await h.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ email: 'admin@acme.edu', password: 'OrgAdminPass!123' }),
    });
    expect(adminLoginRes.status).toBe(200);
    expect(adminLoginRes.headers.get('cache-control')).toBe('no-store');
    const setCookieHeader = adminLoginRes.headers.get('set-cookie') ?? '';
    expect(setCookieHeader).toContain('__Host-qs_sid=');
    const cookieValue = setCookieHeader.split('__Host-qs_sid=')[1]!.split(';')[0]!;
    const adminLoginBody = (await adminLoginRes.json()) as { access_token: string };
    orgAdminToken = adminLoginBody.access_token;

    // Platform super admin cannot call tenant-scoped org update without membership (403)
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}`, {
          headers: { authorization: `Bearer ${superAdminToken}` },
        })
      ).status,
    ).toBe(403);

    // OrgAdmin calling /platform/orgs -> 403
    expect(
      (
        await h.app.request('/api/v1/platform/orgs', {
          headers: { authorization: `Bearer ${orgAdminToken}` },
        })
      ).status,
    ).toBe(403);

    // Auth via __Host-qs_sid cookie works on /api/v1/me and /api/v1/orgs/:orgId
    const meCookieRes = await h.app.request('/api/v1/me', {
      headers: { cookie: `__Host-qs_sid=${cookieValue}` },
    });
    expect(meCookieRes.status).toBe(200);
    expect(((await meCookieRes.json()) as { email: string }).email).toBe('admin@acme.edu');

    // Enroll MFA -> login returns mfa_required: true -> verify with TOTP and backup code
    const enrollRes = await h.app.request('/api/v1/auth/mfa/enroll', {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: '{}',
    });
    expect(enrollRes.status).toBe(200);
    const enrollBody = (await enrollRes.json()) as { secret: string; backup_codes: string[] };
    orgAdminSecret = enrollBody.secret;
    orgAdminBackupCodes = enrollBody.backup_codes;

    const mfaLoginRes = await h.app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ email: 'admin@acme.edu', password: 'OrgAdminPass!123' }),
    });
    expect(mfaLoginRes.status).toBe(200);
    const mfaLoginBody = (await mfaLoginRes.json()) as {
      mfa_required: boolean;
      mfa_challenge_token: string;
    };
    expect(mfaLoginBody.mfa_required).toBe(true);

    // Expired/missing challenge -> 401
    expect(
      (
        await h.app.request('/api/v1/auth/mfa/verify', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            challenge_token: 'nonexistent-challenge-token-000',
            code: '000000',
            method: 'totp',
          }),
        })
      ).status,
    ).toBe(401);

    // Wrong code -> 401
    expect(
      (
        await h.app.request('/api/v1/auth/mfa/verify', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            challenge_token: mfaLoginBody.mfa_challenge_token,
            code: '000000',
            method: 'totp',
          }),
        })
      ).status,
    ).toBe(401);

    // Valid TOTP code -> 200
    const totpCode = h.deps.totp.generateCode(orgAdminSecret, h.getNow());
    const verifyTotpRes = await h.app.request('/api/v1/auth/mfa/verify', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        challenge_token: mfaLoginBody.mfa_challenge_token,
        code: totpCode,
        method: 'totp',
      }),
    });
    expect(verifyTotpRes.status).toBe(200);
    orgAdminToken = ((await verifyTotpRes.json()) as { access_token: string }).access_token;

    // Second MFA login -> verify with single-use backup code
    const mfaLogin2 = (await (
      await h.app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ email: 'admin@acme.edu', password: 'OrgAdminPass!123' }),
      })
    ).json()) as { mfa_challenge_token: string };
    const verifyBackupRes = await h.app.request('/api/v1/auth/mfa/verify', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        challenge_token: mfaLogin2.mfa_challenge_token,
        code: orgAdminBackupCodes[0]!,
        method: 'backup_code',
      }),
    });
    expect(verifyBackupRes.status).toBe(200);
    orgAdminToken = ((await verifyBackupRes.json()) as { access_token: string }).access_token;

    // Public signup enabled via platform/config -> register candidate without invite
    const platCfgRes = await h.app.request('/api/v1/platform/config', {
      method: 'PATCH',
      headers: jsonHeaders(superAdminToken),
      body: JSON.stringify({
        entries: [
          {
            key: 'public_signup_enabled',
            value: true,
            override_policy: 'optional',
          },
          {
            key: 'min_password_length',
            value: 12,
            override_policy: 'not_allowed',
            floor: { kind: 'min_number', min: 12 },
          },
        ],
      }),
    });
    expect(platCfgRes.status).toBe(200);
    // Also seed security_policy platform row to allow public signup in /auth/register
    await h.deps.pg.platformAdmin.upsertPlatformIntegrationConfig({
      id: generateUuidV7(h.advanceTime(1)),
      org_id: null,
      category: 'security_policy',
      provider_key: 'platform_config',
      override_policy: 'optional',
      is_enabled: true,
      config_public_json: { public_signup_enabled: true },
      secrets_envelope_encrypted: null,
      secret_key_version: 0,
      last_tested_at_ms: null,
      updated_at_ms: h.getNow(),
    });

    const pubRegRes = await h.app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: 'solo@example.com',
        password: 'SoloStrongPassword!123',
        display_name: 'Solo User',
      }),
    });
    expect(pubRegRes.status).toBe(201);
    const soloToken = ((await pubRegRes.json()) as { access_token: string }).access_token;

    // Duplicate email -> 409
    expect(
      (
        await h.app.request('/api/v1/auth/register', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            email: 'solo@example.com',
            password: 'SoloStrongPassword!123',
            display_name: 'Solo Dup',
          }),
        })
      ).status,
    ).toBe(409);

    // Solo user has no org context -> calling tenant endpoint returns 403 ORG_CONTEXT_REQUIRED (and blank x-qs-org-id falls through)
    expect(
      (
        await h.app.request('/api/v1/candidate/assessments', {
          headers: { authorization: `Bearer ${soloToken}`, 'x-qs-org-id': '   ' },
        })
      ).status,
    ).toBe(403);
    // Valid x-qs-org-id for non-member -> 403 FORBIDDEN_ORG_ACCESS
    expect(
      (
        await h.app.request('/api/v1/candidate/assessments', {
          headers: { authorization: `Bearer ${soloToken}`, 'x-qs-org-id': orgId },
        })
      ).status,
    ).toBe(403);

    // ZodError root path ('body') and field path on /platform/orgs
    expect(
      (
        await h.app.request('/api/v1/platform/orgs', {
          method: 'POST',
          headers: jsonHeaders(superAdminToken),
          body: JSON.stringify([]),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await h.app.request('/api/v1/platform/orgs', {
          method: 'POST',
          headers: jsonHeaders(superAdminToken),
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(422);

    // Candidate role cannot read OpenAPI
    expect(
      (
        await h.app.request('/api/v1/openapi.json', {
          headers: { authorization: `Bearer ${soloToken}` },
        })
      ).status,
    ).toBe(403);

    // Logout bumps session_epoch -> soloToken is rejected
    const logoutRes = await h.app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: jsonHeaders(soloToken),
      body: '{}',
    });
    expect(logoutRes.status).toBe(200);
    expect(
      (
        await h.app.request('/api/v1/me', {
          headers: { authorization: `Bearer ${soloToken}` },
        })
      ).status,
    ).toBe(401);
  });

  it('covers org settings WCAG contrast, hybrid custom roles, invitations, member role updates & last-admin guard', async () => {
    // GET & PATCH /orgs/:orgId
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}`, {
          headers: { authorization: `Bearer ${orgAdminToken}` },
        })
      ).status,
    ).toBe(200);

    // OrgAdmin cannot patch status
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ status: 'suspended' }),
        })
      ).status,
    ).toBe(403);

    // Low-contrast brand color -> 422
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ branding: { brand_primary: '#CCCCCC' } }),
        })
      ).status,
    ).toBe(422);

    // Valid high-contrast WCAG AA/AAA branding -> 200 (full, brand_accent-only, brand_primary-only)
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({
            name: 'Acme University Verified',
            branding: { brand_primary: '#1E40AF', brand_accent: '#0F766E' },
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ branding: { brand_accent: '#0F766E' } }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ branding: { brand_primary: '#1E40AF' } }),
        })
      ).status,
    ).toBe(200);

    // Permissions & Roles
    const permRes = await h.app.request(`/api/v1/orgs/${orgId}/permissions`, {
      headers: { authorization: `Bearer ${orgAdminToken}` },
    });
    expect(permRes.status).toBe(200);

    const listRolesRes = await h.app.request(`/api/v1/orgs/${orgId}/roles`, {
      headers: { authorization: `Bearer ${orgAdminToken}` },
    });
    expect(listRolesRes.status).toBe(200);
    const systemRoles = ((await listRolesRes.json()) as {
      roles: Array<{ id: string; role_key: string; is_system_role: boolean }>;
    }).roles;
    const examCreatorRole = systemRoles.find((r) => r.role_key === 'EXAM_CREATOR')!;

    // Create custom role
    const createRoleRes = await h.app.request(`/api/v1/orgs/${orgId}/roles`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({
        role_key: 'GRADER_SPECIALIST',
        display_name: 'Grader Specialist',
        description: 'Manual grading only',
        permissions: [
          { resource: 'assessment', action: 'read' },
          { resource: 'manual_grading', action: 'read' },
          { resource: 'manual_grading', action: 'update' },
        ],
      }),
    });
    expect(createRoleRes.status).toBe(201);
    customRoleId = ((await createRoleRes.json()) as { role: { id: string } }).role.id;

    // Escalation attempt -> 403
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles`, {
          method: 'POST',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({
            role_key: 'BAD_ESCALATION',
            display_name: 'Bad Role',
            permissions: [{ resource: 'organization', action: 'delete' }],
          }),
        })
      ).status,
    ).toBe(403);

    // Clone role (system role + missing role 404)
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${generateUuidV7(BASE_TS)}/clone`, {
          method: 'POST',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ role_key: 'CLONE_MISSING', display_name: 'Missing' }),
        })
      ).status,
    ).toBe(404);

    const cloneRes = await h.app.request(`/api/v1/orgs/${orgId}/roles/${examCreatorRole.id}/clone`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({ role_key: 'CREATOR_CLONE', display_name: 'Creator Clone' }),
    });
    expect(cloneRes.status).toBe(201);
    const clonedRoleId = ((await cloneRes.json()) as { role: { id: string } }).role.id;

    // PATCH role (404 missing, 403 system immutable, 200 custom update with & without permissions)
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${generateUuidV7(BASE_TS)}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ display_name: 'No' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${examCreatorRole.id}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ display_name: 'Hacked' }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${clonedRoleId}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ display_name: 'Creator Clone v2' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${customRoleId}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({
            permissions: [
              { resource: 'assessment', action: 'read' },
              { resource: 'manual_grading', action: 'read' },
              { resource: 'results', action: 'read' },
              { resource: 'org_users', action: 'create' },
              { resource: 'org_users', action: 'update' },
            ],
          }),
        })
      ).status,
    ).toBe(200);

    // Invitations (404 unknown role, 409 already active, 201 valid invite)
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/invitations`, {
          method: 'POST',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({
            invitations: [{ email: 'x@acme.edu', role_key: 'NO_SUCH_ROLE' }],
          }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/invitations`, {
          method: 'POST',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({
            invitations: [{ email: 'admin@acme.edu', role_key: 'CANDIDATE' }],
          }),
        })
      ).status,
    ).toBe(409);

    const invRes = await h.app.request(`/api/v1/orgs/${orgId}/invitations`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({
        invitations: [
          { email: 'grader@acme.edu', role_key: 'GRADER_SPECIALIST' },
          { email: 'creator@acme.edu', role_key: 'EXAM_CREATOR' },
        ],
      }),
    });
    expect(invRes.status).toBe(201);
    const invBody = (await invRes.json()) as {
      invitations: Array<{ membership_id: string; email: string; invite_token: string }>;
    };
    const graderInvite = invBody.invitations[0]!;
    const creatorInvite = invBody.invitations[1]!;

    // Delete custom role while assigned -> 409 ROLE_IN_USE
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${customRoleId}`, {
          method: 'DELETE',
          headers: jsonHeaders(orgAdminToken),
        })
      ).status,
    ).toBe(409);

    // Delete unassigned cloned role -> 200, missing role -> 404
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${clonedRoleId}`, {
          method: 'DELETE',
          headers: jsonHeaders(orgAdminToken),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/roles/${clonedRoleId}`, {
          method: 'DELETE',
          headers: jsonHeaders(orgAdminToken),
        })
      ).status,
    ).toBe(404);

    // Grader completes registration via org_invite_token!
    const graderRegRes = await h.app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: 'grader@acme.edu',
        password: 'GraderPassword!123',
        display_name: 'Grader One',
        org_invite_token: graderInvite.invite_token,
      }),
    });
    expect(graderRegRes.status).toBe(201);
    const graderToken = ((await graderRegRes.json()) as { access_token: string }).access_token;

    // Grader token loads custom role permissions in tenantContextMiddleware!
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members`, {
          headers: { authorization: `Bearer ${graderToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/assessments`, {
          headers: { authorization: `Bearer ${graderToken}` },
        })
      ).status,
    ).toBe(200);

    // Invalid invite token on register & accept -> 422
    expect(
      (
        await h.app.request('/api/v1/auth/register', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            email: 'badinv@acme.edu',
            password: 'StrongPassword!123',
            display_name: 'Bad Inv',
            org_invite_token: 'invalid-invite-token-1234',
          }),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await h.app.request('/api/v1/auth/invitations/accept', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ token: 'invalid-invite-token-1234' }),
        })
      ).status,
    ).toBe(422);

    // Creator accepts invite via /auth/invitations/accept
    const acceptRes = await h.app.request('/api/v1/auth/invitations/accept', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        token: creatorInvite.invite_token,
        display_name: 'Creator One',
        password: 'CreatorPassword!123',
      }),
    });
    expect(acceptRes.status).toBe(200);

    // Members list + PATCH/DELETE member + Last ORG_ADMIN guard
    const membersRes = await h.app.request(`/api/v1/orgs/${orgId}/members`, {
      headers: { authorization: `Bearer ${orgAdminToken}` },
    });
    expect(membersRes.status).toBe(200);
    const membersList = ((await membersRes.json()) as {
      items: Array<{ id: string; user_id: string; role_key: string }>;
    }).items;
    const adminMember = membersList.find((m) => m.user_id === orgAdminUserId)!;

    // Last ORG_ADMIN cannot be downgraded or deleted (409)
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members/${adminMember.id}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ role_key: 'CANDIDATE' }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members/${adminMember.id}`, {
          method: 'DELETE',
          headers: jsonHeaders(orgAdminToken),
        })
      ).status,
    ).toBe(409);

    // Missing member -> 404, missing role -> 404
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members/${generateUuidV7(BASE_TS)}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ role_key: 'CANDIDATE' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members/${graderInvite.membership_id}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ role_key: 'NON_EXISTENT_ROLE' }),
        })
      ).status,
    ).toBe(404);

    // Non-ORG_ADMIN with org_users:create/update cannot invite or assign ORG_ADMIN (anti-escalation)
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/invitations`, {
          method: 'POST',
          headers: jsonHeaders(graderToken),
          body: JSON.stringify({
            invitations: [{ email: 'esc@acme.edu', role_key: 'ORG_ADMIN' }],
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members/${creatorInvite.membership_id}`, {
          method: 'PATCH',
          headers: jsonHeaders(graderToken),
          body: JSON.stringify({ role_key: 'ORG_ADMIN' }),
        })
      ).status,
    ).toBe(403);

    // Update grader to CANDIDATE & then revoke membership
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members/${graderInvite.membership_id}`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ role_key: 'CANDIDATE' }),
        })
      ).status,
    ).toBe(200);
    // Old graderToken is now revoked because session_epoch bumped!
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/assessments`, {
          headers: { authorization: `Bearer ${graderToken}` },
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/members/${graderInvite.membership_id}`, {
          method: 'DELETE',
          headers: jsonHeaders(orgAdminToken),
        })
      ).status,
    ).toBe(200);

    // If a member points to a deleted custom role, tenantContextMiddleware returns 403 ROLE_NOT_FOUND
    const brokenRoleMemberId = creatorInvite.membership_id;
    const creatorMembership = (await h.deps.pg.memberships.findByUserAndOrg(
      (await h.deps.pg.users.findByEmailHmac(
        h.deps.crypto.hmacSha256Hex(Buffer.from(h.deps.internalJobSecret, 'utf8'), 'creator@acme.edu'),
      ))!.id,
      orgId,
    ))!;
    await h.deps.pg.memberships.save(
      {
        orgId,
        actorUserId: orgAdminUserId,
        roles: ['ORG_ADMIN'],
        sessionId: generateUuidV7(BASE_TS),
        sessionEpoch: 1,
        traceId: 't-broken-role',
      },
      {
        ...creatorMembership,
        id: brokenRoleMemberId,
        role_id: generateUuidV7(BASE_TS),
        role_key: 'MISSING_CUSTOM_ROLE',
      },
    );
    const creatorLogin = (await (
      await h.app.request('/api/v1/auth/login', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ email: 'creator@acme.edu', password: 'CreatorPassword!123' }),
      })
    ).json()) as { access_token: string };
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/assessments`, {
          headers: { authorization: `Bearer ${creatorLogin.access_token}` },
        })
      ).status,
    ).toBe(403);
  });

  it('covers 3-tier config resolution, security floors, write-only SSRF-safe integrations, rotation, test, audit logs & usage', async () => {
    // Platform config GET
    expect(
      (
        await h.app.request('/api/v1/platform/config', {
          headers: { authorization: `Bearer ${superAdminToken}` },
        })
      ).status,
    ).toBe(200);

    // Org config GET & PATCH (unknown key -> 404, floor violation -> 422, valid override -> 200)
    const orgCfgBefore = await h.app.request(`/api/v1/orgs/${orgId}/config`, {
      headers: { authorization: `Bearer ${orgAdminToken}` },
    });
    expect(orgCfgBefore.status).toBe(200);

    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/config`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ overrides: { no_such_key: true } }),
        })
      ).status,
    ).toBe(404);

    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/config`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ overrides: { min_password_length: 8 } }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/config`, {
          method: 'PATCH',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({ overrides: { public_signup_enabled: false } }),
        })
      ).status,
    ).toBe(200);

    const orgCfgAfter = (await (
      await h.app.request(`/api/v1/orgs/${orgId}/config`, {
        headers: { authorization: `Bearer ${orgAdminToken}` },
      })
    ).json()) as { entries: Array<{ key: string; value: unknown; source: string }> };
    expect(orgCfgAfter.entries.find((e) => e.key === 'public_signup_enabled')?.source).toBe(
      'org_override',
    );

    // Integrations: SSRF block on http://127.0.0.1, valid https://93.184.216.34, write-only hint, update preserving secret, rotate, test
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/integrations/webhook`, {
          method: 'PUT',
          headers: jsonHeaders(orgAdminToken),
          body: JSON.stringify({
            provider_key: 'custom-webhook',
            is_enabled: true,
            config_public: { webhook_url: 'http://127.0.0.1:8080/hook' },
          }),
        })
      ).status,
    ).toBe(422);

    // Rotate / test missing integration -> 404
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/integrations/webhook/rotate`, {
          method: 'POST',
          headers: jsonHeaders(orgAdminToken),
          body: '{}',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/integrations/webhook/test`, {
          method: 'POST',
          headers: jsonHeaders(orgAdminToken),
          body: '{}',
        })
      ).status,
    ).toBe(404);

    // Put integration with secret + valid public IP URL
    const putIntRes = await h.app.request(`/api/v1/orgs/${orgId}/integrations/webhook`, {
      method: 'PUT',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({
        provider_key: 'custom-webhook',
        is_enabled: true,
        config_public: { webhook_url: 'https://93.184.216.34/hook' },
        secret_payload: 'whsec_super_secret_9876',
      }),
    });
    expect(putIntRes.status).toBe(200);
    const putIntBody = (await putIntRes.json()) as {
      integration: { has_secret: boolean; secret_hint: string; key_version: number };
    };
    expect(putIntBody.integration.has_secret).toBe(true);
    expect(putIntBody.integration.secret_hint).toBe('••••9876');
    expect(putIntBody.integration.key_version).toBe(1);

    // Update public config without secret -> preserves existing secret & hint
    const updateIntRes = await h.app.request(`/api/v1/orgs/${orgId}/integrations/webhook`, {
      method: 'PUT',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({
        provider_key: 'custom-webhook',
        is_enabled: true,
        config_public: { endpoint_url: 'https://93.184.216.34/hook-v2' },
      }),
    });
    expect(updateIntRes.status).toBe(200);

    // Rotate secret -> key_version becomes 2
    const rotateRes = await h.app.request(`/api/v1/orgs/${orgId}/integrations/webhook/rotate`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: '{}',
    });
    expect(rotateRes.status).toBe(200);
    expect(
      ((await rotateRes.json()) as { integration: { key_version: number } }).integration.key_version,
    ).toBe(2);

    // Test integration -> 200 ok
    const testRes = await h.app.request(`/api/v1/orgs/${orgId}/integrations/webhook/test`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: '{}',
    });
    expect(testRes.status).toBe(200);

    // Put integration without URL & without secret + test it (exercises null secret_hint & null URL branch)
    const putNoSecretRes = await h.app.request(`/api/v1/orgs/${orgId}/integrations/storage`, {
      method: 'PUT',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({
        provider_key: 'local-storage',
        is_enabled: true,
        config_public: {},
      }),
    });
    expect(putNoSecretRes.status).toBe(200);
    expect(
      ((await putNoSecretRes.json()) as { integration: { has_secret: boolean; secret_hint: null } })
        .integration.secret_hint,
    ).toBeNull();
    expect(
      (
        await h.app.request(`/api/v1/orgs/${orgId}/integrations/storage/test`, {
          method: 'POST',
          headers: jsonHeaders(orgAdminToken),
          body: '{}',
        })
      ).status,
    ).toBe(200);

    // List integrations -> write-only, never exposes ciphertext
    const listIntRes = await h.app.request(`/api/v1/orgs/${orgId}/integrations`, {
      headers: { authorization: `Bearer ${orgAdminToken}` },
    });
    expect(listIntRes.status).toBe(200);
    const listIntText = await listIntRes.text();
    expect(listIntText).not.toContain('whsec_super_secret_9876');

    // Audit logs (with verify_chain=true, cursor pagination, and single-page hasMore=false) + usage
    const auditSingle = await h.app.request(`/api/v1/orgs/${orgId}/audit-logs?limit=50`, {
      headers: { authorization: `Bearer ${orgAdminToken}` },
    });
    expect(auditSingle.status).toBe(200);
    expect(((await auditSingle.json()) as { has_more: boolean }).has_more).toBe(false);

    const auditPage1 = await h.app.request(
      `/api/v1/orgs/${orgId}/audit-logs?limit=2&verify_chain=true`,
      { headers: { authorization: `Bearer ${orgAdminToken}` } },
    );
    expect(auditPage1.status).toBe(200);
    const auditBody1 = (await auditPage1.json()) as {
      items: Array<{ id: string }>;
      next_cursor: string | null;
      has_more: boolean;
      chain_valid: boolean | null;
    };
    expect(auditBody1.chain_valid).toBe(true);
    expect(auditBody1.has_more).toBe(true);

    const auditPage2 = await h.app.request(
      `/api/v1/orgs/${orgId}/audit-logs?limit=2&cursor=${auditBody1.next_cursor}`,
      { headers: { authorization: `Bearer ${orgAdminToken}` } },
    );
    expect(auditPage2.status).toBe(200);
    expect(((await auditPage2.json()) as { chain_valid: boolean | null }).chain_valid).toBeNull();

    const usageRes = await h.app.request(`/api/v1/orgs/${orgId}/usage`, {
      headers: { authorization: `Bearer ${orgAdminToken}` },
    });
    expect(usageRes.status).toBe(200);
    expect(
      ((await usageRes.json()) as { counts: { active_members: number } }).counts.active_members,
    ).toBeGreaterThanOrEqual(1);

    // Also verify /me when user's DEK is shredded -> returns null PII
    const adminEntity = (await h.deps.pg.users.findById(orgAdminUserId))!;
    await h.deps.userDeks.shredUserDek(adminEntity.user_dek_id!);
    const shreddedMe = (await (
      await h.app.request('/api/v1/me', {
        headers: { authorization: `Bearer ${orgAdminToken}` },
      })
    ).json()) as { email: string | null; display_name: string | null };
    expect(shreddedMe.email).toBeNull();
    expect(shreddedMe.display_name).toBeNull();

    // Additional auth/invite edge cases:
    // 1. Re-inviting already-invited user + PATCH pending invited member (invite_expires_at_ms !== null)
    const invPending1 = (await (
      await h.app.request(`/api/v1/orgs/${orgId}/invitations`, {
        method: 'POST',
        headers: jsonHeaders(orgAdminToken),
        body: JSON.stringify({
          invitations: [{ email: 'pending1@acme.edu', role_key: 'CANDIDATE' }],
        }),
      })
    ).json()) as { invitations: Array<{ membership_id: string; invite_token: string }> };

    // Unverified mailer domain silently caught during invitation
    const unverifiedMailApp = createApiApp({
      ...h.deps,
      mailer: new MailerAdapter({ verifiedSenderDomains: ['other.example'] }),
    });
    const invReissue = await unverifiedMailApp.request(`/api/v1/orgs/${orgId}/invitations`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({
        invitations: [{ email: 'pending1@acme.edu', role_key: 'INVIGILATOR' }],
      }),
    });
    expect(invReissue.status).toBe(201);
    const invPending1Reissued = (await invReissue.json()) as {
      invitations: Array<{ membership_id: string; invite_token: string }>;
    };

    // PATCH pending invited member (reads non-null invite_expires_at_ms in findOrgMemberById)
    expect(
      (
        await h.app.request(
          `/api/v1/orgs/${orgId}/members/${invPending1.invitations[0]!.membership_id}`,
          {
            method: 'PATCH',
            headers: jsonHeaders(orgAdminToken),
            body: JSON.stringify({ role_key: 'CANDIDATE' }),
          },
        )
      ).status,
    ).toBe(200);

    // Accept invite with { token } only (no display_name, no password)
    expect(
      (
        await h.app.request('/api/v1/auth/invitations/accept', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ token: invPending1Reissued.invitations[0]!.invite_token }),
        })
      ).status,
    ).toBe(200);

    // Accept invite with display_name-only, password-only, and locked user -> 403
    const invVariants = (await (
      await h.app.request(`/api/v1/orgs/${orgId}/invitations`, {
        method: 'POST',
        headers: jsonHeaders(orgAdminToken),
        body: JSON.stringify({
          invitations: [
            { email: 'disp-only@acme.edu', role_key: 'CANDIDATE' },
            { email: 'pass-only@acme.edu', role_key: 'CANDIDATE' },
            { email: 'locked-inv@acme.edu', role_key: 'CANDIDATE' },
            { email: 'nodek-reg@acme.edu', role_key: 'CANDIDATE' },
          ],
        }),
      })
    ).json()) as { invitations: Array<{ invite_token: string }> };

    expect(
      (
        await h.app.request('/api/v1/auth/invitations/accept', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            token: invVariants.invitations[0]!.invite_token,
            display_name: 'Display Only',
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await h.app.request('/api/v1/auth/invitations/accept', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            token: invVariants.invitations[1]!.invite_token,
            password: 'PasswordOnly!123',
          }),
        })
      ).status,
    ).toBe(200);

    // Locked invited user on /invitations/accept -> 403 USER_NOT_ACTIVE, on /login -> 401
    const lockedUser = (await h.deps.pg.users.findByEmailHmac(
      h.deps.crypto.hmacSha256Hex(
        Buffer.from(h.deps.internalJobSecret, 'utf8'),
        'locked-inv@acme.edu',
      ),
    ))!;
    await h.deps.pg.users.save({
      ...lockedUser,
      status: 'locked',
      password_hash: await h.deps.hasher.hash('LockedPass!123'),
    });
    expect(
      (
        await h.app.request('/api/v1/auth/invitations/accept', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ token: invVariants.invitations[2]!.invite_token }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await h.app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ email: 'locked-inv@acme.edu', password: 'LockedPass!123' }),
        })
      ).status,
    ).toBe(401);

    // MFA challenge for user subsequently locked before /mfa/verify -> 401 MFA_NOT_ENROLLED
    await h.deps.pg.cache.setJson('mfa:locked-mfa-challenge-000', { userId: lockedUser.id }, 60);
    expect(
      (
        await h.app.request('/api/v1/auth/mfa/verify', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            challenge_token: 'locked-mfa-challenge-000',
            code: '123456',
            method: 'totp',
          }),
        })
      ).status,
    ).toBe(401);
  });

  it('isolates Idempotency-Key across distinct authenticated actors and orgs on createApiApp', async () => {
    const invRes = await h.app.request(`/api/v1/orgs/${orgId}/invitations`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken),
      body: JSON.stringify({
        invitations: [{ email: 'idem-user-b@acme.edu', role_key: 'EXAM_CREATOR' }],
      }),
    });
    expect(invRes.status).toBe(201);
    const invToken = (
      (await invRes.json()) as { invitations: Array<{ invite_token: string }> }
    ).invitations[0]!.invite_token;

    const regB = await h.app.request('/api/v1/auth/register', {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({
        email: 'idem-user-b@acme.edu',
        password: 'IdemUserBPass!123',
        display_name: 'Idem User B',
        org_invite_token: invToken,
      }),
    });
    expect(regB.status).toBe(201);
    const userBToken = ((await regB.json()) as { access_token: string }).access_token;

    const sharedKey = 'shared-idem-key-cross-actor';
    const payloadA = JSON.stringify({ kind: 'subject', name: 'Idem Cat A', slug: 'idem-cat-a' });
    const payloadB = JSON.stringify({ kind: 'subject', name: 'Idem Cat B', slug: 'idem-cat-b' });

    const resA1 = await h.app.request(`/api/v1/orgs/${orgId}/categories`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken, { 'idempotency-key': sharedKey }),
      body: payloadA,
    });
    expect(resA1.status).toBe(201);
    expect(resA1.headers.get('idempotent-replayed')).toBeNull();
    const catA1 = (await resA1.json()) as { id: string };

    // Same actor + same key + same body -> replayed
    const resA2 = await h.app.request(`/api/v1/orgs/${orgId}/categories`, {
      method: 'POST',
      headers: jsonHeaders(orgAdminToken, { 'idempotency-key': sharedKey }),
      body: payloadA,
    });
    expect(resA2.status).toBe(201);
    expect(resA2.headers.get('idempotent-replayed')).toBe('true');
    expect(((await resA2.json()) as { id: string }).id).toBe(catA1.id);

    // Different actor (User B) + SAME Idempotency-Key + SAME path -> fresh execution, zero cache leakage
    const resB = await h.app.request(`/api/v1/orgs/${orgId}/categories`, {
      method: 'POST',
      headers: jsonHeaders(userBToken, { 'idempotency-key': sharedKey }),
      body: payloadB,
    });
    expect(resB.status).toBe(201);
    expect(resB.headers.get('idempotent-replayed')).toBeNull();
    const catB = (await resB.json()) as { id: string };
    expect(catB.id).not.toBe(catA1.id);

    // Also verify authed idempotency on non-/orgs/:orgId path (uses activeOrgId / x-qs-org-id scope)
    const meLogoutTest = await h.app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: jsonHeaders(userBToken, { 'idempotency-key': 'logout-idem-b', 'x-qs-org-id': orgId }),
      body: '{}',
    });
    expect(meLogoutTest.status).toBe(200);
  });
});

// Keep SHA-256 helper reference unused-clean if needed
void createHash;
