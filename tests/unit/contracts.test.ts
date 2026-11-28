import { describe, expect, it } from 'vitest';
import {
  ACTION_TYPES,
  ActionTypeSchema,
  AnswerEntitySchema,
  AnswerKeySchema,
  AnswerResponsePayloadSchema,
  AnyRoleKeySchema,
  AppealCreateRequestSchema,
  AppealResolveRequestSchema,
  AssessmentEntitySchema,
  AssessmentLifecycleStateSchema,
  AssessmentQuestionEntitySchema,
  AssessmentSectionEntitySchema,
  AuditLogEntitySchema,
  AuthSessionResponseSchema,
  BlueprintSectionSchema,
  BrandingConfigSchema,
  BulkCreateQuestionsRequestSchema,
  CandidateAssignmentEntitySchema,
  CandidateQuestionDTOSchema,
  CloneRoleRequestSchema,
  CodeRunRequestSchema,
  CodeRunResponseSchema,
  CodingSpecSchema,
  CodingTestCaseSchema,
  ConfigEntrySchema,
  ConfirmUploadRequestSchema,
  CreateAssessmentRequestSchema,
  CreateAssignmentRequestSchema,
  CreateCategoryRequestSchema,
  CreateCustomRoleRequestSchema,
  CreateOrgRequestSchema,
  CreateQuestionRequestSchema,
  CreateSectionRequestSchema,
  CustomRoleKeySchema,
  DifficultySchema,
  ErrataAdjustmentRequestSchema,
  ErrataRuleTypeSchema,
  ExamBlueprintSchema,
  ExamSessionEntitySchema,
  FieldErrorSchema,
  FileAttachmentEntitySchema,
  HexColorSchema,
  IntegrationConfigurationEntitySchema,
  IntegrationPublicViewSchema,
  InviteAcceptRequestSchema,
  InviteMembersRequestSchema,
  InvigilatorCommandSchema,
  InvigilatorWarningRequestSchema,
  ItemAnalysisResponseSchema,
  ItemScoreEntrySchema,
  LiveDeltaResponseSchema,
  LoginRequestSchema,
  ManualScoreRequestSchema,
  MembershipStatusSchema,
  MfaVerifyRequestSchema,
  MsqPartialCreditModeSchema,
  NavigationModeSchema,
  NotificationEntitySchema,
  OrgAssignableRoleKeySchema,
  OrgBrandingThemeInputSchema,
  OrgStatusSchema,
  OrganizationEntitySchema,
  OrganizationMembershipEntitySchema,
  OverridePolicySchema,
  PROBLEM_JSON_CONTENT_TYPE,
  PaginationQuerySchema,
  PartialCreditRuleSchema,
  PasswordForgotRequestSchema,
  PasswordResetRequestSchema,
  PermissionEntitySchema,
  PermissionGrantSchema,
  PlanTierSchema,
  PresignUploadRequestSchema,
  ProblemDetailSchema,
  ProctoringActionSchema,
  ProctoringEventEntitySchema,
  ProctoringPolicyRuleSchema,
  ProctoringPolicySchema,
  ProctoringSeveritySchema,
  ProctoringSourceSchema,
  PublishResultsRequestSchema,
  PutSectionItemsRequestSchema,
  QuestionCategoryEntitySchema,
  QuestionEntitySchema,
  QuestionOptionSchema,
  QuestionStatusSchema,
  QuestionTagEntitySchema,
  QuestionTagMapEntitySchema,
  QuestionTypeSchema,
  QuestionVersionEntitySchema,
  RESOURCE_TYPES,
  ROLE_KEYS,
  RegisterRequestSchema,
  ResourceTypeSchema,
  ResultEntitySchema,
  ResultReleaseModeSchema,
  RetentionPolicyConfigSchema,
  RoleEntitySchema,
  RoleKeySchema,
  RolePermissionEntitySchema,
  RubricCriterionSchema,
  ScanStatusSchema,
  ScoreOverrideRequestSchema,
  SebConfigTemplateSchema,
  SebLaunchResponseSchema,
  SebSessionDataEntitySchema,
  SebUnsupportedOsPolicySchema,
  SebValidationModeSchema,
  SebVerifyRequestSchema,
  SebVerifyResponseSchema,
  SecurityFloorSchema,
  SecurityPolicyConfigSchema,
  Sha256HexSchema,
  ShortAnswerMatchRuleSchema,
  SlugSchema,
  StartSessionRequestSchema,
  StartSessionResponseSchema,
  SubmissionEntitySchema,
  SubmitSessionRequestSchema,
  SubmitSessionResponseSchema,
  SyncAnswerItemSchema,
  SyncProctorEventItemSchema,
  SyncSessionRequestSchema,
  SyncSessionResponseSchema,
  SystemRoleKeySchema,
  TimeExtensionRequestSchema,
  TimestampMsSchema,
  UpdateAssessmentRequestSchema,
  UpdateCustomRoleRequestSchema,
  UpdateMemberRoleRequestSchema,
  UpdateOrgConfigRequestSchema,
  UpdateOrgRequestSchema,
  UpdatePlatformConfigRequestSchema,
  UpdateQuestionRequestSchema,
  UpsertIntegrationRequestSchema,
  UserEntitySchema,
  UuidSchema,
  badRequestProblem,
  conflictProblem,
  createCursorPageSchema,
  createProblemDetail,
  forbiddenProblem,
  internalErrorProblem,
  notFoundProblem,
  tooManyRequestsProblem,
  unauthorizedProblem,
  unprocessableProblem,
} from '@quizsentinel/contracts';

