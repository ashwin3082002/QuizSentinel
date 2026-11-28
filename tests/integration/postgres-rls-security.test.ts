import { PGlite } from '@electric-sql/pglite';
import { createPostgresAdapter } from '@quizsentinel/adapters';
import type {
  AssessmentEntity,
  AssessmentQuestionEntity,
  AssessmentSectionEntity,
  CandidateAssignmentEntity,
  ExamSessionEntity,
  FileAttachmentEntity,
  IntegrationConfigurationEntity,
  NotificationEntity,
  OrganizationEntity,
  OrganizationMembershipEntity,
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
  createTenantContext,
  generateUuidV7,
} from '@quizsentinel/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE_TS = 1_740_000_000_000;
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeOrg(id: string, slug: string, name: string): OrganizationEntity {
  return {
    id,
    slug,
    name,
    status: 'active',
    data_residency_region: 'US',
    plan_tier: 'institution',
    dek_key_id: `dek-${slug}`,
    branding_json: { brand_primary: '#1E3A8A' },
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
    created_at_ms: BASE_TS,
    updated_at_ms: BASE_TS,
  };
}

function makeUser(id: string, emailHmac: string): UserEntity {
  return {
    id,
    external_auth_provider: null,
    external_auth_subject: null,
    email_encrypted: `enc-${id}`,
    email_hmac: emailHmac,
    display_name_encrypted: `name-${id}`,
    password_hash: 'argon2id$hash',
    mfa_enabled: false,
    mfa_secret_encrypted: null,
    user_dek_id: `udek-${id}`,
    session_epoch: 0,
    status: 'active',
    created_at_ms: BASE_TS,
    updated_at_ms: BASE_TS,
  };
}

