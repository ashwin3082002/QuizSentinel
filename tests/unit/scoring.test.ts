import { describe, expect, it } from 'vitest';
import {
  DomainError,
  applyErrataRegrade,
  evaluatePassingStatus,
  scoreQuestionResponse,
} from '@quizsentinel/domain';

const OPT_A = { option_id: 'a', label_html: 'A' };
const OPT_B = { option_id: 'b', label_html: 'B' };
const OPT_C = { option_id: 'c', label_html: 'C' };
const OPT_D = { option_id: 'd', label_html: 'D' };
const FOUR_OPTIONS = [OPT_A, OPT_B, OPT_C, OPT_D];

describe('scoreQuestionResponse', () => {
  it('scores mcq_single for unanswered, correct, wrong, and multi-selected responses', () => {
    expect(
      scoreQuestionResponse({
        questionType: 'mcq_single',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a'] },
        response: null,
      }),
    ).toEqual({ awardedMarks: 0, maxMarks: 4, isCorrect: false, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'mcq_single',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a'] },
        response: { selected_option_ids: ['a'] },
      }),
    ).toEqual({ awardedMarks: 4, maxMarks: 4, isCorrect: true, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'mcq_single',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a'] },
        response: { selected_option_ids: ['b'] },
      }),
    ).toEqual({ awardedMarks: -1, maxMarks: 4, isCorrect: false, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'mcq_single',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: null,
        response: { selected_option_ids: ['a', 'b'] },
      }),
    ).toEqual({ awardedMarks: -1, maxMarks: 4, isCorrect: false, requiresManualGrading: false });
  });

  it('scores msq_multi across all_or_nothing, partial_without_penalty, and partial_with_penalty', () => {
    // Unanswered MSQ
    expect(
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a', 'b'] },
        response: { selected_option_ids: [] },
      }).awardedMarks,
    ).toBe(0);

    // Empty correct option ids throws DomainError
    expect(() =>
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: [] },
        response: { selected_option_ids: ['a'] },
      }),
    ).toThrow(DomainError);

    // all_or_nothing exact and non-exact
    expect(
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a', 'b'] },
        response: { selected_option_ids: ['a', 'b'] },
      }),
    ).toEqual({ awardedMarks: 4, maxMarks: 4, isCorrect: true, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a', 'b'] },
        response: { selected_option_ids: ['a'] },
      }),
    ).toEqual({ awardedMarks: -1, maxMarks: 4, isCorrect: false, requiresManualGrading: false });

    // partial_without_penalty
    expect(
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'partial_without_penalty',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a', 'b'] },
        response: { selected_option_ids: ['a'] },
      }),
    ).toEqual({ awardedMarks: 2, maxMarks: 4, isCorrect: false, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'partial_without_penalty',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a', 'b'] },
        response: { selected_option_ids: ['a', 'c'] },
      }),
    ).toEqual({ awardedMarks: 0, maxMarks: 4, isCorrect: false, requiresManualGrading: false });

    // partial_with_penalty: 1/2 - 1/2 = 0; 0/2 - 2/2 = -1 clamped to -negativeMarks
    expect(
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'partial_with_penalty',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a', 'b'] },
        response: { selected_option_ids: ['a', 'c'] },
      }),
    ).toEqual({ awardedMarks: 0, maxMarks: 4, isCorrect: false, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'msq_multi',
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'partial_with_penalty',
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a', 'b'] },
        response: { selected_option_ids: ['c', 'd'] },
      }),
    ).toEqual({ awardedMarks: -1, maxMarks: 4, isCorrect: false, requiresManualGrading: false });
  });

  it('scores true_false questions', () => {
    expect(
      scoreQuestionResponse({
        questionType: 'true_false',
        maxMarks: 2,
        negativeMarks: 0.5,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { expected_boolean: true },
        response: null,
      }).awardedMarks,
    ).toBe(0);

    expect(
      scoreQuestionResponse({
        questionType: 'true_false',
        maxMarks: 2,
        negativeMarks: 0.5,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { expected_boolean: true },
        response: { boolean_value: true },
      }),
    ).toEqual({ awardedMarks: 2, maxMarks: 2, isCorrect: true, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'true_false',
        maxMarks: 2,
        negativeMarks: 0.5,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { expected_boolean: true },
        response: { boolean_value: false },
      }),
    ).toEqual({ awardedMarks: -0.5, maxMarks: 2, isCorrect: false, requiresManualGrading: false });
  });

  it('scores short_answer across null, empty, missing rule, exact, case_folded, regex, and numeric_tolerance', () => {
    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { short_answer_rule: { mode: 'exact', accepted_values: ['Paris'] } },
        response: null,
      }).awardedMarks,
    ).toBe(0);

    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { short_answer_rule: { mode: 'exact', accepted_values: ['Paris'] } },
        response: { text_response: '   ' },
      }).awardedMarks,
    ).toBe(0);

    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: null,
        response: { text_response: 'Paris' },
      }).requiresManualGrading,
    ).toBe(true);

    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { short_answer_rule: { mode: 'exact', accepted_values: ['Paris'] } },
        response: { text_response: 'paris' },
      }).awardedMarks,
    ).toBe(-1);

    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { short_answer_rule: { mode: 'case_folded', accepted_values: ['Paris'] } },
        response: { text_response: '  paris  ' },
      }).isCorrect,
    ).toBe(true);

    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { short_answer_rule: { mode: 'regex', accepted_values: ['^O\\(\\w+\\)$'] } },
        response: { text_response: 'O(n)' },
      }).isCorrect,
    ).toBe(true);

    expect(() =>
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 1,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: { short_answer_rule: { mode: 'regex', accepted_values: ['[unclosed'] } },
        response: { text_response: 'test' },
      }),
    ).toThrow(DomainError);

    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: {
          short_answer_rule: {
            mode: 'numeric_tolerance',
            accepted_values: [],
            numeric_target: 3.14,
            numeric_tolerance: 0.01,
          },
        },
        response: { text_response: '3.145' },
      }).isCorrect,
    ).toBe(true);

    expect(
      scoreQuestionResponse({
        questionType: 'short_answer',
        maxMarks: 3,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: {
          short_answer_rule: {
            mode: 'numeric_tolerance',
            accepted_values: [],
          },
        },
        response: { text_response: '0' },
      }).isCorrect,
    ).toBe(true);
  });

  it('scores coding, long_answer, and file_upload questions', () => {
    expect(
      scoreQuestionResponse({
        questionType: 'coding',
        maxMarks: 10,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: null,
        response: null,
      }).requiresManualGrading,
    ).toBe(true);

    expect(
      scoreQuestionResponse({
        questionType: 'coding',
        maxMarks: 10,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: null,
        response: null,
        codingTestResults: [
          { weight: 1, passed: true },
          { weight: 3, passed: false },
        ],
      }),
    ).toEqual({ awardedMarks: 2.5, maxMarks: 10, isCorrect: false, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'coding',
        maxMarks: 10,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: null,
        response: null,
        codingTestResults: [{ weight: 0, passed: true }],
      }),
    ).toEqual({ awardedMarks: 0, maxMarks: 10, isCorrect: false, requiresManualGrading: false });

    expect(
      scoreQuestionResponse({
        questionType: 'long_answer',
        maxMarks: 10,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: null,
        response: null,
      }).requiresManualGrading,
    ).toBe(true);

    expect(
      scoreQuestionResponse({
        questionType: 'file_upload',
        maxMarks: 10,
        negativeMarks: 0,
        msqMode: 'all_or_nothing',
        allOptions: [],
        answerKey: null,
        response: null,
        manualAwardedMarks: 15,
      }),
    ).toEqual({ awardedMarks: 10, maxMarks: 10, isCorrect: true, requiresManualGrading: false });
  });
});

