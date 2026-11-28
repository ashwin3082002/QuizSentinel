import { z } from 'zod';
import {
  AssessmentLifecycleStateSchema,
  DifficultySchema,
  ErrataRuleTypeSchema,
  HexColorSchema,
  MsqPartialCreditModeSchema,
  NavigationModeSchema,
  OverridePolicySchema,
  ProctoringSeveritySchema,
  ProctoringSourceSchema,
  QuestionStatusSchema,
  QuestionTypeSchema,
  ResultReleaseModeSchema,
  SebValidationModeSchema,
  Sha256HexSchema,
  SlugSchema,
  TimestampMsSchema,
  UuidSchema,
} from './common.js';
import {
  AnswerResponsePayloadSchema,
  AnswerKeySchema,
  BrandingConfigSchema,
  CodingSpecSchema,
  ExamBlueprintSchema,
  ProctoringPolicySchema,
  QuestionOptionSchema,
  RetentionPolicyConfigSchema,
  RubricCriterionSchema,
  SebConfigTemplateSchema,
  SecurityPolicyConfigSchema,
} from './entities.js';
import {
  AnyRoleKeySchema,
  CustomRoleKeySchema,
  MembershipStatusSchema,
  OrgStatusSchema,
  PermissionGrantSchema,
  PlanTierSchema,
} from './roles.js';

// --- Auth & Profile ---
export const RegisterRequestSchema = z
  .object({
    email: z.string().email().max(320),
    password: z.string().min(12).max(128),
    display_name: z.string().min(1).max(120),
    org_invite_token: z.string().min(16).max(256).optional(),
  })
  .strict();
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z
  .object({
    email: z.string().email().max(320),
    password: z.string().min(1).max(128),
  })
  .strict();
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const MfaVerifyRequestSchema = z
  .object({
    challenge_token: z.string().min(16).max(512),
    code: z.string().min(6).max(32),
    method: z.enum(['totp', 'backup_code', 'webauthn']),
  })
  .strict();
export type MfaVerifyRequest = z.infer<typeof MfaVerifyRequestSchema>;

export const AuthSessionResponseSchema = z
  .object({
    user_id: UuidSchema,
    session_id: UuidSchema,
    mfa_required: z.boolean(),
    mfa_challenge_token: z.string().min(16).optional(),
    access_token: z.string().min(16).optional(),
    memberships: z.array(
      z
        .object({
          org_id: UuidSchema,
          org_slug: SlugSchema,
          role_key: AnyRoleKeySchema,
        })
        .strict(),
    ),
  })
  .strict();
export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export const InviteAcceptRequestSchema = z
  .object({
    token: z.string().min(16).max(256),
    display_name: z.string().min(1).max(120).optional(),
    password: z.string().min(12).max(128).optional(),
  })
  .strict();

export const PasswordForgotRequestSchema = z
  .object({
    email: z.string().email().max(320),
  })
  .strict();

export const PasswordResetRequestSchema = z
  .object({
    token: z.string().min(16).max(256),
    new_password: z.string().min(12).max(128),
  })
  .strict();

// --- Organizations & Members ---
export const CreateOrgRequestSchema = z
  .object({
    slug: SlugSchema,
    name: z.string().min(1).max(160),
    data_residency_region: z.string().min(2).max(32).default('EU'),
    plan_tier: PlanTierSchema.default('free'),
    admin_email: z.string().email().max(320),
  })
  .strict();
export type CreateOrgRequest = z.infer<typeof CreateOrgRequestSchema>;

export const UpdateOrgRequestSchema = z
  .object({
    name: z.string().min(1).max(160).optional(),
    status: OrgStatusSchema.optional(),
    branding: BrandingConfigSchema.optional(),
    security_policy: SecurityPolicyConfigSchema.partial().optional(),
    retention_policy: RetentionPolicyConfigSchema.partial().optional(),
  })
  .strict();
export type UpdateOrgRequest = z.infer<typeof UpdateOrgRequestSchema>;

export const OrgAssignableRoleKeySchema = AnyRoleKeySchema.refine(
  (val) => val !== 'PLATFORM_SUPER_ADMIN',
  'PLATFORM_SUPER_ADMIN cannot be assigned at organization scope',
);

