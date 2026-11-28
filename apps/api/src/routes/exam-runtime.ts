import { randomBytes } from 'node:crypto';
import { formatEnvelopeAad } from '@quizsentinel/adapters';
import {
  type AnswerEntity,
  type AssessmentEntity,
  type AssessmentQuestionEntity,
  type CandidateQuestionDTO,
  CodeRunRequestSchema,
  type ExamSessionEntity,
  InvigilatorCommandSchema,
  type NavigationMode,
  PaginationQuerySchema,
  type ProctoringEventEntity,
  type ResultEntity,
  StartSessionRequestSchema,
  SubmitSessionRequestSchema,
  SyncAnswerItemSchema,
  SyncSessionRequestSchema,
} from '@quizsentinel/contracts';
import {
  type AnswerKey,
  DomainError,
  GENESIS_HASH_HEX,
  type ProctoringEventSample,
  type SebOsPlatform,
  canonicalizeSebJson,
  checkWriteEligibility,
  computeEffectiveDeadline,
  computeHashChainEntry,
  constantTimeEqual,
  deriveRandomizationSeed,
  deriveRandomizationSeedHex,
  drawQuestionPool,
  evaluateClientSequenceLww,
  evaluatePassingStatus,
  evaluateProctoringPolicy,
  evaluateSebOsPolicy,
  generateUuidV7,
  scoreQuestionResponse,
  stripAnswerKeysForCandidate,
  validateNavigationAccess,
} from '@quizsentinel/domain';
import type { TenantContextView } from '@quizsentinel/ports';
import type { Hono } from 'hono';
import type { z } from 'zod';
import { type ApiDeps, type AppEnv, getNowMs, requireTenantCtx } from '../context.js';
import {
  authNMiddleware,
  parseValidatedBody,
  parseValidatedQuery,
  requirePermission,
  tenantContextMiddleware,
} from '../middleware.js';

type InvigilatorCommand = z.infer<typeof InvigilatorCommandSchema>;
type SyncAnswerItem = z.infer<typeof SyncAnswerItemSchema>;

function buildAnswerEntities(
  orgId: string,
  session: ExamSessionEntity,
  clientSeq: number,
  items: readonly SyncAnswerItem[],
  aqById: ReadonlyMap<string, AssessmentQuestionEntity>,
  navigationMode: NavigationMode,
  lockedSections: readonly number[],
  nowMs: number,
): AnswerEntity[] {
  const lockedSectionIds = new Set(
    lockedSections.map((idx) => session.blueprint_json.sections[idx]?.section_id),
  );
  return items.map((item) => {
    const aq = aqById.get(item.assessment_question_id);
    if (!aq) {
      throw new DomainError(
        'INVALID_ASSESSMENT_QUESTION',
        422,
        `Question '${item.assessment_question_id}' is not part of this assessment`,
      );
    }
    if (navigationMode === 'section_locked' && lockedSectionIds.has(aq.section_id)) {
      throw new DomainError('SECTION_LOCKED', 409, 'Cannot modify answers in a locked section');
    }
    return {
      id: generateUuidV7(nowMs),
      org_id: orgId,
      exam_session_id: session.id,
      assessment_question_id: aq.id,
      question_version_id: aq.question_version_id,
      response_payload_json: item.response_payload,
      attachment_file_id: item.attachment_file_id,
      is_flagged_for_review: item.is_flagged_for_review,
      client_seq: clientSeq,
      time_spent_ms: item.time_spent_ms,
      saved_at_ms: nowMs,
    };
  });
}

function lockedSectionsKey(sessionId: string): string {
  return `qs:session:${sessionId}:locked_sections`;
}

function navCursorKey(sessionId: string): string {
  return `qs:session:${sessionId}:nav_cursor`;
}

function pendingCommandsKey(sessionId: string): string {
  return `qs:session:${sessionId}:commands`;
}

function deriveOrgRandomizationKey(deps: ApiDeps, orgId: string): Uint8Array {
  return new Uint8Array(
    Buffer.from(deps.crypto.sha256Hex(`${deps.internalJobSecret}:${orgId}`), 'hex'),
  );
}

function assertSebVerifiedIfRequired(
  assessment: AssessmentEntity,
  session: ExamSessionEntity,
): void {
  if (assessment.seb_required && !session.seb_verified) {
    throw new DomainError(
      'SEB_VERIFICATION_REQUIRED',
      403,
      'Safe Exam Browser verification is required',
    );
  }
}

