import type {
  EnvelopeCryptoAdapter,
  PostgresAdapter,
  RealtimeBusAdapter,
  TotpMfaProvider,
  UserDekRegistry,
} from '@quizsentinel/adapters';
import type {
  AuthPort,
  CodeExecutionPort,
  MailerPort,
  MalwareScannerPort,
  ObjectStoragePort,
  PasswordHasherPort,
  RoleRepositoryPort,
  SessionRecord,
  TenantContextView,
} from '@quizsentinel/ports';
import type { Context } from 'hono';
import { DomainError } from '@quizsentinel/domain';

export interface ApiDeps {
  readonly pg: PostgresAdapter;
  readonly rolesRepo: RoleRepositoryPort;
  readonly auth: AuthPort;
  readonly hasher: PasswordHasherPort;
  readonly totp: TotpMfaProvider;
  readonly crypto: EnvelopeCryptoAdapter;
  readonly userDeks: UserDekRegistry;
  readonly storage: ObjectStoragePort;
  readonly scanner: MalwareScannerPort;
  readonly mailer: MailerPort;
  readonly realtime: RealtimeBusAdapter;
  readonly codeRunner: CodeExecutionPort;
  readonly internalJobSecret: string;
  readonly clock?: () => number;
  readonly allowDevOpenApi?: boolean;
}

export interface AppVariables {
  requestId: string;
  authSession: SessionRecord | null;
  tenantCtx: TenantContextView | null;
  idempotencyKey: string | null;
}

export type AppEnv = {
  Variables: AppVariables;
};

export function getNowMs(deps: Pick<ApiDeps, 'clock'>): number {
  return deps.clock ? deps.clock() : Date.now();
}

export function requireAuthSession(c: Context<AppEnv>): SessionRecord {
  const session = c.get('authSession');
  if (!session) {
    throw new DomainError('UNAUTHORIZED', 401, 'Authentication is required');
  }
  return session;
}

export function requireTenantCtx(c: Context<AppEnv>): TenantContextView {
  const tenantCtx = c.get('tenantCtx');
  if (!tenantCtx) {
    throw new DomainError('TENANT_CONTEXT_REQUIRED', 403, 'Active organization context is required');
  }
  return tenantCtx;
}
