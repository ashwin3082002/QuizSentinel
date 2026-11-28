import { AsyncLocalStorage } from 'node:async_hooks';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import type {
  AnswerEntity,
  AssessmentEntity,
  AssessmentQuestionEntity,
  AssessmentSectionEntity,
  AuditLogEntity,
  CandidateAssignmentEntity,
  ExamSessionEntity,
  FileAttachmentEntity,
  IntegrationConfigurationEntity,
  NotificationEntity,
  OrganizationEntity,
  OrganizationMembershipEntity,
  PaginationQuery,
  ProctoringEventEntity,
  QuestionCategoryEntity,
  QuestionEntity,
  QuestionVersionEntity,
  ResultEntity,
  SebSessionDataEntity,
  SubmissionEntity,
  UserEntity,
} from '@quizsentinel/contracts';
import {
  DomainError,
  GENESIS_HASH_HEX,
  computeHashChainEntry,
  generateUuidV7,
} from '@quizsentinel/domain';
import type {
  AnswerRepositoryPort,
  AssessmentRepositoryPort,
  AssignmentRepositoryPort,
  AuditLogPort,
  CachePort,
  CategoryRepositoryPort,
  CursorPage,
  DomainJobName,
  EventBusPort,
  ExamSessionRepositoryPort,
  FileAttachmentRepositoryPort,
  IdempotencyPort,
  IdempotencyState,
  IntegrationConfigRepositoryPort,
  JobEnqueueOptions,
  JobQueuePort,
  JobStatusRecord,
  MembershipRepositoryPort,
  NotificationRepositoryPort,
  OrganizationRepositoryPort,
  PlatformAdminRepositoryPort,
  ProctoringEventRepositoryPort,
  QuestionRepositoryPort,
  RateLimitPort,
  RateLimitResult,
  ResultRepositoryPort,
  SchedulerPort,
  SebSessionRepositoryPort,
  SessionPort,
  SessionRecord,
  SubmissionRepositoryPort,
  TenantContextView,
  UnitOfWorkPort,
  UserRepositoryPort,
} from '@quizsentinel/ports';

const SCHEMA_DDL = `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'quizsentinel_app') THEN
    CREATE ROLE quizsentinel_app NOLOGIN NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'quizsentinel_platform_admin') THEN
    CREATE ROLE quizsentinel_platform_admin NOLOGIN BYPASSRLS;
  END IF;
END
$$;

-- 1. organizations
CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  data_residency_region TEXT NOT NULL,
  plan_tier TEXT NOT NULL,
  dek_key_id TEXT NOT NULL,
  branding_json JSONB NOT NULL,
  security_policy_json JSONB NOT NULL,
  retention_policy_json JSONB NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

-- 2. users
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  external_auth_provider TEXT,
  external_auth_subject TEXT,
  email_encrypted TEXT NOT NULL,
  email_hmac TEXT NOT NULL UNIQUE,
  display_name_encrypted TEXT NOT NULL,
  password_hash TEXT,
  mfa_enabled BOOLEAN NOT NULL,
  mfa_secret_encrypted TEXT,
  user_dek_id TEXT,
  session_epoch INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

-- 3. roles, permissions, role_permissions
CREATE TABLE IF NOT EXISTS roles (
  id UUID PRIMARY KEY,
  org_id UUID REFERENCES organizations(id),
  role_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  is_system_role BOOLEAN NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS permissions (
  id UUID PRIMARY KEY,
  resource TEXT NOT NULL,
  action TEXT NOT NULL,
  description TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id UUID NOT NULL REFERENCES roles(id),
  permission_id UUID NOT NULL REFERENCES permissions(id),
  PRIMARY KEY (role_id, permission_id)
);

-- 4. organization_memberships
CREATE TABLE IF NOT EXISTS organization_memberships (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  user_id UUID NOT NULL REFERENCES users(id),
  role_id UUID NOT NULL,
  role_key TEXT NOT NULL,
  membership_status TEXT NOT NULL,
  invite_token_hash TEXT,
  invite_expires_at_ms BIGINT,
  external_org_ref TEXT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE (org_id, user_id)
);

-- 5 & 7. question_categories, question_tags, question_tag_map, questions
CREATE TABLE IF NOT EXISTS question_categories (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  parent_category_id UUID REFERENCES question_categories(id),
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS questions (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  primary_category_id UUID REFERENCES question_categories(id),
  question_type TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  status TEXT NOT NULL,
  latest_version_id UUID NOT NULL,
  latest_version_number INTEGER NOT NULL,
  title_summary TEXT NOT NULL,
  tag_slugs TEXT[] NOT NULL DEFAULT '{}',
  created_by UUID NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS question_tags (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  slug TEXT NOT NULL,
  label TEXT NOT NULL,
  UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS question_tag_map (
  org_id UUID NOT NULL,
  question_id UUID NOT NULL REFERENCES questions(id),
  tag_id UUID NOT NULL REFERENCES question_tags(id),
  PRIMARY KEY (org_id, question_id, tag_id)
);

-- 6. question_versions
CREATE TABLE IF NOT EXISTS question_versions (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  question_id UUID NOT NULL REFERENCES questions(id),
  version_number INTEGER NOT NULL,
  content_hash_sha256 TEXT NOT NULL,
  prompt_body TEXT NOT NULL,
  prompt_file_id UUID,
  options_json JSONB NOT NULL,
  answer_key_encrypted TEXT,
  coding_spec_json JSONB,
  grading_rubric_json JSONB NOT NULL,
  is_locked BOOLEAN NOT NULL,
  created_by UUID NOT NULL,
  created_at_ms BIGINT NOT NULL,
  UNIQUE (question_id, version_number)
);

-- 8. assessments
CREATE TABLE IF NOT EXISTS assessments (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  lifecycle_state TEXT NOT NULL,
  scheduled_start_at_ms BIGINT,
  scheduled_end_at_ms BIGINT,
  duration_seconds INTEGER NOT NULL,
  grace_period_seconds INTEGER NOT NULL,
  max_attempts INTEGER NOT NULL,
  passing_score_percent DOUBLE PRECISION NOT NULL,
  navigation_mode TEXT NOT NULL,
  shuffle_questions BOOLEAN NOT NULL,
  shuffle_options BOOLEAN NOT NULL,
  seb_required BOOLEAN NOT NULL,
  seb_validation_mode TEXT NOT NULL,
  seb_config_template_json JSONB,
  seb_config_key_hash TEXT,
  proctoring_policy_json JSONB NOT NULL,
  result_release_mode TEXT NOT NULL,
  blind_grading BOOLEAN NOT NULL,
  require_proctoring_clearance BOOLEAN NOT NULL,
  created_by UUID NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

-- 9. assessment_sections
CREATE TABLE IF NOT EXISTS assessment_sections (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  assessment_id UUID NOT NULL REFERENCES assessments(id),
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  section_duration_seconds INTEGER,
  pick_random_count INTEGER,
  min_passing_percent DOUBLE PRECISION
);

-- 10. assessment_questions
CREATE TABLE IF NOT EXISTS assessment_questions (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  assessment_id UUID NOT NULL REFERENCES assessments(id),
  section_id UUID NOT NULL REFERENCES assessment_sections(id),
  question_id UUID NOT NULL REFERENCES questions(id),
  question_version_id UUID NOT NULL REFERENCES question_versions(id),
  sort_order INTEGER NOT NULL,
  marks_override DOUBLE PRECISION NOT NULL,
  negative_marks_override DOUBLE PRECISION NOT NULL,
  partial_credit_rule_json JSONB NOT NULL
);

-- 11. candidate_assignments
CREATE TABLE IF NOT EXISTS candidate_assignments (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  assessment_id UUID NOT NULL REFERENCES assessments(id),
  candidate_user_id UUID NOT NULL REFERENCES users(id),
  assignment_status TEXT NOT NULL,
  extra_time_seconds INTEGER NOT NULL,
  extra_time_percent DOUBLE PRECISION NOT NULL,
  max_attempts_override INTEGER,
  attempts_used INTEGER NOT NULL,
  window_start_override_ms BIGINT,
  window_end_override_ms BIGINT,
  access_code_hash TEXT,
  created_at_ms BIGINT NOT NULL,
  UNIQUE (org_id, assessment_id, candidate_user_id)
);

-- 12. exam_sessions
CREATE TABLE IF NOT EXISTS exam_sessions (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  assessment_id UUID NOT NULL REFERENCES assessments(id),
  assignment_id UUID NOT NULL REFERENCES candidate_assignments(id),
  candidate_user_id UUID NOT NULL REFERENCES users(id),
  attempt_number INTEGER NOT NULL,
  randomization_seed TEXT NOT NULL,
  blueprint_json JSONB NOT NULL,
  session_state TEXT NOT NULL,
  seb_verified BOOLEAN NOT NULL,
  started_at_ms BIGINT NOT NULL,
  server_deadline_at_ms BIGINT NOT NULL,
  last_heartbeat_at_ms BIGINT NOT NULL,
  last_client_seq INTEGER NOT NULL,
  client_ip_encrypted TEXT,
  version INTEGER NOT NULL,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

-- 13. answers
CREATE TABLE IF NOT EXISTS answers (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  exam_session_id UUID NOT NULL REFERENCES exam_sessions(id),
  assessment_question_id UUID NOT NULL REFERENCES assessment_questions(id),
  question_version_id UUID NOT NULL REFERENCES question_versions(id),
  response_payload_json JSONB NOT NULL,
  attachment_file_id UUID,
  is_flagged_for_review BOOLEAN NOT NULL,
  client_seq INTEGER NOT NULL,
  time_spent_ms INTEGER NOT NULL,
  saved_at_ms BIGINT NOT NULL,
  UNIQUE (exam_session_id, assessment_question_id)
);

-- 14. submissions
CREATE TABLE IF NOT EXISTS submissions (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  exam_session_id UUID NOT NULL UNIQUE REFERENCES exam_sessions(id),
  assessment_id UUID NOT NULL REFERENCES assessments(id),
  candidate_user_id UUID NOT NULL REFERENCES users(id),
  idempotency_key TEXT NOT NULL,
  submission_trigger TEXT NOT NULL,
  grading_status TEXT NOT NULL,
  snapshot_file_id UUID,
  snapshot_sha256 TEXT NOT NULL,
  submitted_at_ms BIGINT NOT NULL
);

-- 15. results
CREATE TABLE IF NOT EXISTS results (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  submission_id UUID NOT NULL UNIQUE REFERENCES submissions(id),
  assessment_id UUID NOT NULL REFERENCES assessments(id),
  candidate_user_id UUID,
  pseudonym_subject_hash TEXT NOT NULL,
  raw_score DOUBLE PRECISION NOT NULL,
  max_possible_score DOUBLE PRECISION NOT NULL,
  percentage DOUBLE PRECISION NOT NULL,
  passed BOOLEAN NOT NULL,
  item_scores_json JSONB NOT NULL,
  integrity_verdict TEXT NOT NULL,
  is_published BOOLEAN NOT NULL,
  scorecard_file_id UUID,
  graded_at_ms BIGINT NOT NULL,
  published_at_ms BIGINT
);

-- 16. proctoring_events (RANGE partitioned)
CREATE TABLE IF NOT EXISTS proctoring_events (
  id UUID NOT NULL,
  org_id UUID NOT NULL,
  exam_session_id UUID NOT NULL,
  assessment_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  source TEXT NOT NULL,
  client_seq INTEGER NOT NULL,
  occurred_at_ms BIGINT NOT NULL,
  metadata_json JSONB NOT NULL,
  evidence_file_id UUID,
  entry_hash TEXT NOT NULL,
  PRIMARY KEY (id, occurred_at_ms)
) PARTITION BY RANGE (occurred_at_ms);

CREATE TABLE IF NOT EXISTS proctoring_events_default
  PARTITION OF proctoring_events DEFAULT;

-- 17. seb_session_data
CREATE TABLE IF NOT EXISTS seb_session_data (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  exam_session_id UUID NOT NULL UNIQUE REFERENCES exam_sessions(id),
  assessment_id UUID NOT NULL REFERENCES assessments(id),
  validation_mode TEXT NOT NULL,
  expected_config_key_hash TEXT NOT NULL,
  expected_browser_exam_key_hash TEXT,
  challenge_nonce TEXT NOT NULL UNIQUE,
  last_verified_url_hash TEXT,
  verification_status TEXT NOT NULL,
  verified_at_ms BIGINT
);

-- 18. integration_configurations
CREATE TABLE IF NOT EXISTS integration_configurations (
  id UUID PRIMARY KEY,
  org_id UUID REFERENCES organizations(id),
  category TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  override_policy TEXT NOT NULL,
  is_enabled BOOLEAN NOT NULL,
  config_public_json JSONB NOT NULL,
  secrets_envelope_encrypted TEXT,
  secret_key_version INTEGER NOT NULL,
  last_tested_at_ms BIGINT,
  updated_at_ms BIGINT NOT NULL,
  UNIQUE NULLS NOT DISTINCT (org_id, category)
);

-- 19. audit_logs (RANGE partitioned, append-only)
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID NOT NULL,
  org_id UUID,
  seq_num INTEGER NOT NULL,
  actor_user_id UUID,
  actor_role TEXT,
  action TEXT NOT NULL,
  target_entity TEXT NOT NULL,
  target_id TEXT NOT NULL,
  correlation_id TEXT NOT NULL,
  occurred_at_ms BIGINT NOT NULL,
  pii_payload_encrypted TEXT,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  PRIMARY KEY (id, occurred_at_ms)
) PARTITION BY RANGE (occurred_at_ms);

CREATE TABLE IF NOT EXISTS audit_logs_default
  PARTITION OF audit_logs DEFAULT;

-- 20. notifications
CREATE TABLE IF NOT EXISTS notifications (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  recipient_user_id UUID NOT NULL,
  channel TEXT NOT NULL,
  template_key TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  delivery_status TEXT NOT NULL,
  delivery_priority TEXT NOT NULL,
  provider_message_id TEXT,
  retry_count INTEGER NOT NULL,
  created_at_ms BIGINT NOT NULL
);

-- 21. files_and_attachments
CREATE TABLE IF NOT EXISTS files_and_attachments (
  id UUID PRIMARY KEY,
  org_id UUID NOT NULL REFERENCES organizations(id),
  uploader_user_id UUID NOT NULL,
  purpose TEXT NOT NULL,
  storage_bucket TEXT NOT NULL,
  object_key TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_size BIGINT NOT NULL,
  sha256_digest TEXT NOT NULL,
  scan_status TEXT NOT NULL,
  encryption_dek_id TEXT,
  retention_expires_at_ms BIGINT,
  created_at_ms BIGINT NOT NULL
);

-- Serverless & Runtime Support Tables
CREATE TABLE IF NOT EXISTS auth_sessions (
  session_id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  active_org_id UUID,
  roles_json JSONB NOT NULL,
  session_epoch INTEGER NOT NULL,
  mfa_verified BOOLEAN NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE UNLOGGED TABLE IF NOT EXISTS cache_entries (
  cache_key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at_ms BIGINT NOT NULL
);

CREATE UNLOGGED TABLE IF NOT EXISTS rate_limit_counters (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_end_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_records (
  scoped_key TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL,
  response_status INTEGER,
  response_body TEXT,
  expires_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_queue (
  id UUID PRIMARY KEY,
  job_name TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  max_attempts INTEGER NOT NULL,
  idempotency_key TEXT UNIQUE,
  run_after_ms BIGINT NOT NULL,
  locked_at_ms BIGINT,
  error_message TEXT,
  created_at_ms BIGINT NOT NULL,
  updated_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS cron_schedules (
  name TEXT PRIMARY KEY,
  cron_expr TEXT NOT NULL,
  job_name TEXT NOT NULL,
  created_at_ms BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS domain_outbox (
  id UUID PRIMARY KEY,
  org_id UUID,
  event_type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  created_at_ms BIGINT NOT NULL
);

-- Composite Org-Leading Indexes
CREATE INDEX IF NOT EXISTS idx_memberships_org_user ON organization_memberships (org_id, user_id);
CREATE INDEX IF NOT EXISTS idx_questions_org_status_type ON questions (org_id, status, question_type);
CREATE INDEX IF NOT EXISTS idx_questions_tags_gin ON questions USING GIN (tag_slugs);
CREATE INDEX IF NOT EXISTS idx_answers_org_session_aq ON answers (org_id, exam_session_id, assessment_question_id);
CREATE INDEX IF NOT EXISTS idx_proctoring_brin ON proctoring_events USING BRIN (occurred_at_ms);
CREATE INDEX IF NOT EXISTS idx_audit_brin ON audit_logs USING BRIN (occurred_at_ms);

-- Grants
GRANT USAGE ON SCHEMA public TO quizsentinel_app, quizsentinel_platform_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO quizsentinel_app;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO quizsentinel_platform_admin;
REVOKE UPDATE, DELETE ON audit_logs FROM quizsentinel_app;
REVOKE UPDATE, DELETE ON proctoring_events FROM quizsentinel_app;

-- Enable & Force Row-Level Security
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_self_policy ON organizations;
CREATE POLICY org_self_policy ON organizations
  FOR ALL TO quizsentinel_app
  USING (id::text = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (id::text = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS users_tenant_select_policy ON users;
CREATE POLICY users_tenant_select_policy ON users
  FOR SELECT TO quizsentinel_app
  USING (
    EXISTS (
      SELECT 1 FROM organization_memberships m
      WHERE m.user_id = users.id
        AND m.org_id::text = NULLIF(current_setting('app.current_org_id', true), '')
    )
  );

ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE roles FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS roles_select_policy ON roles;
CREATE POLICY roles_select_policy ON roles
  FOR SELECT TO quizsentinel_app
  USING (org_id IS NULL OR org_id::text = NULLIF(current_setting('app.current_org_id', true), ''));
DROP POLICY IF EXISTS roles_write_policy ON roles;
CREATE POLICY roles_write_policy ON roles
  FOR ALL TO quizsentinel_app
  USING (org_id IS NOT NULL AND org_id::text = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id IS NOT NULL AND org_id::text = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE integration_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_configurations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS integrations_select_policy ON integration_configurations;
CREATE POLICY integrations_select_policy ON integration_configurations
  FOR SELECT TO quizsentinel_app
  USING (org_id IS NULL OR org_id::text = NULLIF(current_setting('app.current_org_id', true), ''));
DROP POLICY IF EXISTS integrations_write_policy ON integration_configurations;
CREATE POLICY integrations_write_policy ON integration_configurations
  FOR ALL TO quizsentinel_app
  USING (org_id IS NOT NULL AND org_id::text = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id IS NOT NULL AND org_id::text = NULLIF(current_setting('app.current_org_id', true), ''));

ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_logs_tenant_policy ON audit_logs;
CREATE POLICY audit_logs_tenant_policy ON audit_logs
  FOR ALL TO quizsentinel_app
  USING (org_id::text = NULLIF(current_setting('app.current_org_id', true), ''))
  WITH CHECK (org_id IS NOT NULL AND org_id::text = NULLIF(current_setting('app.current_org_id', true), ''));

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organization_memberships',
    'question_categories',
    'questions',
    'question_tags',
    'question_tag_map',
    'question_versions',
    'assessments',
    'assessment_sections',
    'assessment_questions',
    'candidate_assignments',
    'exam_sessions',
    'answers',
    'submissions',
    'results',
    'proctoring_events',
    'seb_session_data',
    'notifications',
    'files_and_attachments'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I FOR ALL TO quizsentinel_app USING (org_id::text = NULLIF(current_setting(''app.current_org_id'', true), '''')) WITH CHECK (org_id::text = NULLIF(current_setting(''app.current_org_id'', true), ''''))',
      tbl
    );
  END LOOP;
END
$$;
`;

