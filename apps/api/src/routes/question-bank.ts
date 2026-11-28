import {
  buildQuarantineObjectKey,
  buildVerifiedObjectKey,
  formatEnvelopeAad,
} from '@quizsentinel/adapters';
import {
  type ActionType,
  type AnswerKeySchema,
  BulkCreateQuestionsRequestSchema,
  ConfirmUploadRequestSchema,
  CreateCategoryRequestSchema,
  CreateQuestionRequestSchema,
  type CreateQuestionRequest,
  type FileAttachmentEntity,
  PaginationQuerySchema,
  PresignUploadRequestSchema,
  type QuestionCategoryEntity,
  type QuestionEntity,
  QuestionStatusSchema,
  type QuestionType,
  QuestionTypeSchema,
  type QuestionVersionEntity,
  type ResourceType,
  UpdateQuestionRequestSchema,
  UuidSchema,
} from '@quizsentinel/contracts';
import {
  DomainError,
  assertPermission,
  assertSameTenant,
  generateUuidV7,
  hasPermission,
} from '@quizsentinel/domain';
import type { TenantContextView } from '@quizsentinel/ports';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { type ApiDeps, type AppEnv, getNowMs, requireTenantCtx } from '../context.js';
import { parseValidatedBody, parseValidatedQuery } from '../middleware.js';

type AnswerKey = z.infer<typeof AnswerKeySchema>;

const UpdateCategoryRequestSchema = CreateCategoryRequestSchema.partial().strict();

const ListQuestionsQuerySchema = PaginationQuerySchema.extend({
  category_id: UuidSchema.optional(),
  status: QuestionStatusSchema.optional(),
  search: z.string().min(1).max(200).optional(),
}).strict();

const ImportQuestionsRequestSchema = z
  .object({
    format: z.enum(['json', 'csv', 'qti_xml']),
    content: z.string().min(1).max(5_000_000),
    primary_category_id: UuidSchema.nullable().default(null),
  })
  .strict();

const ExportQuestionsRequestSchema = z
  .object({
    format: z.enum(['json', 'csv', 'qti_xml']).default('json'),
    include_answer_keys: z.boolean().default(false),
    cursor: z.string().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(100).default(100),
  })
  .strict();

const MEDIA_PURPOSE_PERMISSIONS: Record<
  FileAttachmentEntity['purpose'],
  readonly [ResourceType, ActionType]
> = {
  question_media: ['question_bank', 'create'],
  org_logo: ['org_settings', 'update'],
  answer_upload: ['exam_attempt', 'execute'],
  proctoring_snapshot: ['exam_attempt', 'execute'],
  submission_snapshot: ['exam_attempt', 'execute'],
  scorecard_pdf: ['results', 'read'],
};

