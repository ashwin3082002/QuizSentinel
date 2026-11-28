import { PGlite } from '@electric-sql/pglite';
import { createPostgresAdapter, createPostgresRoleRepository } from '@quizsentinel/adapters';
import {
  type ActionType,
  CustomRoleKeySchema,
  type OrganizationEntity,
  type OrganizationMembershipEntity,
  type PermissionGrant,
  ROLE_KEYS,
  type ResourceType,
  type RoleEntity,
  type UserEntity,
} from '@quizsentinel/contracts';
import {
  DomainError,
  ORG_DELEGATABLE_PERMISSIONS,
  ORG_PERMISSION_CATALOG,
  assertPermission,
  assertSameTenant,
  createTenantContext,
  generateUuidV7,
  getSystemRolePermissions,
  hasPermission,
  isSystemRoleKey,
  resolveEffectivePermissions,
  validateCustomRoleGrants,
} from '@quizsentinel/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE_TS = 1_740_100_000_000;
const SHA_A = '1'.repeat(64);
const SHA_B = '2'.repeat(64);
const SHA_C = '3'.repeat(64);

function makeOrg(id: string, slug: string, name: string): OrganizationEntity {
  return {
    id,
    slug,
    name,
    status: 'active',
    data_residency_region: 'US',
    plan_tier: 'institution',
    dek_key_id: `dek-${slug}`,
    branding_json: { brand_primary: '#1E40AF' },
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
    created_at_ms: BASE_TS,
    updated_at_ms: BASE_TS,
  };
}

function makeUser(id: string, emailHmac: string): UserEntity {
  return {
    id,
    external_auth_provider: null,
    external_auth_subject: null,
    email_encrypted: `enc-${id}`,
    email_hmac: emailHmac,
    display_name_encrypted: `name-${id}`,
    password_hash: 'argon2id$hash',
    mfa_enabled: false,
    mfa_secret_encrypted: null,
    user_dek_id: `udek-${id}`,
    session_epoch: 0,
    status: 'active',
    created_at_ms: BASE_TS,
    updated_at_ms: BASE_TS,
  };
}

