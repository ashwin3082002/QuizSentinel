import { PGlite } from '@electric-sql/pglite';
import {
  Argon2PasswordHasher,
  CodeExecutionAdapter,
  EnvelopeCryptoAdapter,
  InMemoryOrLocalObjectStorageAdapter,
  MailerAdapter,
  MalwareScannerAdapter,
  PortableAuthAdapter,
  RealtimeBusAdapter,
  TotpMfaProvider,
  UserDekRegistry,
  createPostgresAdapter,
  createPostgresRoleRepository,
  formatEnvelopeAad,
} from '@quizsentinel/adapters';
import { type ApiDeps, createApiApp } from '@quizsentinel/api';
import type {
  AssessmentEntity,
  AssessmentQuestionEntity,
  AssessmentSectionEntity,
  CandidateAssignmentEntity,
  OrganizationEntity,
  ProblemDetail,
  QuestionEntity,
  QuestionVersionEntity,
  RoleKey,
  UserEntity,
} from '@quizsentinel/contracts';
import {
  createTenantContext,
  generateUuidV7,
} from '@quizsentinel/domain';
import type { CodeExecutionPort, TenantContextView } from '@quizsentinel/ports';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const KEK_MATERIAL = new Uint8Array(32).fill(7);
const AUTH_SIGNING_KEY = new Uint8Array(32).fill(9);
const INTERNAL_SECRET = 'internal-secret-for-exam-runtime-tests-32b';

function makeOrg(id: string, slug: string, nowMs: number): OrganizationEntity {
  return {
    id,
    slug,
    name: `Org ${slug}`,
    status: 'active',
    data_residency_region: 'EU',
    plan_tier: 'enterprise',
    dek_key_id: 'kek-v1',
    branding_json: { brand_primary: '#1E40AF', sender_name: 'QuizSentinel' },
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
    created_at_ms: nowMs,
    updated_at_ms: nowMs,
  };
}

function makeUser(id: string, emailHmac: string, nowMs: number): UserEntity {
  return {
    id,
    external_auth_provider: null,
    external_auth_subject: null,
    email_encrypted: `enc:${id}`,
    email_hmac: emailHmac,
    display_name_encrypted: `name:${id}`,
    password_hash: 'hash',
    mfa_enabled: false,
    mfa_secret_encrypted: null,
    user_dek_id: null,
    session_epoch: 0,
    status: 'active',
    created_at_ms: nowMs,
    updated_at_ms: nowMs,
  };
}

async function reqJson<T>(
  app: ReturnType<typeof createApiApp>,
  method: string,
  path: string,
  token: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: T; headers: Headers }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...extraHeaders,
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await app.request(path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : null) as T,
    headers: res.headers,
  };
}

