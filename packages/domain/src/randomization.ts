import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import type {
  CandidateQuestionDTO,
  CodingSpecSchema,
  QuestionOptionSchema,
  QuestionType,
} from '@quizsentinel/contracts';
import type { z } from 'zod';
import { DomainError } from './errors.js';

type QuestionOption = z.infer<typeof QuestionOptionSchema>;
type CodingSpec = z.infer<typeof CodingSpecSchema>;

export function deriveRandomizationSeed(
  orgSecretKey: Uint8Array,
  assessmentId: string,
  sessionId: string,
  attemptNumber: number,
): Uint8Array {
  if (orgSecretKey.length < 16) {
    throw new DomainError('INVALID_RANDOMIZATION_KEY', 500, 'Randomization HMAC key must be >= 16 bytes');
  }
  const payload = utf8ToBytes(`qs:rand:v1|${assessmentId}|${sessionId}|${attemptNumber}`);
  return hmac(sha256, orgSecretKey, payload);
}

export function deriveRandomizationSeedHex(
  orgSecretKey: Uint8Array,
  assessmentId: string,
  sessionId: string,
  attemptNumber: number,
): string {
  return bytesToHex(deriveRandomizationSeed(orgSecretKey, assessmentId, sessionId, attemptNumber));
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset]!;
  const b1 = bytes[offset + 1]!;
  const b2 = bytes[offset + 2]!;
  const b3 = bytes[offset + 3]!;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function rotl32(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/**
 * Deterministic xoshiro128** PRNG returning unsigned 32-bit integers.
 */
export function createXoshiro128StarStar(seedBytes: Uint8Array): () => number {
  if (seedBytes.length < 16) {
    throw new DomainError('INVALID_SEED_LENGTH', 400, 'xoshiro128** requires at least 16 seed bytes');
  }
  let s0 = readUint32BE(seedBytes, 0);
  let s1 = readUint32BE(seedBytes, 4);
  let s2 = readUint32BE(seedBytes, 8);
  let s3 = readUint32BE(seedBytes, 12);

  if ((s0 | s1 | s2 | s3) === 0) {
    s0 = 0x9e3779b9;
  }

  return () => {
    const result = rotl32(Math.imul(s1, 5) >>> 0, 7);
    const out = Math.imul(result, 9) >>> 0;
    const t = (s1 << 9) >>> 0;

    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl32(s3, 11);

    return out;
  };
}

export function deterministicShuffle<T>(items: readonly T[], nextUint32: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = nextUint32() % (i + 1);
    const itemI = copy[i]!;
    const itemJ = copy[j]!;
    copy[i] = itemJ;
    copy[j] = itemI;
  }
  return copy;
}

export function drawQuestionPool<T>(
  items: readonly T[],
  pickCount: number | null,
  shuffleItems: boolean,
  seedBytes: Uint8Array,
): T[] {
  if (pickCount !== null && (pickCount <= 0 || pickCount > items.length)) {
    throw new DomainError(
      'INVALID_POOL_DRAW',
      422,
      `Cannot draw ${pickCount} items from a pool of ${items.length}`,
    );
  }
  const prng = createXoshiro128StarStar(seedBytes);
  const ordered = shuffleItems || pickCount !== null ? deterministicShuffle(items, prng) : [...items];
  return pickCount !== null ? ordered.slice(0, pickCount) : ordered;
}

export interface StripQuestionForCandidateInput {
  readonly assessmentQuestionId: string;
  readonly questionVersionId: string;
  readonly questionType: QuestionType;
  readonly promptBody: string;
  readonly promptFileId: string | null;
  readonly options: readonly QuestionOption[];
  readonly marks: number;
  readonly negativeMarks: number;
  readonly codingSpec: CodingSpec | null;
}

/**
 * Strips answer keys, grading rubrics, and hidden test cases (VETO-03).
 */
export function stripAnswerKeysForCandidate(
  input: StripQuestionForCandidateInput,
): CandidateQuestionDTO {
  const dto: CandidateQuestionDTO = {
    assessment_question_id: input.assessmentQuestionId,
    question_version_id: input.questionVersionId,
    question_type: input.questionType,
    prompt_body: input.promptBody,
    prompt_file_id: input.promptFileId,
    options: input.options.map((o) => ({ ...o })),
    marks: input.marks,
    negative_marks: input.negativeMarks,
  };

  if (input.codingSpec !== null) {
    dto.allowed_languages = [...input.codingSpec.allowed_languages];
    dto.starter_code = { ...input.codingSpec.starter_code };
    dto.sample_test_cases = input.codingSpec.test_cases
      .filter((tc) => !tc.is_hidden)
      .map((tc) => ({
        test_id: tc.test_id,
        stdin: tc.stdin,
        expected_stdout: tc.expected_stdout,
      }));
  }

  return dto;
}
