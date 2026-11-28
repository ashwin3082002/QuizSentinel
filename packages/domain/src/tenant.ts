import {
  type ActionType,
  type AnyRoleKey,
  type PermissionGrant,
  ROLE_KEYS,
  type ResourceType,
  type RoleKey,
} from '@quizsentinel/contracts';
import type { TenantContextView } from '@quizsentinel/ports';
import { DomainError } from './errors.js';

export type TenantContext = TenantContextView;

export interface CreateTenantContextInput {
  orgId: string;
  actorUserId: string;
  roles: readonly AnyRoleKey[];
  customPermissions?: readonly PermissionGrant[];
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
    ...(input.customPermissions !== undefined
      ? { customPermissions: Object.freeze([...input.customPermissions]) }
      : {}),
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
    org_roles: ['create', 'read', 'update', 'delete', 'manage'],
    question_bank: ['create', 'read', 'update', 'delete'],
    question_answer_keys: ['read'],
    assessment: ['create', 'read', 'update', 'delete', 'publish'],
    seb_config: ['read', 'update', 'manage'],
    exam_attempt: ['read'],
    proctoring_telemetry: ['read'],
    proctoring_control: ['execute'],
    manual_grading: ['read', 'update', 'execute', 'override'],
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
    org_roles: ['read'],
    assessment: ['read'],
    results: ['read', 'export'],
    proctoring_appeal: ['read'],
    audit_logs: ['read'],
  },
};

const RESOURCE_CATALOG_MAP: Record<ResourceType, readonly ActionType[]> = {
  platform_config: ['create', 'read', 'update', 'delete', 'manage'],
  organization: ['create', 'read', 'update', 'delete', 'manage'],
  org_settings: ['read', 'update'],
  org_integrations: ['create', 'update', 'delete', 'manage'],
  org_users: ['create', 'read', 'update', 'delete', 'manage'],
  org_roles: ['create', 'read', 'update', 'delete', 'manage'],
  question_bank: ['create', 'read', 'update', 'delete'],
  question_answer_keys: ['read'],
  assessment: ['create', 'read', 'update', 'delete', 'publish'],
  seb_config: ['read', 'update', 'manage'],
  exam_attempt: ['create', 'read', 'update', 'execute'],
  proctoring_telemetry: ['create', 'read'],
  proctoring_control: ['execute'],
  manual_grading: ['read', 'update', 'execute', 'override'],
  results: ['read', 'publish', 'export'],
  proctoring_appeal: ['create', 'read', 'resolve'],
  audit_logs: ['read', 'export'],
};

export const ORG_PERMISSION_CATALOG: readonly PermissionGrant[] = Object.freeze(
  (Object.entries(RESOURCE_CATALOG_MAP) as [ResourceType, readonly ActionType[]][]).flatMap(
    ([resource, actions]) => actions.map((action) => Object.freeze({ resource, action })),
  ),
);

export const ORG_DELEGATABLE_PERMISSIONS: readonly PermissionGrant[] = Object.freeze(
  ORG_PERMISSION_CATALOG.filter((grant) => {
    if (grant.resource === 'platform_config' && grant.action !== 'read') {
      return false;
    }
    if (grant.resource === 'organization' && grant.action !== 'read') {
      return false;
    }
    return true;
  }),
);

function grantKey(grant: PermissionGrant): string {
  return `${grant.resource}:${grant.action}`;
}

const DELEGATABLE_GRANT_SET = new Set(ORG_DELEGATABLE_PERMISSIONS.map(grantKey));

export function isSystemRoleKey(roleKey: string): roleKey is RoleKey {
  return (ROLE_KEYS as readonly string[]).includes(roleKey);
}

export function getSystemRolePermissions(roleKey: AnyRoleKey): PermissionGrant[] {
  if (!isSystemRoleKey(roleKey)) {
    return [];
  }
  const map = ROLE_PERMISSIONS[roleKey];
  const grants: PermissionGrant[] = [];
  for (const [resource, actions] of Object.entries(map) as [
    ResourceType,
    readonly ActionType[],
  ][]) {
    for (const action of actions) {
      grants.push({ resource, action });
    }
  }
  return grants;
}

export function resolveEffectivePermissions(
  roles: readonly AnyRoleKey[],
  customPermissions?: readonly PermissionGrant[],
): PermissionGrant[] {
  const seen = new Set<string>();
  const resolved: PermissionGrant[] = [];

  for (const role of roles) {
    for (const grant of getSystemRolePermissions(role)) {
      const key = grantKey(grant);
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(grant);
      }
    }
  }

  if (customPermissions !== undefined) {
    for (const grant of customPermissions) {
      const key = grantKey(grant);
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(grant);
      }
    }
  }

  return resolved;
}

/**
 * Enforces: (a) non-empty grants, (b) Platform Delegation Ceiling, (c) Subset Anti-Escalation.
 */
export function validateCustomRoleGrants(
  actorPermissions: readonly PermissionGrant[],
  requestedGrants: readonly PermissionGrant[],
): void {
  if (requestedGrants.length === 0) {
    throw new DomainError(
      'EMPTY_ROLE_PERMISSIONS',
      422,
      'Custom role must include at least one permission grant',
    );
  }

  const actorSet = new Set(actorPermissions.map(grantKey));
  for (const grant of requestedGrants) {
    const key = grantKey(grant);
    if (!DELEGATABLE_GRANT_SET.has(key)) {
      throw new DomainError(
        'DELEGATION_CEILING_EXCEEDED',
        403,
        `Permission '${key}' exceeds the organization delegation ceiling`,
      );
    }
    if (!actorSet.has(key)) {
      throw new DomainError(
        'PRIVILEGE_ESCALATION_DENIED',
        403,
        `Actor cannot grant unheld permission '${key}'`,
      );
    }
  }
}

export function hasPermission(
  roles: readonly AnyRoleKey[],
  resource: ResourceType,
  action: ActionType,
  customPermissions?: readonly PermissionGrant[],
): boolean {
  for (const role of roles) {
    if (isSystemRoleKey(role)) {
      const allowedActions = ROLE_PERMISSIONS[role][resource];
      if (allowedActions !== undefined && allowedActions.includes(action)) {
        return true;
      }
    }
  }
  if (customPermissions !== undefined) {
    return customPermissions.some(
      (grant) => grant.resource === resource && grant.action === action,
    );
  }
  return false;
}

export function assertPermission(
  ctx: TenantContext,
  resource: ResourceType,
  action: ActionType,
): void {
  if (!hasPermission(ctx.roles, resource, action, ctx.customPermissions)) {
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
