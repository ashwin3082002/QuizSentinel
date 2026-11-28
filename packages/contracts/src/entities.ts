import { z } from 'zod';
import {
  AssessmentLifecycleStateSchema,
  DifficultySchema,
  HexColorSchema,
  MsqPartialCreditModeSchema,
  NavigationModeSchema,
  OverridePolicySchema,
  ProctoringActionSchema,
  ProctoringSeveritySchema,
  ProctoringSourceSchema,
  QuestionStatusSchema,
  QuestionTypeSchema,
  ResultReleaseModeSchema,
  ScanStatusSchema,
  SebUnsupportedOsPolicySchema,
  SebValidationModeSchema,
  Sha256HexSchema,
  SlugSchema,
  TimestampMsSchema,
  UuidSchema,
} from './common.js';
import {
  ActionTypeSchema,
  AnyRoleKeySchema,
  MembershipStatusSchema,
  OrgStatusSchema,
  PermissionGrantSchema,
  PlanTierSchema,
  ResourceTypeSchema,
} from './roles.js';

export const BrandingConfigSchema = z
  .object({
    logo_file_id: UuidSchema.nullable().optional(),
    brand_primary: HexColorSchema.optional(),
    brand_accent: HexColorSchema.optional(),
    sender_name: z.string().min(1).max(120).optional(),
  })
  .strict();

export const SecurityPolicyConfigSchema = z
  .object({
    require_staff_mfa: z.boolean().default(true),
    min_password_length: z.number().int().min(12).max(128).default(12),
    public_signup_enabled: z.boolean().default(false),
    allow_seb_bypass_policy: SebUnsupportedOsPolicySchema.default('BLOCK_STRICT'),
  })
  .strict();

export const RetentionPolicyConfigSchema = z
  .object({
    audit_log_retention_days: z.number().int().min(365).max(3650).default(365),
    proctoring_media_retention_days: z.number().int().min(7).max(3650).default(90),
  })
  .strict();

// 1. organizations
export const OrganizationEntitySchema = z
  .object({
    id: UuidSchema,
    slug: SlugSchema,
    name: z.string().min(1).max(160),
    status: OrgStatusSchema,
    data_residency_region: z.string().min(2).max(32),
    plan_tier: PlanTierSchema,
    dek_key_id: z.string().min(1).max(128),
    branding_json: BrandingConfigSchema,
    security_policy_json: SecurityPolicyConfigSchema,
    retention_policy_json: RetentionPolicyConfigSchema,
    created_at_ms: TimestampMsSchema,
    updated_at_ms: TimestampMsSchema,
  })
  .strict();
export type OrganizationEntity = z.infer<typeof OrganizationEntitySchema>;

// 2. users
export const UserEntitySchema = z
  .object({
    id: UuidSchema,
    external_auth_provider: z.string().min(1).max(64).nullable(),
    external_auth_subject: z.string().min(1).max(255).nullable(),
    email_encrypted: z.string().min(1),
    email_hmac: Sha256HexSchema,
    display_name_encrypted: z.string().min(1),
    password_hash: z.string().min(1).nullable(),
    mfa_enabled: z.boolean(),
    mfa_secret_encrypted: z.string().min(1).nullable(),
    user_dek_id: z.string().min(1).max(128).nullable(),
    session_epoch: z.number().int().nonnegative(),
    status: z.enum(['active', 'locked', 'erased']),
    created_at_ms: TimestampMsSchema,
    updated_at_ms: TimestampMsSchema,
  })
  .strict();
export type UserEntity = z.infer<typeof UserEntitySchema>;

// 3. roles, permissions, role_permissions
export const RoleEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema.nullable(),
    role_key: AnyRoleKeySchema,
    display_name: z.string().min(1).max(100),
    description: z.string().max(255).default(''),
    is_system_role: z.boolean(),
    permissions: z.array(PermissionGrantSchema).default([]),
    created_at_ms: TimestampMsSchema,
    updated_at_ms: TimestampMsSchema.default(0),
  })
  .strict();
export type RoleEntity = z.infer<typeof RoleEntitySchema>;

export const PermissionEntitySchema = z
  .object({
    id: UuidSchema,
    resource: ResourceTypeSchema,
    action: ActionTypeSchema,
    description: z.string().min(1).max(255),
  })
  .strict();
export type PermissionEntity = z.infer<typeof PermissionEntitySchema>;

export const RolePermissionEntitySchema = z
  .object({
    role_id: UuidSchema,
    permission_id: UuidSchema,
  })
  .strict();
export type RolePermissionEntity = z.infer<typeof RolePermissionEntitySchema>;

