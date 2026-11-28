import { formatEnvelopeAad, type PostgresAdapter } from '@quizsentinel/adapters';
import type { AnswerKey } from '@quizsentinel/domain';
import {
  createTenantContext,
  evaluatePassingStatus,
  generateUuidV7,
  scoreQuestionResponse,
} from '@quizsentinel/domain';
import type {
  CodeExecutionPort,
  CryptoPort,
  DomainJobName,
  MailerPort,
  MalwareScannerPort,
  ObjectStoragePort,
} from '@quizsentinel/ports';

export interface WorkerDeps {
  readonly pg: PostgresAdapter;
  readonly crypto: CryptoPort;
  readonly mailer: MailerPort;
  readonly storage: ObjectStoragePort;
  readonly scanner: MalwareScannerPort;
  readonly codeRunner: CodeExecutionPort;
  readonly clock?: () => number;
}

export type WorkerJobHandler = (payload: Record<string, unknown>) => Promise<void>;

export interface DrainJobsOptions {
  readonly batchSize?: number;
  readonly handlers?: Partial<Record<DomainJobName, WorkerJobHandler>>;
}

export interface DrainJobsSummary {
  readonly claimed: number;
  readonly completed: number;
  readonly failed: number;
  readonly processedJobIds: readonly string[];
}

function buildSystemTenantCtx(orgId: string, actorUserId: string) {
  return createTenantContext({
    orgId,
    actorUserId,
    roles: ['ORG_ADMIN'],
    sessionId: generateUuidV7(),
    sessionEpoch: 0,
    traceId: generateUuidV7(),
  });
}

async function handleEvaluateSubmission(
  deps: WorkerDeps,
  payload: Record<string, unknown>,
  nowMs: number,
): Promise<void> {
  const orgId = String(payload['orgId']);
  const submissionId = String(payload['submissionId']);
  const ctx = buildSystemTenantCtx(orgId, orgId);

  const submission = await deps.pg.submissions.findById(ctx, submissionId);
  if (!submission) {
    throw new Error(`Submission '${submissionId}' not found`);
  }

  const assessment = await deps.pg.assessments.findById(ctx, submission.assessment_id);
  if (!assessment) {
    throw new Error(`Assessment '${submission.assessment_id}' not found`);
  }

  const [assessmentQuestions, answers, existingResult] = await Promise.all([
    deps.pg.assessments.listAssessmentQuestions(ctx, assessment.id),
    deps.pg.answers.listBySession(ctx, submission.exam_session_id),
    deps.pg.results.findBySubmissionId(ctx, submission.id),
  ]);

  const answerByAqId = new Map(answers.map((a) => [a.assessment_question_id, a]));
  const itemScores = [];
  let rawScore = 0;
  let maxPossibleScore = 0;
  let needsManual = false;

  for (const aq of assessmentQuestions) {
    const q = await deps.pg.questions.findById(ctx, aq.question_id);
    const qv = await deps.pg.questions.findVersionById(ctx, aq.question_version_id);
    if (!q || !qv) {
      continue;
    }
    const answer = answerByAqId.get(aq.id) ?? null;
    const answerKey = qv.answer_key_encrypted
      ? (JSON.parse(
          await deps.crypto.decryptEnvelope(
            qv.answer_key_encrypted,
            formatEnvelopeAad(orgId, 'question_version', qv.id, 1),
            '',
          ),
        ) as AnswerKey)
      : null;

    let codingTestResults;
    if (
      q.question_type === 'coding' &&
      qv.coding_spec_json !== null &&
      answer?.response_payload_json.code_language &&
      answer.response_payload_json.code_source
    ) {
      const exec = await deps.codeRunner.executeBatch({
        language: answer.response_payload_json.code_language,
        sourceCode: answer.response_payload_json.code_source,
        spec: qv.coding_spec_json,
      });
      codingTestResults = qv.coding_spec_json.test_cases.map((tc) => {
        const res = exec.results.find((r) => r.testId === tc.test_id);
        return { weight: tc.weight, passed: res?.passed ?? false };
      });
    }

    const scored = scoreQuestionResponse({
      questionType: q.question_type,
      maxMarks: aq.marks_override,
      negativeMarks: aq.negative_marks_override,
      msqMode: aq.partial_credit_rule_json.msq_mode,
      allOptions: qv.options_json,
      answerKey,
      response: answer ? answer.response_payload_json : null,
      codingTestResults,
    });

    if (scored.requiresManualGrading) {
      needsManual = true;
    }
    rawScore += scored.awardedMarks;
    maxPossibleScore += scored.maxMarks;
    itemScores.push({
      assessment_question_id: aq.id,
      question_version_id: aq.question_version_id,
      awarded_marks: scored.awardedMarks,
      max_marks: scored.maxMarks,
      requires_manual_grading: scored.requiresManualGrading,
    });
  }

  const passing = evaluatePassingStatus({
    rawScore,
    maxPossibleScore,
    passingScorePercent: assessment.passing_score_percent,
    sectionResults: [],
    requireProctoringClearance: assessment.require_proctoring_clearance,
    proctoringCleared:
      existingResult?.integrity_verdict === 'clear' ||
      existingResult?.integrity_verdict === 'cleared',
  });

  const publishNow = assessment.result_release_mode === 'immediate_on_submit' && !needsManual;
  await deps.pg.results.save(ctx, {
    id: existingResult?.id ?? generateUuidV7(nowMs),
    org_id: orgId,
    submission_id: submission.id,
    assessment_id: assessment.id,
    candidate_user_id: submission.candidate_user_id,
    pseudonym_subject_hash: deps.crypto.sha256Hex(`${orgId}:${submission.candidate_user_id}`),
    raw_score: rawScore,
    max_possible_score: maxPossibleScore,
    percentage: passing.percentage,
    passed: passing.passed,
    item_scores_json: itemScores,
    integrity_verdict: existingResult?.integrity_verdict ?? (assessment.require_proctoring_clearance ? 'pending_review' : 'clear'),
    is_published: existingResult?.is_published ?? publishNow,
    scorecard_file_id: existingResult?.scorecard_file_id ?? null,
    graded_at_ms: nowMs,
    published_at_ms: existingResult?.published_at_ms ?? (publishNow ? nowMs : null),
  });

  await deps.pg.submissions.updateGradingStatus(
    ctx,
    submission.id,
    needsManual ? 'needs_manual_review' : 'auto_graded',
  );
}

