import {
  CodeExecutionAdapter,
  EnvelopeCryptoAdapter,
  MailerAdapter,
  MalwareScannerAdapter,
  InMemoryOrLocalObjectStorageAdapter,
  createPostgresAdapter,
} from '@quizsentinel/adapters';
import { drainPendingJobs } from './index.js';

async function main(): Promise<void> {
  const pg = await createPostgresAdapter();
  const kekBytes = new Uint8Array(32).fill(7);
  const crypto = new EnvelopeCryptoAdapter(
    [{ keyId: 'local-kek-1', keyVersion: 1, keyMaterial: kekBytes }],
    'local-kek-1',
  );
  const storage = new InMemoryOrLocalObjectStorageAdapter();
  const scanner = new MalwareScannerAdapter();
  const mailer = new MailerAdapter({ verifiedSenderDomains: ['quizsentinel.local'] });
  const codeRunner = new CodeExecutionAdapter({
    mode: 'local',
    evaluator: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
  });

  const intervalMs = Number(process.env['WORKER_POLL_MS'] ?? 5000);
  const timer = setInterval(() => {
    void drainPendingJobs({ pg, crypto, storage, scanner, mailer, codeRunner });
  }, intervalMs);

  process.on('SIGTERM', () => {
    clearInterval(timer);
    process.exit(0);
  });
}

void main();