// 4. organization_memberships
export const OrganizationMembershipEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    user_id: UuidSchema,
    role_id: UuidSchema,
    role_key: AnyRoleKeySchema,
    membership_status: MembershipStatusSchema,
    invite_token_hash: Sha256HexSchema.nullable(),
    invite_expires_at_ms: TimestampMsSchema.nullable(),
    external_org_ref: z.string().min(1).max(128).nullable(),
    created_at_ms: TimestampMsSchema,
    updated_at_ms: TimestampMsSchema,
  })
  .strict();
export type OrganizationMembershipEntity = z.infer<typeof OrganizationMembershipEntitySchema>;

// 5. questions
export const QuestionEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    primary_category_id: UuidSchema.nullable(),
    question_type: QuestionTypeSchema,
    difficulty: DifficultySchema,
    status: QuestionStatusSchema,
    latest_version_id: UuidSchema,
    latest_version_number: z.number().int().positive(),
    title_summary: z.string().min(1).max(240),
    tag_slugs: z.array(SlugSchema),
    created_by: UuidSchema,
    created_at_ms: TimestampMsSchema,
    updated_at_ms: TimestampMsSchema,
  })
  .strict();
export type QuestionEntity = z.infer<typeof QuestionEntitySchema>;

// 6. question_versions
export const QuestionOptionSchema = z
  .object({
    option_id: z.string().min(1).max(64),
    label_html: z.string().min(1),
    media_file_id: UuidSchema.nullable().optional(),
  })
  .strict();

export const ShortAnswerMatchRuleSchema = z
  .object({
    mode: z.enum(['exact', 'case_folded', 'regex', 'numeric_tolerance']),
    accepted_values: z.array(z.string()).default([]),
    numeric_target: z.number().optional(),
    numeric_tolerance: z.number().nonnegative().optional(),
  })
  .strict();

export const CodingTestCaseSchema = z
  .object({
    test_id: z.string().min(1).max(64),
    stdin: z.string(),
    expected_stdout: z.string(),
    weight: z.number().positive().default(1),
    is_hidden: z.boolean().default(true),
  })
  .strict();

export const CodingSpecSchema = z
  .object({
    allowed_languages: z.array(z.string().min(1)).min(1),
    starter_code: z.record(z.string(), z.string()),
    cpu_limit_ms: z.number().int().positive().max(2000).default(2000),
    wall_limit_ms: z.number().int().positive().max(5000).default(5000),
    memory_limit_mb: z.number().int().positive().max(256).default(256),
    test_cases: z.array(CodingTestCaseSchema).min(1),
  })
  .strict();

export const RubricCriterionSchema = z
  .object({
    criterion_id: z.string().min(1).max(64),
    title: z.string().min(1).max(160),
    max_points: z.number().positive(),
    guidance: z.string().max(1000).optional(),
  })
  .strict();

export const AnswerKeySchema = z
  .object({
    correct_option_ids: z.array(z.string().min(1)).optional(),
    short_answer_rule: ShortAnswerMatchRuleSchema.optional(),
    expected_boolean: z.boolean().optional(),
  })
  .strict();

export const QuestionVersionEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    question_id: UuidSchema,
    version_number: z.number().int().positive(),
    content_hash_sha256: Sha256HexSchema,
    prompt_body: z.string().min(1),
    prompt_file_id: UuidSchema.nullable(),
    options_json: z.array(QuestionOptionSchema),
    answer_key_encrypted: z.string().min(1).nullable(),
    coding_spec_json: CodingSpecSchema.nullable(),
    grading_rubric_json: z.array(RubricCriterionSchema),
    is_locked: z.boolean(),
    created_by: UuidSchema,
    created_at_ms: TimestampMsSchema,
  })
  .strict();
export type QuestionVersionEntity = z.infer<typeof QuestionVersionEntitySchema>;

// 7. question_categories, question_tags, question_tag_map
export const QuestionCategoryEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    parent_category_id: UuidSchema.nullable(),
    kind: z.enum(['category', 'subject', 'topic']),
    name: z.string().min(1).max(120),
    slug: SlugSchema,
    sort_order: z.number().int().nonnegative(),
    created_at_ms: TimestampMsSchema,
  })
  .strict();
export type QuestionCategoryEntity = z.infer<typeof QuestionCategoryEntitySchema>;

export const QuestionTagEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    slug: SlugSchema,
    label: z.string().min(1).max(64),
  })
  .strict();
export type QuestionTagEntity = z.infer<typeof QuestionTagEntitySchema>;

