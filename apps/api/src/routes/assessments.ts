import {
  type ActionType,
  type AssessmentEntity,
  type AssessmentLifecycleState,
  type AssessmentQuestionEntity,
  type AssessmentSectionEntity,
  type CandidateAssignmentEntity,
  CreateAssessmentRequestSchema,
  CreateAssignmentRequestSchema,
  CreateSectionRequestSchema,
  PaginationQuerySchema,
  PutSectionItemsRequestSchema,
  type ResourceType,
  TimestampMsSchema,
  UpdateAssessmentRequestSchema,
} from '@quizsentinel/contracts';
import {
  DomainError,
  assertPermission,
  assertSameTenant,
  generateUuidV7,
  transitionAssessmentState,
  validatePublishReadiness,
} from '@quizsentinel/domain';
import type { TenantContextView } from '@quizsentinel/ports';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type ApiDeps, type AppEnv, getNowMs, requireTenantCtx } from '../context.js';
import { parseValidatedBody, parseValidatedQuery } from '../middleware.js';

const ScheduleOverrideBodySchema = z
  .object({
    scheduled_start_at_ms: TimestampMsSchema.optional(),
    scheduled_end_at_ms: TimestampMsSchema.optional(),
  })
  .strict();

function requireAssessmentPermission(
  c: Context<AppEnv>,
  resource: ResourceType,
  action: ActionType,
): TenantContextView {
  const ctx = requireTenantCtx(c);
  assertSameTenant(ctx, c.req.param('orgId')!);
  assertPermission(ctx, resource, action);
  return ctx;
}

async function appendAudit(
  deps: ApiDeps,
  ctx: TenantContextView,
  action: string,
  targetEntity: string,
  targetId: string,
  occurredAtMs: number,
): Promise<void> {
  await deps.pg.auditLogs.append(ctx, {
    org_id: ctx.orgId,
    actor_user_id: ctx.actorUserId,
    actor_role: ctx.roles[0]!,
    action,
    target_entity: targetEntity,
    target_id: targetId,
    correlation_id: ctx.traceId,
    occurred_at_ms: occurredAtMs,
    pii_payload_encrypted: null,
  });
}

function assertScheduleOrder(startAtMs: number | null, endAtMs: number | null): void {
  if (startAtMs !== null && endAtMs !== null && startAtMs >= endAtMs) {
    throw new DomainError(
      'INVALID_SCHEDULE_WINDOW',
      422,
      'Scheduled start time must precede scheduled end time',
    );
  }
}

async function parseOptionalScheduleOverrides(
  c: Context<AppEnv>,
): Promise<z.infer<typeof ScheduleOverrideBodySchema>> {
  const raw = await c.req.text();
  if (raw.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError('INVALID_JSON', 400, 'Request body must be valid JSON');
  }
  return ScheduleOverrideBodySchema.parse(parsed);
}

const LOCKING_LIFECYCLE_STATES = new Set<AssessmentLifecycleState>([
  'published',
  'scheduled',
  'active',
]);

function registerLifecycleRoute(
  app: Hono<AppEnv>,
  deps: ApiDeps,
  suffix: string,
  targetState: AssessmentLifecycleState,
  acceptScheduleOverrides: boolean,
): void {
  app.post(`/api/v1/orgs/:orgId/assessments/:assessId/${suffix}`, async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'publish');
    const assessId = c.req.param('assessId');
    const scheduleOverrides = acceptScheduleOverrides
      ? await parseOptionalScheduleOverrides(c)
      : {};
    const now = getNowMs(deps);

    const saved = await deps.pg.withTenantTx(ctx.orgId, async (tx) => {
      const existing = await deps.pg.assessments.findById(ctx, assessId);
      if (!existing) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }

      const nextStart = scheduleOverrides.scheduled_start_at_ms ?? existing.scheduled_start_at_ms;
      const nextEnd = scheduleOverrides.scheduled_end_at_ms ?? existing.scheduled_end_at_ms;
      const activeCount = await deps.pg.examSessions.countByAssessment(ctx, assessId);
      const nextState = transitionAssessmentState(existing.lifecycle_state, targetState, {
        activeOrCompletedSessionCount: activeCount,
      });

      const candidate: AssessmentEntity = {
        ...existing,
        lifecycle_state: nextState,
        scheduled_start_at_ms: nextStart,
        scheduled_end_at_ms: nextEnd,
        updated_at_ms: now,
      };

      if (LOCKING_LIFECYCLE_STATES.has(targetState)) {
        const [sections, items] = await Promise.all([
          deps.pg.assessments.listSections(ctx, assessId),
          deps.pg.assessments.listAssessmentQuestions(ctx, assessId),
        ]);
        validatePublishReadiness({ assessment: candidate, sections, items });
        const versionIds = Array.from(new Set(items.map((item) => item.question_version_id)));
        await tx.query(
          'UPDATE question_versions SET is_locked = true WHERE org_id = $1 AND id = ANY($2::uuid[])',
          [ctx.orgId, versionIds],
        );
      }

      const persisted = await deps.pg.assessments.save(ctx, candidate);
      await appendAudit(deps, ctx, `assessment.${suffix}`, 'assessment', assessId, now);
      return persisted;
    });

    return c.json(saved, 200);
  });
}

