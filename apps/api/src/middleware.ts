import {
  type ActionType,
  PROBLEM_JSON_CONTENT_TYPE,
  type PermissionGrant,
  type ResourceType,
  createProblemDetail,
  internalErrorProblem,
  tooManyRequestsProblem,
  unprocessableProblem,
} from '@quizsentinel/contracts';
import {
  DomainError,
  assertPermission,
  createTenantContext,
  generateUuidV7,
  isSystemRoleKey,
} from '@quizsentinel/domain';
import type { SessionRecord } from '@quizsentinel/ports';
import type { Context, ErrorHandler, MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ZodError, type z } from 'zod';
import { type ApiDeps, type AppEnv, requireAuthSession, requireTenantCtx } from './context.js';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const IDEMPOTENCY_TTL_SECONDS = 86_400;

const HTTP_STATUS_TITLES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  410: 'Gone',
  413: 'Payload Too Large',
  415: 'Unsupported Media Type',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
};

export function requestIdMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const incoming = c.req.header('x-request-id')?.trim();
    const requestId = incoming && incoming.length > 0 ? incoming : generateUuidV7();
    c.set('requestId', requestId);
    c.set('authSession', null);
    c.set('tenantCtx', null);
    c.set('idempotencyKey', null);
    c.header('X-Request-Id', requestId);
    await next();
  };
}

export function securityHeadersMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    if (c.req.path.includes('/auth') || c.req.path.includes('/sessions')) {
      c.header('Cache-Control', 'no-store');
    }
  };
}

export interface RateLimitMiddlewareOptions {
  readonly limit?: number;
  readonly windowSeconds?: number;
}

function classifyRateLimit(path: string): { routeClass: string; defaultLimit: number } {
  if (path.includes('/auth/')) {
    return { routeClass: 'auth', defaultLimit: 30 };
  }
  if (path.endsWith('/sync')) {
    return { routeClass: 'sync', defaultLimit: 120 };
  }
  return { routeClass: 'api', defaultLimit: 300 };
}

function extractOrgIdFromPath(path: string): string | null {
  const match = /^\/api\/v1\/orgs\/([^/]+)/.exec(path);
  return match ? match[1]! : null;
}

function resolveOrgScope(c: Context<AppEnv>, session: SessionRecord | null): string {
  const pathOrg = extractOrgIdFromPath(c.req.path);
  if (pathOrg) {
    return pathOrg;
  }
  const headerOrgId = (c.req.header('x-qs-org-id') ?? '').trim();
  return headerOrgId || session?.activeOrgId || 'global';
}

export function rateLimitMiddleware(
  deps: ApiDeps,
  options: RateLimitMiddlewareOptions = {},
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { routeClass, defaultLimit } = classifyRateLimit(c.req.path);
    const limit = options.limit ?? defaultLimit;
    const windowSeconds = options.windowSeconds ?? 60;
    const session = c.get('authSession');
    const actor = session?.userId ?? c.req.header('x-forwarded-for') ?? 'anon';
    const orgScope = resolveOrgScope(c, session);
    const bucketKey = `rl:${orgScope}:${routeClass}:${actor}`;
    const result = await deps.pg.rateLimit.consume(bucketKey, limit, windowSeconds);
    if (!result.allowed) {
      const problem = tooManyRequestsProblem('Rate limit exceeded', c.get('requestId'));
      return c.json(problem, 429, {
        'Content-Type': PROBLEM_JSON_CONTENT_TYPE,
        'Retry-After': String(result.retryAfterSeconds),
      });
    }
    await next();
  };
}

function maxPayloadBytesForPath(path: string, defaultMaxBytes: number): number {
  if (path.endsWith('/sync')) {
    return 65_536;
  }
  if (path.includes('/questions/bulk') || path.includes('/questions/import')) {
    return 5_242_880;
  }
  return defaultMaxBytes;
}