export const QuestionTagMapEntitySchema = z
  .object({
    org_id: UuidSchema,
    question_id: UuidSchema,
    tag_id: UuidSchema,
  })
  .strict();
export type QuestionTagMapEntity = z.infer<typeof QuestionTagMapEntitySchema>;

// 8. assessments
export const ProctoringPolicyRuleSchema = z
  .object({
    event_type: z.string().min(1).max(64),
    threshold_count: z.number().int().positive(),
    time_window_sec: z.number().int().positive(),
    severity: ProctoringSeveritySchema,
    action: ProctoringActionSchema,
  })
  .strict();

export const ProctoringPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    webcam_snapshots_enabled: z.boolean().default(false),
    snapshot_interval_sec: z.number().int().min(15).max(600).default(60),
    require_proctoring_clearance: z.boolean().default(false),
    rules: z.array(ProctoringPolicyRuleSchema).default([]),
  })
  .strict();

export const SebConfigTemplateSchema = z
  .object({
    allow_quit: z.boolean().default(false),
    quit_url: z.string().url().optional(),
    hashed_quit_password: Sha256HexSchema.optional(),
    allow_video_capture: z.boolean().default(false),
    allow_audio_capture: z.boolean().default(false),
    allowed_displays_max_number: z.number().int().min(1).max(4).default(1),
    allow_display_builtin: z.boolean().default(true),
    enable_url_filter: z.boolean().default(true),
    url_filter_rules: z.array(z.string().min(1)).default([]),
    unsupported_os_policy: SebUnsupportedOsPolicySchema.default('BLOCK_STRICT'),
    allowed_bek_hashes: z.array(Sha256HexSchema).default([]),
  })
  .strict();

export const AssessmentEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    title: z.string().min(1).max(200),
    description: z.string().max(4000).default(''),
    lifecycle_state: AssessmentLifecycleStateSchema,
    scheduled_start_at_ms: TimestampMsSchema.nullable(),
    scheduled_end_at_ms: TimestampMsSchema.nullable(),
    duration_seconds: z.number().int().positive(),
    grace_period_seconds: z.number().int().min(0).max(300).default(60),
    max_attempts: z.number().int().positive().max(20).default(1),
    passing_score_percent: z.number().min(0).max(100),
    navigation_mode: NavigationModeSchema,
    shuffle_questions: z.boolean().default(false),
    shuffle_options: z.boolean().default(false),
    seb_required: z.boolean().default(false),
    seb_validation_mode: SebValidationModeSchema.default('dynamic_ck'),
    seb_config_template_json: SebConfigTemplateSchema.nullable(),
    seb_config_key_hash: Sha256HexSchema.nullable(),
    proctoring_policy_json: ProctoringPolicySchema,
    result_release_mode: ResultReleaseModeSchema,
    blind_grading: z.boolean().default(true),
    require_proctoring_clearance: z.boolean().default(false),
    created_by: UuidSchema,
    created_at_ms: TimestampMsSchema,
    updated_at_ms: TimestampMsSchema,
  })
  .strict();
export type AssessmentEntity = z.infer<typeof AssessmentEntitySchema>;

// 9. assessment_sections
export const AssessmentSectionEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    assessment_id: UuidSchema,
    title: z.string().min(1).max(160),
    sort_order: z.number().int().nonnegative(),
    section_duration_seconds: z.number().int().positive().nullable(),
    pick_random_count: z.number().int().positive().nullable(),
    min_passing_percent: z.number().min(0).max(100).nullable(),
  })
  .strict();
export type AssessmentSectionEntity = z.infer<typeof AssessmentSectionEntitySchema>;

// 10. assessment_questions
export const PartialCreditRuleSchema = z
  .object({
    msq_mode: MsqPartialCreditModeSchema.default('all_or_nothing'),
  })
  .strict();

export const AssessmentQuestionEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    assessment_id: UuidSchema,
    section_id: UuidSchema,
    question_id: UuidSchema,
    question_version_id: UuidSchema,
    sort_order: z.number().int().nonnegative(),
    marks_override: z.number().positive(),
    negative_marks_override: z.number().nonnegative().default(0),
    partial_credit_rule_json: PartialCreditRuleSchema,
  })
  .strict();
export type AssessmentQuestionEntity = z.infer<typeof AssessmentQuestionEntitySchema>;

