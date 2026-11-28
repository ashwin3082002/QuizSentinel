import { describe, expect, it } from 'vitest';
import {
  DomainError,
  extractUuidV7TimestampMs,
  generateUuidV7,
  isValidUuidV7,
} from '@quizsentinel/domain';

describe('DomainError', () => {
  it('sets name, code, httpStatus, and message', () => {
    const err = new DomainError('TEST_ERROR', 422, 'Something failed');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('DomainError');
    expect(err.code).toBe('TEST_ERROR');
    expect(err.httpStatus).toBe(422);
    expect(err.message).toBe('Something failed');
  });
});

describe('UUIDv7', () => {
  it('generates valid RFC 9562 UUIDv7 strings with default timestamp and crypto randomness', () => {
    const id = generateUuidV7();
    expect(isValidUuidV7(id)).toBe(true);
    const extracted = extractUuidV7TimestampMs(id);
    expect(extracted).toBeGreaterThan(1700000000000);
    expect(extracted).toBeLessThanOrEqual(Date.now() + 1000);
  });

  it('embeds deterministic timestamp and provided random bytes accurately', () => {
    const ts = 0x01957d101234;
    const rand = new Uint8Array([0xab, 0xcd, 0xef, 1, 2, 3, 4, 5, 6, 7]);
    const id = generateUuidV7(ts, rand);
    expect(isValidUuidV7(id)).toBe(true);
    expect(extractUuidV7TimestampMs(id)).toBe(ts);
    expect(id.startsWith('01957d10-1234-7')).toBe(true);
    expect(id.slice(14, 18)).toBe('7bcd');
    // variant bits 10xxxxxx on 0xef -> (0x80 | (0xef & 0x3f)) = 0xaf
    expect(id.slice(19, 23)).toBe('af01');
  });

  it('rejects invalid timestamps and short random byte buffers', () => {
    expect(() => generateUuidV7(-1)).toThrow(DomainError);
    expect(() => generateUuidV7(1.5)).toThrow(DomainError);
    expect(() => generateUuidV7(0x1000000000000)).toThrow(DomainError);
    expect(() => generateUuidV7(1000, new Uint8Array(9))).toThrow(DomainError);
  });

  it('validates and rejects malformed UUIDv7 strings', () => {
    expect(isValidUuidV7('01957d10-1234-4bcd-8f01-020304050607')).toBe(false); // v4, not v7
    expect(isValidUuidV7('01957d10-1234-7bcd-0f01-020304050607')).toBe(false); // invalid variant
    expect(isValidUuidV7('not-a-uuid')).toBe(false);
    expect(() => extractUuidV7TimestampMs('not-a-uuid')).toThrow(DomainError);
  });
});
