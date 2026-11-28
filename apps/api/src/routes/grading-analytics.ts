import { formatEnvelopeAad, verifyServiceRequestSignature } from '@quizsentinel/adapters';
import {
  ErrataAdjustmentRequestSchema,
  ManualScoreRequestSchema,
  PaginationQuerySchema,
  PublishResultsRequestSchema,
  type ResultEntity,
  ScoreOverrideRequestSchema,
  UuidSchema,
} from '@quizsentinel/contracts';
import {
  type AnswerKey,
  DomainError,
  type PsychometricItemInput,
  type RegradeItemInput,
  analyzeAssessmentPsychometrics,
  applyErrataRegrade,
  evaluatePassingStatus,
  hasPermission,
} from '@quizsentinel/domain';
import type { TenantContextView } from '@quizsentinel/ports';
import { drainPendingJobs } from '@quizsentinel/worker';
import type { Hono } from 'hono';
import { type ApiDeps, type AppEnv, getNowMs, requireTenantCtx } from '../context.js';
import {
  authNMiddleware,
  parseValidatedBody,
  parseValidatedQuery,
  requirePermission,
  tenantContextMiddleware,
} from '../middleware.js';

const ScoreOverrideWithSubmissionSchema = ScoreOverrideRequestSchema.extend({
  submission_id: UuidSchema.optional(),
}).strict();

function blindCandidateLabel(pseudonymHash: string): string {
  return `GRAD-${pseudonymHash.slice(0, 6).toUpperCase()}`;
}

async function findResultByIdOrSubmission(
  deps: ApiDeps,
  ctx: TenantContextView,
  id: string,
): Promise<ResultEntity | null> {
  const bySubmission = await deps.pg.results.findBySubmissionId(ctx, id);
  if (bySubmission) {
    return bySubmission;
  }
  return deps.pg.withTenantTx(ctx.orgId, async (tx) => {
    const res = await tx.query<Record<string, unknown>>('SELECT * FROM results WHERE id = $1', [
      id,
    ]);
    const row = res.rows[0];
    if (!row) {
      return null;
    }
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
  });
}

function recomputeTotalsAndPassing(
  itemScores: ResultEntity['item_scores_json'],
  passingScorePercent: number,
  requireProctoringClearance: boolean,
  integrityVerdict: ResultEntity['integrity_verdict'],
) {
  let rawScore = 0;
  let maxPossibleScore = 0;
  let stillManual = false;
  for (const item of itemScores) {
    rawScore += item.awarded_marks;
    maxPossibleScore += item.max_marks;
    if (item.requires_manual_grading) {
      stillManual = true;
    }
  }
  const passing = evaluatePassingStatus({
    rawScore,
    maxPossibleScore,
    passingScorePercent,
    sectionResults: [],
    requireProctoringClearance,
    proctoringCleared: integrityVerdict === 'clear' || integrityVerdict === 'cleared',
  });
  return { rawScore, maxPossibleScore, passing, stillManual };
}