interface TxStore {
  readonly tx: Transaction;
  readonly orgId: string | null;
}

function buildCursorPage<T extends { readonly id: string }>(
  rows: readonly T[],
  limit: number,
): CursorPage<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return {
    items,
    nextCursor: hasMore ? items[items.length - 1]!.id : null,
    hasMore,
  };
}

function mapOrganization(row: Record<string, unknown>): OrganizationEntity {
  return {
    id: row['id'] as string,
    slug: row['slug'] as string,
    name: row['name'] as string,
    status: row['status'] as OrganizationEntity['status'],
    data_residency_region: row['data_residency_region'] as string,
    plan_tier: row['plan_tier'] as OrganizationEntity['plan_tier'],
    dek_key_id: row['dek_key_id'] as string,
    branding_json: row['branding_json'] as OrganizationEntity['branding_json'],
    security_policy_json: row['security_policy_json'] as OrganizationEntity['security_policy_json'],
    retention_policy_json:
      row['retention_policy_json'] as OrganizationEntity['retention_policy_json'],
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

function mapUser(row: Record<string, unknown>): UserEntity {
  return {
    id: row['id'] as string,
    external_auth_provider: row['external_auth_provider'] as string | null,
    external_auth_subject: row['external_auth_subject'] as string | null,
    email_encrypted: row['email_encrypted'] as string,
    email_hmac: row['email_hmac'] as string,
    display_name_encrypted: row['display_name_encrypted'] as string,
    password_hash: row['password_hash'] as string | null,
    mfa_enabled: Boolean(row['mfa_enabled']),
    mfa_secret_encrypted: row['mfa_secret_encrypted'] as string | null,
    user_dek_id: row['user_dek_id'] as string | null,
    session_epoch: Number(row['session_epoch']),
    status: row['status'] as UserEntity['status'],
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

function mapMembership(row: Record<string, unknown>): OrganizationMembershipEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    user_id: row['user_id'] as string,
    role_id: row['role_id'] as string,
    role_key: row['role_key'] as OrganizationMembershipEntity['role_key'],
    membership_status:
      row['membership_status'] as OrganizationMembershipEntity['membership_status'],
    invite_token_hash: row['invite_token_hash'] as string | null,
    invite_expires_at_ms:
      row['invite_expires_at_ms'] === null ? null : Number(row['invite_expires_at_ms']),
    external_org_ref: row['external_org_ref'] as string | null,
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

function mapQuestion(row: Record<string, unknown>): QuestionEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    primary_category_id: row['primary_category_id'] as string | null,
    question_type: row['question_type'] as QuestionEntity['question_type'],
    difficulty: row['difficulty'] as QuestionEntity['difficulty'],
    status: row['status'] as QuestionEntity['status'],
    latest_version_id: row['latest_version_id'] as string,
    latest_version_number: Number(row['latest_version_number']),
    title_summary: row['title_summary'] as string,
    tag_slugs: row['tag_slugs'] as string[],
    created_by: row['created_by'] as string,
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

function mapQuestionVersion(row: Record<string, unknown>): QuestionVersionEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    question_id: row['question_id'] as string,
    version_number: Number(row['version_number']),
    content_hash_sha256: row['content_hash_sha256'] as string,
    prompt_body: row['prompt_body'] as string,
    prompt_file_id: row['prompt_file_id'] as string | null,
    options_json: row['options_json'] as QuestionVersionEntity['options_json'],
    answer_key_encrypted: row['answer_key_encrypted'] as string | null,
    coding_spec_json: row['coding_spec_json'] as QuestionVersionEntity['coding_spec_json'],
    grading_rubric_json: row['grading_rubric_json'] as QuestionVersionEntity['grading_rubric_json'],
    is_locked: Boolean(row['is_locked']),
    created_by: row['created_by'] as string,
    created_at_ms: Number(row['created_at_ms']),
  };
}

function mapAssessment(row: Record<string, unknown>): AssessmentEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    title: row['title'] as string,
    description: row['description'] as string,
    lifecycle_state: row['lifecycle_state'] as AssessmentEntity['lifecycle_state'],
    scheduled_start_at_ms:
      row['scheduled_start_at_ms'] === null ? null : Number(row['scheduled_start_at_ms']),
    scheduled_end_at_ms:
      row['scheduled_end_at_ms'] === null ? null : Number(row['scheduled_end_at_ms']),
    duration_seconds: Number(row['duration_seconds']),
    grace_period_seconds: Number(row['grace_period_seconds']),
    max_attempts: Number(row['max_attempts']),
    passing_score_percent: Number(row['passing_score_percent']),
    navigation_mode: row['navigation_mode'] as AssessmentEntity['navigation_mode'],
    shuffle_questions: Boolean(row['shuffle_questions']),
    shuffle_options: Boolean(row['shuffle_options']),
    seb_required: Boolean(row['seb_required']),
    seb_validation_mode: row['seb_validation_mode'] as AssessmentEntity['seb_validation_mode'],
    seb_config_template_json:
      row['seb_config_template_json'] as AssessmentEntity['seb_config_template_json'],
    seb_config_key_hash: row['seb_config_key_hash'] as string | null,
    proctoring_policy_json:
      row['proctoring_policy_json'] as AssessmentEntity['proctoring_policy_json'],
    result_release_mode: row['result_release_mode'] as AssessmentEntity['result_release_mode'],
    blind_grading: Boolean(row['blind_grading']),
    require_proctoring_clearance: Boolean(row['require_proctoring_clearance']),
    created_by: row['created_by'] as string,
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

function mapSection(row: Record<string, unknown>): AssessmentSectionEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    assessment_id: row['assessment_id'] as string,
    title: row['title'] as string,
    sort_order: Number(row['sort_order']),
    section_duration_seconds:
      row['section_duration_seconds'] === null ? null : Number(row['section_duration_seconds']),
    pick_random_count:
      row['pick_random_count'] === null ? null : Number(row['pick_random_count']),
    min_passing_percent:
      row['min_passing_percent'] === null ? null : Number(row['min_passing_percent']),
  };
}

