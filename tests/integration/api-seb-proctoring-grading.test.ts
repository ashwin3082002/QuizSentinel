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
  signServiceRequest,
} from '@quizsentinel/adapters';
import { type ApiDeps, createApiApp } from '@quizsentinel/api';
import type {
  AssessmentEntity,
  AssessmentQuestionEntity,
  ExamSessionEntity,
  OrganizationEntity,
  ProblemDetail,
  QuestionVersionEntity,
  ResultEntity,
  RoleKey,
  SubmissionEntity,
  UserEntity,
} from '@quizsentinel/contracts';
import {
  computeSebRequestHash,
  createTenantContext,
  generateUuidV7,
} from '@quizsentinel/domain';
import type { TenantContextView } from '@quizsentinel/ports';
import { type WorkerDeps, drainPendingJobs } from '@quizsentinel/worker';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const KEK_MATERIAL = new Uint8Array(32).fill(11);
const AUTH_SIGNING_KEY = new Uint8Array(32).fill(13);
const INTERNAL_SECRET = 'internal-secret-for-seb-grading-worker-32b';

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

function makeUser(
  id: string,
  emailHmac: string,
  nowMs: number,
  userDekId: string | null = null,
): UserEntity {
  return {
    id,
    external_auth_provider: null,
    external_auth_subject: null,
    email_encrypted: `enc:${id}`,
    email_hmac: emailHmac,
    display_name_encrypted: `name:${id}`,
    password_hash: 'argon2-hash',
    mfa_enabled: false,
    mfa_secret_encrypted: null,
    user_dek_id: userDekId,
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
  token: string | null,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: T; text: string; headers: Headers }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await app.request(path, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text && (res.headers.get('content-type') ?? '').includes('json')) {
    parsed = JSON.parse(text);
  }
  return {
    status: res.status,
    body: parsed as T,
    text,
    headers: res.headers,
  };
}

