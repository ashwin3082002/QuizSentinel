import { describe, expect, it } from 'vitest';
import {
  DomainError,
  analyzeAssessmentPsychometrics,
  cronbachAlpha,
  difficultyIndex,
  distractorEfficiency,
  kelleyDiscrimination,
  pointBiserial,
} from '@quizsentinel/domain';

describe('Psychometrics calculations', () => {
  it('computes difficultyIndex and flags too_hard, too_easy, ok, and empty', () => {
    expect(() => difficultyIndex([1], 0)).toThrow(DomainError);
    expect(difficultyIndex([], 10)).toEqual({ value: 0, flag: 'too_hard' });
    expect(difficultyIndex([0, 1], 10)).toEqual({ value: 0.05, flag: 'too_hard' });
    expect(difficultyIndex([10, 9.5], 10)).toEqual({ value: 0.975, flag: 'too_easy' });
    expect(difficultyIndex([5, 7], 10)).toEqual({ value: 0.6, flag: 'ok' });
  });

  it('computes kelleyDiscrimination across small, low-discrimination, ok, and invalid inputs', () => {
    expect(() => kelleyDiscrimination([1], [1, 2], 1)).toThrow(DomainError);
    expect(() => kelleyDiscrimination([1], [1], 0)).toThrow(DomainError);

    // n=3 -> floor(3*0.27) = 0 -> insufficient group
    expect(kelleyDiscrimination([1, 0, 1], [3, 1, 2], 1)).toEqual({
      value: 0,
      flag: 'low_discrimination',
    });

    // n=8 -> groupSize=2; upper and lower both score 1 => D=0
    expect(kelleyDiscrimination([1, 1, 1, 1, 1, 1, 1, 1], [1, 2, 3, 4, 5, 6, 7, 8], 1)).toEqual({
      value: 0,
      flag: 'low_discrimination',
    });

    // Strong positive discrimination
    expect(kelleyDiscrimination([0, 0, 0, 1, 1, 1, 1, 1], [1, 2, 3, 4, 5, 6, 7, 8], 1)).toEqual({
      value: 1,
      flag: 'ok',
    });
  });

  it('computes pointBiserial correlation across edge cases', () => {
    expect(() => pointBiserial([1], [1, 2])).toThrow(DomainError);
    expect(pointBiserial([1], [1])).toEqual({ value: 0, flag: 'low_correlation' });
    expect(pointBiserial([1, 1, 1], [2, 3, 4])).toEqual({ value: 0, flag: 'low_correlation' });
    expect(pointBiserial([1, 0, 1, 0], [10, 10, 10, 10])).toEqual({
      value: 0,
      flag: 'low_correlation',
    });

    // Negative correlation (< 0.1)
    expect(pointBiserial([1, 0], [1, 2])).toEqual({ value: -1, flag: 'low_correlation' });

    // Perfect positive correlation
    expect(pointBiserial([0, 1, 2, 3], [0, 2, 4, 6])).toEqual({ value: 1, flag: 'ok' });
  });

  it('computes cronbachAlpha across small matrices, ragged matrices, zero variance, and normal data', () => {
    expect(cronbachAlpha([[1, 1]])).toBe(0);
    expect(cronbachAlpha([[1], [0]])).toBe(0);
    expect(() =>
      cronbachAlpha([
        [1, 0],
        [1],
      ]),
    ).toThrow(DomainError);

    // Zero total variance
    expect(
      cronbachAlpha([
        [1, 0],
        [0, 1],
      ]),
    ).toBe(0);

    // Consistent items yield positive alpha
    const alpha = cronbachAlpha([
      [1, 1, 1],
      [1, 1, 1],
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect(alpha).toBe(1);
  });

  it('computes distractorEfficiency and analyzeAssessmentPsychometrics', () => {
    expect(distractorEfficiency({ a: 0, b: 20 }, 0, ['a'])).toEqual({
      a: { share: 0, isCorrectOption: true, nonFunctioning: false },
      b: { share: 0, isCorrectOption: false, nonFunctioning: true },
    });

    expect(distractorEfficiency({ a: 80, b: 18, c: 2 }, 100, ['a'])).toEqual({
      a: { share: 0.8, isCorrectOption: true, nonFunctioning: false },
      b: { share: 0.18, isCorrectOption: false, nonFunctioning: false },
      c: { share: 0.02, isCorrectOption: false, nonFunctioning: true },
    });

    // Sample size < 10 -> insufficientSample = true, cronbachAlpha = null
    const small = analyzeAssessmentPsychometrics({
      itemInputs: [{ assessmentQuestionId: 'q1', maxScore: 1, itemScores: [0, 1] }],
      candidateTotalScores: [0, 1],
      scoreMatrix: [
        [0, 0],
        [1, 1],
      ],
    });
    expect(small.insufficientSample).toBe(true);
    expect(small.cronbachAlpha).toBeNull();

    // Sample size >= 10 -> computes Cronbach's alpha
    const matrix = Array.from({ length: 10 }, (_, idx) => (idx < 5 ? [0, 0] : [1, 1]));
    const full = analyzeAssessmentPsychometrics({
      itemInputs: [{ assessmentQuestionId: 'q1', maxScore: 1, itemScores: matrix.map((r) => r[0]!) }],
      candidateTotalScores: matrix.map((r) => r[0]! + r[1]!),
      scoreMatrix: matrix,
    });
    expect(full.insufficientSample).toBe(false);
    expect(full.cronbachAlpha).toBe(1);
    expect(full.items).toHaveLength(1);
  });
});