function mapAssessmentQuestion(row: Record<string, unknown>): AssessmentQuestionEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    assessment_id: row['assessment_id'] as string,
    section_id: row['section_id'] as string,
    question_id: row['question_id'] as string,
    question_version_id: row['question_version_id'] as string,
    sort_order: Number(row['sort_order']),
    marks_override: Number(row['marks_override']),
    negative_marks_override: Number(row['negative_marks_override']),
    partial_credit_rule_json:
      row['partial_credit_rule_json'] as AssessmentQuestionEntity['partial_credit_rule_json'],
  };
}

function mapAssignment(row: Record<string, unknown>): CandidateAssignmentEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    assessment_id: row['assessment_id'] as string,
    candidate_user_id: row['candidate_user_id'] as string,
    assignment_status: row['assignment_status'] as CandidateAssignmentEntity['assignment_status'],
    extra_time_seconds: Number(row['extra_time_seconds']),
    extra_time_percent: Number(row['extra_time_percent']),
    max_attempts_override:
      row['max_attempts_override'] === null ? null : Number(row['max_attempts_override']),
    attempts_used: Number(row['attempts_used']),
    window_start_override_ms:
      row['window_start_override_ms'] === null ? null : Number(row['window_start_override_ms']),
    window_end_override_ms:
      row['window_end_override_ms'] === null ? null : Number(row['window_end_override_ms']),
    access_code_hash: row['access_code_hash'] as string | null,
    created_at_ms: Number(row['created_at_ms']),
  };
}

function mapExamSession(row: Record<string, unknown>): ExamSessionEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    assessment_id: row['assessment_id'] as string,
    assignment_id: row['assignment_id'] as string,
    candidate_user_id: row['candidate_user_id'] as string,
    attempt_number: Number(row['attempt_number']),
    randomization_seed: row['randomization_seed'] as string,
    blueprint_json: row['blueprint_json'] as ExamSessionEntity['blueprint_json'],
    session_state: row['session_state'] as ExamSessionEntity['session_state'],
    seb_verified: Boolean(row['seb_verified']),
    started_at_ms: Number(row['started_at_ms']),
    server_deadline_at_ms: Number(row['server_deadline_at_ms']),
    last_heartbeat_at_ms: Number(row['last_heartbeat_at_ms']),
    last_client_seq: Number(row['last_client_seq']),
    client_ip_encrypted: row['client_ip_encrypted'] as string | null,
    version: Number(row['version']),
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

function mapAnswer(row: Record<string, unknown>): AnswerEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    exam_session_id: row['exam_session_id'] as string,
    assessment_question_id: row['assessment_question_id'] as string,
    question_version_id: row['question_version_id'] as string,
    response_payload_json: row['response_payload_json'] as AnswerEntity['response_payload_json'],
    attachment_file_id: row['attachment_file_id'] as string | null,
    is_flagged_for_review: Boolean(row['is_flagged_for_review']),
    client_seq: Number(row['client_seq']),
    time_spent_ms: Number(row['time_spent_ms']),
    saved_at_ms: Number(row['saved_at_ms']),
  };
}

function mapSubmission(row: Record<string, unknown>): SubmissionEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    exam_session_id: row['exam_session_id'] as string,
    assessment_id: row['assessment_id'] as string,
    candidate_user_id: row['candidate_user_id'] as string,
    idempotency_key: row['idempotency_key'] as string,
    submission_trigger: row['submission_trigger'] as SubmissionEntity['submission_trigger'],
    grading_status: row['grading_status'] as SubmissionEntity['grading_status'],
    snapshot_file_id: row['snapshot_file_id'] as string | null,
    snapshot_sha256: row['snapshot_sha256'] as string,
    submitted_at_ms: Number(row['submitted_at_ms']),
  };
}

function mapResult(row: Record<string, unknown>): ResultEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    submission_id: row['submission_id'] as string,
    assessment_id: row['assessment_id'] as string,
    candidate_user_id: row['candidate_user_id'] as string | null,
    pseudonym_subject_hash: row['pseudonym_subject_hash'] as string,
    raw_score: Number(row['raw_score']),
    max_possible_score: Number(row['max_possible_score']),
    percentage: Number(row['percentage']),
    passed: Boolean(row['passed']),
    item_scores_json: row['item_scores_json'] as ResultEntity['item_scores_json'],
    integrity_verdict: row['integrity_verdict'] as ResultEntity['integrity_verdict'],
    is_published: Boolean(row['is_published']),
    scorecard_file_id: row['scorecard_file_id'] as string | null,
    graded_at_ms: Number(row['graded_at_ms']),
    published_at_ms: row['published_at_ms'] === null ? null : Number(row['published_at_ms']),
  };
}

function mapProctoringEvent(row: Record<string, unknown>): ProctoringEventEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    exam_session_id: row['exam_session_id'] as string,
    assessment_id: row['assessment_id'] as string,
    event_type: row['event_type'] as string,
    severity: row['severity'] as ProctoringEventEntity['severity'],
    source: row['source'] as ProctoringEventEntity['source'],
    client_seq: Number(row['client_seq']),
    occurred_at_ms: Number(row['occurred_at_ms']),
    metadata_json: row['metadata_json'] as Record<string, unknown>,
    evidence_file_id: row['evidence_file_id'] as string | null,
    entry_hash: row['entry_hash'] as string,
  };
}

function mapSebSessionData(row: Record<string, unknown>): SebSessionDataEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    exam_session_id: row['exam_session_id'] as string,
    assessment_id: row['assessment_id'] as string,
    validation_mode: row['validation_mode'] as SebSessionDataEntity['validation_mode'],
    expected_config_key_hash: row['expected_config_key_hash'] as string,
    expected_browser_exam_key_hash: row['expected_browser_exam_key_hash'] as string | null,
    challenge_nonce: row['challenge_nonce'] as string,
    last_verified_url_hash: row['last_verified_url_hash'] as string | null,
    verification_status:
      row['verification_status'] as SebSessionDataEntity['verification_status'],
    verified_at_ms: row['verified_at_ms'] === null ? null : Number(row['verified_at_ms']),
  };
}

function mapIntegrationConfig(row: Record<string, unknown>): IntegrationConfigurationEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string | null,
    category: row['category'] as string,
    provider_key: row['provider_key'] as string,
    override_policy: row['override_policy'] as IntegrationConfigurationEntity['override_policy'],
    is_enabled: Boolean(row['is_enabled']),
    config_public_json: row['config_public_json'] as Record<string, unknown>,
    secrets_envelope_encrypted: row['secrets_envelope_encrypted'] as string | null,
    secret_key_version: Number(row['secret_key_version']),
    last_tested_at_ms:
      row['last_tested_at_ms'] === null ? null : Number(row['last_tested_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

function mapAuditLog(row: Record<string, unknown>): AuditLogEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string | null,
    actor_user_id: row['actor_user_id'] as string | null,
    actor_role: row['actor_role'] as AuditLogEntity['actor_role'],
    action: row['action'] as string,
    target_entity: row['target_entity'] as string,
    target_id: row['target_id'] as string,
    correlation_id: row['correlation_id'] as string,
    occurred_at_ms: Number(row['occurred_at_ms']),
    pii_payload_encrypted: row['pii_payload_encrypted'] as string | null,
    prev_hash: row['prev_hash'] as string,
    entry_hash: row['entry_hash'] as string,
  };
}

function mapNotification(row: Record<string, unknown>): NotificationEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    recipient_user_id: row['recipient_user_id'] as string,
    channel: row['channel'] as NotificationEntity['channel'],
    template_key: row['template_key'] as string,
    payload_json: row['payload_json'] as Record<string, unknown>,
    delivery_status: row['delivery_status'] as NotificationEntity['delivery_status'],
    delivery_priority: row['delivery_priority'] as NotificationEntity['delivery_priority'],
    provider_message_id: row['provider_message_id'] as string | null,
    retry_count: Number(row['retry_count']),
    created_at_ms: Number(row['created_at_ms']),
  };
}

