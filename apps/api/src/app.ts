import { PROBLEM_JSON_CONTENT_TYPE, notFoundProblem } from '@quizsentinel/contracts';
import { Hono } from 'hono';
import type { ApiDeps, AppEnv } from './context.js';
import {
  authNMiddleware,
  createOnErrorHandler,
  idempotencyMiddleware,
  optionalAuthContextMiddleware,
  payloadGuardMiddleware,
  rateLimitMiddleware,
  requestIdMiddleware,
  securityHeadersMiddleware,
  tenantContextMiddleware,
} from './middleware.js';
import { registerAssessmentRoutes } from './routes/assessments.js';
import { registerAuthOrgsRolesRoutes } from './routes/auth-orgs-roles.js';
import { registerConfigIntegrationsRoutes } from './routes/config-integrations.js';
import { registerExamRuntimeRoutes } from './routes/exam-runtime.js';
import { registerGradingAnalyticsRoutes } from './routes/grading-analytics.js';
import { registerQuestionBankRoutes } from './routes/question-bank.js';
import { registerSebProctoringRoutes } from './routes/seb-proctoring.js';

const AUTHORING_PROTECTED_PREFIXES = [
  '/api/v1/orgs/:orgId/categories',
  '/api/v1/orgs/:orgId/categories/*',
  '/api/v1/orgs/:orgId/questions',
  '/api/v1/orgs/:orgId/questions/*',
  '/api/v1/orgs/:orgId/media/*',
  '/api/v1/orgs/:orgId/assessments',
  '/api/v1/orgs/:orgId/assessments/*',
] as const;

export function createApiApp(deps: ApiDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.onError(createOnErrorHandler());

  app.use('*', requestIdMiddleware());
  app.use('*', securityHeadersMiddleware());
  app.use('/api/v1/*', optionalAuthContextMiddleware(deps));
  app.use('/api/v1/*', rateLimitMiddleware(deps));
  app.use('/api/v1/*', payloadGuardMiddleware());
  app.use('/api/v1/*', idempotencyMiddleware(deps));

  for (const prefix of AUTHORING_PROTECTED_PREFIXES) {
    app.use(prefix, authNMiddleware(deps), tenantContextMiddleware(deps));
  }

  registerConfigIntegrationsRoutes(app, deps);
  registerAuthOrgsRolesRoutes(app, deps);
  registerQuestionBankRoutes(app, deps);
  registerAssessmentRoutes(app, deps);
  registerExamRuntimeRoutes(app, deps);
  registerSebProctoringRoutes(app, deps);
  registerGradingAnalyticsRoutes(app, deps);

  app.notFound((c) => {
    const problem = notFoundProblem(`Route '${c.req.path}' was not found`, c.get('requestId'));
    return c.json({ ...problem, instance: c.req.path }, 404, {
      'Content-Type': PROBLEM_JSON_CONTENT_TYPE,
    });
  });

  return app;
}