describe('Postgres RLS & Security Integration (PGlite)', () => {
  const orgAId = generateUuidV7(BASE_TS + 1);
  const orgBId = generateUuidV7(BASE_TS + 2);
  const userAId = generateUuidV7(BASE_TS + 3);
  const userBId = generateUuidV7(BASE_TS + 4);
  const roleAId = generateUuidV7(BASE_TS + 5);
  const roleBId = generateUuidV7(BASE_TS + 6);

  const ctxA = createTenantContext({
    orgId: orgAId,
    actorUserId: userAId,
    roles: ['ORG_ADMIN'],
    sessionId: generateUuidV7(BASE_TS + 7),
    sessionEpoch: 0,
    traceId: 'trace-rls-a',
  });

  const ctxB = createTenantContext({
    orgId: orgBId,
    actorUserId: userBId,
    roles: ['ORG_ADMIN'],
    sessionId: generateUuidV7(BASE_TS + 8),
    sessionEpoch: 0,
    traceId: 'trace-rls-b',
  });

  let adapter: Awaited<ReturnType<typeof createPostgresAdapter>>;

  beforeAll(async () => {
    const pglite = new PGlite();
    adapter = await createPostgresAdapter(pglite);

    await adapter.platformAdmin.createOrganization(makeOrg(orgAId, 'org-alpha', 'Alpha University'));
    await adapter.platformAdmin.createOrganization(makeOrg(orgBId, 'org-beta', 'Beta Institute'));
    await adapter.users.save(makeUser(userAId, SHA_A));
    await adapter.users.save(makeUser(userBId, SHA_B));

    const memA: OrganizationMembershipEntity = {
      id: generateUuidV7(BASE_TS + 9),
      org_id: orgAId,
      user_id: userAId,
      role_id: roleAId,
      role_key: 'ORG_ADMIN',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: BASE_TS,
      updated_at_ms: BASE_TS,
    };
    const memB: OrganizationMembershipEntity = {
      id: generateUuidV7(BASE_TS + 10),
      org_id: orgBId,
      user_id: userBId,
      role_id: roleBId,
      role_key: 'ORG_ADMIN',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: BASE_TS,
      updated_at_ms: BASE_TS,
    };
    await adapter.memberships.save(ctxA, memA);
    await adapter.memberships.save(ctxB, memB);
  });

  afterAll(async () => {
    await adapter.pglite.close();
  });

  it('bootstraps default PGlite instance with all 21 core tables, roles, and FORCE RLS', async () => {
    const standalone = await createPostgresAdapter();
    try {
      const rolesRes = await standalone.pglite.query<{ rolname: string; rolbypassrls: boolean }>(
        "SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('quizsentinel_app', 'quizsentinel_platform_admin') ORDER BY rolname",
      );
      expect(rolesRes.rows).toEqual([
        { rolname: 'quizsentinel_app', rolbypassrls: false },
        { rolname: 'quizsentinel_platform_admin', rolbypassrls: true },
      ]);

      const expectedRlsTables = [
        'organizations',
        'users',
        'roles',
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
        'integration_configurations',
        'audit_logs',
        'notifications',
        'files_and_attachments',
      ];

      const rlsRes = await standalone.pglite.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
         WHERE relnamespace = 'public'::regnamespace
           AND relname = ANY($1::text[])`,
        [expectedRlsTables],
      );
      expect(rlsRes.rows).toHaveLength(expectedRlsTables.length);
      for (const row of rlsRes.rows) {
        expect(row.relrowsecurity).toBe(true);
        expect(row.relforcerowsecurity).toBe(true);
      }
    } finally {
      await standalone.pglite.close();
    }
  });

  it('rejects missing or invalid app.current_org_id under quizsentinel_app', async () => {
    await adapter.pglite.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE quizsentinel_app');
      await tx.query("SELECT set_config('app.current_org_id', '', true)");

      const orgRows = await tx.query('SELECT id FROM organizations');
      expect(orgRows.rows).toHaveLength(0);

      const userRows = await tx.query('SELECT id FROM users');
      expect(userRows.rows).toHaveLength(0);

      await expect(
        tx.query(
          `INSERT INTO question_categories (id, org_id, parent_category_id, kind, name, slug, sort_order, created_at_ms)
           VALUES ($1, $2, NULL, 'category', 'Blocked', 'blocked', 0, $3)`,
          [generateUuidV7(BASE_TS + 20), orgAId, BASE_TS],
        ),
      ).rejects.toThrow();
    });

    await adapter.pglite.transaction(async (tx) => {
      await tx.exec('SET LOCAL ROLE quizsentinel_app');
      await tx.query("SELECT set_config('app.current_org_id', 'not-a-valid-uuid', true)");
      const orgRows = await tx.query('SELECT id FROM organizations');
      expect(orgRows.rows).toHaveLength(0);
    });
  });

  it('isolates Org A and Org B across all tenant-scoped repositories and direct SQL', async () => {
    const catA: QuestionCategoryEntity = {
      id: generateUuidV7(BASE_TS + 30),
      org_id: orgAId,
      parent_category_id: null,
      kind: 'subject',
      name: 'Org A Math',
      slug: 'org-a-math',
      sort_order: 0,
      created_at_ms: BASE_TS,
    };
    const catB: QuestionCategoryEntity = {
      id: generateUuidV7(BASE_TS + 31),
      org_id: orgBId,
      parent_category_id: null,
      kind: 'subject',
      name: 'Org B Physics',
      slug: 'org-b-physics',
      sort_order: 0,
      created_at_ms: BASE_TS,
    };
    await adapter.categories.save(ctxA, catA);
    await adapter.categories.save(ctxB, catB);

    const qAId = generateUuidV7(BASE_TS + 32);
    const qAvId = generateUuidV7(BASE_TS + 33);
    const qA: QuestionEntity = {
      id: qAId,
      org_id: orgAId,
      primary_category_id: catA.id,
      question_type: 'mcq_single',
      difficulty: 'easy',
      status: 'active',
      latest_version_id: qAvId,
      latest_version_number: 1,
      title_summary: 'Org A Question',
      tag_slugs: ['alpha'],
      created_by: userAId,
      created_at_ms: BASE_TS,
      updated_at_ms: BASE_TS,
    };
    const qAv: QuestionVersionEntity = {
      id: qAvId,
      org_id: orgAId,
      question_id: qAId,
      version_number: 1,
      content_hash_sha256: SHA_A,
      prompt_body: 'Alpha prompt',
      prompt_file_id: null,
      options_json: [{ option_id: 'a', label_html: 'A' }],
      answer_key_encrypted: 'secret-a',
      coding_spec_json: null,
      grading_rubric_json: [],
      is_locked: false,
      created_by: userAId,
      created_at_ms: BASE_TS,
    };
    await adapter.questions.saveQuestionAndVersion(ctxA, qA, qAv);

    const assessA: AssessmentEntity = {
      id: generateUuidV7(BASE_TS + 34),
      org_id: orgAId,
      title: 'Org A Exam',
      description: 'Desc',
      lifecycle_state: 'published',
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
      created_by: userAId,
      created_at_ms: BASE_TS,
      updated_at_ms: BASE_TS,
    };
    await adapter.assessments.save(ctxA, assessA);

    const secA: AssessmentSectionEntity = {
      id: generateUuidV7(BASE_TS + 35),
      org_id: orgAId,
      assessment_id: assessA.id,
      title: 'Sec 1',
      sort_order: 0,
      section_duration_seconds: null,
      pick_random_count: null,
      min_passing_percent: null,
    };
    await adapter.assessments.saveSection(ctxA, secA);

    const aqA: AssessmentQuestionEntity = {
      id: generateUuidV7(BASE_TS + 36),
      org_id: orgAId,
      assessment_id: assessA.id,
      section_id: secA.id,
      question_id: qA.id,
      question_version_id: qAv.id,
      sort_order: 0,
      marks_override: 5,
      negative_marks_override: 0,
      partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
    };
    await adapter.assessments.replaceSectionItems(ctxA, assessA.id, secA.id, [aqA]);

    const assignA: CandidateAssignmentEntity = {
      id: generateUuidV7(BASE_TS + 37),
      org_id: orgAId,
      assessment_id: assessA.id,
      candidate_user_id: userAId,
      assignment_status: 'assigned',
      extra_time_seconds: 0,
      extra_time_percent: 0,
      max_attempts_override: null,
      attempts_used: 0,
      window_start_override_ms: null,
      window_end_override_ms: null,
      access_code_hash: null,
      created_at_ms: BASE_TS,
    };
    await adapter.assignments.upsertMany(ctxA, [assignA]);

    const sessA: ExamSessionEntity = {
      id: generateUuidV7(BASE_TS + 38),
      org_id: orgAId,
      assessment_id: assessA.id,
      assignment_id: assignA.id,
      candidate_user_id: userAId,
      attempt_number: 1,
      randomization_seed: SHA_A,
      blueprint_json: {
        sections: [
          {
            section_id: secA.id,
            assessment_question_ids: [aqA.id],
            option_orders: { [aqA.id]: ['a'] },
          },
        ],
      },
      session_state: 'active',
      seb_verified: true,
      started_at_ms: BASE_TS,
      server_deadline_at_ms: BASE_TS + 1_800_000,
      last_heartbeat_at_ms: BASE_TS,
      last_client_seq: 1,
      client_ip_encrypted: null,
      version: 1,
      created_at_ms: BASE_TS,
      updated_at_ms: BASE_TS,
    };
    await adapter.examSessions.save(ctxA, sessA);

    await adapter.answers.upsertBatch(ctxA, [
      {
        id: generateUuidV7(BASE_TS + 39),
        org_id: orgAId,
        exam_session_id: sessA.id,
        assessment_question_id: aqA.id,
        question_version_id: qAv.id,
        response_payload_json: { selected_option_ids: ['a'] },
        attachment_file_id: null,
        is_flagged_for_review: false,
        client_seq: 1,
        time_spent_ms: 1000,
        saved_at_ms: BASE_TS,
      },
    ]);

    const subA: SubmissionEntity = {
      id: generateUuidV7(BASE_TS + 40),
      org_id: orgAId,
      exam_session_id: sessA.id,
      assessment_id: assessA.id,
      candidate_user_id: userAId,
      idempotency_key: 'rls-sub-a',
      submission_trigger: 'candidate_submit',
      grading_status: 'auto_graded',
      snapshot_file_id: null,
      snapshot_sha256: SHA_A,
      submitted_at_ms: BASE_TS + 1000,
    };
    await adapter.submissions.commitSubmissionAtomic(ctxA, {
      session: { ...sessA, session_state: 'submitted', updated_at_ms: BASE_TS + 1000 },
      expectedSessionVersion: 1,
      submission: subA,
    });

    const resA: ResultEntity = {
      id: generateUuidV7(BASE_TS + 41),
      org_id: orgAId,
      submission_id: subA.id,
      assessment_id: assessA.id,
      candidate_user_id: null,
      pseudonym_subject_hash: SHA_A,
      raw_score: 5,
      max_possible_score: 5,
      percentage: 100,
      passed: true,
      item_scores_json: [
        {
          assessment_question_id: aqA.id,
          question_version_id: qAv.id,
          awarded_marks: 5,
          max_marks: 5,
          requires_manual_grading: false,
        },
      ],
      integrity_verdict: 'clear',
      is_published: false,
      scorecard_file_id: null,
      graded_at_ms: BASE_TS + 2000,
      published_at_ms: null,
    };
    await adapter.results.save(ctxA, resA);

    const proctorA: ProctoringEventEntity = {
      id: generateUuidV7(BASE_TS + 42),
      org_id: orgAId,
      exam_session_id: sessA.id,
      assessment_id: assessA.id,
      event_type: 'TAB_BLUR',
      severity: 'low',
      source: 'browser',
      client_seq: 1,
      occurred_at_ms: BASE_TS + 500,
      metadata_json: {},
      evidence_file_id: null,
      entry_hash: SHA_A,
    };
    await adapter.proctoringEvents.appendBatch(ctxA, [proctorA]);

    const sebA: SebSessionDataEntity = {
      id: generateUuidV7(BASE_TS + 43),
      org_id: orgAId,
      exam_session_id: sessA.id,
      assessment_id: assessA.id,
      validation_mode: 'dynamic_ck',
      expected_config_key_hash: SHA_A,
      expected_browser_exam_key_hash: null,
      challenge_nonce: 'nonce-org-a-00000001',
      last_verified_url_hash: null,
      verification_status: 'verified',
      verified_at_ms: BASE_TS,
    };
    await adapter.sebSessions.save(ctxA, sebA);

    const fileA: FileAttachmentEntity = {
      id: generateUuidV7(BASE_TS + 44),
      org_id: orgAId,
      uploader_user_id: userAId,
      purpose: 'question_media',
      storage_bucket: 'bucket-a',
      object_key: 'org-a/file.png',
      mime_type: 'image/png',
      byte_size: 128,
      sha256_digest: SHA_A,
      scan_status: 'CLEAN',
      encryption_dek_id: null,
      retention_expires_at_ms: null,
      created_at_ms: BASE_TS,
    };
    await adapter.fileAttachments.save(ctxA, fileA);

    const notifA: NotificationEntity = {
      id: generateUuidV7(BASE_TS + 45),
      org_id: orgAId,
      recipient_user_id: userAId,
      channel: 'email',
      template_key: 'invite',
      payload_json: {},
      delivery_status: 'queued',
      delivery_priority: 'normal',
      provider_message_id: null,
      retry_count: 0,
      created_at_ms: BASE_TS,
    };
    await adapter.notifications.save(ctxA, notifA);

    const integPlatform: IntegrationConfigurationEntity = {
      id: generateUuidV7(BASE_TS + 46),
      org_id: null,
      category: 'email',
      provider_key: 'ses',
      override_policy: 'optional',
      is_enabled: true,
      config_public_json: { region: 'us-east-1' },
      secrets_envelope_encrypted: null,
      secret_key_version: 1,
      last_tested_at_ms: null,
      updated_at_ms: BASE_TS,
    };
    await adapter.platformAdmin.upsertPlatformIntegrationConfig(integPlatform);

    const integOrgA: IntegrationConfigurationEntity = {
      ...integPlatform,
      id: generateUuidV7(BASE_TS + 47),
      org_id: orgAId,
      provider_key: 'postmark',
    };
    await adapter.integrationConfigs.upsertOrgConfig(ctxA, integOrgA);

    // Org B cannot see ANY of Org A's records via repository ports
    expect(await adapter.organizations.findById(ctxB, orgAId)).toBeNull();
    expect(await adapter.memberships.findByUserAndOrg(userAId, orgBId)).toBeNull();
    expect((await adapter.memberships.listByOrg(ctxB, { limit: 10 })).items.map((m) => m.org_id)).toEqual([
      orgBId,
    ]);
    expect(await adapter.categories.listByOrg(ctxB)).toEqual([catB]);
    expect(await adapter.questions.findById(ctxB, qA.id)).toBeNull();
    expect(await adapter.questions.findVersionById(ctxB, qAv.id)).toBeNull();
    expect(await adapter.questions.listVersions(ctxB, qA.id)).toEqual([]);
    expect(await adapter.assessments.findById(ctxB, assessA.id)).toBeNull();
    expect(await adapter.assessments.listSections(ctxB, assessA.id)).toEqual([]);
    expect(await adapter.assessments.listAssessmentQuestions(ctxB, assessA.id)).toEqual([]);
    expect(await adapter.assignments.findForCandidate(ctxB, assessA.id, userAId)).toBeNull();
    expect(await adapter.examSessions.findById(ctxB, sessA.id)).toBeNull();
    expect(await adapter.examSessions.listByAssessment(ctxB, assessA.id)).toEqual([]);
    expect(await adapter.examSessions.countByAssessment(ctxB, assessA.id)).toBe(0);
    expect(await adapter.answers.listBySession(ctxB, sessA.id)).toEqual([]);
    expect(await adapter.submissions.findBySessionId(ctxB, sessA.id)).toBeNull();
    expect(await adapter.submissions.findById(ctxB, subA.id)).toBeNull();
    expect(await adapter.results.findBySubmissionId(ctxB, subA.id)).toBeNull();
    expect(await adapter.proctoringEvents.listBySession(ctxB, sessA.id)).toEqual([]);
    expect(await adapter.sebSessions.findBySessionId(ctxB, sessA.id)).toBeNull();
    expect(await adapter.fileAttachments.findById(ctxB, fileA.id)).toBeNull();
    expect((await adapter.notifications.listByRecipient(ctxB, userAId, { limit: 10 })).items).toEqual(
      [],
    );

    // Org B sees platform default integration config, NOT Org A's override
    const orgBConfigs = await adapter.integrationConfigs.listEffectiveForOrg(ctxB);
    expect(orgBConfigs.map((c) => c.org_id)).toEqual([null]);

    // Direct SQL inside Org B tenant tx: users RLS prevents seeing userA, roles/integrations block platform writes, and cross-org insert fails
    await adapter.withTenantTx(orgBId, async (tx) => {
      const usersVisible = await tx.query<{ id: string }>('SELECT id FROM users ORDER BY id');
      expect(usersVisible.rows.map((r) => r.id)).toEqual([userBId]);

      await expect(
        tx.query(
          `INSERT INTO roles (id, org_id, role_key, display_name, is_system_role, created_at_ms)
           VALUES ($1, NULL, 'CUSTOM', 'Invalid Platform Role', false, $2)`,
          [generateUuidV7(BASE_TS + 48), BASE_TS],
        ),
      ).rejects.toThrow();

      await expect(
        tx.query(
          `INSERT INTO question_categories (id, org_id, parent_category_id, kind, name, slug, sort_order, created_at_ms)
           VALUES ($1, $2, NULL, 'topic', 'Forged', 'forged', 0, $3)`,
          [generateUuidV7(BASE_TS + 49), orgAId, BASE_TS],
        ),
      ).rejects.toThrow();
    });
  });

  it('enforces nested same-tenant reuse, transaction rollback, and cross-tenant transaction rejection', async () => {
    await expect(
      adapter.withTenantTx(orgAId, async () => {
        return adapter.withTenantTx(orgBId, async () => 'should-not-run');
      }),
    ).rejects.toMatchObject({
      code: 'CROSS_TENANT_TRANSACTION',
      httpStatus: 403,
    } satisfies Partial<DomainError>);

    const catRollbackId = generateUuidV7(BASE_TS + 60);
    await expect(
      adapter.unitOfWork.runInTenantTransaction(ctxA, async () => {
        await adapter.categories.save(ctxA, {
          id: catRollbackId,
          org_id: orgAId,
          parent_category_id: null,
          kind: 'topic',
          name: 'Temp Rollback',
          slug: 'temp-rollback',
          sort_order: 99,
          created_at_ms: BASE_TS,
        });
        throw new Error('force-rollback');
      }),
    ).rejects.toThrow('force-rollback');

    const catsAfter = await adapter.categories.listByOrg(ctxA);
    expect(catsAfter.some((c) => c.id === catRollbackId)).toBe(false);
  });

  it('enforces append-only immutability on audit_logs and proctoring_events and detects hash chain tampering', async () => {
    const a1 = await adapter.auditLogs.append(ctxA, {
      org_id: orgAId,
      actor_user_id: userAId,
      actor_role: 'ORG_ADMIN',
      action: 'ORG_CREATED',
      target_entity: 'organization',
      target_id: orgAId,
      correlation_id: 'corr-1',
      occurred_at_ms: BASE_TS + 100,
      pii_payload_encrypted: null,
    });
    expect(a1.prev_hash).toBe(GENESIS_HASH_HEX);

    const a2 = await adapter.auditLogs.append(ctxA, {
      org_id: orgAId,
      actor_user_id: userAId,
      actor_role: 'ORG_ADMIN',
      action: 'ASSESSMENT_PUBLISHED',
      target_entity: 'assessment',
      target_id: orgAId,
      correlation_id: 'corr-2',
      occurred_at_ms: BASE_TS + 200,
      pii_payload_encrypted: 'enc-pii',
    });
    expect(a2.prev_hash).toBe(a1.entry_hash);

    expect(await adapter.auditLogs.verifyChain(ctxA, BASE_TS, BASE_TS + 500)).toBe(true);
    // Window starting after a1 (exercises item.occurred_at_ms >= fromMs false branch on a1)
    expect(await adapter.auditLogs.verifyChain(ctxA, BASE_TS + 150, BASE_TS + 500)).toBe(true);

    // quizsentinel_app cannot UPDATE or DELETE audit_logs or proctoring_events
    await adapter.withTenantTx(orgAId, async (tx) => {
      await expect(
        tx.query('UPDATE audit_logs SET action = $1 WHERE id = $2', ['TAMPERED', a1.id]),
      ).rejects.toThrow();
      await expect(tx.query('DELETE FROM audit_logs WHERE id = $1', [a1.id])).rejects.toThrow();
      await expect(
        tx.query('UPDATE proctoring_events SET event_type = $1', ['TAMPERED']),
      ).rejects.toThrow();
      await expect(tx.query('DELETE FROM proctoring_events')).rejects.toThrow();
    });

    // Tamper entry_hash as superuser/admin and verify verifyChain detects it
    await adapter.pglite.query('UPDATE audit_logs SET entry_hash = $1 WHERE id = $2', [
      'f'.repeat(64),
      a2.id,
    ]);
    expect(await adapter.auditLogs.verifyChain(ctxA, BASE_TS, BASE_TS + 500)).toBe(false);

    // Tamper prev_hash in Org B to exercise the prev_hash mismatch branch of verifyChain
    const b1 = await adapter.auditLogs.append(ctxB, {
      org_id: orgBId,
      actor_user_id: userBId,
      actor_role: 'ORG_ADMIN',
      action: 'ORG_UPDATED',
      target_entity: 'organization',
      target_id: orgBId,
      correlation_id: 'corr-b1',
      occurred_at_ms: BASE_TS + 100,
      pii_payload_encrypted: null,
    });
    await adapter.pglite.query('UPDATE audit_logs SET prev_hash = $1 WHERE id = $2', [
      'e'.repeat(64),
      b1.id,
    ]);
    expect(await adapter.auditLogs.verifyChain(ctxB, BASE_TS, BASE_TS + 500)).toBe(false);

    // Platform-level audit log (ctx = null)
    const p1 = await adapter.auditLogs.append(null, {
      org_id: null,
      actor_user_id: null,
      actor_role: 'PLATFORM_SUPER_ADMIN',
      action: 'PLATFORM_BOOT',
      target_entity: 'platform',
      target_id: 'global',
      correlation_id: 'corr-p1',
      occurred_at_ms: BASE_TS + 300,
      pii_payload_encrypted: null,
    });
    expect(p1.prev_hash).toBe(GENESIS_HASH_HEX);

    const p2 = await adapter.auditLogs.append(null, {
      org_id: null,
      actor_user_id: null,
      actor_role: 'PLATFORM_SUPER_ADMIN',
      action: 'PLATFORM_CONFIG_UPDATED',
      target_entity: 'platform_config',
      target_id: 'email',
      correlation_id: 'corr-p2',
      occurred_at_ms: BASE_TS + 400,
      pii_payload_encrypted: null,
    });
    expect(p2.prev_hash).toBe(p1.entry_hash);
  });
});
