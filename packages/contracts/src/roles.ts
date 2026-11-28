import { z } from 'zod';

export const ROLE_KEYS = [
  'PLATFORM_SUPER_ADMIN',
  'ORG_ADMIN',
  'EXAM_CREATOR',
  'INVIGILATOR',
  'CANDIDATE',
  'REPORTING_READ_ONLY',
] as const;

export const RoleKeySchema = z.enum(ROLE_KEYS);
export type RoleKey = z.infer<typeof RoleKeySchema>;

export const MembershipStatusSchema = z.enum([
  'invited',
  'active',
  'suspended',
  'revoked',
]);
export type MembershipStatus = z.infer<typeof MembershipStatusSchema>;

export const OrgStatusSchema = z.enum(['active', 'suspended', 'archived']);
export type OrgStatus = z.infer<typeof OrgStatusSchema>;

export const PlanTierSchema = z.enum(['free', 'starter', 'institution', 'enterprise']);
export type PlanTier = z.infer<typeof PlanTierSchema>;

export const RESOURCE_TYPES = [
  'platform_config',
  'organization',
  'org_settings',
  'org_integrations',
  'org_users',
  'question_bank',
  'question_answer_keys',
  'assessment',
  'seb_config',
  'exam_attempt',
  'proctoring_telemetry',
  'proctoring_control',
  'manual_grading',
  'results',
  'proctoring_appeal',
  'audit_logs',
] as const;

export const ResourceTypeSchema = z.enum(RESOURCE_TYPES);
export type ResourceType = z.infer<typeof ResourceTypeSchema>;

export const ACTION_TYPES = [
  'create',
  'read',
  'update',
  'delete',
  'publish',
  'execute',
  'export',
  'override',
  'resolve',
  'manage',
] as const;

export const ActionTypeSchema = z.enum(ACTION_TYPES);
export type ActionType = z.infer<typeof ActionTypeSchema>;
