import {
  SsrfSafeHttpValidator,
  formatEnvelopeAad,
  maskSecretHint,
} from '@quizsentinel/adapters';
import {
  type ConfigEntry,
  type IntegrationConfigurationEntity,
  type IntegrationPublicView,
  PaginationQuerySchema,
  type SecurityFloor,
  UpdateOrgConfigRequestSchema,
  UpdatePlatformConfigRequestSchema,
  UpsertIntegrationRequestSchema,
} from '@quizsentinel/contracts';
import {
  DomainError,
  generateUuidV7,
  resolveConfigValue,
  validateOrgConfigOverride,
} from '@quizsentinel/domain';
import type { Hono } from 'hono';
import { type ApiDeps, type AppEnv, getNowMs, requireAuthSession, requireTenantCtx } from '../context.js';
import {
  authNMiddleware,
  parseValidatedBody,
  parseValidatedQuery,
  requirePermission,
  requirePlatformSuperAdmin,
  tenantContextMiddleware,
} from '../middleware.js';

const CONFIG_CATEGORY_PREFIX = 'cfg:';

function toConfigEntry(row: IntegrationConfigurationEntity): ConfigEntry {
  const pub = row.config_public_json;
  const floor = pub['floor'] as SecurityFloor | undefined;
  return {
    key: pub['key'] as string,
    value: pub['value'],
    override_policy: row.override_policy,
    ...(floor !== undefined ? { floor } : {}),
  };
}

function toIntegrationPublicView(row: IntegrationConfigurationEntity): IntegrationPublicView {
  const { _secret_hint: hint, ...cleanPublic } = row.config_public_json;
  return {
    category: row.category,
    provider_key: row.provider_key,
    is_enabled: row.is_enabled,
    config_public: cleanPublic,
    has_secret: row.secrets_envelope_encrypted !== null,
    secret_hint: typeof hint === 'string' ? hint : null,
    key_version: row.secret_key_version,
    last_tested_at_ms: row.last_tested_at_ms,
  };
}

function extractUrlForSsrfCheck(configPublic: Record<string, unknown>): string | null {
  for (const field of ['webhook_url', 'endpoint_url', 'url'] as const) {
    const val = configPublic[field];
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
  }
  return null;
}

