import type { ActionType, ResourceType, RoleKey } from '@quizsentinel/contracts';
import type { TenantContextView } from '@quizsentinel/ports';
import { DomainError } from './errors.js';

export type TenantContext = TenantContextView;

export interface CreateTenantContextInput {
  orgId: string;
  actorUserId: string;
  roles: readonly RoleKey[];
  sessionId: string;
  sessionEpoch: number;
  traceId: string;
}

export function createTenantContext(input: CreateTenantContextInput): TenantContext {
  if (!input.orgId || !input.actorUserId || !input.sessionId || !input.traceId) {
    throw new DomainError('INVALID_TENANT_CONTEXT', 401, 'TenantContext requires non-empty identifiers');
  }
  if (input.roles.length === 0) {
    throw new DomainError('INVALID_TENANT_CONTEXT', 403, 'TenantContext requires at least one role');
  }
  return Object.freeze({
    orgId: input.orgId,
    actorUserId: input.actorUserId,
    roles: Object.freeze([...input.roles]),
    sessionId: input.sessionId,
    sessionEpoch: input.sessionEpoch,
    traceId: input.traceId,
  });
}

type RolePermissionMap = Record<RoleKey, Partial<Record<ResourceType, readonly ActionType[]>>>;

/**
 * Canonical 6-role RBAC permission matrix aligned with Architecture Spec Section 6.3.
 * PLATFORM_SUPER_ADMIN has zero default access to tenant question banks, answer keys, or candidate attempts.
 */
const ROLE_PERMISSIONS: RolePermissionMap = {
  PLATFORM_SUPER_ADMIN: {
    platform_config: ['create', 'read', 'update', 'delete', 'manage'],
    organization: ['create', 'read', 'update', 'delete', 'manage'],
    org_settings: ['read'],
    audit_logs: ['read', 'export'],
  },
  ORG_ADMIN: {
    platform_config: ['read'],
    organization: ['read'],
    org_settings: ['read', 'update'],
    org_integrations: ['create', 'update', 'delete', 'manage'],
    org_users: ['create', 'read', 'update', 'delete', 'manage'],
    question_bank: ['create', 'read', 'update', 'delete'],
    question_answer_keys: ['read'],
    assessment: ['create', 'read', 'update', 'delete', 'publish'],
    seb_config: ['read', 'update', 'manage'],
    exam_attempt: ['read'],
    proctoring_telemetry: ['read'],
    proctoring_control: ['execute'],
    manual_grading: ['read', 'override'],
    results: ['read', 'publish', 'export'],
    proctoring_appeal: ['read', 'resolve'],
    audit_logs: ['read', 'export'],
  },
  EXAM_CREATOR: {
    platform_config: ['read'],
    org_users: ['read'],
    question_bank: ['create', 'read', 'update', 'delete'],
    question_answer_keys: ['read'],
    assessment: ['create', 'read', 'update', 'delete', 'publish'],
    seb_config: ['read', 'update', 'manage'],
    exam_attempt: ['read'],
    proctoring_telemetry: ['read'],
    proctoring_control: ['execute'],
    manual_grading: ['read', 'update', 'execute'],
    results: ['read', 'export'],
    proctoring_appeal: ['read'],
    audit_logs: ['read'],
  },
  INVIGILATOR: {
    org_users: ['read'],
    assessment: ['read'],
    seb_config: ['read'],
    proctoring_telemetry: ['read'],
    proctoring_control: ['execute'],
    proctoring_appeal: ['create', 'read'],
    audit_logs: ['read'],
  },
  CANDIDATE: {
    org_users: ['read', 'update'],
    assessment: ['read'],
    seb_config: ['read'],
    exam_attempt: ['create', 'read', 'update', 'execute'],
    proctoring_telemetry: ['create'],
    results: ['read'],
    proctoring_appeal: ['create', 'read'],
  },
  REPORTING_READ_ONLY: {
    org_settings: ['read'],
    org_users: ['read'],
    assessment: ['read'],
    results: ['read', 'export'],
    proctoring_appeal: ['read'],
    audit_logs: ['read'],
  },
};

export function hasPermission(
  roles: readonly RoleKey[],
  resource: ResourceType,
  action: ActionType,
): boolean {
  for (const role of roles) {
    const allowedActions = ROLE_PERMISSIONS[role][resource];
    if (allowedActions !== undefined && allowedActions.includes(action)) {
      return true;
    }
  }
  return false;
}

export function assertPermission(
  ctx: TenantContext,
  resource: ResourceType,
  action: ActionType,
): void {
  if (!hasPermission(ctx.roles, resource, action)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      `Role(s) [${ctx.roles.join(', ')}] lack '${action}' permission on '${resource}'`,
    );
  }
}

export function assertSameTenant(ctx: TenantContext, targetOrgId: string): void {
  if (ctx.orgId !== targetOrgId) {
    throw new DomainError(
      'CROSS_TENANT_ACCESS',
      403,
      'Resource does not belong to the active organization context',
    );
  }
}
