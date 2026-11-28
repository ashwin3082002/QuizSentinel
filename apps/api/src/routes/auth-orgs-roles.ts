import {
  formatEnvelopeAad,
} from '@quizsentinel/adapters';
import {
  type AnyRoleKey,
  type AuditLogEntity,
  CloneRoleRequestSchema,
  CreateCustomRoleRequestSchema,
  CreateOrgRequestSchema,
  InviteAcceptRequestSchema,
  InviteMembersRequestSchema,
  LoginRequestSchema,
  type MembershipStatus,
  MfaVerifyRequestSchema,
  type OrganizationEntity,
  type OrganizationMembershipEntity,
  PaginationQuerySchema,
  type PermissionGrant,
  RegisterRequestSchema,
  type RoleEntity,
  UpdateCustomRoleRequestSchema,
  UpdateMemberRoleRequestSchema,
  UpdateOrgRequestSchema,
  type UserEntity,
} from '@quizsentinel/contracts';
import {
  DomainError,
  ORG_DELEGATABLE_PERMISSIONS,
  ORG_PERMISSION_CATALOG,
  createTenantContext,
  generateUuidV7,
  getSystemRolePermissions,
  isSystemRoleKey,
  resolveEffectivePermissions,
  validateCustomRoleGrants,
  validateOrgBrandingColors,
} from '@quizsentinel/domain';
import type { SessionRecord, TenantContextView } from '@quizsentinel/ports';
import type { Context, Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import { type ApiDeps, type AppEnv, getNowMs, requireAuthSession, requireTenantCtx } from '../context.js';
import {
  authNMiddleware,
  parseValidatedBody,
  parseValidatedQuery,
  requirePermission,
  requirePlatformSuperAdmin,
  tenantContextMiddleware,
} from '../middleware.js';

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function computeEmailHmac(deps: ApiDeps, email: string): string {
  return deps.crypto.hmacSha256Hex(
    Buffer.from(deps.internalJobSecret, 'utf8'),
    normalizeEmail(email),
  );
}

async function createEncryptedUser(
  deps: ApiDeps,
  input: {
    email: string;
    displayName: string;
    passwordHash: string | null;
    now: number;
    externalProvider?: string | null;
    externalSubject?: string | null;
  },
): Promise<UserEntity> {
  const userId = generateUuidV7(input.now);
  const { userDekId } = await deps.userDeks.createUserDek();
  const aad = formatEnvelopeAad(userId, 'users', userId, 1);
  const emailEncrypted = await deps.userDeks.encryptPii(userDekId, normalizeEmail(input.email), aad);
  const displayNameEncrypted = await deps.userDeks.encryptPii(userDekId, input.displayName, aad);
  const user: UserEntity = {
    id: userId,
    external_auth_provider: input.externalProvider ?? null,
    external_auth_subject: input.externalSubject ?? null,
    email_encrypted: emailEncrypted,
    email_hmac: computeEmailHmac(deps, input.email),
    display_name_encrypted: displayNameEncrypted,
    password_hash: input.passwordHash,
    mfa_enabled: false,
    mfa_secret_encrypted: null,
    user_dek_id: userDekId,
    session_epoch: 1,
    status: 'active',
    created_at_ms: input.now,
    updated_at_ms: input.now,
  };
  return deps.pg.users.save(user);
}

async function loadMembershipViews(
  deps: ApiDeps,
  memberships: readonly OrganizationMembershipEntity[],
): Promise<Array<{ org_id: string; org_slug: string; role_key: AnyRoleKey }>> {
  if (memberships.length === 0) {
    return [];
  }
  const orgIds = memberships.map((m) => m.org_id);
  const slugMap = await deps.pg.withPlatformAdminTx(async (tx) => {
    const res = await tx.query<{ id: string; slug: string }>(
      'SELECT id, slug FROM organizations WHERE id = ANY($1::uuid[])',
      [orgIds],
    );
    return new Map(res.rows.map((r) => [r.id, r.slug]));
  });
  return memberships.map((m) => ({
    org_id: m.org_id,
    org_slug: slugMap.get(m.org_id)!,
    role_key: m.role_key,
  }));
}

async function issueUserSessionResponse(
  c: Context<AppEnv>,
  deps: ApiDeps,
  user: UserEntity,
  activeMemberships: readonly OrganizationMembershipEntity[],
) {
  const now = getNowMs(deps);
  const membershipViews = await loadMembershipViews(deps, activeMemberships);
  const roles: AnyRoleKey[] =
    user.external_auth_provider === 'platform' &&
    user.external_auth_subject === 'PLATFORM_SUPER_ADMIN'
      ? ['PLATFORM_SUPER_ADMIN', ...activeMemberships.map((m) => m.role_key)]
      : activeMemberships.length > 0
        ? activeMemberships.map((m) => m.role_key)
        : ['CANDIDATE'];
  const session: SessionRecord = {
    sessionId: generateUuidV7(now),
    userId: user.id,
    activeOrgId: activeMemberships[0]?.org_id ?? null,
    roles,
    sessionEpoch: user.session_epoch,
    mfaVerified: true,
    expiresAtMs: now + 86_400_000,
  };
  const accessToken = await deps.auth.issueAccessToken(session);
  setCookie(c, '__Host-qs_sid', accessToken, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
  });
  return {
    user_id: user.id,
    session_id: session.sessionId,
    mfa_required: false,
    access_token: accessToken,
    memberships: membershipViews,
  };
}

