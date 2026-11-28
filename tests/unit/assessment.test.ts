import { describe, expect, it } from 'vitest';
import type { AssessmentQuestionEntity, AssessmentSectionEntity } from '@quizsentinel/contracts';
import {
  DomainError,
  canTransitionAssessmentState,
  transitionAssessmentState,
  validateNavigationAccess,
  validatePublishReadiness,
} from '@quizsentinel/domain';

const ORG_ID = '01957d10-1000-7000-8000-000000000001';
const ASSESS_ID = '01957d10-1000-7000-8000-000000000002';
const SEC_1 = '01957d10-1000-7000-8000-000000000010';
const SEC_2 = '01957d10-1000-7000-8000-000000000011';

function makeSection(overrides: Partial<AssessmentSectionEntity> = {}): AssessmentSectionEntity {
  return {
    id: SEC_1,
    org_id: ORG_ID,
    assessment_id: ASSESS_ID,
    title: 'Section 1',
    sort_order: 0,
    section_duration_seconds: null,
    pick_random_count: null,
    min_passing_percent: null,
    ...overrides,
  };
}

function makeItem(overrides: Partial<AssessmentQuestionEntity> = {}): AssessmentQuestionEntity {
  return {
    id: '01957d10-1000-7000-8000-000000000020',
    org_id: ORG_ID,
    assessment_id: ASSESS_ID,
    section_id: SEC_1,
    question_id: '01957d10-1000-7000-8000-000000000030',
    question_version_id: '01957d10-1000-7000-8000-000000000040',
    sort_order: 0,
    marks_override: 2,
    negative_marks_override: 0,
    partial_credit_rule_json: { msq_mode: 'all_or_nothing' },
    ...overrides,
  };
}

describe('Assessment lifecycle state machine', () => {
  it('permits valid transitions and blocks invalid transitions', () => {
    expect(canTransitionAssessmentState('draft', 'published')).toBe(true);
    expect(canTransitionAssessmentState('published', 'active')).toBe(true);
    expect(canTransitionAssessmentState('scheduled', 'active')).toBe(true);
    expect(canTransitionAssessmentState('active', 'completed')).toBe(true);
    expect(canTransitionAssessmentState('completed', 'archived')).toBe(true);
    expect(canTransitionAssessmentState('archived', 'draft')).toBe(false);
    expect(canTransitionAssessmentState('draft', 'completed')).toBe(false);

    // published -> draft allowed only when 0 active/completed sessions
    expect(
      canTransitionAssessmentState('published', 'draft', { activeOrCompletedSessionCount: 0 }),
    ).toBe(true);
    expect(
      canTransitionAssessmentState('published', 'draft', { activeOrCompletedSessionCount: 1 }),
    ).toBe(false);
  });

  it('transitionAssessmentState returns target state or throws 409 DomainError', () => {
    expect(transitionAssessmentState('draft', 'published')).toBe('published');
    expect(() =>
      transitionAssessmentState('published', 'draft', { activeOrCompletedSessionCount: 2 }),
    ).toThrow(DomainError);
  });
});