export function registerGradingAnalyticsRoutes(app: Hono<AppEnv>, deps: ApiDeps): void {
  const tenantAuth = [authNMiddleware(deps), tenantContextMiddleware(deps)] as const;

  app.get(
    '/api/v1/orgs/:orgId/assessments/:assessId/grading/tasks',
    ...tenantAuth,
    requirePermission('manual_grading', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const query = parseValidatedQuery(c, PaginationQuerySchema);

      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }

      const page = await deps.pg.results.listByAssessment(ctx, assessId, query);
      const tasks = page.items.map((r) => ({
        task_id: r.submission_id,
        result_id: r.id,
        submission_id: r.submission_id,
        candidate_label: assessment.blind_grading
          ? blindCandidateLabel(r.pseudonym_subject_hash)
          : r.candidate_user_id,
        pending_items: r.item_scores_json.filter((item) => item.requires_manual_grading),
        raw_score: r.raw_score,
        max_possible_score: r.max_possible_score,
      }));

      return c.json(
        {
          items: tasks,
          next_cursor: page.nextCursor,
          has_more: page.hasMore,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/assessments/:assessId/grading/tasks/:id/score',
    ...tenantAuth,
    async (c) => {
      const ctx = requireTenantCtx(c);
      if (
        !hasPermission(ctx.roles, 'manual_grading', 'update', ctx.customPermissions) &&
        !hasPermission(ctx.roles, 'manual_grading', 'override', ctx.customPermissions)
      ) {
        throw new DomainError('FORBIDDEN', 403, 'Insufficient permissions for manual grading');
      }
      const assessId = c.req.param('assessId');
      const taskId = c.req.param('id');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, ManualScoreRequestSchema);

      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      const result = await findResultByIdOrSubmission(deps, ctx, taskId);
      if (!result || result.assessment_id !== assessId) {
        throw new DomainError('GRADING_TASK_NOT_FOUND', 404, 'Grading task not found');
      }

      let foundItem = false;
      const updatedItems = result.item_scores_json.map((item) => {
        if (item.assessment_question_id !== body.assessment_question_id) {
          return item;
        }
        foundItem = true;
        return {
          ...item,
          awarded_marks: Math.min(item.max_marks, body.awarded_marks),
          requires_manual_grading: false,
          ...(body.comment !== undefined ? { grader_comment: body.comment } : {}),
        };
      });
      if (!foundItem) {
        throw new DomainError('QUESTION_NOT_IN_SUBMISSION', 404, 'Question not found in submission');
      }

      const { rawScore, maxPossibleScore, passing, stillManual } = recomputeTotalsAndPassing(
        updatedItems,
        assessment.passing_score_percent,
        assessment.require_proctoring_clearance,
        result.integrity_verdict,
      );

      const saved = await deps.pg.results.save(ctx, {
        ...result,
        raw_score: rawScore,
        max_possible_score: maxPossibleScore,
        percentage: passing.percentage,
        passed: passing.passed,
        item_scores_json: updatedItems,
        graded_at_ms: nowMs,
      });

      await deps.pg.submissions.updateGradingStatus(
        ctx,
        result.submission_id,
        stillManual ? 'needs_manual_review' : 'graded',
      );

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'MANUAL_GRADE_RECORDED',
        target_entity: 'result',
        target_id: saved.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json(
        {
          result_id: saved.id,
          submission_id: saved.submission_id,
          candidate_label: assessment.blind_grading
            ? blindCandidateLabel(saved.pseudonym_subject_hash)
            : saved.candidate_user_id,
          raw_score: saved.raw_score,
          max_possible_score: saved.max_possible_score,
          percentage: saved.percentage,
          passed: saved.passed,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/assessments/:assessId/grading/override',
    ...tenantAuth,
    requirePermission('manual_grading', 'override'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, ScoreOverrideWithSubmissionSchema);
      const targetSubmissionId = body.submission_id ?? c.req.query('submission_id');
      if (!targetSubmissionId) {
        throw new DomainError('MISSING_SUBMISSION_ID', 400, 'submission_id is required for override');
      }

      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      const result = await findResultByIdOrSubmission(deps, ctx, targetSubmissionId);
      if (!result || result.assessment_id !== assessId) {
        throw new DomainError('RESULT_NOT_FOUND', 404, 'Result not found');
      }

      let found = false;
      const updatedItems = result.item_scores_json.map((item) => {
        if (item.assessment_question_id !== body.assessment_question_id) {
          return item;
        }
        found = true;
        return {
          ...item,
          awarded_marks: body.new_awarded_marks,
          requires_manual_grading: false,
          grader_comment: body.reason,
        };
      });
      if (!found) {
        throw new DomainError('QUESTION_NOT_IN_SUBMISSION', 404, 'Question not found in result');
      }

      const { rawScore, maxPossibleScore, passing } = recomputeTotalsAndPassing(
        updatedItems,
        assessment.passing_score_percent,
        assessment.require_proctoring_clearance,
        result.integrity_verdict,
      );

      const saved = await deps.pg.results.save(ctx, {
        ...result,
        raw_score: rawScore,
        max_possible_score: maxPossibleScore,
        percentage: passing.percentage,
        passed: passing.passed,
        item_scores_json: updatedItems,
        graded_at_ms: nowMs,
      });

      const encryptedReason = (
        await deps.crypto.encryptEnvelope(
          JSON.stringify({ reason: body.reason, assessment_question_id: body.assessment_question_id }),
          formatEnvelopeAad(ctx.orgId, 'audit_log', saved.id, 1),
        )
      ).ciphertext;

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'SCORE_OVERRIDE',
        target_entity: 'result',
        target_id: saved.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: encryptedReason,
      });

      return c.json(
        {
          result_id: saved.id,
          raw_score: saved.raw_score,
          max_possible_score: saved.max_possible_score,
          percentage: saved.percentage,
          passed: saved.passed,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/assessments/:assessId/regrade',
    ...tenantAuth,
    async (c) => {
      const ctx = requireTenantCtx(c);
      if (
        !hasPermission(ctx.roles, 'manual_grading', 'override', ctx.customPermissions) &&
        !hasPermission(ctx.roles, 'manual_grading', 'execute', ctx.customPermissions)
      ) {
        throw new DomainError('FORBIDDEN', 403, 'Insufficient permissions to apply errata regrade');
      }
      const assessId = c.req.param('assessId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, ErrataAdjustmentRequestSchema);

      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      const aqList = await deps.pg.assessments.listAssessmentQuestions(ctx, assessId);
      const targetAq = aqList.find((item) => item.id === body.assessment_question_id);
      if (!targetAq) {
        throw new DomainError('ASSESSMENT_QUESTION_NOT_FOUND', 404, 'Question not in assessment');
      }
      const [targetQuestion, targetVersion] = await Promise.all([
        deps.pg.questions.findById(ctx, targetAq.question_id),
        deps.pg.questions.findVersionById(ctx, targetAq.question_version_id),
      ]);
      const targetAnswerKey = targetVersion!.answer_key_encrypted
        ? (JSON.parse(
            await deps.crypto.decryptEnvelope(
              targetVersion!.answer_key_encrypted,
              formatEnvelopeAad(ctx.orgId, 'question_version', targetVersion!.id, 1),
              '',
            ),
          ) as AnswerKey)
        : null;

      const resultsPage = await deps.pg.results.listByAssessment(ctx, assessId, { limit: 100 });
      let regradedCount = 0;

      for (const result of resultsPage.items) {
        const submission = await deps.pg.submissions.findById(ctx, result.submission_id);
        const answers = await deps.pg.answers.listBySession(ctx, submission!.exam_session_id);
        const ansMap = new Map(answers.map((a) => [a.assessment_question_id, a]));

        const regradeInputs: RegradeItemInput[] = result.item_scores_json.map((item) => ({
          assessmentQuestionId: item.assessment_question_id,
          questionVersionId: item.question_version_id,
          currentAwardedMarks: item.awarded_marks,
          currentMaxMarks: item.max_marks,
          scoreInput: {
            questionType: targetQuestion!.question_type,
            maxMarks: targetAq.marks_override,
            negativeMarks: targetAq.negative_marks_override,
            msqMode: targetAq.partial_credit_rule_json.msq_mode,
            allOptions: targetVersion!.options_json,
            answerKey: targetAnswerKey,
            response: ansMap.get(item.assessment_question_id)?.response_payload_json ?? null,
          },
        }));

        const adjusted = applyErrataRegrade(regradeInputs, body);
        const updatedItems = result.item_scores_json.map((orig, idx) => ({
          ...orig,
          awarded_marks: adjusted[idx]!.awardedMarks,
          max_marks: adjusted[idx]!.maxMarks,
        }));
        const { rawScore, maxPossibleScore, passing } = recomputeTotalsAndPassing(
          updatedItems,
          assessment.passing_score_percent,
          assessment.require_proctoring_clearance,
          result.integrity_verdict,
        );
        await deps.pg.results.save(ctx, {
          ...result,
          raw_score: rawScore,
          max_possible_score: maxPossibleScore,
          percentage: passing.percentage,
          passed: passing.passed,
          item_scores_json: updatedItems,
          graded_at_ms: nowMs,
        });
        regradedCount++;
      }

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'ERRATA_REGRADE_APPLIED',
        target_entity: 'assessment',
        target_id: assessId,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json({ regraded_count: regradedCount, rule_type: body.rule_type }, 200);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/assessments/:assessId/results/publish',
    ...tenantAuth,
    requirePermission('results', 'publish'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, PublishResultsRequestSchema);

      const page = await deps.pg.results.listByAssessment(ctx, assessId, { limit: 100 });
      const targetIds = body.submission_ids ? new Set(body.submission_ids) : null;
      let publishedCount = 0;

      for (const result of page.items) {
        if (!body.publish_all && (!targetIds || !targetIds.has(result.submission_id))) {
          continue;
        }
        await deps.pg.results.save(ctx, {
          ...result,
          is_published: true,
          published_at_ms: result.published_at_ms ?? nowMs,
        });
        publishedCount++;
      }

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'RESULTS_PUBLISHED',
        target_entity: 'assessment',
        target_id: assessId,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json({ published_count: publishedCount }, 200);
    },
  );

  app.get(
    '/api/v1/orgs/:orgId/assessments/:assessId/results',
    ...tenantAuth,
    requirePermission('results', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const query = parseValidatedQuery(c, PaginationQuerySchema);
      const page = await deps.pg.results.listByAssessment(ctx, assessId, query);
      return c.json(
        {
          items: page.items,
          next_cursor: page.nextCursor,
          has_more: page.hasMore,
        },
        200,
      );
    },
  );

  app.get(
    '/api/v1/orgs/:orgId/assessments/:assessId/item-analysis',
    ...tenantAuth,
    requirePermission('results', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const [aqList, resultsPage] = await Promise.all([
        deps.pg.assessments.listAssessmentQuestions(ctx, assessId),
        deps.pg.results.listByAssessment(ctx, assessId, { limit: 100 }),
      ]);

      const candidateTotalScores = resultsPage.items.map((r) => r.raw_score);
      const scoreMatrix = resultsPage.items.map((r) =>
        aqList.map(
          (aq) =>
            r.item_scores_json.find((entry) => entry.assessment_question_id === aq.id)
              ?.awarded_marks ?? 0,
        ),
      );
      const itemInputs: PsychometricItemInput[] = aqList.map((aq, colIdx) => ({
        assessmentQuestionId: aq.id,
        maxScore: aq.marks_override,
        itemScores: scoreMatrix.map((row) => row[colIdx]!),
      }));

      const summary = analyzeAssessmentPsychometrics({
        itemInputs,
        candidateTotalScores,
        scoreMatrix,
      });

      return c.json(
        {
          assessment_id: assessId,
          sample_size: summary.sampleSize,
          insufficient_sample: summary.insufficientSample,
          cronbach_alpha: summary.cronbachAlpha,
          items: summary.items.map((item) => ({
            assessment_question_id: item.assessmentQuestionId,
            difficulty_index: item.difficultyIndex.value,
            difficulty_flag: item.difficultyIndex.flag,
            kelley_discrimination: item.kelleyDiscrimination.value,
            discrimination_flag: item.kelleyDiscrimination.flag,
            point_biserial: item.pointBiserial.value,
            correlation_flag: item.pointBiserial.flag,
          })),
        },
        200,
      );
    },
  );

  app.get(
    '/api/v1/candidate/results/:id',
    ...tenantAuth,
    requirePermission('results', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const id = c.req.param('id');
      const result = await findResultByIdOrSubmission(deps, ctx, id);
      if (!result) {
        throw new DomainError('RESULT_NOT_FOUND', 404, 'Result not found');
      }
      if (result.candidate_user_id !== ctx.actorUserId) {
        throw new DomainError('FORBIDDEN', 403, 'Result belongs to another candidate');
      }
      if (!result.is_published) {
        throw new DomainError('RESULT_NOT_PUBLISHED', 403, 'Result has not been published yet');
      }
      return c.json(result, 200);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/users/:userId/erase',
    ...tenantAuth,
    requirePermission('org_users', 'delete'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const userId = c.req.param('userId');
      const nowMs = getNowMs(deps);

      const membership = await deps.pg.memberships.findByUserAndOrg(userId, ctx.orgId);
      if (!membership) {
        throw new DomainError(
          'MEMBER_NOT_FOUND',
          404,
          'User does not belong to this organization',
        );
      }

      const user = (await deps.pg.users.findById(userId))!;
      if (user.external_auth_subject === 'PLATFORM_SUPER_ADMIN') {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Platform super admin accounts cannot be erased via organization endpoint',
        );
      }

      if (membership.role_key === 'ORG_ADMIN') {
        const remainingAdmins = await deps.pg.withTenantTx(ctx.orgId, async (tx) => {
          const res = await tx.query<{ cnt: string }>(
            "SELECT COUNT(*)::text AS cnt FROM organization_memberships WHERE org_id = $1 AND role_key = 'ORG_ADMIN' AND membership_status = 'active' AND user_id <> $2",
            [ctx.orgId, userId],
          );
          return Number.parseInt(res.rows[0]!.cnt, 10);
        });
        if (remainingAdmins === 0) {
          throw new DomainError(
            'LAST_ORG_ADMIN_GUARD',
            409,
            'Cannot erase the final active ORG_ADMIN in the organization',
          );
        }
      }

      if (user.user_dek_id !== null) {
        await deps.userDeks.shredUserDek(user.user_dek_id);
      }

      await deps.pg.users.save({
        ...user,
        password_hash: null,
        mfa_secret_encrypted: null,
        user_dek_id: null,
        status: 'erased',
        session_epoch: user.session_epoch + 1,
        updated_at_ms: nowMs,
      });
      await deps.pg.sessions.revokeAllUserSessions(userId);
      await deps.pg.memberships.save(ctx, {
        ...membership,
        membership_status: 'revoked',
        updated_at_ms: nowMs,
      });

      await deps.pg.withTenantTx(ctx.orgId, async (tx) => {
        await tx.query(
          'UPDATE results SET candidate_user_id = NULL WHERE candidate_user_id = $1 AND org_id = $2',
          [userId, ctx.orgId],
        );
      });

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'USER_GDPR_CRYPTO_SHREDDED',
        target_entity: 'user',
        target_id: userId,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json({ user_id: userId, erased: true, crypto_shredded: true }, 200);
    },
  );

  app.post('/api/v1/internal/jobs/drain', async (c) => {
    const rawBody = await c.req.text();
    const serviceId = c.req.header('x-qs-service-id') ?? '';
    const timestampHeader = c.req.header('x-qs-timestamp') ?? '';
    const nonceHeader = c.req.header('x-qs-nonce') ?? '';
    const signatureHeader =
      c.req.header('x-qs-service-sig') ?? c.req.header('x-qs-signature') ?? '';

    const verified = verifyServiceRequestSignature({
      serviceSecret: deps.internalJobSecret,
      serviceId,
      timestampHeader,
      nonceHeader,
      signatureHeader,
      body: rawBody,
      nowMs: getNowMs(deps),
    });
    if (!verified) {
      throw new DomainError(
        'INVALID_SERVICE_SIGNATURE',
        401,
        'Invalid internal job drain HMAC signature',
      );
    }

    const summary = await drainPendingJobs({
      pg: deps.pg,
      crypto: deps.crypto,
      mailer: deps.mailer,
      storage: deps.storage,
      scanner: deps.scanner,
      codeRunner: deps.codeRunner,
      clock: deps.clock,
    });
    return c.json(summary, 200);
  });
}