interface StoredMfaPayload {
  secret: string;
  backup_hashes: string[];
}

async function appendAuditEvent(
  deps: ApiDeps,
  ctx: TenantContextView | null,
  input: {
    actorUserId: string | null;
    actorRole: AnyRoleKey | null;
    action: string;
    targetEntity: string;
    targetId: string;
    correlationId: string;
    now: number;
    details?: Record<string, unknown>;
  },
): Promise<AuditLogEntity> {
  let piiPayloadEncrypted: string | null = null;
  if (input.details !== undefined) {
    const scope = ctx?.orgId ?? 'platform';
    const enc = await deps.crypto.encryptEnvelope(
      JSON.stringify(input.details),
      formatEnvelopeAad(scope, 'audit_logs', input.targetId, 1),
    );
    piiPayloadEncrypted = enc.ciphertext;
  }
  return deps.pg.auditLogs.append(ctx, {
    org_id: ctx ? ctx.orgId : null,
    actor_user_id: input.actorUserId,
    actor_role: input.actorRole,
    action: input.action,
    target_entity: input.targetEntity,
    target_id: input.targetId,
    correlation_id: input.correlationId,
    occurred_at_ms: input.now,
    pii_payload_encrypted: piiPayloadEncrypted,
  });
}

function getRolePermissions(role: RoleEntity): readonly PermissionGrant[] {
  return isSystemRoleKey(role.role_key)
    ? getSystemRolePermissions(role.role_key)
    : role.permissions;
}

function assertCanAssignRole(
  ctx: TenantContextView,
  actorPerms: readonly PermissionGrant[],
  targetRole: RoleEntity,
): void {
  if (!targetRole.is_system_role || !ctx.roles.includes('ORG_ADMIN')) {
    validateCustomRoleGrants(actorPerms, getRolePermissions(targetRole));
  }
}

