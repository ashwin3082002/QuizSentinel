import { PGlite } from '@electric-sql/pglite';
import { createPostgresAdapter } from '@quizsentinel/adapters';
import type {
  AnswerEntity,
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
import type { SessionRecord } from '@quizsentinel/ports';
import { createTenantContext, generateUuidV7 } from '@quizsentinel/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TS = 1_741_000_000_000;
const SHA_1 = '1'.repeat(64);
const SHA_2 = '2'.repeat(64);
const SHA_3 = '3'.repeat(64);

function makeOrg(id: string, slug: string): OrganizationEntity {
  return {
    id,
    slug,
    name: `Org ${slug}`,
    status: 'active',
    data_residency_region: 'EU',
    plan_tier: 'enterprise',
    dek_key_id: `dek-${slug}`,
    branding_json: { brand_primary: '#0F172A', sender_name: 'QuizSentinel' },
    security_policy_json: {
      require_staff_mfa: true,
      min_password_length: 12,
      public_signup_enabled: false,
      allow_seb_bypass_policy: 'BLOCK_STRICT',
    },
    retention_policy_json: {
      audit_log_retention_days: 730,
      proctoring_media_retention_days: 180,
    },
    created_at_ms: TS,
    updated_at_ms: TS,
  };
}

describe('Postgres Repositories & Runtime Ports Integration (PGlite)', () => {
  const orgId = generateUuidV7(TS + 1);
  const org2Id = generateUuidV7(TS + 2);
  const org3Id = generateUuidV7(TS + 3);
  const userId = generateUuidV7(TS + 4);
  const user2Id = generateUuidV7(TS + 5);
  const user3Id = generateUuidV7(TS + 6);
  const roleId = generateUuidV7(TS + 7);

  const ctx = createTenantContext({
    orgId,
    actorUserId: userId,
    roles: ['ORG_ADMIN'],
    sessionId: generateUuidV7(TS + 8),
    sessionEpoch: 0,
    traceId: 'trace-repo-1',
  });

  let adapter: Awaited<ReturnType<typeof createPostgresAdapter>>;

  beforeAll(async () => {
    adapter = await createPostgresAdapter(new PGlite());
  });

  afterAll(async () => {
    await adapter.pglite.close();
  });

  it('covers organizations and platformAdmin repositories including cursor pagination and suspension', async () => {
    const missingById = await adapter.organizations.findById(ctx, orgId);
    expect(missingById).toBeNull();
    expect(await adapter.organizations.findBySlug('non-existent')).toBeNull();

    const o1 = await adapter.platformAdmin.createOrganization(makeOrg(orgId, 'repo-org-1'));
    const o2 = await adapter.platformAdmin.createOrganization(makeOrg(org2Id, 'repo-org-2'));
    await adapter.platformAdmin.createOrganization(makeOrg(org3Id, 'repo-org-3'));

    expect((await adapter.organizations.findById(ctx, orgId))?.slug).toBe('repo-org-1');
    expect((await adapter.organizations.findBySlug('repo-org-2'))?.id).toBe(o2.id);

    const updated = await adapter.organizations.update(ctx, {
      ...o1,
      name: 'Org Repo 1 Updated',
      updated_at_ms: TS + 10,
    });
    expect(updated.name).toBe('Org Repo 1 Updated');

    const page1 = await adapter.platformAdmin.listOrganizations({ limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(page1.items[1]!.id);

    const page2 = await adapter.platformAdmin.listOrganizations({
      limit: 2,
      cursor: page1.nextCursor!,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();

    await adapter.platformAdmin.suspendOrganization(org3Id);
    expect((await adapter.organizations.findBySlug('repo-org-3'))?.status).toBe('suspended');
  });

  it('covers users and memberships repositories including OIDC lookup, epoch bump, and cursor pagination', async () => {
    expect(await adapter.users.findById(userId)).toBeNull();
    expect(await adapter.users.findByEmailHmac(SHA_1)).toBeNull();
    expect(await adapter.users.findByExternalSubject('google', 'sub-1')).toBeNull();
    expect(await adapter.memberships.findByInviteTokenHash(SHA_1)).toBeNull();

    const u1: UserEntity = {
      id: userId,
      external_auth_provider: 'google',
      external_auth_subject: 'sub-1',
      email_encrypted: 'enc-u1',
      email_hmac: SHA_1,
      display_name_encrypted: 'name-u1',
      password_hash: 'hash-1',
      mfa_enabled: true,
      mfa_secret_encrypted: 'totp-enc',
      user_dek_id: 'udek-1',
      session_epoch: 0,
      status: 'active',
      created_at_ms: TS,
      updated_at_ms: TS,
    };
    const u2: UserEntity = {
      ...u1,
      id: user2Id,
      external_auth_provider: null,
      external_auth_subject: null,
      email_hmac: SHA_2,
      password_hash: null,
      mfa_enabled: false,
      mfa_secret_encrypted: null,
      user_dek_id: null,
    };
    const u3: UserEntity = { ...u2, id: user3Id, email_hmac: SHA_3 };

    await adapter.users.save(u1);
    await adapter.users.save({ ...u1, display_name_encrypted: 'name-u1-v2', updated_at_ms: TS + 5 });
    await adapter.users.save(u2);
    await adapter.users.save(u3);

    expect((await adapter.users.findById(userId))?.display_name_encrypted).toBe('name-u1-v2');
    expect((await adapter.users.findByEmailHmac(SHA_1))?.id).toBe(userId);
    expect((await adapter.users.findByExternalSubject('google', 'sub-1'))?.id).toBe(userId);
    expect(await adapter.users.incrementSessionEpoch(userId)).toBe(1);

    const m1: OrganizationMembershipEntity = {
      id: generateUuidV7(TS + 20),
      org_id: orgId,
      user_id: userId,
      role_id: roleId,
      role_key: 'ORG_ADMIN',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: TS,
      updated_at_ms: TS,
    };
    const m2: OrganizationMembershipEntity = {
      id: generateUuidV7(TS + 21),
      org_id: orgId,
      user_id: user2Id,
      role_id: roleId,
      role_key: 'EXAM_CREATOR',
      membership_status: 'invited',
      invite_token_hash: SHA_2,
      invite_expires_at_ms: TS + 86_400_000,
      external_org_ref: 'ext-org-1',
      created_at_ms: TS + 1,
      updated_at_ms: TS + 1,
    };
    const m3: OrganizationMembershipEntity = {
      id: generateUuidV7(TS + 22),
      org_id: orgId,
      user_id: user3Id,
      role_id: roleId,
      role_key: 'CANDIDATE',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: TS + 2,
      updated_at_ms: TS + 2,
    };

    await adapter.memberships.save(ctx, m1);
    await adapter.memberships.save(ctx, { ...m1, membership_status: 'active', updated_at_ms: TS + 5 });
    await adapter.memberships.save(ctx, m2);
    await adapter.memberships.save(ctx, m3);

    expect((await adapter.memberships.findByUserAndOrg(userId, orgId))?.id).toBe(m1.id);
    expect((await adapter.memberships.findByInviteTokenHash(SHA_2))?.invite_expires_at_ms).toBe(
      TS + 86_400_000,
    );
    expect(await adapter.memberships.listByUser(userId)).toHaveLength(1);

    const mPage1 = await adapter.memberships.listByOrg(ctx, { limit: 2 });
    expect(mPage1.items).toHaveLength(2);
    expect(mPage1.hasMore).toBe(true);
    const mPage2 = await adapter.memberships.listByOrg(ctx, {
      limit: 2,
      cursor: mPage1.nextCursor!,
    });
    expect(mPage2.items).toHaveLength(1);
    expect(mPage2.hasMore).toBe(false);
  });

  it('covers categories, questions, and question versions with filters and coding_spec_json variants', async () => {
    const catId = generateUuidV7(TS + 30);
    const cat: QuestionCategoryEntity = {
      id: catId,
      org_id: orgId,
      parent_category_id: null,
      kind: 'category',
      name: 'Algorithms',
      slug: 'algorithms',
      sort_order: 1,
      created_at_ms: TS,
    };
    await adapter.categories.save(ctx, cat);
    await adapter.categories.save(ctx, { ...cat, name: 'Algorithms & DS', sort_order: 2 });
    expect((await adapter.categories.listByOrg(ctx))[0]?.name).toBe('Algorithms & DS');

    const catToDeleteId = generateUuidV7(TS + 31);
    await adapter.categories.save(ctx, { ...cat, id: catToDeleteId, slug: 'temp', sort_order: 3 });
    await adapter.categories.delete(ctx, catToDeleteId);
    expect(await adapter.categories.listByOrg(ctx)).toHaveLength(1);

    expect(await adapter.questions.findById(ctx, generateUuidV7(TS + 32))).toBeNull();
    expect(await adapter.questions.findVersionById(ctx, generateUuidV7(TS + 33))).toBeNull();

    const q1Id = generateUuidV7(TS + 34);
    const q1v1Id = generateUuidV7(TS + 35);
    const q1v2Id = generateUuidV7(TS + 36);
    const q2Id = generateUuidV7(TS + 37);
    const q2v1Id = generateUuidV7(TS + 38);

    const q1: QuestionEntity = {
      id: q1Id,
      org_id: orgId,
      primary_category_id: catId,
      question_type: 'coding',
      difficulty: 'medium',
      status: 'draft',
      latest_version_id: q1v1Id,
      latest_version_number: 1,
      title_summary: 'Binary Search Tree',
      tag_slugs: ['trees'],
      created_by: userId,
      created_at_ms: TS,
      updated_at_ms: TS,
    };
    const q1v1: QuestionVersionEntity = {
      id: q1v1Id,
      org_id: orgId,
      question_id: q1Id,
      version_number: 1,
      content_hash_sha256: SHA_1,
      prompt_body: 'Draft prompt',
      prompt_file_id: null,
      options_json: [],
      answer_key_encrypted: null,
      coding_spec_json: null,
      grading_rubric_json: [],
      is_locked: false,
      created_by: userId,
      created_at_ms: TS,
    };
    await adapter.questions.saveQuestionAndVersion(ctx, q1, q1v1);

    const q1v2: QuestionVersionEntity = {
      ...q1v1,
      id: q1v2Id,
      version_number: 2,
      content_hash_sha256: SHA_2,
      prompt_body: 'Updated coding prompt',
      coding_spec_json: {
        allowed_languages: ['typescript'],
        starter_code: { typescript: 'export function solve() {}' },
        cpu_limit_ms: 1500,
        wall_limit_ms: 4000,
        memory_limit_mb: 128,
        test_cases: [{ test_id: 't1', stdin: '1', expected_stdout: '1', weight: 1, is_hidden: false }],
      },
      is_locked: true,
      created_at_ms: TS + 10,
    };
    await adapter.questions.saveQuestionAndVersion(
      ctx,
      {
        ...q1,
        status: 'active',
        latest_version_id: q1v2Id,
        latest_version_number: 2,
        updated_at_ms: TS + 10,
      },
      q1v2,
    );

    const q2: QuestionEntity = {
      ...q1,
      id: q2Id,
      latest_version_id: q2v1Id,
      latest_version_number: 1,
      status: 'active',
      title_summary: 'Graph Traversal',
    };
    const q2v1: QuestionVersionEntity = {
      ...q1v1,
      id: q2v1Id,
      question_id: q2Id,
    };
    await adapter.questions.saveQuestionAndVersion(ctx, q2, q2v1);

    expect((await adapter.questions.findById(ctx, q1Id))?.latest_version_number).toBe(2);
    expect((await adapter.questions.findVersionById(ctx, q1v2Id))?.coding_spec_json?.allowed_languages).toEqual([
      'typescript',
    ]);
    expect(await adapter.questions.listVersions(ctx, q1Id)).toHaveLength(2);

    const allPage = await adapter.questions.list(ctx, { limit: 1 });
    expect(allPage.hasMore).toBe(true);
    const nextPage = await adapter.questions.list(ctx, {
      limit: 1,
      cursor: allPage.nextCursor!,
    });
    expect(nextPage.items).toHaveLength(1);

    const filtered = await adapter.questions.list(ctx, {
      limit: 10,
      categoryId: catId,
      status: 'active',
      search: 'Binary',
    });
    expect(filtered.items.map((q) => q.id)).toEqual([q1Id]);
  });

  it('covers assessments, sections, items, assignments, examSessions (CAS), answers, submissions, and results', async () => {
    const missingAssess = await adapter.assessments.findById(ctx, generateUuidV7(TS + 40));
    expect(missingAssess).toBeNull();

    const assess1Id = generateUuidV7(TS + 41);
    const assess2Id = generateUuidV7(TS + 42);
    const baseAssess: AssessmentEntity = {
      id: assess1Id,
      org_id: orgId,
      title: 'Midterm 1',
      description: 'First',
      lifecycle_state: 'draft',
      scheduled_start_at_ms: null,
      scheduled_end_at_ms: null,
      duration_seconds: 3600,
      grace_period_seconds: 60,
      max_attempts: 2,
      passing_score_percent: 60,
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
      result_release_mode: 'manual_release',
      blind_grading: true,
      require_proctoring_clearance: false,
      created_by: userId,
      created_at_ms: TS,
      updated_at_ms: TS,
    };
    await adapter.assessments.save(ctx, baseAssess);
    await adapter.assessments.save(ctx, {
      ...baseAssess,
      lifecycle_state: 'published',
      scheduled_start_at_ms: TS + 1000,
      scheduled_end_at_ms: TS + 100_000,
      seb_required: true,
      seb_config_template_json: {
        allow_quit: false,
        allow_video_capture: false,
        allow_audio_capture: false,
        allowed_displays_max_number: 1,
        allow_display_builtin: true,
        enable_url_filter: true,
        url_filter_rules: [],
        unsupported_os_policy: 'BLOCK_STRICT',
        allowed_bek_hashes: [],
      },
      seb_config_key_hash: SHA_1,
      updated_at_ms: TS + 10,
    });
    await adapter.assessments.save(ctx, { ...baseAssess, id: assess2Id, title: 'Midterm 2' });

    const fetchedAssess = await adapter.assessments.findById(ctx, assess1Id);
    expect(fetchedAssess?.scheduled_start_at_ms).toBe(TS + 1000);
    expect(fetchedAssess?.seb_config_template_json?.allow_display_builtin).toBe(true);

    const aPage1 = await adapter.assessments.list(ctx, { limit: 1 });
    expect(aPage1.hasMore).toBe(true);
    const aPage2 = await adapter.assessments.list(ctx, { limit: 1, cursor: aPage1.nextCursor! });
    expect(aPage2.items).toHaveLength(1);

    const secId = generateUuidV7(TS + 43);
    const sectionNulls: AssessmentSectionEntity = {
      id: secId,
      org_id: orgId,
      assessment_id: assess1Id,
      title: 'Part A',
      sort_order: 0,
      section_duration_seconds: null,
      pick_random_count: null,
      min_passing_percent: null,
    };
    await adapter.assessments.saveSection(ctx, sectionNulls);
    await adapter.assessments.saveSection(ctx, {
      ...sectionNulls,
      section_duration_seconds: 900,
      pick_random_count: 1,
      min_passing_percent: 50,
    });
    const sections = await adapter.assessments.listSections(ctx, assess1Id);
    expect(sections[0]?.section_duration_seconds).toBe(900);
    expect(sections[0]?.pick_random_count).toBe(1);
    expect(sections[0]?.min_passing_percent).toBe(50);

    const existingQuestions = await adapter.questions.list(ctx, { limit: 10 });
    const q = existingQuestions.items[0]!;
    const aq1: AssessmentQuestionEntity = {
      id: generateUuidV7(TS + 44),
      org_id: orgId,
      assessment_id: assess1Id,
      section_id: secId,
      question_id: q.id,
      question_version_id: q.latest_version_id,
      sort_order: 0,
      marks_override: 10,
      negative_marks_override: 0,
      partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
    };
    await adapter.assessments.replaceSectionItems(ctx, assess1Id, secId, [aq1]);
    expect(await adapter.assessments.listAssessmentQuestions(ctx, assess1Id)).toHaveLength(1);

    // Assignments
    expect(await adapter.assignments.findForCandidate(ctx, assess1Id, userId)).toBeNull();
    const assign1: CandidateAssignmentEntity = {
      id: generateUuidV7(TS + 45),
      org_id: orgId,
      assessment_id: assess1Id,
      candidate_user_id: userId,
      assignment_status: 'assigned',
      extra_time_seconds: 0,
      extra_time_percent: 0,
      max_attempts_override: null,
      attempts_used: 0,
      window_start_override_ms: null,
      window_end_override_ms: null,
      access_code_hash: null,
      created_at_ms: TS,
    };
    const assign2: CandidateAssignmentEntity = {
      id: generateUuidV7(TS + 46),
      org_id: orgId,
      assessment_id: assess1Id,
      candidate_user_id: user2Id,
      assignment_status: 'assigned',
      extra_time_seconds: 300,
      extra_time_percent: 25,
      max_attempts_override: 3,
      attempts_used: 1,
      window_start_override_ms: TS + 500,
      window_end_override_ms: TS + 50_000,
      access_code_hash: SHA_2,
      created_at_ms: TS + 1,
    };
    await adapter.assignments.upsertMany(ctx, [assign1, assign2]);
    await adapter.assignments.upsertMany(ctx, [{ ...assign1, assignment_status: 'in_progress' }]);

    expect((await adapter.assignments.findForCandidate(ctx, assess1Id, user2Id))?.max_attempts_override).toBe(3);
    const assignPage1 = await adapter.assignments.listByAssessment(ctx, assess1Id, { limit: 1 });
    expect(assignPage1.hasMore).toBe(true);
    const assignPage2 = await adapter.assignments.listByAssessment(ctx, assess1Id, {
      limit: 1,
      cursor: assignPage1.nextCursor!,
    });
    expect(assignPage2.items).toHaveLength(1);

    // Exam sessions + CAS
    const sessId = generateUuidV7(TS + 47);
    expect(await adapter.examSessions.findById(ctx, sessId)).toBeNull();
    const sess: ExamSessionEntity = {
      id: sessId,
      org_id: orgId,
      assessment_id: assess1Id,
      assignment_id: assign1.id,
      candidate_user_id: userId,
      attempt_number: 1,
      randomization_seed: SHA_1,
      blueprint_json: {
        sections: [{ section_id: secId, assessment_question_ids: [aq1.id], option_orders: {} }],
      },
      session_state: 'active',
      seb_verified: true,
      started_at_ms: TS,
      server_deadline_at_ms: TS + 3_600_000,
      last_heartbeat_at_ms: TS,
      last_client_seq: 0,
      client_ip_encrypted: 'enc-ip',
      version: 1,
      created_at_ms: TS,
      updated_at_ms: TS,
    };
    await adapter.examSessions.save(ctx, sess);
    await adapter.examSessions.save(ctx, { ...sess, last_heartbeat_at_ms: TS + 100 });
    expect((await adapter.examSessions.findById(ctx, sessId))?.last_heartbeat_at_ms).toBe(TS + 100);

    expect(await adapter.examSessions.saveWithCas(ctx, { ...sess, last_client_seq: 2 }, 1)).toBe(true);
    expect(await adapter.examSessions.saveWithCas(ctx, { ...sess, last_client_seq: 3 }, 1)).toBe(false);
    expect(await adapter.examSessions.countByAssessment(ctx, assess1Id)).toBe(1);
    expect(await adapter.examSessions.listByAssessment(ctx, assess1Id)).toHaveLength(1);

    // Answers monotonic client_seq guard
    const ansBase: AnswerEntity = {
      id: generateUuidV7(TS + 48),
      org_id: orgId,
      exam_session_id: sessId,
      assessment_question_id: aq1.id,
      question_version_id: q.latest_version_id,
      response_payload_json: { text_response: 'v5' },
      attachment_file_id: null,
      is_flagged_for_review: false,
      client_seq: 5,
      time_spent_ms: 5000,
      saved_at_ms: TS + 500,
    };
    await adapter.answers.upsertBatch(ctx, [ansBase]);
    await adapter.answers.upsertBatch(ctx, [
      { ...ansBase, response_payload_json: { text_response: 'stale-v3' }, client_seq: 3 },
    ]);
    expect((await adapter.answers.listBySession(ctx, sessId))[0]?.response_payload_json.text_response).toBe(
      'v5',
    );
    await adapter.answers.upsertBatch(ctx, [
      { ...ansBase, response_payload_json: { text_response: 'newer-v6' }, client_seq: 6 },
    ]);
    expect((await adapter.answers.listBySession(ctx, sessId))[0]?.response_payload_json.text_response).toBe(
      'newer-v6',
    );

    // Submissions atomic commit, conflict, deduplication, and grading status update
    expect(await adapter.submissions.findBySessionId(ctx, sessId)).toBeNull();
    const subId = generateUuidV7(TS + 49);
    expect(await adapter.submissions.findById(ctx, subId)).toBeNull();

    const submission: SubmissionEntity = {
      id: subId,
      org_id: orgId,
      exam_session_id: sessId,
      assessment_id: assess1Id,
      candidate_user_id: userId,
      idempotency_key: 'idem-submit-1',
      submission_trigger: 'candidate_submit',
      grading_status: 'pending',
      snapshot_file_id: null,
      snapshot_sha256: SHA_1,
      submitted_at_ms: TS + 1000,
    };

    await expect(
      adapter.submissions.commitSubmissionAtomic(ctx, {
        session: { ...sess, session_state: 'submitted', updated_at_ms: TS + 1000 },
        expectedSessionVersion: 99,
        submission,
      }),
    ).rejects.toMatchObject({ code: 'SESSION_VERSION_CONFLICT', httpStatus: 409 });

    const commit1 = await adapter.submissions.commitSubmissionAtomic(ctx, {
      session: { ...sess, session_state: 'submitted', updated_at_ms: TS + 1000 },
      expectedSessionVersion: 2,
      submission,
    });
    expect(commit1.deduplicated).toBe(false);

    const commit2 = await adapter.submissions.commitSubmissionAtomic(ctx, {
      session: { ...sess, session_state: 'submitted', updated_at_ms: TS + 1000 },
      expectedSessionVersion: 2,
      submission: { ...submission, id: generateUuidV7(TS + 50) },
    });
    expect(commit2.deduplicated).toBe(true);
    expect(commit2.submission.id).toBe(subId);

    await adapter.submissions.updateGradingStatus(ctx, subId, 'graded');
    expect((await adapter.submissions.findById(ctx, subId))?.grading_status).toBe('graded');
    expect((await adapter.submissions.findBySessionId(ctx, sessId))?.id).toBe(subId);

    // Results (blinded + published) and cursor pagination
    expect(await adapter.results.findBySubmissionId(ctx, subId)).toBeNull();
    const res1: ResultEntity = {
      id: generateUuidV7(TS + 51),
      org_id: orgId,
      submission_id: subId,
      assessment_id: assess1Id,
      candidate_user_id: null,
      pseudonym_subject_hash: SHA_1,
      raw_score: 8,
      max_possible_score: 10,
      percentage: 80,
      passed: true,
      item_scores_json: [
        {
          assessment_question_id: aq1.id,
          question_version_id: q.latest_version_id,
          awarded_marks: 8,
          max_marks: 10,
          requires_manual_grading: false,
        },
      ],
      integrity_verdict: 'clear',
      is_published: false,
      scorecard_file_id: null,
      graded_at_ms: TS + 2000,
      published_at_ms: null,
    };
    await adapter.results.save(ctx, res1);
    await adapter.results.save(ctx, {
      ...res1,
      candidate_user_id: userId,
      is_published: true,
      published_at_ms: TS + 3000,
    });
    expect((await adapter.results.findBySubmissionId(ctx, subId))?.published_at_ms).toBe(TS + 3000);

    // Create a second session/submission/result for cursor pagination
    const sess2Id = generateUuidV7(TS + 52);
    const sess2: ExamSessionEntity = { ...sess, id: sess2Id, attempt_number: 2 };
    await adapter.examSessions.save(ctx, sess2);
    const sub2Id = generateUuidV7(TS + 53);
    const sub2: SubmissionEntity = { ...submission, id: sub2Id, exam_session_id: sess2Id };
    await adapter.submissions.commitSubmissionAtomic(ctx, {
      session: { ...sess2, session_state: 'submitted' },
      expectedSessionVersion: 1,
      submission: sub2,
    });
    await adapter.results.save(ctx, {
      ...res1,
      id: generateUuidV7(TS + 54),
      submission_id: sub2Id,
      is_published: false,
      published_at_ms: null,
    });

    const rPage1 = await adapter.results.listByAssessment(ctx, assess1Id, { limit: 1 });
    expect(rPage1.hasMore).toBe(true);
    const rPage2 = await adapter.results.listByAssessment(ctx, assess1Id, {
      limit: 1,
      cursor: rPage1.nextCursor!,
    });
    expect(rPage2.items).toHaveLength(1);
  });

  it('covers proctoringEvents, sebSessions, integrationConfigs, fileAttachments, and notifications', async () => {
    const sessId = generateUuidV7(TS + 60);
    const assessId = generateUuidV7(TS + 61);
    const assignId = generateUuidV7(TS + 62);

    await adapter.assessments.save(ctx, {
      id: assessId,
      org_id: orgId,
      title: 'SEB Exam',
      description: '',
      lifecycle_state: 'published',
      scheduled_start_at_ms: null,
      scheduled_end_at_ms: null,
      duration_seconds: 1800,
      grace_period_seconds: 60,
      max_attempts: 1,
      passing_score_percent: 50,
      navigation_mode: 'sequential',
      shuffle_questions: true,
      shuffle_options: true,
      seb_required: true,
      seb_validation_mode: 'static_ck_bek',
      seb_config_template_json: null,
      seb_config_key_hash: SHA_1,
      proctoring_policy_json: {
        enabled: true,
        webcam_snapshots_enabled: false,
        snapshot_interval_sec: 60,
        require_proctoring_clearance: false,
        rules: [],
      },
      result_release_mode: 'after_window_close',
      blind_grading: false,
      require_proctoring_clearance: false,
      created_by: userId,
      created_at_ms: TS,
      updated_at_ms: TS,
    });
    await adapter.assignments.upsertMany(ctx, [
      {
        id: assignId,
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
        created_at_ms: TS,
      },
    ]);
    await adapter.examSessions.save(ctx, {
      id: sessId,
      org_id: orgId,
      assessment_id: assessId,
      assignment_id: assignId,
      candidate_user_id: userId,
      attempt_number: 1,
      randomization_seed: SHA_1,
      blueprint_json: { sections: [] },
      session_state: 'created',
      seb_verified: false,
      started_at_ms: TS,
      server_deadline_at_ms: TS + 1800_000,
      last_heartbeat_at_ms: TS,
      last_client_seq: 0,
      client_ip_encrypted: null,
      version: 1,
      created_at_ms: TS,
      updated_at_ms: TS,
    });

    const pev: ProctoringEventEntity = {
      id: generateUuidV7(TS + 63),
      org_id: orgId,
      exam_session_id: sessId,
      assessment_id: assessId,
      event_type: 'FULLSCREEN_EXIT',
      severity: 'high',
      source: 'seb',
      client_seq: 1,
      occurred_at_ms: TS + 100,
      metadata_json: { reason: 'esc' },
      evidence_file_id: null,
      entry_hash: SHA_1,
    };
    await adapter.proctoringEvents.appendBatch(ctx, [pev]);
    expect(await adapter.proctoringEvents.listBySession(ctx, sessId)).toHaveLength(1);

    expect(await adapter.sebSessions.findBySessionId(ctx, sessId)).toBeNull();
    expect(await adapter.sebSessions.findByChallengeNonce('missing-nonce-0000')).toBeNull();
    const seb: SebSessionDataEntity = {
      id: generateUuidV7(TS + 64),
      org_id: orgId,
      exam_session_id: sessId,
      assessment_id: assessId,
      validation_mode: 'static_ck_bek',
      expected_config_key_hash: SHA_1,
      expected_browser_exam_key_hash: SHA_2,
      challenge_nonce: 'nonce-seb-00000001',
      last_verified_url_hash: null,
      verification_status: 'pending',
      verified_at_ms: null,
    };
    await adapter.sebSessions.save(ctx, seb);
    await adapter.sebSessions.save(ctx, {
      ...seb,
      last_verified_url_hash: SHA_3,
      verification_status: 'verified',
      verified_at_ms: TS + 200,
    });
    expect((await adapter.sebSessions.findBySessionId(ctx, sessId))?.verified_at_ms).toBe(TS + 200);
    expect((await adapter.sebSessions.findByChallengeNonce('nonce-seb-00000001'))?.verification_status).toBe(
      'verified',
    );

    expect(await adapter.integrationConfigs.findPlatformDefault('sms')).toBeNull();
    const platCfg: IntegrationConfigurationEntity = {
      id: generateUuidV7(TS + 65),
      org_id: null,
      category: 'sms',
      provider_key: 'twilio',
      override_policy: 'optional',
      is_enabled: true,
      config_public_json: { sender: 'Quiz' },
      secrets_envelope_encrypted: 'enc-secret',
      secret_key_version: 1,
      last_tested_at_ms: null,
      updated_at_ms: TS,
    };
    await adapter.platformAdmin.upsertPlatformIntegrationConfig(platCfg);
    await adapter.platformAdmin.upsertPlatformIntegrationConfig({
      ...platCfg,
      last_tested_at_ms: TS + 50,
      updated_at_ms: TS + 50,
    });
    expect((await adapter.integrationConfigs.findPlatformDefault('sms'))?.last_tested_at_ms).toBe(
      TS + 50,
    );

    const orgCfg: IntegrationConfigurationEntity = {
      ...platCfg,
      id: generateUuidV7(TS + 66),
      org_id: orgId,
      provider_key: 'vonage',
    };
    await adapter.integrationConfigs.upsertOrgConfig(ctx, orgCfg);
    await adapter.integrationConfigs.upsertOrgConfig(ctx, { ...orgCfg, is_enabled: false });
    expect(await adapter.integrationConfigs.listEffectiveForOrg(ctx)).toHaveLength(2);

    const fileId = generateUuidV7(TS + 67);
    expect(await adapter.fileAttachments.findById(ctx, fileId)).toBeNull();
    const file: FileAttachmentEntity = {
      id: fileId,
      org_id: orgId,
      uploader_user_id: userId,
      purpose: 'scorecard_pdf',
      storage_bucket: 'local',
      object_key: 'scorecards/1.pdf',
      mime_type: 'application/pdf',
      byte_size: 4096,
      sha256_digest: SHA_1,
      scan_status: 'PENDING_SCAN',
      encryption_dek_id: 'dek-1',
      retention_expires_at_ms: null,
      created_at_ms: TS,
    };
    await adapter.fileAttachments.save(ctx, file);
    await adapter.fileAttachments.save(ctx, {
      ...file,
      scan_status: 'CLEAN',
      retention_expires_at_ms: TS + 86_400_000,
    });
    expect((await adapter.fileAttachments.findById(ctx, fileId))?.retention_expires_at_ms).toBe(
      TS + 86_400_000,
    );

    const n1: NotificationEntity = {
      id: generateUuidV7(TS + 68),
      org_id: orgId,
      recipient_user_id: userId,
      channel: 'email',
      template_key: 'result_ready',
      payload_json: { score: 80 },
      delivery_status: 'queued',
      delivery_priority: 'high',
      provider_message_id: null,
      retry_count: 0,
      created_at_ms: TS,
    };
    const n2: NotificationEntity = { ...n1, id: generateUuidV7(TS + 69), created_at_ms: TS + 1 };
    await adapter.notifications.save(ctx, n1);
    await adapter.notifications.save(ctx, {
      ...n1,
      delivery_status: 'sent',
      provider_message_id: 'msg-1',
    });
    await adapter.notifications.save(ctx, n2);

    const nPage1 = await adapter.notifications.listByRecipient(ctx, userId, { limit: 1 });
    expect(nPage1.hasMore).toBe(true);
    const nPage2 = await adapter.notifications.listByRecipient(ctx, userId, {
      limit: 1,
      cursor: nPage1.nextCursor!,
    });
    expect(nPage2.items).toHaveLength(1);
  });

  it('covers sessions, cache, rateLimit, idempotency, jobQueue (SKIP LOCKED), scheduler, and eventBus', async () => {
    // Sessions
    const sId1 = generateUuidV7(TS + 70);
    const sId2 = generateUuidV7(TS + 71);
    expect(await adapter.sessions.getSession(sId1)).toBeNull();
    const rec1: SessionRecord = {
      sessionId: sId1,
      userId,
      activeOrgId: orgId,
      roles: ['ORG_ADMIN'],
      sessionEpoch: 1,
      mfaVerified: true,
      expiresAtMs: TS + 60_000,
    };
    const rec2: SessionRecord = { ...rec1, sessionId: sId2 };
    await adapter.sessions.saveSession(rec1);
    await adapter.sessions.saveSession({ ...rec1, mfaVerified: false });
    await adapter.sessions.saveSession(rec2);
    expect((await adapter.sessions.getSession(sId1))?.mfaVerified).toBe(false);
    await adapter.sessions.revokeSession(sId1);
    expect(await adapter.sessions.getSession(sId1)).toBeNull();
    await adapter.sessions.revokeAllUserSessions(userId);
    expect(await adapter.sessions.getSession(sId2)).toBeNull();

    // Cache (hit, overwrite, delete, expired, JSON)
    expect(await adapter.cache.get('missing')).toBeNull();
    expect(await adapter.cache.getJson<{ ok: boolean }>('missing-json')).toBeNull();
    await adapter.cache.set('k1', 'v1', 60);
    await adapter.cache.set('k1', 'v2', 60);
    expect(await adapter.cache.get('k1')).toBe('v2');
    await adapter.cache.del('k1');
    expect(await adapter.cache.get('k1')).toBeNull();

    await adapter.cache.set('k-exp', 'stale', -1);
    expect(await adapter.cache.get('k-exp')).toBeNull();

    await adapter.cache.setJson('k-json', { count: 42 }, 60);
    expect(await adapter.cache.getJson<{ count: number }>('k-json')).toEqual({ count: 42 });

    // Rate limit (allow, exhaust, expired reset)
    const rl1 = await adapter.rateLimit.consume('bucket-1', 2, 60);
    expect(rl1).toEqual({ allowed: true, remaining: 1, retryAfterSeconds: 0 });
    const rl2 = await adapter.rateLimit.consume('bucket-1', 2, 60);
    expect(rl2).toEqual({ allowed: true, remaining: 0, retryAfterSeconds: 0 });
    const rl3 = await adapter.rateLimit.consume('bucket-1', 2, 60);
    expect(rl3.allowed).toBe(false);
    expect(rl3.remaining).toBe(0);
    expect(rl3.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    await adapter.rateLimit.consume('bucket-exp', 1, -1);
    const rlReset = await adapter.rateLimit.consume('bucket-exp', 1, 60);
    expect(rlReset).toEqual({ allowed: true, remaining: 0, retryAfterSeconds: 0 });

    // Idempotency (new -> in_progress -> mismatch -> completed -> release -> expired)
    expect(await adapter.idempotency.checkOrAcquire('idem:1', 'hash-a', 60)).toEqual({ status: 'new' });
    expect(await adapter.idempotency.checkOrAcquire('idem:1', 'hash-a', 60)).toEqual({
      status: 'in_progress',
    });
    expect(await adapter.idempotency.checkOrAcquire('idem:1', 'hash-b', 60)).toEqual({
      status: 'mismatch',
    });
    await adapter.idempotency.markCompleted('idem:1', 201, '{"ok":true}', 60);
    expect(await adapter.idempotency.checkOrAcquire('idem:1', 'hash-a', 60)).toEqual({
      status: 'completed',
      responseStatus: 201,
      responseBody: '{"ok":true}',
    });
    await adapter.idempotency.release('idem:1');
    expect(await adapter.idempotency.checkOrAcquire('idem:1', 'hash-a', -1)).toEqual({
      status: 'new',
    });
    expect(await adapter.idempotency.checkOrAcquire('idem:1', 'hash-a', 60)).toEqual({
      status: 'new',
    });

    // Job queue (enqueue, idempotencyKey dedup, delaySeconds, claimNextJobs, failJob retry->failed, completeJob)
    expect(await adapter.jobQueue.getJobStatus(generateUuidV7(TS + 80))).toBeNull();
    const j1 = await adapter.jobQueue.enqueue(
      'grading.evaluateSubmission',
      { submissionId: 'sub-1' },
      { idempotencyKey: 'job-idem-1', maxAttempts: 2 },
    );
    const j1Dup = await adapter.jobQueue.enqueue(
      'grading.evaluateSubmission',
      { submissionId: 'sub-1' },
      { idempotencyKey: 'job-idem-1' },
    );
    expect(j1Dup.jobId).toBe(j1.jobId);

    const j2 = await adapter.jobQueue.enqueue('session.sweepExpired', {});
    await adapter.jobQueue.enqueue('notification.dispatchEmail', {}, { delaySeconds: 300 });

    expect(await adapter.jobQueue.getJobStatus(j1.jobId)).toEqual({
      jobId: j1.jobId,
      name: 'grading.evaluateSubmission',
      state: 'queued',
      attempts: 0,
    });

    const claimed1 = await adapter.jobQueue.claimNextJobs(5);
    expect(claimed1.map((j) => j.jobId)).toEqual([j1.jobId, j2.jobId]);

    // j1 fails attempt 1 of 2 -> returns to 'queued'
    await adapter.jobQueue.failJob(j1.jobId, 'transient error');
    expect(await adapter.jobQueue.getJobStatus(j1.jobId)).toEqual({
      jobId: j1.jobId,
      name: 'grading.evaluateSubmission',
      state: 'queued',
      attempts: 1,
      error: 'transient error',
    });

    // Claim j1 again -> attempt 2 of 2 -> failJob marks 'failed'
    const claimed2 = await adapter.jobQueue.claimNextJobs(5);
    expect(claimed2.map((j) => j.jobId)).toEqual([j1.jobId]);
    await adapter.jobQueue.failJob(j1.jobId, 'permanent error');
    expect((await adapter.jobQueue.getJobStatus(j1.jobId))?.state).toBe('failed');

    await adapter.jobQueue.completeJob(j2.jobId);
    expect((await adapter.jobQueue.getJobStatus(j2.jobId))?.state).toBe('completed');

    // Scheduler
    await adapter.scheduler.registerCron('sweep-expired', '* * * * *', 'session.sweepExpired');
    await adapter.scheduler.registerCron('sweep-expired', '*/2 * * * *', 'session.sweepExpired');
    await adapter.scheduler.unregisterCron('sweep-expired');

    // EventBus outbox (tenant + platform null)
    await adapter.eventBus.publishOutboxEvent({
      orgId,
      eventType: 'SUBMISSION_CREATED',
      payload: { submissionId: 'sub-1' },
    });
    await adapter.eventBus.publishOutboxEvent({
      orgId: null,
      eventType: 'ORG_CREATED',
      payload: { orgId },
    });
  });
});