function requireOrgPermission(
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

function computeVersionContentHash(
  deps: ApiDeps,
  input: {
    questionType: QuestionType;
    promptBody: string;
    promptFileId: string | null;
    options: QuestionVersionEntity['options_json'];
    codingSpec: QuestionVersionEntity['coding_spec_json'];
    gradingRubric: QuestionVersionEntity['grading_rubric_json'];
  },
): string {
  return deps.crypto.sha256Hex(JSON.stringify(input));
}

async function encryptAnswerKeyForVersion(
  deps: ApiDeps,
  orgId: string,
  versionId: string,
  answerKey: AnswerKey | null,
): Promise<string | null> {
  if (answerKey === null) {
    return null;
  }
  const aad = formatEnvelopeAad(orgId, 'question_version', versionId, 1);
  const encrypted = await deps.crypto.encryptEnvelope(JSON.stringify(answerKey), aad);
  return encrypted.ciphertext;
}

async function decryptAnswerKeyForVersion(
  deps: ApiDeps,
  orgId: string,
  version: QuestionVersionEntity,
): Promise<AnswerKey | null> {
  if (version.answer_key_encrypted === null) {
    return null;
  }
  const aad = formatEnvelopeAad(orgId, 'question_version', version.id, 1);
  const json = await deps.crypto.decryptEnvelope(version.answer_key_encrypted, aad, '');
  return JSON.parse(json) as AnswerKey;
}

async function formatVersionDto(
  ctx: TenantContextView,
  version: QuestionVersionEntity,
  deps: ApiDeps,
) {
  const canReadKeys = hasPermission(
    ctx.roles,
    'question_answer_keys',
    'read',
    ctx.customPermissions,
  );
  const answerKey = canReadKeys ? await decryptAnswerKeyForVersion(deps, ctx.orgId, version) : null;
  return {
    id: version.id,
    org_id: version.org_id,
    question_id: version.question_id,
    version_number: version.version_number,
    content_hash_sha256: version.content_hash_sha256,
    prompt_body: version.prompt_body,
    prompt_file_id: version.prompt_file_id,
    options: version.options_json,
    answer_key: answerKey,
    coding_spec: version.coding_spec_json,
    grading_rubric: version.grading_rubric_json,
    is_locked: version.is_locked,
    created_by: version.created_by,
    created_at_ms: version.created_at_ms,
  };
}

async function assertCleanMediaIfPresent(
  ctx: TenantContextView,
  fileId: string | null,
  deps: ApiDeps,
): Promise<void> {
  if (fileId === null) {
    return;
  }
  const file = await deps.pg.fileAttachments.findById(ctx, fileId);
  if (!file || file.scan_status !== 'CLEAN') {
    throw new DomainError(
      'MEDIA_NOT_VERIFIED',
      422,
      'Referenced media file must exist and have CLEAN scan status',
    );
  }
}

async function createQuestionWithVersion(
  ctx: TenantContextView,
  input: CreateQuestionRequest,
  deps: ApiDeps,
  nowMs: number,
): Promise<{ question: QuestionEntity; version: QuestionVersionEntity }> {
  await assertCleanMediaIfPresent(ctx, input.prompt_file_id, deps);
  const questionId = generateUuidV7(nowMs);
  const versionId = generateUuidV7(nowMs);
  const answerKeyEncrypted = await encryptAnswerKeyForVersion(
    deps,
    ctx.orgId,
    versionId,
    input.answer_key,
  );
  const contentHash = computeVersionContentHash(deps, {
    questionType: input.question_type,
    promptBody: input.prompt_body,
    promptFileId: input.prompt_file_id,
    options: input.options,
    codingSpec: input.coding_spec,
    gradingRubric: input.grading_rubric,
  });

  const question: QuestionEntity = {
    id: questionId,
    org_id: ctx.orgId,
    primary_category_id: input.primary_category_id,
    question_type: input.question_type,
    difficulty: input.difficulty,
    status: 'active',
    latest_version_id: versionId,
    latest_version_number: 1,
    title_summary: input.title_summary,
    tag_slugs: input.tag_slugs,
    created_by: ctx.actorUserId,
    created_at_ms: nowMs,
    updated_at_ms: nowMs,
  };

  const version: QuestionVersionEntity = {
    id: versionId,
    org_id: ctx.orgId,
    question_id: questionId,
    version_number: 1,
    content_hash_sha256: contentHash,
    prompt_body: input.prompt_body,
    prompt_file_id: input.prompt_file_id,
    options_json: input.options,
    answer_key_encrypted: answerKeyEncrypted,
    coding_spec_json: input.coding_spec,
    grading_rubric_json: input.grading_rubric,
    is_locked: false,
    created_by: ctx.actorUserId,
    created_at_ms: nowMs,
  };

  return deps.pg.questions.saveQuestionAndVersion(ctx, question, version);
}

function parseCsvRows(csvText: string): string[][] {
  const normalized = csvText.replace(/\r\n?/g, '\n');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (inQuotes) {
      if (ch === '"' && normalized[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function parseCsvImport(content: string, defaultCategoryId: string | null): CreateQuestionRequest[] {
  const rows = parseCsvRows(content);
  if (rows.length < 2) {
    throw new DomainError('INVALID_CSV_IMPORT', 422, 'CSV import requires a header and at least one row');
  }
  const headers = rows[0]!.map((h) => h.trim().toLowerCase());
  const colIndex = new Map(headers.map((h, idx) => [h, idx]));
  const getCell = (cells: readonly string[], col: string): string => {
    const idx = colIndex.get(col);
    const value = idx === undefined ? '' : cells[idx];
    return value ? value.trim() : '';
  };

  const parsed: CreateQuestionRequest[] = [];
  for (const cells of rows.slice(1)) {
    const questionType = QuestionTypeSchema.parse(getCell(cells, 'question_type'));
    const optionsRaw = getCell(cells, 'options');
    const options =
      optionsRaw.length > 0
        ? optionsRaw.split('|').map((entry) => {
            const sep = entry.indexOf(':');
            const optionId = sep > 0 ? entry.slice(0, sep).trim() : entry.trim();
            const labelHtml = sep > 0 ? entry.slice(sep + 1).trim() : entry.trim();
            return { option_id: optionId, label_html: labelHtml };
          })
        : [];
    const correctRaw = getCell(cells, 'correct_options');
    const answerKey: AnswerKey | null =
      correctRaw.length > 0
        ? { correct_option_ids: correctRaw.split('|').map((v) => v.trim()) }
        : null;
    const tagsRaw = getCell(cells, 'tag_slugs');
    const tagSlugs = tagsRaw.length > 0 ? tagsRaw.split('|').map((v) => v.trim()) : [];
    const diffRaw = getCell(cells, 'difficulty');

    parsed.push(
      CreateQuestionRequestSchema.parse({
        primary_category_id: defaultCategoryId,
        question_type: questionType,
        difficulty: diffRaw.length > 0 ? diffRaw : 'medium',
        title_summary: getCell(cells, 'title_summary'),
        tag_slugs: tagSlugs,
        prompt_body: getCell(cells, 'prompt_body'),
        options,
        answer_key: answerKey,
      }),
    );
  }
  return parsed;
}

function unescapeXmlText(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function parseQtiXmlImport(
  xml: string,
  defaultCategoryId: string | null,
): CreateQuestionRequest[] {
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new DomainError(
      'XXE_REJECTED',
      422,
      'XML DOCTYPE and ENTITY declarations are prohibited',
    );
  }

  const itemMatches = [...xml.matchAll(/<(?:item|assessmentItem)\b([^>]*)>([\s\S]*?)<\/(?:item|assessmentItem)>/gi)];
  if (itemMatches.length === 0) {
    throw new DomainError('INVALID_QTI_XML', 422, 'QTI XML must contain at least one item element');
  }

  const parsed: CreateQuestionRequest[] = [];
  for (const match of itemMatches) {
    const attrs = match[1]!;
    const body = match[2]!;
    const titleMatch = /\btitle\s*=\s*"([^"]*)"/i.exec(attrs);
    const promptMatch = /<(?:mattext|prompt)\b[^>]*>([\s\S]*?)<\/(?:mattext|prompt)>/i.exec(body);
    const promptBody = promptMatch ? unescapeXmlText(promptMatch[1]!.trim()) : '';
    const titleSummary = titleMatch ? unescapeXmlText(titleMatch[1]!.trim()) : promptBody.slice(0, 120);

    const optionMatches = [
      ...body.matchAll(/<response_label\b[^>]*\bident\s*=\s*"([^"]+)"[^>]*>[\s\S]*?<mattext\b[^>]*>([\s\S]*?)<\/mattext>[\s\S]*?<\/response_label>/gi),
    ];
    const options = optionMatches.map((opt) => ({
      option_id: opt[1]!,
      label_html: unescapeXmlText(opt[2]!.trim()),
    }));

    const correctMatches = [...body.matchAll(/<varequal\b[^>]*>([\s\S]*?)<\/varequal>/gi)];
    const correctIds = correctMatches.map((m) => unescapeXmlText(m[1]!.trim()));
    const questionType: QuestionType = options.length > 0 ? 'mcq_single' : 'short_answer';

    parsed.push(
      CreateQuestionRequestSchema.parse({
        primary_category_id: defaultCategoryId,
        question_type: questionType,
        title_summary: titleSummary,
        prompt_body: promptBody,
        options,
        answer_key: correctIds.length > 0 ? { correct_option_ids: correctIds } : null,
      }),
    );
  }
  return parsed;
}

function parseImportQuestions(
  input: z.infer<typeof ImportQuestionsRequestSchema>,
): CreateQuestionRequest[] {
  if (input.format === 'csv') {
    return BulkCreateQuestionsRequestSchema.parse({
      questions: parseCsvImport(input.content, input.primary_category_id),
    }).questions;
  }
  if (input.format === 'qti_xml') {
    return BulkCreateQuestionsRequestSchema.parse({
      questions: parseQtiXmlImport(input.content, input.primary_category_id),
    }).questions;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(input.content);
  } catch {
    throw new DomainError('INVALID_JSON_IMPORT', 422, 'Imported JSON content is malformed');
  }
  const questions = Array.isArray(rawJson)
    ? rawJson
    : (rawJson as { questions?: unknown }).questions;
  return BulkCreateQuestionsRequestSchema.parse({ questions }).questions;
}

function escapeCsvCell(raw: string): string {
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}

function getCorrectOptionIds(version: Awaited<ReturnType<typeof formatVersionDto>>): readonly string[] {
  return version.answer_key?.correct_option_ids ?? [];
}

function formatExportContent(
  format: 'json' | 'csv' | 'qti_xml',
  entries: readonly {
    question: QuestionEntity;
    version: Awaited<ReturnType<typeof formatVersionDto>>;
  }[],
): string {
  if (format === 'json') {
    return JSON.stringify(entries, null, 2);
  }
  if (format === 'csv') {
    const header = 'id,question_type,difficulty,title_summary,prompt_body,options,correct_options';
    const rows = entries.map(({ question, version }) => {
      const optionsStr = version.options
        .map((opt) => `${opt.option_id}:${opt.label_html}`)
        .join('|');
      const correctStr = getCorrectOptionIds(version).join('|');
      return [
        question.id,
        question.question_type,
        question.difficulty,
        question.title_summary,
        version.prompt_body,
        optionsStr,
        correctStr,
      ]
        .map(escapeCsvCell)
        .join(',');
    });
    return [header, ...rows].join('\n');
  }

  const itemXml = entries
    .map(({ question, version }) => {
      const optionsXml = version.options
        .map(
          (opt) =>
            `      <response_label ident="${escapeXmlText(opt.option_id)}"><material><mattext>${escapeXmlText(opt.label_html)}</mattext></material></response_label>`,
        )
        .join('\n');
      const correctXml = getCorrectOptionIds(version)
        .map((cid) => `      <varequal>${escapeXmlText(cid)}</varequal>`)
        .join('\n');
      return [
        `  <item ident="${escapeXmlText(question.id)}" title="${escapeXmlText(question.title_summary)}">`,
        '    <presentation>',
        `      <material><mattext>${escapeXmlText(version.prompt_body)}</mattext></material>`,
        optionsXml,
        '    </presentation>',
        correctXml.length > 0 ? `    <resprocessing>${correctXml}</resprocessing>` : '',
        '  </item>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<questestinterop>\n${itemXml}\n</questestinterop>`;
}

async function createQuestionsBatch(
  ctx: TenantContextView,
  questions: readonly CreateQuestionRequest[],
  auditAction: string,
  deps: ApiDeps,
  nowMs: number,
) {
  return deps.pg.unitOfWork.runInTenantTransaction(ctx, async () => {
    const results = [];
    for (const qInput of questions) {
      const saved = await createQuestionWithVersion(ctx, qInput, deps, nowMs);
      results.push({
        question: saved.question,
        latest_version: await formatVersionDto(ctx, saved.version, deps),
      });
    }
    await appendAudit(deps, ctx, auditAction, 'question_bank', ctx.orgId, nowMs);
    return results;
  });
}

export function registerQuestionBankRoutes(app: Hono<AppEnv>, deps: ApiDeps): void {
  // --- Categories ---
  app.get('/api/v1/orgs/:orgId/categories', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'read');
    const items = await deps.pg.categories.listByOrg(ctx);
    return c.json({ items }, 200);
  });

  app.post('/api/v1/orgs/:orgId/categories', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'create');
    const body = await parseValidatedBody(c, CreateCategoryRequestSchema);
    if (body.parent_category_id !== null) {
      const existing = await deps.pg.categories.listByOrg(ctx);
      if (!existing.some((cat) => cat.id === body.parent_category_id)) {
        throw new DomainError('PARENT_CATEGORY_NOT_FOUND', 404, 'Parent category not found');
      }
    }
    const now = getNowMs(deps);
    const category: QuestionCategoryEntity = {
      id: generateUuidV7(now),
      org_id: ctx.orgId,
      parent_category_id: body.parent_category_id,
      kind: body.kind,
      name: body.name,
      slug: body.slug,
      sort_order: body.sort_order,
      created_at_ms: now,
    };
    const saved = await deps.pg.categories.save(ctx, category);
    await appendAudit(deps, ctx, 'category.created', 'question_category', saved.id, now);
    return c.json(saved, 201);
  });

  app.patch('/api/v1/orgs/:orgId/categories/:catId', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'update');
    const catId = c.req.param('catId');
    const body = await parseValidatedBody(c, UpdateCategoryRequestSchema);
    const categories = await deps.pg.categories.listByOrg(ctx);
    const existing = categories.find((cat) => cat.id === catId);
    if (!existing) {
      throw new DomainError('CATEGORY_NOT_FOUND', 404, 'Question category not found');
    }
    const nextParentId =
      body.parent_category_id !== undefined ? body.parent_category_id : existing.parent_category_id;
    if (nextParentId !== null) {
      if (nextParentId === catId) {
        throw new DomainError('INVALID_PARENT_CATEGORY', 422, 'Category cannot be its own parent');
      }
      if (!categories.some((cat) => cat.id === nextParentId)) {
        throw new DomainError('PARENT_CATEGORY_NOT_FOUND', 404, 'Parent category not found');
      }
    }
    const updated: QuestionCategoryEntity = {
      ...existing,
      parent_category_id: nextParentId,
      kind: body.kind ?? existing.kind,
      name: body.name ?? existing.name,
      slug: body.slug ?? existing.slug,
      sort_order: body.sort_order ?? existing.sort_order,
    };
    const saved = await deps.pg.categories.save(ctx, updated);
    await appendAudit(deps, ctx, 'category.updated', 'question_category', saved.id, getNowMs(deps));
    return c.json(saved, 200);
  });

  app.delete('/api/v1/orgs/:orgId/categories/:catId', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'delete');
    const catId = c.req.param('catId');
    const categories = await deps.pg.categories.listByOrg(ctx);
    if (!categories.some((cat) => cat.id === catId)) {
      throw new DomainError('CATEGORY_NOT_FOUND', 404, 'Question category not found');
    }
    await deps.pg.categories.delete(ctx, catId);
    await appendAudit(deps, ctx, 'category.deleted', 'question_category', catId, getNowMs(deps));
    return c.json({ deleted: true, id: catId }, 200);
  });

  // --- Bulk / Import / Export (registered before :qId routes) ---
  app.post('/api/v1/orgs/:orgId/questions/bulk', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'create');
    const body = await parseValidatedBody(c, BulkCreateQuestionsRequestSchema);
    const items = await createQuestionsBatch(
      ctx,
      body.questions,
      'question.bulk_created',
      deps,
      getNowMs(deps),
    );
    return c.json({ created_count: items.length, items }, 201);
  });

  app.post('/api/v1/orgs/:orgId/questions/import', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'create');
    const body = await parseValidatedBody(c, ImportQuestionsRequestSchema);
    const parsedQuestions = parseImportQuestions(body);
    const items = await createQuestionsBatch(
      ctx,
      parsedQuestions,
      'question.imported',
      deps,
      getNowMs(deps),
    );
    return c.json({ format: body.format, imported_count: items.length, items }, 201);
  });

  app.post('/api/v1/orgs/:orgId/questions/export', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'read');
    const body = await parseValidatedBody(c, ExportQuestionsRequestSchema);
    if (body.include_answer_keys) {
      assertPermission(ctx, 'question_answer_keys', 'read');
    }

    const page = await deps.pg.questions.list(ctx, { cursor: body.cursor, limit: body.limit });
    const entries = await Promise.all(
      page.items.map(async (question) => {
        const version = (await deps.pg.questions.findVersionById(ctx, question.latest_version_id))!;
        const dto = await formatVersionDto(ctx, version, deps);
        return {
          question,
          version: body.include_answer_keys ? dto : { ...dto, answer_key: null },
        };
      }),
    );

    const content = formatExportContent(body.format, entries);
    await appendAudit(deps, ctx, 'question.exported', 'question_bank', ctx.orgId, getNowMs(deps));
    return c.json(
      {
        format: body.format,
        count: entries.length,
        next_cursor: page.nextCursor,
        has_more: page.hasMore,
        content,
        items: entries,
      },
      200,
    );
  });

  // --- Questions & Immutable Versions ---
  app.get('/api/v1/orgs/:orgId/questions', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'read');
    const query = parseValidatedQuery(c, ListQuestionsQuerySchema);
    const page = await deps.pg.questions.list(ctx, {
      cursor: query.cursor,
      limit: query.limit,
      categoryId: query.category_id,
      status: query.status,
      search: query.search,
    });
    return c.json({ items: page.items, next_cursor: page.nextCursor, has_more: page.hasMore }, 200);
  });

  app.post('/api/v1/orgs/:orgId/questions', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'create');
    const body = await parseValidatedBody(c, CreateQuestionRequestSchema);
    const now = getNowMs(deps);
    const saved = await deps.pg.unitOfWork.runInTenantTransaction(ctx, async () => {
      const result = await createQuestionWithVersion(ctx, body, deps, now);
      await appendAudit(deps, ctx, 'question.created', 'question', result.question.id, now);
      return result;
    });
    return c.json(
      {
        question: saved.question,
        latest_version: await formatVersionDto(ctx, saved.version, deps),
      },
      201,
    );
  });

  app.get('/api/v1/orgs/:orgId/questions/:qId', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'read');
    const question = await deps.pg.questions.findById(ctx, c.req.param('qId'));
    if (!question) {
      throw new DomainError('QUESTION_NOT_FOUND', 404, 'Question not found');
    }
    const version = (await deps.pg.questions.findVersionById(ctx, question.latest_version_id))!;
    return c.json(
      {
        question,
        latest_version: await formatVersionDto(ctx, version, deps),
      },
      200,
    );
  });

  app.patch('/api/v1/orgs/:orgId/questions/:qId', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'update');
    const qId = c.req.param('qId');
    const body = await parseValidatedBody(c, UpdateQuestionRequestSchema);
    const now = getNowMs(deps);

    const saved = await deps.pg.unitOfWork.runInTenantTransaction(ctx, async () => {
      const existing = await deps.pg.questions.findById(ctx, qId);
      if (!existing) {
        throw new DomainError('QUESTION_NOT_FOUND', 404, 'Question not found');
      }
      const prevVersion = (await deps.pg.questions.findVersionById(
        ctx,
        existing.latest_version_id,
      ))!;
      const nextPromptFileId =
        body.prompt_file_id !== undefined ? body.prompt_file_id : prevVersion.prompt_file_id;
      await assertCleanMediaIfPresent(ctx, nextPromptFileId, deps);

      const nextVersionNumber = existing.latest_version_number + 1;
      const nextVersionId = generateUuidV7(now);
      const effectiveAnswerKey =
        body.answer_key !== undefined
          ? body.answer_key
          : await decryptAnswerKeyForVersion(deps, ctx.orgId, prevVersion);
      const answerKeyEncrypted = await encryptAnswerKeyForVersion(
        deps,
        ctx.orgId,
        nextVersionId,
        effectiveAnswerKey,
      );

      const nextPromptBody = body.prompt_body ?? prevVersion.prompt_body;
      const nextOptions = body.options ?? prevVersion.options_json;
      const nextCodingSpec =
        body.coding_spec !== undefined ? body.coding_spec : prevVersion.coding_spec_json;
      const nextRubric = body.grading_rubric ?? prevVersion.grading_rubric_json;

      const nextQuestion: QuestionEntity = {
        ...existing,
        primary_category_id:
          body.primary_category_id !== undefined
            ? body.primary_category_id
            : existing.primary_category_id,
        difficulty: body.difficulty ?? existing.difficulty,
        status: body.status ?? existing.status,
        latest_version_id: nextVersionId,
        latest_version_number: nextVersionNumber,
        title_summary: body.title_summary ?? existing.title_summary,
        tag_slugs: body.tag_slugs ?? existing.tag_slugs,
        updated_at_ms: now,
      };

      const nextVersion: QuestionVersionEntity = {
        id: nextVersionId,
        org_id: ctx.orgId,
        question_id: existing.id,
        version_number: nextVersionNumber,
        content_hash_sha256: computeVersionContentHash(deps, {
          questionType: existing.question_type,
          promptBody: nextPromptBody,
          promptFileId: nextPromptFileId,
          options: nextOptions,
          codingSpec: nextCodingSpec,
          gradingRubric: nextRubric,
        }),
        prompt_body: nextPromptBody,
        prompt_file_id: nextPromptFileId,
        options_json: nextOptions,
        answer_key_encrypted: answerKeyEncrypted,
        coding_spec_json: nextCodingSpec,
        grading_rubric_json: nextRubric,
        is_locked: false,
        created_by: ctx.actorUserId,
        created_at_ms: now,
      };

      const result = await deps.pg.questions.saveQuestionAndVersion(ctx, nextQuestion, nextVersion);
      await appendAudit(deps, ctx, 'question.version_created', 'question', existing.id, now);
      return result;
    });

    return c.json(
      {
        question: saved.question,
        latest_version: await formatVersionDto(ctx, saved.version, deps),
      },
      200,
    );
  });

  app.delete('/api/v1/orgs/:orgId/questions/:qId', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'delete');
    const qId = c.req.param('qId');
    const now = getNowMs(deps);

    await deps.pg.unitOfWork.runInTenantTransaction(ctx, async () => {
      const existing = await deps.pg.questions.findById(ctx, qId);
      if (!existing) {
        throw new DomainError('QUESTION_NOT_FOUND', 404, 'Question not found');
      }
      const prevVersion = (await deps.pg.questions.findVersionById(
        ctx,
        existing.latest_version_id,
      ))!;
      const nextVersionNumber = existing.latest_version_number + 1;
      const nextVersionId = generateUuidV7(now);
      const plainKey = await decryptAnswerKeyForVersion(deps, ctx.orgId, prevVersion);
      const reEncryptedKey = await encryptAnswerKeyForVersion(deps, ctx.orgId, nextVersionId, plainKey);

      await deps.pg.questions.saveQuestionAndVersion(
        ctx,
        {
          ...existing,
          status: 'archived',
          latest_version_id: nextVersionId,
          latest_version_number: nextVersionNumber,
          updated_at_ms: now,
        },
        {
          ...prevVersion,
          id: nextVersionId,
          version_number: nextVersionNumber,
          answer_key_encrypted: reEncryptedKey,
          created_by: ctx.actorUserId,
          created_at_ms: now,
        },
      );
      await appendAudit(deps, ctx, 'question.archived', 'question', existing.id, now);
    });

    return c.json({ archived: true, id: qId, status: 'archived' }, 200);
  });

  app.get('/api/v1/orgs/:orgId/questions/:qId/versions', async (c) => {
    const ctx = requireOrgPermission(c, 'question_bank', 'read');
    const qId = c.req.param('qId');
    const existing = await deps.pg.questions.findById(ctx, qId);
    if (!existing) {
      throw new DomainError('QUESTION_NOT_FOUND', 404, 'Question not found');
    }
    const versions = await deps.pg.questions.listVersions(ctx, qId);
    const formatted = await Promise.all(versions.map((v) => formatVersionDto(ctx, v, deps)));
    return c.json({ question_id: qId, versions: formatted }, 200);
  });

  // --- Media Upload & Malware Scan Gate ---
  app.post('/api/v1/orgs/:orgId/media/upload-url', async (c) => {
    const ctx = requireTenantCtx(c);
    assertSameTenant(ctx, c.req.param('orgId'));
    const body = await parseValidatedBody(c, PresignUploadRequestSchema);
    const [resource, action] = MEDIA_PURPOSE_PERMISSIONS[body.purpose];
    assertPermission(ctx, resource, action);

    const now = getNowMs(deps);
    const fileId = generateUuidV7(now);
    const objectKey = buildQuarantineObjectKey(ctx.orgId, fileId);
    const expiresInSeconds = 900;
    const uploadUrl = await deps.storage.createPresignedPutUrl({
      key: objectKey,
      contentType: body.mime_type,
      expiresInSeconds,
    });

    const record: FileAttachmentEntity = {
      id: fileId,
      org_id: ctx.orgId,
      uploader_user_id: ctx.actorUserId,
      purpose: body.purpose,
      storage_bucket: 'quizsentinel-media',
      object_key: objectKey,
      mime_type: body.mime_type,
      byte_size: body.byte_size,
      sha256_digest: body.sha256_digest,
      scan_status: 'PENDING_SCAN',
      encryption_dek_id: null,
      retention_expires_at_ms: null,
      created_at_ms: now,
    };
    await deps.pg.fileAttachments.save(ctx, record);
    await appendAudit(deps, ctx, 'media.upload_presigned', 'file_attachment', fileId, now);

    return c.json(
      {
        file_id: fileId,
        upload_url: uploadUrl,
        object_key: objectKey,
        scan_status: 'PENDING_SCAN',
        expires_in_seconds: expiresInSeconds,
      },
      201,
    );
  });

  app.post('/api/v1/orgs/:orgId/media/:fileId/confirm', async (c) => {
    const ctx = requireTenantCtx(c);
    assertSameTenant(ctx, c.req.param('orgId'));
    const fileId = c.req.param('fileId');
    const body = await parseValidatedBody(c, ConfirmUploadRequestSchema);
    const file = await deps.pg.fileAttachments.findById(ctx, fileId);
    if (!file) {
      throw new DomainError('MEDIA_NOT_FOUND', 404, 'Media attachment not found');
    }
    const [resource, action] = MEDIA_PURPOSE_PERMISSIONS[file.purpose];
    assertPermission(ctx, resource, action);

    if (file.scan_status !== 'PENDING_SCAN') {
      throw new DomainError('INVALID_SCAN_STATE', 409, 'Media attachment has already been scanned');
    }

    const bytes = await deps.storage.getObjectBytes(file.object_key);
    if (!bytes) {
      throw new DomainError(
        'UPLOADED_OBJECT_NOT_FOUND',
        404,
        'Uploaded media object not found in quarantine',
      );
    }

    const actualSha = deps.crypto.sha256Hex(bytes);
    if (actualSha !== body.sha256_digest || actualSha !== file.sha256_digest) {
      throw new DomainError(
        'CHECKSUM_MISMATCH',
        422,
        'Uploaded object SHA-256 digest does not match declared checksum',
      );
    }

    const now = getNowMs(deps);
    const scanResult = await deps.scanner.scanBytes(bytes, file.mime_type);
    if (scanResult.status === 'CLEAN') {
      const verifiedKey = buildVerifiedObjectKey(ctx.orgId, file.id);
      await deps.storage.putObject({
        key: verifiedKey,
        body: bytes,
        contentType: file.mime_type,
      });
      await deps.storage.deleteObject(file.object_key);
      const updated = await deps.pg.fileAttachments.save(ctx, {
        ...file,
        object_key: verifiedKey,
        scan_status: 'CLEAN',
      });
      await appendAudit(deps, ctx, 'media.scan_clean', 'file_attachment', file.id, now);
      return c.json(
        {
          file_id: updated.id,
          scan_status: updated.scan_status,
          object_key: updated.object_key,
          engine: scanResult.engine,
        },
        200,
      );
    }

    const quarantined = await deps.pg.fileAttachments.save(ctx, {
      ...file,
      scan_status: 'QUARANTINED',
    });
    await appendAudit(deps, ctx, 'media.scan_quarantined', 'file_attachment', file.id, now);
    return c.json(
      {
        file_id: quarantined.id,
        scan_status: quarantined.scan_status,
        object_key: quarantined.object_key,
        engine: scanResult.engine,
        signature_name: scanResult.signatureName,
      },
      422,
    );
  });
}