// 11. candidate_assignments
export const CandidateAssignmentEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    assessment_id: UuidSchema,
    candidate_user_id: UuidSchema,
    assignment_status: z.enum(['assigned', 'in_progress', 'completed', 'revoked']),
    extra_time_seconds: z.number().int().nonnegative().default(0),
    extra_time_percent: z.number().min(0).max(300).default(0),
    max_attempts_override: z.number().int().positive().nullable(),
    attempts_used: z.number().int().nonnegative().default(0),
    window_start_override_ms: TimestampMsSchema.nullable(),
    window_end_override_ms: TimestampMsSchema.nullable(),
    access_code_hash: Sha256HexSchema.nullable(),
    created_at_ms: TimestampMsSchema,
  })
  .strict();
export type CandidateAssignmentEntity = z.infer<typeof CandidateAssignmentEntitySchema>;

// 12. exam_sessions
export const BlueprintSectionSchema = z
  .object({
    section_id: UuidSchema,
    assessment_question_ids: z.array(UuidSchema),
    option_orders: z.record(z.string(), z.array(z.string())),
  })
  .strict();

export const ExamBlueprintSchema = z
  .object({
    sections: z.array(BlueprintSectionSchema),
  })
  .strict();

export const ExamSessionEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    assessment_id: UuidSchema,
    assignment_id: UuidSchema,
    candidate_user_id: UuidSchema,
    attempt_number: z.number().int().positive(),
    randomization_seed: Sha256HexSchema,
    blueprint_json: ExamBlueprintSchema,
    session_state: z.enum(['created', 'active', 'paused', 'submitted', 'expired', 'terminated']),
    seb_verified: z.boolean(),
    started_at_ms: TimestampMsSchema,
    server_deadline_at_ms: TimestampMsSchema,
    last_heartbeat_at_ms: TimestampMsSchema,
    last_client_seq: z.number().int().nonnegative(),
    client_ip_encrypted: z.string().min(1).nullable(),
    version: z.number().int().nonnegative(),
    created_at_ms: TimestampMsSchema,
    updated_at_ms: TimestampMsSchema,
  })
  .strict();
export type ExamSessionEntity = z.infer<typeof ExamSessionEntitySchema>;

// 13. answers
export const AnswerResponsePayloadSchema = z
  .object({
    selected_option_ids: z.array(z.string().min(1)).optional(),
    boolean_value: z.boolean().optional(),
    text_response: z.string().max(100000).optional(),
    code_language: z.string().min(1).max(32).optional(),
    code_source: z.string().max(200000).optional(),
  })
  .strict();

export const AnswerEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    exam_session_id: UuidSchema,
    assessment_question_id: UuidSchema,
    question_version_id: UuidSchema,
    response_payload_json: AnswerResponsePayloadSchema,
    attachment_file_id: UuidSchema.nullable(),
    is_flagged_for_review: z.boolean(),
    client_seq: z.number().int().nonnegative(),
    time_spent_ms: z.number().int().nonnegative(),
    saved_at_ms: TimestampMsSchema,
  })
  .strict();
export type AnswerEntity = z.infer<typeof AnswerEntitySchema>;

// 14. submissions
export const SubmissionEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    exam_session_id: UuidSchema,
    assessment_id: UuidSchema,
    candidate_user_id: UuidSchema,
    idempotency_key: z.string().min(1).max(128),
    submission_trigger: z.enum(['candidate_submit', 'timer_expired', 'invigilator_force']),
    grading_status: z.enum(['pending', 'auto_graded', 'needs_manual_review', 'graded', 'regrading']),
    snapshot_file_id: UuidSchema.nullable(),
    snapshot_sha256: Sha256HexSchema,
    submitted_at_ms: TimestampMsSchema,
  })
  .strict();
export type SubmissionEntity = z.infer<typeof SubmissionEntitySchema>;

// 15. results
export const ItemScoreEntrySchema = z
  .object({
    assessment_question_id: UuidSchema,
    question_version_id: UuidSchema,
    awarded_marks: z.number(),
    max_marks: z.number().nonnegative(),
    requires_manual_grading: z.boolean(),
    grader_comment: z.string().max(2000).optional(),
  })
  .strict();

export const ResultEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    submission_id: UuidSchema,
    assessment_id: UuidSchema,
    candidate_user_id: UuidSchema.nullable(),
    pseudonym_subject_hash: Sha256HexSchema,
    raw_score: z.number(),
    max_possible_score: z.number().nonnegative(),
    percentage: z.number().min(0).max(100),
    passed: z.boolean(),
    item_scores_json: z.array(ItemScoreEntrySchema),
    integrity_verdict: z.enum([
      'clear',
      'pending_review',
      'cleared',
      'flagged_confirmed',
      'invalidated',
    ]),
    is_published: z.boolean(),
    scorecard_file_id: UuidSchema.nullable(),
    graded_at_ms: TimestampMsSchema,
    published_at_ms: TimestampMsSchema.nullable(),
  })
  .strict();
