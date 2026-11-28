import { describe, expect, it } from 'vitest';
import {
  DomainError,
  assertPermission,
  assertSameTenant,
  createTenantContext,
  hasPermission,
} from '@quizsentinel/domain';

describe('TenantContext and RBAC matrix', () => {
  const baseInput = {
    orgId: '01957d10-1000-7000-8000-000000000001',
    actorUserId: '01957d10-1000-7000-8000-000000000002',
    roles: ['ORG_ADMIN'] as const,
    sessionId: '01957d10-1000-7000-8000-000000000003',
    sessionEpoch: 2,
    traceId: 'trace-abc',
  };

  it('creates an immutable TenantContext for valid inputs', () => {
    const ctx = createTenantContext(baseInput);
    expect(ctx.orgId).toBe(baseInput.orgId);
    expect(ctx.roles).toEqual(['ORG_ADMIN']);
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.roles)).toBe(true);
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

  it('enforces the 6-role RBAC permission matrix including PLATFORM_SUPER_ADMIN isolation', () => {
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'platform_config', 'manage')).toBe(true);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'question_bank', 'read')).toBe(false);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'question_answer_keys', 'read')).toBe(false);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'exam_attempt', 'read')).toBe(false);
    expect(hasPermission(['PLATFORM_SUPER_ADMIN'], 'audit_logs', 'delete')).toBe(false);

    expect(hasPermission(['ORG_ADMIN'], 'org_integrations', 'manage')).toBe(true);
    expect(hasPermission(['EXAM_CREATOR'], 'assessment', 'publish')).toBe(true);
    expect(hasPermission(['INVIGILATOR'], 'proctoring_control', 'execute')).toBe(true);
    expect(hasPermission(['CANDIDATE'], 'exam_attempt', 'create')).toBe(true);
    expect(hasPermission(['CANDIDATE'], 'question_answer_keys', 'read')).toBe(false);
    expect(hasPermission(['REPORTING_READ_ONLY'], 'results', 'export')).toBe(true);

    // Multi-role union: first role denied, second role allowed
    expect(hasPermission(['CANDIDATE', 'EXAM_CREATOR'], 'question_bank', 'create')).toBe(true);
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
  });

  it('assertSameTenant allows matching orgId and throws 403 CROSS_TENANT_ACCESS on mismatch', () => {
    const ctx = createTenantContext(baseInput);
    expect(() => assertSameTenant(ctx, baseInput.orgId)).not.toThrow();
    expect(() =>
      assertSameTenant(ctx, '01957d10-1000-7000-8000-999999999999'),
    ).toThrow(DomainError);
  });
});