async function handleScanMalware(
  deps: WorkerDeps,
  payload: Record<string, unknown>,
): Promise<void> {
  const orgId = String(payload['orgId']);
  const fileId = String(payload['fileId']);
  const ctx = buildSystemTenantCtx(orgId, orgId);
  const file = await deps.pg.fileAttachments.findById(ctx, fileId);
  if (!file) {
    throw new Error(`File '${fileId}' not found`);
  }
  const bytes = await deps.storage.getObjectBytes(file.object_key);
  if (!bytes) {
    throw new Error(`Object '${file.object_key}' missing from storage`);
  }
  const scan = await deps.scanner.scanBytes(bytes, file.mime_type);
  await deps.pg.fileAttachments.save(ctx, {
    ...file,
    scan_status: scan.status,
  });
}

async function handleSweepExpiredSessions(deps: WorkerDeps, nowMs: number): Promise<void> {
  await deps.pg.withPlatformAdminTx(async (tx) => {
    await tx.query(
      `UPDATE exam_sessions
       SET session_state = 'expired', version = version + 1, updated_at_ms = $1
       WHERE session_state IN ('active', 'paused') AND server_deadline_at_ms < $1`,
      [nowMs],
    );
  });
}

async function handleDispatchEmail(
  deps: WorkerDeps,
  payload: Record<string, unknown>,
): Promise<void> {
  await deps.mailer.send({
    to: String(payload['to']),
    from: String(payload['from']),
    subject: String(payload['subject']),
    html: String(payload['html']),
    text: String(payload['text']),
  });
}

export async function drainPendingJobs(
  deps: WorkerDeps,
  options: DrainJobsOptions = {},
): Promise<DrainJobsSummary> {
  const batchSize = options.batchSize ?? 25;
  const nowMs = (deps.clock ?? Date.now)();

  const defaultHandlers: Partial<Record<DomainJobName, WorkerJobHandler>> = {
    'grading.evaluateSubmission': (payload) => handleEvaluateSubmission(deps, payload, nowMs),
    'file.scanMalware': (payload) => handleScanMalware(deps, payload),
    'session.sweepExpired': () => handleSweepExpiredSessions(deps, nowMs),
    'notification.dispatchEmail': (payload) => handleDispatchEmail(deps, payload),
  };

  const mergedHandlers = { ...defaultHandlers, ...options.handlers };
  const claimedJobs = await deps.pg.jobQueue.claimNextJobs(batchSize);

  let completed = 0;
  let failed = 0;
  const processedJobIds: string[] = [];

  for (const job of claimedJobs) {
    processedJobIds.push(job.jobId);
    const handler = mergedHandlers[job.name];
    if (!handler) {
      await deps.pg.jobQueue.failJob(job.jobId, `No handler registered for job '${job.name}'`);
      failed++;
      continue;
    }
    try {
      await handler(job.payload);
      await deps.pg.jobQueue.completeJob(job.jobId);
      completed++;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await deps.pg.jobQueue.failJob(job.jobId, message);
      failed++;
    }
  }

  return {
    claimed: claimedJobs.length,
    completed,
    failed,
    processedJobIds,
  };
}