export function payloadGuardMiddleware(defaultMaxBytes = 1_048_576): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (MUTATING_METHODS.has(c.req.method)) {
      const contentType = c.req.header('content-type');
      if (contentType !== undefined && !contentType.toLowerCase().startsWith('application/json')) {
        throw new DomainError(
          'UNSUPPORTED_MEDIA_TYPE',
          415,
          'Content-Type must be application/json',
        );
      }
      const maxBytes = maxPayloadBytesForPath(c.req.path, defaultMaxBytes);
      const contentLengthHeader = c.req.header('content-length');
      if (contentLengthHeader !== undefined) {
        const declaredLength = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          throw new DomainError(
            'PAYLOAD_TOO_LARGE',
            413,
            `Request payload exceeds maximum size of ${maxBytes} bytes`,
          );
        }
      }
      const rawBytes = Buffer.byteLength(await c.req.raw.clone().text(), 'utf8');
      if (rawBytes > maxBytes) {
        throw new DomainError(
          'PAYLOAD_TOO_LARGE',
          413,
          `Request payload exceeds maximum size of ${maxBytes} bytes`,
        );
      }
    }
    await next();
  };
}

export function extractAuthToken(c: Context<AppEnv>): string | null {
  const authHeader = c.req.header('authorization');
  if (authHeader !== undefined && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token.length > 0) {
      return token;
    }
  }
  const cookieToken = getCookie(c, '__Host-qs_sid');
  return cookieToken && cookieToken.length > 0 ? cookieToken : null;
}

async function verifyActiveSessionToken(
  deps: ApiDeps,
  token: string,
): Promise<SessionRecord | null> {
  const session = await deps.auth.verifyBearerOrCookieToken(token);
  if (!session) {
    return null;
  }
  const user = await deps.pg.users.findById(session.userId);
  if (!user || user.status !== 'active' || user.session_epoch !== session.sessionEpoch) {
    return null;
  }
  return session;
}

export function optionalAuthContextMiddleware(deps: ApiDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const token = extractAuthToken(c);
    if (token) {
      const session = await verifyActiveSessionToken(deps, token);
      if (session) {
        c.set('authSession', session);
      }
    }
    await next();
  };
}

export function authNMiddleware(deps: ApiDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    let session = c.get('authSession');
    if (!session) {
      const token = extractAuthToken(c);
      if (!token) {
        throw new DomainError('UNAUTHORIZED', 401, 'Authentication token is required');
      }
      session = await verifyActiveSessionToken(deps, token);
      if (!session) {
        throw new DomainError('SESSION_REVOKED', 401, 'Session is invalid, expired, or revoked');
      }
      c.set('authSession', session);
    }
    await next();
  };
}

export function tenantContextMiddleware(deps: ApiDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = requireAuthSession(c);
    const headerOrgId = (c.req.header('x-qs-org-id') ?? '').trim();
    const orgId = c.req.param('orgId') ?? (headerOrgId || session.activeOrgId);
    if (!orgId) {
      throw new DomainError('ORG_CONTEXT_REQUIRED', 403, 'Organization context is required');
    }
    const membership = await deps.pg.memberships.findByUserAndOrg(session.userId, orgId);
    if (!membership || membership.membership_status !== 'active') {
      throw new DomainError(
        'FORBIDDEN_ORG_ACCESS',
        403,
        'User does not have an active membership in this organization',
      );
    }
    const baseCtx = createTenantContext({
      orgId,
      actorUserId: session.userId,
      roles: [membership.role_key],
      sessionId: session.sessionId,
      sessionEpoch: session.sessionEpoch,
      traceId: c.get('requestId'),
    });
    let finalCtx = baseCtx;
    if (!isSystemRoleKey(membership.role_key)) {
      const roleEntity = await deps.rolesRepo.findById(baseCtx, membership.role_id);
      if (!roleEntity) {
        throw new DomainError('ROLE_NOT_FOUND', 403, 'Assigned custom role does not exist');
      }
      finalCtx = createTenantContext({
        orgId,
        actorUserId: session.userId,
        roles: [membership.role_key],
        customPermissions: roleEntity.permissions,
        sessionId: session.sessionId,
        sessionEpoch: session.sessionEpoch,
        traceId: c.get('requestId'),
      });
    }
    c.set('tenantCtx', finalCtx);
    await next();
  };
}

export function requirePermission(
  resource: ResourceType,
  action: ActionType,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const ctx = requireTenantCtx(c);
    assertPermission(ctx, resource, action);
    await next();
  };
}

export function requirePlatformSuperAdmin(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = requireAuthSession(c);
    if (!session.roles.includes('PLATFORM_SUPER_ADMIN')) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'PLATFORM_SUPER_ADMIN role is required for platform operations',
      );
    }
    await next();
  };
}