describe('Publish readiness validation', () => {
  const validAssessment = {
    scheduled_start_at_ms: 1740000000000,
    scheduled_end_at_ms: 1740003600000,
    duration_seconds: 1800,
    grace_period_seconds: 60,
    seb_required: false,
    seb_config_template_json: null,
  };

  it('passes for a complete assessment with valid random pool and SEB template', () => {
    expect(() =>
      validatePublishReadiness({
        assessment: {
          ...validAssessment,
          seb_required: true,
          seb_config_template_json: {
            allow_quit: false,
            allow_video_capture: false,
            allow_audio_capture: false,
            allowed_displays_max_number: 1,
            allow_display_builtin: true,
            enable_url_filter: true,
            url_filter_rules: [],
            unsupported_os_policy: 'BLOCK_STRICT',
            allowed_bek_hashes: [],
          },
        },
        sections: [makeSection({ pick_random_count: 1 })],
        items: [makeItem()],
      }),
    ).not.toThrow();

    expect(() =>
      validatePublishReadiness({
        assessment: {
          ...validAssessment,
          scheduled_start_at_ms: null,
          scheduled_end_at_ms: null,
        },
        sections: [makeSection()],
        items: [makeItem()],
      }),
    ).not.toThrow();
  });

  it('rejects missing sections, missing questions, empty section, oversized random pool, bad schedule, bad grace, and missing SEB template', () => {
    expect(() =>
      validatePublishReadiness({ assessment: validAssessment, sections: [], items: [makeItem()] }),
    ).toThrow('at least one section');

    expect(() =>
      validatePublishReadiness({ assessment: validAssessment, sections: [makeSection()], items: [] }),
    ).toThrow('at least one question');

    expect(() =>
      validatePublishReadiness({
        assessment: validAssessment,
        sections: [makeSection(), makeSection({ id: SEC_2, title: 'Empty Sec' })],
        items: [makeItem()],
      }),
    ).toThrow("Section 'Empty Sec' must contain at least one question");

    expect(() =>
      validatePublishReadiness({
        assessment: validAssessment,
        sections: [makeSection({ pick_random_count: 3 })],
        items: [makeItem()],
      }),
    ).toThrow('random pool count');

    expect(() =>
      validatePublishReadiness({
        assessment: {
          ...validAssessment,
          scheduled_start_at_ms: 2000,
          scheduled_end_at_ms: 1000,
        },
        sections: [makeSection()],
        items: [makeItem()],
      }),
    ).toThrow('Scheduled start time must precede scheduled end time');

    expect(() =>
      validatePublishReadiness({
        assessment: { ...validAssessment, grace_period_seconds: -1 },
        sections: [makeSection()],
        items: [makeItem()],
      }),
    ).toThrow('Grace period seconds');

    expect(() =>
      validatePublishReadiness({
        assessment: { ...validAssessment, grace_period_seconds: 301 },
        sections: [makeSection()],
        items: [makeItem()],
      }),
    ).toThrow('Grace period seconds');

    expect(() =>
      validatePublishReadiness({
        assessment: { ...validAssessment, seb_required: true, seb_config_template_json: null },
        sections: [makeSection()],
        items: [makeItem()],
      }),
    ).toThrow('SEB configuration template');
  });
});

describe('Navigation access validation', () => {
  it('rejects negative indices across all modes', () => {
    expect(() =>
      validateNavigationAccess({
        mode: 'free',
        currentSectionIndex: 0,
        currentItemIndex: 0,
        targetSectionIndex: -1,
        targetItemIndex: 0,
        lockedSectionIndexes: [],
      }),
    ).toThrow(DomainError);

    expect(() =>
      validateNavigationAccess({
        mode: 'free',
        currentSectionIndex: 0,
        currentItemIndex: 0,
        targetSectionIndex: 0,
        targetItemIndex: -1,
        lockedSectionIndexes: [],
      }),
    ).toThrow(DomainError);
  });

  it('allows free navigation, enforces section_locked, and enforces sequential forward-only navigation', () => {
    expect(() =>
      validateNavigationAccess({
        mode: 'free',
        currentSectionIndex: 2,
        currentItemIndex: 4,
        targetSectionIndex: 0,
        targetItemIndex: 0,
        lockedSectionIndexes: [0],
      }),
    ).not.toThrow();

    expect(() =>
      validateNavigationAccess({
        mode: 'section_locked',
        currentSectionIndex: 1,
        currentItemIndex: 0,
        targetSectionIndex: 1,
        targetItemIndex: 2,
        lockedSectionIndexes: [0],
      }),
    ).not.toThrow();

    expect(() =>
      validateNavigationAccess({
        mode: 'section_locked',
        currentSectionIndex: 1,
        currentItemIndex: 0,
        targetSectionIndex: 0,
        targetItemIndex: 0,
        lockedSectionIndexes: [0],
      }),
    ).toThrow('locked');

    expect(() =>
      validateNavigationAccess({
        mode: 'sequential',
        currentSectionIndex: 1,
        currentItemIndex: 2,
        targetSectionIndex: 1,
        targetItemIndex: 3,
        lockedSectionIndexes: [],
      }),
    ).not.toThrow();

    expect(() =>
      validateNavigationAccess({
        mode: 'sequential',
        currentSectionIndex: 1,
        currentItemIndex: 2,
        targetSectionIndex: 2,
        targetItemIndex: 0,
        lockedSectionIndexes: [],
      }),
    ).not.toThrow();

    expect(() =>
      validateNavigationAccess({
        mode: 'sequential',
        currentSectionIndex: 1,
        currentItemIndex: 2,
        targetSectionIndex: 0,
        targetItemIndex: 5,
        lockedSectionIndexes: [],
      }),
    ).toThrow('Backward navigation');

    expect(() =>
      validateNavigationAccess({
        mode: 'sequential',
        currentSectionIndex: 1,
        currentItemIndex: 2,
        targetSectionIndex: 1,
        targetItemIndex: 1,
        lockedSectionIndexes: [],
      }),
    ).toThrow('Backward navigation');
  });
});