export type ResultEntity = z.infer<typeof ResultEntitySchema>;

// 16. proctoring_events
export const ProctoringEventEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    exam_session_id: UuidSchema,
    assessment_id: UuidSchema,
    event_type: z.string().min(1).max(64),
    severity: ProctoringSeveritySchema,
    source: ProctoringSourceSchema,
    client_seq: z.number().int().nonnegative(),
    occurred_at_ms: TimestampMsSchema,
    metadata_json: z.record(z.string(), z.unknown()),
    evidence_file_id: UuidSchema.nullable(),
    entry_hash: Sha256HexSchema,
  })
  .strict();
export type ProctoringEventEntity = z.infer<typeof ProctoringEventEntitySchema>;

// 17. seb_session_data
export const SebSessionDataEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    exam_session_id: UuidSchema,
    assessment_id: UuidSchema,
    validation_mode: SebValidationModeSchema,
    expected_config_key_hash: Sha256HexSchema,
    expected_browser_exam_key_hash: Sha256HexSchema.nullable(),
    challenge_nonce: z.string().min(16).max(128),
    last_verified_url_hash: Sha256HexSchema.nullable(),
    verification_status: z.enum(['pending', 'verified', 'failed', 'bypassed_policy_override']),
    verified_at_ms: TimestampMsSchema.nullable(),
  })
  .strict();
export type SebSessionDataEntity = z.infer<typeof SebSessionDataEntitySchema>;

// 18. integration_configurations
export const IntegrationConfigurationEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema.nullable(),
    category: z.string().min(1).max(64),
    provider_key: z.string().min(1).max(64),
    override_policy: OverridePolicySchema,
    is_enabled: z.boolean(),
    config_public_json: z.record(z.string(), z.unknown()),
    secrets_envelope_encrypted: z.string().min(1).nullable(),
    secret_key_version: z.number().int().nonnegative(),
    last_tested_at_ms: TimestampMsSchema.nullable(),
    updated_at_ms: TimestampMsSchema,
  })
  .strict();
export type IntegrationConfigurationEntity = z.infer<typeof IntegrationConfigurationEntitySchema>;

// 19. audit_logs
export const AuditLogEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema.nullable(),
    actor_user_id: UuidSchema.nullable(),
    actor_role: AnyRoleKeySchema.nullable(),
    action: z.string().min(1).max(128),
    target_entity: z.string().min(1).max(64),
    target_id: z.string().min(1).max(128),
    correlation_id: z.string().min(1).max(128),
    occurred_at_ms: TimestampMsSchema,
    pii_payload_encrypted: z.string().min(1).nullable(),
    prev_hash: Sha256HexSchema,
    entry_hash: Sha256HexSchema,
  })
  .strict();
export type AuditLogEntity = z.infer<typeof AuditLogEntitySchema>;

// 20. notifications
export const NotificationEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    recipient_user_id: UuidSchema,
    channel: z.enum(['email', 'in_app', 'push']),
    template_key: z.string().min(1).max(64),
    payload_json: z.record(z.string(), z.unknown()),
    delivery_status: z.enum(['queued', 'sent', 'failed']),
    delivery_priority: z.enum(['low', 'normal', 'high']),
    provider_message_id: z.string().min(1).max(255).nullable(),
    retry_count: z.number().int().nonnegative(),
    created_at_ms: TimestampMsSchema,
  })
  .strict();
export type NotificationEntity = z.infer<typeof NotificationEntitySchema>;

// 21. files_and_attachments
export const FileAttachmentEntitySchema = z
  .object({
    id: UuidSchema,
    org_id: UuidSchema,
    uploader_user_id: UuidSchema,
    purpose: z.enum([
      'question_media',
      'answer_upload',
      'proctoring_snapshot',
      'submission_snapshot',
      'scorecard_pdf',
      'org_logo',
    ]),
    storage_bucket: z.string().min(1).max(128),
    object_key: z.string().min(1).max(512),
    mime_type: z.string().min(1).max(128),
    byte_size: z.number().int().nonnegative(),
    sha256_digest: Sha256HexSchema,
    scan_status: ScanStatusSchema,
    encryption_dek_id: z.string().min(1).max(128).nullable(),
    retention_expires_at_ms: TimestampMsSchema.nullable(),
    created_at_ms: TimestampMsSchema,
  })
  .strict();
export type FileAttachmentEntity = z.infer<typeof FileAttachmentEntitySchema>;