const UUID_1 = '01957d10-1000-7000-8000-000000000001';
const UUID_2 = '01957d10-1000-7000-8000-000000000002';
const UUID_3 = '01957d10-1000-7000-8000-000000000003';
const SHA256_A = 'a'.repeat(64);
const SHA256_0 = '0'.repeat(64);
const TS = 1740000000000;

describe('contracts: roles and primitives', () => {
  it('validates role keys, resource types, and action types', () => {
    expect(ROLE_KEYS).toHaveLength(6);
    expect(RESOURCE_TYPES).toHaveLength(17);
    expect(ACTION_TYPES).toHaveLength(10);

    expect(RoleKeySchema.parse('ORG_ADMIN')).toBe('ORG_ADMIN');
    expect(SystemRoleKeySchema.parse('INVIGILATOR')).toBe('INVIGILATOR');
    expect(() => RoleKeySchema.parse('SUPER_USER')).toThrow();
    expect(CustomRoleKeySchema.parse('DEPT_PROCTOR')).toBe('DEPT_PROCTOR');
    expect(() => CustomRoleKeySchema.parse('ORG_ADMIN')).toThrow();
    expect(() => CustomRoleKeySchema.parse('bad-role')).toThrow();
    expect(AnyRoleKeySchema.parse('DEPT_PROCTOR')).toBe('DEPT_PROCTOR');
    expect(PermissionGrantSchema.parse({ resource: 'org_roles', action: 'manage' })).toEqual({
      resource: 'org_roles',
      action: 'manage',
    });

    expect(MembershipStatusSchema.parse('active')).toBe('active');
    expect(OrgStatusSchema.parse('active')).toBe('active');
    expect(PlanTierSchema.parse('enterprise')).toBe('enterprise');
    expect(ResourceTypeSchema.parse('assessment')).toBe('assessment');
    expect(ActionTypeSchema.parse('publish')).toBe('publish');
  });

  it('validates common primitive schemas and cursor page schema', () => {
    expect(UuidSchema.parse(UUID_1)).toBe(UUID_1);
    expect(() => UuidSchema.parse('not-a-uuid')).toThrow();

    expect(TimestampMsSchema.parse(0)).toBe(0);
    expect(() => TimestampMsSchema.parse(-1)).toThrow();

    expect(SlugSchema.parse('acme-university-2026')).toBe('acme-university-2026');
    expect(() => SlugSchema.parse('Bad_Slug')).toThrow();

    expect(Sha256HexSchema.parse(SHA256_A)).toBe(SHA256_A);
    expect(() => Sha256HexSchema.parse('xyz')).toThrow();

    expect(HexColorSchema.parse('#1A2B3C')).toBe('#1A2B3C');
    expect(() => HexColorSchema.parse('#FFF')).toThrow();

    expect(PaginationQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(PaginationQuerySchema.parse({ cursor: 'abc', limit: '25' })).toEqual({
      cursor: 'abc',
      limit: 25,
    });

    const pageSchema = createCursorPageSchema(UuidSchema);
    expect(
      pageSchema.parse({ items: [UUID_1], next_cursor: 'c1', has_more: true }),
    ).toEqual({ items: [UUID_1], next_cursor: 'c1', has_more: true });

    expect(QuestionTypeSchema.parse('mcq_single')).toBe('mcq_single');
    expect(DifficultySchema.parse('expert')).toBe('expert');
    expect(QuestionStatusSchema.parse('active')).toBe('active');
    expect(AssessmentLifecycleStateSchema.parse('published')).toBe('published');
    expect(NavigationModeSchema.parse('sequential')).toBe('sequential');
    expect(SebValidationModeSchema.parse('dynamic_ck')).toBe('dynamic_ck');
    expect(SebUnsupportedOsPolicySchema.parse('BLOCK_STRICT')).toBe('BLOCK_STRICT');
    expect(ResultReleaseModeSchema.parse('manual_release')).toBe('manual_release');
    expect(MsqPartialCreditModeSchema.parse('partial_with_penalty')).toBe('partial_with_penalty');
    expect(ErrataRuleTypeSchema.parse('void_question_full_credit')).toBe('void_question_full_credit');
    expect(ScanStatusSchema.parse('CLEAN')).toBe('CLEAN');
    expect(ProctoringActionSchema.parse('FLAG_FOR_REVIEW')).toBe('FLAG_FOR_REVIEW');
    expect(ProctoringSeveritySchema.parse('high')).toBe('high');
    expect(ProctoringSourceSchema.parse('seb')).toBe('seb');
    expect(OverridePolicySchema.parse('required')).toBe('required');
  });
});

describe('contracts: RFC 9457 Problem Details', () => {
  it('builds problem details with optional and default fields', () => {
    expect(PROBLEM_JSON_CONTENT_TYPE).toBe('application/problem+json');

    const minimal = createProblemDetail({
      status: 400,
      title: 'Bad Request',
      detail: 'Invalid field',
      code: 'INVALID_INPUT',
    });
    expect(minimal).toEqual({
      type: 'https://quizsentinel.dev/problems/invalid_input',
      title: 'Bad Request',
      status: 400,
      detail: 'Invalid field',
      code: 'INVALID_INPUT',
    });

    const full = createProblemDetail({
      status: 422,
      title: 'Unprocessable Entity',
      detail: 'Validation failed',
      code: 'VALIDATION_ERROR',
      type: 'https://quizsentinel.dev/custom',
      instance: '/api/v1/assessments',
      traceId: 'trace-123',
      errors: [{ field: 'title', message: 'Required', code: 'REQUIRED' }],
    });
    expect(ProblemDetailSchema.parse(full)).toEqual({
      type: 'https://quizsentinel.dev/custom',
      title: 'Unprocessable Entity',
      status: 422,
      detail: 'Validation failed',
      instance: '/api/v1/assessments',
      code: 'VALIDATION_ERROR',
      trace_id: 'trace-123',
      errors: [{ field: 'title', message: 'Required', code: 'REQUIRED' }],
    });

    expect(FieldErrorSchema.parse({ field: 'email', message: 'Invalid' })).toEqual({
      field: 'email',
      message: 'Invalid',
    });

    expect(badRequestProblem('bad').status).toBe(400);
    expect(badRequestProblem('bad', 'CUSTOM_BAD', [{ field: 'a', message: 'm' }], 't1').trace_id).toBe('t1');
    expect(unauthorizedProblem().status).toBe(401);
    expect(unauthorizedProblem('nope', 't2').detail).toBe('nope');
    expect(forbiddenProblem().status).toBe(403);
    expect(forbiddenProblem('denied', 't3').trace_id).toBe('t3');
    expect(notFoundProblem().status).toBe(404);
    expect(notFoundProblem('missing', 't4').detail).toBe('missing');
    expect(conflictProblem('dup').status).toBe(409);
    expect(conflictProblem('dup', 'DUP_KEY', 't5').code).toBe('DUP_KEY');
    expect(unprocessableProblem('bad entity').status).toBe(422);
    expect(unprocessableProblem('bad entity', 'CUSTOM_422', [], 't6').trace_id).toBe('t6');
    expect(tooManyRequestsProblem().status).toBe(429);
    expect(tooManyRequestsProblem('slow down', 't7').detail).toBe('slow down');
    expect(internalErrorProblem().status).toBe(500);
    expect(internalErrorProblem('boom', 't8').trace_id).toBe('t8');
  });
});

describe('contracts: entity schemas', () => {
  it('validates all 21 core entity schemas and nested value schemas', () => {
    const branding = BrandingConfigSchema.parse({ brand_primary: '#1E3A8A' });
    const secPolicy = SecurityPolicyConfigSchema.parse({});
    const retPolicy = RetentionPolicyConfigSchema.parse({});

    expect(
      OrganizationEntitySchema.parse({
        id: UUID_1,
        slug: 'acme-edu',
        name: 'Acme Edu',
        status: 'active',
        data_residency_region: 'EU',
        plan_tier: 'institution',
        dek_key_id: 'dek-1',
        branding_json: branding,
        security_policy_json: secPolicy,
        retention_policy_json: retPolicy,
        created_at_ms: TS,
        updated_at_ms: TS,
      }).slug,
    ).toBe('acme-edu');

    expect(
      UserEntitySchema.parse({
        id: UUID_2,
        external_auth_provider: null,
        external_auth_subject: null,
        email_encrypted: 'enc-email',
        email_hmac: SHA256_A,
        display_name_encrypted: 'enc-name',
        password_hash: 'argon2id$hash',
        mfa_enabled: true,
        mfa_secret_encrypted: 'enc-totp',
        user_dek_id: 'udek-1',
        session_epoch: 0,
        status: 'active',
        created_at_ms: TS,
        updated_at_ms: TS,
      }).mfa_enabled,
    ).toBe(true);

    expect(
      RoleEntitySchema.parse({
        id: UUID_1,
        org_id: null,
        role_key: 'ORG_ADMIN',
        display_name: 'Organization Admin',
        is_system_role: true,
        created_at_ms: TS,
      }).role_key,
    ).toBe('ORG_ADMIN');

    expect(
      PermissionEntitySchema.parse({
        id: UUID_1,
        resource: 'assessment',
        action: 'publish',
        description: 'Publish assessments',
      }).action,
    ).toBe('publish');

    expect(RolePermissionEntitySchema.parse({ role_id: UUID_1, permission_id: UUID_2 }).role_id).toBe(
      UUID_1,
    );

    expect(
      OrganizationMembershipEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        user_id: UUID_2,
        role_id: UUID_3,
        role_key: 'EXAM_CREATOR',
        membership_status: 'active',
        invite_token_hash: null,
        invite_expires_at_ms: null,
        external_org_ref: null,
        created_at_ms: TS,
        updated_at_ms: TS,
      }).role_key,
    ).toBe('EXAM_CREATOR');

    expect(
      QuestionEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        primary_category_id: null,
        question_type: 'coding',
        difficulty: 'hard',
        status: 'active',
        latest_version_id: UUID_2,
        latest_version_number: 1,
        title_summary: 'Two Sum',
        tag_slugs: ['arrays', 'hash-map'],
        created_by: UUID_3,
        created_at_ms: TS,
        updated_at_ms: TS,
      }).latest_version_number,
    ).toBe(1);

    const opt = QuestionOptionSchema.parse({ option_id: 'a', label_html: '<p>A</p>' });
    const shortRule = ShortAnswerMatchRuleSchema.parse({ mode: 'exact', accepted_values: ['42'] });
    const tc = CodingTestCaseSchema.parse({ test_id: 't1', stdin: '1 2', expected_stdout: '3' });
    const codingSpec = CodingSpecSchema.parse({
      allowed_languages: ['python'],
      starter_code: { python: 'def solve(): pass' },
      test_cases: [tc],
    });
    const rubric = RubricCriterionSchema.parse({
      criterion_id: 'c1',
      title: 'Clarity',
      max_points: 5,
    });
    expect(
      AnswerKeySchema.parse({
        correct_option_ids: ['a'],
        short_answer_rule: shortRule,
        expected_boolean: true,
      }).expected_boolean,
    ).toBe(true);

    expect(
      QuestionVersionEntitySchema.parse({
        id: UUID_2,
        org_id: UUID_1,
        question_id: UUID_1,
        version_number: 1,
        content_hash_sha256: SHA256_A,
        prompt_body: 'Solve it',
        prompt_file_id: null,
        options_json: [opt],
        answer_key_encrypted: 'enc-key',
        coding_spec_json: codingSpec,
        grading_rubric_json: [rubric],
        is_locked: false,
        created_by: UUID_3,
        created_at_ms: TS,
      }).version_number,
    ).toBe(1);

    expect(
      QuestionCategoryEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        parent_category_id: null,
        kind: 'subject',
        name: 'Algorithms',
        slug: 'algorithms',
        sort_order: 0,
        created_at_ms: TS,
      }).kind,
    ).toBe('subject');

    expect(
      QuestionTagEntitySchema.parse({ id: UUID_1, org_id: UUID_1, slug: 'dp', label: 'DP' }).slug,
    ).toBe('dp');

    expect(
      QuestionTagMapEntitySchema.parse({
        org_id: UUID_1,
        question_id: UUID_2,
        tag_id: UUID_3,
      }).tag_id,
    ).toBe(UUID_3);

    const proctoringPolicy = ProctoringPolicySchema.parse({
      enabled: true,
      rules: [
        ProctoringPolicyRuleSchema.parse({
          event_type: 'TAB_BLUR',
          threshold_count: 3,
          time_window_sec: 120,
          severity: 'medium',
          action: 'FLAG_FOR_REVIEW',
        }),
      ],
    });
    const sebTemplate = SebConfigTemplateSchema.parse({});

    expect(
      AssessmentEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        title: 'Midterm',
        lifecycle_state: 'draft',
        scheduled_start_at_ms: null,
        scheduled_end_at_ms: null,
        duration_seconds: 3600,
        passing_score_percent: 60,
        navigation_mode: 'free',
        seb_config_template_json: sebTemplate,
        seb_config_key_hash: SHA256_A,
        proctoring_policy_json: proctoringPolicy,
        result_release_mode: 'manual_release',
        created_by: UUID_2,
        created_at_ms: TS,
        updated_at_ms: TS,
      }).duration_seconds,
    ).toBe(3600);

    expect(
      AssessmentSectionEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        assessment_id: UUID_2,
        title: 'Section A',
        sort_order: 0,
        section_duration_seconds: null,
        pick_random_count: null,
        min_passing_percent: null,
      }).title,
    ).toBe('Section A');

    expect(
      AssessmentQuestionEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        assessment_id: UUID_2,
        section_id: UUID_3,
        question_id: UUID_1,
        question_version_id: UUID_2,
        sort_order: 0,
        marks_override: 5,
        partial_credit_rule_json: PartialCreditRuleSchema.parse({}),
      }).marks_override,
    ).toBe(5);

    expect(
      CandidateAssignmentEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        assessment_id: UUID_2,
        candidate_user_id: UUID_3,
        assignment_status: 'assigned',
        max_attempts_override: null,
        window_start_override_ms: null,
        window_end_override_ms: null,
        access_code_hash: null,
        created_at_ms: TS,
      }).assignment_status,
    ).toBe('assigned');

    const blueprint = ExamBlueprintSchema.parse({
      sections: [
        BlueprintSectionSchema.parse({
          section_id: UUID_1,
          assessment_question_ids: [UUID_2],
          option_orders: { [UUID_2]: ['a', 'b'] },
        }),
      ],
    });

    expect(
      ExamSessionEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        assessment_id: UUID_2,
        assignment_id: UUID_3,
        candidate_user_id: UUID_2,
        attempt_number: 1,
        randomization_seed: SHA256_A,
        blueprint_json: blueprint,
        session_state: 'active',
        seb_verified: true,
        started_at_ms: TS,
        server_deadline_at_ms: TS + 3600_000,
        last_heartbeat_at_ms: TS,
        last_client_seq: 1,
        client_ip_encrypted: null,
        version: 1,
        created_at_ms: TS,
        updated_at_ms: TS,
      }).session_state,
    ).toBe('active');

    const answerPayload = AnswerResponsePayloadSchema.parse({ selected_option_ids: ['a'] });
    expect(
      AnswerEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        exam_session_id: UUID_2,
        assessment_question_id: UUID_3,
        question_version_id: UUID_2,
        response_payload_json: answerPayload,
        attachment_file_id: null,
        is_flagged_for_review: false,
        client_seq: 1,
        time_spent_ms: 1500,
        saved_at_ms: TS,
      }).client_seq,
    ).toBe(1);

    expect(
      SubmissionEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        exam_session_id: UUID_2,
        assessment_id: UUID_3,
        candidate_user_id: UUID_2,
        idempotency_key: 'idem-1',
        submission_trigger: 'candidate_submit',
        grading_status: 'auto_graded',
        snapshot_file_id: null,
        snapshot_sha256: SHA256_A,
        submitted_at_ms: TS,
      }).grading_status,
    ).toBe('auto_graded');

    const itemScore = ItemScoreEntrySchema.parse({
      assessment_question_id: UUID_1,
      question_version_id: UUID_2,
      awarded_marks: 5,
      max_marks: 5,
      requires_manual_grading: false,
    });

    expect(
      ResultEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        submission_id: UUID_2,
        assessment_id: UUID_3,
        candidate_user_id: null,
        pseudonym_subject_hash: SHA256_A,
        raw_score: 5,
        max_possible_score: 5,
        percentage: 100,
        passed: true,
        item_scores_json: [itemScore],
        integrity_verdict: 'clear',
        is_published: false,
        scorecard_file_id: null,
        graded_at_ms: TS,
        published_at_ms: null,
      }).passed,
    ).toBe(true);

    expect(
      ProctoringEventEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        exam_session_id: UUID_2,
        assessment_id: UUID_3,
        event_type: 'TAB_BLUR',
        severity: 'low',
        source: 'browser',
        client_seq: 2,
        occurred_at_ms: TS,
        metadata_json: { hidden_ms: 400 },
        evidence_file_id: null,
        entry_hash: SHA256_A,
      }).event_type,
    ).toBe('TAB_BLUR');

    expect(
      SebSessionDataEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        exam_session_id: UUID_2,
        assessment_id: UUID_3,
        validation_mode: 'dynamic_ck',
        expected_config_key_hash: SHA256_A,
        expected_browser_exam_key_hash: null,
        challenge_nonce: 'nonce-1234567890abcdef',
        last_verified_url_hash: null,
        verification_status: 'verified',
        verified_at_ms: TS,
      }).verification_status,
    ).toBe('verified');

    expect(
      IntegrationConfigurationEntitySchema.parse({
        id: UUID_1,
        org_id: null,
        category: 'email',
        provider_key: 'ses',
        override_policy: 'optional',
        is_enabled: true,
        config_public_json: { region: 'us-east-1' },
        secrets_envelope_encrypted: null,
        secret_key_version: 1,
        last_tested_at_ms: null,
        updated_at_ms: TS,
      }).provider_key,
    ).toBe('ses');

    expect(
      AuditLogEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        actor_user_id: UUID_2,
        actor_role: 'ORG_ADMIN',
        action: 'ASSESSMENT_PUBLISHED',
        target_entity: 'assessment',
        target_id: UUID_3,
        correlation_id: 'corr-1',
        occurred_at_ms: TS,
        pii_payload_encrypted: null,
        prev_hash: SHA256_0,
        entry_hash: SHA256_A,
      }).prev_hash,
    ).toBe(SHA256_0);

    expect(
      NotificationEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        recipient_user_id: UUID_2,
        channel: 'email',
        template_key: 'exam_invite',
        payload_json: { assessmentTitle: 'Midterm' },
        delivery_status: 'queued',
        delivery_priority: 'high',
        provider_message_id: null,
        retry_count: 0,
        created_at_ms: TS,
      }).delivery_priority,
    ).toBe('high');

    expect(
      FileAttachmentEntitySchema.parse({
        id: UUID_1,
        org_id: UUID_1,
        uploader_user_id: UUID_2,
        purpose: 'answer_upload',
        storage_bucket: 'quizsentinel-local',
        object_key: 'orgs/1/file.pdf',
        mime_type: 'application/pdf',
        byte_size: 1024,
        sha256_digest: SHA256_A,
        scan_status: 'PENDING_SCAN',
        encryption_dek_id: null,
        retention_expires_at_ms: null,
        created_at_ms: TS,
      }).scan_status,
    ).toBe('PENDING_SCAN');
  });
});

