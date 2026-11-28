import { z } from 'zod';

export const PROBLEM_JSON_CONTENT_TYPE = 'application/problem+json';

export const FieldErrorSchema = z
  .object({
    field: z.string().min(1),
    message: z.string().min(1),
    code: z.string().min(1).optional(),
  })
  .strict();

export type FieldError = z.infer<typeof FieldErrorSchema>;

export const ProblemDetailSchema = z
  .object({
    type: z.string().min(1),
    title: z.string().min(1),
    status: z.number().int().min(100).max(599),
    detail: z.string().min(1),
    instance: z.string().min(1).optional(),
    code: z.string().min(1),
    trace_id: z.string().min(1).optional(),
    errors: z.array(FieldErrorSchema).optional(),
  })
  .strict();

export type ProblemDetail = z.infer<typeof ProblemDetailSchema>;

export interface CreateProblemDetailInput {
  status: number;
  title: string;
  detail: string;
  code: string;
  type?: string;
  instance?: string;
  traceId?: string;
  errors?: FieldError[];
}

export function createProblemDetail(input: CreateProblemDetailInput): ProblemDetail {
  const base: ProblemDetail = {
    type: input.type ?? `https://quizsentinel.dev/problems/${input.code.toLowerCase()}`,
    title: input.title,
    status: input.status,
    detail: input.detail,
    code: input.code,
  };
  if (input.instance !== undefined) {
    base.instance = input.instance;
  }
  if (input.traceId !== undefined) {
    base.trace_id = input.traceId;
  }
  if (input.errors !== undefined) {
    base.errors = input.errors;
  }
  return ProblemDetailSchema.parse(base);
}

export function badRequestProblem(
  detail: string,
  code = 'BAD_REQUEST',
  errors?: FieldError[],
  traceId?: string,
): ProblemDetail {
  return createProblemDetail({ status: 400, title: 'Bad Request', detail, code, errors, traceId });
}

export function unauthorizedProblem(detail = 'Authentication is required', traceId?: string): ProblemDetail {
  return createProblemDetail({ status: 401, title: 'Unauthorized', detail, code: 'UNAUTHORIZED', traceId });
}

export function forbiddenProblem(detail = 'Insufficient permissions', traceId?: string): ProblemDetail {
  return createProblemDetail({ status: 403, title: 'Forbidden', detail, code: 'FORBIDDEN', traceId });
}

export function notFoundProblem(detail = 'Resource not found', traceId?: string): ProblemDetail {
  return createProblemDetail({ status: 404, title: 'Not Found', detail, code: 'NOT_FOUND', traceId });
}

export function conflictProblem(detail: string, code = 'CONFLICT', traceId?: string): ProblemDetail {
  return createProblemDetail({ status: 409, title: 'Conflict', detail, code, traceId });
}

export function unprocessableProblem(
  detail: string,
  code = 'UNPROCESSABLE_ENTITY',
  errors?: FieldError[],
  traceId?: string,
): ProblemDetail {
  return createProblemDetail({
    status: 422,
    title: 'Unprocessable Entity',
    detail,
    code,
    errors,
    traceId,
  });
}

export function tooManyRequestsProblem(detail = 'Rate limit exceeded', traceId?: string): ProblemDetail {
  return createProblemDetail({
    status: 429,
    title: 'Too Many Requests',
    detail,
    code: 'RATE_LIMIT_EXCEEDED',
    traceId,
  });
}

export function internalErrorProblem(
  detail = 'An unexpected internal error occurred',
  traceId?: string,
): ProblemDetail {
  return createProblemDetail({
    status: 500,
    title: 'Internal Server Error',
    detail,
    code: 'INTERNAL_SERVER_ERROR',
    traceId,
  });
}
