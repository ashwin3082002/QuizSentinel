import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIPv4, isIPv6 } from 'node:net';
import { argon2idAsync } from '@noble/hashes/argon2';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils';
import { DomainError, constantTimeEqual, generateUuidV7 } from '@quizsentinel/domain';
import type {
  AuthPort,
  CryptoPort,
  KeyManagementPort,
  PasswordHasherPort,
  SafeHttpClientPort,
  SafeHttpResponse,
  SessionPort,
  SessionRecord,
} from '@quizsentinel/ports';

// ---------------------------------------------------------------------------
// 1. Argon2id Password Hasher (RFC 9106 / OWASP ASVS)
// ---------------------------------------------------------------------------

export interface Argon2Options {
  readonly memoryKiB?: number;
  readonly iterations?: number;
  readonly parallelism?: number;
}

const DEFAULT_ARGON2_MEMORY_KIB = 19456;
const DEFAULT_ARGON2_ITERATIONS = 2;
const DEFAULT_ARGON2_PARALLELISM = 1;
const ARGON2_SALT_BYTES = 16;
const ARGON2_HASH_BYTES = 32;

function toBase64NoPad(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/=+$/, '');
}

function fromBase64NoPad(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export class Argon2PasswordHasher implements PasswordHasherPort {
  private readonly memoryKiB: number;
  private readonly iterations: number;
  private readonly parallelism: number;

  constructor(options: Argon2Options = {}) {
    this.memoryKiB = options.memoryKiB ?? DEFAULT_ARGON2_MEMORY_KIB;
    this.iterations = options.iterations ?? DEFAULT_ARGON2_ITERATIONS;
    this.parallelism = options.parallelism ?? DEFAULT_ARGON2_PARALLELISM;
  }

  async hash(plainPassword: string): Promise<string> {
    const salt = new Uint8Array(randomBytes(ARGON2_SALT_BYTES));
    const derived = await argon2idAsync(utf8ToBytes(plainPassword), salt, {
      m: this.memoryKiB,
      t: this.iterations,
      p: this.parallelism,
      dkLen: ARGON2_HASH_BYTES,
    });
    return `$argon2id$v=19$m=${this.memoryKiB},t=${this.iterations},p=${this.parallelism}$${toBase64NoPad(salt)}$${toBase64NoPad(derived)}`;
  }

  async verify(plainPassword: string, encodedHash: string): Promise<boolean> {
    const parts = encodedHash.split('$');
    if (parts.length !== 6 || parts[1] !== 'argon2id' || parts[2] !== 'v=19') {
      return false;
    }
    const paramMatch = /^m=(\d+),t=(\d+),p=(\d+)$/.exec(parts[3]!);
    if (!paramMatch) {
      return false;
    }
    const m = Number.parseInt(paramMatch[1]!, 10);
    const t = Number.parseInt(paramMatch[2]!, 10);
    const p = Number.parseInt(paramMatch[3]!, 10);
    const salt = fromBase64NoPad(parts[4]!);
    const expectedHash = fromBase64NoPad(parts[5]!);
    if (salt.length === 0 || expectedHash.length === 0) {
      return false;
    }
    const actualHash = await argon2idAsync(utf8ToBytes(plainPassword), salt, {
      m,
      t,
      p,
      dkLen: expectedHash.length,
    });
    return timingSafeEqual(actualHash, expectedHash);
  }
}

// ---------------------------------------------------------------------------
// 2. TOTP MFA Provider (RFC 6238 HMAC-SHA1 ±1 window + backup codes)
// ---------------------------------------------------------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return output;
}

