import { DomainError } from './errors.js';

const UUID_V7_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toHexByte(byte: number): string {
  return byte.toString(16).padStart(2, '0');
}

/**
 * Generates an RFC 9562 UUIDv7 string with 48-bit millisecond timestamp and 74 random bits.
 */
export function generateUuidV7(timestampMs = Date.now(), randomBytes?: Uint8Array): string {
  if (!Number.isInteger(timestampMs) || timestampMs < 0 || timestampMs > 0xffffffffffff) {
    throw new DomainError('INVALID_UUID_TIMESTAMP', 400, 'UUIDv7 timestamp must be a 48-bit non-negative integer');
  }

  let rand: Uint8Array;
  if (randomBytes !== undefined) {
    if (randomBytes.length < 10) {
      throw new DomainError('INVALID_RANDOM_BYTES', 400, 'UUIDv7 requires at least 10 random bytes');
    }
    rand = randomBytes;
  } else {
    rand = globalThis.crypto.getRandomValues(new Uint8Array(10));
  }

  const bytes = new Uint8Array(16);
  // 48-bit big-endian Unix ms timestamp
  let ts = timestampMs;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ts % 256;
    ts = Math.floor(ts / 256);
  }

  // rand_a (12 bits) + version 7 (0b0111)
  bytes[6] = 0x70 | (rand[0]! & 0x0f);
  bytes[7] = rand[1]!;

  // variant (0b10) + rand_b (62 bits)
  bytes[8] = 0x80 | (rand[2]! & 0x3f);
  for (let i = 0; i < 7; i++) {
    bytes[9 + i] = rand[3 + i]!;
  }

  const hex = Array.from(bytes, toHexByte).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isValidUuidV7(uuid: string): boolean {
  return UUID_V7_REGEX.test(uuid);
}

export function extractUuidV7TimestampMs(uuid: string): number {
  if (!isValidUuidV7(uuid)) {
    throw new DomainError('INVALID_UUIDV7', 400, 'Value is not a valid RFC 9562 UUIDv7');
  }
  const cleanHex = uuid.replace(/-/g, '').slice(0, 12);
  return Number.parseInt(cleanHex, 16);
}