export const InviteMembersRequestSchema = z
  .object({
    invitations: z
      .array(
        z
          .object({
            email: z.string().email().max(320),
            role_key: OrgAssignableRoleKeySchema,
          })
          .strict(),
      )
      .min(1)
      .max(500),
  })
  .strict();

export const UpdateMemberRoleRequestSchema = z
  .object({
    role_key: OrgAssignableRoleKeySchema.optional(),
    membership_status: MembershipStatusSchema.optional(),
  })
  .strict();

export const CreateCustomRoleRequestSchema = z
  .object({
    role_key: CustomRoleKeySchema,
    display_name: z.string().min(1).max(100),
    description: z.string().max(255).default(''),
    permissions: z.array(PermissionGrantSchema).min(1).max(200),
  })
  .strict();
export type CreateCustomRoleRequest = z.infer<typeof CreateCustomRoleRequestSchema>;

export const UpdateCustomRoleRequestSchema = z
  .object({
    display_name: z.string().min(1).max(100).optional(),
    description: z.string().max(255).optional(),
    permissions: z.array(PermissionGrantSchema).min(1).max(200).optional(),
  })
  .strict();
export type UpdateCustomRoleRequest = z.infer<typeof UpdateCustomRoleRequestSchema>;

export const CloneRoleRequestSchema = z
  .object({
    role_key: CustomRoleKeySchema,
    display_name: z.string().min(1).max(100),
    description: z.string().max(255).optional(),
  })
  .strict();
export type CloneRoleRequest = z.infer<typeof CloneRoleRequestSchema>;

// --- Question Bank ---
export const CreateCategoryRequestSchema = z
  .object({
    parent_category_id: UuidSchema.nullable().default(null),
    kind: z.enum(['category', 'subject', 'topic']),
    name: z.string().min(1).max(120),
    slug: SlugSchema,
    sort_order: z.number().int().nonnegative().default(0),
  })
  .strict();

export const CreateQuestionRequestSchema = z
  .object({
    primary_category_id: UuidSchema.nullable().default(null),
    question_type: QuestionTypeSchema,
    difficulty: DifficultySchema.default('medium'),
    title_summary: z.string().min(1).max(240),
    tag_slugs: z.array(SlugSchema).max(20).default([]),
    prompt_body: z.string().min(1).max(100000),
    prompt_file_id: UuidSchema.nullable().default(null),
    options: z.array(QuestionOptionSchema).max(26).default([]),
    answer_key: AnswerKeySchema.nullable().default(null),
    coding_spec: CodingSpecSchema.nullable().default(null),
    grading_rubric: z.array(RubricCriterionSchema).max(20).default([]),
  })
  .strict();
export type CreateQuestionRequest = z.infer<typeof CreateQuestionRequestSchema>;

export const UpdateQuestionRequestSchema = CreateQuestionRequestSchema.partial()
  .extend({
    status: QuestionStatusSchema.optional(),
  })
  .strict();

export const BulkCreateQuestionsRequestSchema = z
  .object({
    questions: z.array(CreateQuestionRequestSchema).min(1).max(500),
  })
  .strict();

export const PresignUploadRequestSchema = z
  .object({
    purpose: z.enum([
      'question_media',
      'answer_upload',
      'proctoring_snapshot',
      'org_logo',
    ]),
    filename: z.string().min(1).max(255),
    mime_type: z.string().min(1).max(128),
    byte_size: z.number().int().positive().max(52428800),
    sha256_digest: Sha256HexSchema,
  })
  .strict();

export const ConfirmUploadRequestSchema = z
  .object({
    sha256_digest: Sha256HexSchema,
  })
  .strict();

/**
 * Candidate-safe DTO: stripped of answer keys, rubrics, and hidden test cases (VETO-03).
 */