describe('Exam Runtime API Integration (/api/v1/candidate & /api/v1/sessions)', () => {
  let nowMs = Date.now();
  let pg: Awaited<ReturnType<typeof createPostgresAdapter>>;
  let rolesRepo: Awaited<ReturnType<typeof createPostgresRoleRepository>>;
  let cryptoAdapter: EnvelopeCryptoAdapter;
  let auth: PortableAuthAdapter;
  let deps: ApiDeps;
  let app: ReturnType<typeof createApiApp>;

  let codeRunnerBehavior: {
    mode: 'normal' | 'timeout_empty' | 'complete_empty';
  } = { mode: 'normal' };

  const orgId = generateUuidV7(nowMs + 1);
  const adminId = generateUuidV7(nowMs + 2);
  const cand1Id = generateUuidV7(nowMs + 3);
  const cand2Id = generateUuidV7(nowMs + 4);
  const candUnassignedId = generateUuidV7(nowMs + 5);

  let adminCtx: TenantContextView;
  let cand1Token: string;
  let cand2Token: string;
  let candUnassignedToken: string;

  // Questions & versions
  let qMcqId: string;
  let qMcqVerId: string;
  let qMsqId: string;
  let qMsqVerId: string;
  let qTfId: string;
  let qTfVerId: string;
  let qShortId: string;
  let qShortVerId: string;
  let qNoKeyId: string;
  let qNoKeyVerId: string;
  let qCodeId: string;
  let qCodeVerId: string;
  let qCodeHiddenOnlyId: string;
  let qCodeHiddenOnlyVerId: string;
  let qLongId: string;
  let qLongVerId: string;

  // Assessments
  let assessDraftId: string;
  let assessArchivedId: string;
  let assessRevokedId: string;
  let assessScheduledFutureId: string;
  let assessExpiredWindowId: string;
  let assessMaxedOutId: string;
  let assessSebFallbackId: string;
  let assessSebStrictId: string;
  let assessFreeObjId: string;
  let assessSeqId: string;
  let assessSecLockedId: string;
  let assessMixedAsyncId: string;

  // Helper to seed question + version
  async function seedQuestion(input: {
    type: QuestionEntity['question_type'];
    title: string;
    prompt: string;
    options?: QuestionVersionEntity['options_json'];
    answerKey?: Record<string, unknown> | null;
    codingSpec?: QuestionVersionEntity['coding_spec_json'];
  }): Promise<{ qId: string; verId: string }> {
    const qId = generateUuidV7(nowMs++);
    const verId = generateUuidV7(nowMs++);
    const encryptedKey = input.answerKey
      ? (
          await cryptoAdapter.encryptEnvelope(
            JSON.stringify(input.answerKey),
            formatEnvelopeAad(orgId, 'question_version', verId, 1),
          )
        ).ciphertext
      : null;
    await pg.questions.saveQuestionAndVersion(
      adminCtx,
      {
        id: qId,
        org_id: orgId,
        primary_category_id: null,
        question_type: input.type,
        difficulty: 'medium',
        status: 'active',
        latest_version_id: verId,
        latest_version_number: 1,
        title_summary: input.title,
        tag_slugs: ['runtime'],
        created_by: adminId,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
      },
      {
        id: verId,
        org_id: orgId,
        question_id: qId,
        version_number: 1,
        content_hash_sha256: cryptoAdapter.sha256Hex(`${qId}:${verId}`),
        prompt_body: input.prompt,
        prompt_file_id: null,
        options_json: input.options ?? [],
        answer_key_encrypted: encryptedKey,
        coding_spec_json: input.codingSpec ?? null,
        grading_rubric_json:
          input.type === 'long_answer'
            ? [{ criterion_id: 'c1', title: 'Clarity', max_points: 10 }]
            : [],
        is_locked: true,
        created_by: adminId,
        created_at_ms: nowMs,
      },
    );
    return { qId, verId };
  }

  async function seedAssessmentWithSections(opts: {
    title: string;
    state: AssessmentEntity['lifecycle_state'];
    navMode?: AssessmentEntity['navigation_mode'];
    shuffleQuestions?: boolean;
    shuffleOptions?: boolean;
    sebRequired?: boolean;
    sebTemplate?: AssessmentEntity['seb_config_template_json'];
    startMs?: number | null;
    endMs?: number | null;
    durationSec?: number;
    graceSec?: number;
    maxAttempts?: number;
    releaseMode?: AssessmentEntity['result_release_mode'];
    requireProctoringClearance?: boolean;
    sections: Array<{
      title: string;
      pickRandomCount?: number | null;
      items: Array<{ qId: string; verId: string; marks?: number; neg?: number }>;
    }>;
  }): Promise<{
    assessId: string;
    sectionIds: string[];
    aqIds: string[];
  }> {
    const assessId = generateUuidV7(nowMs++);
    await pg.assessments.save(adminCtx, {
      id: assessId,
      org_id: orgId,
      title: opts.title,
      description: `${opts.title} desc`,
      lifecycle_state: opts.state,
      scheduled_start_at_ms: opts.startMs ?? null,
      scheduled_end_at_ms: opts.endMs ?? null,
      duration_seconds: opts.durationSec ?? 1800,
      grace_period_seconds: opts.graceSec ?? 60,
      max_attempts: opts.maxAttempts ?? 3,
      passing_score_percent: 50,
      navigation_mode: opts.navMode ?? 'free',
      shuffle_questions: opts.shuffleQuestions ?? false,
      shuffle_options: opts.shuffleOptions ?? false,
      seb_required: opts.sebRequired ?? false,
      seb_validation_mode: 'dynamic_ck',
      seb_config_template_json: opts.sebTemplate ?? null,
      seb_config_key_hash: null,
      proctoring_policy_json: {
        enabled: true,
        webcam_snapshots_enabled: false,
        snapshot_interval_sec: 60,
        require_proctoring_clearance: opts.requireProctoringClearance ?? false,
        rules: [
          {
            event_type: 'TAB_BLUR',
            threshold_count: 2,
            time_window_sec: 120,
            severity: 'medium',
            action: 'CANDIDATE_WARNING',
          },
        ],
      },
      result_release_mode: opts.releaseMode ?? 'immediate_on_submit',
      blind_grading: true,
      require_proctoring_clearance: opts.requireProctoringClearance ?? false,
      created_by: adminId,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });

    const sectionIds: string[] = [];
    const aqIds: string[] = [];
    for (let sIdx = 0; sIdx < opts.sections.length; sIdx++) {
      const secSpec = opts.sections[sIdx]!;
      const secId = generateUuidV7(nowMs++);
      sectionIds.push(secId);
      const secEntity: AssessmentSectionEntity = {
        id: secId,
        org_id: orgId,
        assessment_id: assessId,
        title: secSpec.title,
        sort_order: sIdx,
        section_duration_seconds: null,
        pick_random_count: secSpec.pickRandomCount ?? null,
        min_passing_percent: null,
      };
      await pg.assessments.saveSection(adminCtx, secEntity);

      const items: AssessmentQuestionEntity[] = secSpec.items.map((item, iIdx) => {
        const aqId = generateUuidV7(nowMs++);
        aqIds.push(aqId);
        return {
          id: aqId,
          org_id: orgId,
          assessment_id: assessId,
          section_id: secId,
          question_id: item.qId,
          question_version_id: item.verId,
          sort_order: iIdx,
          marks_override: item.marks ?? 5,
          negative_marks_override: item.neg ?? 0,
          partial_credit_rule_json: { msq_mode: 'partial_without_penalty' },
        };
      });
      await pg.assessments.replaceSectionItems(adminCtx, assessId, secId, items);
    }
    return { assessId, sectionIds, aqIds };
  }

  async function assignCandidate(
    assessId: string,
    userId: string,
    overrides: Partial<CandidateAssignmentEntity> = {},
  ): Promise<void> {
    await pg.assignments.upsertMany(adminCtx, [
      {
        id: generateUuidV7(nowMs++),
        org_id: orgId,
        assessment_id: assessId,
        candidate_user_id: userId,
        assignment_status: 'assigned',
        extra_time_seconds: 0,
        extra_time_percent: 0,
        max_attempts_override: null,
        attempts_used: 0,
        window_start_override_ms: null,
        window_end_override_ms: null,
        access_code_hash: null,
        created_at_ms: nowMs,
        ...overrides,
      },
    ]);
  }

  async function issueUserToken(userId: string, roles: RoleKey[]): Promise<string> {
    return auth.issueAccessToken({
      sessionId: generateUuidV7(nowMs++),
      userId,
      activeOrgId: orgId,
      roles,
      sessionEpoch: 0,
      mfaVerified: true,
      expiresAtMs: Date.now() + 3_600_000,
    });
  }

  beforeAll(async () => {
    pg = await createPostgresAdapter(new PGlite());
    rolesRepo = await createPostgresRoleRepository(pg);
    cryptoAdapter = new EnvelopeCryptoAdapter(
      [{ keyId: 'kek-v1', keyVersion: 1, keyMaterial: KEK_MATERIAL }],
      'kek-v1',
    );
    auth = new PortableAuthAdapter(AUTH_SIGNING_KEY, pg.sessions);

    const localRunner = new CodeExecutionAdapter({
      mode: 'local',
      evaluator: async ({ stdin }) => ({
        stdout: stdin.trim() === '2 3' ? '5\n' : '0\n',
        stderr: '',
        exitCode: 0,
      }),
    });

    const codeRunner: CodeExecutionPort = {
      async executeBatch(req) {
        if (codeRunnerBehavior.mode === 'timeout_empty') {
          return { results: [], timedOut: true };
        }
        if (codeRunnerBehavior.mode === 'complete_empty') {
          return { results: [], timedOut: false };
        }
        return localRunner.executeBatch(req);
      },
    };

    deps = {
      pg,
      rolesRepo,
      auth,
      hasher: new Argon2PasswordHasher({ memoryKiB: 1024, iterations: 1, parallelism: 1 }),
      totp: new TotpMfaProvider(),
      crypto: cryptoAdapter,
      userDeks: new UserDekRegistry(cryptoAdapter),
      storage: new InMemoryOrLocalObjectStorageAdapter(),
      scanner: new MalwareScannerAdapter(),
      mailer: new MailerAdapter({ verifiedSenderDomains: ['quizsentinel.dev'] }),
      realtime: new RealtimeBusAdapter(),
      codeRunner,
      internalJobSecret: INTERNAL_SECRET,
      clock: () => nowMs,
    };
    app = createApiApp(deps);

    await pg.platformAdmin.createOrganization(makeOrg(orgId, 'runtime-org', nowMs));
    await pg.users.save(makeUser(adminId, cryptoAdapter.sha256Hex('admin@runtime.dev'), nowMs));
    await pg.users.save(makeUser(cand1Id, cryptoAdapter.sha256Hex('cand1@runtime.dev'), nowMs));
    await pg.users.save(makeUser(cand2Id, cryptoAdapter.sha256Hex('cand2@runtime.dev'), nowMs));
    await pg.users.save(
      makeUser(candUnassignedId, cryptoAdapter.sha256Hex('unassigned@runtime.dev'), nowMs),
    );

    adminCtx = createTenantContext({
      orgId,
      actorUserId: adminId,
      roles: ['ORG_ADMIN'],
      sessionId: generateUuidV7(nowMs++),
      sessionEpoch: 0,
      traceId: 'trace-setup',
    });

    const orgAdminRole = await rolesRepo.findByKey(adminCtx, 'ORG_ADMIN');
    const candRole = await rolesRepo.findByKey(adminCtx, 'CANDIDATE');
    for (const [uid, role] of [
      [adminId, orgAdminRole!],
      [cand1Id, candRole!],
      [cand2Id, candRole!],
      [candUnassignedId, candRole!],
    ] as const) {
      await pg.memberships.save(adminCtx, {
        id: generateUuidV7(nowMs++),
        org_id: orgId,
        user_id: uid,
        role_id: role.id,
        role_key: role.role_key,
        membership_status: 'active',
        invite_token_hash: null,
        invite_expires_at_ms: null,
        external_org_ref: null,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
      });
    }

    cand1Token = await issueUserToken(cand1Id, ['CANDIDATE']);
    cand2Token = await issueUserToken(cand2Id, ['CANDIDATE']);
    candUnassignedToken = await issueUserToken(candUnassignedId, ['CANDIDATE']);

    // Seed question bank items covering all types
    const mcq = await seedQuestion({
      type: 'mcq_single',
      title: 'MCQ Capital',
      prompt: 'Capital of France?',
      options: [
        { option_id: 'a', label_html: 'Paris' },
        { option_id: 'b', label_html: 'Lyon' },
        { option_id: 'c', label_html: 'Nice' },
      ],
      answerKey: { correct_option_ids: ['a'] },
    });
    qMcqId = mcq.qId;
    qMcqVerId = mcq.verId;

    const msq = await seedQuestion({
      type: 'msq_multi',
      title: 'MSQ Primes',
      prompt: 'Select primes',
      options: [
        { option_id: 'p1', label_html: '2' },
        { option_id: 'p2', label_html: '3' },
        { option_id: 'p3', label_html: '4' },
      ],
      answerKey: { correct_option_ids: ['p1', 'p2'] },
    });
    qMsqId = msq.qId;
    qMsqVerId = msq.verId;

    const tf = await seedQuestion({
      type: 'true_false',
      title: 'TF Sky',
      prompt: 'Sky is blue?',
      options: [],
      answerKey: { expected_boolean: true },
    });
    qTfId = tf.qId;
    qTfVerId = tf.verId;

    const sa = await seedQuestion({
      type: 'short_answer',
      title: 'Short Sum',
      prompt: '2+2=?',
      options: [],
      answerKey: {
        short_answer_rule: { mode: 'exact', accepted_values: ['4'] },
      },
    });
    qShortId = sa.qId;
    qShortVerId = sa.verId;

    const noKey = await seedQuestion({
      type: 'true_false',
      title: 'No Key TF',
      prompt: 'Unkeyed TF',
      options: [],
      answerKey: null,
    });
    qNoKeyId = noKey.qId;
    qNoKeyVerId = noKey.verId;

    const code = await seedQuestion({
      type: 'coding',
      title: 'Add Two',
      prompt: 'Add a + b',
      codingSpec: {
        allowed_languages: ['python'],
        starter_code: { python: 'print(input())' },
        cpu_limit_ms: 2000,
        wall_limit_ms: 5000,
        memory_limit_mb: 256,
        test_cases: [
          { test_id: 'pub1', stdin: '2 3', expected_stdout: '5', weight: 1, is_hidden: false },
          { test_id: 'hid1', stdin: '10 20', expected_stdout: '30', weight: 2, is_hidden: true },
        ],
      },
    });
    qCodeId = code.qId;
    qCodeVerId = code.verId;

    const codeHiddenOnly = await seedQuestion({
      type: 'coding',
      title: 'Hidden Only',
      prompt: 'Hidden tests only',
      codingSpec: {
        allowed_languages: ['python'],
        starter_code: { python: 'print(0)' },
        cpu_limit_ms: 2000,
        wall_limit_ms: 5000,
        memory_limit_mb: 256,
        test_cases: [
          { test_id: 'hid_only', stdin: '2 3', expected_stdout: '5', weight: 1, is_hidden: true },
        ],
      },
    });
    qCodeHiddenOnlyId = codeHiddenOnly.qId;
    qCodeHiddenOnlyVerId = codeHiddenOnly.verId;

    const longQ = await seedQuestion({
      type: 'long_answer',
      title: 'Essay',
      prompt: 'Explain zero trust.',
    });
    qLongId = longQ.qId;
    qLongVerId = longQ.verId;

    // Seed various assessments
    assessDraftId = (
      await seedAssessmentWithSections({
        title: 'Draft Exam',
        state: 'draft',
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessArchivedId = (
      await seedAssessmentWithSections({
        title: 'Archived Exam',
        state: 'archived',
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessRevokedId = (
      await seedAssessmentWithSections({
        title: 'Revoked Assignment Exam',
        state: 'active',
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessScheduledFutureId = (
      await seedAssessmentWithSections({
        title: 'Scheduled Future Exam',
        state: 'scheduled',
        startMs: nowMs + 60_000,
        endMs: nowMs + 600_000,
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessExpiredWindowId = (
      await seedAssessmentWithSections({
        title: 'Expired Window Exam',
        state: 'published',
        startMs: nowMs - 600_000,
        endMs: nowMs - 10_000,
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessMaxedOutId = (
      await seedAssessmentWithSections({
        title: 'Maxed Out Exam',
        state: 'active',
        maxAttempts: 1,
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessSebFallbackId = (
      await seedAssessmentWithSections({
        title: 'SEB Fallback Exam',
        state: 'published',
        sebRequired: true,
        sebTemplate: {
          allow_quit: false,
          allow_video_capture: false,
          allow_audio_capture: false,
          allowed_displays_max_number: 1,
          allow_display_builtin: true,
          enable_url_filter: true,
          url_filter_rules: [],
          unsupported_os_policy: 'FALLBACK_BROWSER_PROCTORED',
          allowed_bek_hashes: [],
        },
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessSebStrictId = (
      await seedAssessmentWithSections({
        title: 'SEB Strict Exam',
        state: 'active',
        sebRequired: true,
        sebTemplate: null,
        sections: [{ title: 'S1', items: [{ qId: qMcqId, verId: qMcqVerId }] }],
      })
    ).assessId;

    assessFreeObjId = (
      await seedAssessmentWithSections({
        title: 'Objective Free Exam',
        state: 'active',
        navMode: 'free',
        shuffleQuestions: true,
        shuffleOptions: true,
        releaseMode: 'immediate_on_submit',
        requireProctoringClearance: false,
        sections: [
          {
            title: 'Obj Section',
            pickRandomCount: 4,
            items: [
              { qId: qMcqId, verId: qMcqVerId, marks: 5 },
              { qId: qMsqId, verId: qMsqVerId, marks: 4 },
              { qId: qTfId, verId: qTfVerId, marks: 2 },
              { qId: qShortId, verId: qShortVerId, marks: 4 },
              { qId: qNoKeyId, verId: qNoKeyVerId, marks: 1 },
            ],
          },
        ],
      })
    ).assessId;

    assessSeqId = (
      await seedAssessmentWithSections({
        title: 'Sequential Exam',
        state: 'active',
        navMode: 'sequential',
        releaseMode: 'manual_release',
        requireProctoringClearance: true,
        sections: [
          {
            title: 'Seq S1',
            items: [
              { qId: qMcqId, verId: qMcqVerId },
              { qId: qTfId, verId: qTfVerId },
            ],
          },
          {
            title: 'Seq S2',
            items: [{ qId: qShortId, verId: qShortVerId }],
          },
        ],
      })
    ).assessId;

    assessSecLockedId = (
      await seedAssessmentWithSections({
        title: 'Section Locked Exam',
        state: 'active',
        navMode: 'section_locked',
        sections: [
          { title: 'Locked S1', items: [{ qId: qMcqId, verId: qMcqVerId }] },
          { title: 'Locked S2', items: [{ qId: qShortId, verId: qShortVerId }] },
        ],
      })
    ).assessId;

    assessMixedAsyncId = (
      await seedAssessmentWithSections({
        title: 'Mixed Coding & Long Exam',
        state: 'active',
        navMode: 'free',
        sections: [
          {
            title: 'Coding & Long',
            items: [
              { qId: qCodeId, verId: qCodeVerId, marks: 10 },
              { qId: qCodeHiddenOnlyId, verId: qCodeHiddenOnlyVerId, marks: 10 },
              { qId: qLongId, verId: qLongVerId, marks: 10 },
              { qId: qMcqId, verId: qMcqVerId, marks: 5 },
            ],
          },
        ],
      })
    ).assessId;

    // Assign cand1 to all relevant assessments
    await assignCandidate(assessDraftId, cand1Id);
    await assignCandidate(assessArchivedId, cand1Id);
    await assignCandidate(assessRevokedId, cand1Id, { assignment_status: 'revoked' });
    await assignCandidate(assessScheduledFutureId, cand1Id, {
      window_start_override_ms: nowMs + 30_000,
      window_end_override_ms: nowMs + 300_000,
    });
    await assignCandidate(assessExpiredWindowId, cand1Id);
    await assignCandidate(assessMaxedOutId, cand1Id, {
      max_attempts_override: 1,
      attempts_used: 1,
    });
    await assignCandidate(assessSebFallbackId, cand1Id);
    await assignCandidate(assessSebStrictId, cand1Id, {
      access_code_hash: cryptoAdapter.sha256Hex('SECRET-42'),
    });
    await assignCandidate(assessFreeObjId, cand1Id, {
      extra_time_seconds: 120,
      extra_time_percent: 10,
      max_attempts_override: 5,
    });
    await assignCandidate(assessSeqId, cand1Id);
    await assignCandidate(assessSecLockedId, cand1Id);
    await assignCandidate(assessMixedAsyncId, cand1Id);
    await assignCandidate(assessFreeObjId, cand2Id);
  });

  afterAll(async () => {
    await pg.pglite.close();
  });

  it('returns RFC 9457 404 ProblemDetail for unknown routes', async () => {
    const res = await reqJson<ProblemDetail>(app, 'GET', '/api/v1/unknown-route', cand1Token);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
    expect(res.headers.get('content-type')).toContain('application/problem+json');
  });

  it('lists assigned candidate assessments while filtering draft, archived, unassigned, and revoked', async () => {
    const res = await reqJson<{ items: Array<{ assessment_id: string }>; has_more: boolean }>(
      app,
      'GET',
      '/api/v1/candidate/assessments?limit=50',
      cand1Token,
    );
    expect(res.status).toBe(200);
    const ids = res.body.items.map((i) => i.assessment_id);
    expect(ids).not.toContain(assessDraftId);
    expect(ids).not.toContain(assessArchivedId);
    expect(ids).not.toContain(assessRevokedId);
    expect(ids).toContain(assessFreeObjId);
    expect(ids).toContain(assessSeqId);

    const emptyRes = await reqJson<{ items: unknown[] }>(
      app,
      'GET',
      '/api/v1/candidate/assessments?limit=50',
      candUnassignedToken,
    );
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body.items).toEqual([]);
  });

  it('evaluates preflight eligibility across missing, revoked, SEB OS policies, windows, and attempts', async () => {
    const missing = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${generateUuidV7(nowMs)}/preflight`,
      cand1Token,
    );
    expect(missing.status).toBe(404);

    const unassigned = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessFreeObjId}/preflight`,
      candUnassignedToken,
    );
    expect(unassigned.status).toBe(403);

    const revoked = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessRevokedId}/preflight`,
      cand1Token,
    );
    expect(revoked.status).toBe(403);

    const futureRes = await reqJson<{ eligible: boolean }>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessScheduledFutureId}/preflight`,
      cand1Token,
    );
    expect(futureRes.status).toBe(200);
    expect(futureRes.body.eligible).toBe(false);

    const expiredRes = await reqJson<{ eligible: boolean }>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessExpiredWindowId}/preflight`,
      cand1Token,
    );
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.body.eligible).toBe(false);

    const maxedRes = await reqJson<{ eligible: boolean; attempts_remaining: number }>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessMaxedOutId}/preflight`,
      cand1Token,
    );
    expect(maxedRes.status).toBe(200);
    expect(maxedRes.body.attempts_remaining).toBe(0);
    expect(maxedRes.body.eligible).toBe(false);

    const sebBlocked = await reqJson<{ eligible: boolean; os_policy: { allowed: boolean } }>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessSebStrictId}/preflight?os=linux`,
      cand1Token,
    );
    expect(sebBlocked.status).toBe(200);
    expect(sebBlocked.body.os_policy.allowed).toBe(false);
    expect(sebBlocked.body.eligible).toBe(false);

    const sebFallback = await reqJson<{ eligible: boolean; os_policy: { status: string } }>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessSebFallbackId}/preflight?os=linux`,
      cand1Token,
    );
    expect(sebFallback.status).toBe(200);
    expect(sebFallback.body.os_policy.status).toBe('bypassed_policy_override');
    expect(sebFallback.body.eligible).toBe(true);

    const okFree = await reqJson<{ eligible: boolean }>(
      app,
      'GET',
      `/api/v1/candidate/assessments/${assessFreeObjId}/preflight`,
      cand1Token,
    );
    expect(okFree.status).toBe(200);
    expect(okFree.body.eligible).toBe(true);
  });

  it('validates session start guards (not found, state, assignment, window, access code, max attempts, missing version)', async () => {
    const missing = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${generateUuidV7(nowMs)}/sessions`,
      cand1Token,
      {},
    );
    expect(missing.status).toBe(404);

    const draftErr = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessDraftId}/sessions`,
      cand1Token,
      {},
    );
    expect(draftErr.status).toBe(409);
    expect(draftErr.body.code).toBe('ASSESSMENT_NOT_OPEN');

    const unassigned = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessFreeObjId}/sessions`,
      candUnassignedToken,
      {},
    );
    expect(unassigned.status).toBe(403);

    const revoked = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessRevokedId}/sessions`,
      cand1Token,
      {},
    );
    expect(revoked.status).toBe(403);

    // Future window on published assessment
    await pg.assessments.save(adminCtx, {
      ...(await pg.assessments.findById(adminCtx, assessScheduledFutureId))!,
      lifecycle_state: 'published',
    });
    const tooEarly = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessScheduledFutureId}/sessions`,
      cand1Token,
      {},
    );
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body.code).toBe('ASSESSMENT_OUTSIDE_WINDOW');

    const tooLate = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessExpiredWindowId}/sessions`,
      cand1Token,
      {},
    );
    expect(tooLate.status).toBe(409);
    expect(tooLate.body.code).toBe('ASSESSMENT_OUTSIDE_WINDOW');

    const badCode = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSebStrictId}/sessions`,
      cand1Token,
      {},
    );
    expect(badCode.status).toBe(403);
    expect(badCode.body.code).toBe('INVALID_ACCESS_CODE');

    const maxedOut = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessMaxedOutId}/sessions`,
      cand1Token,
      {},
    );
    expect(maxedOut.status).toBe(409);
    expect(maxedOut.body.code).toBe('MAX_ATTEMPTS_EXCEEDED');

    // Simulate missing pinned version
    const verSpy = vi.spyOn(pg.questions, 'findVersionById').mockResolvedValueOnce(null);
    const missingVer = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessFreeObjId}/sessions`,
      cand1Token,
      {},
    );
    expect(missingVer.status).toBe(500);
    expect(missingVer.body.code).toBe('QUESTION_VERSION_MISSING');
    verSpy.mockRestore();

    // SEB-required session starts in 'created' state with seb_verified=false and withholds questions
    const sebStart = await reqJson<{
      session_id: string;
      questions: unknown[];
      blueprint: { sections: Array<{ section_id: string; assessment_question_ids: string[] }> };
    }>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSebStrictId}/sessions`,
      cand1Token,
      { access_code: 'SECRET-42' },
    );
    expect(sebStart.status).toBe(201);
    expect(sebStart.body.questions).toEqual([]);
    const sebSecId = sebStart.body.blueprint.sections[0]!.section_id;
    const sebAqId = sebStart.body.blueprint.sections[0]!.assessment_question_ids[0]!;

    // Unverified SEB session cannot load questions, sync, complete section, run code, or submit
    const blockedQ = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/sessions/${sebStart.body.session_id}/questions`,
      cand1Token,
    );
    expect(blockedQ.status).toBe(403);
    expect(blockedQ.body.code).toBe('SEB_VERIFICATION_REQUIRED');

    const blockedSync = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sebStart.body.session_id}/sync`,
      cand1Token,
      { client_seq: 1, client_time_ms: nowMs, answers: [], proctoring_events: [] },
    );
    expect(blockedSync.status).toBe(403);
    expect(blockedSync.body.code).toBe('SEB_VERIFICATION_REQUIRED');

    const blockedComplete = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sebStart.body.session_id}/sections/${sebSecId}/complete`,
      cand1Token,
      {},
    );
    expect(blockedComplete.status).toBe(403);
    expect(blockedComplete.body.code).toBe('SEB_VERIFICATION_REQUIRED');

    const blockedCodeRun = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sebStart.body.session_id}/code-runs`,
      cand1Token,
      { assessment_question_id: sebAqId, language: 'python', source_code: 'print(1)' },
    );
    expect(blockedCodeRun.status).toBe(403);
    expect(blockedCodeRun.body.code).toBe('SEB_VERIFICATION_REQUIRED');

    const blockedSubmit = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sebStart.body.session_id}/submit`,
      cand1Token,
      { final_client_seq: 1, answers: [] },
    );
    expect(blockedSubmit.status).toBe(403);
    expect(blockedSubmit.body.code).toBe('SEB_VERIFICATION_REQUIRED');

    // Once SEB-verified, GET /questions returns the candidate questions
    const sebStored = (await pg.examSessions.findById(adminCtx, sebStart.body.session_id))!;
    await pg.examSessions.saveWithCas(
      adminCtx,
      { ...sebStored, seb_verified: true, session_state: 'active', updated_at_ms: nowMs },
      sebStored.version,
    );
    const unblockedQ = await reqJson<{ questions: unknown[] }>(
      app,
      'GET',
      `/api/v1/sessions/${sebStart.body.session_id}/questions`,
      cand1Token,
    );
    expect(unblockedQ.status).toBe(200);
    expect(unblockedQ.body.questions).toHaveLength(1);
  });

  it('enforces session ownership, sequential & section_locked navigation, and option_orders fallback', async () => {
    const seqStart = await reqJson<{
      session_id: string;
      questions: Array<{ assessment_question_id: string }>;
    }>(app, 'POST', `/api/v1/candidate/assessments/${assessSeqId}/sessions`, cand1Token, {});
    expect(seqStart.status).toBe(201);
    const seqSessionId = seqStart.body.session_id;

    // Missing session & cross-candidate access
    const notFound = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/sessions/${generateUuidV7(nowMs)}`,
      cand1Token,
    );
    expect(notFound.status).toBe(404);

    const otherCand = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/sessions/${seqSessionId}`,
      cand2Token,
    );
    expect(otherCand.status).toBe(403);

    // Missing assessment branch in GET /sessions/:id and GET /questions
    const aSpy1 = vi.spyOn(pg.assessments, 'findById').mockResolvedValueOnce(null);
    const missingAssessSess = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/sessions/${seqSessionId}`,
      cand1Token,
    );
    expect(missingAssessSess.status).toBe(404);
    aSpy1.mockRestore();

    const aSpy2 = vi.spyOn(pg.assessments, 'findById').mockResolvedValueOnce(null);
    const missingAssessQ = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/sessions/${seqSessionId}/questions`,
      cand1Token,
    );
    expect(missingAssessQ.status).toBe(404);
    aSpy2.mockRestore();

    // Sequential cursor defaults to (0, 0) -> only 1 item returned
    const seqInit = await reqJson<{ questions: unknown[] }>(
      app,
      'GET',
      `/api/v1/sessions/${seqSessionId}/questions`,
      cand1Token,
    );
    expect(seqInit.status).toBe(200);
    expect(seqInit.body.questions).toHaveLength(1);

    // Advance item_index only (section_index omitted -> uses navCursor.sectionIndex)
    const seqStep1 = await reqJson<{ questions: unknown[] }>(
      app,
      'GET',
      `/api/v1/sessions/${seqSessionId}/questions?item_index=1`,
      cand1Token,
    );
    expect(seqStep1.status).toBe(200);
    expect(seqStep1.body.questions).toHaveLength(2);

    // Backward item rejected
    const seqBack = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/sessions/${seqSessionId}/questions?section_index=0&item_index=0`,
      cand1Token,
    );
    expect(seqBack.status).toBe(409);
    expect(seqBack.body.code).toBe('SEQUENTIAL_NAVIGATION_VIOLATION');

    // Advance section_index only (item_index omitted -> uses navCursor.itemIndex)
    const seqStep2 = await reqJson<{ questions: unknown[] }>(
      app,
      'GET',
      `/api/v1/sessions/${seqSessionId}/questions?section_index=1`,
      cand1Token,
    );
    expect(seqStep2.status).toBe(200);
    expect(seqStep2.body.questions).toHaveLength(3);

    // Section-locked mode
    const lockStart = await reqJson<{
      session_id: string;
      blueprint: { sections: Array<{ section_id: string; assessment_question_ids: string[] }> };
    }>(app, 'POST', `/api/v1/candidate/assessments/${assessSecLockedId}/sessions`, cand1Token, {});
    expect(lockStart.status).toBe(201);
    const lockSessionId = lockStart.body.session_id;
    const sec0Id = lockStart.body.blueprint.sections[0]!.section_id;
    const aq0Id = lockStart.body.blueprint.sections[0]!.assessment_question_ids[0]!;

    const badSecComplete = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${lockSessionId}/sections/${generateUuidV7(nowMs)}/complete`,
      cand1Token,
      {},
    );
    expect(badSecComplete.status).toBe(404);

    const secComplete = await reqJson<{ locked_section_indexes: number[] }>(
      app,
      'POST',
      `/api/v1/sessions/${lockSessionId}/sections/${sec0Id}/complete`,
      cand1Token,
      {},
    );
    expect(secComplete.status).toBe(200);
    expect(secComplete.body.locked_section_indexes).toEqual([0]);

    const lockedQuestions = await reqJson<{ questions: unknown[] }>(
      app,
      'GET',
      `/api/v1/sessions/${lockSessionId}/questions`,
      cand1Token,
    );
    expect(lockedQuestions.status).toBe(200);
    expect(lockedQuestions.body.questions).toHaveLength(1);

    const revisitLocked = await reqJson<ProblemDetail>(
      app,
      'GET',
      `/api/v1/sessions/${lockSessionId}/questions?section_index=0&item_index=0`,
      cand1Token,
    );
    expect(revisitLocked.status).toBe(409);
    expect(revisitLocked.body.code).toBe('SECTION_LOCKED');

    // Syncing answer in locked section returns 409 SECTION_LOCKED
    const lockedSync = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${lockSessionId}/sync`,
      cand1Token,
      {
        client_seq: 1,
        client_time_ms: nowMs,
        answers: [
          {
            assessment_question_id: aq0Id,
            response_payload: { selected_option_ids: ['a'] },
            time_spent_ms: 1000,
          },
        ],
        proctoring_events: [],
      },
    );
    expect(lockedSync.status).toBe(409);
    expect(lockedSync.body.code).toBe('SECTION_LOCKED');

    // Cover out-of-bounds locked section index fallback `sections[idx]?.section_id`
    await pg.cache.setJson(`qs:session:${lockSessionId}:locked_sections`, [99], 600);
    const okAfterResetLock = await reqJson<{ ack_seq: number }>(
      app,
      'POST',
      `/api/v1/sessions/${lockSessionId}/sync`,
      cand1Token,
      {
        client_seq: 1,
        client_time_ms: nowMs,
        answers: [
          {
            assessment_question_id: aq0Id,
            response_payload: { selected_option_ids: ['a'] },
            time_spent_ms: 1000,
          },
        ],
        proctoring_events: [],
      },
    );
    expect(okAfterResetLock.status).toBe(200);

    // Cover missing option_orders entry fallback `bpSec.option_orders[aqId] ?? []`
    const storedLockSess = (await pg.examSessions.findById(adminCtx, lockSessionId))!;
    const strippedBlueprint = {
      sections: storedLockSess.blueprint_json.sections.map((s) => ({
        ...s,
        option_orders: {},
      })),
    };
    await pg.withTenantTx(orgId, async (tx) => {
      await tx.query('UPDATE exam_sessions SET blueprint_json = $2::jsonb WHERE id = $1', [
        lockSessionId,
        JSON.stringify(strippedBlueprint),
      ]);
    });
    const fallbackOptRes = await reqJson<{ questions: Array<{ options: unknown[] }> }>(
      app,
      'GET',
      `/api/v1/sessions/${lockSessionId}/questions`,
      cand1Token,
    );
    expect(fallbackOptRes.status).toBe(200);
    expect(fallbackOptRes.body.questions[0]?.options).toEqual([]);
  });

  it('handles sync LWW, pending commands, proctoring hash-chaining, grace period, expiration, and inline objective submit', async () => {
    const startRes = await reqJson<{
      session_id: string;
      questions: Array<{ assessment_question_id: string; question_type: string; sample_test_cases?: unknown }>;
    }>(app, 'POST', `/api/v1/candidate/assessments/${assessFreeObjId}/sessions`, cand1Token, {});
    expect(startRes.status).toBe(201);
    const sessionId = startRes.body.session_id;

    // Zero answer keys / rubrics leaked
    for (const q of startRes.body.questions) {
      expect(q).not.toHaveProperty('answer_key');
      expect(q).not.toHaveProperty('grading_rubric');
    }

    // Seed a pending invigilator command in cache and verify drain
    await pg.cache.setJson(
      `qs:session:${sessionId}:commands`,
      [
        {
          command_id: generateUuidV7(nowMs),
          type: 'WARNING',
          message: 'Stay focused',
          issued_at_ms: nowMs,
        },
      ],
      3600,
    );

    const aqs = await pg.assessments.listAssessmentQuestions(adminCtx, assessFreeObjId);
    const mcqAq = aqs.find((a) => a.question_id === qMcqId)!;
    const msqAq = aqs.find((a) => a.question_id === qMsqId)!;
    const tfAq = aqs.find((a) => a.question_id === qTfId)!;
    const shortAq = aqs.find((a) => a.question_id === qShortId)!;

    // Build answers only for drawn items (pick_random_count=4 out of 5)
    const drawnIds = new Set(startRes.body.questions.map((q) => q.assessment_question_id));
    const answersPayload: Array<{
      assessment_question_id: string;
      response_payload: Record<string, unknown>;
      time_spent_ms: number;
    }> = [];
    if (drawnIds.has(mcqAq.id)) {
      answersPayload.push({
        assessment_question_id: mcqAq.id,
        response_payload: { selected_option_ids: ['a'] },
        time_spent_ms: 5000,
      });
    }
    if (drawnIds.has(msqAq.id)) {
      answersPayload.push({
        assessment_question_id: msqAq.id,
        response_payload: { selected_option_ids: ['p1', 'p2'] },
        time_spent_ms: 4000,
      });
    }
    if (drawnIds.has(tfAq.id)) {
      answersPayload.push({
        assessment_question_id: tfAq.id,
        response_payload: { boolean_value: true },
        time_spent_ms: 2000,
      });
    }
    if (drawnIds.has(shortAq.id)) {
      answersPayload.push({
        assessment_question_id: shortAq.id,
        response_payload: { text_response: '4' },
        time_spent_ms: 3000,
      });
    }

    // Invalid question id in answers -> 422
    const invalidAqSync = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/sync`,
      cand1Token,
      {
        client_seq: 1,
        client_time_ms: nowMs,
        answers: [
          {
            assessment_question_id: generateUuidV7(nowMs),
            response_payload: { text_response: 'x' },
            time_spent_ms: 100,
          },
        ],
        proctoring_events: [],
      },
    );
    expect(invalidAqSync.status).toBe(422);
    expect(invalidAqSync.body.code).toBe('INVALID_ASSESSMENT_QUESTION');

    // Sync 1 with answers + first proctoring event batch (genesis) + pending command drain
    const sync1 = await reqJson<{ ack_seq: number; pending_commands: Array<{ type: string }> }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/sync`,
      cand1Token,
      {
        client_seq: 2,
        client_time_ms: nowMs,
        answers: answersPayload,
        proctoring_events: [
          {
            event_type: 'TAB_BLUR',
            severity: 'medium',
            source: 'browser',
            occurred_at_ms: nowMs,
            metadata: { count: 1 },
          },
        ],
      },
    );
    expect(sync1.status).toBe(200);
    expect(sync1.body.ack_seq).toBe(2);
    expect(sync1.body.pending_commands).toHaveLength(1);

    // Stale sync (client_seq <= 2) returns ack_seq=2 without failing
    const staleSync = await reqJson<{ ack_seq: number }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/sync`,
      cand1Token,
      {
        client_seq: 2,
        client_time_ms: nowMs,
        answers: [],
        proctoring_events: [],
      },
    );
    expect(staleSync.status).toBe(200);
    expect(staleSync.body.ack_seq).toBe(2);

    // Sync 2 with second proctoring event batch (chaining on existingEvents.length > 0) and empty answers
    const sync2 = await reqJson<{ ack_seq: number }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/sync`,
      cand1Token,
      {
        client_seq: 3,
        client_time_ms: nowMs,
        answers: [],
        proctoring_events: [
          {
            event_type: 'TAB_BLUR',
            severity: 'medium',
            source: 'browser',
            occurred_at_ms: nowMs + 1000,
            metadata: { count: 2 },
          },
        ],
      },
    );
    expect(sync2.status).toBe(200);
    expect(sync2.body.ack_seq).toBe(3);

    // GET /sessions/:id shows answers & empty submission
    const sessDetail = await reqJson<{ answers: unknown[]; submission: unknown }>(
      app,
      'GET',
      `/api/v1/sessions/${sessionId}`,
      cand1Token,
    );
    expect(sessDetail.status).toBe(200);
    expect(sessDetail.body.submission).toBeNull();

    // Submit with final_client_seq > last_client_seq + Idempotency-Key -> inline auto_graded 200
    const submit1 = await reqJson<{ submission_id: string; status: string; receipt_sha256: string }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/submit`,
      cand1Token,
      {
        final_client_seq: 4,
        answers: answersPayload.slice(0, 1),
      },
      { 'Idempotency-Key': `submit-${sessionId}-1` },
    );
    expect(submit1.status).toBe(200);
    expect(submit1.body.status).toBe('graded');
    expect(submit1.body.receipt_sha256).toHaveLength(64);

    // Re-submit with DIFFERENT Idempotency-Key (and without header) to hit deduplicated === true -> 'graded'
    const submitDedup = await reqJson<{ submission_id: string; status: string }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/submit`,
      cand1Token,
      { final_client_seq: 4, answers: [] },
    );
    expect(submitDedup.status).toBe(200);
    expect(submitDedup.body.submission_id).toBe(submit1.body.submission_id);
    expect(submitDedup.body.status).toBe('graded');

    // Sync after submission -> 410 SESSION_CLOSED
    const closedSync = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/sync`,
      cand1Token,
      { client_seq: 5, client_time_ms: nowMs, answers: [], proctoring_events: [] },
    );
    expect(closedSync.status).toBe(410);
    expect(closedSync.body.code).toBe('SESSION_CLOSED');

    // Missing assignment spy on sync & submit
    const assignSpy1 = vi.spyOn(pg.assignments, 'findForCandidate').mockResolvedValueOnce(null);
    const noAssignSync = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/sync`,
      cand1Token,
      { client_seq: 5, client_time_ms: nowMs, answers: [], proctoring_events: [] },
    );
    expect(noAssignSync.status).toBe(404);
    assignSpy1.mockRestore();

    const assignSpy2 = vi.spyOn(pg.assignments, 'findForCandidate').mockResolvedValueOnce(null);
    const noAssignSubmit = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/submit`,
      cand1Token,
      { final_client_seq: 5, answers: [] },
    );
    expect(noAssignSubmit.status).toBe(404);
    assignSpy2.mockRestore();
  });

  it('handles code-runs (public, hidden-only, errors, timeouts) and async submission + deadline expiration', async () => {
    const startRes = await reqJson<{
      session_id: string;
      server_deadline_at_ms: number;
      questions: Array<{
        assessment_question_id: string;
        question_type: string;
        sample_test_cases?: Array<{ test_id: string }>;
      }>;
    }>(app, 'POST', `/api/v1/candidate/assessments/${assessMixedAsyncId}/sessions`, cand1Token, {});
    expect(startRes.status).toBe(201);
    const sessionId = startRes.body.session_id;

    const codeQ = startRes.body.questions.find((q) => q.sample_test_cases?.length === 1)!;
    const hiddenOnlyQ = startRes.body.questions.find(
      (q) => q.question_type === 'coding' && q.sample_test_cases?.length === 0,
    )!;
    const mcqQ = startRes.body.questions.find((q) => q.question_type === 'mcq_single')!;

    // 404 unknown assessment_question_id
    const badAqRun = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/code-runs`,
      cand1Token,
      {
        assessment_question_id: generateUuidV7(nowMs),
        language: 'python',
        source_code: 'print(5)',
      },
    );
    expect(badAqRun.status).toBe(404);

    // 422 non-coding question
    const nonCodeRun = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/code-runs`,
      cand1Token,
      {
        assessment_question_id: mcqQ.assessment_question_id,
        language: 'python',
        source_code: 'print(5)',
      },
    );
    expect(nonCodeRun.status).toBe(422);

    // Normal public test case run
    const runPublic = await reqJson<{ status: string; stdout: string; exit_code: number }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/code-runs`,
      cand1Token,
      {
        assessment_question_id: codeQ.assessment_question_id,
        language: 'python',
        source_code: 'print(5)',
        custom_stdin: '2 3',
      },
    );
    expect(runPublic.status).toBe(200);
    expect(runPublic.body.status).toBe('completed');
    expect(runPublic.body.stdout).toBe('5\n');

    // Hidden-only fallback + timeout_empty
    codeRunnerBehavior.mode = 'timeout_empty';
    const runTimeout = await reqJson<{ status: string; exit_code: number }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/code-runs`,
      cand1Token,
      {
        assessment_question_id: hiddenOnlyQ.assessment_question_id,
        language: 'python',
        source_code: 'while True: pass',
      },
    );
    expect(runTimeout.status).toBe(200);
    expect(runTimeout.body.status).toBe('failed');
    expect(runTimeout.body.exit_code).toBe(124);

    // complete_empty fallback
    codeRunnerBehavior.mode = 'complete_empty';
    const runCompleteEmpty = await reqJson<{ status: string; exit_code: number }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/code-runs`,
      cand1Token,
      {
        assessment_question_id: codeQ.assessment_question_id,
        language: 'python',
        source_code: 'print(0)',
      },
    );
    expect(runCompleteEmpty.status).toBe(200);
    expect(runCompleteEmpty.body.status).toBe('completed');
    expect(runCompleteEmpty.body.exit_code).toBe(0);
    codeRunnerBehavior.mode = 'normal';

    // Submit mixed coding + long_answer -> 202 submitted_pending_grading + enqueues worker job
    const asyncSubmit = await reqJson<{ submission_id: string; status: string }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/submit`,
      cand1Token,
      {
        final_client_seq: 1,
        answers: [
          {
            assessment_question_id: codeQ.assessment_question_id,
            response_payload: { code_language: 'python', code_source: 'print(5)' },
            time_spent_ms: 5000,
          },
        ],
      },
    );
    expect(asyncSubmit.status).toBe(202);
    expect(asyncSubmit.body.status).toBe('submitted_pending_grading');

    // Deduplicated re-submit while grading_status is 'pending' -> 200 submitted_pending_grading
    const asyncDedup = await reqJson<{ status: string }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/submit`,
      cand1Token,
      { final_client_seq: 2, answers: [] },
    );
    expect(asyncDedup.status).toBe(200);
    expect(asyncDedup.body.status).toBe('submitted_pending_grading');

    // Test sequential session with require_proctoring_clearance=true + deadline expiration
    const seqStart2 = await reqJson<{ session_id: string; server_deadline_at_ms: number }>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSeqId}/sessions`,
      cand1Token,
      {},
    );
    expect(seqStart2.status).toBe(201);
    const seq2Id = seqStart2.body.session_id;

    const savedClock = nowMs;
    nowMs = seqStart2.body.server_deadline_at_ms + 120_000;

    // Submit after deadline+grace -> 410 EXAM_DEADLINE_EXPIRED
    const expiredSubmit = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${seq2Id}/submit`,
      cand1Token,
      { final_client_seq: 1, answers: [] },
    );
    expect(expiredSubmit.status).toBe(410);
    expect(expiredSubmit.body.code).toBe('EXAM_DEADLINE_EXPIRED');

    // Sync after deadline+grace -> expires session + 410 EXAM_DEADLINE_EXPIRED
    const expiredSync = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${seq2Id}/sync`,
      cand1Token,
      { client_seq: 1, client_time_ms: nowMs, answers: [], proctoring_events: [] },
    );
    expect(expiredSync.status).toBe(410);
    expect(expiredSync.body.code).toBe('EXAM_DEADLINE_EXPIRED');
    nowMs = savedClock;

    // Start one more sequential session and submit cleanly to exercise require_proctoring_clearance=true + manual_release
    const seqStart3 = await reqJson<{ session_id: string }>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSeqId}/sessions`,
      cand1Token,
      {},
    );
    expect(seqStart3.status).toBe(201);
    const seq3Submit = await reqJson<{ status: string }>(
      app,
      'POST',
      `/api/v1/sessions/${seqStart3.body.session_id}/submit`,
      cand1Token,
      { final_client_seq: 1, answers: [] },
    );
    expect(seq3Submit.status).toBe(200);
    expect(seq3Submit.body.status).toBe('graded');
  });
});