function mapFileAttachment(row: Record<string, unknown>): FileAttachmentEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string,
    uploader_user_id: row['uploader_user_id'] as string,
    purpose: row['purpose'] as FileAttachmentEntity['purpose'],
    storage_bucket: row['storage_bucket'] as string,
    object_key: row['object_key'] as string,
    mime_type: row['mime_type'] as string,
    byte_size: Number(row['byte_size']),
    sha256_digest: row['sha256_digest'] as string,
    scan_status: row['scan_status'] as FileAttachmentEntity['scan_status'],
    encryption_dek_id: row['encryption_dek_id'] as string | null,
    retention_expires_at_ms:
      row['retention_expires_at_ms'] === null ? null : Number(row['retention_expires_at_ms']),
    created_at_ms: Number(row['created_at_ms']),
  };
}

export interface PostgresAdapter {
  readonly pglite: PGlite;
  withTenantTx<T>(orgId: string, fn: (tx: Transaction) => Promise<T>): Promise<T>;
  withPlatformAdminTx<T>(fn: (tx: Transaction) => Promise<T>): Promise<T>;
  readonly unitOfWork: UnitOfWorkPort;
  readonly organizations: OrganizationRepositoryPort;
  readonly platformAdmin: PlatformAdminRepositoryPort;
  readonly users: UserRepositoryPort;
  readonly memberships: MembershipRepositoryPort;
  readonly categories: CategoryRepositoryPort;
  readonly questions: QuestionRepositoryPort;
  readonly assessments: AssessmentRepositoryPort;
  readonly assignments: AssignmentRepositoryPort;
  readonly examSessions: ExamSessionRepositoryPort;
  readonly answers: AnswerRepositoryPort;
  readonly submissions: SubmissionRepositoryPort;
  readonly results: ResultRepositoryPort;
  readonly proctoringEvents: ProctoringEventRepositoryPort;
  readonly sebSessions: SebSessionRepositoryPort;
  readonly integrationConfigs: IntegrationConfigRepositoryPort;
  readonly fileAttachments: FileAttachmentRepositoryPort;
  readonly notifications: NotificationRepositoryPort;
  readonly auditLogs: AuditLogPort;
  readonly sessions: SessionPort;
  readonly cache: CachePort;
  readonly rateLimit: RateLimitPort;
  readonly idempotency: IdempotencyPort;
  readonly jobQueue: JobQueuePort & {
    claimNextJobs(batchSize: number): Promise<
      readonly {
        readonly jobId: string;
        readonly name: DomainJobName;
        readonly payload: Record<string, unknown>;
        readonly attempts: number;
      }[]
    >;
    completeJob(jobId: string): Promise<void>;
    failJob(jobId: string, errorMessage: string): Promise<void>;
  };
  readonly scheduler: SchedulerPort;
  readonly eventBus: EventBusPort;
}