export const CandidateQuestionDTOSchema = z
  .object({
    assessment_question_id: UuidSchema,
    question_version_id: UuidSchema,
    question_type: QuestionTypeSchema,
    prompt_body: z.string().min(1),
    prompt_file_id: UuidSchema.nullable(),
    options: z.array(QuestionOptionSchema),
    marks: z.number().positive(),
    negative_marks: z.number().nonnegative(),
    allowed_languages: z.array(z.string()).optional(),
    starter_code: z.record(z.string(), z.string()).optional(),
    sample_test_cases: z
      .array(
        z
          .object({
            test_id: z.string().min(1),
            stdin: z.string(),
            expected_stdout: z.string(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
export type CandidateQuestionDTO = z.infer<typeof CandidateQuestionDTOSchema>;

// --- Assessments & Sections ---
export const CreateAssessmentRequestSchema = z
  .object({
    title: z.string().min(1).max(200),
    description: z.string().max(4000).default(''),
    scheduled_start_at_ms: TimestampMsSchema.nullable().default(null),
    scheduled_end_at_ms: TimestampMsSchema.nullable().default(null),
    duration_seconds: z.number().int().positive().max(86400),
    grace_period_seconds: z.number().int().min(0).max(300).default(60),
    max_attempts: z.number().int().positive().max(20).default(1),
    passing_score_percent: z.number().min(0).max(100).default(50),
    navigation_mode: NavigationModeSchema.default('free'),
    shuffle_questions: z.boolean().default(false),
    shuffle_options: z.boolean().default(false),
    seb_required: z.boolean().default(false),
    seb_validation_mode: SebValidationModeSchema.default('dynamic_ck'),
    seb_config_template: SebConfigTemplateSchema.nullable().default(null),
    proctoring_policy: ProctoringPolicySchema.optional(),
    result_release_mode: ResultReleaseModeSchema.default('manual_release'),
    blind_grading: z.boolean().default(true),
    require_proctoring_clearance: z.boolean().default(false),
  })
  .strict();
export type CreateAssessmentRequest = z.infer<typeof CreateAssessmentRequestSchema>;

export const UpdateAssessmentRequestSchema = CreateAssessmentRequestSchema.partial()
  .extend({
    lifecycle_state: AssessmentLifecycleStateSchema.optional(),
  })
  .strict();

export const CreateSectionRequestSchema = z
  .object({
    title: z.string().min(1).max(160),
    sort_order: z.number().int().nonnegative(),
    section_duration_seconds: z.number().int().positive().nullable().default(null),
    pick_random_count: z.number().int().positive().nullable().default(null),
    min_passing_percent: z.number().min(0).max(100).nullable().default(null),
  })
  .strict();

export const PutSectionItemsRequestSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            question_id: UuidSchema,
            sort_order: z.number().int().nonnegative(),
            marks_override: z.number().positive(),
            negative_marks_override: z.number().nonnegative().default(0),
            msq_mode: MsqPartialCreditModeSchema.default('all_or_nothing'),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export const CreateAssignmentRequestSchema = z
  .object({
    candidate_user_ids: z.array(UuidSchema).min(1).max(500),
    extra_time_seconds: z.number().int().nonnegative().default(0),
    extra_time_percent: z.number().min(0).max(300).default(0),
    max_attempts_override: z.number().int().positive().max(20).nullable().default(null),
  })
  .strict();

export const ErrataAdjustmentRequestSchema = z
  .object({
    assessment_question_id: UuidSchema,
    rule_type: ErrataRuleTypeSchema,
    additional_option_id: z.string().min(1).max(64).optional(),
    reason: z.string().min(5).max(1000),
  })
  .strict();
export type ErrataAdjustmentRequest = z.infer<typeof ErrataAdjustmentRequestSchema>;

// --- Exam Runtime ---
export const StartSessionRequestSchema = z
  .object({
    access_code: z.string().min(1).max(64).optional(),
  })
  .strict();

export const StartSessionResponseSchema = z
  .object({
    session_id: UuidSchema,
    attempt_number: z.number().int().positive(),
    started_at_ms: TimestampMsSchema,
    server_deadline_at_ms: TimestampMsSchema,
    grace_period_seconds: z.number().int().min(0).max(300),
    navigation_mode: NavigationModeSchema,
    blueprint: ExamBlueprintSchema,
    questions: z.array(CandidateQuestionDTOSchema),
    session_key_ram_only: z.string().min(32),
  })
  .strict();
export type StartSessionResponse = z.infer<typeof StartSessionResponseSchema>;

export const SyncAnswerItemSchema = z
  .object({
    assessment_question_id: UuidSchema,
    response_payload: AnswerResponsePayloadSchema,
    attachment_file_id: UuidSchema.nullable().default(null),
    is_flagged_for_review: z.boolean().default(false),
    time_spent_ms: z.number().int().nonnegative(),
  })
  .strict();

export const SyncProctorEventItemSchema = z
  .object({
    event_type: z.string().min(1).max(64),
    severity: ProctoringSeveritySchema,
    source: ProctoringSourceSchema,
    occurred_at_ms: TimestampMsSchema,
    metadata: z.record(z.string(), z.unknown()).default({}),
    evidence_file_id: UuidSchema.nullable().default(null),
  })
  .strict();

export const SyncSessionRequestSchema = z
  .object({
    client_seq: z.number().int().positive(),
    client_time_ms: TimestampMsSchema,
    answers: z.array(SyncAnswerItemSchema).max(200),
    proctoring_events: z.array(SyncProctorEventItemSchema).max(25).default([]),
  })
  .strict();
export type SyncSessionRequest = z.infer<typeof SyncSessionRequestSchema>;

export const InvigilatorCommandSchema = z
  .object({
    command_id: UuidSchema,
    type: z.enum(['WARNING', 'PAUSE', 'RESUME', 'TIME_EXTENSION', 'FORCE_TERMINATE']),
    message: z.string().max(1000).optional(),
    added_seconds: z.number().int().positive().optional(),
    issued_at_ms: TimestampMsSchema,
  })
  .strict();

export const SyncSessionResponseSchema = z
  .object({
    ack_seq: z.number().int().nonnegative(),
    server_now_ms: TimestampMsSchema,
    server_deadline_at_ms: TimestampMsSchema,
    pending_commands: z.array(InvigilatorCommandSchema),
  })
  .strict();

export const SubmitSessionRequestSchema = z
  .object({
    final_client_seq: z.number().int().nonnegative(),
    answers: z.array(SyncAnswerItemSchema).max(200).default([]),
  })
  .strict();

export const SubmitSessionResponseSchema = z
  .object({
    submission_id: UuidSchema,
    status: z.enum(['submitted_pending_grading', 'graded']),
    receipt_sha256: Sha256HexSchema,
    submitted_at_ms: TimestampMsSchema,
  })
  .strict();

export const CodeRunRequestSchema = z
  .object({
    assessment_question_id: UuidSchema,
    language: z.string().min(1).max(32),
    source_code: z.string().min(1).max(200000),
    custom_stdin: z.string().max(16384).optional(),
  })
  .strict();

export const CodeRunResponseSchema = z
  .object({
    run_id: UuidSchema,
    status: z.enum(['queued', 'running', 'completed', 'failed']),
    stdout: z.string().max(65536).optional(),
    stderr: z.string().max(65536).optional(),
    exit_code: z.number().int().optional(),
    duration_ms: z.number().int().nonnegative().optional(),
  })
  .strict();

// --- SEB & Proctoring ---
export const SebLaunchResponseSchema = z
  .object({
    config_token: z.string().min(16).max(256),
    sebs_uri: z.string().min(1),
    download_url: z.string().min(1),
    expires_at_ms: TimestampMsSchema,
  })
  .strict();

export const SebVerifyRequestSchema = z
  .object({
    ticket: z.string().min(16).max(256),
    nonce: z.string().min(16).max(128),
    page_url: z.string().url(),
    js_config_key_hash: Sha256HexSchema.optional(),
    js_browser_exam_key_hash: Sha256HexSchema.optional(),
    seb_version: z.string().min(1).max(64).optional(),
  })
  .strict();
export type SebVerifyRequest = z.infer<typeof SebVerifyRequestSchema>;

export const SebVerifyResponseSchema = z
  .object({
    verified: z.boolean(),
    session_id: UuidSchema,
    challenge_nonce: z.string().min(16).max(128),
  })
  .strict();

export const LiveDeltaResponseSchema = z
  .object({
    latest_seq: z.number().int().nonnegative(),
    sessions: z.array(
      z
        .object({
          session_id: UuidSchema,
          candidate_user_id: UuidSchema,
          session_state: z.string(),
          seb_verified: z.boolean(),
          last_heartbeat_at_ms: TimestampMsSchema,
          flag_count: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();

export const InvigilatorWarningRequestSchema = z
  .object({
    exam_session_id: UuidSchema,
    message: z.string().min(1).max(1000),
    pause_session: z.boolean().default(false),
  })
  .strict();

export const TimeExtensionRequestSchema = z
  .object({
    exam_session_id: UuidSchema,
    added_seconds: z.number().int().positive().max(14400),
    reason: z.string().min(3).max(500),
  })
  .strict();

export const AppealCreateRequestSchema = z
  .object({
    reason: z.string().min(10).max(4000),
    supporting_file_ids: z.array(UuidSchema).max(5).default([]),
  })
  .strict();

export const AppealResolveRequestSchema = z
  .object({
    verdict: z.enum(['cleared', 'flagged_confirmed', 'invalidated']),
    resolution_notes: z.string().min(5).max(4000),
  })
  .strict();

// --- Grading & Results ---
export const ManualScoreRequestSchema = z
  .object({
    assessment_question_id: UuidSchema,
    awarded_marks: z.number().nonnegative(),
    comment: z.string().max(2000).optional(),
  })
  .strict();

export const ScoreOverrideRequestSchema = z
  .object({
    assessment_question_id: UuidSchema,
    new_awarded_marks: z.number(),
    reason: z.string().min(5).max(1000),
  })
  .strict();

export const PublishResultsRequestSchema = z
  .object({
    submission_ids: z.array(UuidSchema).min(1).max(500).optional(),
    publish_all: z.boolean().default(false),
  })
  .strict();

export const ItemAnalysisResponseSchema = z
  .object({
    assessment_id: UuidSchema,
    sample_size: z.number().int().nonnegative(),
    insufficient_sample: z.boolean(),
    cronbach_alpha: z.number().nullable(),
    items: z.array(
      z
        .object({
          assessment_question_id: UuidSchema,
          difficulty_index: z.number(),
          difficulty_flag: z.enum(['too_hard', 'too_easy', 'ok']),
          kelley_discrimination: z.number(),
          discrimination_flag: z.enum(['low_discrimination', 'ok']),
          point_biserial: z.number(),
          correlation_flag: z.enum(['low_correlation', 'ok']),
        })
        .strict(),
    ),
  })
  .strict();

// --- Config & Integrations ---
export const SecurityFloorSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('min_number'),
      min: z.number(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('max_number'),
      max: z.number(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('boolean_true'),
      required_true: z.boolean(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('enum_rank'),
      ordered_values: z.array(z.string().min(1)).min(1),
      min_value: z.string().min(1),
    })
    .strict(),
]);
export type SecurityFloor = z.infer<typeof SecurityFloorSchema>;

export const ConfigEntrySchema = z
  .object({
    key: z.string().min(1).max(128),
    value: z.unknown(),
    override_policy: OverridePolicySchema,
    floor: SecurityFloorSchema.optional(),
  })
  .strict();
export type ConfigEntry = z.infer<typeof ConfigEntrySchema>;

export const UpdatePlatformConfigRequestSchema = z
  .object({
    entries: z.array(ConfigEntrySchema).min(1).max(100),
  })
  .strict();

export const UpdateOrgConfigRequestSchema = z
  .object({
    overrides: z.record(z.string(), z.unknown()),
  })
  .strict();

export const UpsertIntegrationRequestSchema = z
  .object({
    provider_key: z.string().min(1).max(64),
    is_enabled: z.boolean(),
    config_public: z.record(z.string(), z.unknown()),
    secret_payload: z.string().min(1).max(16384).optional(),
  })
  .strict();

/**
 * Write-only secret view (FIX-3C / VETO-06): never exposes decrypted secret.
 */
export const IntegrationPublicViewSchema = z
  .object({
    category: z.string().min(1),
    provider_key: z.string().min(1),
    is_enabled: z.boolean(),
    config_public: z.record(z.string(), z.unknown()),
    has_secret: z.boolean(),
    secret_hint: z.string().nullable(),
    key_version: z.number().int().nonnegative(),
    last_tested_at_ms: TimestampMsSchema.nullable(),
  })
  .strict();
export type IntegrationPublicView = z.infer<typeof IntegrationPublicViewSchema>;

export const OrgBrandingThemeInputSchema = z
  .object({
    brand_primary: HexColorSchema,
    brand_accent: HexColorSchema,
  })
  .strict();
export type OrgBrandingThemeInput = z.infer<typeof OrgBrandingThemeInputSchema>;
