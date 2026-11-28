import { DomainError } from './errors.js';

function roundMetric(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function mean(values: readonly number[]): number {
  let sum = 0;
  for (const v of values) {
    sum += v;
  }
  return sum / values.length;
}

function variance(values: readonly number[]): number {
  const avg = mean(values);
  let sumSq = 0;
  for (const v of values) {
    const diff = v - avg;
    sumSq += diff * diff;
  }
  return sumSq / (values.length - 1);
}

export interface DifficultyIndexResult {
  readonly value: number;
  readonly flag: 'too_hard' | 'too_easy' | 'ok';
}

export function difficultyIndex(scores: readonly number[], maxScore: number): DifficultyIndexResult {
  if (maxScore <= 0) {
    throw new DomainError('INVALID_MAX_SCORE', 400, 'maxScore must be positive');
  }
  if (scores.length === 0) {
    return { value: 0, flag: 'too_hard' };
  }
  const p = roundMetric(mean(scores) / maxScore);
  const flag = p < 0.2 ? 'too_hard' : p > 0.9 ? 'too_easy' : 'ok';
  return { value: p, flag };
}

export interface KelleyDiscriminationResult {
  readonly value: number;
  readonly flag: 'low_discrimination' | 'ok';
}

/**
 * Kelley 27% upper-lower discrimination index: D = p_upper - p_lower.
 */
export function kelleyDiscrimination(
  itemScores: readonly number[],
  totalScores: readonly number[],
  maxItemScore: number,
): KelleyDiscriminationResult {
  if (itemScores.length !== totalScores.length) {
    throw new DomainError('LENGTH_MISMATCH', 400, 'itemScores and totalScores must have equal length');
  }
  if (maxItemScore <= 0) {
    throw new DomainError('INVALID_MAX_SCORE', 400, 'maxItemScore must be positive');
  }
  const n = itemScores.length;
  const groupSize = Math.floor(n * 0.27);
  if (groupSize === 0) {
    return { value: 0, flag: 'low_discrimination' };
  }

  const paired = totalScores.map((total, idx) => ({
    total,
    item: itemScores[idx]!,
  }));
  paired.sort((a, b) => a.total - b.total);

  const lower = paired.slice(0, groupSize).map((p) => p.item);
  const upper = paired.slice(n - groupSize).map((p) => p.item);

  const pUpper = mean(upper) / maxItemScore;
  const pLower = mean(lower) / maxItemScore;
  const d = roundMetric(pUpper - pLower);
  return {
    value: d,
    flag: d < 0.15 ? 'low_discrimination' : 'ok',
  };
}

export interface PointBiserialResult {
  readonly value: number;
  readonly flag: 'low_correlation' | 'ok';
}

/**
 * Pearson correlation between item score and total assessment score.
 */
export function pointBiserial(
  itemScores: readonly number[],
  totalScores: readonly number[],
): PointBiserialResult {
  if (itemScores.length !== totalScores.length) {
    throw new DomainError('LENGTH_MISMATCH', 400, 'itemScores and totalScores must have equal length');
  }
  const n = itemScores.length;
  if (n < 2) {
    return { value: 0, flag: 'low_correlation' };
  }

  const meanItem = mean(itemScores);
  const meanTotal = mean(totalScores);
  let cov = 0;
  let varItem = 0;
  let varTotal = 0;

  for (let i = 0; i < n; i++) {
    const dx = itemScores[i]! - meanItem;
    const dy = totalScores[i]! - meanTotal;
    cov += dx * dy;
    varItem += dx * dx;
    varTotal += dy * dy;
  }

  const denom = Math.sqrt(varItem * varTotal);
  if (denom === 0) {
    return { value: 0, flag: 'low_correlation' };
  }
  const r = roundMetric(cov / denom);
  return {
    value: r,
    flag: r < 0.1 ? 'low_correlation' : 'ok',
  };
}

/**
 * Cronbach's alpha reliability coefficient across matrix[candidate][item].
 */
export function cronbachAlpha(scoreMatrix: readonly (readonly number[])[]): number {
  const nCandidates = scoreMatrix.length;
  if (nCandidates < 2) {
    return 0;
  }
  const k = scoreMatrix[0]!.length;
  if (k < 2) {
    return 0;
  }

  for (const row of scoreMatrix) {
    if (row.length !== k) {
      throw new DomainError('RAGGED_SCORE_MATRIX', 400, 'All candidate score rows must have equal length');
    }
  }

  let sumItemVariances = 0;
  for (let col = 0; col < k; col++) {
    const itemScores = scoreMatrix.map((row) => row[col]!);
    sumItemVariances += variance(itemScores);
  }

  const totals = scoreMatrix.map((row) => row.reduce((acc, v) => acc + v, 0));
  const totalVar = variance(totals);
  if (totalVar === 0) {
    return 0;
  }

  return roundMetric((k / (k - 1)) * (1 - sumItemVariances / totalVar));
}

export interface DistractorEfficiencyEntry {
  readonly share: number;
  readonly isCorrectOption: boolean;
  readonly nonFunctioning: boolean;
}

export function distractorEfficiency(
  selectedOptionCounts: Record<string, number>,
  totalResponses: number,
  correctOptionIds: readonly string[],
): Record<string, DistractorEfficiencyEntry> {
  const result: Record<string, DistractorEfficiencyEntry> = {};
  for (const [optionId, count] of Object.entries(selectedOptionCounts)) {
    const share = totalResponses > 0 ? roundMetric(count / totalResponses) : 0;
    const isCorrectOption = correctOptionIds.includes(optionId);
    result[optionId] = {
      share,
      isCorrectOption,
      nonFunctioning: !isCorrectOption && share < 0.05,
    };
  }
  return result;
}

export interface PsychometricItemInput {
  readonly assessmentQuestionId: string;
  readonly maxScore: number;
  readonly itemScores: readonly number[];
}

export interface PsychometricAnalysisSummary {
  readonly sampleSize: number;
  readonly insufficientSample: boolean;
  readonly cronbachAlpha: number | null;
  readonly items: readonly {
    readonly assessmentQuestionId: string;
    readonly difficultyIndex: DifficultyIndexResult;
    readonly kelleyDiscrimination: KelleyDiscriminationResult;
    readonly pointBiserial: PointBiserialResult;
  }[];
}

export function analyzeAssessmentPsychometrics(input: {
  readonly itemInputs: readonly PsychometricItemInput[];
  readonly candidateTotalScores: readonly number[];
  readonly scoreMatrix: readonly (readonly number[])[];
}): PsychometricAnalysisSummary {
  const sampleSize = input.candidateTotalScores.length;
  const insufficientSample = sampleSize < 10;

  return {
    sampleSize,
    insufficientSample,
    cronbachAlpha: insufficientSample ? null : cronbachAlpha(input.scoreMatrix),
    items: input.itemInputs.map((item) => ({
      assessmentQuestionId: item.assessmentQuestionId,
      difficultyIndex: difficultyIndex(item.itemScores, item.maxScore),
      kelleyDiscrimination: kelleyDiscrimination(
        item.itemScores,
        input.candidateTotalScores,
        item.maxScore,
      ),
      pointBiserial: pointBiserial(item.itemScores, input.candidateTotalScores),
    })),
  };
}
