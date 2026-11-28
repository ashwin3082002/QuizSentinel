import { createHash, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import {
  Argon2PasswordHasher,
  CodeExecutionAdapter,
  EnvelopeCryptoAdapter,
  InMemoryOrLocalObjectStorageAdapter,
  MailerAdapter,
  MalwareScannerAdapter,
  PortableAuthAdapter,
  RealtimeBusAdapter,
  TotpMfaProvider,
  UserDekRegistry,
  createPostgresAdapter,
  createPostgresRoleRepository,
} from '@quizsentinel/adapters';
import type { Hono } from 'hono';
import { createApiApp } from './app.js';
import type { ApiDeps, AppEnv } from './context.js';

function derive32ByteKey(envVarName: string, fallbackSeed: string): Uint8Array {
  const configured = process.env[envVarName];
  if (configured && configured.length > 0) {
    return new Uint8Array(createHash('sha256').update(configured, 'utf8').digest());
  }
  return new Uint8Array(createHash('sha256').update(fallbackSeed, 'utf8').digest());
}

export async function createDefaultDeps(): Promise<ApiDeps> {
  const pg = await createPostgresAdapter();
  const rolesRepo = await createPostgresRoleRepository(pg);

  const kekBytes = derive32ByteKey('QS_KEK_SECRET', 'quizsentinel-dev-local-kek-v1');
  const signingKey = derive32ByteKey(
    'QS_AUTH_SIGNING_KEY',
    randomBytes(32).toString('hex'),
  );
  const crypto = new EnvelopeCryptoAdapter(
    [{ keyId: 'local-kek-1', keyVersion: 1, keyMaterial: kekBytes }],
    'local-kek-1',
  );
  const userDeks = new UserDekRegistry(crypto);
  const auth = new PortableAuthAdapter(signingKey, pg.sessions);
  const hasher = new Argon2PasswordHasher();
  const totp = new TotpMfaProvider();
  const storage = new InMemoryOrLocalObjectStorageAdapter();
  const scanner = new MalwareScannerAdapter();
  const mailer = new MailerAdapter({ verifiedSenderDomains: ['quizsentinel.local'] });
  const realtime = new RealtimeBusAdapter({
    mode:
      (process.env['QS_REALTIME_MODE'] as 'ws' | 'sse' | 'delta_sync' | undefined) ?? 'delta_sync',
  });
  const codeRunner = new CodeExecutionAdapter({
    mode: 'local',
    evaluator: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
  });

  return {
    pg,
    rolesRepo,
    auth,
    hasher,
    totp,
    crypto,
    userDeks,
    storage,
    scanner,
    mailer,
    realtime,
    codeRunner,
    internalJobSecret:
      process.env['QS_INTERNAL_JOB_SECRET'] ?? 'quizsentinel-dev-internal-job-secret',
    allowDevOpenApi: process.env['NODE_ENV'] !== 'production',
  };
}

export async function createDefaultApp(): Promise<Hono<AppEnv>> {
  const deps = await createDefaultDeps();
  return createApiApp(deps);
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const port = Number(process.env['X_ZOHO_CATALYST_LISTEN_PORT'] ?? process.env['PORT'] ?? 8080);
  const app = await createDefaultApp();
  serve({ fetch: app.fetch, port });
}
