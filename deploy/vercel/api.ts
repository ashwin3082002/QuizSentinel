import { handle } from 'hono/vercel';
import { createDefaultApp } from '../../apps/api/src/main.js';

export const config = {
  runtime: 'nodejs',
};

const appPromise = createDefaultApp();

export default async function handler(req: Request): Promise<Response> {
  const app = await appPromise;
  return handle(app)(req);
}