describe('Hybrid RBAC, Anti-Escalation & Custom Roles Postgres RLS (PGlite)', () => {
  const orgAId = generateUuidV7(BASE_TS + 1);
  const orgBId = generateUuidV7(BASE_TS + 2);
  const adminAId = generateUuidV7(BASE_TS + 3);
  const adminBId = generateUuidV7(BASE_TS + 4);
  const graderUserId = generateUuidV7(BASE_TS + 5);

  const ctxA = createTenantContext({
    orgId: orgAId,
    actorUserId: adminAId,
    roles: ['ORG_ADMIN'],
    sessionId: generateUuidV7(BASE_TS + 6),
    sessionEpoch: 0,
    traceId: 'trace-rbac-a',
  });

  const ctxB = createTenantContext({
    orgId: orgBId,
    actorUserId: adminBId,
    roles: ['ORG_ADMIN'],
    sessionId: generateUuidV7(BASE_TS + 7),
    sessionEpoch: 0,
    traceId: 'trace-rbac-b',
  });

  let adapter: Awaited<ReturnType<typeof createPostgresAdapter>>;
  let rolesRepo: Awaited<ReturnType<typeof createPostgresRoleRepository>>;

  beforeAll(async () => {
    const pglite = new PGlite();
    adapter = await createPostgresAdapter(pglite);
    rolesRepo = await createPostgresRoleRepository(adapter);
    // Verify idempotent re-initialization on existing schema/seed data
    rolesRepo = await createPostgresRoleRepository(adapter);

    await adapter.platformAdmin.createOrganization(makeOrg(orgAId, 'rbac-alpha', 'RBAC Alpha'));
    await adapter.platformAdmin.createOrganization(makeOrg(orgBId, 'rbac-beta', 'RBAC Beta'));
    await adapter.users.save(makeUser(adminAId, SHA_A));
    await adapter.users.save(makeUser(adminBId, SHA_B));
    await adapter.users.save(makeUser(graderUserId, SHA_C));

    const orgAdminRole = await rolesRepo.findByKey(ctxA, 'ORG_ADMIN');
    expect(orgAdminRole).not.toBeNull();

    await adapter.memberships.save(ctxA, {
      id: generateUuidV7(BASE_TS + 10),
      org_id: orgAId,
      user_id: adminAId,
      role_id: orgAdminRole!.id,
      role_key: 'ORG_ADMIN',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: BASE_TS,
      updated_at_ms: BASE_TS,
    });

    await adapter.memberships.save(ctxB, {
      id: generateUuidV7(BASE_TS + 11),
      org_id: orgBId,
      user_id: adminBId,
      role_id: orgAdminRole!.id,
      role_key: 'ORG_ADMIN',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: BASE_TS,
      updated_at_ms: BASE_TS,
    });
  });

  afterAll(async () => {
    await adapter.pglite.close();
  });

  it('seeds 6 immutable system roles, enforces FORCE RLS on role_permissions, and excludes PLATFORM_SUPER_ADMIN from listRolesByOrg', async () => {
    const rlsRes = await adapter.pglite.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
       WHERE relnamespace = 'public'::regnamespace
         AND relname IN ('roles', 'role_permissions')
       ORDER BY relname`,
    );
    expect(rlsRes.rows).toEqual([
      { relname: 'role_permissions', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'roles', relrowsecurity: true, relforcerowsecurity: true },
    ]);

    const orgRoles = await rolesRepo.listRolesByOrg(ctxA);
    const orgRoleKeys = orgRoles.map((r) => r.role_key);
    expect(orgRoleKeys).not.toContain('PLATFORM_SUPER_ADMIN');
    expect(new Set(orgRoleKeys)).toEqual(
      new Set(['ORG_ADMIN', 'EXAM_CREATOR', 'INVIGILATOR', 'CANDIDATE', 'REPORTING_READ_ONLY']),
    );

    for (const role of orgRoles) {
      expect(role.is_system_role).toBe(true);
      expect(role.org_id).toBeNull();
      expect(role.display_name.length).toBeGreaterThan(0);
      expect(role.description.length).toBeGreaterThan(0);

      const expected = getSystemRolePermissions(role.role_key)
        .map((g) => `${g.resource}:${g.action}`)
        .sort();
      const actual = role.permissions.map((g) => `${g.resource}:${g.action}`).sort();
      expect(actual).toEqual(expected);
    }

    const superAdmin = await rolesRepo.findByKey(ctxA, 'PLATFORM_SUPER_ADMIN');
    expect(superAdmin).not.toBeNull();
    expect(superAdmin!.is_system_role).toBe(true);

    const foundById = await rolesRepo.findById(ctxA, superAdmin!.id);
    expect(foundById?.role_key).toBe('PLATFORM_SUPER_ADMIN');

    expect(await rolesRepo.findByKey(ctxA, 'NON_EXISTENT_CUSTOM_ROLE')).toBeNull();
    expect(await rolesRepo.findById(ctxA, generateUuidV7(BASE_TS + 99))).toBeNull();
  });

  it('enforces domain delegation ceiling, subset anti-escalation, and hybrid TenantContext evaluation', () => {
    expect(CustomRoleKeySchema.safeParse('BLIND_GRADER').success).toBe(true);
    expect(CustomRoleKeySchema.safeParse('ORG_ADMIN').success).toBe(false);
    expect(CustomRoleKeySchema.safeParse('lowercase_role').success).toBe(false);

    for (const rk of ROLE_KEYS) {
      expect(isSystemRoleKey(rk)).toBe(true);
    }
    expect(isSystemRoleKey('BLIND_GRADER')).toBe(false);
    expect(getSystemRolePermissions('BLIND_GRADER')).toEqual([]);

    // Catalog vs Delegation Ceiling checks
    const delegatableSet = new Set(ORG_DELEGATABLE_PERMISSIONS.map((g) => `${g.resource}:${g.action}`));
    expect(ORG_PERMISSION_CATALOG.some((g) => g.resource === 'org_roles' && g.action === 'manage')).toBe(
      true,
    );
    expect(delegatableSet.has('org_roles:manage')).toBe(true);
    expect(delegatableSet.has('platform_config:read')).toBe(true);
    expect(delegatableSet.has('organization:read')).toBe(true);
    for (const blockedAction of ['create', 'update', 'delete', 'manage'] as const) {
      expect(delegatableSet.has(`platform_config:${blockedAction}`)).toBe(false);
      expect(delegatableSet.has(`organization:${blockedAction}`)).toBe(false);
    }

    // resolveEffectivePermissions deduplicates system overlaps + custom grants
    const creatorAndInvigilator = resolveEffectivePermissions(['EXAM_CREATOR', 'INVIGILATOR']);
    expect(
      creatorAndInvigilator.filter((g) => g.resource === 'proctoring_control' && g.action === 'execute'),
    ).toHaveLength(1);

    const withCustomOverlap = resolveEffectivePermissions(
      ['REPORTING_READ_ONLY'],
      [
        { resource: 'results', action: 'read' },
        { resource: 'manual_grading', action: 'execute' },
      ],
    );
    expect(withCustomOverlap.filter((g) => g.resource === 'results' && g.action === 'read')).toHaveLength(
      1,
    );
    expect(
      withCustomOverlap.some((g) => g.resource === 'manual_grading' && g.action === 'execute'),
    ).toBe(true);

    // validateCustomRoleGrants: empty grants rejected
    const orgAdminGrants = resolveEffectivePermissions(['ORG_ADMIN']);
    expect(() => validateCustomRoleGrants(orgAdminGrants, [])).toThrowError(DomainError);
    try {
      validateCustomRoleGrants(orgAdminGrants, []);
    } catch (err) {
      expect(err).toMatchObject({ code: 'EMPTY_ROLE_PERMISSIONS', httpStatus: 422 });
    }

    // Platform Delegation Ceiling blocks platform_config:manage and organization:delete even for PLATFORM_SUPER_ADMIN
    const superAdminGrants = resolveEffectivePermissions(['PLATFORM_SUPER_ADMIN']);
    for (const ceilingGrant of [
      { resource: 'platform_config', action: 'manage' },
      { resource: 'organization', action: 'delete' },
      { resource: 'results', action: 'manage' },
    ] satisfies PermissionGrant[]) {
      expect(() => validateCustomRoleGrants(superAdminGrants, [ceilingGrant])).toThrowError(
        DomainError,
      );
      try {
        validateCustomRoleGrants(superAdminGrants, [ceilingGrant]);
      } catch (err) {
        expect(err).toMatchObject({ code: 'DELEGATION_CEILING_EXCEEDED', httpStatus: 403 });
      }
    }

    // Subset anti-escalation: EXAM_CREATOR cannot grant results:publish or org_roles:create
    const creatorGrants = resolveEffectivePermissions(['EXAM_CREATOR']);
    expect(() =>
      validateCustomRoleGrants(creatorGrants, [{ resource: 'results', action: 'publish' }]),
    ).toThrowError(DomainError);
    try {
      validateCustomRoleGrants(creatorGrants, [{ resource: 'results', action: 'publish' }]);
    } catch (err) {
      expect(err).toMatchObject({ code: 'PRIVILEGE_ESCALATION_DENIED', httpStatus: 403 });
    }

    // Custom role delegator can delegate subset of held permissions, not unheld ones
    const customDelegatorPerms: PermissionGrant[] = [
      { resource: 'org_roles', action: 'create' },
      { resource: 'question_bank', action: 'read' },
    ];
    expect(() =>
      validateCustomRoleGrants(customDelegatorPerms, [{ resource: 'question_bank', action: 'read' }]),
    ).not.toThrow();
    expect(() =>
      validateCustomRoleGrants(customDelegatorPerms, [{ resource: 'question_bank', action: 'delete' }]),
    ).toThrowError(DomainError);

    // ORG_ADMIN delegating valid org-scoped grants succeeds
    expect(() =>
      validateCustomRoleGrants(orgAdminGrants, [
        { resource: 'manual_grading', action: 'read' },
        { resource: 'results', action: 'read' },
      ]),
    ).not.toThrow();

    // createTenantContext validation + customPermissions evaluation
    expect(() =>
      createTenantContext({
        orgId: '',
        actorUserId: adminAId,
        roles: ['ORG_ADMIN'],
        sessionId: 's1',
        sessionEpoch: 0,
        traceId: 't1',
      }),
    ).toThrowError(DomainError);
    expect(() =>
      createTenantContext({
        orgId: orgAId,
        actorUserId: adminAId,
        roles: [],
        sessionId: 's1',
        sessionEpoch: 0,
        traceId: 't1',
      }),
    ).toThrowError(DomainError);

    const customCtx = createTenantContext({
      orgId: orgAId,
      actorUserId: graderUserId,
      roles: ['BLIND_GRADER'],
      customPermissions: [
        { resource: 'manual_grading', action: 'read' },
        { resource: 'manual_grading', action: 'execute' },
      ],
      sessionId: generateUuidV7(BASE_TS + 20),
      sessionEpoch: 0,
      traceId: 'trace-custom-ctx',
    });

    expect(hasPermission(customCtx.roles, 'manual_grading', 'execute', customCtx.customPermissions)).toBe(
      true,
    );
    expect(hasPermission(customCtx.roles, 'manual_grading', 'override', customCtx.customPermissions)).toBe(
      false,
    );
    expect(hasPermission(['BLIND_GRADER'], 'manual_grading', 'read')).toBe(false);
    expect(hasPermission(['INVIGILATOR'], 'question_bank', 'read')).toBe(false);
    expect(hasPermission(['INVIGILATOR'], 'assessment', 'create')).toBe(false);
    expect(hasPermission(['INVIGILATOR'], 'assessment', 'read')).toBe(true);
    expect(() => assertPermission(customCtx, 'manual_grading', 'read')).not.toThrow();
    expect(() => assertPermission(customCtx, 'org_roles', 'create')).toThrowError(DomainError);

    expect(() => assertSameTenant(customCtx, orgAId)).not.toThrow();
    expect(() => assertSameTenant(customCtx, orgBId)).toThrowError(DomainError);
  });

  it('supports custom role CRUD, enforces system immutability, unknown permission rejection, and ROLE_IN_USE guard', async () => {
    const blindGraderId = generateUuidV7(BASE_TS + 30);
    const grants: PermissionGrant[] = [
      { resource: 'manual_grading', action: 'read' },
      { resource: 'manual_grading', action: 'override' },
    ];
    validateCustomRoleGrants(resolveEffectivePermissions(['ORG_ADMIN']), grants);

    const created = await rolesRepo.createCustomRole(ctxA, {
      id: blindGraderId,
      org_id: orgAId,
      role_key: 'BLIND_GRADER',
      display_name: 'Blind Grader',
      description: 'Scores essay answers without seeing candidate PII',
      is_system_role: false,
      permissions: grants,
      created_at_ms: BASE_TS + 30,
      updated_at_ms: BASE_TS + 30,
    });
    expect(created.id).toBe(blindGraderId);
    expect(created.org_id).toBe(orgAId);
    expect(created.is_system_role).toBe(false);
    expect(created.permissions).toEqual([
      { resource: 'manual_grading', action: 'override' },
      { resource: 'manual_grading', action: 'read' },
    ]);

    const orgARoles = await rolesRepo.listRolesByOrg(ctxA);
    expect(orgARoles.some((r) => r.id === blindGraderId && r.role_key === 'BLIND_GRADER')).toBe(true);
    expect((await rolesRepo.findByKey(ctxA, 'BLIND_GRADER'))?.id).toBe(blindGraderId);

    // Reject creating system role or using reserved system role key
    await expect(
      rolesRepo.createCustomRole(ctxA, {
        ...created,
        id: generateUuidV7(BASE_TS + 31),
        role_key: 'FAKE_SYSTEM',
        is_system_role: true,
      }),
    ).rejects.toMatchObject({ code: 'SYSTEM_ROLE_IMMUTABLE', httpStatus: 403 });

    await expect(
      rolesRepo.createCustomRole(ctxA, {
        ...created,
        id: generateUuidV7(BASE_TS + 32),
        role_key: 'ORG_ADMIN',
        is_system_role: false,
      }),
    ).rejects.toMatchObject({ code: 'SYSTEM_ROLE_IMMUTABLE', httpStatus: 403 });

    // Reject duplicate role_key in same org
    await expect(
      rolesRepo.createCustomRole(ctxA, {
        ...created,
        id: generateUuidV7(BASE_TS + 33),
      }),
    ).rejects.toMatchObject({ code: 'ROLE_ALREADY_EXISTS', httpStatus: 409 });

    // Same role_key in Org B succeeds independently
    const orgBGraderId = generateUuidV7(BASE_TS + 34);
    const createdInB = await rolesRepo.createCustomRole(ctxB, {
      ...created,
      id: orgBGraderId,
      org_id: orgBId,
      permissions: [{ resource: 'manual_grading', action: 'read' }],
    });
    expect(createdInB.org_id).toBe(orgBId);

    // Unknown permission rejected with 422 UNKNOWN_PERMISSION
    await expect(
      rolesRepo.createCustomRole(ctxA, {
        id: generateUuidV7(BASE_TS + 35),
        org_id: orgAId,
        role_key: 'BAD_PERM_ROLE',
        display_name: 'Bad Perm Role',
        description: '',
        is_system_role: false,
        permissions: [{ resource: 'audit_logs', action: 'delete' as ActionType }],
        created_at_ms: BASE_TS + 35,
        updated_at_ms: BASE_TS + 35,
      }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_PERMISSION', httpStatus: 422 });

    // Update custom role permissions & metadata
    const updated = await rolesRepo.updateCustomRole(ctxA, {
      ...created,
      display_name: 'Senior Blind Grader',
      description: 'Updated description',
      permissions: [
        { resource: 'manual_grading', action: 'read' },
        { resource: 'results', action: 'read' },
      ],
      updated_at_ms: BASE_TS + 40,
    });
    expect(updated.display_name).toBe('Senior Blind Grader');
    expect(updated.description).toBe('Updated description');
    expect(updated.permissions).toEqual([
      { resource: 'manual_grading', action: 'read' },
      { resource: 'results', action: 'read' },
    ]);

    // Update errors: missing role (404) and system role immutable (403)
    await expect(
      rolesRepo.updateCustomRole(ctxA, {
        ...updated,
        id: generateUuidV7(BASE_TS + 999),
      }),
    ).rejects.toMatchObject({ code: 'ROLE_NOT_FOUND', httpStatus: 404 });

    const sysExamCreator = (await rolesRepo.findByKey(ctxA, 'EXAM_CREATOR'))!;
    await expect(
      rolesRepo.updateCustomRole(ctxA, {
        ...sysExamCreator,
        display_name: 'Tampered',
      }),
    ).rejects.toMatchObject({ code: 'SYSTEM_ROLE_IMMUTABLE', httpStatus: 403 });

    // Unknown permission in update throws 422 and rolls back
    await expect(
      rolesRepo.updateCustomRole(ctxA, {
        ...updated,
        permissions: [{ resource: 'nonexistent' as ResourceType, action: 'read' }],
      }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_PERMISSION', httpStatus: 422 });
    expect((await rolesRepo.findById(ctxA, blindGraderId))?.display_name).toBe('Senior Blind Grader');

    // Assign custom role to member -> ROLE_IN_USE blocks deletion
    const graderMembership: OrganizationMembershipEntity = {
      id: generateUuidV7(BASE_TS + 45),
      org_id: orgAId,
      user_id: graderUserId,
      role_id: blindGraderId,
      role_key: 'BLIND_GRADER',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: BASE_TS + 45,
      updated_at_ms: BASE_TS + 45,
    };
    await adapter.memberships.save(ctxA, graderMembership);
    expect(await rolesRepo.countMembersAssignedToRole(ctxA, blindGraderId)).toBe(1);

    await expect(rolesRepo.deleteCustomRole(ctxA, blindGraderId)).rejects.toMatchObject({
      code: 'ROLE_IN_USE',
      httpStatus: 409,
    });

    // Reassign member to system role -> deletion succeeds
    const readOnlyRole = (await rolesRepo.findByKey(ctxA, 'REPORTING_READ_ONLY'))!;
    await adapter.memberships.save(ctxA, {
      ...graderMembership,
      role_id: readOnlyRole.id,
      role_key: 'REPORTING_READ_ONLY',
      updated_at_ms: BASE_TS + 50,
    });
    expect(await rolesRepo.countMembersAssignedToRole(ctxA, blindGraderId)).toBe(0);

    await rolesRepo.deleteCustomRole(ctxA, blindGraderId);
    expect(await rolesRepo.findById(ctxA, blindGraderId)).toBeNull();

    // Delete errors: missing role (404) and system role immutable (403)
    await expect(rolesRepo.deleteCustomRole(ctxA, blindGraderId)).rejects.toMatchObject({
      code: 'ROLE_NOT_FOUND',
      httpStatus: 404,
    });
    await expect(rolesRepo.deleteCustomRole(ctxA, sysExamCreator.id)).rejects.toMatchObject({
      code: 'SYSTEM_ROLE_IMMUTABLE',
      httpStatus: 403,
    });
  });

  it('isolates custom roles across tenants via repository and direct SQL FORCE RLS under quizsentinel_app', async () => {
    const orgAOnlyRoleId = generateUuidV7(BASE_TS + 60);
    const orgAOnlyRole: RoleEntity = {
      id: orgAOnlyRoleId,
      org_id: orgAId,
      role_key: 'ORG_A_ONLY_CUSTOM',
      display_name: 'Org A Only Custom',
      description: 'Isolated to Org A',
      is_system_role: false,
      permissions: [{ resource: 'assessment', action: 'read' }],
      created_at_ms: BASE_TS + 60,
      updated_at_ms: BASE_TS + 60,
    };
    await rolesRepo.createCustomRole(ctxA, orgAOnlyRole);

    // Org B cannot see, count, update, or delete Org A's custom role via repository
    const orgBRoles = await rolesRepo.listRolesByOrg(ctxB);
    expect(orgBRoles.some((r) => r.id === orgAOnlyRoleId)).toBe(false);
    expect(await rolesRepo.findById(ctxB, orgAOnlyRoleId)).toBeNull();
    expect(await rolesRepo.findByKey(ctxB, 'ORG_A_ONLY_CUSTOM')).toBeNull();
    expect(await rolesRepo.countMembersAssignedToRole(ctxB, orgAOnlyRoleId)).toBe(0);

    await expect(
      rolesRepo.updateCustomRole(ctxB, { ...orgAOnlyRole, display_name: 'Cross-Tenant Hijack' }),
    ).rejects.toMatchObject({ code: 'ROLE_NOT_FOUND', httpStatus: 404 });
    await expect(rolesRepo.deleteCustomRole(ctxB, orgAOnlyRoleId)).rejects.toMatchObject({
      code: 'ROLE_NOT_FOUND',
      httpStatus: 404,
    });

    const sysAdminRole = (await rolesRepo.findByKey(ctxA, 'ORG_ADMIN'))!;

    const runAsOrgAppTx = async <T>(
      currentOrgId: string,
      fn: (tx: Parameters<Parameters<typeof adapter.pglite.transaction>[0]>[0]) => Promise<T>,
    ): Promise<T> =>
      adapter.pglite.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE quizsentinel_app');
        await tx.query("SELECT set_config('app.current_org_id', $1, true)", [currentOrgId]);
        return fn(tx);
      });

    // Direct SQL read + non-throwing UPDATE/DELETE under quizsentinel_app in Org B context
    const dangerousPermId = await runAsOrgAppTx(orgBId, async (tx) => {
      const visibleRoles = await tx.query<{ id: string; org_id: string | null }>(
        'SELECT id, org_id FROM roles',
      );
      expect(visibleRoles.rows.some((r) => r.id === orgAOnlyRoleId)).toBe(false);
      expect(visibleRoles.rows.every((r) => r.org_id === null || r.org_id === orgBId)).toBe(true);

      const visiblePerms = await tx.query<{ role_id: string }>('SELECT role_id FROM role_permissions');
      expect(visiblePerms.rows.some((rp) => rp.role_id === orgAOnlyRoleId)).toBe(false);

      // UPDATE/DELETE against system roles or Org A custom roles affects 0 rows under RLS
      const updSys = await tx.query('UPDATE roles SET display_name = $1 WHERE id = $2', [
        'Hacked',
        sysAdminRole.id,
      ]);
      expect(updSys.affectedRows).toBe(0);

      const updOrgA = await tx.query('UPDATE roles SET display_name = $1 WHERE id = $2', [
        'Hacked',
        orgAOnlyRoleId,
      ]);
      expect(updOrgA.affectedRows).toBe(0);

      const delSys = await tx.query('DELETE FROM roles WHERE id = $1', [sysAdminRole.id]);
      expect(delSys.affectedRows).toBe(0);

      const delOrgA = await tx.query('DELETE FROM roles WHERE id = $1', [orgAOnlyRoleId]);
      expect(delOrgA.affectedRows).toBe(0);

      const delSysPerm = await tx.query('DELETE FROM role_permissions WHERE role_id = $1', [
        sysAdminRole.id,
      ]);
      expect(delSysPerm.affectedRows).toBe(0);

      const delOrgAPerm = await tx.query('DELETE FROM role_permissions WHERE role_id = $1', [
        orgAOnlyRoleId,
      ]);
      expect(delOrgAPerm.affectedRows).toBe(0);

      const permRow = await tx.query<{ id: string }>(
        "SELECT id FROM permissions WHERE resource = 'platform_config' AND action = 'manage'",
      );
      return permRow.rows[0]!.id;
    });

    // Each rejecting RLS/privilege violation runs in its own isolated transaction
    await expect(
      runAsOrgAppTx(orgBId, (tx) =>
        tx.query(
          `INSERT INTO roles (id, org_id, role_key, display_name, description, is_system_role, created_at_ms, updated_at_ms)
           VALUES ($1, $2, 'FORGED_CROSS', 'Forged', '', false, $3, $3)`,
          [generateUuidV7(BASE_TS + 61), orgAId, BASE_TS],
        ),
      ),
    ).rejects.toThrow();

    await expect(
      runAsOrgAppTx(orgBId, (tx) =>
        tx.query(
          `INSERT INTO roles (id, org_id, role_key, display_name, description, is_system_role, created_at_ms, updated_at_ms)
           VALUES ($1, NULL, 'FORGED_SYS', 'Forged Sys', '', true, $2, $2)`,
          [generateUuidV7(BASE_TS + 62), BASE_TS],
        ),
      ),
    ).rejects.toThrow();

    await expect(
      runAsOrgAppTx(orgBId, (tx) =>
        tx.query('INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)', [
          sysAdminRole.id,
          dangerousPermId,
        ]),
      ),
    ).rejects.toThrow();

    await expect(
      runAsOrgAppTx(orgBId, (tx) =>
        tx.query('INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)', [
          orgAOnlyRoleId,
          dangerousPermId,
        ]),
      ),
    ).rejects.toThrow();

    await expect(
      runAsOrgAppTx(orgBId, (tx) =>
        tx.query(
          `INSERT INTO permissions (id, resource, action, description)
           VALUES ($1, 'hacked', 'manage', 'forged')`,
          [generateUuidV7(BASE_TS + 63)],
        ),
      ),
    ).rejects.toThrow();

    // Empty app.current_org_id blocks custom role visibility and writes
    await runAsOrgAppTx('', async (tx) => {
      const rows = await tx.query<{ org_id: string | null }>('SELECT org_id FROM roles');
      expect(rows.rows.every((r) => r.org_id === null)).toBe(true);
    });

    await expect(
      runAsOrgAppTx('', (tx) =>
        tx.query(
          `INSERT INTO roles (id, org_id, role_key, display_name, description, is_system_role, created_at_ms, updated_at_ms)
           VALUES ($1, $2, 'NO_CTX_ROLE', 'No Ctx', '', false, $3, $3)`,
          [generateUuidV7(BASE_TS + 64), orgAId, BASE_TS],
        ),
      ),
    ).rejects.toThrow();
  });
});