export function idempotencyMiddleware(deps: ApiDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!MUTATING_METHODS.has(c.req.method)) {
      await next();
      return;
    }
    const key = c.req.header('idempotency-key')?.trim();
    if (!key) {
      await next();
      return;
    }
    const session = c.get('authSession');
    const orgScope = resolveOrgScope(c, session);
    const actorScope = session?.userId ?? 'anon';
    const rawBody = await c.req.raw.clone().text();
    const scopedKey = deps.crypto.sha256Hex(
      `${orgScope}|${actorScope}|${c.req.method}|${c.req.path}|${key}`,
    );
    const payloadHash = deps.crypto.sha256Hex(rawBody);
    const state = await deps.pg.idempotency.checkOrAcquire(
      scopedKey,
      payloadHash,
      IDEMPOTENCY_TTL_SECONDS,
    );
    if (state.status === 'mismatch') {
      throw new DomainError(
        'IDEMPOTENCY_PAYLOAD_MISMATCH',
        422,
        'Idempotency-Key reused with a different request payload',
      );
    }
    if (state.status === 'in_progress') {
      throw new DomainError(
        'IDEMPOTENCY_IN_PROGRESS',
        409,
        'A request with this Idempotency-Key is currently in progress',
      );
    }
    if (state.status === 'completed') {
      return c.text(state.responseBody, state.responseStatus as ContentfulStatusCode, {
        'Content-Type': 'application/json',
        'Idempotent-Replayed': 'true',
      });
    }
    c.set('idempotencyKey', key);
    try {
      await next();
    } catch (err) {
      await deps.pg.idempotency.release(scopedKey);
      throw err;
    }
    if (c.res.status >= 500) {
      await deps.pg.idempotency.release(scopedKey);
      return;
    }
    const resBody = await c.res.clone().text();
    await deps.pg.idempotency.markCompleted(
      scopedKey,
      c.res.status,
      resBody,
      IDEMPOTENCY_TTL_SECONDS,
    );
  };
}

export function requireIdempotencyKey(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.get('idempotencyKey')) {
      throw new DomainError('IDEMPOTENCY_KEY_REQUIRED', 400, 'Idempotency-Key header is required');
    }
    await next();
  };
}

export async function parseValidatedBody<TSchema extends z.ZodTypeAny>(
  c: Context<AppEnv>,
  schema: TSchema,
): Promise<z.output<TSchema>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new DomainError('INVALID_JSON', 400, 'Request body must be valid JSON');
  }
  return schema.parse(raw) as z.output<TSchema>;
}

export function parseValidatedQuery<TSchema extends z.ZodTypeAny>(
  c: Context<AppEnv>,
  schema: TSchema,
): z.output<TSchema> {
  return schema.parse(c.req.query()) as z.output<TSchema>;
}

export function createOnErrorHandler(): ErrorHandler<AppEnv> {
  return (err, c) => {
    const requestId = c.get('requestId');
    if (err instanceof DomainError) {
      const problem = createProblemDetail({
        status: err.httpStatus,
        title: HTTP_STATUS_TITLES[err.httpStatus] ?? 'Error',
        detail: err.message,
        code: err.code,
        instance: c.req.path,
        traceId: requestId,
      });
      return c.json(problem, err.httpStatus as ContentfulStatusCode, {
        'Content-Type': PROBLEM_JSON_CONTENT_TYPE,
      });
    }
    if (err instanceof ZodError) {
      const errors = err.issues.map((issue) => ({
        field: issue.path.length > 0 ? issue.path.join('.') : 'body',
        message: issue.message,
        code: issue.code,
      }));
      const problem = unprocessableProblem(
        'Request validation failed',
        'VALIDATION_ERROR',
        errors,
        requestId,
      );
      return c.json({ ...problem, instance: c.req.path }, 422, {
        'Content-Type': PROBLEM_JSON_CONTENT_TYPE,
      });
    }
    const problem = internalErrorProblem('An unexpected internal error occurred', requestId);
    return c.json({ ...problem, instance: c.req.path }, 500, {
      'Content-Type': PROBLEM_JSON_CONTENT_TYPE,
    });
  };
}
