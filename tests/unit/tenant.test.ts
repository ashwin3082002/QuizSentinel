import { describe, expect, it } from 'vitest';
import {
  DomainError,
  ORG_DELEGATABLE_PERMISSIONS,
  ORG_PERMISSION_CATALOG,
  assertPermission,
  assertSameTenant,
  createTenantContext,
  getSystemRolePermissions,
  hasPermission,
  isSystemRoleKey,
  resolveEffectivePermissions,
  validateCustomRoleGrants,
} from '@quizsentinel/domain';

describe('TenantContext and hybrid fixed+custom RBAC matrix', () => {
  const baseInput = {
    orgId: '01957d10-1000-7000-8000-000000000001',
    actorUserId: '01957d10-1000-7000-8000-000000000002',
    roles: ['ORG_ADMIN'] as const,
    sessionId: '01957d10-1000-7000-8000-000000000003',
    sessionEpoch: 2,
    traceId: 'trace-abc',
  };

  it('creates an immutable TenantContext with optional customPermissions', () => {
    const ctx = createTenantContext(baseInput);
    expect(ctx.orgId).toBe(baseInput.orgId);
    expect(ctx.roles).toEqual(['ORG_ADMIN']);
    expect(ctx.customPermissions).toBeUndefined();
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.roles)).toBe(true);

    const customCtx = createTenantContext({
      ...baseInput,
      roles: ['DEPT_GRADER'],
      customPermissions: [{ resource: 'manual_grading', action: 'read' }],
    });
    expect(customCtx.customPermissions).toEqual([{ resource: 'manual_grading', action: 'read' }]);
    expect(Object.isFrozen(customCtx.customPermissions)).toBe(true);
  });

  it('rejects empty identifiers and empty roles', () => {
    expect(() => createTenantContext({ ...baseInput, orgId: '' })).toThrow(DomainError);
    expect(() => createTenantContext({ ...baseInput, actorUserId: '' })).toThrow(DomainError);
    expect(() => createTenantContext({ ...baseInput, sessionId: '' })).toThrow(DomainError);
    expect(() => createTenantContext({ ...baseInput, traceId: '' })).toThrow(DomainError);
    expect(() => createTenantContext({ ...baseInput, roles: [] })).toThrow(DomainError);

    try {
      createTenantContext({ ...baseInput, roles: [] });
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).httpStatus).toBe(403);
    }
  });

  it('enforces the 6-role RBAC permission matrix and customPermissions evaluation', () => {
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'platform_config', 'manage')).toBe(true);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'question_bank', 'read')).toBe(false);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'question_answer_keys', 'read')).toBe(false);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'exam_attempt', 'read')).toBe(false);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'audit_logs', 'delete')).toBe(false);

    expect(hasPermission(['ORG_ADMIN'], 'org_roles', 'manage')).toBe(true);
    expect(hasPermission(['ORG_ADMIN'], 'org_integrations', 'manage')).toBe(true);
    expect(hasPermission(['EXAM_CREATOR'], 'assessment', 'publish')).toBe(true);
    expect(hasPermission(['INVIGILATOR'], 'proctoring_control', 'execute')).toBe(true);
    expect(hasPermission(['CANDIDATE'], 'exam_attempt', 'create')).toBe(true);
    expect(hasPermission(['CANDIDATE'], 'question_answer_keys', 'read')).toBe(false);
    expect(hasPermission(['REPORTING_READ_ONLY'], 'results', 'export')).toBe(true);

    // Multi-role union: first role denied, second role allowed
    expect(hasPermission(['CANDIDATE', 'EXAM_CREATOR'], 'question_bank', 'create')).toBe(true);

    // Custom role with customPermissions
    expect(
      hasPermission(['DEPT_PROCTOR'], 'proctoring_telemetry', 'read', [
        { resource: 'proctoring_telemetry', action: 'read' },
      ]),
    ).toBe(true);
    expect(
      hasPermission(['DEPT_PROCTOR'], 'proctoring_telemetry', 'create', [
        { resource: 'proctoring_telemetry', action: 'read' },
      ]),
    ).toBe(false);
    expect(hasPermission(['DEPT_PROCTOR'], 'assessment', 'read')).toBe(false);
  });

  it('exposes permission catalogs, resolves effective permissions, and enforces anti-escalation ceiling', () => {
    expect(isSystemRoleKey('ORG_ADMIN')).toBe(true);
    expect(isSystemRoleKey('DEPT_PROCTOR')).toBe(false);
    expect(getSystemRolePermissions('DEPT_PROCTOR')).toEqual([]);
    expect(getSystemRolePermissions('INVIGILATOR').length).toBeGreaterThan(0);

    // Platform delegation ceiling excludes platform_config write/manage and organization write/manage
    expect(
      ORG_PERMISSION_CATALOG.some(
        (g) => g.resource === 'platform_config' && g.action === 'manage',
      ),
    ).toBe(true);
    expect(
      ORG_DELEGATABLE_PERMISSIONS.some(
        (g) => g.resource === 'platform_config' && g.action !== 'read',
      ),
    ).toBe(false);
    expect(
      ORG_DELEGATABLE_PERMISSIONS.some(
        (g) => g.resource === 'organization' && g.action !== 'read',
      ),
    ).toBe(false);
    expect(
      ORG_DELEGATABLE_PERMISSIONS.some(
        (g) => g.resource === 'platform_config' && g.action === 'read',
      ),
    ).toBe(true);

    // Deduplication across overlapping system roles + customPermissions
    const effective = resolveEffectivePermissions(
      ['INVIGILATOR', 'REPORTING_READ_ONLY'],
      [
        { resource: 'assessment', action: 'read' },
        { resource: 'manual_grading', action: 'override' },
      ],
    );
    expect(effective.filter((g) => g.resource === 'assessment' && g.action === 'read')).toHaveLength(1);
    expect(effective.some((g) => g.resource === 'manual_grading' && g.action === 'override')).toBe(true);

    const orgAdminPerms = resolveEffectivePermissions(['ORG_ADMIN']);
    // Empty grants -> 422
    expect(() => validateCustomRoleGrants(orgAdminPerms, [])).toThrow(DomainError);

    // Delegation ceiling exceeded even if actor is PLATFORM_SUPER_ADMIN
    const superAdminPerms = resolveEffectivePermissions(['PLATFORM_SUPER_ADMIN']);
    expect(() =>
      validateCustomRoleGrants(superAdminPerms, [{ resource: 'platform_config', action: 'manage' }]),
    ).toThrow(DomainError);

    // Subset anti-escalation: actor without results:publish cannot grant it
    const creatorPerms = resolveEffectivePermissions(['EXAM_CREATOR']);
    expect(() =>
      validateCustomRoleGrants(creatorPerms, [{ resource: 'results', action: 'publish' }]),
    ).toThrow(DomainError);

    // Valid subset succeeds
    expect(() =>
      validateCustomRoleGrants(orgAdminPerms, [
        { resource: 'proctoring_telemetry', action: 'read' },
        { resource: 'proctoring_control', action: 'execute' },
      ]),
    ).not.toThrow();
  });

  it('assertPermission passes when authorized and throws 403 FORBIDDEN when denied', () => {
    const candidateCtx = createTenantContext({ ...baseInput, roles: ['CANDIDATE'] });
    expect(() => assertPermission(candidateCtx, 'exam_attempt', 'update')).not.toThrow();
    expect(() => assertPermission(candidateCtx, 'assessment', 'publish')).toThrow(DomainError);
    try {
      assertPermission(candidateCtx, 'assessment', 'publish');
    } catch (err) {
      expect((err as DomainError).code).toBe('FORBIDDEN');
      expect((err as DomainError).httpStatus).toBe(403);
    }

    const customCtx = createTenantContext({
      ...baseInput,
      roles: ['DEPT_GRADER'],
      customPermissions: [{ resource: 'manual_grading', action: 'update' }],
    });
    expect(() => assertPermission(customCtx, 'manual_grading', 'update')).not.toThrow();
    expect(() => assertPermission(customCtx, 'org_roles', 'manage')).toThrow(DomainError);
  });

  it('assertSameTenant allows matching orgId and throws 403 CROSS_TENANT_ACCESS on mismatch', () => {
    const ctx = createTenantContext(baseInput);
    expect(() => assertSameTenant(ctx, baseInput.orgId)).not.toThrow();
    expect(() =>
      assertSameTenant(ctx, '01957d10-1000-7000-8000-999999999999'),
    ).toThrow(DomainError);
  });
});