export async function createPostgresAdapter(existing?: PGlite): Promise<PostgresAdapter> {
  const pglite = existing ?? new PGlite();
  await pglite.waitReady;
  await pglite.exec(SCHEMA_DDL);

  const txStorage = new AsyncLocalStorage<TxStore>();

  async function withTenantTx<T>(orgId: string, fn: (tx: Transaction) => Promise<T>): Promise<T> {
    const active = txStorage.getStore();
    if (active) {
      if (active.orgId !== orgId) {
        throw new DomainError(
          'CROSS_TENANT_TRANSACTION',
          403,
          'Active transaction belongs to a different tenant',
        );
      }
      return fn(active.tx);
    }
    return pglite.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE quizsentinel_app');
      await tx.query("SELECT set_config('app.current_org_id', $1, true)", [orgId]);
      return txStorage.run({ tx, orgId }, () => fn(tx));
    });
  }

  async function withPlatformAdminTx<T>(fn: (tx: Transaction) => Promise<T>): Promise<T> {
    return pglite.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE quizsentinel_platform_admin');
      await tx.query("SELECT set_config('app.current_org_id', '', true)");
      return txStorage.run({ tx, orgId: null }, () => fn(tx));
    });
  }

  const unitOfWork: UnitOfWorkPort = {
    runInTenantTransaction(ctx, fn) {
      return withTenantTx(ctx.orgId, () => fn());
    },
  };

  const organizations: OrganizationRepositoryPort = {
    findById(ctx, orgId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM organizations WHERE id = $1',
          [orgId],
        );
        return res.rows[0] ? mapOrganization(res.rows[0]) : null;
      });
    },
    findBySlug(slug) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM organizations WHERE slug = $1',
          [slug],
        );
        return res.rows[0] ? mapOrganization(res.rows[0]) : null;
      });
    },
    update(ctx, org) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `UPDATE organizations
           SET slug = $2, name = $3, status = $4, data_residency_region = $5, plan_tier = $6,
               dek_key_id = $7, branding_json = $8::jsonb, security_policy_json = $9::jsonb,
               retention_policy_json = $10::jsonb, updated_at_ms = $11
           WHERE id = $1
           RETURNING *`,
          [
            org.id,
            org.slug,
            org.name,
            org.status,
            org.data_residency_region,
            org.plan_tier,
            org.dek_key_id,
            JSON.stringify(org.branding_json),
            JSON.stringify(org.security_policy_json),
            JSON.stringify(org.retention_policy_json),
            org.updated_at_ms,
          ],
        );
        return mapOrganization(res.rows[0]!);
      });
    },
  };

  const platformAdmin: PlatformAdminRepositoryPort = {
    createOrganization(org) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO organizations (
            id, slug, name, status, data_residency_region, plan_tier, dek_key_id,
            branding_json, security_policy_json, retention_policy_json, created_at_ms, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12)
          RETURNING *`,
          [
            org.id,
            org.slug,
            org.name,
            org.status,
            org.data_residency_region,
            org.plan_tier,
            org.dek_key_id,
            JSON.stringify(org.branding_json),
            JSON.stringify(org.security_policy_json),
            JSON.stringify(org.retention_policy_json),
            org.created_at_ms,
            org.updated_at_ms,
          ],
        );
        return mapOrganization(res.rows[0]!);
      });
    },
    listOrganizations(query) {
      return withPlatformAdminTx(async (tx) => {
        const res = query.cursor
          ? await tx.query<Record<string, unknown>>(
              'SELECT * FROM organizations WHERE id < $1 ORDER BY id DESC LIMIT $2',
              [query.cursor, query.limit + 1],
            )
          : await tx.query<Record<string, unknown>>(
              'SELECT * FROM organizations ORDER BY id DESC LIMIT $1',
              [query.limit + 1],
            );
        return buildCursorPage(res.rows.map(mapOrganization), query.limit);
      });
    },
    suspendOrganization(orgId) {
      return withPlatformAdminTx(async (tx) => {
        await tx.query("UPDATE organizations SET status = 'suspended', updated_at_ms = $2 WHERE id = $1", [
          orgId,
          Date.now(),
        ]);
      });
    },
    upsertPlatformIntegrationConfig(config) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO integration_configurations (
            id, org_id, category, provider_key, override_policy, is_enabled,
            config_public_json, secrets_envelope_encrypted, secret_key_version,
            last_tested_at_ms, updated_at_ms
          ) VALUES ($1,NULL,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10)
          ON CONFLICT (org_id, category) DO UPDATE SET
            provider_key = EXCLUDED.provider_key,
            override_policy = EXCLUDED.override_policy,
            is_enabled = EXCLUDED.is_enabled,
            config_public_json = EXCLUDED.config_public_json,
            secrets_envelope_encrypted = EXCLUDED.secrets_envelope_encrypted,
            secret_key_version = EXCLUDED.secret_key_version,
            last_tested_at_ms = EXCLUDED.last_tested_at_ms,
            updated_at_ms = EXCLUDED.updated_at_ms
          RETURNING *`,
          [
            config.id,
            config.category,
            config.provider_key,
            config.override_policy,
            config.is_enabled,
            JSON.stringify(config.config_public_json),
            config.secrets_envelope_encrypted,
            config.secret_key_version,
            config.last_tested_at_ms,
            config.updated_at_ms,
          ],
        );
        return mapIntegrationConfig(res.rows[0]!);
      });
    },
  };

  const users: UserRepositoryPort = {
    findById(userId) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>('SELECT * FROM users WHERE id = $1', [
          userId,
        ]);
        return res.rows[0] ? mapUser(res.rows[0]) : null;
      });
    },
    findByEmailHmac(emailHmac) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM users WHERE email_hmac = $1',
          [emailHmac],
        );
        return res.rows[0] ? mapUser(res.rows[0]) : null;
      });
    },
    findByExternalSubject(provider, subject) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM users WHERE external_auth_provider = $1 AND external_auth_subject = $2',
          [provider, subject],
        );
        return res.rows[0] ? mapUser(res.rows[0]) : null;
      });
    },
    save(user) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO users (
            id, external_auth_provider, external_auth_subject, email_encrypted, email_hmac,
            display_name_encrypted, password_hash, mfa_enabled, mfa_secret_encrypted,
            user_dek_id, session_epoch, status, created_at_ms, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
          ON CONFLICT (id) DO UPDATE SET
            external_auth_provider = EXCLUDED.external_auth_provider,
            external_auth_subject = EXCLUDED.external_auth_subject,
            email_encrypted = EXCLUDED.email_encrypted,
            email_hmac = EXCLUDED.email_hmac,
            display_name_encrypted = EXCLUDED.display_name_encrypted,
            password_hash = EXCLUDED.password_hash,
            mfa_enabled = EXCLUDED.mfa_enabled,
            mfa_secret_encrypted = EXCLUDED.mfa_secret_encrypted,
            user_dek_id = EXCLUDED.user_dek_id,
            session_epoch = EXCLUDED.session_epoch,
            status = EXCLUDED.status,
            updated_at_ms = EXCLUDED.updated_at_ms
          RETURNING *`,
          [
            user.id,
            user.external_auth_provider,
            user.external_auth_subject,
            user.email_encrypted,
            user.email_hmac,
            user.display_name_encrypted,
            user.password_hash,
            user.mfa_enabled,
            user.mfa_secret_encrypted,
            user.user_dek_id,
            user.session_epoch,
            user.status,
            user.created_at_ms,
            user.updated_at_ms,
          ],
        );
        return mapUser(res.rows[0]!);
      });
    },
    incrementSessionEpoch(userId) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<{ session_epoch: number }>(
          'UPDATE users SET session_epoch = session_epoch + 1, updated_at_ms = $2 WHERE id = $1 RETURNING session_epoch',
          [userId, Date.now()],
        );
        return Number(res.rows[0]!.session_epoch);
      });
    },
  };

  const memberships: MembershipRepositoryPort = {
    findByUserAndOrg(userId, orgId) {
      return withTenantTx(orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM organization_memberships WHERE user_id = $1 AND org_id = $2',
          [userId, orgId],
        );
        return res.rows[0] ? mapMembership(res.rows[0]) : null;
      });
    },
    listByUser(userId) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM organization_memberships WHERE user_id = $1 ORDER BY created_at_ms ASC',
          [userId],
        );
        return res.rows.map(mapMembership);
      });
    },
    listByOrg(ctx, query) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = query.cursor
          ? await tx.query<Record<string, unknown>>(
              'SELECT * FROM organization_memberships WHERE org_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3',
              [ctx.orgId, query.cursor, query.limit + 1],
            )
          : await tx.query<Record<string, unknown>>(
              'SELECT * FROM organization_memberships WHERE org_id = $1 ORDER BY id DESC LIMIT $2',
              [ctx.orgId, query.limit + 1],
            );
        return buildCursorPage(res.rows.map(mapMembership), query.limit);
      });
    },
    save(ctx, membership) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO organization_memberships (
            id, org_id, user_id, role_id, role_key, membership_status,
            invite_token_hash, invite_expires_at_ms, external_org_ref, created_at_ms, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
          ON CONFLICT (id) DO UPDATE SET
            role_id = EXCLUDED.role_id,
            role_key = EXCLUDED.role_key,
            membership_status = EXCLUDED.membership_status,
            invite_token_hash = EXCLUDED.invite_token_hash,
            invite_expires_at_ms = EXCLUDED.invite_expires_at_ms,
            external_org_ref = EXCLUDED.external_org_ref,
            updated_at_ms = EXCLUDED.updated_at_ms
          RETURNING *`,
          [
            membership.id,
            ctx.orgId,
            membership.user_id,
            membership.role_id,
            membership.role_key,
            membership.membership_status,
            membership.invite_token_hash,
            membership.invite_expires_at_ms,
            membership.external_org_ref,
            membership.created_at_ms,
            membership.updated_at_ms,
          ],
        );
        return mapMembership(res.rows[0]!);
      });
    },
    findByInviteTokenHash(tokenHash) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM organization_memberships WHERE invite_token_hash = $1',
          [tokenHash],
        );
        return res.rows[0] ? mapMembership(res.rows[0]) : null;
      });
    },
  };

  const categories: CategoryRepositoryPort = {
    listByOrg(ctx) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM question_categories WHERE org_id = $1 ORDER BY sort_order ASC, id ASC',
          [ctx.orgId],
        );
        return res.rows.map((row) => ({
          id: row['id'] as string,
          org_id: row['org_id'] as string,
          parent_category_id: row['parent_category_id'] as string | null,
          kind: row['kind'] as QuestionCategoryEntity['kind'],
          name: row['name'] as string,
          slug: row['slug'] as string,
          sort_order: Number(row['sort_order']),
          created_at_ms: Number(row['created_at_ms']),
        }));
      });
    },
    save(ctx, category) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO question_categories (
            id, org_id, parent_category_id, kind, name, slug, sort_order, created_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT (id) DO UPDATE SET
            parent_category_id = EXCLUDED.parent_category_id,
            kind = EXCLUDED.kind,
            name = EXCLUDED.name,
            slug = EXCLUDED.slug,
            sort_order = EXCLUDED.sort_order
          RETURNING *`,
          [
            category.id,
            ctx.orgId,
            category.parent_category_id,
            category.kind,
            category.name,
            category.slug,
            category.sort_order,
            category.created_at_ms,
          ],
        );
        const row = res.rows[0]!;
        return {
          id: row['id'] as string,
          org_id: row['org_id'] as string,
          parent_category_id: row['parent_category_id'] as string | null,
          kind: row['kind'] as QuestionCategoryEntity['kind'],
          name: row['name'] as string,
          slug: row['slug'] as string,
          sort_order: Number(row['sort_order']),
          created_at_ms: Number(row['created_at_ms']),
        };
      });
    },
    delete(ctx, categoryId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        await tx.query('DELETE FROM question_categories WHERE id = $1 AND org_id = $2', [
          categoryId,
          ctx.orgId,
        ]);
      });
    },
  };

  const questions: QuestionRepositoryPort = {
    findById(ctx, questionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM questions WHERE id = $1',
          [questionId],
        );
        return res.rows[0] ? mapQuestion(res.rows[0]) : null;
      });
    },
    list(ctx, filter) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const clauses: string[] = ['org_id = $1'];
        const params: unknown[] = [ctx.orgId];
        if (filter.categoryId !== undefined) {
          params.push(filter.categoryId);
          clauses.push(`primary_category_id = $${params.length}`);
        }
        if (filter.status !== undefined) {
          params.push(filter.status);
          clauses.push(`status = $${params.length}`);
        }
        if (filter.search !== undefined) {
          params.push(`%${filter.search}%`);
          clauses.push(`title_summary ILIKE $${params.length}`);
        }
        if (filter.cursor !== undefined) {
          params.push(filter.cursor);
          clauses.push(`id < $${params.length}`);
        }
        params.push(filter.limit + 1);
        const res = await tx.query<Record<string, unknown>>(
          `SELECT * FROM questions WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT $${params.length}`,
          params,
        );
        return buildCursorPage(res.rows.map(mapQuestion), filter.limit);
      });
    },
    saveQuestionAndVersion(ctx, question, version) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const qRes = await tx.query<Record<string, unknown>>(
          `INSERT INTO questions (
            id, org_id, primary_category_id, question_type, difficulty, status,
            latest_version_id, latest_version_number, title_summary, tag_slugs,
            created_by, created_at_ms, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
          ON CONFLICT (id) DO UPDATE SET
            primary_category_id = EXCLUDED.primary_category_id,
            difficulty = EXCLUDED.difficulty,
            status = EXCLUDED.status,
            latest_version_id = EXCLUDED.latest_version_id,
            latest_version_number = EXCLUDED.latest_version_number,
            title_summary = EXCLUDED.title_summary,
            tag_slugs = EXCLUDED.tag_slugs,
            updated_at_ms = EXCLUDED.updated_at_ms
          RETURNING *`,
          [
            question.id,
            ctx.orgId,
            question.primary_category_id,
            question.question_type,
            question.difficulty,
            question.status,
            question.latest_version_id,
            question.latest_version_number,
            question.title_summary,
            question.tag_slugs,
            question.created_by,
            question.created_at_ms,
            question.updated_at_ms,
          ],
        );
        const vRes = await tx.query<Record<string, unknown>>(
          `INSERT INTO question_versions (
            id, org_id, question_id, version_number, content_hash_sha256, prompt_body,
            prompt_file_id, options_json, answer_key_encrypted, coding_spec_json,
            grading_rubric_json, is_locked, created_by, created_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11::jsonb,$12,$13,$14)
          RETURNING *`,
          [
            version.id,
            ctx.orgId,
            question.id,
            version.version_number,
            version.content_hash_sha256,
            version.prompt_body,
            version.prompt_file_id,
            JSON.stringify(version.options_json),
            version.answer_key_encrypted,
            version.coding_spec_json === null ? null : JSON.stringify(version.coding_spec_json),
            JSON.stringify(version.grading_rubric_json),
            version.is_locked,
            version.created_by,
            version.created_at_ms,
          ],
        );
        return {
          question: mapQuestion(qRes.rows[0]!),
          version: mapQuestionVersion(vRes.rows[0]!),
        };
      });
    },
    findVersionById(ctx, versionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM question_versions WHERE id = $1',
          [versionId],
        );
        return res.rows[0] ? mapQuestionVersion(res.rows[0]) : null;
      });
    },
    listVersions(ctx, questionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM question_versions WHERE question_id = $1 ORDER BY version_number ASC',
          [questionId],
        );
        return res.rows.map(mapQuestionVersion);
      });
    },
  };

  const assessments: AssessmentRepositoryPort = {
    findById(ctx, assessmentId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM assessments WHERE id = $1',
          [assessmentId],
        );
        return res.rows[0] ? mapAssessment(res.rows[0]) : null;
      });
    },
    list(ctx, query) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = query.cursor
          ? await tx.query<Record<string, unknown>>(
              'SELECT * FROM assessments WHERE org_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3',
              [ctx.orgId, query.cursor, query.limit + 1],
            )
          : await tx.query<Record<string, unknown>>(
              'SELECT * FROM assessments WHERE org_id = $1 ORDER BY id DESC LIMIT $2',
              [ctx.orgId, query.limit + 1],
            );
        return buildCursorPage(res.rows.map(mapAssessment), query.limit);
      });
    },
    save(ctx, assessment) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO assessments (
            id, org_id, title, description, lifecycle_state, scheduled_start_at_ms,
            scheduled_end_at_ms, duration_seconds, grace_period_seconds, max_attempts,
            passing_score_percent, navigation_mode, shuffle_questions, shuffle_options,
            seb_required, seb_validation_mode, seb_config_template_json, seb_config_key_hash,
            proctoring_policy_json, result_release_mode, blind_grading,
            require_proctoring_clearance, created_by, created_at_ms, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19::jsonb,$20,$21,$22,$23,$24,$25)
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title,
            description = EXCLUDED.description,
            lifecycle_state = EXCLUDED.lifecycle_state,
            scheduled_start_at_ms = EXCLUDED.scheduled_start_at_ms,
            scheduled_end_at_ms = EXCLUDED.scheduled_end_at_ms,
            duration_seconds = EXCLUDED.duration_seconds,
            grace_period_seconds = EXCLUDED.grace_period_seconds,
            max_attempts = EXCLUDED.max_attempts,
            passing_score_percent = EXCLUDED.passing_score_percent,
            navigation_mode = EXCLUDED.navigation_mode,
            shuffle_questions = EXCLUDED.shuffle_questions,
            shuffle_options = EXCLUDED.shuffle_options,
            seb_required = EXCLUDED.seb_required,
            seb_validation_mode = EXCLUDED.seb_validation_mode,
            seb_config_template_json = EXCLUDED.seb_config_template_json,
            seb_config_key_hash = EXCLUDED.seb_config_key_hash,
            proctoring_policy_json = EXCLUDED.proctoring_policy_json,
            result_release_mode = EXCLUDED.result_release_mode,
            blind_grading = EXCLUDED.blind_grading,
            require_proctoring_clearance = EXCLUDED.require_proctoring_clearance,
            updated_at_ms = EXCLUDED.updated_at_ms
          RETURNING *`,
          [
            assessment.id,
            ctx.orgId,
            assessment.title,
            assessment.description,
            assessment.lifecycle_state,
            assessment.scheduled_start_at_ms,
            assessment.scheduled_end_at_ms,
            assessment.duration_seconds,
            assessment.grace_period_seconds,
            assessment.max_attempts,
            assessment.passing_score_percent,
            assessment.navigation_mode,
            assessment.shuffle_questions,
            assessment.shuffle_options,
            assessment.seb_required,
            assessment.seb_validation_mode,
            assessment.seb_config_template_json === null
              ? null
              : JSON.stringify(assessment.seb_config_template_json),
            assessment.seb_config_key_hash,
            JSON.stringify(assessment.proctoring_policy_json),
            assessment.result_release_mode,
            assessment.blind_grading,
            assessment.require_proctoring_clearance,
            assessment.created_by,
            assessment.created_at_ms,
            assessment.updated_at_ms,
          ],
        );
        return mapAssessment(res.rows[0]!);
      });
    },
    listSections(ctx, assessmentId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM assessment_sections WHERE assessment_id = $1 ORDER BY sort_order ASC',
          [assessmentId],
        );
        return res.rows.map(mapSection);
      });
    },
    saveSection(ctx, section) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO assessment_sections (
            id, org_id, assessment_id, title, sort_order,
            section_duration_seconds, pick_random_count, min_passing_percent
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT (id) DO UPDATE SET
            title = EXCLUDED.title,
            sort_order = EXCLUDED.sort_order,
            section_duration_seconds = EXCLUDED.section_duration_seconds,
            pick_random_count = EXCLUDED.pick_random_count,
            min_passing_percent = EXCLUDED.min_passing_percent
          RETURNING *`,
          [
            section.id,
            ctx.orgId,
            section.assessment_id,
            section.title,
            section.sort_order,
            section.section_duration_seconds,
            section.pick_random_count,
            section.min_passing_percent,
          ],
        );
        return mapSection(res.rows[0]!);
      });
    },
    listAssessmentQuestions(ctx, assessmentId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM assessment_questions WHERE assessment_id = $1 ORDER BY sort_order ASC',
          [assessmentId],
        );
        return res.rows.map(mapAssessmentQuestion);
      });
    },
    replaceSectionItems(ctx, assessmentId, sectionId, items) {
      return withTenantTx(ctx.orgId, async (tx) => {
        await tx.query(
          'DELETE FROM assessment_questions WHERE assessment_id = $1 AND section_id = $2',
          [assessmentId, sectionId],
        );
        for (const item of items) {
          await tx.query(
            `INSERT INTO assessment_questions (
              id, org_id, assessment_id, section_id, question_id, question_version_id,
              sort_order, marks_override, negative_marks_override, partial_credit_rule_json
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
            [
              item.id,
              ctx.orgId,
              assessmentId,
              sectionId,
              item.question_id,
              item.question_version_id,
              item.sort_order,
              item.marks_override,
              item.negative_marks_override,
              JSON.stringify(item.partial_credit_rule_json),
            ],
          );
        }
      });
    },
  };

  const assignments: AssignmentRepositoryPort = {
    findForCandidate(ctx, assessmentId, candidateUserId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM candidate_assignments WHERE assessment_id = $1 AND candidate_user_id = $2',
          [assessmentId, candidateUserId],
        );
        return res.rows[0] ? mapAssignment(res.rows[0]) : null;
      });
    },
    listByAssessment(ctx, assessmentId, query) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = query.cursor
          ? await tx.query<Record<string, unknown>>(
              'SELECT * FROM candidate_assignments WHERE assessment_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3',
              [assessmentId, query.cursor, query.limit + 1],
            )
          : await tx.query<Record<string, unknown>>(
              'SELECT * FROM candidate_assignments WHERE assessment_id = $1 ORDER BY id DESC LIMIT $2',
              [assessmentId, query.limit + 1],
            );
        return buildCursorPage(res.rows.map(mapAssignment), query.limit);
      });
    },
    upsertMany(ctx, list) {
      return withTenantTx(ctx.orgId, async (tx) => {
        for (const item of list) {
          await tx.query(
            `INSERT INTO candidate_assignments (
              id, org_id, assessment_id, candidate_user_id, assignment_status,
              extra_time_seconds, extra_time_percent, max_attempts_override, attempts_used,
              window_start_override_ms, window_end_override_ms, access_code_hash, created_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
            ON CONFLICT (org_id, assessment_id, candidate_user_id) DO UPDATE SET
              assignment_status = EXCLUDED.assignment_status,
              extra_time_seconds = EXCLUDED.extra_time_seconds,
              extra_time_percent = EXCLUDED.extra_time_percent,
              max_attempts_override = EXCLUDED.max_attempts_override,
              attempts_used = EXCLUDED.attempts_used,
              window_start_override_ms = EXCLUDED.window_start_override_ms,
              window_end_override_ms = EXCLUDED.window_end_override_ms,
              access_code_hash = EXCLUDED.access_code_hash`,
            [
              item.id,
              ctx.orgId,
              item.assessment_id,
              item.candidate_user_id,
              item.assignment_status,
              item.extra_time_seconds,
              item.extra_time_percent,
              item.max_attempts_override,
              item.attempts_used,
              item.window_start_override_ms,
              item.window_end_override_ms,
              item.access_code_hash,
              item.created_at_ms,
            ],
          );
        }
      });
    },
  };

  const examSessions: ExamSessionRepositoryPort = {
    findById(ctx, sessionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM exam_sessions WHERE id = $1',
          [sessionId],
        );
        return res.rows[0] ? mapExamSession(res.rows[0]) : null;
      });
    },
    listByAssessment(ctx, assessmentId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM exam_sessions WHERE assessment_id = $1 ORDER BY started_at_ms DESC',
          [assessmentId],
        );
        return res.rows.map(mapExamSession);
      });
    },
    countByAssessment(ctx, assessmentId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<{ cnt: string | number }>(
          'SELECT COUNT(*)::int AS cnt FROM exam_sessions WHERE assessment_id = $1',
          [assessmentId],
        );
        return Number(res.rows[0]!.cnt);
      });
    },
    save(ctx, session) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO exam_sessions (
            id, org_id, assessment_id, assignment_id, candidate_user_id, attempt_number,
            randomization_seed, blueprint_json, session_state, seb_verified, started_at_ms,
            server_deadline_at_ms, last_heartbeat_at_ms, last_client_seq, client_ip_encrypted,
            version, created_at_ms, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
          ON CONFLICT (id) DO UPDATE SET
            session_state = EXCLUDED.session_state,
            seb_verified = EXCLUDED.seb_verified,
            server_deadline_at_ms = EXCLUDED.server_deadline_at_ms,
            last_heartbeat_at_ms = EXCLUDED.last_heartbeat_at_ms,
            last_client_seq = EXCLUDED.last_client_seq,
            client_ip_encrypted = EXCLUDED.client_ip_encrypted,
            version = EXCLUDED.version,
            updated_at_ms = EXCLUDED.updated_at_ms
          RETURNING *`,
          [
            session.id,
            ctx.orgId,
            session.assessment_id,
            session.assignment_id,
            session.candidate_user_id,
            session.attempt_number,
            session.randomization_seed,
            JSON.stringify(session.blueprint_json),
            session.session_state,
            session.seb_verified,
            session.started_at_ms,
            session.server_deadline_at_ms,
            session.last_heartbeat_at_ms,
            session.last_client_seq,
            session.client_ip_encrypted,
            session.version,
            session.created_at_ms,
            session.updated_at_ms,
          ],
        );
        return mapExamSession(res.rows[0]!);
      });
    },
    saveWithCas(ctx, session, expectedVersion) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query(
          `UPDATE exam_sessions
           SET session_state = $3, seb_verified = $4, server_deadline_at_ms = $5,
               last_heartbeat_at_ms = $6, last_client_seq = $7, client_ip_encrypted = $8,
               version = $9, updated_at_ms = $10
           WHERE id = $1 AND version = $2`,
          [
            session.id,
            expectedVersion,
            session.session_state,
            session.seb_verified,
            session.server_deadline_at_ms,
            session.last_heartbeat_at_ms,
            session.last_client_seq,
            session.client_ip_encrypted,
            expectedVersion + 1,
            session.updated_at_ms,
          ],
        );
        return res.affectedRows === 1;
      });
    },
  };

  const answers: AnswerRepositoryPort = {
    listBySession(ctx, sessionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM answers WHERE exam_session_id = $1 ORDER BY saved_at_ms ASC',
          [sessionId],
        );
        return res.rows.map(mapAnswer);
      });
    },
    upsertBatch(ctx, batch) {
      return withTenantTx(ctx.orgId, async (tx) => {
        for (const ans of batch) {
          await tx.query(
            `INSERT INTO answers (
              id, org_id, exam_session_id, assessment_question_id, question_version_id,
              response_payload_json, attachment_file_id, is_flagged_for_review,
              client_seq, time_spent_ms, saved_at_ms
            ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
            ON CONFLICT (exam_session_id, assessment_question_id) DO UPDATE SET
              response_payload_json = EXCLUDED.response_payload_json,
              attachment_file_id = EXCLUDED.attachment_file_id,
              is_flagged_for_review = EXCLUDED.is_flagged_for_review,
              client_seq = EXCLUDED.client_seq,
              time_spent_ms = EXCLUDED.time_spent_ms,
              saved_at_ms = EXCLUDED.saved_at_ms
            WHERE answers.client_seq <= EXCLUDED.client_seq`,
            [
              ans.id,
              ctx.orgId,
              ans.exam_session_id,
              ans.assessment_question_id,
              ans.question_version_id,
              JSON.stringify(ans.response_payload_json),
              ans.attachment_file_id,
              ans.is_flagged_for_review,
              ans.client_seq,
              ans.time_spent_ms,
              ans.saved_at_ms,
            ],
          );
        }
      });
    },
  };

  const submissions: SubmissionRepositoryPort = {
    commitSubmissionAtomic(ctx, input) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const existing = await tx.query<Record<string, unknown>>(
          'SELECT * FROM submissions WHERE exam_session_id = $1',
          [input.submission.exam_session_id],
        );
        if (existing.rows[0]) {
          return { submission: mapSubmission(existing.rows[0]), deduplicated: true };
        }
        const upd = await tx.query(
          `UPDATE exam_sessions
           SET session_state = $3, version = version + 1, updated_at_ms = $4
           WHERE id = $1 AND version = $2`,
          [
            input.session.id,
            input.expectedSessionVersion,
            input.session.session_state,
            input.session.updated_at_ms,
          ],
        );
        if (upd.affectedRows !== 1) {
          throw new DomainError(
            'SESSION_VERSION_CONFLICT',
            409,
            'Exam session version conflict during atomic submission',
          );
        }
        const ins = await tx.query<Record<string, unknown>>(
          `INSERT INTO submissions (
            id, org_id, exam_session_id, assessment_id, candidate_user_id,
            idempotency_key, submission_trigger, grading_status,
            snapshot_file_id, snapshot_sha256, submitted_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
          RETURNING *`,
          [
            input.submission.id,
            ctx.orgId,
            input.submission.exam_session_id,
            input.submission.assessment_id,
            input.submission.candidate_user_id,
            input.submission.idempotency_key,
            input.submission.submission_trigger,
            input.submission.grading_status,
            input.submission.snapshot_file_id,
            input.submission.snapshot_sha256,
            input.submission.submitted_at_ms,
          ],
        );
        return { submission: mapSubmission(ins.rows[0]!), deduplicated: false };
      });
    },
    findBySessionId(ctx, sessionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM submissions WHERE exam_session_id = $1',
          [sessionId],
        );
        return res.rows[0] ? mapSubmission(res.rows[0]) : null;
      });
    },
    findById(ctx, submissionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM submissions WHERE id = $1',
          [submissionId],
        );
        return res.rows[0] ? mapSubmission(res.rows[0]) : null;
      });
    },
    updateGradingStatus(ctx, submissionId, status) {
      return withTenantTx(ctx.orgId, async (tx) => {
        await tx.query('UPDATE submissions SET grading_status = $2 WHERE id = $1', [
          submissionId,
          status,
        ]);
      });
    },
  };

  const results: ResultRepositoryPort = {
    findBySubmissionId(ctx, submissionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM results WHERE submission_id = $1',
          [submissionId],
        );
        return res.rows[0] ? mapResult(res.rows[0]) : null;
      });
    },
    listByAssessment(ctx, assessmentId, query) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = query.cursor
          ? await tx.query<Record<string, unknown>>(
              'SELECT * FROM results WHERE assessment_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3',
              [assessmentId, query.cursor, query.limit + 1],
            )
          : await tx.query<Record<string, unknown>>(
              'SELECT * FROM results WHERE assessment_id = $1 ORDER BY id DESC LIMIT $2',
              [assessmentId, query.limit + 1],
            );
        return buildCursorPage(res.rows.map(mapResult), query.limit);
      });
    },
    save(ctx, result) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO results (
            id, org_id, submission_id, assessment_id, candidate_user_id,
            pseudonym_subject_hash, raw_score, max_possible_score, percentage, passed,
            item_scores_json, integrity_verdict, is_published, scorecard_file_id,
            graded_at_ms, published_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,$16)
          ON CONFLICT (id) DO UPDATE SET
            candidate_user_id = EXCLUDED.candidate_user_id,
            raw_score = EXCLUDED.raw_score,
            max_possible_score = EXCLUDED.max_possible_score,
            percentage = EXCLUDED.percentage,
            passed = EXCLUDED.passed,
            item_scores_json = EXCLUDED.item_scores_json,
            integrity_verdict = EXCLUDED.integrity_verdict,
            is_published = EXCLUDED.is_published,
            scorecard_file_id = EXCLUDED.scorecard_file_id,
            graded_at_ms = EXCLUDED.graded_at_ms,
            published_at_ms = EXCLUDED.published_at_ms
          RETURNING *`,
          [
            result.id,
            ctx.orgId,
            result.submission_id,
            result.assessment_id,
            result.candidate_user_id,
            result.pseudonym_subject_hash,
            result.raw_score,
            result.max_possible_score,
            result.percentage,
            result.passed,
            JSON.stringify(result.item_scores_json),
            result.integrity_verdict,
            result.is_published,
            result.scorecard_file_id,
            result.graded_at_ms,
            result.published_at_ms,
          ],
        );
        return mapResult(res.rows[0]!);
      });
    },
  };

  const proctoringEvents: ProctoringEventRepositoryPort = {
    appendBatch(ctx, events) {
      return withTenantTx(ctx.orgId, async (tx) => {
        for (const ev of events) {
          await tx.query(
            `INSERT INTO proctoring_events (
              id, org_id, exam_session_id, assessment_id, event_type, severity, source,
              client_seq, occurred_at_ms, metadata_json, evidence_file_id, entry_hash
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)`,
            [
              ev.id,
              ctx.orgId,
              ev.exam_session_id,
              ev.assessment_id,
              ev.event_type,
              ev.severity,
              ev.source,
              ev.client_seq,
              ev.occurred_at_ms,
              JSON.stringify(ev.metadata_json),
              ev.evidence_file_id,
              ev.entry_hash,
            ],
          );
        }
      });
    },
    listBySession(ctx, sessionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM proctoring_events WHERE exam_session_id = $1 ORDER BY client_seq ASC, occurred_at_ms ASC',
          [sessionId],
        );
        return res.rows.map(mapProctoringEvent);
      });
    },
  };

  const sebSessions: SebSessionRepositoryPort = {
    findBySessionId(ctx, sessionId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM seb_session_data WHERE exam_session_id = $1',
          [sessionId],
        );
        return res.rows[0] ? mapSebSessionData(res.rows[0]) : null;
      });
    },
    findByChallengeNonce(nonce) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM seb_session_data WHERE challenge_nonce = $1',
          [nonce],
        );
        return res.rows[0] ? mapSebSessionData(res.rows[0]) : null;
      });
    },
    save(ctx, record) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO seb_session_data (
            id, org_id, exam_session_id, assessment_id, validation_mode,
            expected_config_key_hash, expected_browser_exam_key_hash,
            challenge_nonce, last_verified_url_hash, verification_status, verified_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
          ON CONFLICT (id) DO UPDATE SET
            validation_mode = EXCLUDED.validation_mode,
            expected_config_key_hash = EXCLUDED.expected_config_key_hash,
            expected_browser_exam_key_hash = EXCLUDED.expected_browser_exam_key_hash,
            challenge_nonce = EXCLUDED.challenge_nonce,
            last_verified_url_hash = EXCLUDED.last_verified_url_hash,
            verification_status = EXCLUDED.verification_status,
            verified_at_ms = EXCLUDED.verified_at_ms
          RETURNING *`,
          [
            record.id,
            ctx.orgId,
            record.exam_session_id,
            record.assessment_id,
            record.validation_mode,
            record.expected_config_key_hash,
            record.expected_browser_exam_key_hash,
            record.challenge_nonce,
            record.last_verified_url_hash,
            record.verification_status,
            record.verified_at_ms,
          ],
        );
        return mapSebSessionData(res.rows[0]!);
      });
    },
  };

  const integrationConfigs: IntegrationConfigRepositoryPort = {
    listEffectiveForOrg(ctx) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM integration_configurations ORDER BY category ASC, org_id NULLS FIRST',
        );
        return res.rows.map(mapIntegrationConfig);
      });
    },
    findPlatformDefault(category) {
      return withPlatformAdminTx(async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM integration_configurations WHERE org_id IS NULL AND category = $1',
          [category],
        );
        return res.rows[0] ? mapIntegrationConfig(res.rows[0]) : null;
      });
    },
    upsertOrgConfig(ctx, config) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO integration_configurations (
            id, org_id, category, provider_key, override_policy, is_enabled,
            config_public_json, secrets_envelope_encrypted, secret_key_version,
            last_tested_at_ms, updated_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)
          ON CONFLICT (org_id, category) DO UPDATE SET
            provider_key = EXCLUDED.provider_key,
            override_policy = EXCLUDED.override_policy,
            is_enabled = EXCLUDED.is_enabled,
            config_public_json = EXCLUDED.config_public_json,
            secrets_envelope_encrypted = EXCLUDED.secrets_envelope_encrypted,
            secret_key_version = EXCLUDED.secret_key_version,
            last_tested_at_ms = EXCLUDED.last_tested_at_ms,
            updated_at_ms = EXCLUDED.updated_at_ms
          RETURNING *`,
          [
            config.id,
            ctx.orgId,
            config.category,
            config.provider_key,
            config.override_policy,
            config.is_enabled,
            JSON.stringify(config.config_public_json),
            config.secrets_envelope_encrypted,
            config.secret_key_version,
            config.last_tested_at_ms,
            config.updated_at_ms,
          ],
        );
        return mapIntegrationConfig(res.rows[0]!);
      });
    },
  };

  const fileAttachments: FileAttachmentRepositoryPort = {
    findById(ctx, fileId) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM files_and_attachments WHERE id = $1',
          [fileId],
        );
        return res.rows[0] ? mapFileAttachment(res.rows[0]) : null;
      });
    },
    save(ctx, file) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO files_and_attachments (
            id, org_id, uploader_user_id, purpose, storage_bucket, object_key,
            mime_type, byte_size, sha256_digest, scan_status, encryption_dek_id,
            retention_expires_at_ms, created_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
          ON CONFLICT (id) DO UPDATE SET
            object_key = EXCLUDED.object_key,
            scan_status = EXCLUDED.scan_status,
            retention_expires_at_ms = EXCLUDED.retention_expires_at_ms
          RETURNING *`,
          [
            file.id,
            ctx.orgId,
            file.uploader_user_id,
            file.purpose,
            file.storage_bucket,
            file.object_key,
            file.mime_type,
            file.byte_size,
            file.sha256_digest,
            file.scan_status,
            file.encryption_dek_id,
            file.retention_expires_at_ms,
            file.created_at_ms,
          ],
        );
        return mapFileAttachment(res.rows[0]!);
      });
    },
  };

  const notifications: NotificationRepositoryPort = {
    save(ctx, notification) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `INSERT INTO notifications (
            id, org_id, recipient_user_id, channel, template_key, payload_json,
            delivery_status, delivery_priority, provider_message_id, retry_count, created_at_ms
          ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11)
          ON CONFLICT (id) DO UPDATE SET
            delivery_status = EXCLUDED.delivery_status,
            provider_message_id = EXCLUDED.provider_message_id,
            retry_count = EXCLUDED.retry_count
          RETURNING *`,
          [
            notification.id,
            ctx.orgId,
            notification.recipient_user_id,
            notification.channel,
            notification.template_key,
            JSON.stringify(notification.payload_json),
            notification.delivery_status,
            notification.delivery_priority,
            notification.provider_message_id,
            notification.retry_count,
            notification.created_at_ms,
          ],
        );
        return mapNotification(res.rows[0]!);
      });
    },
    listByRecipient(ctx, recipientUserId, query) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = query.cursor
          ? await tx.query<Record<string, unknown>>(
              'SELECT * FROM notifications WHERE recipient_user_id = $1 AND id < $2 ORDER BY id DESC LIMIT $3',
              [recipientUserId, query.cursor, query.limit + 1],
            )
          : await tx.query<Record<string, unknown>>(
              'SELECT * FROM notifications WHERE recipient_user_id = $1 ORDER BY id DESC LIMIT $2',
              [recipientUserId, query.limit + 1],
            );
        return buildCursorPage(res.rows.map(mapNotification), query.limit);
      });
    },
  };

  function buildAuditPayload(entry: Omit<AuditLogEntity, 'id' | 'prev_hash' | 'entry_hash'>) {
    return {
      target_entity: entry.target_entity,
      target_id: entry.target_id,
      correlation_id: entry.correlation_id,
      actor_user_id: entry.actor_user_id,
      actor_role: entry.actor_role,
      pii_payload_encrypted: entry.pii_payload_encrypted,
    };
  }

  const auditLogs: AuditLogPort = {
    append(ctx, entry) {
      const runner = async (tx: Transaction): Promise<AuditLogEntity> => {
        const latestRes = ctx
          ? await tx.query<{ seq_num: number; entry_hash: string }>(
              'SELECT seq_num, entry_hash FROM audit_logs WHERE org_id = $1 ORDER BY seq_num DESC LIMIT 1',
              [ctx.orgId],
            )
          : await tx.query<{ seq_num: number; entry_hash: string }>(
              'SELECT seq_num, entry_hash FROM audit_logs WHERE org_id IS NULL ORDER BY seq_num DESC LIMIT 1',
            );
        const latest = latestRes.rows[0];
        const prevHash = latest ? latest.entry_hash : GENESIS_HASH_HEX;
        const seqNum = latest ? Number(latest.seq_num) + 1 : 1;
        const entryHash = computeHashChainEntry({
          prevHash,
          seq: seqNum,
          eventType: entry.action,
          occurredAtUtc: new Date(entry.occurred_at_ms).toISOString(),
          payload: buildAuditPayload(entry),
        });
        const id = generateUuidV7(entry.occurred_at_ms);
        const orgId = ctx ? ctx.orgId : null;
        const ins = await tx.query<Record<string, unknown>>(
          `INSERT INTO audit_logs (
            id, org_id, seq_num, actor_user_id, actor_role, action, target_entity,
            target_id, correlation_id, occurred_at_ms, pii_payload_encrypted, prev_hash, entry_hash
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
          RETURNING *`,
          [
            id,
            orgId,
            seqNum,
            entry.actor_user_id,
            entry.actor_role,
            entry.action,
            entry.target_entity,
            entry.target_id,
            entry.correlation_id,
            entry.occurred_at_ms,
            entry.pii_payload_encrypted,
            prevHash,
            entryHash,
          ],
        );
        return mapAuditLog(ins.rows[0]!);
      };
      return ctx ? withTenantTx(ctx.orgId, runner) : withPlatformAdminTx(runner);
    },
    verifyChain(ctx, fromMs, toMs) {
      return withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          'SELECT * FROM audit_logs WHERE occurred_at_ms <= $1 ORDER BY seq_num ASC',
          [toMs],
        );
        let expectedPrev = GENESIS_HASH_HEX;
        for (const row of res.rows) {
          const seqNum = Number(row['seq_num']);
          const item = mapAuditLog(row);
          const recomputed = computeHashChainEntry({
            prevHash: expectedPrev,
            seq: seqNum,
            eventType: item.action,
            occurredAtUtc: new Date(item.occurred_at_ms).toISOString(),
            payload: buildAuditPayload(item),
          });
          if (item.occurred_at_ms >= fromMs && (item.prev_hash !== expectedPrev || item.entry_hash !== recomputed)) {
            return false;
          }
          expectedPrev = item.entry_hash;
        }
        return true;
      });
    },
  };

  const sessions: SessionPort = {
    async getSession(sessionId) {
      const res = await pglite.query<Record<string, unknown>>(
        'SELECT * FROM auth_sessions WHERE session_id = $1',
        [sessionId],
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      return {
        sessionId: row['session_id'] as string,
        userId: row['user_id'] as string,
        activeOrgId: row['active_org_id'] as string | null,
        roles: row['roles_json'] as SessionRecord['roles'],
        sessionEpoch: Number(row['session_epoch']),
        mfaVerified: Boolean(row['mfa_verified']),
        expiresAtMs: Number(row['expires_at_ms']),
      };
    },
    async saveSession(session) {
      await pglite.query(
        `INSERT INTO auth_sessions (
          session_id, user_id, active_org_id, roles_json, session_epoch, mfa_verified, expires_at_ms
        ) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7)
        ON CONFLICT (session_id) DO UPDATE SET
          active_org_id = EXCLUDED.active_org_id,
          roles_json = EXCLUDED.roles_json,
          session_epoch = EXCLUDED.session_epoch,
          mfa_verified = EXCLUDED.mfa_verified,
          expires_at_ms = EXCLUDED.expires_at_ms`,
        [
          session.sessionId,
          session.userId,
          session.activeOrgId,
          JSON.stringify(session.roles),
          session.sessionEpoch,
          session.mfaVerified,
          session.expiresAtMs,
        ],
      );
    },
    async revokeSession(sessionId) {
      await pglite.query('DELETE FROM auth_sessions WHERE session_id = $1', [sessionId]);
    },
    async revokeAllUserSessions(userId) {
      await pglite.query('DELETE FROM auth_sessions WHERE user_id = $1', [userId]);
    },
  };

  const cache: CachePort = {
    async get(key) {
      const now = Date.now();
      const res = await pglite.query<{ value: string; expires_at_ms: number }>(
        'SELECT value, expires_at_ms FROM cache_entries WHERE cache_key = $1',
        [key],
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      if (Number(row.expires_at_ms) <= now) {
        await pglite.query('DELETE FROM cache_entries WHERE cache_key = $1', [key]);
        return null;
      }
      return row.value;
    },
    async set(key, value, ttlSeconds) {
      const expiresAtMs = Date.now() + ttlSeconds * 1000;
      await pglite.query(
        `INSERT INTO cache_entries (cache_key, value, expires_at_ms)
         VALUES ($1, $2, $3)
         ON CONFLICT (cache_key) DO UPDATE SET
           value = EXCLUDED.value,
           expires_at_ms = EXCLUDED.expires_at_ms`,
        [key, value, expiresAtMs],
      );
    },
    async del(key) {
      await pglite.query('DELETE FROM cache_entries WHERE cache_key = $1', [key]);
    },
    async getJson<T>(key: string): Promise<T | null> {
      const raw = await cache.get(key);
      return raw === null ? null : (JSON.parse(raw) as T);
    },
    async setJson<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
      await cache.set(key, JSON.stringify(value), ttlSeconds);
    },
  };

  const rateLimit: RateLimitPort = {
    async consume(key, limit, windowSeconds): Promise<RateLimitResult> {
      const now = Date.now();
      const nextWindowEnd = now + windowSeconds * 1000;
      const res = await pglite.query<{ count: number; window_end_ms: number }>(
        `INSERT INTO rate_limit_counters (bucket_key, count, window_end_ms)
         VALUES ($1, 1, $2)
         ON CONFLICT (bucket_key) DO UPDATE SET
           count = CASE WHEN rate_limit_counters.window_end_ms <= $3 THEN 1 ELSE rate_limit_counters.count + 1 END,
           window_end_ms = CASE WHEN rate_limit_counters.window_end_ms <= $3 THEN $2 ELSE rate_limit_counters.window_end_ms END
         RETURNING count, window_end_ms`,
        [key, nextWindowEnd, now],
      );
      const count = Number(res.rows[0]!.count);
      const windowEndMs = Number(res.rows[0]!.window_end_ms);
      const allowed = count <= limit;
      return {
        allowed,
        remaining: Math.max(0, limit - count),
        retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((windowEndMs - now) / 1000)),
      };
    },
  };

  const idempotency: IdempotencyPort = {
    async checkOrAcquire(scopedKey, payloadHash, ttlSeconds): Promise<IdempotencyState> {
      const now = Date.now();
      const expiresAtMs = now + ttlSeconds * 1000;
      await pglite.query(
        'DELETE FROM idempotency_records WHERE scoped_key = $1 AND expires_at_ms <= $2',
        [scopedKey, now],
      );
      const ins = await pglite.query(
        `INSERT INTO idempotency_records (scoped_key, payload_hash, state, expires_at_ms)
         VALUES ($1, $2, 'in_progress', $3)
         ON CONFLICT (scoped_key) DO NOTHING
         RETURNING scoped_key`,
        [scopedKey, payloadHash, expiresAtMs],
      );
      if (ins.rows.length > 0) {
        return { status: 'new' };
      }
      const existing = await pglite.query<Record<string, unknown>>(
        'SELECT payload_hash, state, response_status, response_body FROM idempotency_records WHERE scoped_key = $1',
        [scopedKey],
      );
      const row = existing.rows[0]!;
      if (row['payload_hash'] !== payloadHash) {
        return { status: 'mismatch' };
      }
      if (row['state'] === 'in_progress') {
        return { status: 'in_progress' };
      }
      return {
        status: 'completed',
        responseStatus: Number(row['response_status']),
        responseBody: row['response_body'] as string,
      };
    },
    async markCompleted(scopedKey, responseStatus, responseBody, ttlSeconds) {
      await pglite.query(
        `UPDATE idempotency_records
         SET state = 'completed', response_status = $2, response_body = $3, expires_at_ms = $4
         WHERE scoped_key = $1`,
        [scopedKey, responseStatus, responseBody, Date.now() + ttlSeconds * 1000],
      );
    },
    async release(scopedKey) {
      await pglite.query('DELETE FROM idempotency_records WHERE scoped_key = $1', [scopedKey]);
    },
  };

  const jobQueue: PostgresAdapter['jobQueue'] = {
    async enqueue(jobName, payload, options: JobEnqueueOptions = {}) {
      if (options.idempotencyKey !== undefined) {
        const existing = await pglite.query<{ id: string }>(
          'SELECT id FROM job_queue WHERE idempotency_key = $1',
          [options.idempotencyKey],
        );
        if (existing.rows[0]) {
          return { jobId: existing.rows[0].id };
        }
      }
      const now = Date.now();
      const jobId = generateUuidV7(now);
      await pglite.query(
        `INSERT INTO job_queue (
          id, job_name, payload_json, state, attempts, max_attempts,
          idempotency_key, run_after_ms, locked_at_ms, error_message, created_at_ms, updated_at_ms
        ) VALUES ($1,$2,$3::jsonb,'queued',0,$4,$5,$6,NULL,NULL,$7,$7)`,
        [
          jobId,
          jobName,
          JSON.stringify(payload),
          options.maxAttempts ?? 3,
          options.idempotencyKey ?? null,
          now + (options.delaySeconds ?? 0) * 1000,
          now,
        ],
      );
      return { jobId };
    },
    async getJobStatus(jobId): Promise<JobStatusRecord | null> {
      const res = await pglite.query<Record<string, unknown>>(
        'SELECT id, job_name, state, attempts, error_message FROM job_queue WHERE id = $1',
        [jobId],
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      const record: JobStatusRecord = {
        jobId: row['id'] as string,
        name: row['job_name'] as DomainJobName,
        state: row['state'] as JobStatusRecord['state'],
        attempts: Number(row['attempts']),
      };
      if (row['error_message'] !== null) {
        return { ...record, error: row['error_message'] as string };
      }
      return record;
    },
    claimNextJobs(batchSize) {
      const now = Date.now();
      return pglite.transaction(async (tx) => {
        const picked = await tx.query<Record<string, unknown>>(
          `WITH next_jobs AS (
            SELECT id FROM job_queue
            WHERE state = 'queued' AND run_after_ms <= $1
            ORDER BY created_at_ms ASC
            LIMIT $2
            FOR UPDATE SKIP LOCKED
          )
          UPDATE job_queue
          SET state = 'running', attempts = attempts + 1, locked_at_ms = $1, updated_at_ms = $1
          FROM next_jobs
          WHERE job_queue.id = next_jobs.id
          RETURNING job_queue.id, job_queue.job_name, job_queue.payload_json, job_queue.attempts`,
          [now, batchSize],
        );
        return picked.rows.map((row) => ({
          jobId: row['id'] as string,
          name: row['job_name'] as DomainJobName,
          payload: row['payload_json'] as Record<string, unknown>,
          attempts: Number(row['attempts']),
        }));
      });
    },
    async completeJob(jobId) {
      await pglite.query(
        "UPDATE job_queue SET state = 'completed', updated_at_ms = $2 WHERE id = $1",
        [jobId, Date.now()],
      );
    },
    async failJob(jobId, errorMessage) {
      await pglite.query(
        `UPDATE job_queue
         SET state = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
             error_message = $2,
             updated_at_ms = $3
         WHERE id = $1`,
        [jobId, errorMessage, Date.now()],
      );
    },
  };

  const scheduler: SchedulerPort = {
    async registerCron(name, cronExpr, jobName) {
      await pglite.query(
        `INSERT INTO cron_schedules (name, cron_expr, job_name, created_at_ms)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO UPDATE SET
           cron_expr = EXCLUDED.cron_expr,
           job_name = EXCLUDED.job_name`,
        [name, cronExpr, jobName, Date.now()],
      );
    },
    async unregisterCron(name) {
      await pglite.query('DELETE FROM cron_schedules WHERE name = $1', [name]);
    },
  };

  const eventBus: EventBusPort = {
    async publishOutboxEvent(params) {
      const now = Date.now();
      await pglite.query(
        'INSERT INTO domain_outbox (id, org_id, event_type, payload_json, created_at_ms) VALUES ($1,$2,$3,$4::jsonb,$5)',
        [generateUuidV7(now), params.orgId, params.eventType, JSON.stringify(params.payload), now],
      );
    },
  };

  return {
    pglite,
    withTenantTx,
    withPlatformAdminTx,
    unitOfWork,
    organizations,
    platformAdmin,
    users,
    memberships,
    categories,
    questions,
    assessments,
    assignments,
    examSessions,
    answers,
    submissions,
    results,
    proctoringEvents,
    sebSessions,
    integrationConfigs,
    fileAttachments,
    notifications,
    auditLogs,
    sessions,
    cache,
    rateLimit,
    idempotency,
    jobQueue,
    scheduler,
    eventBus,
  };
}