describe('contracts: API payloads', () => {
  it('validates auth, org, question, assessment, runtime, seb, grading, and config payloads', () => {
    expect(
      RegisterRequestSchema.parse({
        email: 'alice@example.com',
        password: 'VeryStrongPassword123!',
        display_name: 'Alice',
      }).email,
    ).toBe('alice@example.com');

    expect(LoginRequestSchema.parse({ email: 'a@b.com', password: 'x' }).email).toBe('a@b.com');
    expect(
      MfaVerifyRequestSchema.parse({
        challenge_token: 'challenge-1234567890',
        code: '123456',
        method: 'totp',
      }).method,
    ).toBe('totp');
    expect(
      AuthSessionResponseSchema.parse({
        user_id: UUID_1,
        session_id: UUID_2,
        mfa_required: false,
        access_token: 'access-token-123456',
        memberships: [{ org_id: UUID_1, org_slug: 'acme', role_key: 'ORG_ADMIN' }],
      }).memberships,
    ).toHaveLength(1);
    expect(InviteAcceptRequestSchema.parse({ token: 'invite-token-123456' }).token).toBe(
      'invite-token-123456',
    );
    expect(PasswordForgotRequestSchema.parse({ email: 'a@b.com' }).email).toBe('a@b.com');
    expect(
      PasswordResetRequestSchema.parse({
        token: 'reset-token-123456',
        new_password: 'NewStrongPassword123!',
      }).token,
    ).toBe('reset-token-123456');

    expect(
      CreateOrgRequestSchema.parse({
        slug: 'acme-edu',
        name: 'Acme Edu',
        admin_email: 'admin@acme.edu',
      }).plan_tier,
    ).toBe('free');
    expect(UpdateOrgRequestSchema.parse({ name: 'Acme Updated' }).name).toBe('Acme Updated');
    expect(
      InviteMembersRequestSchema.parse({
        invitations: [{ email: 'bob@acme.edu', role_key: 'CANDIDATE' }],
      }).invitations,
    ).toHaveLength(1);
    expect(() =>
      InviteMembersRequestSchema.parse({
        invitations: [{ email: 'root@acme.edu', role_key: 'PLATFORM_SUPER_ADMIN' }],
      }),
    ).toThrow();
    expect(UpdateMemberRoleRequestSchema.parse({ membership_status: 'suspended' }).membership_status).toBe(
      'suspended',
    );
    expect(OrgAssignableRoleKeySchema.parse('DEPT_PROCTOR')).toBe('DEPT_PROCTOR');
    expect(() => OrgAssignableRoleKeySchema.parse('PLATFORM_SUPER_ADMIN')).toThrow();
    expect(
      CreateCustomRoleRequestSchema.parse({
        role_key: 'DEPT_PROCTOR',
        display_name: 'Department Proctor',
        permissions: [{ resource: 'proctoring_telemetry', action: 'read' }],
      }).description,
    ).toBe('');
    expect(
      UpdateCustomRoleRequestSchema.parse({
        display_name: 'Senior Proctor',
        description: 'Reads telemetry',
      }).display_name,
    ).toBe('Senior Proctor');
    expect(
      CloneRoleRequestSchema.parse({
        role_key: 'DEPT_GRADER',
        display_name: 'Department Grader',
      }).role_key,
    ).toBe('DEPT_GRADER');

    expect(
      CreateCategoryRequestSchema.parse({
        kind: 'category',
        name: 'CS',
        slug: 'cs',
      }).sort_order,
    ).toBe(0);
    const qReq = CreateQuestionRequestSchema.parse({
      question_type: 'mcq_single',
      title_summary: 'Capital of France',
      prompt_body: 'What is the capital of France?',
    });
    expect(qReq.difficulty).toBe('medium');
    expect(UpdateQuestionRequestSchema.parse({ status: 'archived' }).status).toBe('archived');
    expect(BulkCreateQuestionsRequestSchema.parse({ questions: [qReq] }).questions).toHaveLength(1);
    expect(
      PresignUploadRequestSchema.parse({
        purpose: 'question_media',
        filename: 'diagram.png',
        mime_type: 'image/png',
        byte_size: 2048,
        sha256_digest: SHA256_A,
      }).purpose,
    ).toBe('question_media');
    expect(ConfirmUploadRequestSchema.parse({ sha256_digest: SHA256_A }).sha256_digest).toBe(
      SHA256_A,
    );
    expect(
      CandidateQuestionDTOSchema.parse({
        assessment_question_id: UUID_1,
        question_version_id: UUID_2,
        question_type: 'mcq_single',
        prompt_body: 'Q?',
        prompt_file_id: null,
        options: [{ option_id: 'a', label_html: 'A' }],
        marks: 2,
        negative_marks: 0.5,
      }).marks,
    ).toBe(2);

    expect(
      CreateAssessmentRequestSchema.parse({ title: 'Final', duration_seconds: 1800 }).blind_grading,
    ).toBe(true);
    expect(
      UpdateAssessmentRequestSchema.parse({ lifecycle_state: 'published' }).lifecycle_state,
    ).toBe('published');
    expect(
      CreateSectionRequestSchema.parse({ title: 'Part 1', sort_order: 0 }).title,
    ).toBe('Part 1');
    expect(
      PutSectionItemsRequestSchema.parse({
        items: [{ question_id: UUID_1, sort_order: 0, marks_override: 2 }],
      }).items,
    ).toHaveLength(1);
    expect(
      CreateAssignmentRequestSchema.parse({ candidate_user_ids: [UUID_1] }).extra_time_seconds,
    ).toBe(0);
    expect(
      ErrataAdjustmentRequestSchema.parse({
        assessment_question_id: UUID_1,
        rule_type: 'void_question_full_credit',
        reason: 'Ambiguous wording in stem',
      }).rule_type,
    ).toBe('void_question_full_credit');

    expect(StartSessionRequestSchema.parse({ access_code: 'EXAM2026' }).access_code).toBe(
      'EXAM2026',
    );
    expect(
      StartSessionResponseSchema.parse({
        session_id: UUID_1,
        attempt_number: 1,
        started_at_ms: TS,
        server_deadline_at_ms: TS + 1000,
        grace_period_seconds: 60,
        navigation_mode: 'free',
        blueprint: { sections: [] },
        questions: [],
        session_key_ram_only: 'k'.repeat(32),
      }).attempt_number,
    ).toBe(1);

    const syncAnswer = SyncAnswerItemSchema.parse({
      assessment_question_id: UUID_1,
      response_payload: { selected_option_ids: ['a'] },
      time_spent_ms: 500,
    });
    const syncEvent = SyncProctorEventItemSchema.parse({
      event_type: 'FOCUS_LOST',
      severity: 'low',
      source: 'browser',
      occurred_at_ms: TS,
    });
    expect(
      SyncSessionRequestSchema.parse({
        client_seq: 1,
        client_time_ms: TS,
        answers: [syncAnswer],
        proctoring_events: [syncEvent],
      }).client_seq,
    ).toBe(1);
    expect(
      SyncSessionResponseSchema.parse({
        ack_seq: 1,
        server_now_ms: TS,
        server_deadline_at_ms: TS + 1000,
        pending_commands: [
          InvigilatorCommandSchema.parse({
            command_id: UUID_1,
            type: 'WARNING',
            message: 'Stay focused',
            issued_at_ms: TS,
          }),
        ],
      }).ack_seq,
    ).toBe(1);

    expect(SubmitSessionRequestSchema.parse({ final_client_seq: 3 }).answers).toEqual([]);
    expect(
      SubmitSessionResponseSchema.parse({
        submission_id: UUID_1,
        status: 'graded',
        receipt_sha256: SHA256_A,
        submitted_at_ms: TS,
      }).status,
    ).toBe('graded');

    expect(
      CodeRunRequestSchema.parse({
        assessment_question_id: UUID_1,
        language: 'python',
        source_code: 'print(1)',
      }).language,
    ).toBe('python');
    expect(
      CodeRunResponseSchema.parse({
        run_id: UUID_1,
        status: 'completed',
        stdout: '1\n',
        exit_code: 0,
        duration_ms: 15,
      }).exit_code,
    ).toBe(0);

    expect(
      SebLaunchResponseSchema.parse({
        config_token: 'tok-1234567890123456',
        sebs_uri: 'sebs://example.com/config',
        download_url: 'https://example.com/config.seb',
        expires_at_ms: TS,
      }).sebs_uri,
    ).toContain('sebs://');
    expect(
      SebVerifyRequestSchema.parse({
        ticket: 'ticket-1234567890',
        nonce: 'nonce-1234567890',
        page_url: 'https://example.com/exam',
        js_config_key_hash: SHA256_A,
      }).page_url,
    ).toBe('https://example.com/exam');
    expect(
      SebVerifyResponseSchema.parse({
        verified: true,
        session_id: UUID_1,
        challenge_nonce: 'nonce-1234567890',
      }).verified,
    ).toBe(true);

    expect(
      LiveDeltaResponseSchema.parse({
        latest_seq: 5,
        sessions: [
          {
            session_id: UUID_1,
            candidate_user_id: UUID_2,
            session_state: 'active',
            seb_verified: true,
            last_heartbeat_at_ms: TS,
            flag_count: 0,
          },
        ],
      }).latest_seq,
    ).toBe(5);

    expect(
      InvigilatorWarningRequestSchema.parse({
        exam_session_id: UUID_1,
        message: 'Check camera',
      }).pause_session,
    ).toBe(false);
    expect(
      TimeExtensionRequestSchema.parse({
        exam_session_id: UUID_1,
        added_seconds: 300,
        reason: 'Network interruption',
      }).added_seconds,
    ).toBe(300);
    expect(
      AppealCreateRequestSchema.parse({
        reason: 'Browser lost focus due to OS notification',
      }).supporting_file_ids,
    ).toEqual([]);
    expect(
      AppealResolveRequestSchema.parse({
        verdict: 'cleared',
        resolution_notes: 'Verified with invigilator log',
      }).verdict,
    ).toBe('cleared');

    expect(
      ManualScoreRequestSchema.parse({
        assessment_question_id: UUID_1,
        awarded_marks: 4,
      }).awarded_marks,
    ).toBe(4);
    expect(
      ScoreOverrideRequestSchema.parse({
        assessment_question_id: UUID_1,
        new_awarded_marks: 5,
        reason: 'Re-evaluated partial proof',
      }).new_awarded_marks,
    ).toBe(5);
    expect(PublishResultsRequestSchema.parse({ publish_all: true }).publish_all).toBe(true);
    expect(
      ItemAnalysisResponseSchema.parse({
        assessment_id: UUID_1,
        sample_size: 12,
        insufficient_sample: false,
        cronbach_alpha: 0.82,
        items: [
          {
            assessment_question_id: UUID_2,
            difficulty_index: 0.65,
            difficulty_flag: 'ok',
            kelley_discrimination: 0.4,
            discrimination_flag: 'ok',
            point_biserial: 0.52,
            correlation_flag: 'ok',
          },
        ],
      }).cronbach_alpha,
    ).toBe(0.82);

    expect(SecurityFloorSchema.parse({ kind: 'min_number', min: 12 }).kind).toBe('min_number');
    expect(SecurityFloorSchema.parse({ kind: 'max_number', max: 300 }).kind).toBe('max_number');
    expect(
      SecurityFloorSchema.parse({ kind: 'boolean_true', required_true: true }).kind,
    ).toBe('boolean_true');
    expect(
      SecurityFloorSchema.parse({
        kind: 'enum_rank',
        ordered_values: ['low', 'high'],
        min_value: 'high',
      }).kind,
    ).toBe('enum_rank');

    const cfgEntry = ConfigEntrySchema.parse({
      key: 'security.min_password_length',
      value: 14,
      override_policy: 'optional',
      floor: { kind: 'min_number', min: 12 },
    });
    expect(UpdatePlatformConfigRequestSchema.parse({ entries: [cfgEntry] }).entries).toHaveLength(1);
    expect(
      UpdateOrgConfigRequestSchema.parse({ overrides: { 'security.min_password_length': 16 } })
        .overrides,
    ).toHaveProperty('security.min_password_length');
    expect(
      UpsertIntegrationRequestSchema.parse({
        provider_key: 'ses',
        is_enabled: true,
        config_public: { from: 'noreply@acme.edu' },
        secret_payload: 'super-secret-api-key',
      }).is_enabled,
    ).toBe(true);
    expect(
      IntegrationPublicViewSchema.parse({
        category: 'email',
        provider_key: 'ses',
        is_enabled: true,
        config_public: { from: 'noreply@acme.edu' },
        has_secret: true,
        secret_hint: '****-key',
        key_version: 2,
        last_tested_at_ms: null,
      }).has_secret,
    ).toBe(true);
    expect(
      OrgBrandingThemeInputSchema.parse({
        brand_primary: '#1E3A8A',
        brand_accent: '#0F766E',
      }).brand_primary,
    ).toBe('#1E3A8A');
  });
});