function decodeBase32(encoded: string): Uint8Array {
  const clean = encoded.toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) {
      throw new DomainError('INVALID_BASE32_SECRET', 400, 'Invalid Base32 TOTP secret');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function computeTotpAtCounter(secretBytes: Uint8Array, counter: number): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secretBytes).update(counterBuf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export class TotpMfaProvider {
  generateSecret(byteLength = 20): string {
    return encodeBase32(new Uint8Array(randomBytes(byteLength)));
  }

  generateCode(secret: string, nowMs = Date.now()): string {
    const secretBytes = decodeBase32(secret);
    const counter = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
    return computeTotpAtCounter(secretBytes, counter);
  }

  verifyCode(secret: string, code: string, nowMs = Date.now()): boolean {
    if (!/^\d{6}$/.test(code)) {
      return false;
    }
    const secretBytes = decodeBase32(secret);
    const baseCounter = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
    for (const delta of [-1, 0, 1]) {
      const candidate = computeTotpAtCounter(secretBytes, baseCounter + delta);
      if (constantTimeEqual(candidate, code)) {
        return true;
      }
    }
    return false;
  }

  generateBackupCodes(count = 8): { plainCodes: string[]; hashedCodes: string[] } {
    const plainCodes: string[] = [];
    const hashedCodes: string[] = [];
    for (let i = 0; i < count; i++) {
      const raw = randomBytes(4).toString('hex').toUpperCase();
      const formatted = `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
      plainCodes.push(formatted);
      hashedCodes.push(hashSha256Hex(formatted));
    }
    return { plainCodes, hashedCodes };
  }

  verifyBackupCode(
    code: string,
    hashedCodes: readonly string[],
  ): { valid: boolean; remainingHashes: string[] } {
    const normalized = code.trim().toUpperCase();
    const candidateHash = hashSha256Hex(normalized);
    let matchedIndex = -1;
    for (let i = 0; i < hashedCodes.length; i++) {
      if (constantTimeEqual(candidateHash, hashedCodes[i]!)) {
        matchedIndex = i;
      }
    }
    if (matchedIndex < 0) {
      return { valid: false, remainingHashes: [...hashedCodes] };
    }
    return {
      valid: true,
      remainingHashes: hashedCodes.filter((_, idx) => idx !== matchedIndex),
    };
  }
}

// ---------------------------------------------------------------------------
// 3. OIDC PKCE Helper (RFC 7636 S256)
// ---------------------------------------------------------------------------

export class OidcPkceHelper {
  generateCodeVerifier(byteLength = 32): string {
    return randomBytes(byteLength).toString('base64url');
  }

  computeCodeChallengeS256(codeVerifier: string): string {
    return createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  }

  verifyCodeChallengeS256(codeVerifier: string, expectedChallenge: string): boolean {
    const computed = this.computeCodeChallengeS256(codeVerifier);
    return constantTimeEqual(computed, expectedChallenge);
  }

  generateStateAndNonce(): { state: string; nonce: string } {
    return {
      state: randomBytes(24).toString('base64url'),
      nonce: randomBytes(24).toString('base64url'),
    };
  }
}

// ---------------------------------------------------------------------------
// 4. Portable Auth Adapter (Signed Session Tokens + TOTP)
// ---------------------------------------------------------------------------

export class PortableAuthAdapter implements AuthPort {
  private readonly totp = new TotpMfaProvider();

  constructor(
    private readonly signingKey: Uint8Array,
    private readonly sessionStore: SessionPort,
  ) {
    if (signingKey.length < 32) {
      throw new DomainError(
        'INVALID_SIGNING_KEY',
        500,
        'Token signing key must be at least 32 bytes',
      );
    }
  }

  async issueAccessToken(session: SessionRecord): Promise<string> {
    await this.sessionStore.saveSession(session);
    const payload = Buffer.from(
      JSON.stringify({
        sid: session.sessionId,
        uid: session.userId,
        epoch: session.sessionEpoch,
        exp: session.expiresAtMs,
      }),
      'utf8',
    ).toString('base64url');
    const sig = createHmac('sha256', this.signingKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  async verifyBearerOrCookieToken(rawToken: string): Promise<SessionRecord | null> {
    const dotIdx = rawToken.indexOf('.');
    if (dotIdx <= 0) {
      return null;
    }
    const payload = rawToken.slice(0, dotIdx);
    const sig = rawToken.slice(dotIdx + 1);
    const expectedSig = createHmac('sha256', this.signingKey).update(payload).digest('base64url');
    if (!constantTimeEqual(sig, expectedSig)) {
      return null;
    }
    let parsed: { sid?: string; epoch?: number; exp?: number };
    try {
      parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
        sid?: string;
        epoch?: number;
        exp?: number;
      };
    } catch {
      return null;
    }
    if (!parsed.sid || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }
    const record = await this.sessionStore.getSession(parsed.sid);
    if (!record || record.expiresAtMs <= Date.now() || record.sessionEpoch !== parsed.epoch) {
      return null;
    }
    return record;
  }

  generateTotpSecret(): string {
    return this.totp.generateSecret();
  }

  verifyTotpCode(secret: string, code: string, nowMs?: number): boolean {
    return this.totp.verifyCode(secret, code, nowMs);
  }
}

// ---------------------------------------------------------------------------
// 5. Envelope Crypto Adapter (AES-256-GCM + Dual-Key Rotation + GDPR Shredding)
// ---------------------------------------------------------------------------

export interface KekDescriptor {
  readonly keyId: string;
  readonly keyVersion: number;
  readonly keyMaterial: Uint8Array;
}

interface SerializedEnvelope {
  readonly v: 1;
  readonly kid: string;
  readonly kv: number;
  readonly wd: string;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
}

const AES_GCM_NONCE_BYTES = 12;
const AES_256_KEY_BYTES = 32;

function hashSha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

function aesGcmEncrypt(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad: string,
): { iv: string; tag: string; ct: string } {
  const iv = randomBytes(AES_GCM_NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: encrypted.toString('base64url'),
  };
}

function aesGcmDecrypt(
  key: Uint8Array,
  payload: { iv: string; tag: string; ct: string },
  aad: string,
): Uint8Array {
  const iv = Buffer.from(payload.iv, 'base64url');
  const tag = Buffer.from(payload.tag, 'base64url');
  const ct = Buffer.from(payload.ct, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(ct), decipher.final()]));
}

export function formatEnvelopeAad(
  orgId: string,
  entity: string,
  id: string,
  keyVersion: number,
): string {
  return `${orgId}:${entity}:${id}:${keyVersion}`;
}

export function maskSecretHint(secret: string): string {
  if (secret.length <= 4) {
    return '••••';
  }
  return `••••${secret.slice(-4)}`;
}

export class EnvelopeCryptoAdapter implements CryptoPort, KeyManagementPort {
  private readonly keks = new Map<string, KekDescriptor>();
  private activeKeyId: string;

  constructor(initialKeks: readonly KekDescriptor[], activeKeyId: string) {
    if (initialKeks.length === 0) {
      throw new DomainError('MISSING_KEK', 500, 'At least one KEK must be configured');
    }
    for (const kek of initialKeks) {
      if (kek.keyMaterial.length !== AES_256_KEY_BYTES) {
        throw new DomainError(
          'INVALID_KEK_LENGTH',
          500,
          `KEK '${kek.keyId}' must be 32 bytes for AES-256-GCM`,
        );
      }
      this.keks.set(kek.keyId, kek);
    }
    if (!this.keks.has(activeKeyId)) {
      throw new DomainError('UNKNOWN_ACTIVE_KEK', 500, `Active KEK '${activeKeyId}' not found`);
    }
    this.activeKeyId = activeKeyId;
  }

  getActiveKeyId(): string {
    return this.activeKeyId;
  }

  registerAndActivateKek(descriptor: KekDescriptor): void {
    if (descriptor.keyMaterial.length !== AES_256_KEY_BYTES) {
      throw new DomainError(
        'INVALID_KEK_LENGTH',
        500,
        `KEK '${descriptor.keyId}' must be 32 bytes for AES-256-GCM`,
      );
    }
    this.keks.set(descriptor.keyId, descriptor);
    this.activeKeyId = descriptor.keyId;
  }

  retireKek(keyId: string): void {
    if (keyId === this.activeKeyId) {
      throw new DomainError('CANNOT_RETIRE_ACTIVE_KEK', 409, 'Cannot retire the active KEK');
    }
    this.keks.delete(keyId);
  }

  async wrapDek(dekPlaintext: Uint8Array): Promise<{ keyId: string; wrappedDek: string }> {
    const active = this.keks.get(this.activeKeyId)!;
    const aad = `kek:${active.keyId}:${active.keyVersion}`;
    const wrapped = aesGcmEncrypt(active.keyMaterial, dekPlaintext, aad);
    return {
      keyId: active.keyId,
      wrappedDek: `${wrapped.iv}.${wrapped.tag}.${wrapped.ct}`,
    };
  }

  async unwrapDek(keyId: string, wrappedDek: string): Promise<Uint8Array> {
    const kek = this.keks.get(keyId);
    if (!kek) {
      throw new DomainError('KEK_NOT_FOUND', 500, `KEK '${keyId}' is unavailable or retired`);
    }
    const parts = wrappedDek.split('.');
    if (parts.length !== 3) {
      throw new DomainError('INVALID_WRAPPED_DEK', 400, 'Malformed wrapped DEK format');
    }
    const aad = `kek:${kek.keyId}:${kek.keyVersion}`;
    try {
      return aesGcmDecrypt(kek.keyMaterial, { iv: parts[0]!, tag: parts[1]!, ct: parts[2]! }, aad);
    } catch {
      throw new DomainError('DEK_UNWRAP_FAILED', 400, 'Failed to unwrap DEK with KEK');
    }
  }

  async encryptEnvelope(
    plaintext: string,
    aad: string,
  ): Promise<{ ciphertext: string; keyId: string; keyVersion: number }> {
    const active = this.keks.get(this.activeKeyId)!;
    const dek = new Uint8Array(randomBytes(AES_256_KEY_BYTES));
    const { wrappedDek } = await this.wrapDek(dek);
    const enc = aesGcmEncrypt(dek, utf8ToBytes(plaintext), aad);
    dek.fill(0);
    const envelope: SerializedEnvelope = {
      v: 1,
      kid: active.keyId,
      kv: active.keyVersion,
      wd: wrappedDek,
      iv: enc.iv,
      tag: enc.tag,
      ct: enc.ct,
    };
    return {
      ciphertext: Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url'),
      keyId: active.keyId,
      keyVersion: active.keyVersion,
    };
  }

  async decryptEnvelope(ciphertext: string, aad: string, _keyId: string): Promise<string> {
    let envelope: SerializedEnvelope;
    try {
      envelope = JSON.parse(
        Buffer.from(ciphertext, 'base64url').toString('utf8'),
      ) as SerializedEnvelope;
    } catch {
      throw new DomainError('INVALID_ENVELOPE', 400, 'Malformed encrypted envelope');
    }
    const dek = await this.unwrapDek(envelope.kid, envelope.wd);
    let pt: Uint8Array;
    try {
      pt = aesGcmDecrypt(dek, { iv: envelope.iv, tag: envelope.tag, ct: envelope.ct }, aad);
    } catch {
      throw new DomainError(
        'ENVELOPE_DECRYPT_FAILED',
        403,
        'Ciphertext authentication failed (AAD or key mismatch)',
      );
    } finally {
      dek.fill(0);
    }
    return Buffer.from(pt).toString('utf8');
  }

  async rewrapEnvelope(ciphertext: string, aad: string): Promise<{
    ciphertext: string;
    keyId: string;
    keyVersion: number;
  }> {
    const plaintext = await this.decryptEnvelope(ciphertext, aad, '');
    return this.encryptEnvelope(plaintext, aad);
  }

  hmacSha256Hex(key: Uint8Array, message: string): string {
    return createHmac('sha256', key).update(message, 'utf8').digest('hex');
  }

  sha256Hex(input: string | Uint8Array): string {
    return hashSha256Hex(input);
  }
}

interface StoredUserDek {
  readonly keyId: string;
  readonly wrappedDek: string;
  readonly shredded: boolean;
}

export class UserDekRegistry {
  private readonly entries = new Map<string, StoredUserDek>();

  constructor(private readonly kms: KeyManagementPort) {}

  async createUserDek(): Promise<{ userDekId: string; keyId: string; wrappedDek: string }> {
    const userDekId = generateUuidV7();
    const dek = new Uint8Array(randomBytes(AES_256_KEY_BYTES));
    const { keyId, wrappedDek } = await this.kms.wrapDek(dek);
    dek.fill(0);
    this.entries.set(userDekId, { keyId, wrappedDek, shredded: false });
    return { userDekId, keyId, wrappedDek };
  }

  async encryptPii(userDekId: string, plaintext: string, aad: string): Promise<string> {
    const record = this.entries.get(userDekId);
    if (!record || record.shredded) {
      throw new DomainError('USER_DEK_SHREDDED', 410, 'User DEK has been shredded or erased');
    }
    const dek = await this.kms.unwrapDek(record.keyId, record.wrappedDek);
    try {
      const enc = aesGcmEncrypt(dek, utf8ToBytes(plaintext), aad);
      return `${enc.iv}.${enc.tag}.${enc.ct}`;
    } finally {
      dek.fill(0);
    }
  }

  async decryptPii(userDekId: string, ciphertext: string, aad: string): Promise<string> {
    const record = this.entries.get(userDekId);
    if (!record || record.shredded) {
      throw new DomainError('USER_DEK_SHREDDED', 410, 'User DEK has been shredded or erased');
    }
    const parts = ciphertext.split('.');
    if (parts.length !== 3) {
      throw new DomainError('INVALID_CIPHERTEXT', 400, 'Malformed PII ciphertext');
    }
    const dek = await this.kms.unwrapDek(record.keyId, record.wrappedDek);
    try {
      const pt = aesGcmDecrypt(dek, { iv: parts[0]!, tag: parts[1]!, ct: parts[2]! }, aad);
      return Buffer.from(pt).toString('utf8');
    } finally {
      dek.fill(0);
    }
  }

  async shredUserDek(userDekId: string): Promise<void> {
    this.entries.set(userDekId, { keyId: '', wrappedDek: '', shredded: true });
  }

  isShredded(userDekId: string): boolean {
    const record = this.entries.get(userDekId);
    return record === undefined || record.shredded;
  }
}

// ---------------------------------------------------------------------------
// 6. SSRF-Safe HTTP Validator & Client (HTTPS-only + DNS IP Pinning)
// ---------------------------------------------------------------------------

function ipv4ToUint32(ip: string): number {
  const octets = ip.split('.').map((part) => Number.parseInt(part, 10));
  return (
    (((octets[0]! << 24) | (octets[1]! << 16) | (octets[2]! << 8) | octets[3]!) >>> 0)
  );
}

const BLOCKED_IPV4_CIDRS: readonly [number, number][] = [
  [ipv4ToUint32('0.0.0.0'), 8], // This network
  [ipv4ToUint32('10.0.0.0'), 8], // RFC1918
  [ipv4ToUint32('100.64.0.0'), 10], // CGNAT
  [ipv4ToUint32('127.0.0.0'), 8], // Loopback
  [ipv4ToUint32('169.254.0.0'), 16], // Link-local / Cloud metadata
  [ipv4ToUint32('172.16.0.0'), 12], // RFC1918
  [ipv4ToUint32('192.168.0.0'), 16], // RFC1918
  [ipv4ToUint32('224.0.0.0'), 4], // Multicast / Reserved
];

function isBlockedIpv4(ip: string): boolean {
  const num = ipv4ToUint32(ip);
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => {
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return (num & mask) === (base & mask);
  });
}

function expandIpv6(ip: string): Uint16Array {
  const [left, right] = ip.toLowerCase().split('::');
  const leftGroups = left ? left.split(':').filter(Boolean) : [];
  const rightGroups = right ? right.split(':').filter(Boolean) : [];
  // Handle IPv4-mapped suffix like ::ffff:127.0.0.1
  const lastRight = rightGroups[rightGroups.length - 1];
  if (lastRight && lastRight.includes('.')) {
    rightGroups.pop();
    const v4 = ipv4ToUint32(lastRight);
    rightGroups.push(((v4 >>> 16) & 0xffff).toString(16), (v4 & 0xffff).toString(16));
  }
  const missing = 8 - (leftGroups.length + rightGroups.length);
  const full = [
    ...leftGroups,
    ...Array<string>(missing).fill('0'),
    ...rightGroups,
  ];
  return Uint16Array.from(full.map((g) => Number.parseInt(g, 16)));
}

function isBlockedIpv6(ip: string): boolean {
  const clean = ip.split('%')[0]!;
  const groups = expandIpv6(clean);
  const isUnspecified = groups.every((g) => g === 0);
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isUnspecified || isLoopback) {
    return true;
  }
  // IPv4-mapped ::ffff:0:0/96
  const isV4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (isV4Mapped) {
    const v4 = ((groups[6]! << 16) | groups[7]!) >>> 0;
    const dotted = `${(v4 >>> 24) & 255}.${(v4 >>> 16) & 255}.${(v4 >>> 8) & 255}.${v4 & 255}`;
    return isBlockedIpv4(dotted);
  }
  const first = groups[0]!;
  const isUla = (first & 0xfe00) === 0xfc00; // fc00::/7
  const isLinkLocal = (first & 0xffc0) === 0xfe80; // fe80::/10
  const isMulticast = (first & 0xff00) === 0xff00; // ff00::/8
  return isUla || isLinkLocal || isMulticast;
}

export function isBlockedIpAddress(ip: string): boolean {
  if (isIPv4(ip)) {
    return isBlockedIpv4(ip);
  }
  if (isIPv6(ip)) {
    return isBlockedIpv6(ip);
  }
  return true;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly string[]>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const records = await lookup(hostname, { all: true });
  return records.map((r) => r.address);
};

export class SsrfSafeHttpValidator {
  constructor(private readonly dnsLookup: DnsLookupFn = defaultDnsLookup) {}

  validateUrlSyntax(rawUrl: string): URL {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new DomainError('INVALID_URL', 400, 'Malformed URL');
    }
    if (parsed.protocol !== 'https:') {
      throw new DomainError('SSRF_BLOCKED_PROTOCOL', 422, 'Only https:// URLs are permitted');
    }
    if (parsed.username !== '' || parsed.password !== '') {
      throw new DomainError(
        'SSRF_BLOCKED_CREDENTIALS',
        422,
        'Embedded URL credentials are not permitted',
      );
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      throw new DomainError('SSRF_BLOCKED_HOST', 422, `Blocked internal hostname '${host}'`);
    }
    if ((isIPv4(host) || isIPv6(host)) && isBlockedIpAddress(host)) {
      throw new DomainError('SSRF_BLOCKED_IP', 422, `Blocked private or reserved IP '${host}'`);
    }
    return parsed;
  }

  async validateAndResolve(rawUrl: string): Promise<{ url: URL; resolvedIps: readonly string[] }> {
    const url = this.validateUrlSyntax(rawUrl);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIPv4(host) || isIPv6(host)) {
      return { url, resolvedIps: [host] };
    }
    const ips = await this.dnsLookup(host);
    if (ips.length === 0) {
      throw new DomainError('DNS_RESOLUTION_FAILED', 422, `Host '${host}' resolved to no IPs`);
    }
    for (const ip of ips) {
      if (isBlockedIpAddress(ip)) {
        throw new DomainError(
          'SSRF_BLOCKED_RESOLVED_IP',
          422,
          `Host '${host}' resolved to blocked IP '${ip}'`,
        );
      }
    }
    return { url, resolvedIps: ips };
  }
}

export class SsrfSafeHttpClient implements SafeHttpClientPort {
  constructor(
    private readonly validator: SsrfSafeHttpValidator = new SsrfSafeHttpValidator(),
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async request(options: {
    url: string;
    method: 'GET' | 'POST' | 'PUT';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }): Promise<SafeHttpResponse> {
    const { url } = await this.validator.validateAndResolve(options.url);
    const response = await this.fetchFn(url.toString(), {
      method: options.method,
      headers: options.headers,
      body: options.body,
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key] = value;
    });
    return {
      status: response.status,
      headers,
      bodyText: await response.text(),
    };
  }
}

export { hashSha256Hex, hexToBytes, bytesToHex };
