import { describe, expect, it } from 'vitest';
import {
  DomainError,
  checkWriteEligibility,
  computeClockDriftMs,
  computeEffectiveDeadline,
  computeJitteredBackoffMs,
  evaluateClientSequenceLww,
} from '@quizsentinel/domain';

describe('Timer, deadlines, LWW sequence, and jittered backoff', () => {
  it('computes effective deadline with extra time, grace period clamping, and window cap', () => {
    expect(() =>
      computeEffectiveDeadline({
        startedAtMs: 1000,
        durationSeconds: 0,
        windowEndAtMs: null,
        extraTimePercent: 0,
        extraTimeSeconds: 0,
        gracePeriodSeconds: 60,
      }),
    ).toThrow(DomainError);

    // 1000s + 25% = 1250s + 100s = 1350s = 1_350_000ms; grace clamped to 300s
    const uncapped = computeEffectiveDeadline({
      startedAtMs: 10_000,
      durationSeconds: 1000,
      windowEndAtMs: null,
      extraTimePercent: 25,
      extraTimeSeconds: 100,
      gracePeriodSeconds: 999,
    });
    expect(uncapped).toEqual({
      effectiveEndMs: 1_360_000,
      gracePeriodMs: 300_000,
      hardCutoffMs: 1_660_000,
    });

    // Window cap overrides nominalEndMs and negative values clamp to 0
    const capped = computeEffectiveDeadline({
      startedAtMs: 10_000,
      durationSeconds: 1000,
      windowEndAtMs: 500_000,
      extraTimePercent: -10,
      extraTimeSeconds: -50,
      gracePeriodSeconds: -5,
    });
    expect(capped).toEqual({
      effectiveEndMs: 500_000,
      gracePeriodMs: 0,
      hardCutoffMs: 500_000,
    });
  });

  it('checks write eligibility across active, grace, and expired windows', () => {
    const deadline = { effectiveEndMs: 1000, gracePeriodMs: 500, hardCutoffMs: 1500 };
    expect(checkWriteEligibility(999, deadline)).toBe('active');
    expect(checkWriteEligibility(1000, deadline)).toBe('active');
    expect(checkWriteEligibility(1001, deadline)).toBe('grace');
    expect(checkWriteEligibility(1500, deadline)).toBe('grace');
    expect(checkWriteEligibility(1501, deadline)).toBe('expired');
  });

  it('enforces monotonic client_seq LWW guard', () => {
    expect(evaluateClientSequenceLww(0, 0)).toBe('invalid');
    expect(evaluateClientSequenceLww(-3, 0)).toBe('invalid');
    expect(evaluateClientSequenceLww(1.5, 0)).toBe('invalid');
    expect(evaluateClientSequenceLww(3, 3)).toBe('stale_ignore');
    expect(evaluateClientSequenceLww(2, 5)).toBe('stale_ignore');
    expect(evaluateClientSequenceLww(6, 5)).toBe('accept');
  });

  it('computes clock drift and jittered backoff within clamped bounds', () => {
    expect(computeClockDriftMs(5000, 4200)).toBe(800);
    expect(computeClockDriftMs(4000, 4500)).toBe(-500);

    expect(computeJitteredBackoffMs(0, 0)).toBe(0);
    expect(computeJitteredBackoffMs(0, 0.5)).toBe(500);
    expect(computeJitteredBackoffMs(3, 0.5, 1000, 5000)).toBe(2500);
    expect(computeJitteredBackoffMs(50, 2, 1000, 30000)).toBe(29999);
    expect(computeJitteredBackoffMs(-2, -1, 1000, 30000)).toBe(0);
  });
});
