import type {
  AssessmentEntity,
  AssessmentLifecycleState,
  AssessmentQuestionEntity,
  AssessmentSectionEntity,
  NavigationMode,
} from '@quizsentinel/contracts';
import { DomainError } from './errors.js';

const ALLOWED_TRANSITIONS: Record<AssessmentLifecycleState, readonly AssessmentLifecycleState[]> = {
  draft: ['published', 'archived'],
  published: ['draft', 'scheduled', 'active', 'archived'],
  scheduled: ['active', 'archived'],
  active: ['completed'],
  completed: ['archived'],
  archived: [],
};

export interface TransitionContext {
  readonly activeOrCompletedSessionCount: number;
}

export function canTransitionAssessmentState(
  from: AssessmentLifecycleState,
  to: AssessmentLifecycleState,
  context: TransitionContext = { activeOrCompletedSessionCount: 0 },
): boolean {
  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    return false;
  }
  if (from === 'published' && to === 'draft' && context.activeOrCompletedSessionCount > 0) {
    return false;
  }
  return true;
}

export function transitionAssessmentState(
  from: AssessmentLifecycleState,
  to: AssessmentLifecycleState,
  context: TransitionContext = { activeOrCompletedSessionCount: 0 },
): AssessmentLifecycleState {
  if (!canTransitionAssessmentState(from, to, context)) {
    throw new DomainError(
      'INVALID_ASSESSMENT_TRANSITION',
      409,
      `Cannot transition assessment from '${from}' to '${to}'`,
    );
  }
  return to;
}

export interface PublishReadinessInput {
  readonly assessment: Pick<
    AssessmentEntity,
    | 'scheduled_start_at_ms'
    | 'scheduled_end_at_ms'
    | 'duration_seconds'
    | 'grace_period_seconds'
    | 'seb_required'
    | 'seb_config_template_json'
  >;
  readonly sections: readonly AssessmentSectionEntity[];
  readonly items: readonly AssessmentQuestionEntity[];
}

export function validatePublishReadiness(input: PublishReadinessInput): void {
  const { assessment, sections, items } = input;
  if (sections.length === 0) {
    throw new DomainError('PUBLISH_VALIDATION_FAILED', 422, 'Assessment requires at least one section');
  }
  if (items.length === 0) {
    throw new DomainError('PUBLISH_VALIDATION_FAILED', 422, 'Assessment requires at least one question');
  }
  for (const section of sections) {
    const sectionItems = items.filter((item) => item.section_id === section.id);
    if (sectionItems.length === 0) {
      throw new DomainError(
        'PUBLISH_VALIDATION_FAILED',
        422,
        `Section '${section.title}' must contain at least one question`,
      );
    }
    if (section.pick_random_count !== null && section.pick_random_count > sectionItems.length) {
      throw new DomainError(
        'PUBLISH_VALIDATION_FAILED',
        422,
        `Section '${section.title}' random pool count (${section.pick_random_count}) exceeds item count (${sectionItems.length})`,
      );
    }
  }
  if (
    assessment.scheduled_start_at_ms !== null &&
    assessment.scheduled_end_at_ms !== null &&
    assessment.scheduled_start_at_ms >= assessment.scheduled_end_at_ms
  ) {
    throw new DomainError(
      'PUBLISH_VALIDATION_FAILED',
      422,
      'Scheduled start time must precede scheduled end time',
    );
  }
  if (assessment.grace_period_seconds < 0 || assessment.grace_period_seconds > 300) {
    throw new DomainError(
      'PUBLISH_VALIDATION_FAILED',
      422,
      'Grace period seconds must be between 0 and 300',
    );
  }
  if (assessment.seb_required && assessment.seb_config_template_json === null) {
    throw new DomainError(
      'PUBLISH_VALIDATION_FAILED',
      422,
      'SEB configuration template is required when seb_required is enabled',
    );
  }
}

export interface NavigationCheckInput {
  readonly mode: NavigationMode;
  readonly currentSectionIndex: number;
  readonly currentItemIndex: number;
  readonly targetSectionIndex: number;
  readonly targetItemIndex: number;
  readonly lockedSectionIndexes: readonly number[];
}

export function validateNavigationAccess(input: NavigationCheckInput): void {
  if (input.targetSectionIndex < 0 || input.targetItemIndex < 0) {
    throw new DomainError('INVALID_NAVIGATION', 400, 'Navigation indices must be non-negative');
  }

  if (input.mode === 'free') {
    return;
  }

  if (input.mode === 'section_locked') {
    if (input.lockedSectionIndexes.includes(input.targetSectionIndex)) {
      throw new DomainError('SECTION_LOCKED', 409, 'Target section is locked and cannot be revisited');
    }
    return;
  }

  // sequential mode: strictly forward-only across sections and items
  const isBackwardSection = input.targetSectionIndex < input.currentSectionIndex;
  const isSameSectionBackwardItem =
    input.targetSectionIndex === input.currentSectionIndex &&
    input.targetItemIndex < input.currentItemIndex;

  if (isBackwardSection || isSameSectionBackwardItem) {
    throw new DomainError('SEQUENTIAL_NAVIGATION_VIOLATION', 409, 'Backward navigation is disallowed in sequential mode');
  }
}