async function loadOwnedSession(
  deps: ApiDeps,
  ctx: TenantContextView,
  sessionId: string,
): Promise<ExamSessionEntity> {
  const session = await deps.pg.examSessions.findById(ctx, sessionId);
  if (!session) {
    throw new DomainError('SESSION_NOT_FOUND', 404, 'Exam session not found');
  }
  if (session.candidate_user_id !== ctx.actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Exam session belongs to another candidate');
  }
  return session;
}

function computeSessionEffectiveDeadline(
  session: ExamSessionEntity,
  durationSeconds: number,
  gracePeriodSeconds: number,
  extraTimePercent: number,
  extraTimeSeconds: number,
  windowEndAtMs: number | null,
) {
  const base = computeEffectiveDeadline({
    startedAtMs: session.started_at_ms,
    durationSeconds,
    windowEndAtMs,
    extraTimePercent,
    extraTimeSeconds,
    gracePeriodSeconds,
  });
  const effectiveEndMs = Math.max(base.effectiveEndMs, session.server_deadline_at_ms);
  return {
    effectiveEndMs,
    gracePeriodMs: base.gracePeriodMs,
    hardCutoffMs: effectiveEndMs + base.gracePeriodMs,
  };
}

async function drainPendingCommands(
  deps: ApiDeps,
  sessionId: string,
): Promise<InvigilatorCommand[]> {
  const key = pendingCommandsKey(sessionId);
  const existing = (await deps.pg.cache.getJson<InvigilatorCommand[]>(key)) ?? [];
  if (existing.length > 0) {
    await deps.pg.cache.del(key);
  }
  return existing;
}

