import type { AnyRoleKey } from '@quizsentinel/contracts';

export interface PasswordHasherPort {
  hash(plainPassword: string): Promise<string>;
  verify(plainPassword: string, encodedHash: string): Promise<boolean>;
}

export interface SessionRecord {
  readonly sessionId: string;
  readonly userId: string;
  readonly activeOrgId: string | null;
  readonly roles: readonly AnyRoleKey[];
  readonly sessionEpoch: number;
  readonly mfaVerified: boolean;
  readonly expiresAtMs: number;
}

export interface SessionPort {
  getSession(sessionId: string): Promise<SessionRecord | null>;
  saveSession(session: SessionRecord): Promise<void>;
  revokeSession(sessionId: string): Promise<void>;
  revokeAllUserSessions(userId: string): Promise<void>;
}

export interface AuthPort {
  verifyBearerOrCookieToken(rawToken: string): Promise<SessionRecord | null>;
  issueAccessToken(session: SessionRecord): Promise<string>;
  generateTotpSecret(): string;
  verifyTotpCode(secret: string, code: string, nowMs?: number): boolean;
}

export interface ExternalIdpPort {
  createAuthorizationUrl(params: {
    provider: string;
    state: string;
    codeVerifier: string;
    nonce: string;
    redirectUri: string;
  }): Promise<string>;
  exchangeCode(params: {
    provider: string;
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<{ subject: string; email: string; displayName: string; nonce: string }>;
}

export interface KeyManagementPort {
  getActiveKeyId(): string;
  wrapDek(dekPlaintext: Uint8Array): Promise<{ keyId: string; wrappedDek: string }>;
  unwrapDek(keyId: string, wrappedDek: string): Promise<Uint8Array>;
}

export interface CryptoPort {
  encryptEnvelope(
    plaintext: string,
    aad: string,
  ): Promise<{ ciphertext: string; keyId: string; keyVersion: number }>;
  decryptEnvelope(ciphertext: string, aad: string, keyId: string): Promise<string>;
  hmacSha256Hex(key: Uint8Array, message: string): string;
  sha256Hex(input: string | Uint8Array): string;
}