async function findOrgMemberById(
  deps: ApiDeps,
  ctx: TenantContextView,
  memberId: string,
): Promise<OrganizationMembershipEntity> {
  const row = await deps.pg.withTenantTx(ctx.orgId, async (tx) => {
    const res = await tx.query<Record<string, unknown>>(
      'SELECT * FROM organization_memberships WHERE id = $1 AND org_id = $2',
      [memberId, ctx.orgId],
    );
    return res.rows[0] ?? null;
  });
  if (!row) {
    throw new DomainError('MEMBER_NOT_FOUND', 404, `Member '${memberId}' not found`);
  }
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    user_id: row['user_id'] as string,
    role_id: row['role_id'] as string,
    role_key: row['role_key'] as AnyRoleKey,
    membership_status: row['membership_status'] as MembershipStatus,
    invite_token_hash: row['invite_token_hash'] as string | null,
    invite_expires_at_ms:
      row['invite_expires_at_ms'] === null ? null : Number(row['invite_expires_at_ms']),
    external_org_ref: row['external_org_ref'] as string | null,
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

async function assertNotLastOrgAdmin(
  deps: ApiDeps,
  ctx: TenantContextView,
  targetMember: OrganizationMembershipEntity,
  nextRoleKey: AnyRoleKey,
  nextStatus: MembershipStatus,
): Promise<void> {
  const wasActiveAdmin =
    targetMember.role_key === 'ORG_ADMIN' && targetMember.membership_status === 'active';
  const remainsActiveAdmin = nextRoleKey === 'ORG_ADMIN' && nextStatus === 'active';
  if (!wasActiveAdmin || remainsActiveAdmin) {
    return;
  }
  const activeAdminCount = await deps.pg.withTenantTx(ctx.orgId, async (tx) => {
    const res = await tx.query<{ cnt: string }>(
      "SELECT COUNT(*)::text AS cnt FROM organization_memberships WHERE org_id = $1 AND role_key = 'ORG_ADMIN' AND membership_status = 'active'",
      [ctx.orgId],
    );
    return Number.parseInt(res.rows[0]!.cnt, 10);
  });
  if (activeAdminCount <= 1) {
    throw new DomainError(
      'LAST_ORG_ADMIN_GUARD',
      409,
      'Cannot downgrade or remove the final active ORG_ADMIN in the organization',
    );
  }
}

export function registerAuthOrgsRolesRoutes(app: Hono<AppEnv>, deps: ApiDeps): void {
  // --- Auth & Profile ---
  app.post('/api/v1/auth/register', async (c) => {
    const body = await parseValidatedBody(c, RegisterRequestSchema);
    const now = getNowMs(deps);
    const emailHmac = computeEmailHmac(deps, body.email);

    let inviteMembership: OrganizationMembershipEntity | null = null;
    if (body.org_invite_token !== undefined) {
      const tokenHash = deps.crypto.sha256Hex(body.org_invite_token);
      inviteMembership = await deps.pg.memberships.findByInviteTokenHash(tokenHash);
      if (
        !inviteMembership ||
        inviteMembership.membership_status !== 'invited' ||
        (inviteMembership.invite_expires_at_ms !== null &&
          inviteMembership.invite_expires_at_ms <= now)
      ) {
        throw new DomainError('INVALID_INVITE_TOKEN', 422, 'Invitation token is invalid or expired');
      }
    } else {
      const platformSec = await deps.pg.integrationConfigs.findPlatformDefault('security_policy');
      if (platformSec?.config_public_json['public_signup_enabled'] !== true) {
        throw new DomainError(
          'PUBLIC_SIGNUP_DISABLED',
          403,
          'Public self-registration is disabled; an invitation token is required',
        );
      }
    }

    const existing = await deps.pg.users.findByEmailHmac(emailHmac);
    const passwordHash = await deps.hasher.hash(body.password);
    let user: UserEntity;

    if (existing) {
      if (existing.password_hash !== null || !inviteMembership || inviteMembership.user_id !== existing.id) {
        throw new DomainError('EMAIL_ALREADY_REGISTERED', 409, 'Email is already registered');
      }
      const aad = formatEnvelopeAad(existing.id, 'users', existing.id, 1);
      const displayEnc = await deps.userDeks.encryptPii(
        existing.user_dek_id!,
        body.display_name,
        aad,
      );
      user = await deps.pg.users.save({
        ...existing,
        display_name_encrypted: displayEnc,
        password_hash: passwordHash,
        updated_at_ms: now,
      });
    } else {
      user = await createEncryptedUser(deps, {
        email: body.email,
        displayName: body.display_name,
        passwordHash,
        now,
      });
    }

    if (inviteMembership) {
      const inviteCtx = createTenantContext({
        orgId: inviteMembership.org_id,
        actorUserId: user.id,
        roles: [inviteMembership.role_key],
        sessionId: generateUuidV7(now),
        sessionEpoch: user.session_epoch,
        traceId: c.get('requestId'),
      });
      await deps.pg.memberships.save(inviteCtx, {
        ...inviteMembership,
        user_id: user.id,
        membership_status: 'active',
        invite_token_hash: null,
        invite_expires_at_ms: null,
        updated_at_ms: now,
      });
    }

    const activeMemberships = (await deps.pg.memberships.listByUser(user.id)).filter(
      (m) => m.membership_status === 'active',
    );
    const payload = await issueUserSessionResponse(c, deps, user, activeMemberships);
    return c.json(payload, 201);
  });

  app.post('/api/v1/auth/login', async (c) => {
    const body = await parseValidatedBody(c, LoginRequestSchema);
    const now = getNowMs(deps);
    const user = await deps.pg.users.findByEmailHmac(computeEmailHmac(deps, body.email));
    if (!user || user.status !== 'active' || !user.password_hash) {
      throw new DomainError('INVALID_CREDENTIALS', 401, 'Invalid email or password');
    }
    const validPassword = await deps.hasher.verify(body.password, user.password_hash);
    if (!validPassword) {
      throw new DomainError('INVALID_CREDENTIALS', 401, 'Invalid email or password');
    }

    const activeMemberships = (await deps.pg.memberships.listByUser(user.id)).filter(
      (m) => m.membership_status === 'active',
    );
    if (user.mfa_enabled) {
      const challengeToken = `${generateUuidV7(now)}${deps.crypto.sha256Hex(generateUuidV7(now)).slice(0, 16)}`;
      await deps.pg.cache.setJson(`mfa:${challengeToken}`, { userId: user.id }, 300);
      const membershipViews = await loadMembershipViews(deps, activeMemberships);
      return c.json(
        {
          user_id: user.id,
          session_id: generateUuidV7(now),
          mfa_required: true,
          mfa_challenge_token: challengeToken,
          memberships: membershipViews,
        },
        200,
      );
    }

    const payload = await issueUserSessionResponse(c, deps, user, activeMemberships);
    return c.json(payload, 200);
  });

  app.post('/api/v1/auth/mfa/enroll', authNMiddleware(deps), async (c) => {
    const session = requireAuthSession(c);
    const now = getNowMs(deps);
    const user = (await deps.pg.users.findById(session.userId))!;
    const secret = deps.totp.generateSecret();
    const { plainCodes, hashedCodes } = deps.totp.generateBackupCodes(8);
    const mfaPayload: StoredMfaPayload = { secret, backup_hashes: hashedCodes };
    const enc = await deps.crypto.encryptEnvelope(
      JSON.stringify(mfaPayload),
      formatEnvelopeAad('platform', 'user_mfa', user.id, 1),
    );
    await deps.pg.users.save({
      ...user,
      mfa_enabled: true,
      mfa_secret_encrypted: enc.ciphertext,
      updated_at_ms: now,
    });
    return c.json(
      {
        secret,
        otpauth_uri: `otpauth://totp/QuizSentinel:${user.id}?secret=${secret}&issuer=QuizSentinel`,
        backup_codes: plainCodes,
      },
      200,
    );
  });

  app.post('/api/v1/auth/mfa/verify', async (c) => {
    const body = await parseValidatedBody(c, MfaVerifyRequestSchema);
    const now = getNowMs(deps);
    const challenge = await deps.pg.cache.getJson<{ userId: string }>(`mfa:${body.challenge_token}`);
    if (!challenge) {
      throw new DomainError('MFA_CHALLENGE_EXPIRED', 401, 'MFA challenge token is invalid or expired');
    }
    const user = await deps.pg.users.findById(challenge.userId);
    if (!user || user.status !== 'active' || !user.mfa_secret_encrypted) {
      throw new DomainError('MFA_NOT_ENROLLED', 401, 'MFA is not configured for this user');
    }
    const aad = formatEnvelopeAad('platform', 'user_mfa', user.id, 1);
    const stored = JSON.parse(
      await deps.crypto.decryptEnvelope(user.mfa_secret_encrypted, aad, ''),
    ) as StoredMfaPayload;

    let verified = false;
    let updatedUser = user;
    if (body.method === 'backup_code') {
      const check = deps.totp.verifyBackupCode(body.code, stored.backup_hashes);
      verified = check.valid;
      if (verified) {
        const reEncrypted = await deps.crypto.encryptEnvelope(
          JSON.stringify({ secret: stored.secret, backup_hashes: check.remainingHashes }),
          aad,
        );
        updatedUser = await deps.pg.users.save({
          ...user,
          mfa_secret_encrypted: reEncrypted.ciphertext,
          updated_at_ms: now,
        });
      }
    } else {
      verified = deps.totp.verifyCode(stored.secret, body.code, now);
    }

    if (!verified) {
      throw new DomainError('INVALID_MFA_CODE', 401, 'Invalid MFA verification code');
    }

    await deps.pg.cache.del(`mfa:${body.challenge_token}`);
    const activeMemberships = (await deps.pg.memberships.listByUser(updatedUser.id)).filter(
      (m) => m.membership_status === 'active',
    );
    const payload = await issueUserSessionResponse(c, deps, updatedUser, activeMemberships);
    return c.json(payload, 200);
  });

  app.post('/api/v1/auth/logout', authNMiddleware(deps), async (c) => {
    const session = requireAuthSession(c);
    await deps.pg.users.incrementSessionEpoch(session.userId);
    await deps.pg.sessions.revokeAllUserSessions(session.userId);
    deleteCookie(c, '__Host-qs_sid', { path: '/', secure: true });
    return c.json({ logged_out: true }, 200);
  });

  app.get('/api/v1/me', authNMiddleware(deps), async (c) => {
    const session = requireAuthSession(c);
    const user = (await deps.pg.users.findById(session.userId))!;
    let email: string | null = null;
    let displayName: string | null = null;
    if (user.user_dek_id && !deps.userDeks.isShredded(user.user_dek_id)) {
      const aad = formatEnvelopeAad(user.id, 'users', user.id, 1);
      email = await deps.userDeks.decryptPii(user.user_dek_id, user.email_encrypted, aad);
      displayName = await deps.userDeks.decryptPii(
        user.user_dek_id,
        user.display_name_encrypted,
        aad,
      );
    }
    const memberships = (await deps.pg.memberships.listByUser(user.id)).filter(
      (m) => m.membership_status === 'active',
    );
    return c.json(
      {
        user_id: user.id,
        email,
        display_name: displayName,
        mfa_enabled: user.mfa_enabled,
        status: user.status,
        roles: session.roles,
        memberships: await loadMembershipViews(deps, memberships),
      },
      200,
    );
  });

  app.post('/api/v1/auth/invitations/accept', async (c) => {
    const body = await parseValidatedBody(c, InviteAcceptRequestSchema);
    const now = getNowMs(deps);
    const tokenHash = deps.crypto.sha256Hex(body.token);
    const invite = await deps.pg.memberships.findByInviteTokenHash(tokenHash);
    if (
      !invite ||
      invite.membership_status !== 'invited' ||
      (invite.invite_expires_at_ms !== null && invite.invite_expires_at_ms <= now)
    ) {
      throw new DomainError('INVALID_INVITE_TOKEN', 422, 'Invitation token is invalid or expired');
    }

    const user = (await deps.pg.users.findById(invite.user_id))!;
    if (user.status !== 'active') {
      throw new DomainError('USER_NOT_ACTIVE', 403, 'Invited user account is not active');
    }
    if (body.password !== undefined || body.display_name !== undefined) {
      const aad = formatEnvelopeAad(user.id, 'users', user.id, 1);
      const displayEnc =
        body.display_name !== undefined
          ? await deps.userDeks.encryptPii(user.user_dek_id!, body.display_name, aad)
          : user.display_name_encrypted;
      const passwordHash =
        body.password !== undefined ? await deps.hasher.hash(body.password) : user.password_hash;
      await deps.pg.users.save({
        ...user,
        display_name_encrypted: displayEnc,
        password_hash: passwordHash,
        updated_at_ms: now,
      });
    }

    const ctx = createTenantContext({
      orgId: invite.org_id,
      actorUserId: user.id,
      roles: [invite.role_key],
      sessionId: generateUuidV7(now),
      sessionEpoch: user.session_epoch,
      traceId: c.get('requestId'),
    });
    const updated = await deps.pg.memberships.save(ctx, {
      ...invite,
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      updated_at_ms: now,
    });
    return c.json(
      {
        accepted: true,
        org_id: updated.org_id,
        user_id: updated.user_id,
        role_key: updated.role_key,
      },
      200,
    );
  });

  // --- Platform Organizations ---
  app.get('/api/v1/platform/orgs', authNMiddleware(deps), requirePlatformSuperAdmin(), async (c) => {
    const query = parseValidatedQuery(c, PaginationQuerySchema);
    const page = await deps.pg.platformAdmin.listOrganizations(query);
    return c.json(
      {
        items: page.items,
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
      },
      200,
    );
  });

  app.post('/api/v1/platform/orgs', authNMiddleware(deps), requirePlatformSuperAdmin(), async (c) => {
    const session = requireAuthSession(c);
    const body = await parseValidatedBody(c, CreateOrgRequestSchema);
    const now = getNowMs(deps);

    const existingSlug = await deps.pg.organizations.findBySlug(body.slug);
    if (existingSlug) {
      throw new DomainError('ORG_SLUG_TAKEN', 409, `Organization slug '${body.slug}' already exists`);
    }

    const orgId = generateUuidV7(now);
    const org: OrganizationEntity = {
      id: orgId,
      slug: body.slug,
      name: body.name,
      status: 'active',
      data_residency_region: body.data_residency_region,
      plan_tier: body.plan_tier,
      dek_key_id: deps.crypto.getActiveKeyId(),
      branding_json: {
        brand_primary: '#1D4ED8',
        brand_accent: '#0F766E',
      },
      security_policy_json: {
        require_staff_mfa: true,
        min_password_length: 12,
        public_signup_enabled: false,
        allow_seb_bypass_policy: 'BLOCK_STRICT',
      },
      retention_policy_json: {
        audit_log_retention_days: 365,
        proctoring_media_retention_days: 90,
      },
      created_at_ms: now,
      updated_at_ms: now,
    };
    const createdOrg = await deps.pg.platformAdmin.createOrganization(org);

    let adminUser = await deps.pg.users.findByEmailHmac(computeEmailHmac(deps, body.admin_email));
    if (!adminUser) {
      adminUser = await createEncryptedUser(deps, {
        email: body.admin_email,
        displayName: 'Org Admin',
        passwordHash: null,
        now,
      });
    }

    const bootstrapCtx = createTenantContext({
      orgId: createdOrg.id,
      actorUserId: adminUser.id,
      roles: ['ORG_ADMIN'],
      sessionId: session.sessionId,
      sessionEpoch: session.sessionEpoch,
      traceId: c.get('requestId'),
    });
    const orgAdminRole = await deps.rolesRepo.findByKey(bootstrapCtx, 'ORG_ADMIN');
    await deps.pg.memberships.save(bootstrapCtx, {
      id: generateUuidV7(now),
      org_id: createdOrg.id,
      user_id: adminUser.id,
      role_id: orgAdminRole!.id,
      role_key: 'ORG_ADMIN',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: now,
      updated_at_ms: now,
    });

    await appendAuditEvent(deps, null, {
      actorUserId: session.userId,
      actorRole: 'PLATFORM_SUPER_ADMIN',
      action: 'platform.organization.created',
      targetEntity: 'organizations',
      targetId: createdOrg.id,
      correlationId: c.get('requestId'),
      now,
    });

    return c.json({ organization: createdOrg, admin_user_id: adminUser.id }, 201);
  });

  app.patch(
    '/api/v1/platform/orgs/:orgId',
    authNMiddleware(deps),
    requirePlatformSuperAdmin(),
    async (c) => {
      const session = requireAuthSession(c);
      const orgId = c.req.param('orgId');
      const body = await parseValidatedBody(c, UpdateOrgRequestSchema);
      const now = getNowMs(deps);

      const existing = await deps.pg.withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM organizations WHERE id = $1',
          [orgId],
        );
        return res.rows[0] ?? null;
      });
      if (!existing) {
        throw new DomainError('ORG_NOT_FOUND', 404, `Organization '${orgId}' not found`);
      }

      if (body.status === 'suspended') {
        await deps.pg.platformAdmin.suspendOrganization(orgId);
      }
      const nextStatus = body.status ?? (existing['status'] as OrganizationEntity['status']);
      const nextName = body.name ?? (existing['name'] as string);
      const updated = await deps.pg.withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'UPDATE organizations SET name = $2, status = $3, updated_at_ms = $4 WHERE id = $1 RETURNING *',
          [orgId, nextName, nextStatus, now],
        );
        return res.rows[0]!;
      });

      await appendAuditEvent(deps, null, {
        actorUserId: session.userId,
        actorRole: 'PLATFORM_SUPER_ADMIN',
        action: 'platform.organization.updated',
        targetEntity: 'organizations',
        targetId: orgId,
        correlationId: c.get('requestId'),
        now,
        details: { name: nextName, status: nextStatus },
      });

      return c.json({ organization: updated }, 200);
    },
  );

  // --- Org-Scoped Settings, Members & Fine-Grained Roles ---
  app.get(
    '/api/v1/orgs/:orgId',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_settings', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const org = (await deps.pg.organizations.findById(ctx, ctx.orgId))!;
      return c.json({ organization: org }, 200);
    },
  );

  app.patch(
    '/api/v1/orgs/:orgId',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_settings', 'update'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const body = await parseValidatedBody(c, UpdateOrgRequestSchema);
      if (body.status !== undefined) {
        throw new DomainError(
          'PLATFORM_ONLY_FIELD',
          403,
          'Organization status can only be modified by PLATFORM_SUPER_ADMIN',
        );
      }
      const existing = (await deps.pg.organizations.findById(ctx, ctx.orgId))!;

      const nextBranding = { ...existing.branding_json, ...body.branding };
      if (body.branding?.brand_primary !== undefined || body.branding?.brand_accent !== undefined) {
        validateOrgBrandingColors({
          brand_primary: nextBranding.brand_primary!,
          brand_accent: nextBranding.brand_accent!,
        });
      }

      const now = getNowMs(deps);
      const saved = await deps.pg.organizations.update(ctx, {
        ...existing,
        name: body.name ?? existing.name,
        branding_json: nextBranding,
        security_policy_json: { ...existing.security_policy_json, ...body.security_policy },
        retention_policy_json: { ...existing.retention_policy_json, ...body.retention_policy },
        updated_at_ms: now,
      });

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.settings.updated',
        targetEntity: 'organizations',
        targetId: ctx.orgId,
        correlationId: ctx.traceId,
        now,
      });

      return c.json({ organization: saved }, 200);
    },
  );

  app.get(
    '/api/v1/orgs/:orgId/members',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_users', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const query = parseValidatedQuery(c, PaginationQuerySchema);
      const page = await deps.pg.memberships.listByOrg(ctx, query);
      return c.json(
        {
          items: page.items,
          next_cursor: page.nextCursor,
          has_more: page.hasMore,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/invitations',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_users', 'create'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const body = await parseValidatedBody(c, InviteMembersRequestSchema);
      const now = getNowMs(deps);
      const actorPerms = resolveEffectivePermissions(ctx.roles, ctx.customPermissions);

      const createdInvites: Array<{
        membership_id: string;
        email: string;
        role_key: AnyRoleKey;
        invite_token: string;
      }> = [];

      for (const item of body.invitations) {
        const targetRole = await deps.rolesRepo.findByKey(ctx, item.role_key);
        if (!targetRole) {
          throw new DomainError('ROLE_NOT_FOUND', 404, `Role '${item.role_key}' was not found`);
        }
        assertCanAssignRole(ctx, actorPerms, targetRole);

        let targetUser = await deps.pg.users.findByEmailHmac(computeEmailHmac(deps, item.email));
        if (!targetUser) {
          targetUser = await createEncryptedUser(deps, {
            email: item.email,
            displayName: item.email.split('@')[0]!,
            passwordHash: null,
            now,
          });
        }

        const existingMembership = await deps.pg.memberships.findByUserAndOrg(
          targetUser.id,
          ctx.orgId,
        );
        if (existingMembership && existingMembership.membership_status === 'active') {
          throw new DomainError(
            'MEMBER_ALREADY_ACTIVE',
            409,
            `User '${item.email}' is already an active member`,
          );
        }

        const rawToken = `${generateUuidV7(now)}${deps.crypto.sha256Hex(generateUuidV7(now)).slice(0, 16)}`;
        const membership = await deps.pg.memberships.save(ctx, {
          id: existingMembership?.id ?? generateUuidV7(now),
          org_id: ctx.orgId,
          user_id: targetUser.id,
          role_id: targetRole.id,
          role_key: targetRole.role_key,
          membership_status: 'invited',
          invite_token_hash: deps.crypto.sha256Hex(rawToken),
          invite_expires_at_ms: now + 7 * 86_400_000,
          external_org_ref: existingMembership?.external_org_ref ?? null,
          created_at_ms: existingMembership?.created_at_ms ?? now,
          updated_at_ms: now,
        });

        const mailCheck = await deps.mailer.verifyConfiguration();
        if (mailCheck.ok) {
          try {
            await deps.mailer.send({
              to: normalizeEmail(item.email),
              from: 'noreply@quizsentinel.local',
              subject: 'You are invited to QuizSentinel',
              text: `Accept invitation with token: ${rawToken}`,
              html: `<p>Accept invitation with token: <code>${rawToken}</code></p>`,
            });
          } catch {
            // Do not fail invitation issuance if sender domain is unverified in sandbox/dev.
          }
        }

        createdInvites.push({
          membership_id: membership.id,
          email: normalizeEmail(item.email),
          role_key: targetRole.role_key,
          invite_token: rawToken,
        });
      }

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.members.invited',
        targetEntity: 'organization_memberships',
        targetId: ctx.orgId,
        correlationId: ctx.traceId,
        now,
        details: { count: createdInvites.length },
      });

      return c.json({ invitations: createdInvites }, 201);
    },
  );

  app.patch(
    '/api/v1/orgs/:orgId/members/:memberId',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_users', 'update'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const memberId = c.req.param('memberId');
      const body = await parseValidatedBody(c, UpdateMemberRoleRequestSchema);
      const now = getNowMs(deps);

      const existing = await findOrgMemberById(deps, ctx, memberId);

      let nextRoleId = existing.role_id;
      let nextRoleKey = existing.role_key;
      if (body.role_key !== undefined) {
        const targetRole = await deps.rolesRepo.findByKey(ctx, body.role_key);
        if (!targetRole) {
          throw new DomainError('ROLE_NOT_FOUND', 404, `Role '${body.role_key}' not found`);
        }
        const actorPerms = resolveEffectivePermissions(ctx.roles, ctx.customPermissions);
        assertCanAssignRole(ctx, actorPerms, targetRole);
        nextRoleId = targetRole.id;
        nextRoleKey = targetRole.role_key;
      }

      const nextStatus = body.membership_status ?? existing.membership_status;
      await assertNotLastOrgAdmin(deps, ctx, existing, nextRoleKey, nextStatus);

      const updated = await deps.pg.memberships.save(ctx, {
        ...existing,
        role_id: nextRoleId,
        role_key: nextRoleKey,
        membership_status: nextStatus,
        updated_at_ms: now,
      });
      await deps.pg.users.incrementSessionEpoch(existing.user_id);

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.member.updated',
        targetEntity: 'organization_memberships',
        targetId: memberId,
        correlationId: ctx.traceId,
        now,
        details: {
          before_role: existing.role_key,
          after_role: nextRoleKey,
          before_status: existing.membership_status,
          after_status: nextStatus,
        },
      });

      return c.json({ member: updated }, 200);
    },
  );

  app.delete(
    '/api/v1/orgs/:orgId/members/:memberId',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_users', 'delete'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const memberId = c.req.param('memberId');
      const now = getNowMs(deps);

      const existing = await findOrgMemberById(deps, ctx, memberId);

      await assertNotLastOrgAdmin(deps, ctx, existing, existing.role_key, 'revoked');
      const revoked = await deps.pg.memberships.save(ctx, {
        ...existing,
        membership_status: 'revoked',
        updated_at_ms: now,
      });
      await deps.pg.users.incrementSessionEpoch(existing.user_id);

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.member.revoked',
        targetEntity: 'organization_memberships',
        targetId: memberId,
        correlationId: ctx.traceId,
        now,
      });

      return c.json({ member: revoked }, 200);
    },
  );

  // --- Fine-Grained Role Management ---
  app.get(
    '/api/v1/orgs/:orgId/permissions',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_roles', 'read'),
    (c) => {
      return c.json(
        {
          catalog: ORG_PERMISSION_CATALOG,
          delegatable: ORG_DELEGATABLE_PERMISSIONS,
        },
        200,
      );
    },
  );

  app.get(
    '/api/v1/orgs/:orgId/roles',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_roles', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const roles = await deps.rolesRepo.listRolesByOrg(ctx);
      return c.json({ roles }, 200);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/roles',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_roles', 'create'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const body = await parseValidatedBody(c, CreateCustomRoleRequestSchema);
      const now = getNowMs(deps);

      const actorPerms = resolveEffectivePermissions(ctx.roles, ctx.customPermissions);
      validateCustomRoleGrants(actorPerms, body.permissions);

      const created = await deps.rolesRepo.createCustomRole(ctx, {
        id: generateUuidV7(now),
        org_id: ctx.orgId,
        role_key: body.role_key,
        display_name: body.display_name,
        description: body.description,
        is_system_role: false,
        permissions: body.permissions,
        created_at_ms: now,
        updated_at_ms: now,
      });

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.role.created',
        targetEntity: 'roles',
        targetId: created.id,
        correlationId: ctx.traceId,
        now,
        details: { role_key: created.role_key, after_permissions: created.permissions },
      });

      return c.json({ role: created }, 201);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/roles/:roleId/clone',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_roles', 'create'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const roleId = c.req.param('roleId');
      const body = await parseValidatedBody(c, CloneRoleRequestSchema);
      const now = getNowMs(deps);

      const sourceRole = await deps.rolesRepo.findById(ctx, roleId);
      if (!sourceRole) {
        throw new DomainError('ROLE_NOT_FOUND', 404, `Source role '${roleId}' was not found`);
      }

      const sourcePerms = [...getRolePermissions(sourceRole)];
      const actorPerms = resolveEffectivePermissions(ctx.roles, ctx.customPermissions);
      validateCustomRoleGrants(actorPerms, sourcePerms);

      const cloned = await deps.rolesRepo.createCustomRole(ctx, {
        id: generateUuidV7(now),
        org_id: ctx.orgId,
        role_key: body.role_key,
        display_name: body.display_name,
        description: body.description ?? sourceRole.description,
        is_system_role: false,
        permissions: sourcePerms,
        created_at_ms: now,
        updated_at_ms: now,
      });

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.role.cloned',
        targetEntity: 'roles',
        targetId: cloned.id,
        correlationId: ctx.traceId,
        now,
        details: {
          source_role_id: sourceRole.id,
          role_key: cloned.role_key,
          permissions: cloned.permissions,
        },
      });

      return c.json({ role: cloned }, 201);
    },
  );

  app.patch(
    '/api/v1/orgs/:orgId/roles/:roleId',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_roles', 'update'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const roleId = c.req.param('roleId');
      const body = await parseValidatedBody(c, UpdateCustomRoleRequestSchema);
      const now = getNowMs(deps);

      const existing = await deps.rolesRepo.findById(ctx, roleId);
      if (!existing) {
        throw new DomainError('ROLE_NOT_FOUND', 404, `Role '${roleId}' was not found`);
      }
      if (existing.is_system_role) {
        throw new DomainError(
          'SYSTEM_ROLE_IMMUTABLE',
          403,
          'System roles are immutable and cannot be modified',
        );
      }

      const nextPermissions = body.permissions ?? existing.permissions;
      if (body.permissions !== undefined) {
        const actorPerms = resolveEffectivePermissions(ctx.roles, ctx.customPermissions);
        validateCustomRoleGrants(actorPerms, body.permissions);
      }

      const updated = await deps.rolesRepo.updateCustomRole(ctx, {
        ...existing,
        display_name: body.display_name ?? existing.display_name,
        description: body.description ?? existing.description,
        permissions: nextPermissions,
        updated_at_ms: now,
      });

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.role.updated',
        targetEntity: 'roles',
        targetId: updated.id,
        correlationId: ctx.traceId,
        now,
        details: {
          before_permissions: existing.permissions,
          after_permissions: updated.permissions,
        },
      });

      return c.json({ role: updated }, 200);
    },
  );

  app.delete(
    '/api/v1/orgs/:orgId/roles/:roleId',
    authNMiddleware(deps),
    tenantContextMiddleware(deps),
    requirePermission('org_roles', 'delete'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const roleId = c.req.param('roleId');
      const now = getNowMs(deps);

      const existing = await deps.rolesRepo.findById(ctx, roleId);
      if (!existing) {
        throw new DomainError('ROLE_NOT_FOUND', 404, `Role '${roleId}' was not found`);
      }

      await deps.rolesRepo.deleteCustomRole(ctx, roleId);

      await appendAuditEvent(deps, ctx, {
        actorUserId: ctx.actorUserId,
        actorRole: ctx.roles[0]!,
        action: 'org.role.deleted',
        targetEntity: 'roles',
        targetId: roleId,
        correlationId: ctx.traceId,
        now,
        details: { role_key: existing.role_key },
      });

      return c.json({ deleted: true, role_id: roleId }, 200);
    },
  );
}
