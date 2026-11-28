import { describe, expect, it } from 'vitest';
import {
  DomainError,
  createXoshiro128StarStar,
  deriveRandomizationSeed,
  deriveRandomizationSeedHex,
  deterministicShuffle,
  drawQuestionPool,
  stripAnswerKeysForCandidate,
} from '@quizsentinel/domain';

describe('Randomization, xoshiro128**, and candidate DTO stripping', () => {
  const secretKey = new Uint8Array(32).fill(0x42);

  it('derives deterministic 32-byte and hex HMAC seeds and rejects short keys', () => {
    expect(() => deriveRandomizationSeed(new Uint8Array(15), 'a1', 's1', 1)).toThrow(DomainError);

    const s1 = deriveRandomizationSeed(secretKey, 'assess-1', 'sess-1', 1);
    const s2 = deriveRandomizationSeed(secretKey, 'assess-1', 'sess-1', 1);
    const s3 = deriveRandomizationSeed(secretKey, 'assess-1', 'sess-1', 2);

    expect(s1).toHaveLength(32);
    expect(s1).toEqual(s2);
    expect(s1).not.toEqual(s3);

    const hex = deriveRandomizationSeedHex(secretKey, 'assess-1', 'sess-1', 1);
    expect(hex).toMatch(/^[0-9a-f]{64}$/);
  });

  it('creates xoshiro128** PRNG including all-zero seed recovery and rejects short seeds', () => {
    expect(() => createXoshiro128StarStar(new Uint8Array(15))).toThrow(DomainError);

    const zeroPrng = createXoshiro128StarStar(new Uint8Array(16));
    const vals = [zeroPrng(), zeroPrng(), zeroPrng()];
    expect(vals.some((v) => v !== 0)).toBe(true);

    const seed = deriveRandomizationSeed(secretKey, 'a1', 's1', 1);
    const prngA = createXoshiro128StarStar(seed);
    const prngB = createXoshiro128StarStar(seed);
    expect([prngA(), prngA(), prngA()]).toEqual([prngB(), prngB(), prngB()]);
  });

  it('deterministically shuffles and draws question pools without mutating source', () => {
    const seed = deriveRandomizationSeed(secretKey, 'a1', 's1', 1);
    const items = ['q1', 'q2', 'q3', 'q4', 'q5'];

    const unshuffled = drawQuestionPool(items, null, false, seed);
    expect(unshuffled).toEqual(items);
    expect(unshuffled).not.toBe(items);

    const shuffled = drawQuestionPool(items, null, true, seed);
    const shuffledAgain = drawQuestionPool(items, null, true, seed);
    expect(shuffled).toEqual(shuffledAgain);
    expect([...shuffled].sort()).toEqual([...items].sort());

    const drawn = drawQuestionPool(items, 3, false, seed);
    expect(drawn).toHaveLength(3);
    expect(new Set(drawn).size).toBe(3);

    expect(deterministicShuffle([], createXoshiro128StarStar(seed))).toEqual([]);
    expect(() => drawQuestionPool(items, 0, true, seed)).toThrow(DomainError);
    expect(() => drawQuestionPool(items, 6, true, seed)).toThrow(DomainError);
  });

  it('strips hidden coding test cases and answer keys for candidates (VETO-03)', () => {
    const nonCoding = stripAnswerKeysForCandidate({
      assessmentQuestionId: '01957d10-1000-7000-8000-000000000001',
      questionVersionId: '01957d10-1000-7000-8000-000000000002',
      questionType: 'mcq_single',
      promptBody: 'Pick one',
      promptFileId: null,
      options: [{ option_id: 'a', label_html: 'A' }],
      marks: 2,
      negativeMarks: 0.5,
      codingSpec: null,
    });
    expect(nonCoding.sample_test_cases).toBeUndefined();
    expect(nonCoding.allowed_languages).toBeUndefined();

    const coding = stripAnswerKeysForCandidate({
      assessmentQuestionId: '01957d10-1000-7000-8000-000000000001',
      questionVersionId: '01957d10-1000-7000-8000-000000000002',
      questionType: 'coding',
      promptBody: 'Sum two ints',
      promptFileId: null,
      options: [],
      marks: 10,
      negativeMarks: 0,
      codingSpec: {
        allowed_languages: ['python', 'typescript'],
        starter_code: { python: 'pass', typescript: 'export {}' },
        cpu_limit_ms: 2000,
        wall_limit_ms: 5000,
        memory_limit_mb: 256,
        test_cases: [
          { test_id: 'sample-1', stdin: '1 2', expected_stdout: '3', weight: 1, is_hidden: false },
          { test_id: 'secret-1', stdin: '9 9', expected_stdout: '18', weight: 4, is_hidden: true },
        ],
      },
    });
    expect(coding.allowed_languages).toEqual(['python', 'typescript']);
    expect(coding.starter_code).toEqual({ python: 'pass', typescript: 'export {}' });
    expect(coding.sample_test_cases).toEqual([
      { test_id: 'sample-1', stdin: '1 2', expected_stdout: '3' },
    ]);
  });
});