describe('SEB, Proctoring, Grading, Analytics & Worker Integration', () => {
  let nowMs = Date.now();
  let pg: Awaited<ReturnType<typeof createPostgresAdapter>>;
  let rolesRepo: Awaited<ReturnType<typeof createPostgresRoleRepository>>;
  let cryptoAdapter: EnvelopeCryptoAdapter;
  let userDeks: UserDekRegistry;
  let storage: InMemoryOrLocalObjectStorageAdapter;
  let scanner: MalwareScannerAdapter;
  let mailer: MailerAdapter;
  let realtime: RealtimeBusAdapter;
  let codeRunner: CodeExecutionAdapter;
  let auth: PortableAuthAdapter;
  let deps: ApiDeps;
  let app: ReturnType<typeof createApiApp>;

  const orgId = generateUuidV7(nowMs + 1);
  const adminId = generateUuidV7(nowMs + 2);
  const creatorId = generateUuidV7(nowMs + 3);
  const invigId = generateUuidV7(nowMs + 4);
  const graderOverrideOnlyId = generateUuidV7(nowMs + 5);
  const graderExecuteOnlyId = generateUuidV7(nowMs + 6);
  const cand1Id = generateUuidV7(nowMs + 7);
  const cand2Id = generateUuidV7(nowMs + 8);
  const eraseNoDekUserId = generateUuidV7(nowMs + 9);
  const bekKeyHex = 'a'.repeat(64);

  let adminCtx: TenantContextView;
  let adminToken: string;
  let creatorToken: string;
  let invigToken: string;
  let graderOverrideToken: string;
  let graderExecuteToken: string;
  let cand1Token: string;
  let cand2Token: string;

  let assessSebDynamicId: string;
  let assessSebStaticId: string;
  let assessGradingId: string;
  let assessPsychId: string;

  let qMcqId: string;
  let qMcqVerId: string;
  let qLong1Id: string;
  let qLong1VerId: string;
  let qLong2Id: string;
  let qLong2VerId: string;
  let qCodeId: string;
  let qCodeVerId: string;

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

  async function seedQuestion(
    type: 'mcq_single' | 'long_answer' | 'coding',
    title: string,
    answerKey: Record<string, unknown> | null,
    codingSpec: QuestionVersionEntity['coding_spec_json'] = null,
  ) {
    const qId = generateUuidV7(nowMs++);
    const verId = generateUuidV7(nowMs++);
    const enc = answerKey
      ? (
          await cryptoAdapter.encryptEnvelope(
            JSON.stringify(answerKey),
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
        question_type: type,
        difficulty: 'medium',
        status: 'active',
        latest_version_id: verId,
        latest_version_number: 1,
        title_summary: title,
        tag_slugs: ['tag'],
        created_by: creatorId,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
      },
      {
        id: verId,
        org_id: orgId,
        question_id: qId,
        version_number: 1,
        content_hash_sha256: cryptoAdapter.sha256Hex(`${qId}:${verId}`),
        prompt_body: `Prompt for ${title}`,
        prompt_file_id: null,
        options_json:
          type === 'mcq_single'
            ? [
                { option_id: 'a', label_html: 'A' },
                { option_id: 'b', label_html: 'B' },
                { option_id: 'c', label_html: 'C' },
              ]
            : [],
        answer_key_encrypted: enc,
        coding_spec_json: codingSpec,
        grading_rubric_json: [],
        is_locked: true,
        created_by: creatorId,
        created_at_ms: nowMs,
      },
    );
    return { qId, verId };
  }

  beforeAll(async () => {
    pg = await createPostgresAdapter(new PGlite());
    rolesRepo = await createPostgresRoleRepository(pg);
    cryptoAdapter = new EnvelopeCryptoAdapter(
      [{ keyId: 'kek-v1', keyVersion: 1, keyMaterial: KEK_MATERIAL }],
      'kek-v1',
    );
    userDeks = new UserDekRegistry(cryptoAdapter);
    storage = new InMemoryOrLocalObjectStorageAdapter();
    scanner = new MalwareScannerAdapter();
    mailer = new MailerAdapter({ verifiedSenderDomains: ['quizsentinel.dev'] });
    realtime = new RealtimeBusAdapter();
    codeRunner = new CodeExecutionAdapter({
      mode: 'local',
      evaluator: async ({ stdin }) => ({
        stdout: stdin === 'in1' ? 'out1' : 'wrong',
        stderr: '',
        exitCode: 0,
      }),
    });
    auth = new PortableAuthAdapter(AUTH_SIGNING_KEY, pg.sessions);

    deps = {
      pg,
      rolesRepo,
      auth,
      hasher: new Argon2PasswordHasher({ memoryKiB: 1024, iterations: 1, parallelism: 1 }),
      totp: new TotpMfaProvider(),
      crypto: cryptoAdapter,
      userDeks,
      storage,
      scanner,
      mailer,
      realtime,
      codeRunner,
      internalJobSecret: INTERNAL_SECRET,
      clock: () => nowMs,
    };
    app = createApiApp(deps);

    await pg.platformAdmin.createOrganization(makeOrg(orgId, 'seb-grading-org', nowMs));

    const { userDekId: cand2Dek } = await userDeks.createUserDek();
    await pg.users.save(makeUser(adminId, cryptoAdapter.sha256Hex('admin@sg.dev'), nowMs));
    await pg.users.save(makeUser(creatorId, cryptoAdapter.sha256Hex('creator@sg.dev'), nowMs));
    await pg.users.save(makeUser(invigId, cryptoAdapter.sha256Hex('invig@sg.dev'), nowMs));
    await pg.users.save(
      makeUser(graderOverrideOnlyId, cryptoAdapter.sha256Hex('g1@sg.dev'), nowMs),
    );
    await pg.users.save(
      makeUser(graderExecuteOnlyId, cryptoAdapter.sha256Hex('g2@sg.dev'), nowMs),
    );
    await pg.users.save(makeUser(cand1Id, cryptoAdapter.sha256Hex('cand1@sg.dev'), nowMs));
    await pg.users.save(
      makeUser(cand2Id, cryptoAdapter.sha256Hex('cand2@sg.dev'), nowMs, cand2Dek),
    );
    await pg.users.save(
      makeUser(eraseNoDekUserId, cryptoAdapter.sha256Hex('nodek@sg.dev'), nowMs, null),
    );

    adminCtx = createTenantContext({
      orgId,
      actorUserId: adminId,
      roles: ['ORG_ADMIN'],
      sessionId: generateUuidV7(nowMs++),
      sessionEpoch: 0,
      traceId: 'trace-sg-setup',
    });

    const orgAdminRole = (await rolesRepo.findByKey(adminCtx, 'ORG_ADMIN'))!;
    const creatorRole = (await rolesRepo.findByKey(adminCtx, 'EXAM_CREATOR'))!;
    const invigRole = (await rolesRepo.findByKey(adminCtx, 'INVIGILATOR'))!;
    const candRole = (await rolesRepo.findByKey(adminCtx, 'CANDIDATE'))!;

    const customOverrideRole = await rolesRepo.createCustomRole(adminCtx, {
      id: generateUuidV7(nowMs++),
      org_id: orgId,
      role_key: 'GRADER_OVERRIDE_ONLY',
      display_name: 'Override Only',
      description: 'Override only',
      is_system_role: false,
      permissions: [{ resource: 'manual_grading', action: 'override' }],
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });
    const customExecuteRole = await rolesRepo.createCustomRole(adminCtx, {
      id: generateUuidV7(nowMs++),
      org_id: orgId,
      role_key: 'GRADER_EXECUTE_ONLY',
      display_name: 'Execute Only',
      description: 'Execute only',
      is_system_role: false,
      permissions: [{ resource: 'manual_grading', action: 'execute' }],
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });

    for (const [uid, role] of [
      [adminId, orgAdminRole],
      [creatorId, creatorRole],
      [invigId, invigRole],
      [graderOverrideOnlyId, customOverrideRole],
      [graderExecuteOnlyId, customExecuteRole],
      [cand1Id, candRole],
      [cand2Id, candRole],
      [eraseNoDekUserId, candRole],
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

    adminToken = await issueUserToken(adminId, ['ORG_ADMIN']);
    creatorToken = await issueUserToken(creatorId, ['EXAM_CREATOR']);
    invigToken = await issueUserToken(invigId, ['INVIGILATOR']);
    graderOverrideToken = await issueUserToken(graderOverrideOnlyId, ['CANDIDATE']);
    graderExecuteToken = await issueUserToken(graderExecuteOnlyId, ['CANDIDATE']);
    cand1Token = await issueUserToken(cand1Id, ['CANDIDATE']);
    cand2Token = await issueUserToken(cand2Id, ['CANDIDATE']);

    const mcq = await seedQuestion('mcq_single', 'MCQ1', { correct_option_ids: ['a'] });
    qMcqId = mcq.qId;
    qMcqVerId = mcq.verId;
    const l1 = await seedQuestion('long_answer', 'Long1', null);
    qLong1Id = l1.qId;
    qLong1VerId = l1.verId;
    const l2 = await seedQuestion('long_answer', 'Long2', null);
    qLong2Id = l2.qId;
    qLong2VerId = l2.verId;
    const cq = await seedQuestion('coding', 'Code1', null, {
      allowed_languages: ['python'],
      starter_code: { python: 'pass' },
      cpu_limit_ms: 2000,
      wall_limit_ms: 5000,
      memory_limit_mb: 256,
      test_cases: [
        { test_id: 'tc1', stdin: 'in1', expected_stdout: 'out1', weight: 1, is_hidden: false },
        { test_id: 'tc2', stdin: 'in2', expected_stdout: 'out2', weight: 1, is_hidden: true },
      ],
    });
    qCodeId = cq.qId;
    qCodeVerId = cq.verId;

    // Helper to save assessment
    const makeAssess = async (
      overrides: Partial<AssessmentEntity>,
      items: Array<{ qId: string; verId: string; marks: number }>,
    ) => {
      const aId = generateUuidV7(nowMs++);
      const secId = generateUuidV7(nowMs++);
      await pg.assessments.save(adminCtx, {
        id: aId,
        org_id: orgId,
        title: overrides.title ?? 'Assessment',
        description: '',
        lifecycle_state: 'active',
        scheduled_start_at_ms: null,
        scheduled_end_at_ms: null,
        duration_seconds: 3600,
        grace_period_seconds: 60,
        max_attempts: 3,
        passing_score_percent: 50,
        navigation_mode: 'free',
        shuffle_questions: false,
        shuffle_options: false,
        seb_required: false,
        seb_validation_mode: 'dynamic_ck',
        seb_config_template_json: null,
        seb_config_key_hash: null,
        proctoring_policy_json: {
          enabled: true,
          webcam_snapshots_enabled: false,
          snapshot_interval_sec: 60,
          require_proctoring_clearance: false,
          rules: [
            {
              event_type: 'FOCUS_LOST',
              threshold_count: 2,
              time_window_sec: 120,
              severity: 'high',
              action: 'PAUSE_FOR_PROCTOR_UNLOCK',
            },
          ],
        },
        result_release_mode: 'manual_release',
        blind_grading: true,
        require_proctoring_clearance: false,
        created_by: creatorId,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
        ...overrides,
      });
      await pg.assessments.saveSection(adminCtx, {
        id: secId,
        org_id: orgId,
        assessment_id: aId,
        title: 'Main',
        sort_order: 0,
        section_duration_seconds: null,
        pick_random_count: null,
        min_passing_percent: null,
      });
      const aqEntities: AssessmentQuestionEntity[] = items.map((it, idx) => ({
        id: generateUuidV7(nowMs++),
        org_id: orgId,
        assessment_id: aId,
        section_id: secId,
        question_id: it.qId,
        question_version_id: it.verId,
        sort_order: idx,
        marks_override: it.marks,
        negative_marks_override: 0,
        partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
      }));
      await pg.assessments.replaceSectionItems(adminCtx, aId, secId, aqEntities);
      for (const uid of [cand1Id, cand2Id]) {
        await pg.assignments.upsertMany(adminCtx, [
          {
            id: generateUuidV7(nowMs++),
            org_id: orgId,
            assessment_id: aId,
            candidate_user_id: uid,
            assignment_status: 'assigned',
            extra_time_seconds: 0,
            extra_time_percent: 0,
            max_attempts_override: null,
            attempts_used: 0,
            window_start_override_ms: null,
            window_end_override_ms: null,
            access_code_hash: null,
            created_at_ms: nowMs,
          },
        ]);
      }
      return { aId, aqEntities };
    };

    assessSebDynamicId = (
      await makeAssess(
        { title: 'SEB Dynamic', seb_required: true, seb_validation_mode: 'dynamic_ck' },
        [{ qId: qMcqId, verId: qMcqVerId, marks: 10 }],
      )
    ).aId;

    assessSebStaticId = (
      await makeAssess(
        {
          title: 'SEB Static',
          seb_required: true,
          seb_validation_mode: 'static_ck_bek',
          seb_config_template_json: {
            allow_quit: false,
            allow_video_capture: false,
            allow_audio_capture: false,
            allowed_displays_max_number: 1,
            allow_display_builtin: true,
            enable_url_filter: true,
            url_filter_rules: [],
            unsupported_os_policy: 'BLOCK_STRICT',
            allowed_bek_hashes: [bekKeyHex],
          },
        },
        [{ qId: qMcqId, verId: qMcqVerId, marks: 10 }],
      )
    ).aId;

    assessGradingId = (
      await makeAssess(
        { title: 'Grading Assessment', blind_grading: true },
        [
          { qId: qMcqId, verId: qMcqVerId, marks: 10 },
          { qId: qLong1Id, verId: qLong1VerId, marks: 10 },
          { qId: qLong2Id, verId: qLong2VerId, marks: 10 },
        ],
      )
    ).aId;

    assessPsychId = (
      await makeAssess(
        { title: 'Psychometrics Assessment', blind_grading: false },
        [
          { qId: qMcqId, verId: qMcqVerId, marks: 10 },
          { qId: qLong1Id, verId: qLong1VerId, marks: 10 },
        ],
      )
    ).aId;
  });

  afterAll(async () => {
    await pg.pglite.close();
  });

  it('covers SEB launch, atomic single-use .seb XML download, and dynamic_ck / static_ck_bek verification', async () => {
    // 404 & 403 on seb-launch
    const missingAssess = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${generateUuidV7(nowMs)}/seb-launch`,
      cand1Token,
      {},
    );
    expect(missingAssess.status).toBe(404);

    // Revoke cand2 temporarily on assessSebDynamicId
    const cand2Assign = (await pg.assignments.findForCandidate(adminCtx, assessSebDynamicId, cand2Id))!;
    await pg.assignments.upsertMany(adminCtx, [{ ...cand2Assign, assignment_status: 'revoked' }]);
    const revokedLaunch = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSebDynamicId}/seb-launch`,
      cand2Token,
      {},
    );
    expect(revokedLaunch.status).toBe(403);
    await pg.assignments.upsertMany(adminCtx, [{ ...cand2Assign, assignment_status: 'assigned' }]);

    // Launch dynamic_ck (uses DEFAULT_SEB_TEMPLATE because template is null)
    const launchDyn = await reqJson<{
      config_token: string;
      sebs_uri: string;
      download_url: string;
    }>(app, 'POST', `/api/v1/candidate/assessments/${assessSebDynamicId}/seb-launch`, cand1Token, {});
    expect(launchDyn.status).toBe(201);
    expect(launchDyn.body.sebs_uri).toContain('sebs://');

    // Public single-use .seb XML download
    const xmlRes1 = await reqJson<unknown>(app, 'GET', launchDyn.body.download_url, null);
    expect(xmlRes1.status).toBe(200);
    expect(xmlRes1.headers.get('content-type')).toBe('application/seb');
    expect(xmlRes1.headers.get('cache-control')).toBe('no-store');
    expect(xmlRes1.headers.get('referrer-policy')).toBe('no-referrer');
    expect(xmlRes1.text).toContain('<plist version="1.0">');

    // Extract ticket & nonce from startURL in plist
    const ticketMatch = /ticket=([^&<]+)/.exec(xmlRes1.text);
    const nonceMatch = /nonce=([^&<]+)/.exec(xmlRes1.text);
    const ticket = decodeURIComponent(ticketMatch![1]!);
    const nonce = decodeURIComponent(nonceMatch![1]!);

    // Second fetch fails (single-use consumed)
    const xmlRes2 = await reqJson<ProblemDetail>(app, 'GET', launchDyn.body.download_url, null);
    expect(xmlRes2.status).toBe(404);
    expect(xmlRes2.body.code).toBe('SEB_CONFIG_TOKEN_INVALID');

    // Start SEB session
    const sessStart = await reqJson<{ session_id: string }>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSebDynamicId}/sessions`,
      cand1Token,
      {},
    );
    expect(sessStart.status).toBe(201);
    const sessionId = sessStart.body.session_id;

    // Verify failure modes: missing session, wrong candidate, invalid ticket, wrong nonce
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/sessions/${generateUuidV7(nowMs)}/seb/verify`,
          cand1Token,
          { ticket, nonce, page_url: 'https://quizsentinel.dev/exam' },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/sessions/${sessionId}/seb/verify`,
          cand2Token,
          { ticket, nonce, page_url: 'https://quizsentinel.dev/exam' },
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/sessions/${sessionId}/seb/verify`,
          cand1Token,
          { ticket: 'missing-ticket-123456', nonce, page_url: 'https://quizsentinel.dev/exam' },
        )
      ).status,
    ).toBe(403);

    // Wrong nonce triggers verifySebRequest failure
    const cachedTicket = (await pg.cache.getJson<{ configKeyHash: string }>(`qs:seb:ticket:${ticket}`))!;
    const pageUrl = 'https://quizsentinel.dev/exam';
    const jsCkHash = computeSebRequestHash(pageUrl, cachedTicket.configKeyHash);

    const badNonce = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/seb/verify`,
      cand1Token,
      {
        ticket,
        nonce: 'wrong-nonce-12345678',
        page_url: pageUrl,
        js_config_key_hash: jsCkHash,
      },
    );
    expect(badNonce.status).toBe(403);
    expect(badNonce.body.code).toBe('INVALID_CHALLENGE_NONCE');

    // Valid dynamic_ck verification transitions 'created' -> 'active'
    const okDyn = await reqJson<{ verified: boolean; challenge_nonce: string }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/seb/verify`,
      cand1Token,
      {
        ticket,
        nonce,
        page_url: pageUrl,
        js_config_key_hash: jsCkHash,
      },
    );
    expect(okDyn.status).toBe(200);
    expect(okDyn.body.verified).toBe(true);
    expect(okDyn.headers.get('referrer-policy')).toBe('no-referrer');

    // Static CK + BEK with dual headers and existing active session update
    const launchStatic = await reqJson<{ config_token: string; download_url: string }>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSebStaticId}/seb-launch`,
      cand1Token,
      {},
    );
    const staticXml = await reqJson<unknown>(app, 'GET', launchStatic.body.download_url, null);
    const sTicket = decodeURIComponent(/ticket=([^&<]+)/.exec(staticXml.text)![1]!);
    const sNonce = decodeURIComponent(/nonce=([^&<]+)/.exec(staticXml.text)![1]!);
    const sCached = (await pg.cache.getJson<{ configKeyHash: string }>(`qs:seb:ticket:${sTicket}`))!;

    const staticStart = await reqJson<{ session_id: string }>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessSebStaticId}/sessions`,
      cand1Token,
      {},
    );
    const sSessionId = staticStart.body.session_id;
    // Mark session active and pre-create seb_session_data to exercise existingSeb + active branch
    const sSess = (await pg.examSessions.findById(adminCtx, sSessionId))!;
    await pg.examSessions.save(adminCtx, { ...sSess, session_state: 'active' });
    await pg.sebSessions.save(adminCtx, {
      id: generateUuidV7(nowMs++),
      org_id: orgId,
      exam_session_id: sSessionId,
      assessment_id: assessSebStaticId,
      validation_mode: 'static_ck_bek',
      expected_config_key_hash: sCached.configKeyHash,
      expected_browser_exam_key_hash: bekKeyHex,
      challenge_nonce: sNonce,
      last_verified_url_hash: null,
      verification_status: 'pending',
      verified_at_ms: null,
    });

    const hdrUrl = 'https://quizsentinel.dev/api/v1/sessions/hdr';
    const okStatic = await reqJson<{ verified: boolean }>(
      app,
      'POST',
      `/api/v1/sessions/${sSessionId}/seb/verify`,
      cand1Token,
      {
        ticket: sTicket,
        nonce: sNonce,
        page_url: pageUrl,
        js_config_key_hash: computeSebRequestHash(pageUrl, sCached.configKeyHash),
        js_browser_exam_key_hash: computeSebRequestHash(pageUrl, bekKeyHex),
      },
      {
        'X-SafeExamBrowser-ConfigKeyHash': computeSebRequestHash(hdrUrl, sCached.configKeyHash),
        'X-SafeExamBrowser-RequestHash': computeSebRequestHash(hdrUrl, bekKeyHex),
        'X-SafeExamBrowser-Url': hdrUrl,
      },
    );
    expect(okStatic.status).toBe(200);
    expect(okStatic.body.verified).toBe(true);
  });

  it('covers telemetry hash-chaining, PAUSE_FOR_PROCTOR_UNLOCK, ETag/304 live-delta, warnings, time extensions, flag review, and appeals', async () => {
    const startRes = await reqJson<{ session_id: string; server_deadline_at_ms: number }>(
      app,
      'POST',
      `/api/v1/candidate/assessments/${assessGradingId}/sessions`,
      cand1Token,
      {},
    );
    const sessionId = startRes.body.session_id;

    // Telemetry validation errors: missing session, wrong candidate, missing assessment spy
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/sessions/${generateUuidV7(nowMs)}/telemetry`,
          cand1Token,
          {
            events: [
              { event_type: 'INFO', severity: 'info', source: 'browser', occurred_at_ms: nowMs },
            ],
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/sessions/${sessionId}/telemetry`,
          cand2Token,
          {
            events: [
              { event_type: 'INFO', severity: 'info', source: 'browser', occurred_at_ms: nowMs },
            ],
          },
        )
      ).status,
    ).toBe(403);

    const aSpy = vi.spyOn(pg.assessments, 'findById').mockResolvedValueOnce(null);
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/sessions/${sessionId}/telemetry`,
          cand1Token,
          {
            events: [
              { event_type: 'INFO', severity: 'info', source: 'browser', occurred_at_ms: nowMs },
            ],
          },
        )
      ).status,
    ).toBe(404);
    aSpy.mockRestore();

    // First telemetry batch (1 FOCUS_LOST, does not pause yet)
    const tel1 = await reqJson<{ accepted: number; triggered_actions: unknown[] }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/telemetry`,
      cand1Token,
      {
        events: [
          {
            event_type: 'FOCUS_LOST',
            severity: 'high',
            source: 'browser',
            occurred_at_ms: nowMs,
            metadata: { tab: 1 },
          },
        ],
      },
    );
    expect(tel1.status).toBe(200);
    expect(tel1.body.triggered_actions).toHaveLength(0);

    // Second telemetry batch chains onto existing events and triggers PAUSE_FOR_PROCTOR_UNLOCK
    const tel2 = await reqJson<{ accepted: number; triggered_actions: Array<{ action: string }> }>(
      app,
      'POST',
      `/api/v1/sessions/${sessionId}/telemetry`,
      cand1Token,
      {
        events: [
          {
            event_type: 'FOCUS_LOST',
            severity: 'medium',
            source: 'browser',
            occurred_at_ms: nowMs + 1000,
            metadata: { tab: 2 },
          },
        ],
      },
    );
    expect(tel2.status).toBe(200);
    expect(tel2.body.triggered_actions[0]?.action).toBe('PAUSE_FOR_PROCTOR_UNLOCK');
    expect((await pg.examSessions.findById(adminCtx, sessionId))?.session_state).toBe('paused');

    // Live delta 200 -> 304 ETag
    const delta200 = await reqJson<{
      latest_seq: number;
      sessions: Array<{ session_id: string; flag_count: number }>;
    }>(
      app,
      'GET',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/live-delta?since_seq=0`,
      invigToken,
    );
    expect(delta200.status).toBe(200);
    const etag = delta200.headers.get('etag')!;
    expect(delta200.body.sessions.find((s) => s.session_id === sessionId)?.flag_count).toBe(2);

    const delta304 = await reqJson<unknown>(
      app,
      'GET',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/live-delta`,
      invigToken,
      undefined,
      { 'If-None-Match': etag },
    );
    expect(delta304.status).toBe(304);

    // Flag review before submission: resume_session resumes paused -> active
    const flagId = generateUuidV7(nowMs++);
    const badFlagSess = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/flags/${flagId}/review`,
      invigToken,
      { exam_session_id: generateUuidV7(nowMs), decision: 'resume_session', notes: 'No match' },
    );
    expect(badFlagSess.status).toBe(404);

    const resumeRes = await reqJson<{ decision: string }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/flags/${flagId}/review`,
      invigToken,
      { exam_session_id: sessionId, decision: 'resume_session', notes: 'Approved to resume' },
    );
    expect(resumeRes.status).toBe(200);
    expect((await pg.examSessions.findById(adminCtx, sessionId))?.session_state).toBe('active');

    // Invigilator warning (pause_session: false then pause_session: true)
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/warnings`,
          invigToken,
          { exam_session_id: generateUuidV7(nowMs), message: 'Not found', pause_session: false },
        )
      ).status,
    ).toBe(404);

    const warnRes = await reqJson<{ command_id: string }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/warnings`,
      invigToken,
      { exam_session_id: sessionId, message: 'Keep eyes on screen', pause_session: false },
    );
    expect(warnRes.status).toBe(201);

    const pauseWarnRes = await reqJson<{ command_id: string }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/warnings`,
      invigToken,
      { exam_session_id: sessionId, message: 'Paused for check', pause_session: true },
    );
    expect(pauseWarnRes.status).toBe(201);
    expect((await pg.examSessions.findById(adminCtx, sessionId))?.session_state).toBe('paused');

    // Extend time (404 then 200)
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/extend-time`,
          invigToken,
          { exam_session_id: generateUuidV7(nowMs), added_seconds: 60, reason: 'Bad session' },
        )
      ).status,
    ).toBe(404);

    const extRes = await reqJson<{ server_deadline_at_ms: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/extend-time`,
      invigToken,
      { exam_session_id: sessionId, added_seconds: 300, reason: 'Technical delay' },
    );
    expect(extRes.status).toBe(200);
    expect(extRes.body.server_deadline_at_ms).toBe(startRes.body.server_deadline_at_ms + 300_000);

    // Submit session to create submission (before result exists -> covers submission && !result in flag review)
    const subId = generateUuidV7(nowMs++);
    const sessLatest = (await pg.examSessions.findById(adminCtx, sessionId))!;
    await pg.submissions.commitSubmissionAtomic(adminCtx, {
      session: { ...sessLatest, session_state: 'submitted', updated_at_ms: nowMs },
      expectedSessionVersion: sessLatest.version,
      submission: {
        id: subId,
        org_id: orgId,
        exam_session_id: sessionId,
        assessment_id: assessGradingId,
        candidate_user_id: cand1Id,
        idempotency_key: subId,
        submission_trigger: 'candidate_submit',
        grading_status: 'needs_manual_review',
        snapshot_file_id: null,
        snapshot_sha256: 'b'.repeat(64),
        submitted_at_ms: nowMs,
      },
    });

    const reviewNoResult = await reqJson<{ decision: string }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/flags/${flagId}/review`,
      invigToken,
      { exam_session_id: sessionId, decision: 'clear', notes: 'Cleared before result' },
    );
    expect(reviewNoResult.status).toBe(200);

    // Save result (published_at_ms null then non-null) and review flag with confirm_flag & clear
    const resultId = generateUuidV7(nowMs++);
    await pg.results.save(adminCtx, {
      id: resultId,
      org_id: orgId,
      submission_id: subId,
      assessment_id: assessGradingId,
      candidate_user_id: cand1Id,
      pseudonym_subject_hash: cryptoAdapter.sha256Hex(`${orgId}:${cand1Id}`),
      raw_score: 10,
      max_possible_score: 10,
      percentage: 100,
      passed: true,
      item_scores_json: [],
      integrity_verdict: 'clear',
      is_published: false,
      scorecard_file_id: null,
      graded_at_ms: nowMs,
      published_at_ms: null,
    });

    await reqJson(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/flags/${flagId}/review`,
      invigToken,
      { exam_session_id: sessionId, decision: 'confirm_flag', notes: 'Confirmed' },
    );
    expect((await pg.results.findBySubmissionId(adminCtx, subId))?.integrity_verdict).toBe(
      'flagged_confirmed',
    );

    await reqJson(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/proctoring/flags/${flagId}/review`,
      invigToken,
      { exam_session_id: sessionId, decision: 'clear', notes: 'Cleared after review' },
    );
    expect((await pg.results.findBySubmissionId(adminCtx, subId))?.integrity_verdict).toBe(
      'cleared',
    );

    // Appeals: 404, 403 wrong candidate, 201 create, 404 resolve, 404 missing result on resolve, 200 cleared & invalidated
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/candidate/results/${generateUuidV7(nowMs)}/appeals`,
          cand1Token,
          { reason: 'Appealing missing result' },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/candidate/results/${resultId}/appeals`,
          cand2Token,
          { reason: 'Not my result appeal' },
        )
      ).status,
    ).toBe(403);

    // Publish result so findResultByIdInOrg also sees non-null published_at_ms
    await pg.results.save(adminCtx, {
      ...(await pg.results.findBySubmissionId(adminCtx, subId))!,
      is_published: true,
      published_at_ms: nowMs,
    });

    const appealCreate = await reqJson<{ appeal_id: string; status: string }>(
      app,
      'POST',
      `/api/v1/candidate/results/${resultId}/appeals`,
      cand1Token,
      { reason: 'Webcam glare caused false flag' },
    );
    expect(appealCreate.status).toBe(201);
    const appealId = appealCreate.body.appeal_id;

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'PATCH',
          `/api/v1/orgs/${orgId}/appeals/${generateUuidV7(nowMs)}`,
          adminToken,
          { verdict: 'cleared', resolution_notes: 'Missing appeal' },
        )
      ).status,
    ).toBe(404);

    // Missing result during appeal resolve via withTenantTx spy
    const txSpy = vi.spyOn(pg, 'withTenantTx').mockResolvedValueOnce(null);
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'PATCH',
          `/api/v1/orgs/${orgId}/appeals/${appealId}`,
          adminToken,
          { verdict: 'cleared', resolution_notes: 'Missing result' },
        )
      ).status,
    ).toBe(404);
    txSpy.mockRestore();

    const resolveCleared = await reqJson<{ verdict: string }>(
      app,
      'PATCH',
      `/api/v1/orgs/${orgId}/appeals/${appealId}`,
      adminToken,
      { verdict: 'cleared', resolution_notes: 'Verified legitimate' },
    );
    expect(resolveCleared.status).toBe(200);
    expect((await pg.results.findBySubmissionId(adminCtx, subId))?.passed).toBe(true);

    const resolveInvalid = await reqJson<{ verdict: string }>(
      app,
      'PATCH',
      `/api/v1/orgs/${orgId}/appeals/${appealId}`,
      adminToken,
      { verdict: 'invalidated', resolution_notes: 'Confirmed misconduct' },
    );
    expect(resolveInvalid.status).toBe(200);
    expect((await pg.results.findBySubmissionId(adminCtx, subId))?.passed).toBe(false);
  });

  it('covers manual grading (blind & non-blind), overrides, errata regrade, publish, item analysis (n<10 & n>=10), GDPR erase, and HMAC job drain', async () => {
    const aqs = await pg.assessments.listAssessmentQuestions(adminCtx, assessGradingId);
    const mcqAq = aqs.find((a) => a.question_id === qMcqId)!;
    const long1Aq = aqs.find((a) => a.question_id === qLong1Id)!;
    const long2Aq = aqs.find((a) => a.question_id === qLong2Id)!;

    // Seed 2 submissions + results for assessGradingId
    const seedResultForCand = async (userId: string, selectedOption: string) => {
      const start = await reqJson<{ session_id: string }>(
        app,
        'POST',
        `/api/v1/candidate/assessments/${assessGradingId}/sessions`,
        userId === cand1Id ? cand1Token : cand2Token,
        {},
      );
      const sessId = start.body.session_id;
      const sess = (await pg.examSessions.findById(adminCtx, sessId))!;
      await pg.answers.upsertBatch(adminCtx, [
        {
          id: generateUuidV7(nowMs++),
          org_id: orgId,
          exam_session_id: sessId,
          assessment_question_id: mcqAq.id,
          question_version_id: mcqAq.question_version_id,
          response_payload_json: { selected_option_ids: [selectedOption] },
          attachment_file_id: null,
          is_flagged_for_review: false,
          client_seq: 1,
          time_spent_ms: 1000,
          saved_at_ms: nowMs,
        },
      ]);
      const subId = generateUuidV7(nowMs++);
      await pg.submissions.commitSubmissionAtomic(adminCtx, {
        session: { ...sess, session_state: 'submitted', updated_at_ms: nowMs },
        expectedSessionVersion: sess.version,
        submission: {
          id: subId,
          org_id: orgId,
          exam_session_id: sessId,
          assessment_id: assessGradingId,
          candidate_user_id: userId,
          idempotency_key: subId,
          submission_trigger: 'candidate_submit',
          grading_status: 'needs_manual_review',
          snapshot_file_id: null,
          snapshot_sha256: 'c'.repeat(64),
          submitted_at_ms: nowMs,
        },
      });
      const resId = generateUuidV7(nowMs++);
      const savedRes = await pg.results.save(adminCtx, {
        id: resId,
        org_id: orgId,
        submission_id: subId,
        assessment_id: assessGradingId,
        candidate_user_id: userId,
        pseudonym_subject_hash: cryptoAdapter.sha256Hex(`${orgId}:${userId}`),
        raw_score: selectedOption === 'a' ? 10 : 0,
        max_possible_score: 30,
        percentage: selectedOption === 'a' ? 33.33 : 0,
        passed: false,
        item_scores_json: [
          {
            assessment_question_id: mcqAq.id,
            question_version_id: mcqAq.question_version_id,
            awarded_marks: selectedOption === 'a' ? 10 : 0,
            max_marks: 10,
            requires_manual_grading: false,
          },
          {
            assessment_question_id: long1Aq.id,
            question_version_id: long1Aq.question_version_id,
            awarded_marks: 0,
            max_marks: 10,
            requires_manual_grading: true,
          },
          {
            assessment_question_id: long2Aq.id,
            question_version_id: long2Aq.question_version_id,
            awarded_marks: 0,
            max_marks: 10,
            requires_manual_grading: true,
          },
        ],
        integrity_verdict: 'clear',
        is_published: false,
        scorecard_file_id: null,
        graded_at_ms: nowMs,
        published_at_ms: null,
      });
      return { subId, resId: savedRes.id };
    };

    const r1 = await seedResultForCand(cand1Id, 'a');
    const r2 = await seedResultForCand(cand2Id, 'b');

    // GET grading/tasks: 404 on unknown assessment, 200 blind_grading=true -> GRAD-xxxxxx
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'GET',
          `/api/v1/orgs/${orgId}/assessments/${generateUuidV7(nowMs)}/grading/tasks`,
          creatorToken,
        )
      ).status,
    ).toBe(404);

    const tasksBlind = await reqJson<{ items: Array<{ candidate_label: string; pending_items: unknown[] }> }>(
      app,
      'GET',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/tasks`,
      creatorToken,
    );
    expect(tasksBlind.status).toBe(200);
    expect(tasksBlind.body.items[0]!.candidate_label).toMatch(/^GRAD-[A-F0-9]{6}$/);

    // Score task: 403 for invigilator, 200 for custom override-only role, 404 assessment, 404 task, 404 question
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/tasks/${r1.subId}/score`,
          invigToken,
          { assessment_question_id: long1Aq.id, awarded_marks: 8 },
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${generateUuidV7(nowMs)}/grading/tasks/${r1.subId}/score`,
          creatorToken,
          { assessment_question_id: long1Aq.id, awarded_marks: 8 },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/tasks/${generateUuidV7(nowMs)}/score`,
          creatorToken,
          { assessment_question_id: long1Aq.id, awarded_marks: 8 },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/tasks/${r1.subId}/score`,
          creatorToken,
          { assessment_question_id: generateUuidV7(nowMs), awarded_marks: 8 },
        )
      ).status,
    ).toBe(404);

    // Score first manual item (without comment) -> status remains needs_manual_review
    const score1 = await reqJson<{ candidate_label: string; raw_score: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/tasks/${r1.subId}/score`,
      graderOverrideToken,
      { assessment_question_id: long1Aq.id, awarded_marks: 8 },
    );
    expect(score1.status).toBe(200);
    expect(score1.body.raw_score).toBe(18);
    expect((await pg.submissions.findById(adminCtx, r1.subId))?.grading_status).toBe(
      'needs_manual_review',
    );

    // Switch assessment to blind_grading=false and score second manual item WITH comment via result.id
    const gradingAssess = (await pg.assessments.findById(adminCtx, assessGradingId))!;
    await pg.assessments.save(adminCtx, { ...gradingAssess, blind_grading: false });

    const tasksNonBlind = await reqJson<{ items: Array<{ candidate_label: string }> }>(
      app,
      'GET',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/tasks`,
      creatorToken,
    );
    expect([cand1Id, cand2Id]).toContain(tasksNonBlind.body.items[0]!.candidate_label);

    const score2 = await reqJson<{ candidate_label: string; raw_score: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/tasks/${r1.resId}/score`,
      creatorToken,
      { assessment_question_id: long2Aq.id, awarded_marks: 7, comment: 'Strong argument' },
    );
    expect(score2.status).toBe(200);
    expect(score2.body.candidate_label).toBe(cand1Id);
    expect((await pg.submissions.findById(adminCtx, r1.subId))?.grading_status).toBe('graded');

    // Score override: missing submission_id -> 400, missing assess -> 404, missing result -> 404, missing q -> 404, body vs query
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/override`,
          adminToken,
          { assessment_question_id: long1Aq.id, new_awarded_marks: 9, reason: 'Missing subId' },
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${generateUuidV7(nowMs)}/grading/override`,
          adminToken,
          {
            submission_id: r1.subId,
            assessment_question_id: long1Aq.id,
            new_awarded_marks: 9,
            reason: 'Missing assessment',
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/override`,
          adminToken,
          {
            submission_id: generateUuidV7(nowMs),
            assessment_question_id: long1Aq.id,
            new_awarded_marks: 9,
            reason: 'Missing result',
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/override`,
          adminToken,
          {
            submission_id: r1.subId,
            assessment_question_id: generateUuidV7(nowMs),
            new_awarded_marks: 9,
            reason: 'Missing question',
          },
        )
      ).status,
    ).toBe(404);

    const overrideOk = await reqJson<{ raw_score: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/grading/override?submission_id=${r1.subId}`,
      adminToken,
      {
        assessment_question_id: long1Aq.id,
        new_awarded_marks: 9,
        reason: 'Re-evaluated rubric',
      },
    );
    expect(overrideOk.status).toBe(200);
    expect(overrideOk.body.raw_score).toBe(26);

    // Errata regrade: 403 for invig, 404 assess, 404 aq, 200 accept_additional_option + void_question_full_credit (no answer key)
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/regrade`,
          invigToken,
          {
            assessment_question_id: mcqAq.id,
            rule_type: 'accept_additional_option',
            additional_option_id: 'b',
            reason: 'Forbidden check',
          },
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${generateUuidV7(nowMs)}/regrade`,
          graderExecuteToken,
          {
            assessment_question_id: mcqAq.id,
            rule_type: 'accept_additional_option',
            additional_option_id: 'b',
            reason: 'Missing assessment',
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/regrade`,
          graderExecuteToken,
          {
            assessment_question_id: generateUuidV7(nowMs),
            rule_type: 'accept_additional_option',
            additional_option_id: 'b',
            reason: 'Missing aq',
          },
        )
      ).status,
    ).toBe(404);

    const regradeMcq = await reqJson<{ regraded_count: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/regrade`,
      graderExecuteToken,
      {
        assessment_question_id: mcqAq.id,
        rule_type: 'accept_additional_option',
        additional_option_id: 'b',
        reason: 'Option B also correct',
      },
    );
    expect(regradeMcq.status).toBe(200);
    expect(regradeMcq.body.regraded_count).toBeGreaterThanOrEqual(2);

    const regradeVoid = await reqJson<{ regraded_count: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/regrade`,
      adminToken,
      {
        assessment_question_id: long2Aq.id,
        rule_type: 'void_question_full_credit',
        reason: 'Prompt ambiguous',
      },
    );
    expect(regradeVoid.status).toBe(200);

    // Candidate results before publish -> 403 RESULT_NOT_PUBLISHED
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'GET',
          `/api/v1/candidate/results/${r1.resId}`,
          cand1Token,
        )
      ).status,
    ).toBe(403);

    // Publish selective (r1 only), skip-all (publish_all: false without submission_ids), then publish_all
    const pubSkipAll = await reqJson<{ published_count: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/results/publish`,
      adminToken,
      { publish_all: false },
    );
    expect(pubSkipAll.body.published_count).toBe(0);

    const pubOne = await reqJson<{ published_count: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/results/publish`,
      adminToken,
      { submission_ids: [r1.subId], publish_all: false },
    );
    expect(pubOne.body.published_count).toBe(1);

    // Candidate result checks: 404, 403 wrong candidate, 200 published
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'GET',
          `/api/v1/candidate/results/${generateUuidV7(nowMs)}`,
          cand1Token,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'GET',
          `/api/v1/candidate/results/${r1.resId}`,
          cand2Token,
        )
      ).status,
    ).toBe(403);

    const candResOk = await reqJson<ResultEntity>(
      app,
      'GET',
      `/api/v1/candidate/results/${r1.resId}`,
      cand1Token,
    );
    expect(candResOk.status).toBe(200);
    expect(candResOk.body.is_published).toBe(true);

    // Publish all remaining (preserves published_at_ms on already published r1)
    const pubAll = await reqJson<{ published_count: number }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/results/publish`,
      adminToken,
      { publish_all: true },
    );
    expect(pubAll.body.published_count).toBeGreaterThanOrEqual(2);

    // Org list results
    const orgResults = await reqJson<{ items: ResultEntity[] }>(
      app,
      'GET',
      `/api/v1/orgs/${orgId}/assessments/${assessGradingId}/results`,
      adminToken,
    );
    expect(orgResults.status).toBe(200);
    expect(orgResults.body.items.length).toBeGreaterThanOrEqual(2);

    // Item analysis: n < 10 (with missing item_scores entry to cover `?? 0`)
    const psychAqs = await pg.assessments.listAssessmentQuestions(adminCtx, assessPsychId);
    const seedPsychResult = async (idx: number, includeSecondItem: boolean) => {
      const sId = generateUuidV7(nowMs++);
      const subId = generateUuidV7(nowMs++);
      await pg.examSessions.save(adminCtx, {
        id: sId,
        org_id: orgId,
        assessment_id: assessPsychId,
        assignment_id: (await pg.assignments.findForCandidate(adminCtx, assessPsychId, cand1Id))!.id,
        candidate_user_id: cand1Id,
        attempt_number: idx + 1,
        randomization_seed: 'd'.repeat(64),
        blueprint_json: { sections: [] },
        session_state: 'submitted',
        seb_verified: true,
        started_at_ms: nowMs,
        server_deadline_at_ms: nowMs + 60_000,
        last_heartbeat_at_ms: nowMs,
        last_client_seq: 1,
        client_ip_encrypted: null,
        version: 1,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
      });
      await pg.submissions.commitSubmissionAtomic(adminCtx, {
        session: {
          ...(await pg.examSessions.findById(adminCtx, sId))!,
          session_state: 'submitted',
        },
        expectedSessionVersion: 1,
        submission: {
          id: subId,
          org_id: orgId,
          exam_session_id: sId,
          assessment_id: assessPsychId,
          candidate_user_id: cand1Id,
          idempotency_key: subId,
          submission_trigger: 'candidate_submit',
          grading_status: 'graded',
          snapshot_file_id: null,
          snapshot_sha256: 'e'.repeat(64),
          submitted_at_ms: nowMs,
        },
      });
      const scoreA = idx % 2 === 0 ? 10 : 2;
      const scoreB = idx % 2 === 0 ? 9 : 3;
      await pg.results.save(adminCtx, {
        id: generateUuidV7(nowMs++),
        org_id: orgId,
        submission_id: subId,
        assessment_id: assessPsychId,
        candidate_user_id: cand1Id,
        pseudonym_subject_hash: cryptoAdapter.sha256Hex(`${orgId}:${cand1Id}:${idx}`),
        raw_score: scoreA + (includeSecondItem ? scoreB : 0),
        max_possible_score: 20,
        percentage: 50,
        passed: true,
        item_scores_json: [
          {
            assessment_question_id: psychAqs[0]!.id,
            question_version_id: psychAqs[0]!.question_version_id,
            awarded_marks: scoreA,
            max_marks: 10,
            requires_manual_grading: false,
          },
          ...(includeSecondItem
            ? [
                {
                  assessment_question_id: psychAqs[1]!.id,
                  question_version_id: psychAqs[1]!.question_version_id,
                  awarded_marks: scoreB,
                  max_marks: 10,
                  requires_manual_grading: false,
                },
              ]
            : []),
        ],
        integrity_verdict: 'clear',
        is_published: true,
        scorecard_file_id: null,
        graded_at_ms: nowMs,
        published_at_ms: nowMs,
      });
    };

    await seedPsychResult(0, false);
    await seedPsychResult(1, true);
    const analysisSmall = await reqJson<{ insufficient_sample: boolean; cronbach_alpha: number | null }>(
      app,
      'GET',
      `/api/v1/orgs/${orgId}/assessments/${assessPsychId}/item-analysis`,
      adminToken,
    );
    expect(analysisSmall.status).toBe(200);
    expect(analysisSmall.body.insufficient_sample).toBe(true);
    expect(analysisSmall.body.cronbach_alpha).toBeNull();

    for (let i = 2; i < 10; i++) {
      await seedPsychResult(i, true);
    }
    const analysisFull = await reqJson<{
      sample_size: number;
      insufficient_sample: boolean;
      cronbach_alpha: number | null;
    }>(
      app,
      'GET',
      `/api/v1/orgs/${orgId}/assessments/${assessPsychId}/item-analysis`,
      adminToken,
    );
    expect(analysisFull.status).toBe(200);
    expect(analysisFull.body.sample_size).toBe(10);
    expect(analysisFull.body.insufficient_sample).toBe(false);
    expect(analysisFull.body.cronbach_alpha).not.toBeNull();

    // GDPR erasure: 404 missing/cross-org member, 403 PLATFORM_SUPER_ADMIN, 409 last ORG_ADMIN, 200 with & without DEK
    expect(
      (
        await reqJson<ProblemDetail>(
          app,
          'POST',
          `/api/v1/orgs/${orgId}/users/${generateUuidV7(nowMs)}/erase`,
          adminToken,
          {},
        )
      ).status,
    ).toBe(404);

    // Cross-org user (exists in Org B, not a member of orgId) -> 404 MEMBER_NOT_FOUND
    const orgBId = generateUuidV7(nowMs++);
    const orgBUserId = generateUuidV7(nowMs++);
    await pg.platformAdmin.createOrganization(makeOrg(orgBId, 'seb-grading-org-b', nowMs));
    await pg.users.save(makeUser(orgBUserId, cryptoAdapter.sha256Hex('orgb@sg.dev'), nowMs));
    const orgBCtx = createTenantContext({
      orgId: orgBId,
      actorUserId: orgBUserId,
      roles: ['ORG_ADMIN'],
      sessionId: generateUuidV7(nowMs++),
      sessionEpoch: 0,
      traceId: 'trace-orgb',
    });
    const candRoleRef = (await rolesRepo.findByKey(adminCtx, 'CANDIDATE'))!;
    await pg.memberships.save(orgBCtx, {
      id: generateUuidV7(nowMs++),
      org_id: orgBId,
      user_id: orgBUserId,
      role_id: candRoleRef.id,
      role_key: 'CANDIDATE',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });
    const crossOrgErase = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/users/${orgBUserId}/erase`,
      adminToken,
      {},
    );
    expect(crossOrgErase.status).toBe(404);
    expect(crossOrgErase.body.code).toBe('MEMBER_NOT_FOUND');

    // PLATFORM_SUPER_ADMIN account -> 403 FORBIDDEN
    const superAdminId = generateUuidV7(nowMs++);
    await pg.users.save({
      ...makeUser(superAdminId, cryptoAdapter.sha256Hex('super@sg.dev'), nowMs),
      external_auth_provider: 'platform',
      external_auth_subject: 'PLATFORM_SUPER_ADMIN',
    });
    await pg.memberships.save(adminCtx, {
      id: generateUuidV7(nowMs++),
      org_id: orgId,
      user_id: superAdminId,
      role_id: candRoleRef.id,
      role_key: 'CANDIDATE',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });
    const superAdminErase = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/users/${superAdminId}/erase`,
      adminToken,
      {},
    );
    expect(superAdminErase.status).toBe(403);
    expect(superAdminErase.body.code).toBe('FORBIDDEN');

    // Second ORG_ADMIN can be erased while >= 1 active ORG_ADMIN remains (remainingAdmins > 0)
    const secondAdminId = generateUuidV7(nowMs++);
    await pg.users.save(makeUser(secondAdminId, cryptoAdapter.sha256Hex('admin2@sg.dev'), nowMs));
    const orgAdminRoleRef = (await rolesRepo.findByKey(adminCtx, 'ORG_ADMIN'))!;
    await pg.memberships.save(adminCtx, {
      id: generateUuidV7(nowMs++),
      org_id: orgId,
      user_id: secondAdminId,
      role_id: orgAdminRoleRef.id,
      role_key: 'ORG_ADMIN',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });
    const eraseSecondAdmin = await reqJson<{ erased: boolean }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/users/${secondAdminId}/erase`,
      adminToken,
      {},
    );
    expect(eraseSecondAdmin.status).toBe(200);
    expect(eraseSecondAdmin.body.erased).toBe(true);

    // Last active ORG_ADMIN in orgId -> 409 LAST_ORG_ADMIN_GUARD
    const lastAdminErase = await reqJson<ProblemDetail>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/users/${adminId}/erase`,
      adminToken,
      {},
    );
    expect(lastAdminErase.status).toBe(409);
    expect(lastAdminErase.body.code).toBe('LAST_ORG_ADMIN_GUARD');

    const cand2Before = (await pg.users.findById(cand2Id))!;
    const eraseWithDek = await reqJson<{ erased: boolean; crypto_shredded: boolean }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/users/${cand2Id}/erase`,
      adminToken,
      {},
    );
    expect(eraseWithDek.status).toBe(200);
    expect(eraseWithDek.body.crypto_shredded).toBe(true);
    expect(userDeks.isShredded(cand2Before.user_dek_id!)).toBe(true);
    expect((await pg.results.findBySubmissionId(adminCtx, r2.subId))?.candidate_user_id).toBeNull();

    const eraseNoDek = await reqJson<{ erased: boolean }>(
      app,
      'POST',
      `/api/v1/orgs/${orgId}/users/${eraseNoDekUserId}/erase`,
      adminToken,
      {},
    );
    expect(eraseNoDek.status).toBe(200);
    expect((await pg.users.findById(eraseNoDekUserId))?.status).toBe('erased');

    // Internal jobs drain endpoint: 401 bad signature, 200 X-QS-Signature, 200 X-QS-Service-Sig
    const badDrain = await reqJson<ProblemDetail>(
      app,
      'POST',
      '/api/v1/internal/jobs/drain',
      null,
      {},
    );
    expect(badDrain.status).toBe(401);
    expect(badDrain.body.code).toBe('INVALID_SERVICE_SIGNATURE');

    const bodyStr = JSON.stringify({});
    const signed1 = signServiceRequest('worker-cron', INTERNAL_SECRET, bodyStr, nowMs);
    const drain1 = await app.request('/api/v1/internal/jobs/drain', {
      method: 'POST',
      headers: signed1,
      body: bodyStr,
    });
    expect(drain1.status).toBe(200);

    const signed2 = signServiceRequest('worker-cron', INTERNAL_SECRET, bodyStr, nowMs);
    const drain2 = await app.request('/api/v1/internal/jobs/drain', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-QS-Service-Id': signed2['X-QS-Service-Id']!,
        'X-QS-Timestamp': signed2['X-QS-Timestamp']!,
        'X-QS-Nonce': signed2['X-QS-Nonce']!,
        'X-QS-Service-Sig': signed2['X-QS-Signature']!,
      },
      body: bodyStr,
    });
    expect(drain2.status).toBe(200);
  });

  it('covers apps/worker drainPendingJobs across all job handlers, success/error paths, and custom handlers', async () => {
    const workerDeps: WorkerDeps = {
      pg,
      crypto: cryptoAdapter,
      mailer,
      storage,
      scanner,
      codeRunner,
      clock: () => nowMs,
    };

    // 1. Seed assessment + submission with coding + long_answer + mcq_single + existing/missing answers
    const wAssessId = generateUuidV7(nowMs++);
    const wSecId = generateUuidV7(nowMs++);
    await pg.assessments.save(adminCtx, {
      id: wAssessId,
      org_id: orgId,
      title: 'Worker Grading',
      description: '',
      lifecycle_state: 'active',
      scheduled_start_at_ms: null,
      scheduled_end_at_ms: null,
      duration_seconds: 1800,
      grace_period_seconds: 60,
      max_attempts: 3,
      passing_score_percent: 50,
      navigation_mode: 'free',
      shuffle_questions: false,
      shuffle_options: false,
      seb_required: false,
      seb_validation_mode: 'dynamic_ck',
      seb_config_template_json: null,
      seb_config_key_hash: null,
      proctoring_policy_json: {
        enabled: false,
        webcam_snapshots_enabled: false,
        snapshot_interval_sec: 60,
        require_proctoring_clearance: true,
        rules: [],
      },
      result_release_mode: 'immediate_on_submit',
      blind_grading: true,
      require_proctoring_clearance: true,
      created_by: creatorId,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });
    await pg.assessments.saveSection(adminCtx, {
      id: wSecId,
      org_id: orgId,
      assessment_id: wAssessId,
      title: 'W1',
      sort_order: 0,
      section_duration_seconds: null,
      pick_random_count: null,
      min_passing_percent: null,
    });
    const wAqMcqId = generateUuidV7(nowMs++);
    const wAqCodeId = generateUuidV7(nowMs++);
    const wAqLongId = generateUuidV7(nowMs++);
    await pg.assessments.replaceSectionItems(adminCtx, wAssessId, wSecId, [
      {
        id: wAqMcqId,
        org_id: orgId,
        assessment_id: wAssessId,
        section_id: wSecId,
        question_id: qMcqId,
        question_version_id: qMcqVerId,
        sort_order: 0,
        marks_override: 10,
        negative_marks_override: 0,
        partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
      },
      {
        id: wAqCodeId,
        org_id: orgId,
        assessment_id: wAssessId,
        section_id: wSecId,
        question_id: qCodeId,
        question_version_id: qCodeVerId,
        sort_order: 1,
        marks_override: 10,
        negative_marks_override: 0,
        partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
      },
      {
        id: wAqLongId,
        org_id: orgId,
        assessment_id: wAssessId,
        section_id: wSecId,
        question_id: qLong1Id,
        question_version_id: qLong1VerId,
        sort_order: 2,
        marks_override: 10,
        negative_marks_override: 0,
        partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
      },
    ]);

    const wAssignId = generateUuidV7(nowMs++);
    await pg.assignments.upsertMany(adminCtx, [
      {
        id: wAssignId,
        org_id: orgId,
        assessment_id: wAssessId,
        candidate_user_id: cand1Id,
        assignment_status: 'in_progress',
        extra_time_seconds: 0,
        extra_time_percent: 0,
        max_attempts_override: null,
        attempts_used: 1,
        window_start_override_ms: null,
        window_end_override_ms: null,
        access_code_hash: null,
        created_at_ms: nowMs,
      },
    ]);

    const wSessId = generateUuidV7(nowMs++);
    const wSess: ExamSessionEntity = {
      id: wSessId,
      org_id: orgId,
      assessment_id: wAssessId,
      assignment_id: wAssignId,
      candidate_user_id: cand1Id,
      attempt_number: 1,
      randomization_seed: 'f'.repeat(64),
      blueprint_json: { sections: [] },
      session_state: 'active',
      seb_verified: true,
      started_at_ms: nowMs,
      server_deadline_at_ms: nowMs + 10_000,
      last_heartbeat_at_ms: nowMs,
      last_client_seq: 1,
      client_ip_encrypted: null,
      version: 1,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    };
    await pg.examSessions.save(adminCtx, wSess);
    await pg.answers.upsertBatch(adminCtx, [
      {
        id: generateUuidV7(nowMs++),
        org_id: orgId,
        exam_session_id: wSessId,
        assessment_question_id: wAqCodeId,
        question_version_id: qCodeVerId,
        response_payload_json: { code_language: 'python', code_source: 'print(1)' },
        attachment_file_id: null,
        is_flagged_for_review: false,
        client_seq: 1,
        time_spent_ms: 1000,
        saved_at_ms: nowMs,
      },
    ]);

    const wSubId = generateUuidV7(nowMs++);
    await pg.submissions.commitSubmissionAtomic(adminCtx, {
      session: { ...wSess, session_state: 'submitted' },
      expectedSessionVersion: 1,
      submission: {
        id: wSubId,
        org_id: orgId,
        exam_session_id: wSessId,
        assessment_id: wAssessId,
        candidate_user_id: cand1Id,
        idempotency_key: wSubId,
        submission_trigger: 'candidate_submit',
        grading_status: 'pending',
        snapshot_file_id: null,
        snapshot_sha256: '1'.repeat(64),
        submitted_at_ms: nowMs,
      },
    });

    // Spy codeRunner once to return only 1 of 2 test cases (covers `res?.passed ?? false`)
    const execSpy = vi.spyOn(codeRunner, 'executeBatch').mockResolvedValueOnce({
      results: [{ testId: 'tc1', passed: true, stdout: 'out1', stderr: '', exitCode: 0, durationMs: 5 }],
      timedOut: false,
    });
    await pg.jobQueue.enqueue('grading.evaluateSubmission', { orgId, submissionId: wSubId });

    // File scan job (clean) + missing object + missing file
    const cleanFileId = generateUuidV7(nowMs++);
    const cleanKey = `orgs/${orgId}/uploads/quarantine/${cleanFileId}`;
    await storage.putObject({
      key: cleanKey,
      body: Buffer.from('hello clean file'),
      contentType: 'text/plain',
    });
    await pg.fileAttachments.save(adminCtx, {
      id: cleanFileId,
      org_id: orgId,
      uploader_user_id: cand1Id,
      purpose: 'answer_upload',
      storage_bucket: 'local',
      object_key: cleanKey,
      mime_type: 'text/plain',
      byte_size: 16,
      sha256_digest: cryptoAdapter.sha256Hex('hello clean file'),
      scan_status: 'PENDING_SCAN',
      encryption_dek_id: null,
      retention_expires_at_ms: null,
      created_at_ms: nowMs,
    });
    await pg.jobQueue.enqueue('file.scanMalware', { orgId, fileId: cleanFileId });

    const missingObjFileId = generateUuidV7(nowMs++);
    await pg.fileAttachments.save(adminCtx, {
      id: missingObjFileId,
      org_id: orgId,
      uploader_user_id: cand1Id,
      purpose: 'answer_upload',
      storage_bucket: 'local',
      object_key: `orgs/${orgId}/uploads/quarantine/${missingObjFileId}`,
      mime_type: 'text/plain',
      byte_size: 10,
      sha256_digest: '2'.repeat(64),
      scan_status: 'PENDING_SCAN',
      encryption_dek_id: null,
      retention_expires_at_ms: null,
      created_at_ms: nowMs,
    });
    await pg.jobQueue.enqueue('file.scanMalware', { orgId, fileId: missingObjFileId });
    await pg.jobQueue.enqueue('file.scanMalware', { orgId, fileId: generateUuidV7(nowMs++) });

    // Expired session sweep
    const staleSessId = generateUuidV7(nowMs++);
    await pg.examSessions.save(adminCtx, {
      id: staleSessId,
      org_id: orgId,
      assessment_id: wAssessId,
      assignment_id: wAssignId,
      candidate_user_id: cand1Id,
      attempt_number: 2,
      randomization_seed: '2'.repeat(64),
      blueprint_json: { sections: [] },
      session_state: 'active',
      seb_verified: true,
      started_at_ms: nowMs - 100_000,
      server_deadline_at_ms: nowMs - 5_000,
      last_heartbeat_at_ms: nowMs - 10_000,
      last_client_seq: 1,
      client_ip_encrypted: null,
      version: 1,
      created_at_ms: nowMs - 100_000,
      updated_at_ms: nowMs - 100_000,
    });
    await pg.jobQueue.enqueue('session.sweepExpired', {});

    // Notification dispatch email
    await pg.jobQueue.enqueue('notification.dispatchEmail', {
      to: 'cand1@sg.dev',
      from: 'noreply@quizsentinel.dev',
      subject: 'Results ready',
      html: '<p>Ready</p>',
      text: 'Ready',
    });

    // Missing submission & unhandled job name
    await pg.jobQueue.enqueue('grading.evaluateSubmission', {
      orgId,
      submissionId: generateUuidV7(nowMs++),
    });
    await pg.jobQueue.enqueue('analytics.computeItemStats', { assessmentId: wAssessId });

    const summary1 = await drainPendingJobs(workerDeps);
    execSpy.mockRestore();

    expect(summary1.claimed).toBe(8);
    expect(summary1.completed).toBe(4);
    expect(summary1.failed).toBe(4);
    expect((await pg.fileAttachments.findById(adminCtx, cleanFileId))?.scan_status).toBe('CLEAN');
    expect((await pg.examSessions.findById(adminCtx, staleSessId))?.session_state).toBe('expired');
    expect(mailer.getDeliveryLog().length).toBeGreaterThanOrEqual(1);
    expect((await pg.submissions.findById(adminCtx, wSubId))?.grading_status).toBe(
      'needs_manual_review',
    );

    // Second grading run: objective-only immediate_on_submit + existingResult cleared + missing question/version skip
    const objAssessId = generateUuidV7(nowMs++);
    const objSecId = generateUuidV7(nowMs++);
    await pg.assessments.save(adminCtx, {
      id: objAssessId,
      org_id: orgId,
      title: 'Obj Worker',
      description: '',
      lifecycle_state: 'active',
      scheduled_start_at_ms: null,
      scheduled_end_at_ms: null,
      duration_seconds: 1800,
      grace_period_seconds: 60,
      max_attempts: 1,
      passing_score_percent: 50,
      navigation_mode: 'free',
      shuffle_questions: false,
      shuffle_options: false,
      seb_required: false,
      seb_validation_mode: 'dynamic_ck',
      seb_config_template_json: null,
      seb_config_key_hash: null,
      proctoring_policy_json: {
        enabled: false,
        webcam_snapshots_enabled: false,
        snapshot_interval_sec: 60,
        require_proctoring_clearance: false,
        rules: [],
      },
      result_release_mode: 'immediate_on_submit',
      blind_grading: true,
      require_proctoring_clearance: false,
      created_by: creatorId,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    });
    await pg.assessments.saveSection(adminCtx, {
      id: objSecId,
      org_id: orgId,
      assessment_id: objAssessId,
      title: 'OS1',
      sort_order: 0,
      section_duration_seconds: null,
      pick_random_count: null,
      min_passing_percent: null,
    });
    const objAq1 = generateUuidV7(nowMs++);
    const objAq2 = generateUuidV7(nowMs++);
    await pg.assessments.replaceSectionItems(adminCtx, objAssessId, objSecId, [
      {
        id: objAq1,
        org_id: orgId,
        assessment_id: objAssessId,
        section_id: objSecId,
        question_id: qMcqId,
        question_version_id: qMcqVerId,
        sort_order: 0,
        marks_override: 10,
        negative_marks_override: 0,
        partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
      },
      {
        id: objAq2,
        org_id: orgId,
        assessment_id: objAssessId,
        section_id: objSecId,
        question_id: qLong1Id,
        question_version_id: qLong1VerId,
        sort_order: 1,
        marks_override: 10,
        negative_marks_override: 0,
        partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
      },
    ]);
    const objAssignId = generateUuidV7(nowMs++);
    await pg.assignments.upsertMany(adminCtx, [
      {
        id: objAssignId,
        org_id: orgId,
        assessment_id: objAssessId,
        candidate_user_id: cand1Id,
        assignment_status: 'in_progress',
        extra_time_seconds: 0,
        extra_time_percent: 0,
        max_attempts_override: null,
        attempts_used: 1,
        window_start_override_ms: null,
        window_end_override_ms: null,
        access_code_hash: null,
        created_at_ms: nowMs,
      },
    ]);
    const objSessId = generateUuidV7(nowMs++);
    const objSess: ExamSessionEntity = {
      id: objSessId,
      org_id: orgId,
      assessment_id: objAssessId,
      assignment_id: objAssignId,
      candidate_user_id: cand1Id,
      attempt_number: 1,
      randomization_seed: '3'.repeat(64),
      blueprint_json: { sections: [] },
      session_state: 'active',
      seb_verified: true,
      started_at_ms: nowMs,
      server_deadline_at_ms: nowMs + 10_000,
      last_heartbeat_at_ms: nowMs,
      last_client_seq: 1,
      client_ip_encrypted: null,
      version: 1,
      created_at_ms: nowMs,
      updated_at_ms: nowMs,
    };
    await pg.examSessions.save(adminCtx, objSess);
    const objSubId = generateUuidV7(nowMs++);
    const objSub: SubmissionEntity = {
      id: objSubId,
      org_id: orgId,
      exam_session_id: objSessId,
      assessment_id: objAssessId,
      candidate_user_id: cand1Id,
      idempotency_key: objSubId,
      submission_trigger: 'candidate_submit',
      grading_status: 'pending',
      snapshot_file_id: null,
      snapshot_sha256: '4'.repeat(64),
      submitted_at_ms: nowMs,
    };
    await pg.submissions.commitSubmissionAtomic(adminCtx, {
      session: { ...objSess, session_state: 'submitted' },
      expectedSessionVersion: 1,
      submission: objSub,
    });
    // Pre-existing result with integrity_verdict: 'cleared' and published_at_ms: null
    await pg.results.save(adminCtx, {
      id: generateUuidV7(nowMs++),
      org_id: orgId,
      submission_id: objSubId,
      assessment_id: objAssessId,
      candidate_user_id: cand1Id,
      pseudonym_subject_hash: cryptoAdapter.sha256Hex(`${orgId}:${cand1Id}`),
      raw_score: 0,
      max_possible_score: 10,
      percentage: 0,
      passed: false,
      item_scores_json: [],
      integrity_verdict: 'cleared',
      is_published: false,
      scorecard_file_id: null,
      graded_at_ms: nowMs,
      published_at_ms: null,
    });

    // Existing result with integrity_verdict: 'clear' (on wSubId already saved above)
    await pg.results.save(adminCtx, {
      ...(await pg.results.findBySubmissionId(adminCtx, wSubId))!,
      integrity_verdict: 'clear',
    });
    await pg.jobQueue.enqueue('grading.evaluateSubmission', { orgId, submissionId: wSubId });
    const summaryClear = await drainPendingJobs(workerDeps);
    expect(summaryClear.completed).toBe(1);

    // Skip missing question on objAq2 so only objAq1 (mcq_single) scores -> publishNow=true, auto_graded
    const realMcq = (await pg.questions.findById(adminCtx, qMcqId))!;
    const spyOnce = vi
      .spyOn(pg.questions, 'findById')
      .mockResolvedValueOnce(realMcq)
      .mockResolvedValueOnce(null);
    await pg.jobQueue.enqueue('grading.evaluateSubmission', { orgId, submissionId: objSubId });

    const summaryObj = await drainPendingJobs({
      pg,
      crypto: cryptoAdapter,
      mailer,
      storage,
      scanner,
      codeRunner,
    });
    spyOnce.mockRestore();
    expect(summaryObj.completed).toBe(1);
    expect((await pg.submissions.findById(adminCtx, objSubId))?.grading_status).toBe('auto_graded');

    // Missing assessment during evaluateSubmission + non-Error throw in custom handler
    const assessSpy = vi.spyOn(pg.assessments, 'findById').mockResolvedValueOnce(null);
    await pg.jobQueue.enqueue('grading.evaluateSubmission', { orgId, submissionId: objSubId });
    await pg.jobQueue.enqueue('bank.importQti', { url: 'x' });
    const summaryErr = await drainPendingJobs(workerDeps, {
      batchSize: 10,
      handlers: {
        'bank.importQti': async () => {
          throw 'non-error string failure';
        },
      },
    });
    assessSpy.mockRestore();
    expect(summaryErr.failed).toBe(2);
  });
});
