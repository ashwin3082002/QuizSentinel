import { createHmac } from 'node:crypto';
import { createDefaultApp } from '../../apps/api/src/main.js';

interface WorkerEnv {
  QS_INTERNAL_JOB_SECRET: string;
}

interface ScheduledController {
  cron: string;
  scheduledTime: number;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

const appPromise = createDefaultApp();

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const app = await appPromise;
    return app.fetch(request, env, ctx);
  },

  async scheduled(
    _controller: ScheduledController,
    env: WorkerEnv,
    ctx: ExecutionContext,
  ): Promise<void> {
    const app = await appPromise;
    const timestamp = String(Date.now());
    const nonce = crypto.randomUUID();
    const serviceId = 'cf-cron-drain';
    const body = '{}';
    const signature = createHmac('sha256', env.QS_INTERNAL_JOB_SECRET)
      .update(`${serviceId}:${timestamp}:${nonce}:${body}`)
      .digest('hex');

    const req = new Request('https://internal.quizsentinel.local/api/v1/internal/jobs/drain', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-QS-Service-Id': serviceId,
        'X-QS-Timestamp': timestamp,
        'X-QS-Nonce': nonce,
        'X-QS-Signature': signature,
      },
      body,
    });

    ctx.waitUntil(app.fetch(req, env, ctx));
  },
};