describe('applyErrataRegrade and evaluatePassingStatus', () => {
  const AQ_1 = '01957d10-1000-7000-8000-000000000001';
  const AQ_2 = '01957d10-1000-7000-8000-000000000002';
  const QV_1 = '01957d10-1000-7000-8000-000000000011';

  const baseItems = [
    {
      assessmentQuestionId: AQ_1,
      questionVersionId: QV_1,
      currentAwardedMarks: -1,
      currentMaxMarks: 4,
      scoreInput: {
        questionType: 'mcq_single' as const,
        maxMarks: 4,
        negativeMarks: 1,
        msqMode: 'all_or_nothing' as const,
        allOptions: FOUR_OPTIONS,
        answerKey: { correct_option_ids: ['a'] },
        response: { selected_option_ids: ['b'] },
      },
    },
    {
      assessmentQuestionId: AQ_2,
      questionVersionId: QV_1,
      currentAwardedMarks: 2,
      currentMaxMarks: 2,
      scoreInput: {
        questionType: 'true_false' as const,
        maxMarks: 2,
        negativeMarks: 0,
        msqMode: 'all_or_nothing' as const,
        allOptions: [],
        answerKey: { expected_boolean: true },
        response: { boolean_value: true },
      },
    },
  ];

  it('regrades void_question_full_credit, void_question_drop_from_total, and accept_additional_option', () => {
    const fullCredit = applyErrataRegrade(baseItems, {
      assessment_question_id: AQ_1,
      rule_type: 'void_question_full_credit',
      reason: 'Typo in question stem',
    });
    expect(fullCredit[0]).toMatchObject({ awardedMarks: 4, maxMarks: 4 });
    expect(fullCredit[1]).toMatchObject({ awardedMarks: 2, maxMarks: 2 });

    const dropped = applyErrataRegrade(baseItems, {
      assessment_question_id: AQ_1,
      rule_type: 'void_question_drop_from_total',
      reason: 'Out of syllabus',
    });
    expect(dropped[0]).toMatchObject({ awardedMarks: 0, maxMarks: 0 });

    const expanded = applyErrataRegrade(baseItems, {
      assessment_question_id: AQ_1,
      rule_type: 'accept_additional_option',
      additional_option_id: 'b',
      reason: 'Option B is also valid',
    });
    expect(expanded[0]).toMatchObject({ awardedMarks: 4, maxMarks: 4 });

    // Null answerKey on item with accept_additional_option
    const withNullKey = applyErrataRegrade(
      [
        {
          ...baseItems[0]!,
          scoreInput: { ...baseItems[0]!.scoreInput, answerKey: null },
        },
      ],
      {
        assessment_question_id: AQ_1,
        rule_type: 'accept_additional_option',
        additional_option_id: 'b',
        reason: 'Accept option B',
      },
    );
    expect(withNullKey[0]!.awardedMarks).toBe(4);

    expect(() =>
      applyErrataRegrade(baseItems, {
        assessment_question_id: AQ_1,
        rule_type: 'accept_additional_option',
        reason: 'Missing additional_option_id',
      }),
    ).toThrow(DomainError);
  });

  it('evaluates overall passing, section cutoffs, zero max score, and proctoring clearance gates', () => {
    expect(
      evaluatePassingStatus({
        rawScore: 80,
        maxPossibleScore: 100,
        passingScorePercent: 60,
        sectionResults: [
          { sectionId: 's1', rawScore: 40, maxScore: 50, minPassingPercent: 50 },
          { sectionId: 's2', rawScore: 40, maxScore: 50, minPassingPercent: null },
        ],
        requireProctoringClearance: false,
        proctoringCleared: false,
      }),
    ).toEqual({ percentage: 80, passed: true, status: 'passed' });

    // Fails section cutoff despite high overall score
    expect(
      evaluatePassingStatus({
        rawScore: 80,
        maxPossibleScore: 100,
        passingScorePercent: 60,
        sectionResults: [
          { sectionId: 's1', rawScore: 10, maxScore: 50, minPassingPercent: 50 },
        ],
        requireProctoringClearance: false,
        proctoringCleared: true,
      }),
    ).toEqual({ percentage: 80, passed: false, status: 'failed' });

    // Pending proctoring review blocks passing status
    expect(
      evaluatePassingStatus({
        rawScore: 80,
        maxPossibleScore: 100,
        passingScorePercent: 60,
        sectionResults: [{ sectionId: 's1', rawScore: 0, maxScore: 0, minPassingPercent: 0 }],
        requireProctoringClearance: true,
        proctoringCleared: false,
      }),
    ).toEqual({ percentage: 80, passed: false, status: 'pending_review' });

    // Zero maxPossibleScore
    expect(
      evaluatePassingStatus({
        rawScore: 0,
        maxPossibleScore: 0,
        passingScorePercent: 50,
        sectionResults: [],
        requireProctoringClearance: false,
        proctoringCleared: false,
      }),
    ).toEqual({ percentage: 0, passed: false, status: 'failed' });
  });
});
