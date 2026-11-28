import type {
  AnswerKeySchema,
  AnswerResponsePayloadSchema,
  ErrataAdjustmentRequest,
  MsqPartialCreditMode,
  QuestionOptionSchema,
  QuestionType,
} from '@quizsentinel/contracts';
import type { z } from 'zod';
import { DomainError } from './errors.js';

export type AnswerKey = z.infer<typeof AnswerKeySchema>;
export type AnswerResponsePayload = z.infer<typeof AnswerResponsePayloadSchema>;
export type QuestionOption = z.infer<typeof QuestionOptionSchema>;

export interface CodingExecutionScoreInput {
  readonly weight: number;
  readonly passed: boolean;
}

export interface ScoreQuestionInput {
  readonly questionType: QuestionType;
  readonly maxMarks: number;
  readonly negativeMarks: number;
  readonly msqMode: MsqPartialCreditMode;
  readonly allOptions: readonly QuestionOption[];
  readonly answerKey: AnswerKey | null;
  readonly response: AnswerResponsePayload | null;
  readonly codingTestResults?: readonly CodingExecutionScoreInput[];
  readonly manualAwardedMarks?: number;
}

export interface ScoreQuestionOutcome {
  readonly awardedMarks: number;
  readonly maxMarks: number;
  readonly isCorrect: boolean;
  readonly requiresManualGrading: boolean;
}

function roundScore(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function scoreSingleChoice(
  selected: readonly string[],
  correct: readonly string[],
  maxMarks: number,
  negativeMarks: number,
): ScoreQuestionOutcome {
  if (selected.length === 0) {
    return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: false };
  }
  const isCorrect = selected.length === 1 && correct.includes(selected[0]!);
  return {
    awardedMarks: isCorrect ? maxMarks : -negativeMarks,
    maxMarks,
    isCorrect,
    requiresManualGrading: false,
  };
}

function scoreMsq(
  selected: readonly string[],
  correctIds: readonly string[],
  allOptionIds: readonly string[],
  maxMarks: number,
  negativeMarks: number,
  mode: MsqPartialCreditMode,
): ScoreQuestionOutcome {
  if (selected.length === 0) {
    return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: false };
  }

  const uniqueSelected = new Set(selected);
  const correctSet = new Set(correctIds);
  if (correctSet.size === 0) {
    throw new DomainError('INVALID_ANSWER_KEY', 500, 'MSQ answer key requires at least one correct option');
  }

  let correctHits = 0;
  let wrongHits = 0;
  for (const id of uniqueSelected) {
    if (correctSet.has(id)) {
      correctHits++;
    } else {
      wrongHits++;
    }
  }

  const exactMatch = correctHits === correctSet.size && wrongHits === 0;
  if (mode === 'all_or_nothing') {
    return {
      awardedMarks: exactMatch ? maxMarks : -negativeMarks,
      maxMarks,
      isCorrect: exactMatch,
      requiresManualGrading: false,
    };
  }

  if (mode === 'partial_without_penalty') {
    if (wrongHits > 0) {
      return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: false };
    }
    const partial = roundScore(maxMarks * (correctHits / correctSet.size));
    return { awardedMarks: partial, maxMarks, isCorrect: exactMatch, requiresManualGrading: false };
  }

  // partial_with_penalty: max(-N, M * (hits/|C| - wrong/|W|))
  const wrongPoolSize = Math.max(1, allOptionIds.length - correctSet.size);
  const ratio = correctHits / correctSet.size - wrongHits / wrongPoolSize;
  const computed = roundScore(Math.max(-negativeMarks, maxMarks * ratio));
  return { awardedMarks: computed, maxMarks, isCorrect: exactMatch, requiresManualGrading: false };
}

function scoreShortAnswer(
  text: string | undefined,
  answerKey: AnswerKey | null,
  maxMarks: number,
  negativeMarks: number,
): ScoreQuestionOutcome {
  const trimmed = text?.trim() ?? '';
  if (trimmed.length === 0) {
    return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: false };
  }
  const rule = answerKey?.short_answer_rule;
  if (!rule) {
    return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: true };
  }

  let isCorrect = false;
  if (rule.mode === 'exact') {
    isCorrect = rule.accepted_values.includes(trimmed);
  } else if (rule.mode === 'case_folded') {
    const folded = trimmed.toLowerCase();
    isCorrect = rule.accepted_values.some((v) => v.toLowerCase() === folded);
  } else if (rule.mode === 'regex') {
    isCorrect = rule.accepted_values.some((pattern) => {
      try {
        return new RegExp(pattern).test(trimmed);
      } catch {
        throw new DomainError('INVALID_REGEX_PATTERN', 422, `Invalid short-answer regex '${pattern}'`);
      }
    });
  } else {
    const parsed = Number(trimmed);
    const target = rule.numeric_target ?? 0;
    const tolerance = rule.numeric_tolerance ?? 0;
    isCorrect = Number.isFinite(parsed) && Math.abs(parsed - target) <= tolerance;
  }

  return {
    awardedMarks: isCorrect ? maxMarks : -negativeMarks,
    maxMarks,
    isCorrect,
    requiresManualGrading: false,
  };
}

