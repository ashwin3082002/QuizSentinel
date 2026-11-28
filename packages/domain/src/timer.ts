import { DomainError } from './errors.js';

export interface DeadlineInput {
  readonly startedAtMs: number;
  readonly durationSeconds: number;
  readonly windowEndAtMs: number | null;
  readonly extraTimePercent: number;
  readonly extraTimeSeconds: number;
  readonly gracePeriodSeconds: number;
}

export interface EffectiveDeadline {
  readonly effectiveEndMs: number;
  readonly gracePeriodMs: number;
  readonly hardCutoffMs: number;
}

export function computeEffectiveDeadline(input: DeadlineInput): EffectiveDeadline {
  if (input.durationSeconds <= 0) {
    throw new DomainError('INVALID_DURATION', 400, 'Assessment duration must be positive');
  }
  const clampedGraceSec = Math.max(0, Math.min(300, input.gracePeriodSeconds));
  const extraPctFactor = 1 + Math.max(0, input.extraTimePercent) / 100;
  const adjustedDurationMs =
    Math.round(input.durationSeconds * 1000 * extraPctFactor) +
    Math.max(0, input.extraTimeSeconds) * 1000;

  const nominalEndMs = input.startedAtMs + adjustedDurationMs;
  const effectiveEndMs =
    input.windowEndAtMs !== null ? Math.min(nominalEndMs, input.windowEndAtMs) : nominalEndMs;
  const gracePeriodMs = clampedGraceSec * 1000;

  return {
    effectiveEndMs,
    gracePeriodMs,
    hardCutoffMs: effectiveEndMs + gracePeriodMs,
  };
}

export type WriteEligibility = 'active' | 'grace' | 'expired';

export function checkWriteEligibility(
  serverNowMs: number,
  deadline: EffectiveDeadline,
): WriteEligibility {
  if (serverNowMs <= deadline.effectiveEndMs) {
    return 'active';
  }
  if (serverNowMs <= deadline.hardCutoffMs) {
    return 'grace';
  }
  return 'expired';
}

export type SequenceDisposition = 'accept' | 'stale_ignore' | 'invalid';

/**
 * Enforces monotonic client_seq Last-Write-Wins guard per exam session.
 */
export function evaluateClientSequenceLww(
  incomingSeq: number,
  persistedSeq: number,
): SequenceDisposition {
  if (!Number.isInteger(incomingSeq) || incomingSeq <= 0) {
    return 'invalid';
  }
  if (incomingSeq <= persistedSeq) {
    return 'stale_ignore';
  }
  return 'accept';
}

export function computeClockDriftMs(serverNowMs: number, clientReportedNowMs: number): number {
  return serverNowMs - clientReportedNowMs;
}

/**
 * Exponential backoff with full jitter: random(0, min(maxMs, baseMs * 2^attempt)).
 */
export function computeJitteredBackoffMs(
  attempt: number,
  randomUnit: number,
  baseMs = 1000,
  maxMs = 30000,
): number {
  const safeAttempt = Math.max(0, Math.min(20, Math.floor(attempt)));
  const clampedRandom = Math.max(0, Math.min(0.999999, randomUnit));
  const cap = Math.min(maxMs, baseMs * 2 ** safeAttempt);
  return Math.floor(clampedRandom * cap);
}