export function registerExamRuntimeRoutes(app: Hono<AppEnv>, deps: ApiDeps): void {
  const candidateAuth = [authNMiddleware(deps), tenantContextMiddleware(deps)] as const;

  app.get(
    '/api/v1/candidate/assessments',
    ...candidateAuth,
    requirePermission('exam_attempt', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const query = parseValidatedQuery(c, PaginationQuerySchema);
      const page = await deps.pg.assessments.list(ctx, query);
      const items = [];
      for (const assessment of page.items) {
        if (assessment.lifecycle_state === 'draft' || assessment.lifecycle_state === 'archived') {
          continue;
        }
        const assignment = await deps.pg.assignments.findForCandidate(
          ctx,
          assessment.id,
          ctx.actorUserId,
        );
        if (!assignment || assignment.assignment_status === 'revoked') {
          continue;
        }
        items.push({
          assessment_id: assessment.id,
          title: assessment.title,
          description: assessment.description,
          lifecycle_state: assessment.lifecycle_state,
          scheduled_start_at_ms:
            assignment.window_start_override_ms ?? assessment.scheduled_start_at_ms,
          scheduled_end_at_ms:
            assignment.window_end_override_ms ?? assessment.scheduled_end_at_ms,
          duration_seconds: assessment.duration_seconds,
          grace_period_seconds: assessment.grace_period_seconds,
          navigation_mode: assessment.navigation_mode,
          seb_required: assessment.seb_required,
          attempts_used: assignment.attempts_used,
          max_attempts: assignment.max_attempts_override ?? assessment.max_attempts,
          extra_time_seconds: assignment.extra_time_seconds,
          extra_time_percent: assignment.extra_time_percent,
          assignment_status: assignment.assignment_status,
        });
      }
      return c.json({ items, next_cursor: page.nextCursor, has_more: page.hasMore }, 200);
    },
  );

  app.get(
    '/api/v1/candidate/assessments/:assessId/preflight',
    ...candidateAuth,
    requirePermission('exam_attempt', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      const assignment = await deps.pg.assignments.findForCandidate(
        ctx,
        assessId,
        ctx.actorUserId,
      );
      if (!assignment || assignment.assignment_status === 'revoked') {
        throw new DomainError(
          'ASSESSMENT_NOT_ASSIGNED',
          403,
          'Candidate is not assigned to this assessment',
        );
      }

      const os = (c.req.query('os') ?? 'windows') as SebOsPlatform;
      const osPolicy = evaluateSebOsPolicy(
        os,
        assessment.seb_config_template_json?.unsupported_os_policy ?? 'BLOCK_STRICT',
      );
      const maxAttempts = assignment.max_attempts_override ?? assessment.max_attempts;
      const attemptsRemaining = Math.max(0, maxAttempts - assignment.attempts_used);
      const nowMs = getNowMs(deps);
      const windowStart = assignment.window_start_override_ms ?? assessment.scheduled_start_at_ms;
      const windowEnd = assignment.window_end_override_ms ?? assessment.scheduled_end_at_ms;
      const withinWindow =
        (windowStart === null || nowMs >= windowStart) &&
        (windowEnd === null || nowMs <= windowEnd);
      const isOpenState =
        assessment.lifecycle_state === 'active' || assessment.lifecycle_state === 'published';

      return c.json(
        {
          assessment_id: assessment.id,
          title: assessment.title,
          lifecycle_state: assessment.lifecycle_state,
          duration_seconds: assessment.duration_seconds,
          grace_period_seconds: assessment.grace_period_seconds,
          seb_required: assessment.seb_required,
          seb_validation_mode: assessment.seb_validation_mode,
          proctoring_enabled: assessment.proctoring_policy_json.enabled,
          webcam_snapshots_enabled: assessment.proctoring_policy_json.webcam_snapshots_enabled,
          attempts_used: assignment.attempts_used,
          max_attempts: maxAttempts,
          attempts_remaining: attemptsRemaining,
          os_policy: osPolicy,
          eligible:
            isOpenState &&
            withinWindow &&
            attemptsRemaining > 0 &&
            (!assessment.seb_required || osPolicy.allowed),
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/candidate/assessments/:assessId/sessions',
    ...candidateAuth,
    requirePermission('exam_attempt', 'create'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const body = await parseValidatedBody(c, StartSessionRequestSchema);
      const nowMs = getNowMs(deps);

      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      if (assessment.lifecycle_state !== 'active' && assessment.lifecycle_state !== 'published') {
        throw new DomainError(
          'ASSESSMENT_NOT_OPEN',
          409,
          `Assessment is '${assessment.lifecycle_state}' and cannot accept new sessions`,
        );
      }

      const assignment = await deps.pg.assignments.findForCandidate(
        ctx,
        assessId,
        ctx.actorUserId,
      );
      if (!assignment || assignment.assignment_status === 'revoked') {
        throw new DomainError(
          'ASSESSMENT_NOT_ASSIGNED',
          403,
          'Candidate is not assigned to this assessment',
        );
      }

      const windowStart = assignment.window_start_override_ms ?? assessment.scheduled_start_at_ms;
      const windowEnd = assignment.window_end_override_ms ?? assessment.scheduled_end_at_ms;
      if ((windowStart !== null && nowMs < windowStart) || (windowEnd !== null && nowMs > windowEnd)) {
        throw new DomainError('ASSESSMENT_OUTSIDE_WINDOW', 409, 'Assessment window is not open');
      }

      if (
        assignment.access_code_hash !== null &&
        !constantTimeEqual(
          deps.crypto.sha256Hex(body.access_code ?? ''),
          assignment.access_code_hash,
        )
      ) {
        throw new DomainError('INVALID_ACCESS_CODE', 403, 'Invalid assessment access code');
      }

      const maxAttempts = assignment.max_attempts_override ?? assessment.max_attempts;
      if (assignment.attempts_used >= maxAttempts) {
        throw new DomainError('MAX_ATTEMPTS_EXCEEDED', 409, 'Maximum attempt limit reached');
      }

      const [sections, assessmentQuestions] = await Promise.all([
        deps.pg.assessments.listSections(ctx, assessId),
        deps.pg.assessments.listAssessmentQuestions(ctx, assessId),
      ]);

      const sessionId = generateUuidV7(nowMs);
      const attemptNumber = assignment.attempts_used + 1;
      const orgRandKey = deriveOrgRandomizationKey(deps, ctx.orgId);
      const seedBytes = deriveRandomizationSeed(orgRandKey, assessId, sessionId, attemptNumber);
      const seedHex = deriveRandomizationSeedHex(orgRandKey, assessId, sessionId, attemptNumber);

      const blueprintSections = [];
      const candidateQuestions: CandidateQuestionDTO[] = [];

      for (const section of sections) {
        const pool = assessmentQuestions.filter((item) => item.section_id === section.id);
        const drawn = drawQuestionPool(
          pool,
          section.pick_random_count,
          assessment.shuffle_questions,
          seedBytes,
        );
        const optionOrders: Record<string, string[]> = {};
        const drawnIds: string[] = [];

        for (const aq of drawn) {
          const question = await deps.pg.questions.findById(ctx, aq.question_id);
          const version = await deps.pg.questions.findVersionById(ctx, aq.question_version_id);
          if (!question || !version) {
            throw new DomainError('QUESTION_VERSION_MISSING', 500, 'Pinned question version missing');
          }
          const orderedOptions =
            assessment.shuffle_options && version.options_json.length > 1
              ? drawQuestionPool(version.options_json, null, true, seedBytes)
              : version.options_json;
          optionOrders[aq.id] = orderedOptions.map((opt) => opt.option_id);
          drawnIds.push(aq.id);

          candidateQuestions.push(
            stripAnswerKeysForCandidate({
              assessmentQuestionId: aq.id,
              questionVersionId: aq.question_version_id,
              questionType: question.question_type,
              promptBody: version.prompt_body,
              promptFileId: version.prompt_file_id,
              options: orderedOptions,
              marks: aq.marks_override,
              negativeMarks: aq.negative_marks_override,
              codingSpec: version.coding_spec_json,
            }),
          );
        }

        blueprintSections.push({
          section_id: section.id,
          assessment_question_ids: drawnIds,
          option_orders: optionOrders,
        });
      }

      const deadline = computeEffectiveDeadline({
        startedAtMs: nowMs,
        durationSeconds: assessment.duration_seconds,
        windowEndAtMs: windowEnd,
        extraTimePercent: assignment.extra_time_percent,
        extraTimeSeconds: assignment.extra_time_seconds,
        gracePeriodSeconds: assessment.grace_period_seconds,
      });

      const session = await deps.pg.examSessions.save(ctx, {
        id: sessionId,
        org_id: ctx.orgId,
        assessment_id: assessId,
        assignment_id: assignment.id,
        candidate_user_id: ctx.actorUserId,
        attempt_number: attemptNumber,
        randomization_seed: seedHex,
        blueprint_json: { sections: blueprintSections },
        session_state: assessment.seb_required ? 'created' : 'active',
        seb_verified: !assessment.seb_required,
        started_at_ms: nowMs,
        server_deadline_at_ms: deadline.effectiveEndMs,
        last_heartbeat_at_ms: nowMs,
        last_client_seq: 0,
        client_ip_encrypted: null,
        version: 1,
        created_at_ms: nowMs,
        updated_at_ms: nowMs,
      });

      await deps.pg.assignments.upsertMany(ctx, [
        {
          ...assignment,
          assignment_status: 'in_progress',
          attempts_used: attemptNumber,
        },
      ]);

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'EXAM_SESSION_STARTED',
        target_entity: 'exam_session',
        target_id: session.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      const sessionKeyRamOnly = randomBytes(32).toString('hex');
      return c.json(
        {
          session_id: session.id,
          attempt_number: session.attempt_number,
          started_at_ms: session.started_at_ms,
          server_deadline_at_ms: session.server_deadline_at_ms,
          grace_period_seconds: assessment.grace_period_seconds,
          navigation_mode: assessment.navigation_mode,
          blueprint: session.blueprint_json,
          questions: assessment.seb_required ? [] : candidateQuestions,
          session_key_ram_only: sessionKeyRamOnly,
        },
        201,
      );
    },
  );

  app.get(
    '/api/v1/sessions/:sessionId',
    ...candidateAuth,
    requirePermission('exam_attempt', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const session = await loadOwnedSession(deps, ctx, sessionId);
      const [assessment, answers, submission, lockedSections] = await Promise.all([
        deps.pg.assessments.findById(ctx, session.assessment_id),
        deps.pg.answers.listBySession(ctx, sessionId),
        deps.pg.submissions.findBySessionId(ctx, sessionId),
        deps.pg.cache.getJson<number[]>(lockedSectionsKey(sessionId)),
      ]);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      return c.json(
        {
          session,
          server_now_ms: getNowMs(deps),
          grace_period_seconds: assessment.grace_period_seconds,
          navigation_mode: assessment.navigation_mode,
          locked_section_indexes: lockedSections ?? [],
          answers,
          submission,
        },
        200,
      );
    },
  );

  app.get(
    '/api/v1/sessions/:sessionId/questions',
    ...candidateAuth,
    requirePermission('exam_attempt', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const session = await loadOwnedSession(deps, ctx, sessionId);
      const assessment = await deps.pg.assessments.findById(ctx, session.assessment_id);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      assertSebVerifiedIfRequired(assessment, session);

      const lockedSections = (await deps.pg.cache.getJson<number[]>(lockedSectionsKey(sessionId))) ?? [];
      const navCursor = (await deps.pg.cache.getJson<{ sectionIndex: number; itemIndex: number }>(
        navCursorKey(sessionId),
      )) ?? { sectionIndex: 0, itemIndex: 0 };

      const rawSecIdx = c.req.query('section_index');
      const rawItemIdx = c.req.query('item_index');
      let activeCursor = navCursor;
      if (rawSecIdx !== undefined || rawItemIdx !== undefined) {
        const targetSectionIndex = Number.parseInt(rawSecIdx ?? String(navCursor.sectionIndex), 10);
        const targetItemIndex = Number.parseInt(rawItemIdx ?? String(navCursor.itemIndex), 10);
        validateNavigationAccess({
          mode: assessment.navigation_mode,
          currentSectionIndex: navCursor.sectionIndex,
          currentItemIndex: navCursor.itemIndex,
          targetSectionIndex,
          targetItemIndex,
          lockedSectionIndexes: lockedSections,
        });
        activeCursor = { sectionIndex: targetSectionIndex, itemIndex: targetItemIndex };
        await deps.pg.cache.setJson(navCursorKey(sessionId), activeCursor, 86_400);
      }

      const aqList = await deps.pg.assessments.listAssessmentQuestions(ctx, session.assessment_id);
      const aqById = new Map(aqList.map((item) => [item.id, item]));
      const questions: CandidateQuestionDTO[] = [];

      for (let secIdx = 0; secIdx < session.blueprint_json.sections.length; secIdx++) {
        const bpSec = session.blueprint_json.sections[secIdx]!;
        if (assessment.navigation_mode === 'section_locked' && lockedSections.includes(secIdx)) {
          continue;
        }
        if (assessment.navigation_mode === 'sequential' && secIdx > activeCursor.sectionIndex) {
          continue;
        }
        for (let itemIdx = 0; itemIdx < bpSec.assessment_question_ids.length; itemIdx++) {
          if (
            assessment.navigation_mode === 'sequential' &&
            secIdx === activeCursor.sectionIndex &&
            itemIdx > activeCursor.itemIndex
          ) {
            continue;
          }
          const aqId = bpSec.assessment_question_ids[itemIdx]!;
          const aq = aqById.get(aqId)!;
          const [question, version] = await Promise.all([
            deps.pg.questions.findById(ctx, aq.question_id),
            deps.pg.questions.findVersionById(ctx, aq.question_version_id),
          ]);
          const orderIds = bpSec.option_orders[aqId] ?? [];
          const optById = new Map(version!.options_json.map((o) => [o.option_id, o]));
          const orderedOptions = orderIds
            .map((id) => optById.get(id))
            .filter((o): o is NonNullable<typeof o> => o !== undefined);

          questions.push(
            stripAnswerKeysForCandidate({
              assessmentQuestionId: aq.id,
              questionVersionId: aq.question_version_id,
              questionType: question!.question_type,
              promptBody: version!.prompt_body,
              promptFileId: version!.prompt_file_id,
              options: orderedOptions,
              marks: aq.marks_override,
              negativeMarks: aq.negative_marks_override,
              codingSpec: version!.coding_spec_json,
            }),
          );
        }
      }

      return c.json(
        {
          session_id: sessionId,
          navigation_mode: assessment.navigation_mode,
          locked_section_indexes: lockedSections,
          current_cursor: activeCursor,
          questions,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/sessions/:sessionId/sync',
    ...candidateAuth,
    requirePermission('exam_attempt', 'update'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const nowMs = getNowMs(deps);
      const session = await loadOwnedSession(deps, ctx, sessionId);
      const [assessment, assignment] = await Promise.all([
        deps.pg.assessments.findById(ctx, session.assessment_id),
        deps.pg.assignments.findForCandidate(ctx, session.assessment_id, ctx.actorUserId),
      ]);
      if (!assessment || !assignment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment or assignment not found');
      }
      assertSebVerifiedIfRequired(assessment, session);
      if (
        session.session_state === 'submitted' ||
        session.session_state === 'expired' ||
        session.session_state === 'terminated'
      ) {
        throw new DomainError('SESSION_CLOSED', 410, 'Exam session is closed');
      }

      const body = await parseValidatedBody(c, SyncSessionRequestSchema);

      if (evaluateClientSequenceLww(body.client_seq, session.last_client_seq) !== 'accept') {
        const pendingCommands = await drainPendingCommands(deps, sessionId);
        return c.json(
          {
            ack_seq: session.last_client_seq,
            server_now_ms: nowMs,
            server_deadline_at_ms: session.server_deadline_at_ms,
            pending_commands: pendingCommands,
          },
          200,
        );
      }

      const deadline = computeSessionEffectiveDeadline(
        session,
        assessment.duration_seconds,
        assessment.grace_period_seconds,
        assignment.extra_time_percent,
        assignment.extra_time_seconds,
        assignment.window_end_override_ms ?? assessment.scheduled_end_at_ms,
      );
      if (checkWriteEligibility(nowMs, deadline) === 'expired') {
        await deps.pg.examSessions.saveWithCas(
          ctx,
          { ...session, session_state: 'expired', updated_at_ms: nowMs },
          session.version,
        );
        throw new DomainError(
          'EXAM_DEADLINE_EXPIRED',
          410,
          'Exam deadline and grace period have expired',
        );
      }

      if (body.answers.length > 0) {
        const aqList = await deps.pg.assessments.listAssessmentQuestions(ctx, session.assessment_id);
        const aqById = new Map(aqList.map((a) => [a.id, a]));
        const lockedSections =
          (await deps.pg.cache.getJson<number[]>(lockedSectionsKey(sessionId))) ?? [];
        const answerEntities = buildAnswerEntities(
          ctx.orgId,
          session,
          body.client_seq,
          body.answers,
          aqById,
          assessment.navigation_mode,
          lockedSections,
          nowMs,
        );
        await deps.pg.answers.upsertBatch(ctx, answerEntities);
      }

      if (body.proctoring_events.length > 0) {
        const existingEvents = await deps.pg.proctoringEvents.listBySession(ctx, sessionId);
        let prevHash =
          existingEvents.length > 0
            ? existingEvents[existingEvents.length - 1]!.entry_hash
            : GENESIS_HASH_HEX;
        let seq = existingEvents.length + 1;
        const newEvents: ProctoringEventEntity[] = [];

        for (const ev of body.proctoring_events) {
          const entryHash = computeHashChainEntry({
            prevHash,
            seq,
            eventType: ev.event_type,
            occurredAtUtc: new Date(ev.occurred_at_ms).toISOString(),
            payload: ev.metadata,
          });
          newEvents.push({
            id: generateUuidV7(nowMs),
            org_id: ctx.orgId,
            exam_session_id: sessionId,
            assessment_id: session.assessment_id,
            event_type: ev.event_type,
            severity: ev.severity,
            source: ev.source,
            client_seq: body.client_seq,
            occurred_at_ms: ev.occurred_at_ms,
            metadata_json: ev.metadata,
            evidence_file_id: ev.evidence_file_id,
            entry_hash: entryHash,
          });
          prevHash = entryHash;
          seq++;
        }

        await deps.pg.proctoringEvents.appendBatch(ctx, newEvents);
        const samples: ProctoringEventSample[] = [...existingEvents, ...newEvents].map((e) => ({
          eventType: e.event_type,
          occurredAtMs: e.occurred_at_ms,
        }));
        const triggered = evaluateProctoringPolicy(assessment.proctoring_policy_json.rules, samples);
        await deps.realtime.publish(
          `org:${ctx.orgId}:assessment:${session.assessment_id}:proctoring`,
          'telemetry.batch',
          { session_id: sessionId, count: newEvents.length, triggered_count: triggered.length },
        );
      }

      await deps.pg.examSessions.saveWithCas(
        ctx,
        {
          ...session,
          last_heartbeat_at_ms: nowMs,
          last_client_seq: body.client_seq,
          updated_at_ms: nowMs,
        },
        session.version,
      );

      const pendingCommands = await drainPendingCommands(deps, sessionId);
      return c.json(
        {
          ack_seq: body.client_seq,
          server_now_ms: nowMs,
          server_deadline_at_ms: session.server_deadline_at_ms,
          pending_commands: pendingCommands,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/sessions/:sessionId/sections/:secId/complete',
    ...candidateAuth,
    requirePermission('exam_attempt', 'update'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const secId = c.req.param('secId');
      const session = await loadOwnedSession(deps, ctx, sessionId);
      const assessment = (await deps.pg.assessments.findById(ctx, session.assessment_id))!;
      assertSebVerifiedIfRequired(assessment, session);
      const sectionIndex = session.blueprint_json.sections.findIndex((s) => s.section_id === secId);
      if (sectionIndex < 0) {
        throw new DomainError('SECTION_NOT_FOUND', 404, 'Section not found in session blueprint');
      }

      const existing =
        (await deps.pg.cache.getJson<number[]>(lockedSectionsKey(sessionId))) ?? [];
      const updated = Array.from(new Set([...existing, sectionIndex]));
      await deps.pg.cache.setJson(lockedSectionsKey(sessionId), updated, 86_400);
      await deps.pg.cache.setJson(
        navCursorKey(sessionId),
        { sectionIndex: sectionIndex + 1, itemIndex: 0 },
        86_400,
      );

      return c.json(
        {
          session_id: sessionId,
          completed_section_id: secId,
          locked_section_indexes: updated,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/sessions/:sessionId/code-runs',
    ...candidateAuth,
    requirePermission('exam_attempt', 'execute'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const body = await parseValidatedBody(c, CodeRunRequestSchema);
      const session = await loadOwnedSession(deps, ctx, sessionId);
      const assessment = (await deps.pg.assessments.findById(ctx, session.assessment_id))!;
      assertSebVerifiedIfRequired(assessment, session);
      const aqList = await deps.pg.assessments.listAssessmentQuestions(ctx, session.assessment_id);
      const aq = aqList.find((item) => item.id === body.assessment_question_id);
      if (!aq) {
        throw new DomainError('ASSESSMENT_QUESTION_NOT_FOUND', 404, 'Question not found in session');
      }
      const version = await deps.pg.questions.findVersionById(ctx, aq.question_version_id);
      if (!version || version.coding_spec_json === null) {
        throw new DomainError('NOT_CODING_QUESTION', 422, 'Question does not support code runs');
      }

      const publicCases = version.coding_spec_json.test_cases.filter((tc) => !tc.is_hidden);
      const runCases =
        publicCases.length > 0 ? publicCases : version.coding_spec_json.test_cases.slice(0, 1);

      const execResult = await deps.codeRunner.executeBatch({
        language: body.language,
        sourceCode: body.source_code,
        spec: {
          ...version.coding_spec_json,
          test_cases: runCases,
        },
        customStdin: body.custom_stdin,
      });

      const firstResult = execResult.results[0];
      return c.json(
        {
          run_id: generateUuidV7(getNowMs(deps)),
          status: execResult.timedOut ? 'failed' : 'completed',
          stdout: firstResult?.stdout ?? '',
          stderr: firstResult?.stderr ?? '',
          exit_code: firstResult?.exitCode ?? (execResult.timedOut ? 124 : 0),
          duration_ms: firstResult?.durationMs ?? 0,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/sessions/:sessionId/submit',
    ...candidateAuth,
    requirePermission('exam_attempt', 'execute'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, SubmitSessionRequestSchema);
      const session = await loadOwnedSession(deps, ctx, sessionId);
      const [assessment, assignment] = await Promise.all([
        deps.pg.assessments.findById(ctx, session.assessment_id),
        deps.pg.assignments.findForCandidate(ctx, session.assessment_id, ctx.actorUserId),
      ]);
      if (!assessment || !assignment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment or assignment not found');
      }
      assertSebVerifiedIfRequired(assessment, session);

      const aqList = await deps.pg.assessments.listAssessmentQuestions(ctx, session.assessment_id);
      const aqById = new Map(aqList.map((a) => [a.id, a]));

      if (session.session_state !== 'submitted') {
        const deadline = computeSessionEffectiveDeadline(
          session,
          assessment.duration_seconds,
          assessment.grace_period_seconds,
          assignment.extra_time_percent,
          assignment.extra_time_seconds,
          assignment.window_end_override_ms ?? assessment.scheduled_end_at_ms,
        );
        if (checkWriteEligibility(nowMs, deadline) === 'expired') {
          throw new DomainError(
            'EXAM_DEADLINE_EXPIRED',
            410,
            'Exam deadline and grace period have expired',
          );
        }
        if (body.answers.length > 0 && body.final_client_seq > session.last_client_seq) {
          const lockedSections =
            (await deps.pg.cache.getJson<number[]>(lockedSectionsKey(sessionId))) ?? [];
          const finalBatch = buildAnswerEntities(
            ctx.orgId,
            session,
            body.final_client_seq,
            body.answers,
            aqById,
            assessment.navigation_mode,
            lockedSections,
            nowMs,
          );
          await deps.pg.answers.upsertBatch(ctx, finalBatch);
        }
      }

      const allAnswers = await deps.pg.answers.listBySession(ctx, sessionId);
      const snapshotPayload = canonicalizeSebJson({
        session_id: sessionId,
        answers: allAnswers.map((a) => ({
          assessment_question_id: a.assessment_question_id,
          question_version_id: a.question_version_id,
          response_payload: a.response_payload_json,
        })),
      });
      const snapshotSha256 = deps.crypto.sha256Hex(snapshotPayload);
      const idempotencyKey = c.req.header('idempotency-key')?.trim() || sessionId;

      const { submission, deduplicated } = await deps.pg.submissions.commitSubmissionAtomic(ctx, {
        session: { ...session, session_state: 'submitted', updated_at_ms: nowMs },
        expectedSessionVersion: session.version,
        submission: {
          id: generateUuidV7(nowMs),
          org_id: ctx.orgId,
          exam_session_id: sessionId,
          assessment_id: session.assessment_id,
          candidate_user_id: ctx.actorUserId,
          idempotency_key: idempotencyKey,
          submission_trigger: 'candidate_submit',
          grading_status: 'pending',
          snapshot_file_id: null,
          snapshot_sha256: snapshotSha256,
          submitted_at_ms: nowMs,
        },
      });

      if (deduplicated) {
        return c.json(
          {
            submission_id: submission.id,
            status:
              submission.grading_status === 'auto_graded' || submission.grading_status === 'graded'
                ? 'graded'
                : 'submitted_pending_grading',
            receipt_sha256: submission.snapshot_sha256,
            submitted_at_ms: submission.submitted_at_ms,
          },
          200,
        );
      }

      await deps.pg.assignments.upsertMany(ctx, [
        { ...assignment, assignment_status: 'completed' },
      ]);

      const answerByAq = new Map(allAnswers.map((a) => [a.assessment_question_id, a]));
      const itemScores: ResultEntity['item_scores_json'] = [];
      let rawScore = 0;
      let maxPossibleScore = 0;
      let needsAsyncOrManual = false;

      for (const aq of aqList) {
        const [question, version] = await Promise.all([
          deps.pg.questions.findById(ctx, aq.question_id),
          deps.pg.questions.findVersionById(ctx, aq.question_version_id),
        ]);
        const ans = answerByAq.get(aq.id) ?? null;
        if (question!.question_type === 'coding') {
          needsAsyncOrManual = true;
          maxPossibleScore += aq.marks_override;
          itemScores.push({
            assessment_question_id: aq.id,
            question_version_id: aq.question_version_id,
            awarded_marks: 0,
            max_marks: aq.marks_override,
            requires_manual_grading: true,
          });
          continue;
        }
        const answerKey = version!.answer_key_encrypted
          ? (JSON.parse(
              await deps.crypto.decryptEnvelope(
                version!.answer_key_encrypted,
                formatEnvelopeAad(ctx.orgId, 'question_version', version!.id, 1),
                '',
              ),
            ) as AnswerKey)
          : null;
        const scored = scoreQuestionResponse({
          questionType: question!.question_type,
          maxMarks: aq.marks_override,
          negativeMarks: aq.negative_marks_override,
          msqMode: aq.partial_credit_rule_json.msq_mode,
          allOptions: version!.options_json,
          answerKey,
          response: ans ? ans.response_payload_json : null,
        });
        if (scored.requiresManualGrading) {
          needsAsyncOrManual = true;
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

      if (!needsAsyncOrManual) {
        const passing = evaluatePassingStatus({
          rawScore,
          maxPossibleScore,
          passingScorePercent: assessment.passing_score_percent,
          sectionResults: [],
          requireProctoringClearance: assessment.require_proctoring_clearance,
          proctoringCleared: !assessment.require_proctoring_clearance,
        });
        const publishNow = assessment.result_release_mode === 'immediate_on_submit';
        await deps.pg.results.save(ctx, {
          id: generateUuidV7(nowMs),
          org_id: ctx.orgId,
          submission_id: submission.id,
          assessment_id: assessment.id,
          candidate_user_id: ctx.actorUserId,
          pseudonym_subject_hash: deps.crypto.sha256Hex(`${ctx.orgId}:${ctx.actorUserId}`),
          raw_score: rawScore,
          max_possible_score: maxPossibleScore,
          percentage: passing.percentage,
          passed: passing.passed,
          item_scores_json: itemScores,
          integrity_verdict: assessment.require_proctoring_clearance ? 'pending_review' : 'clear',
          is_published: publishNow,
          scorecard_file_id: null,
          graded_at_ms: nowMs,
          published_at_ms: publishNow ? nowMs : null,
        });
        await deps.pg.submissions.updateGradingStatus(ctx, submission.id, 'auto_graded');
      } else {
        await deps.pg.jobQueue.enqueue(
          'grading.evaluateSubmission',
          { orgId: ctx.orgId, submissionId: submission.id },
          { idempotencyKey: `grade:${submission.id}` },
        );
      }

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'EXAM_SESSION_SUBMITTED',
        target_entity: 'submission',
        target_id: submission.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json(
        {
          submission_id: submission.id,
          status: needsAsyncOrManual ? 'submitted_pending_grading' : 'graded',
          receipt_sha256: submission.snapshot_sha256,
          submitted_at_ms: submission.submitted_at_ms,
        },
        needsAsyncOrManual ? 202 : 200,
      );
    },
  );
}