export function scoreQuestionResponse(input: ScoreQuestionInput): ScoreQuestionOutcome {
  const { questionType, maxMarks, negativeMarks, answerKey, response } = input;

  if (questionType === 'long_answer' || questionType === 'file_upload') {
    if (input.manualAwardedMarks !== undefined) {
      const clamped = Math.max(0, Math.min(maxMarks, input.manualAwardedMarks));
      return {
        awardedMarks: roundScore(clamped),
        maxMarks,
        isCorrect: clamped >= maxMarks,
        requiresManualGrading: false,
      };
    }
    return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: true };
  }

  if (questionType === 'coding') {
    if (!input.codingTestResults || input.codingTestResults.length === 0) {
      return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: true };
    }
    let totalWeight = 0;
    let passedWeight = 0;
    for (const tc of input.codingTestResults) {
      totalWeight += tc.weight;
      if (tc.passed) {
        passedWeight += tc.weight;
      }
    }
    const awarded = totalWeight > 0 ? roundScore(maxMarks * (passedWeight / totalWeight)) : 0;
    return {
      awardedMarks: awarded,
      maxMarks,
      isCorrect: awarded >= maxMarks,
      requiresManualGrading: false,
    };
  }

  if (questionType === 'true_false') {
    const val = response?.boolean_value;
    if (val === undefined) {
      return { awardedMarks: 0, maxMarks, isCorrect: false, requiresManualGrading: false };
    }
    const isCorrect = val === answerKey?.expected_boolean;
    return {
      awardedMarks: isCorrect ? maxMarks : -negativeMarks,
      maxMarks,
      isCorrect,
      requiresManualGrading: false,
    };
  }

  if (questionType === 'short_answer') {
    return scoreShortAnswer(response?.text_response, answerKey, maxMarks, negativeMarks);
  }

  const selected = response?.selected_option_ids ?? [];
  const correctIds = answerKey?.correct_option_ids ?? [];

  if (questionType === 'mcq_single') {
    return scoreSingleChoice(selected, correctIds, maxMarks, negativeMarks);
  }

  return scoreMsq(
    selected,
    correctIds,
    input.allOptions.map((o) => o.option_id),
    maxMarks,
    negativeMarks,
    input.msqMode,
  );
}

export interface RegradeItemInput {
  readonly assessmentQuestionId: string;
  readonly questionVersionId: string;
  readonly scoreInput: ScoreQuestionInput;
  readonly currentAwardedMarks: number;
  readonly currentMaxMarks: number;
}

export interface RegradeItemOutput {
  readonly assessmentQuestionId: string;
  readonly questionVersionId: string;
  readonly awardedMarks: number;
  readonly maxMarks: number;
}

export function applyErrataRegrade(
  items: readonly RegradeItemInput[],
  errata: ErrataAdjustmentRequest,
): RegradeItemOutput[] {
  return items.map((item) => {
    if (item.assessmentQuestionId !== errata.assessment_question_id) {
      return {
        assessmentQuestionId: item.assessmentQuestionId,
        questionVersionId: item.questionVersionId,
        awardedMarks: item.currentAwardedMarks,
        maxMarks: item.currentMaxMarks,
      };
    }

    if (errata.rule_type === 'void_question_full_credit') {
      return {
        assessmentQuestionId: item.assessmentQuestionId,
        questionVersionId: item.questionVersionId,
        awardedMarks: item.currentMaxMarks,
        maxMarks: item.currentMaxMarks,
      };
    }

    if (errata.rule_type === 'void_question_drop_from_total') {
      return {
        assessmentQuestionId: item.assessmentQuestionId,
        questionVersionId: item.questionVersionId,
        awardedMarks: 0,
        maxMarks: 0,
      };
    }

    // accept_additional_option
    if (!errata.additional_option_id) {
      throw new DomainError(
        'MISSING_ERRATA_OPTION',
        422,
        'additional_option_id is required for accept_additional_option rule',
      );
    }
    const existingKey = item.scoreInput.answerKey ?? {};
    const expandedCorrect = Array.from(
      new Set([...(existingKey.correct_option_ids ?? []), errata.additional_option_id]),
    );
    const reScored = scoreQuestionResponse({
      ...item.scoreInput,
      answerKey: { ...existingKey, correct_option_ids: expandedCorrect },
    });
    return {
      assessmentQuestionId: item.assessmentQuestionId,
      questionVersionId: item.questionVersionId,
      awardedMarks: reScored.awardedMarks,
      maxMarks: reScored.maxMarks,
    };
  });
}

export interface SectionPassingCheck {
  readonly sectionId: string;
  readonly rawScore: number;
  readonly maxScore: number;
  readonly minPassingPercent: number | null;
}

export interface PassingEvaluationInput {
  readonly rawScore: number;
  readonly maxPossibleScore: number;
  readonly passingScorePercent: number;
  readonly sectionResults: readonly SectionPassingCheck[];
  readonly requireProctoringClearance: boolean;
  readonly proctoringCleared: boolean;
}

export interface PassingEvaluationResult {
  readonly percentage: number;
  readonly passed: boolean;
  readonly status: 'passed' | 'failed' | 'pending_review';
}

export function evaluatePassingStatus(input: PassingEvaluationInput): PassingEvaluationResult {
  const percentage =
    input.maxPossibleScore > 0
      ? roundScore(Math.max(0, Math.min(100, (input.rawScore / input.maxPossibleScore) * 100)))
      : 0;

  let meetsSectionCutoffs = true;
  for (const sec of input.sectionResults) {
    if (sec.minPassingPercent !== null) {
      const secPct = sec.maxScore > 0 ? (sec.rawScore / sec.maxScore) * 100 : 0;
      if (secPct < sec.minPassingPercent) {
        meetsSectionCutoffs = false;
        break;
      }
    }
  }

  const meetsOverall = percentage >= input.passingScorePercent && meetsSectionCutoffs;

  if (input.requireProctoringClearance && !input.proctoringCleared) {
    return { percentage, passed: false, status: 'pending_review' };
  }

  return {
    percentage,
    passed: meetsOverall,
    status: meetsOverall ? 'passed' : 'failed',
  };
}
