import { randomBytes } from 'node:crypto';
import {
  AppealCreateRequestSchema,
  AppealResolveRequestSchema,
  InvigilatorCommandSchema,
  InvigilatorWarningRequestSchema,
  type ProctoringEventEntity,
  type ResultEntity,
  SebVerifyRequestSchema,
  SyncProctorEventItemSchema,
  TimeExtensionRequestSchema,
  UuidSchema,
} from '@quizsentinel/contracts';
import {
  DomainError,
  GENESIS_HASH_HEX,
  type ProctoringEventSample,
  computeHashChainEntry,
  evaluateProctoringPolicy,
  generateSebPlistXml,
  generateUuidV7,
  verifySebRequest,
} from '@quizsentinel/domain';
import type { SebConfigTemplate, TenantContextView } from '@quizsentinel/ports';
import type { Hono } from 'hono';
import { z } from 'zod';
import { type ApiDeps, type AppEnv, getNowMs, requireTenantCtx } from '../context.js';
import {
  authNMiddleware,
  parseValidatedBody,
  requirePermission,
  tenantContextMiddleware,
} from '../middleware.js';

type InvigilatorCommand = z.infer<typeof InvigilatorCommandSchema>;

interface CachedSebLaunch {
  readonly xml: string;
}

interface CachedSebTicket {
  readonly orgId: string;
  readonly assessmentId: string;
  readonly candidateUserId: string;
  readonly configKeyHash: string;
  readonly ticket: string;
  readonly nonce: string;
  readonly validationMode: 'dynamic_ck' | 'static_ck_bek';
  readonly allowedBekHashes: readonly string[];
}

interface StoredAppeal {
  readonly id: string;
  readonly org_id: string;
  readonly result_id: string;
  readonly candidate_user_id: string;
  readonly reason: string;
  readonly supporting_file_ids: readonly string[];
  readonly status: 'pending_review' | 'resolved';
  readonly verdict?: 'cleared' | 'flagged_confirmed' | 'invalidated';
  readonly resolution_notes?: string;
  readonly created_at_ms: number;
  readonly resolved_at_ms?: number;
}

const DEFAULT_SEB_TEMPLATE: SebConfigTemplate = {
  allow_quit: false,
  allow_video_capture: false,
  allow_audio_capture: false,
  allowed_displays_max_number: 1,
  allow_display_builtin: true,
  enable_url_filter: true,
  url_filter_rules: [],
  unsupported_os_policy: 'BLOCK_STRICT',
  allowed_bek_hashes: [],
};

const TelemetryBatchBodySchema = z
  .object({
    events: z.array(SyncProctorEventItemSchema).min(1).max(25),
  })
  .strict();

const FlagReviewBodySchema = z
  .object({
    exam_session_id: UuidSchema,
    decision: z.enum(['clear', 'confirm_flag', 'resume_session']),
    notes: z.string().min(3).max(2000),
  })
  .strict();

function sebLaunchCacheKey(configToken: string): string {
  return `qs:seb:launch:${configToken}`;
}

function sebTicketCacheKey(ticket: string): string {
  return `qs:seb:ticket:${ticket}`;
}

function appealCacheKey(orgId: string, appealId: string): string {
  return `qs:appeal:${orgId}:${appealId}`;
}

function proctoringChannel(orgId: string, assessId: string): string {
  return `org:${orgId}:assessment:${assessId}:proctoring`;
}

async function enqueueSessionCommand(
  deps: ApiDeps,
  sessionId: string,
  command: InvigilatorCommand,
): Promise<void> {
  const key = `qs:session:${sessionId}:commands`;
  const existing = (await deps.pg.cache.getJson<InvigilatorCommand[]>(key)) ?? [];
  await deps.pg.cache.setJson(key, [...existing, command], 86_400);
}