export function registerAssessmentRoutes(app: Hono<AppEnv>, deps: ApiDeps): void {
  // --- Assessment CRUD ---
  app.get('/api/v1/orgs/:orgId/assessments', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'read');
    const query = parseValidatedQuery(c, PaginationQuerySchema);
    const page = await deps.pg.assessments.list(ctx, query);
    return c.json({ items: page.items, next_cursor: page.nextCursor, has_more: page.hasMore }, 200);
  });

  app.post('/api/v1/orgs/:orgId/assessments', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'create');
    const body = await parseValidatedBody(c, CreateAssessmentRequestSchema);
    assertScheduleOrder(body.scheduled_start_at_ms, body.scheduled_end_at_ms);

    const now = getNowMs(deps);
    const assessment: AssessmentEntity = {
      id: generateUuidV7(now),
      org_id: ctx.orgId,
      title: body.title,
      description: body.description,
      lifecycle_state: 'draft',
      scheduled_start_at_ms: body.scheduled_start_at_ms,
      scheduled_end_at_ms: body.scheduled_end_at_ms,
      duration_seconds: body.duration_seconds,
      grace_period_seconds: body.grace_period_seconds,
      max_attempts: body.max_attempts,
      passing_score_percent: body.passing_score_percent,
      navigation_mode: body.navigation_mode,
      shuffle_questions: body.shuffle_questions,
      shuffle_options: body.shuffle_options,
      seb_required: body.seb_required,
      seb_validation_mode: body.seb_validation_mode,
      seb_config_template_json: body.seb_config_template,
      seb_config_key_hash: null,
      proctoring_policy_json: body.proctoring_policy ?? {
        enabled: false,
        webcam_snapshots_enabled: false,
        snapshot_interval_sec: 60,
        require_proctoring_clearance: false,
        rules: [],
      },
      result_release_mode: body.result_release_mode,
      blind_grading: body.blind_grading,
      require_proctoring_clearance: body.require_proctoring_clearance,
      created_by: ctx.actorUserId,
      created_at_ms: now,
      updated_at_ms: now,
    };

    const saved = await deps.pg.assessments.save(ctx, assessment);
    await appendAudit(deps, ctx, 'assessment.created', 'assessment', saved.id, now);
    return c.json(saved, 201);
  });

  app.get('/api/v1/orgs/:orgId/assessments/:assessId', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'read');
    const assessId = c.req.param('assessId');
    const assessment = await deps.pg.assessments.findById(ctx, assessId);
    if (!assessment) {
      throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
    }
    const [sections, items] = await Promise.all([
      deps.pg.assessments.listSections(ctx, assessId),
      deps.pg.assessments.listAssessmentQuestions(ctx, assessId),
    ]);
    return c.json({ ...assessment, sections, items }, 200);
  });

  app.patch('/api/v1/orgs/:orgId/assessments/:assessId', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'update');
    const assessId = c.req.param('assessId');
    const body = await parseValidatedBody(c, UpdateAssessmentRequestSchema);
    const existing = await deps.pg.assessments.findById(ctx, assessId);
    if (!existing) {
      throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
    }

    let nextState = existing.lifecycle_state;
    if (body.lifecycle_state !== undefined && body.lifecycle_state !== existing.lifecycle_state) {
      const activeCount = await deps.pg.examSessions.countByAssessment(ctx, assessId);
      nextState = transitionAssessmentState(existing.lifecycle_state, body.lifecycle_state, {
        activeOrCompletedSessionCount: activeCount,
      });
    }

    const nextStart =
      body.scheduled_start_at_ms !== undefined
        ? body.scheduled_start_at_ms
        : existing.scheduled_start_at_ms;
    const nextEnd =
      body.scheduled_end_at_ms !== undefined
        ? body.scheduled_end_at_ms
        : existing.scheduled_end_at_ms;
    assertScheduleOrder(nextStart, nextEnd);

    const now = getNowMs(deps);
    const updated: AssessmentEntity = {
      ...existing,
      title: body.title ?? existing.title,
      description: body.description ?? existing.description,
      lifecycle_state: nextState,
      scheduled_start_at_ms: nextStart,
      scheduled_end_at_ms: nextEnd,
      duration_seconds: body.duration_seconds ?? existing.duration_seconds,
      grace_period_seconds: body.grace_period_seconds ?? existing.grace_period_seconds,
      max_attempts: body.max_attempts ?? existing.max_attempts,
      passing_score_percent: body.passing_score_percent ?? existing.passing_score_percent,
      navigation_mode: body.navigation_mode ?? existing.navigation_mode,
      shuffle_questions: body.shuffle_questions ?? existing.shuffle_questions,
      shuffle_options: body.shuffle_options ?? existing.shuffle_options,
      seb_required: body.seb_required ?? existing.seb_required,
      seb_validation_mode: body.seb_validation_mode ?? existing.seb_validation_mode,
      seb_config_template_json:
        body.seb_config_template !== undefined
          ? body.seb_config_template
          : existing.seb_config_template_json,
      proctoring_policy_json: body.proctoring_policy ?? existing.proctoring_policy_json,
      result_release_mode: body.result_release_mode ?? existing.result_release_mode,
      blind_grading: body.blind_grading ?? existing.blind_grading,
      require_proctoring_clearance:
        body.require_proctoring_clearance ?? existing.require_proctoring_clearance,
      updated_at_ms: now,
    };

    const saved = await deps.pg.assessments.save(ctx, updated);
    await appendAudit(deps, ctx, 'assessment.updated', 'assessment', saved.id, now);
    return c.json(saved, 200);
  });

  // --- Sections & Items ---
  app.post('/api/v1/orgs/:orgId/assessments/:assessId/sections', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'update');
    const assessId = c.req.param('assessId');
    const assessment = await deps.pg.assessments.findById(ctx, assessId);
    if (!assessment) {
      throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
    }
    if (assessment.lifecycle_state !== 'draft') {
      throw new DomainError(
        'ASSESSMENT_LOCKED',
        409,
        'Sections can only be added while assessment is in draft',
      );
    }

    const body = await parseValidatedBody(c, CreateSectionRequestSchema);
    const now = getNowMs(deps);
    const section: AssessmentSectionEntity = {
      id: generateUuidV7(now),
      org_id: ctx.orgId,
      assessment_id: assessId,
      title: body.title,
      sort_order: body.sort_order,
      section_duration_seconds: body.section_duration_seconds,
      pick_random_count: body.pick_random_count,
      min_passing_percent: body.min_passing_percent,
    };

    const saved = await deps.pg.assessments.saveSection(ctx, section);
    await appendAudit(deps, ctx, 'assessment_section.created', 'assessment_section', saved.id, now);
    return c.json(saved, 201);
  });

  app.put('/api/v1/orgs/:orgId/assessments/:assessId/sections/:secId/items', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'update');
    const assessId = c.req.param('assessId');
    const secId = c.req.param('secId');
    const body = await parseValidatedBody(c, PutSectionItemsRequestSchema);
    const now = getNowMs(deps);

    const items = await deps.pg.unitOfWork.runInTenantTransaction(ctx, async () => {
      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }
      if (assessment.lifecycle_state !== 'draft') {
        throw new DomainError(
          'ASSESSMENT_LOCKED',
          409,
          'Section items can only be modified while assessment is in draft',
        );
      }
      const sections = await deps.pg.assessments.listSections(ctx, assessId);
      if (!sections.some((sec) => sec.id === secId)) {
        throw new DomainError('SECTION_NOT_FOUND', 404, 'Assessment section not found');
      }

      const entities: AssessmentQuestionEntity[] = [];
      for (const item of body.items) {
        const question = await deps.pg.questions.findById(ctx, item.question_id);
        if (!question) {
          throw new DomainError('QUESTION_NOT_FOUND', 404, `Question '${item.question_id}' not found`);
        }
        if (question.status === 'archived') {
          throw new DomainError(
            'QUESTION_ARCHIVED',
            422,
            `Archived question '${item.question_id}' cannot be added to an assessment`,
          );
        }
        entities.push({
          id: generateUuidV7(now),
          org_id: ctx.orgId,
          assessment_id: assessId,
          section_id: secId,
          question_id: question.id,
          question_version_id: question.latest_version_id,
          sort_order: item.sort_order,
          marks_override: item.marks_override,
          negative_marks_override: item.negative_marks_override,
          partial_credit_rule_json: { msq_mode: item.msq_mode },
        });
      }

      await deps.pg.assessments.replaceSectionItems(ctx, assessId, secId, entities);
      await appendAudit(deps, ctx, 'assessment_section.items_updated', 'assessment_section', secId, now);
      return entities;
    });

    return c.json({ assessment_id: assessId, section_id: secId, items }, 200);
  });

  // --- Lifecycle Transitions ---
  registerLifecycleRoute(app, deps, 'publish', 'published', false);
  registerLifecycleRoute(app, deps, 'schedule', 'scheduled', true);
  registerLifecycleRoute(app, deps, 'activate', 'active', false);
  registerLifecycleRoute(app, deps, 'close', 'completed', false);
  registerLifecycleRoute(app, deps, 'archive', 'archived', false);

  // --- Candidate Assignments ---
  app.get('/api/v1/orgs/:orgId/assessments/:assessId/assignments', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'read');
    const assessId = c.req.param('assessId');
    const assessment = await deps.pg.assessments.findById(ctx, assessId);
    if (!assessment) {
      throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
    }
    const query = parseValidatedQuery(c, PaginationQuerySchema);
    const page = await deps.pg.assignments.listByAssessment(ctx, assessId, query);
    return c.json({ items: page.items, next_cursor: page.nextCursor, has_more: page.hasMore }, 200);
  });

  app.post('/api/v1/orgs/:orgId/assessments/:assessId/assignments', async (c) => {
    const ctx = requireAssessmentPermission(c, 'assessment', 'update');
    const assessId = c.req.param('assessId');
    const body = await parseValidatedBody(c, CreateAssignmentRequestSchema);
    const now = getNowMs(deps);

    const entities = await deps.pg.unitOfWork.runInTenantTransaction(ctx, async () => {
      const assessment = await deps.pg.assessments.findById(ctx, assessId);
      if (!assessment) {
        throw new DomainError('ASSESSMENT_NOT_FOUND', 404, 'Assessment not found');
      }

      const uniqueCandidateIds = Array.from(new Set(body.candidate_user_ids));
      const upserts: CandidateAssignmentEntity[] = [];
      for (const candidateUserId of uniqueCandidateIds) {
        const membership = await deps.pg.memberships.findByUserAndOrg(candidateUserId, ctx.orgId);
        if (!membership || membership.membership_status !== 'active') {
          throw new DomainError(
            'CANDIDATE_NOT_IN_ORG',
            422,
            `Candidate '${candidateUserId}' is not an active member of this organization`,
          );
        }
        const existing = await deps.pg.assignments.findForCandidate(ctx, assessId, candidateUserId);
        const base: CandidateAssignmentEntity = existing ?? {
          id: generateUuidV7(now),
          org_id: ctx.orgId,
          assessment_id: assessId,
          candidate_user_id: candidateUserId,
          assignment_status: 'assigned',
          extra_time_seconds: 0,
          extra_time_percent: 0,
          max_attempts_override: null,
          attempts_used: 0,
          window_start_override_ms: null,
          window_end_override_ms: null,
          access_code_hash: null,
          created_at_ms: now,
        };
        upserts.push({
          ...base,
          extra_time_seconds: body.extra_time_seconds,
          extra_time_percent: body.extra_time_percent,
          max_attempts_override: body.max_attempts_override,
        });
      }

      await deps.pg.assignments.upsertMany(ctx, upserts);
      await appendAudit(deps, ctx, 'assessment.assignments_upserted', 'assessment', assessId, now);
      return upserts;
    });

    return c.json(
      { assessment_id: assessId, assigned_count: entities.length, items: entities },
      201,
    );
  });
}
