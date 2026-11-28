import '@testing-library/jest-dom/vitest';
import type {
  AssessmentEntity,
  AuditLogEntity,
  IntegrationPublicView,
  ProctoringEventEntity,
  QuestionEntity,
  ResultEntity,
} from '@quizsentinel/contracts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemDetailError, type ApiClient } from '../../apps/web/src/lib/api-client.js';
import { GradingAndAnalyticsView } from '../../apps/web/src/views/GradingAndAnalyticsView.js';
import { LiveInvigilatorView } from '../../apps/web/src/views/LiveInvigilatorView.js';
import { QuestionAndExamAuthoringView } from '../../apps/web/src/views/QuestionAndExamAuthoringView.js';
import { SettingsAndIntegrationsView } from '../../apps/web/src/views/SettingsAndIntegrationsView.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeProblem(detail: string, status = 422) {
  return new ProblemDetailError({
    type: 'about:blank',
    title: 'Request Error',
    status,
    detail,
    code: 'REQUEST_ERROR',
  });
}

describe('QuestionAndExamAuthoringView.tsx', () => {
  const sampleQ: QuestionEntity = {
    id: 'q-1',
    org_id: 'org-1',
    primary_category_id: null,
    question_type: 'mcq_single',
    difficulty: 'medium',
    status: 'active',
    title_summary: 'HTTP Conflict',
    tag_slugs: [],
    latest_version_id: 'qv-1',
    latest_version_number: 1,
    created_by: 'u-1',
    created_at_ms: 1,
    updated_at_ms: 1,
  };
  const sampleAssess: AssessmentEntity = {
    id: 'a-1',
    org_id: 'org-1',
    title: 'Midterm 1',
    description: '',
    lifecycle_state: 'draft',
    duration_seconds: 3600,
    grace_period_seconds: 60,
    max_attempts: 1,
    navigation_mode: 'free',
    passing_score_percent: 60,
    shuffle_questions: false,
    shuffle_options: false,
    seb_required: true,
    seb_validation_mode: 'dynamic_ck',
    seb_config_template_json: null,
    seb_config_key_hash: null,
    proctoring_policy_json: {
      enabled: true,
      webcam_snapshots_enabled: false,
      snapshot_interval_sec: 60,
      require_proctoring_clearance: false,
      rules: [],
    },
    result_release_mode: 'manual_release',
    blind_grading: true,
    require_proctoring_clearance: false,
    scheduled_start_at_ms: null,
    scheduled_end_at_ms: null,
    created_by: 'u-1',
    created_at_ms: 1,
    updated_at_ms: 1,
  };

  it('creates/edits questions, previews Exam Focus, builds/publishes assessment, and handles errors', async () => {
    const client: ApiClient = {
      request: vi.fn(),
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('init fail'))
        .mockImplementation(async (path: string) => {
          if (path.endsWith('/questions')) {
            return { status: 200, notModified: false, etag: null, data: { items: [sampleQ] } };
          }
          return { status: 200, notModified: false, etag: null, data: { items: [sampleAssess] } };
        }),
      post: vi
        .fn()
        // create question ok
        .mockResolvedValueOnce({ status: 201, notModified: false, etag: null, data: sampleQ })
        // create assessment ok
        .mockResolvedValueOnce({ status: 201, notModified: false, etag: null, data: sampleAssess })
        // add section ok
        .mockResolvedValueOnce({ status: 201, notModified: false, etag: null, data: { id: 'sec-1' } })
        // publish ok
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: { lifecycle_state: 'published' } })
        // assign ok
        .mockResolvedValueOnce({ status: 201, notModified: false, etag: null, data: {} })
        // errors for retry paths
        .mockRejectedValue(makeProblem('Authoring error')),
      patch: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: sampleQ })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: sampleAssess })
        .mockRejectedValue(new Error('patch fail')),
      put: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockRejectedValueOnce(new Error('pin fail')),
      delete: vi.fn(),
    };

    const { rerender } = render(<QuestionAndExamAuthoringView client={client} orgId="org-1" />);
    await waitFor(() => expect(screen.getByText('Failed to load authoring workspace')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    rerender(<QuestionAndExamAuthoringView key="author-ok" client={client} orgId="org-1" />);
    await waitFor(() => expect(screen.getByText('HTTP Conflict')).toBeInTheDocument());

    // Create MCQ question
    fireEvent.change(screen.getByLabelText('Question Title Summary'), { target: { value: 'Q1' } });
    fireEvent.change(screen.getByLabelText('Prompt Body'), { target: { value: 'Body 1' } });
    fireEvent.change(screen.getByLabelText('Option A'), { target: { value: 'Ans A' } });
    fireEvent.change(screen.getByLabelText('Option B'), { target: { value: 'Ans B' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Save Question Version' }).closest('form')!);
    await waitFor(() =>
      expect(screen.getByText('Question created with immutable QuestionVersion v1.')).toBeInTheDocument(),
    );

    // Edit question -> switch to short_answer (hides options) -> PATCH
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Question Type'), { target: { value: 'short_answer' } });
    fireEvent.change(screen.getByLabelText('Difficulty'), { target: { value: 'hard' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Save Question Version' }).closest('form')!);
    await waitFor(() =>
      expect(screen.getByText('Created new immutable QuestionVersion (vN+1).')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'New Question' }));

    // Assessment builder: switch tabs Timing & Security & Assignments, create new draft then patch
    fireEvent.click(screen.getByRole('tab', { name: 'Timing' }));
    fireEvent.change(screen.getByLabelText('Duration (seconds)'), { target: { value: '1800' } });
    fireEvent.change(screen.getByLabelText('Grace Period (seconds, 0-300)'), { target: { value: '90' } });
    fireEvent.change(screen.getByLabelText('Max Attempts'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Navigation Mode'), { target: { value: 'sequential' } });

    fireEvent.click(screen.getByRole('tab', { name: 'Security & SEB' }));
    fireEvent.click(screen.getByLabelText('Require Safe Exam Browser (SEB)'));
    fireEvent.change(screen.getByLabelText('SEB Validation Mode'), { target: { value: 'static_ck_bek' } });
    fireEvent.change(screen.getByLabelText('Unsupported OS Policy (Linux/Android)'), {
      target: { value: 'LAB_DEVICE_REQUIRED' },
    });
    fireEvent.click(screen.getByLabelText('Enforce Blinded Grading (GRAD-xxxx)'));

    // New Draft -> POST assessment
    fireEvent.click(screen.getByRole('button', { name: 'New Draft' }));
    fireEvent.change(screen.getByLabelText('Assessment Title'), { target: { value: 'Final Exam' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Save Assessment Draft' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Assessment "Midterm 1" saved.')).toBeInTheDocument());

    // Patch existing assessment (with sebRequired true)
    fireEvent.click(screen.getByLabelText('Require Safe Exam Browser (SEB)'));
    fireEvent.submit(screen.getByRole('button', { name: 'Save Assessment Draft' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Assessment "Midterm 1" saved.')).toBeInTheDocument());

    // Structure tab: add section, pin question, publish
    fireEvent.click(screen.getByRole('tab', { name: 'Structure' }));
    fireEvent.change(screen.getByLabelText('Section Title'), { target: { value: 'Section 1' } });
    fireEvent.change(screen.getByLabelText('Random Pool Count (optional)'), { target: { value: '5' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Add Section' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Section "Section 1" added.')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Pin Question to Section' }));
    await waitFor(() => expect(screen.getByText('Pinned question version to section.')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Publish Assessment' }));
    await waitFor(() =>
      expect(screen.getByText('Assessment published with pinned question versions locked.')).toBeInTheDocument(),
    );

    // Assignments tab
    fireEvent.click(screen.getByRole('tab', { name: 'Assignments' }));
    fireEvent.change(screen.getByLabelText('Candidate User ID (UUID)'), { target: { value: 'cand-1' } });
    fireEvent.change(screen.getByLabelText('Extra Time Accommodation (seconds)'), {
      target: { value: '600' },
    });
    fireEvent.submit(screen.getByRole('button', { name: 'Assign Candidate' }).closest('form')!);
    await waitFor(() =>
      expect(screen.getByText('Candidate assigned with accommodations.')).toBeInTheDocument(),
    );

    // Exercise failure branches across save question, save assessment, add section, pin, publish, assign
    fireEvent.submit(screen.getByRole('button', { name: 'Save Question Version' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Authoring error')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: 'Save Assessment Draft' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to save assessment')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: 'Structure' }));
    fireEvent.change(screen.getByLabelText('Random Pool Count (optional)'), { target: { value: '' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Add Section' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Authoring error')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Pin Question to Section' }));
    await waitFor(() => expect(screen.getByText('Failed to pin question')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Publish Assessment' }));
    await waitFor(() => expect(screen.getByText('Authoring error')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: 'Assignments' }));
    fireEvent.change(screen.getByLabelText('Candidate User ID (UUID)'), { target: { value: 'c2' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Assign Candidate' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Authoring error')).toBeInTheDocument());
    for (const btn of screen.getAllByRole('button', { name: 'Dismiss alert' })) {
      fireEvent.click(btn);
    }

    // Exercise opposite error branch (plain Error vs ProblemDetailError) across all 6 authoring handlers
    (client.post as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network'));
    (client.patch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(makeProblem('Assess err'));
    (client.put as ReturnType<typeof vi.fn>).mockRejectedValueOnce(makeProblem('Pin err'));
    fireEvent.submit(screen.getByRole('button', { name: 'Save Question Version' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to save question')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: 'Save Assessment Draft' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Assess err')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: 'Structure' }));
    fireEvent.submit(screen.getByRole('button', { name: 'Add Section' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to add section')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Pin Question to Section' }));
    await waitFor(() => expect(screen.getByText('Pin err')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Publish Assessment' }));
    await waitFor(() => expect(screen.getByText('Publish validation failed')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: 'Assignments' }));
    fireEvent.change(screen.getByLabelText('Candidate User ID (UUID)'), { target: { value: 'c3' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Assign Candidate' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to assign candidate')).toBeInTheDocument());
    for (const btn of screen.getAllByRole('button', { name: 'Dismiss alert' })) {
      fireEvent.click(btn);
    }

    // Empty initial catalog + ProblemDetailError on init + form submits when selectedAssessmentId is null
    (client.get as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(makeProblem('Authoring forbidden', 403))
      .mockResolvedValue({ status: 200, notModified: false, etag: null, data: { items: [] } });
    rerender(<QuestionAndExamAuthoringView key="author-prob" client={client} orgId="org-2" />);
    await waitFor(() => expect(screen.getByText('Authoring forbidden')).toBeInTheDocument());

    rerender(<QuestionAndExamAuthoringView key="author-empty" client={client} orgId="org-3" />);
    await waitFor(() => expect(screen.getByText('Question Bank (0)')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Question Type'), { target: { value: 'msq_multi' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Add Section' }).closest('form')!);
    fireEvent.click(screen.getByRole('tab', { name: 'Assignments' }));
    fireEvent.submit(screen.getByRole('button', { name: 'Assign Candidate' }).closest('form')!);
  });
});

describe('LiveInvigilatorView.tsx', () => {
  const sampleEvents: ProctoringEventEntity[] = [
    {
      id: 'ev-1',
      org_id: 'org-1',
      exam_session_id: 'sess-1',
      assessment_id: 'a-1',
      client_seq: 1,
      event_type: 'TAB_BLUR',
      severity: 'medium',
      source: 'browser',
      metadata_json: {},
      evidence_file_id: null,
      entry_hash: 'a'.repeat(64),
      occurred_at_ms: 1000,
    },
  ];

  it('polls delta ETag/304, inspects timeline, dispatches warnings, extensions, and reviews flags', async () => {
    const client: ApiClient = {
      request: vi.fn(),
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('delta err'))
        .mockResolvedValueOnce({
          status: 200,
          notModified: false,
          etag: '"e1"',
          data: {
            latest_seq: 5,
            sessions: [
              {
                session_id: 'sess-1',
                candidate_user_id: 'Priya K.',
                session_state: 'active',
                seb_verified: true,
                last_heartbeat_at_ms: 2000,
                flag_count: 1,
              },
              {
                session_id: 'sess-2',
                candidate_user_id: 'Sam T.',
                session_state: 'submitted',
                seb_verified: false,
                last_heartbeat_at_ms: 1500,
                flag_count: 0,
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          status: 304,
          notModified: true,
          etag: '"e1"',
          data: null,
        }),
      post: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockRejectedValue(makeProblem('Invigilation action failed')),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    };

    render(
      <LiveInvigilatorView
        client={client}
        orgId="org-1"
        assessmentId="a-1"
        transportMode="ws"
        initialEvents={sampleEvents}
      />,
    );

    await waitFor(() => expect(screen.getByText('Unable to fetch live delta')).toBeInTheDocument());
    expect(screen.getByText('Live: wss://')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    // Refresh -> 200 delta, then 304 not modified
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Delta' }));
    await waitFor(() => expect(screen.getByText('Priya K.')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Delta' }));

    // Review flags (clear & confirm_flag)
    fireEvent.click(screen.getByRole('button', { name: 'Clear Flag' }));
    await waitFor(() => expect(screen.getByText('Flag ev-1 marked as clear.')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Flag for Review' }));
    await waitFor(() => expect(screen.getByText('Flag ev-1 marked as confirm_flag.')).toBeInTheDocument());

    // Send warning WITHOUT pause (false branch), then WITH pause (true branch)
    fireEvent.change(screen.getByLabelText('Warning Message'), { target: { value: 'Stay in frame' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Send Warning' }).closest('form')!);
    await waitFor(() =>
      expect(screen.getByText('Warning dispatched to candidate session.')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(screen.getByLabelText('Warning Message'), { target: { value: 'Paused now' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Send Warning' }).closest('form')!);
    await waitFor(() =>
      expect(screen.getByText('Warning dispatched to candidate session.')).toBeInTheDocument(),
    );

    // Extend time
    fireEvent.change(screen.getByLabelText('Add Time (seconds)'), { target: { value: '120' } });
    fireEvent.change(screen.getByLabelText('Audit Reason'), { target: { value: 'Tech glitch' } });
    fireEvent.submit(screen.getByRole('button', { name: '+Time Extension' }).closest('form')!);
    await waitFor(() =>
      expect(screen.getByText('Granted +120s extension (audited).')).toBeInTheDocument(),
    );

    // Select second session -> inspect & trigger failure
    const inspectBtns = screen.getAllByRole('button', { name: 'Inspect' });
    fireEvent.click(inspectBtns[1]!);
    expect(screen.getByText('Timeline: Sam T.')).toBeInTheDocument();
    fireEvent.submit(screen.getByRole('button', { name: 'Send Warning' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Invigilation action failed')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: '+Time Extension' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Invigilation action failed')).toBeInTheDocument());

    // Select first session (which has ev-1) and trigger flag review failure
    fireEvent.click(inspectBtns[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Clear Flag' }));
    await waitFor(() => expect(screen.getByText('Invigilation action failed')).toBeInTheDocument());
    for (const btn of screen.getAllByRole('button', { name: 'Dismiss alert' })) {
      fireEvent.click(btn);
    }

    // ProblemDetailError on pollDelta + non-ProblemDetailError on warning/extend/flag + empty initialSessions
    (client.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(makeProblem('Delta forbidden', 403));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Delta' }));
    await waitFor(() => expect(screen.getByText('Delta forbidden')).toBeInTheDocument());

    (client.post as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('net err'));
    fireEvent.submit(screen.getByRole('button', { name: 'Send Warning' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to dispatch warning')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: '+Time Extension' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to extend time')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Clear Flag' }));
    await waitFor(() => expect(screen.getByText('Failed to review flag')).toBeInTheDocument());

    render(
      <LiveInvigilatorView
        client={client}
        orgId="org-1"
        assessmentId="a-2"
        initialSessions={[]}
      />,
    );
    expect(screen.getByText('No active candidate sessions yet.')).toBeInTheDocument();

    render(
      <LiveInvigilatorView
        client={client}
        orgId="org-1"
        assessmentId="a-3"
        initialSessions={[
          {
            session_id: 's-init',
            candidate_user_id: 'Alex',
            session_state: 'active',
            seb_verified: true,
            last_heartbeat_at_ms: 1000,
            flag_count: 0,
          },
        ]}
      />,
    );
    expect(screen.getByText('Timeline: Alex')).toBeInTheDocument();
  });
});

describe('GradingAndAnalyticsView.tsx', () => {
  const sampleResult: ResultEntity = {
    id: 'res-1',
    org_id: 'org-1',
    assessment_id: 'a-1',
    submission_id: 'sub-1',
    candidate_user_id: 'u-1',
    pseudonym_subject_hash: 'b'.repeat(64),
    raw_score: 18,
    max_possible_score: 20,
    percentage: 90,
    passed: true,
    item_scores_json: [],
    integrity_verdict: 'clear',
    is_published: true,
    scorecard_file_id: null,
    graded_at_ms: 1000,
    published_at_ms: 1000,
  };

  it('scores blinded tasks, overrides scores, publishes results, inspects analysis, and resolves appeals', async () => {
    const client: ApiClient = {
      request: vi.fn(),
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('load err'))
        .mockImplementation(async (path: string) => {
          if (path.includes('/grading/tasks')) {
            return {
              status: 200,
              notModified: false,
              etag: null,
              data: {
                items: [
                  {
                    task_id: 't-1',
                    result_id: 'res-1',
                    submission_id: 'sub-1',
                    candidate_label: 'GRAD-0042',
                    pending_items: [
                      {
                        assessment_question_id: 'aq-1',
                        awarded_marks: 0,
                        max_marks: 10,
                        requires_manual_grading: true,
                      },
                    ],
                    raw_score: 8,
                    max_possible_score: 20,
                  },
                ],
              },
            };
          }
          if (path.includes('/item-analysis')) {
            return {
              status: 200,
              notModified: false,
              etag: null,
              data: {
                assessment_id: 'a-1',
                sample_size: 8,
                insufficient_sample: true,
                cronbach_alpha: null,
                items: [
                  {
                    assessment_question_id: 'aq-1',
                    difficulty_index: 0.75,
                    difficulty_flag: 'ok',
                    kelley_discrimination: 0.1,
                    discrimination_flag: 'low_discrimination',
                    point_biserial: 0.05,
                    correlation_flag: 'low_correlation',
                  },
                ],
              },
            };
          }
          return { status: 200, notModified: false, etag: null, data: sampleResult };
        }),
      post: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 201, notModified: false, etag: null, data: {} })
        .mockRejectedValue(makeProblem('Grading error')),
      patch: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockRejectedValue(new Error('appeal err')),
      put: vi.fn(),
      delete: vi.fn(),
    };

    const { rerender } = render(
      <GradingAndAnalyticsView
        client={client}
        orgId="org-1"
        assessmentId="a-1"
        candidateResultId="res-1"
      />,
    );
    await waitFor(() => expect(screen.getByText('Failed to load grading workspace')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    rerender(
      <GradingAndAnalyticsView
        key="grading-loaded"
        client={client}
        orgId="org-1"
        assessmentId="a-1"
        candidateResultId="res-1"
        initialAppeals={[
          { id: 'app-1', result_id: 'res-1', reason: 'Wi-Fi drop', status: 'pending_review' },
        ]}
      />,
    );

    await waitFor(() => expect(screen.getByText('Scoring: GRAD-0042')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'GRAD-0042' }));
    fireEvent.change(screen.getByLabelText('Awarded Marks (Max 10)'), { target: { value: '9' } });
    fireEvent.change(screen.getByLabelText('Grader Comment'), { target: { value: 'Good' } });
    fireEvent.change(screen.getByLabelText('Override Reason (required for audited overrides)'), {
      target: { value: 'Rubric update' },
    });
    fireEvent.submit(screen.getByRole('button', { name: 'Save Score' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Saved blinded score for GRAD-0042.')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Apply Audited Override' }));
    await waitFor(() =>
      expect(screen.getByText('Audited score override applied to GRAD-0042.')).toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Publish All Results' }));
    await waitFor(() => expect(screen.getByText('Published assessment results.')).toBeInTheDocument());

    // Item analysis tab
    fireEvent.click(screen.getByRole('tab', { name: 'Item Analysis' }));
    expect(screen.getByText(/Insufficient Sample/)).toBeInTheDocument();

    // Appeals tab
    fireEvent.click(screen.getByRole('tab', { name: 'Appeals' }));
    fireEvent.change(screen.getByLabelText('Appeal ID'), { target: { value: 'app-1' } });
    fireEvent.change(screen.getByLabelText('Adjudication Verdict'), {
      target: { value: 'flagged_confirmed' },
    });
    fireEvent.change(screen.getByLabelText('Resolution Notes'), { target: { value: 'Reviewed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Resolve Appeal' }));
    await waitFor(() =>
      expect(screen.getByText('Appeal app-1 adjudicated as flagged_confirmed.')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Resolve This Appeal' }));
    await waitFor(() => expect(screen.getByText('Failed to resolve appeal')).toBeInTheDocument());
    (client.patch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(makeProblem('Appeal closed'));
    fireEvent.click(screen.getByRole('button', { name: 'Resolve This Appeal' }));
    await waitFor(() => expect(screen.getByText('Appeal closed')).toBeInTheDocument());

    // Candidate Results tab
    fireEvent.click(screen.getByRole('tab', { name: 'Candidate Results' }));
    fireEvent.change(screen.getByLabelText('Appeal Reason (min 10 characters)'), {
      target: { value: 'Camera froze mid-exam' },
    });
    fireEvent.submit(screen.getByRole('button', { name: 'Submit Proctoring Appeal' }).closest('form')!);
    await waitFor(() =>
      expect(screen.getByText('Appeal submitted for human review.')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    // Exercise grading/override/publish/appeal error paths + dismiss alerts
    fireEvent.change(screen.getByLabelText('Appeal Reason (min 10 characters)'), {
      target: { value: 'Another appeal reason' },
    });
    fireEvent.submit(screen.getByRole('button', { name: 'Submit Proctoring Appeal' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Grading error')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('tab', { name: 'Blinded Grading' }));
    fireEvent.submit(screen.getByRole('button', { name: 'Save Score' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Grading error')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Apply Audited Override' }));
    await waitFor(() => expect(screen.getByText('Grading error')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Publish All Results' }));
    await waitFor(() => expect(screen.getByText('Grading error')).toBeInTheDocument());
    for (const btn of screen.getAllByRole('button', { name: 'Dismiss alert' })) {
      fireEvent.click(btn);
    }

    // Initial props with sufficient sample (cronbach_alpha != null), empty tasks, and no candidate result
    rerender(
      <GradingAndAnalyticsView
        key="grading-initial"
        client={client}
        orgId="org-1"
        assessmentId="a-1"
        initialTasks={[]}
        initialAnalysis={{
          assessment_id: 'a-1',
          sample_size: 25,
          insufficient_sample: false,
          cronbach_alpha: 0.84,
          items: [
            {
              assessment_question_id: 'aq-2',
              difficulty_index: 0.1,
              difficulty_flag: 'too_hard',
              kelley_discrimination: 0.4,
              discrimination_flag: 'ok',
              point_biserial: 0.3,
              correlation_flag: 'ok',
            },
          ],
        }}
      />,
    );
    expect(screen.getByText('No submissions awaiting manual grading.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Item Analysis' }));
    expect(screen.getByText(/Cronbach α: 0.84/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Candidate Results' }));
    expect(screen.getByText('No published candidate result selected.')).toBeInTheDocument();

    // Generic Error branches in GradingAndAnalyticsView + ProblemDetailError on init + failed candidateResult
    (client.post as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('net'));
    (client.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(makeProblem('Load forbidden', 403));
    rerender(
      <GradingAndAnalyticsView
        key="grading-prob"
        client={client}
        orgId="org-1"
        assessmentId="a-2"
      />,
    );
    await waitFor(() => expect(screen.getByText('Load forbidden')).toBeInTheDocument());

    (client.get as ReturnType<typeof vi.fn>).mockImplementation(async (path: string) => {
      if (path.includes('/item-analysis')) {
        return { status: 200, notModified: false, etag: null, data: null };
      }
      if (path.includes('/grading/tasks')) {
        return {
          status: 200,
          notModified: false,
          etag: null,
          data: {
            items: [
              {
                task_id: 't-2',
                result_id: 'res-2',
                submission_id: 'sub-2',
                candidate_label: 'GRAD-0099',
                pending_items: [
                  {
                    assessment_question_id: 'aq-9',
                    awarded_marks: 0,
                    max_marks: 5,
                    requires_manual_grading: true,
                  },
                ],
                raw_score: 0,
                max_possible_score: 10,
              },
              {
                task_id: 't-3',
                result_id: 'res-3',
                submission_id: 'sub-3',
                candidate_label: 'GRAD-0100',
                pending_items: [
                  {
                    assessment_question_id: 'aq-10',
                    awarded_marks: 0,
                    max_marks: 5,
                    requires_manual_grading: true,
                  },
                ],
                raw_score: 2,
                max_possible_score: 10,
              },
            ],
          },
        };
      }
      return { status: 200, notModified: false, etag: null, data: { items: [] } };
    });
    rerender(
      <GradingAndAnalyticsView
        key="grading-err-fallbacks"
        client={client}
        orgId="org-1"
        assessmentId="a-2"
        initialTasks={[
          {
            task_id: 't-2',
            result_id: 'res-2',
            submission_id: 'sub-2',
            candidate_label: 'GRAD-0099',
            pending_items: [
              {
                assessment_question_id: 'aq-9',
                awarded_marks: 0,
                max_marks: 5,
                requires_manual_grading: true,
              },
            ],
            raw_score: 0,
            max_possible_score: 10,
          },
          {
            task_id: 't-3',
            result_id: 'res-3',
            submission_id: 'sub-3',
            candidate_label: 'GRAD-0100',
            pending_items: [
              {
                assessment_question_id: 'aq-10',
                awarded_marks: 0,
                max_marks: 5,
                requires_manual_grading: true,
              },
            ],
            raw_score: 2,
            max_possible_score: 10,
          },
        ]}
        initialAnalysis={null as unknown as undefined}
        initialCandidateResult={{ ...sampleResult, passed: false }}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'GRAD-0100' })).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'GRAD-0100' })).toHaveClass('qs-btn--secondary');
    fireEvent.click(screen.getByRole('button', { name: 'GRAD-0100' }));
    expect(screen.getByRole('button', { name: 'GRAD-0099' })).toHaveClass('qs-btn--secondary');

    fireEvent.submit(screen.getByRole('button', { name: 'Save Score' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to score submission')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Apply Audited Override' }));
    await waitFor(() => expect(screen.getByText('Score override rejected')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Publish All Results' }));
    await waitFor(() => expect(screen.getByText('Failed to publish results')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: 'Item Analysis' }));
    expect(screen.getByText('Item analysis metrics unavailable.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Appeals' }));
    fireEvent.change(screen.getByLabelText('Appeal ID'), { target: { value: 'app-2' } });
    expect(screen.getByLabelText('Appeal ID')).toHaveValue('app-2');
    fireEvent.click(screen.getByRole('tab', { name: 'Candidate Results' }));
    expect(screen.getByText('Not Passed')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Appeal Reason (min 10 characters)'), {
      target: { value: 'Failed test appeal' },
    });
    fireEvent.submit(screen.getByRole('button', { name: 'Submit Proctoring Appeal' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to submit appeal')).toBeInTheDocument());
  });
});

describe('SettingsAndIntegrationsView.tsx', () => {
  const sampleIntg: IntegrationPublicView[] = [
    {
      category: 'email_smtp',
      provider_key: 'smtp',
      is_enabled: true,
      config_public: { url: 'https://smtp.example.org' },
      has_secret: true,
      secret_hint: '••••9a2f',
      key_version: 2,
      last_tested_at_ms: null,
    },
    {
      category: 'webhook',
      provider_key: 'custom',
      is_enabled: false,
      config_public: {},
      has_secret: false,
      secret_hint: null,
      key_version: 1,
      last_tested_at_ms: null,
    },
  ];
  const sampleLogs: AuditLogEntity[] = [
    {
      id: 'log-1',
      org_id: 'org-1',
      actor_user_id: null,
      actor_role: null,
      action: 'ROLE_UPDATED',
      target_entity: 'role',
      target_id: 'r-1',
      correlation_id: 'corr-1',
      pii_payload_encrypted: null,
      prev_hash: '0'.repeat(64),
      entry_hash: 'f'.repeat(64),
      occurred_at_ms: 1000,
    },
  ];

  it('displays 3-tier config floors, write-only secrets, key rotation, audit chain & usage', async () => {
    const client: ApiClient = {
      request: vi.fn(),
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('settings err'))
        .mockImplementation(async (path: string) => {
          if (path.endsWith('/config')) {
            return {
              status: 200,
              notModified: false,
              etag: null,
              data: {
                entries: [
                  {
                    key: 'grace_period_seconds',
                    value: 60,
                    source: 'floor_clamped',
                    override_policy: 'not_allowed',
                  },
                  {
                    key: 'default_locale',
                    value: 'en',
                    source: 'org_override',
                    override_policy: 'allow_any',
                  },
                ],
              },
            };
          }
          if (path.endsWith('/integrations')) {
            return { status: 200, notModified: false, etag: null, data: { integrations: sampleIntg } };
          }
          if (path.includes('/audit-logs')) {
            return {
              status: 200,
              notModified: false,
              etag: null,
              data: { items: sampleLogs, chain_valid: true },
            };
          }
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              org_id: 'org-1',
              counts: {
                active_members: 10,
                questions: 40,
                assessments: 5,
                exam_sessions: 90,
                storage_bytes: 4096,
              },
            },
          };
        }),
      patch: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockRejectedValueOnce(makeProblem('Floor clamp violation'))
        .mockRejectedValueOnce(new Error('net')),
      put: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockRejectedValueOnce(new Error('ssrf')),
      post: vi
        .fn()
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: {} })
        .mockRejectedValue(new Error('fail')),
      delete: vi.fn(),
    };

    const { rerender } = render(<SettingsAndIntegrationsView client={client} orgId="org-1" />);
    await waitFor(() => expect(screen.getByText('Failed to load settings')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    (client.get as ReturnType<typeof vi.fn>).mockRejectedValueOnce(makeProblem('Settings forbidden', 403));
    rerender(<SettingsAndIntegrationsView key="settings-prob" client={client} orgId="org-1b" />);
    await waitFor(() => expect(screen.getByText('Settings forbidden')).toBeInTheDocument());

    rerender(<SettingsAndIntegrationsView key="settings-ok" client={client} orgId="org-1" />);
    await waitFor(() => expect(screen.getByText('Locked Platform Floor')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Config Key'), { target: { value: 'default_locale' } });
    fireEvent.change(screen.getByLabelText('Override Value'), { target: { value: 'fr' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Save Override' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Updated override for default_locale.')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: 'Save Override' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Floor clamp violation')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: 'Save Override' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Override rejected by security floor')).toBeInTheDocument());

    // Integrations tab
    fireEvent.click(screen.getByRole('tab', { name: 'Integration Secrets' }));
    expect(screen.getByText(/Write-only Secret: ••••9a2f/)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Test Connection' })[0]!);
    await waitFor(() =>
      expect(screen.getByText('Connection test passed for email_smtp.')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'Rotate Key' })[0]!);
    await waitFor(() =>
      expect(screen.getByText('Dual-key rotated secret for email_smtp.')).toBeInTheDocument(),
    );

    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'webhook' } });
    fireEvent.change(screen.getByLabelText('Provider Key'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('HTTPS Endpoint URL (SSRF-checked)'), {
      target: { value: 'https://hooks.example.org' },
    });
    fireEvent.change(screen.getByLabelText('New Secret Payload (write-only)'), {
      target: { value: 's3cr3t' },
    });
    fireEvent.submit(
      screen.getByRole('button', { name: 'Stage & Encrypt Integration' }).closest('form')!,
    );
    await waitFor(() =>
      expect(screen.getByText('Saved write-only integration envelope for webhook.')).toBeInTheDocument(),
    );

    // Integrations failure paths (Error + ProblemDetailError) + has_secret with null hint
    fireEvent.click(screen.getAllByRole('button', { name: 'Test Connection' })[0]!);
    await waitFor(() => expect(screen.getByText('Connection test failed')).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole('button', { name: 'Rotate Key' })[0]!);
    await waitFor(() => expect(screen.getByText('Key rotation failed')).toBeInTheDocument());
    fireEvent.submit(
      screen.getByRole('button', { name: 'Stage & Encrypt Integration' }).closest('form')!,
    );
    await waitFor(() => expect(screen.getByText('Failed to update integration')).toBeInTheDocument());

    (client.post as ReturnType<typeof vi.fn>).mockRejectedValue(makeProblem('Probe blocked'));
    (client.put as ReturnType<typeof vi.fn>).mockRejectedValueOnce(makeProblem('SSRF blocked'));
    (client.patch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('net'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Test Connection' })[0]!);
    await waitFor(() => expect(screen.getByText('Probe blocked')).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole('button', { name: 'Rotate Key' })[0]!);
    await waitFor(() => expect(screen.getByText('Probe blocked')).toBeInTheDocument());
    fireEvent.submit(
      screen.getByRole('button', { name: 'Stage & Encrypt Integration' }).closest('form')!,
    );
    await waitFor(() => expect(screen.getByText('SSRF blocked')).toBeInTheDocument());
    for (const btn of screen.getAllByRole('button', { name: 'Dismiss alert' })) {
      fireEvent.click(btn);
    }

    // Audit Logs & Usage tabs
    fireEvent.click(screen.getByRole('tab', { name: 'Audit Logs' }));
    expect(screen.getByText('SHA-256 Chain Verified')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Usage & Quotas' }));
    expect(screen.getByText('4 KB')).toBeInTheDocument();

    // Initial props branch with chain mismatch, null secret_hint, & all initial* props provided (skips fetch)
    rerender(
      <SettingsAndIntegrationsView
        key="settings-initial"
        client={client}
        orgId="org-1"
        initialConfigs={[]}
        initialIntegrations={[{ ...sampleIntg[0]!, secret_hint: null }]}
        initialAuditLogs={[]}
        initialChainValid={false}
        initialUsage={{
          active_members: 2,
          questions: 3,
          assessments: 4,
          exam_sessions: 5,
          storage_bytes: 2048,
        }}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Integration Secrets' }));
    expect(screen.getByText(/Write-only Secret: ••••/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Audit Logs' }));
    expect(screen.getByText('Chain Mismatch Detected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Usage & Quotas' }));
    expect(screen.getByText('2 KB')).toBeInTheDocument();
  });
});