export function registerConfigIntegrationsRoutes(app: Hono<AppEnv>, deps: ApiDeps): void {
  const ssrfValidator = new SsrfSafeHttpValidator();

  // --- Health & OpenAPI Probes ---
  app.get('/api/v1/healthz', (c) => {
    return c.json({ status: 'ok', timestamp_ms: getNowMs(deps) }, 200);
  });

  app.get('/api/v1/readyz', async (c) => {
    try {
      await deps.pg.pglite.query('SELECT 1');
      return c.json({ status: 'ready', checks: { postgres: 'ok' } }, 200);
    } catch {
      return c.json({ status: 'not_ready', checks: { postgres: 'error' } }, 503);
    }
  });

  app.get('/api/v1/openapi.json', async (c) => {
    if (!deps.allowDevOpenApi) {
      await authNMiddleware(deps)(c, async () => {});
      const session = requireAuthSession(c);
      const allowed = session.roles.some(
        (r) => r === 'ORG_ADMIN' || r === 'EXAM_CREATOR' || r === 'PLATFORM_SUPER_ADMIN',
      );
      if (!allowed) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'OpenAPI specification requires ORG_ADMIN, EXAM_CREATOR, or PLATFORM_SUPER_ADMIN',
        );
      }
    }
    return c.json(
      {
        openapi: '3.1.0',
        info: {
          title: 'QuizSentinel API',
          version: '1.0.0',
          license: { name: 'MPL-2.0' },
        },
        paths: {
          '/api/v1/healthz': { get: { summary: 'Liveness probe' } },
          '/api/v1/readyz': { get: { summary: 'Readiness probe' } },
          '/api/v1/auth/login': { post: { summary: 'Authenticate user' } },
          '/api/v1/orgs/{orgId}/roles': { get: { summary: 'List fixed and custom org roles' } },
          '/api/v1/orgs/{orgId}/questions': { get: { summary: 'List questions' } },
          '/api/v1/orgs/{orgId}/assessments': { get: { summary: 'List assessments' } },
        },
      },
      200,
    );
  });

  // --- Platform 3-Tier Config ---
  app.get(
    '/api/v1/platform/config',
    authNMiddleware(deps),
    requirePlatformSuperAdmin(),
    async (c) => {
      const entries = await deps.pg.withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          "SELECT * FROM integration_configurations WHERE org_id IS NULL AND category LIKE 'cfg:%' ORDER BY category ASC",
        );
        return res.rows.map((row) =>
          toConfigEntry({
            id: row['id'] as string,
            org_id: null,
            category: row['category'] as string,
            provider_key: row['provider_key'] as string,
            override_policy: row['override_policy'] as IntegrationConfigurationEntity['override_policy'],
            is_enabled: Boolean(row['is_enabled']),
            config_public_json: row['config_public_json'] as Record<string, unknown>,
            secrets_envelope_encrypted: null,
            secret_key_version: Number(row['secret_key_version']),
            last_tested_at_ms: null,
            updated_at_ms: Number(row['updated_at_ms']),
          }),
        );
      });
      return c.json({ entries }, 200);
    },
  );

  app.patch(
    '/api/v1/platform/config',
    authNMiddleware(deps),
    requirePlatformSuperAdmin(),
    async (c) => {
      const session = requireAuthSession(c);
      const body = await parseValidatedBody(c, UpdatePlatformConfigRequestSchema);
      const now = getNowMs(deps);

      const saved: ConfigEntry[] = [];
      for (const entry of body.entries) {
        const upserted = await deps.pg.platformAdmin.upsertPlatformIntegrationConfig({
          id: generateUuidV7(now),
          org_id: null,
          category: `${CONFIG_CATEGORY_PREFIX}${entry.key}`,
          provider_key: 'platform_config',
          override_policy: entry.override_policy,
          is_enabled: true,
          config_public_json: {
            key: entry.key,
            value: entry.value,
            ...(entry.floor !== undefined ? { floor: entry.floor } : {}),
          },
          secrets_envelope_encrypted: null,
          secret_key_version: 0,
          last_tested_at_ms: null,
          updated_at_ms: now,
        });
        saved.push(toConfigEntry(upserted));
      }

      await deps.pg.auditLogs.append(null, {
        org_id: null,
        actor_user_id: session.userId,
        actor_role: 'PLATFORM_SUPER_ADMIN',
        action: 'platform.config.updated',
        target_entity: 'integration_configurations',
        target_id: 'platform_config',
        correlation_id: c.get('requestId'),
        occurred_at_ms: now,
        pii_payload_encrypted: null,
      });

      return c.json({ entries: saved }, 200);
    },
  );

  // --- Org 3-Tier Config Resolution ---
  app.get(
    '/api/v1/orgs/:orgId/config',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_settings', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const all = await deps.pg.integrationConfigs.listEffectiveForOrg(ctx);
      const cfgRows = all.filter((row) => row.category.startsWith(CONFIG_CATEGORY_PREFIX));
      const platformRows = cfgRows.filter((row) => row.org_id === null);
      const orgOverrideByCategory = new Map(
        cfgRows.filter((row) => row.org_id === ctx.orgId).map((row) => [row.category, row]),
      );

      const resolved = platformRows.map((platRow) => {
        const entry = toConfigEntry(platRow);
        const orgRow = orgOverrideByCategory.get(platRow.category);
        const orgValue = orgRow ? orgRow.config_public_json['value'] : undefined;
        const effective = resolveConfigValue(entry, orgValue);
        return {
          key: entry.key,
          value: effective.value,
          source: effective.source,
          override_policy: entry.override_policy,
          floor: entry.floor ?? null,
        };
      });

      return c.json({ entries: resolved }, 200);
    },
  );

  app.patch(
    '/api/v1/orgs/:orgId/config',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_settings', 'update'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const body = await parseValidatedBody(c, UpdateOrgConfigRequestSchema);
      const now = getNowMs(deps);

      const updatedKeys: string[] = [];
      for (const [key, candidateValue] of Object.entries(body.overrides)) {
        const category = `${CONFIG_CATEGORY_PREFIX}${key}`;
        const platRow = await deps.pg.integrationConfigs.findPlatformDefault(category);
        if (!platRow) {
          throw new DomainError('UNKNOWN_CONFIG_KEY', 404, `Unknown configuration key '${key}'`);
        }
        const entry = toConfigEntry(platRow);
        const validation = validateOrgConfigOverride(entry, candidateValue);
        if (!validation.valid) {
          throw new DomainError('SECURITY_FLOOR_VIOLATION', 422, validation.reason!);
        }
        await deps.pg.integrationConfigs.upsertOrgConfig(ctx, {
          id: generateUuidV7(now),
          org_id: ctx.orgId,
          category,
          provider_key: 'org_override',
          override_policy: entry.override_policy,
          is_enabled: true,
          config_public_json: { key, value: candidateValue },
          secrets_envelope_encrypted: null,
          secret_key_version: 0,
          last_tested_at_ms: null,
          updated_at_ms: now,
        });
        updatedKeys.push(key);
      }

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'org.config.updated',
        target_entity: 'integration_configurations',
        target_id: ctx.orgId,
        correlation_id: ctx.traceId,
        occurred_at_ms: now,
        pii_payload_encrypted: null,
      });

      return c.json({ updated_keys: updatedKeys }, 200);
    },
  );

  // --- Org Integrations (Write-Only Envelope-Encrypted Secrets + SSRF Checks) ---
  app.get(
    '/api/v1/orgs/:orgId/integrations',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_integrations', 'manage'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const all = await deps.pg.integrationConfigs.listEffectiveForOrg(ctx);
      const integrations = all
        .filter((row) => row.org_id === ctx.orgId && !row.category.startsWith(CONFIG_CATEGORY_PREFIX))
        .map(toIntegrationPublicView);
      return c.json({ integrations }, 200);
    },
  );

  app.put(
    '/api/v1/orgs/:orgId/integrations/:key',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_integrations', 'update'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const category = c.req.param('key');
      const body = await parseValidatedBody(c, UpsertIntegrationRequestSchema);
      const now = getNowMs(deps);

      const candidateUrl = extractUrlForSsrfCheck(body.config_public);
      if (candidateUrl !== null) {
        ssrfValidator.validateUrlSyntax(candidateUrl);
      }

      const existing = (await deps.pg.integrationConfigs.listEffectiveForOrg(ctx)).find(
        (row) => row.org_id === ctx.orgId && row.category === category,
      );

      let secretsEnvelope = existing?.secrets_envelope_encrypted ?? null;
      let keyVersion = existing?.secret_key_version ?? 0;
      const nextPublic: Record<string, unknown> = { ...body.config_public };
      if (existing?.config_public_json['_secret_hint'] !== undefined) {
        nextPublic['_secret_hint'] = existing.config_public_json['_secret_hint'];
      }

      if (body.secret_payload !== undefined) {
        keyVersion = keyVersion + 1;
        const aad = formatEnvelopeAad(ctx.orgId, 'integration_configurations', category, keyVersion);
        const encrypted = await deps.crypto.encryptEnvelope(body.secret_payload, aad);
        secretsEnvelope = encrypted.ciphertext;
        nextPublic['_secret_hint'] = maskSecretHint(body.secret_payload);
      }

      const saved = await deps.pg.integrationConfigs.upsertOrgConfig(ctx, {
        id: existing?.id ?? generateUuidV7(now),
        org_id: ctx.orgId,
        category,
        provider_key: body.provider_key,
        override_policy: existing?.override_policy ?? 'optional',
        is_enabled: body.is_enabled,
        config_public_json: nextPublic,
        secrets_envelope_encrypted: secretsEnvelope,
        secret_key_version: keyVersion,
        last_tested_at_ms: existing?.last_tested_at_ms ?? null,
        updated_at_ms: now,
      });

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'org.integration.upserted',
        target_entity: 'integration_configurations',
        target_id: saved.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: now,
        pii_payload_encrypted: null,
      });

      return c.json({ integration: toIntegrationPublicView(saved) }, 200);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/integrations/:key/rotate',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_integrations', 'manage'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const category = c.req.param('key');
      const now = getNowMs(deps);

      const existing = (await deps.pg.integrationConfigs.listEffectiveForOrg(ctx)).find(
        (row) => row.org_id === ctx.orgId && row.category === category,
      );
      if (!existing || !existing.secrets_envelope_encrypted) {
        throw new DomainError(
          'INTEGRATION_SECRET_NOT_FOUND',
          404,
          `No encrypted secret configured for integration '${category}'`,
        );
      }

      const oldAad = formatEnvelopeAad(
        ctx.orgId,
        'integration_configurations',
        category,
        existing.secret_key_version,
      );
      const plaintext = await deps.crypto.decryptEnvelope(
        existing.secrets_envelope_encrypted,
        oldAad,
        '',
      );
      const nextVersion = existing.secret_key_version + 1;
      const newAad = formatEnvelopeAad(ctx.orgId, 'integration_configurations', category, nextVersion);
      const reEncrypted = await deps.crypto.encryptEnvelope(plaintext, newAad);

      const saved = await deps.pg.integrationConfigs.upsertOrgConfig(ctx, {
        ...existing,
        secrets_envelope_encrypted: reEncrypted.ciphertext,
        secret_key_version: nextVersion,
        updated_at_ms: now,
      });

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'org.integration.rotated',
        target_entity: 'integration_configurations',
        target_id: saved.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: now,
        pii_payload_encrypted: null,
      });

      return c.json({ integration: toIntegrationPublicView(saved) }, 200);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/integrations/:key/test',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_integrations', 'manage'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const category = c.req.param('key');
      const now = getNowMs(deps);

      const existing = (await deps.pg.integrationConfigs.listEffectiveForOrg(ctx)).find(
        (row) => row.org_id === ctx.orgId && row.category === category,
      );
      if (!existing) {
        throw new DomainError(
          'INTEGRATION_NOT_FOUND',
          404,
          `Integration '${category}' is not configured`,
        );
      }

      const candidateUrl = extractUrlForSsrfCheck(existing.config_public_json);
      if (candidateUrl !== null) {
        await ssrfValidator.validateAndResolve(candidateUrl);
      }

      const saved = await deps.pg.integrationConfigs.upsertOrgConfig(ctx, {
        ...existing,
        last_tested_at_ms: now,
        updated_at_ms: now,
      });

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'org.integration.tested',
        target_entity: 'integration_configurations',
        target_id: saved.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: now,
        pii_payload_encrypted: null,
      });

      return c.json(
        {
          ok: true,
          category: saved.category,
          last_tested_at_ms: saved.last_tested_at_ms,
        },
        200,
      );
    },
  );

  // --- Audit Logs & Usage ---
  app.get(
    '/api/v1/orgs/:orgId/audit-logs',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('audit_logs', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const query = PaginationQuerySchema.parse({
        cursor: c.req.query('cursor'),
        limit: c.req.query('limit'),
      });
      const verify = c.req.query('verify_chain') === 'true';

      const page = await deps.pg.withTenantTx(ctx.orgId, async (tx) => {
        const res = query.cursor
          ? await tx.query<Record<string, unknown>>(
              'SELECT * FROM audit_logs WHERE org_id = $1 AND id < $2 ORDER BY seq_num DESC LIMIT $3',
              [ctx.orgId, query.cursor, query.limit + 1],
            )
          : await tx.query<Record<string, unknown>>(
              'SELECT * FROM audit_logs WHERE org_id = $1 ORDER BY seq_num DESC LIMIT $2',
              [ctx.orgId, query.limit + 1],
            );
        const hasMore = res.rows.length > query.limit;
        const rows = hasMore ? res.rows.slice(0, query.limit) : res.rows;
        const items = rows.map((row) => ({
          id: row['id'] as string,
          org_id: row['org_id'] as string | null,
          actor_user_id: row['actor_user_id'] as string | null,
          actor_role: row['actor_role'] as string | null,
          action: row['action'] as string,
          target_entity: row['target_entity'] as string,
          target_id: row['target_id'] as string,
          correlation_id: row['correlation_id'] as string,
          occurred_at_ms: Number(row['occurred_at_ms']),
          prev_hash: row['prev_hash'] as string,
          entry_hash: row['entry_hash'] as string,
        }));
        return {
          items,
          next_cursor: hasMore ? items[items.length - 1]!.id : null,
          has_more: hasMore,
        };
      });

      const chainValid = verify
        ? await deps.pg.auditLogs.verifyChain(ctx, 0, getNowMs(deps))
        : null;

      return c.json({ ...page, chain_valid: chainValid }, 200);
    },
  );

  app.get(
    '/api/v1/orgs/:orgId/usage',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_settings', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const counts = await deps.pg.withTenantTx(ctx.orgId, async (tx) => {
        const [members, questions, assessments, sessions, storage] = await Promise.all([
          tx.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM organization_memberships WHERE org_id = $1 AND membership_status = 'active'",
            [ctx.orgId],
          ),
          tx.query<{ cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM questions WHERE org_id = $1',
            [ctx.orgId],
          ),
          tx.query<{ cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM assessments WHERE org_id = $1',
            [ctx.orgId],
          ),
          tx.query<{ cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM exam_sessions WHERE org_id = $1',
            [ctx.orgId],
          ),
          tx.query<{ total: string }>(
            'SELECT COALESCE(SUM(byte_size), 0)::text AS total FROM files_and_attachments WHERE org_id = $1',
            [ctx.orgId],
          ),
        ]);
        return {
          active_members: Number.parseInt(members.rows[0]!.cnt, 10),
          questions: Number.parseInt(questions.rows[0]!.cnt, 10),
          assessments: Number.parseInt(assessments.rows[0]!.cnt, 10),
          exam_sessions: Number.parseInt(sessions.rows[0]!.cnt, 10),
          storage_bytes: Number.parseInt(storage.rows[0]!.total, 10),
        };
      });
      return c.json({ org_id: ctx.orgId, counts }, 200);
    },
  );
}