async function findResultByIdInOrg(
  deps: ApiDeps,
  ctx: TenantContextView,
  resultId: string,
): Promise<ResultEntity | null> {
  return deps.pg.withTenantTx(ctx.orgId, async (tx) => {
    const res = await tx.query<Record<string, unknown>>('SELECT * FROM results WHERE id = $1', [
      resultId,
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

export function registerSebProctoringRoutes(app: Hono<AppEnv>, deps: ApiDeps): void {
  const tenantAuth = [authNMiddleware(deps), tenantContextMiddleware(deps)] as const;

  app.post(
    '/api/v1/candidate/assessments/:assessId/seb-launch',
    ...tenantAuth,
    requirePermission('seb_config', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const nowMs = getNowMs(deps);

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

      const configToken = randomBytes(24).toString('base64url');
      const ticket = randomBytes(18).toString('base64url');
      const nonce = randomBytes(18).toString('base64url');
      const reqUrl = new URL(c.req.url);
      const startUrl = `${reqUrl.origin}/seb-entry?ticket=${encodeURIComponent(ticket)}&nonce=${encodeURIComponent(nonce)}&assessmentId=${assessId}`;
      const template = assessment.seb_config_template_json ?? DEFAULT_SEB_TEMPLATE;
      const { xml, configKeyHash } = generateSebPlistXml({ startUrl, template });

      await deps.pg.cache.setJson<CachedSebLaunch>(sebLaunchCacheKey(configToken), { xml }, 120);
      await deps.pg.cache.setJson<CachedSebTicket>(
        sebTicketCacheKey(ticket),
        {
          orgId: ctx.orgId,
          assessmentId: assessId,
          candidateUserId: ctx.actorUserId,
          configKeyHash,
          ticket,
          nonce,
          validationMode: assessment.seb_validation_mode,
          allowedBekHashes: template.allowed_bek_hashes,
        },
        3600,
      );

      return c.json(
        {
          config_token: configToken,
          sebs_uri: `sebs://${reqUrl.host}/api/v1/seb/configs/${configToken}.seb`,
          download_url: `/api/v1/seb/configs/${configToken}.seb`,
          expires_at_ms: nowMs + 120_000,
        },
        201,
      );
    },
  );

  // Public single-use .seb XML fetch outside auth cookie jar
  app.get('/api/v1/seb/configs/:configToken', async (c) => {
    const token = c.req.param('configToken').replace(/\.seb$/, '');
    const nowMs = getNowMs(deps);

    const deleted = await deps.pg.pglite.query<{ value: string }>(
      'DELETE FROM cache_entries WHERE cache_key = $1 AND expires_at_ms > $2 RETURNING value',
      [sebLaunchCacheKey(token), nowMs],
    );
    const row = deleted.rows[0];
    if (!row) {
      throw new DomainError(
        'SEB_CONFIG_TOKEN_INVALID',
        404,
        'SEB configuration token is invalid, expired, or already consumed',
      );
    }

    const parsed = JSON.parse(row.value) as CachedSebLaunch;
    c.header('Content-Type', 'application/seb');
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    return c.body(parsed.xml, 200);
  });

  app.post(
    '/api/v1/sessions/:sessionId/seb/verify',
    ...tenantAuth,
    requirePermission('exam_attempt', 'execute'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, SebVerifyRequestSchema);

      const session = await deps.pg.examSessions.findById(ctx, sessionId);
      if (!session) {
        throw new DomainError('SESSION_NOT_FOUND', 404, 'Exam session not found');
      }
      if (session.candidate_user_id !== ctx.actorUserId) {
        throw new DomainError('FORBIDDEN', 403, 'Session belongs to another candidate');
      }

      const ticketRecord = await deps.pg.cache.getJson<CachedSebTicket>(
        sebTicketCacheKey(body.ticket),
      );
      if (
        !ticketRecord ||
        ticketRecord.orgId !== ctx.orgId ||
        ticketRecord.candidateUserId !== ctx.actorUserId ||
        ticketRecord.assessmentId !== session.assessment_id
      ) {
        throw new DomainError('INVALID_LAUNCH_TICKET', 403, 'Invalid or expired SEB launch ticket');
      }

      const headerConfigKeyHash = c.req.header('x-safeexambrowser-configkeyhash');
      const headerBekHash = c.req.header('x-safeexambrowser-requesthash');
      const headerRequestUrl = c.req.header('x-safeexambrowser-url') ?? c.req.url;

      const result = verifySebRequest({
        request: body,
        expectedConfigKeyHash: ticketRecord.configKeyHash,
        expectedTicket: ticketRecord.ticket,
        expectedNonce: ticketRecord.nonce,
        headerConfigKeyHash,
        headerBekHash,
        headerRequestUrl,
        allowedBekHashes: ticketRecord.allowedBekHashes,
        validationMode: ticketRecord.validationMode,
      });

      if (!result.verified) {
        throw new DomainError(
          result.reason!,
          403,
          `SEB verification failed (${result.reason})`,
        );
      }

      await deps.pg.cache.del(sebTicketCacheKey(body.ticket));
      const nextNonce = randomBytes(18).toString('base64url');
      const existingSeb = await deps.pg.sebSessions.findBySessionId(ctx, sessionId);

      await deps.pg.sebSessions.save(ctx, {
        id: existingSeb?.id ?? generateUuidV7(nowMs),
        org_id: ctx.orgId,
        exam_session_id: sessionId,
        assessment_id: session.assessment_id,
        validation_mode: ticketRecord.validationMode,
        expected_config_key_hash: ticketRecord.configKeyHash,
        expected_browser_exam_key_hash: ticketRecord.allowedBekHashes[0] ?? null,
        challenge_nonce: nextNonce,
        last_verified_url_hash: deps.crypto.sha256Hex(body.page_url),
        verification_status: 'verified',
        verified_at_ms: nowMs,
      });

      await deps.pg.examSessions.saveWithCas(
        ctx,
        {
          ...session,
          seb_verified: true,
          session_state: session.session_state === 'created' ? 'active' : session.session_state,
          updated_at_ms: nowMs,
        },
        session.version,
      );

      c.header('Referrer-Policy', 'no-referrer');
      return c.json(
        {
          verified: true,
          session_id: sessionId,
          challenge_nonce: nextNonce,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/sessions/:sessionId/telemetry',
    ...tenantAuth,
    requirePermission('proctoring_telemetry', 'create'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const sessionId = c.req.param('sessionId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, TelemetryBatchBodySchema);

      const session = await deps.pg.examSessions.findById(ctx, sessionId);
      if (!session) {
        throw new DomainError('SESSION_NOT_FOUND', 404, 'Exam session not found');
      }
      if (session.candidate_user_id !== ctx.actorUserId) {
        throw new DomainError('FORBIDDEN', 403, 'Session belongs to another candidate');
      }
      const assessment = await deps.pg.assessments.findById(ctx, session.assessment_id);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }

      const existing = await deps.pg.proctoringEvents.listBySession(ctx, sessionId);
      let prevHash = existing.length > 0 ? existing[existing.length - 1]!.entry_hash : GENESIS_HASH_HEX;
      let seq = existing.length + 1;

      const batch: ProctoringEventEntity[] = [];
      for (const ev of body.events) {
        const entryHash = computeHashChainEntry({
          prevHash,
          seq,
          eventType: ev.event_type,
          occurredAtUtc: new Date(ev.occurred_at_ms).toISOString(),
          payload: ev.metadata,
        });
        batch.push({
          id: generateUuidV7(nowMs),
          org_id: ctx.orgId,
          exam_session_id: sessionId,
          assessment_id: session.assessment_id,
          event_type: ev.event_type,
          severity: ev.severity,
          source: ev.source,
          client_seq: seq,
          occurred_at_ms: ev.occurred_at_ms,
          metadata_json: ev.metadata,
          evidence_file_id: ev.evidence_file_id,
          entry_hash: entryHash,
        });
        prevHash = entryHash;
        seq++;
      }

      await deps.pg.proctoringEvents.appendBatch(ctx, batch);
      const samples: ProctoringEventSample[] = [...existing, ...batch].map((e) => ({
        eventType: e.event_type,
        occurredAtMs: e.occurred_at_ms,
      }));
      const triggeredActions = evaluateProctoringPolicy(
        assessment.proctoring_policy_json.rules,
        samples,
      );

      if (triggeredActions.some((a) => a.action === 'PAUSE_FOR_PROCTOR_UNLOCK')) {
        await deps.pg.examSessions.saveWithCas(
          ctx,
          { ...session, session_state: 'paused', updated_at_ms: nowMs },
          session.version,
        );
      }

      await deps.realtime.publish(proctoringChannel(ctx.orgId, session.assessment_id), 'telemetry', {
        session_id: sessionId,
        accepted: batch.length,
        triggered_actions: triggeredActions,
      });

      return c.json({ accepted: batch.length, triggered_actions: triggeredActions }, 200);
    },
  );

  app.get(
    '/api/v1/orgs/:orgId/assessments/:assessId/proctoring/live-delta',
    ...tenantAuth,
    requirePermission('proctoring_telemetry', 'read'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const sinceSeq = Number.parseInt(c.req.query('since_seq') ?? '0', 10);
      const ifNoneMatch = c.req.header('if-none-match');

      const delta = await deps.realtime.getCoalescedDeltaSync(
        proctoringChannel(ctx.orgId, assessId),
        sinceSeq,
        ifNoneMatch,
        getNowMs(deps),
      );
      c.header('ETag', delta.etag);
      if (delta.status === 304) {
        return c.body(null, 304);
      }

      const sessions = await deps.pg.examSessions.listByAssessment(ctx, assessId);
      const sessionViews = [];
      for (const s of sessions) {
        const events = await deps.pg.proctoringEvents.listBySession(ctx, s.id);
        sessionViews.push({
          session_id: s.id,
          candidate_user_id: s.candidate_user_id,
          session_state: s.session_state,
          seb_verified: s.seb_verified,
          last_heartbeat_at_ms: s.last_heartbeat_at_ms,
          flag_count: events.filter((e) => e.severity === 'medium' || e.severity === 'high').length,
        });
      }

      return c.json({ latest_seq: delta.latestSeq, sessions: sessionViews }, 200);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/assessments/:assessId/proctoring/warnings',
    ...tenantAuth,
    requirePermission('proctoring_control', 'execute'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, InvigilatorWarningRequestSchema);

      const session = await deps.pg.examSessions.findById(ctx, body.exam_session_id);
      if (!session || session.assessment_id !== assessId) {
        throw new DomainError('SESSION_NOT_FOUND', 404, 'Exam session not found for assessment');
      }

      const command: InvigilatorCommand = {
        command_id: generateUuidV7(nowMs),
        type: body.pause_session ? 'PAUSE' : 'WARNING',
        message: body.message,
        issued_at_ms: nowMs,
      };
      await enqueueSessionCommand(deps, session.id, command);

      if (body.pause_session) {
        await deps.pg.examSessions.saveWithCas(
          ctx,
          { ...session, session_state: 'paused', updated_at_ms: nowMs },
          session.version,
        );
      }

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: body.pause_session ? 'INVIGILATOR_SESSION_PAUSED' : 'INVIGILATOR_WARNING_SENT',
        target_entity: 'exam_session',
        target_id: session.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      await deps.realtime.publish(proctoringChannel(ctx.orgId, assessId), 'warning', {
        session_id: session.id,
        command_id: command.command_id,
      });

      return c.json({ command_id: command.command_id, issued_at_ms: nowMs }, 201);
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/assessments/:assessId/proctoring/extend-time',
    ...tenantAuth,
    requirePermission('proctoring_control', 'execute'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, TimeExtensionRequestSchema);

      const session = await deps.pg.examSessions.findById(ctx, body.exam_session_id);
      if (!session || session.assessment_id !== assessId) {
        throw new DomainError('SESSION_NOT_FOUND', 404, 'Exam session not found for assessment');
      }

      const newDeadlineMs = session.server_deadline_at_ms + body.added_seconds * 1000;
      await deps.pg.examSessions.saveWithCas(
        ctx,
        { ...session, server_deadline_at_ms: newDeadlineMs, updated_at_ms: nowMs },
        session.version,
      );

      await enqueueSessionCommand(deps, session.id, {
        command_id: generateUuidV7(nowMs),
        type: 'TIME_EXTENSION',
        added_seconds: body.added_seconds,
        message: body.reason,
        issued_at_ms: nowMs,
      });

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'INVIGILATOR_TIME_EXTENDED',
        target_entity: 'exam_session',
        target_id: session.id,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json(
        {
          session_id: session.id,
          server_deadline_at_ms: newDeadlineMs,
        },
        200,
      );
    },
  );

  app.post(
    '/api/v1/orgs/:orgId/assessments/:assessId/proctoring/flags/:flagId/review',
    ...tenantAuth,
    requirePermission('proctoring_control', 'execute'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const assessId = c.req.param('assessId');
      const flagId = c.req.param('flagId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, FlagReviewBodySchema);

      const session = await deps.pg.examSessions.findById(ctx, body.exam_session_id);
      if (!session || session.assessment_id !== assessId) {
        throw new DomainError('SESSION_NOT_FOUND', 404, 'Exam session not found for assessment');
      }

      if (body.decision === 'resume_session' && session.session_state === 'paused') {
        await deps.pg.examSessions.saveWithCas(
          ctx,
          { ...session, session_state: 'active', updated_at_ms: nowMs },
          session.version,
        );
        await enqueueSessionCommand(deps, session.id, {
          command_id: generateUuidV7(nowMs),
          type: 'RESUME',
          message: body.notes,
          issued_at_ms: nowMs,
        });
      }

      const submission = await deps.pg.submissions.findBySessionId(ctx, session.id);
      if (submission) {
        const result = await deps.pg.results.findBySubmissionId(ctx, submission.id);
        if (result) {
          await deps.pg.results.save(ctx, {
            ...result,
            integrity_verdict: body.decision === 'confirm_flag' ? 'flagged_confirmed' : 'cleared',
          });
        }
      }

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'PROCTORING_FLAG_REVIEWED',
        target_entity: 'proctoring_flag',
        target_id: flagId,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json({ flag_id: flagId, decision: body.decision, reviewed_at_ms: nowMs }, 200);
    },
  );

  app.post(
    '/api/v1/candidate/results/:resultId/appeals',
    ...tenantAuth,
    requirePermission('proctoring_appeal', 'create'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const resultId = c.req.param('resultId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, AppealCreateRequestSchema);

      const result = await findResultByIdInOrg(deps, ctx, resultId);
      if (!result) {
        throw new DomainError('RESULT_NOT_FOUND', 404, 'Result not found');
      }
      if (result.candidate_user_id !== ctx.actorUserId) {
        throw new DomainError('FORBIDDEN', 403, 'Result belongs to another candidate');
      }

      const appealId = generateUuidV7(nowMs);
      const appeal: StoredAppeal = {
        id: appealId,
        org_id: ctx.orgId,
        result_id: resultId,
        candidate_user_id: ctx.actorUserId,
        reason: body.reason,
        supporting_file_ids: body.supporting_file_ids,
        status: 'pending_review',
        created_at_ms: nowMs,
      };
      await deps.pg.cache.setJson(appealCacheKey(ctx.orgId, appealId), appeal, 604_800);
      await deps.pg.results.save(ctx, {
        ...result,
        integrity_verdict: 'pending_review',
      });

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'PROCTORING_APPEAL_SUBMITTED',
        target_entity: 'proctoring_appeal',
        target_id: appealId,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json(
        {
          appeal_id: appealId,
          result_id: resultId,
          status: 'pending_review',
          created_at_ms: nowMs,
        },
        201,
      );
    },
  );

  app.patch(
    '/api/v1/orgs/:orgId/appeals/:appealId',
    ...tenantAuth,
    requirePermission('proctoring_appeal', 'resolve'),
    async (c) => {
      const ctx = requireTenantCtx(c);
      const appealId = c.req.param('appealId');
      const nowMs = getNowMs(deps);
      const body = await parseValidatedBody(c, AppealResolveRequestSchema);

      const appeal = await deps.pg.cache.getJson<StoredAppeal>(appealCacheKey(ctx.orgId, appealId));
      if (!appeal) {
        throw new DomainError('APPEAL_NOT_FOUND', 404, 'Appeal not found');
      }

      const result = await findResultByIdInOrg(deps, ctx, appeal.result_id);
      if (!result) {
        throw new DomainError('RESULT_NOT_FOUND', 404, 'Result not found');
      }

      await deps.pg.results.save(ctx, {
        ...result,
        integrity_verdict: body.verdict,
        passed: body.verdict === 'invalidated' ? false : result.passed,
      });

      await deps.pg.cache.setJson<StoredAppeal>(
        appealCacheKey(ctx.orgId, appealId),
        {
          ...appeal,
          status: 'resolved',
          verdict: body.verdict,
          resolution_notes: body.resolution_notes,
          resolved_at_ms: nowMs,
        },
        604_800,
      );

      await deps.pg.auditLogs.append(ctx, {
        org_id: ctx.orgId,
        actor_user_id: ctx.actorUserId,
        actor_role: ctx.roles[0]!,
        action: 'PROCTORING_APPEAL_RESOLVED',
        target_entity: 'proctoring_appeal',
        target_id: appealId,
        correlation_id: ctx.traceId,
        occurred_at_ms: nowMs,
        pii_payload_encrypted: null,
      });

      return c.json(
        {
          appeal_id: appealId,
          verdict: body.verdict,
          resolved_at_ms: nowMs,
        },
        200,
      );
    },
  );
}
