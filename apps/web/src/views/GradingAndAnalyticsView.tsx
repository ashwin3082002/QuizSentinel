import type { ResultEntity } from '@quizsentinel/contracts';
import { Alert, Badge, Button, Card, Input, Select, Tabs } from '@quizsentinel/ui';
import { useEffect, useState, type FormEvent } from 'react';
import { apiClient, ProblemDetailError, type ApiClient } from '../lib/api-client.js';

export interface BlindedGradingTask {
  readonly task_id: string;
  readonly result_id: string;
  readonly submission_id: string;
  readonly candidate_label: string;
  readonly pending_items: readonly {
    readonly assessment_question_id: string;
    readonly awarded_marks: number;
    readonly max_marks: number;
    readonly requires_manual_grading: boolean;
  }[];
  readonly raw_score: number;
  readonly max_possible_score: number;
}

export interface ItemAnalysisSummaryView {
  readonly assessment_id: string;
  readonly sample_size: number;
  readonly insufficient_sample: boolean;
  readonly cronbach_alpha: number | null;
  readonly items: readonly {
    readonly assessment_question_id: string;
    readonly difficulty_index: number;
    readonly difficulty_flag: 'too_hard' | 'too_easy' | 'ok';
    readonly kelley_discrimination: number;
    readonly discrimination_flag: 'low_discrimination' | 'ok';
    readonly point_biserial: number;
    readonly correlation_flag: 'low_correlation' | 'ok';
  }[];
}

export interface ProctoringAppealView {
  readonly id: string;
  readonly result_id: string;
  readonly reason: string;
  readonly status: 'pending_review' | 'resolved';
  readonly verdict?: 'cleared' | 'flagged_confirmed' | 'invalidated';
}

export interface GradingAndAnalyticsViewProps {
  readonly client?: ApiClient;
  readonly orgId: string;
  readonly assessmentId: string;
  readonly candidateResultId?: string;
  readonly initialTasks?: readonly BlindedGradingTask[];
  readonly initialAnalysis?: ItemAnalysisSummaryView;
  readonly initialAppeals?: readonly ProctoringAppealView[];
  readonly initialCandidateResult?: ResultEntity;
}

const APPEAL_VERDICT_OPTIONS = [
  { value: 'cleared', label: 'Cleared (Restore Full Standing)' },
  { value: 'flagged_confirmed', label: 'Flagged Confirmed' },
  { value: 'invalidated', label: 'Invalidated (Post-Appeal Review)' },
] as const;

export function GradingAndAnalyticsView({
  client = apiClient,
  orgId,
  assessmentId,
  candidateResultId,
  initialTasks,
  initialAnalysis,
  initialAppeals = [],
  initialCandidateResult,
}: GradingAndAnalyticsViewProps) {
  const [tasks, setTasks] = useState<readonly BlindedGradingTask[]>(initialTasks ?? []);
  const [analysis, setAnalysis] = useState<ItemAnalysisSummaryView | null>(initialAnalysis ?? null);
  const [appeals] = useState<readonly ProctoringAppealView[]>(initialAppeals);
  const [candidateResult, setCandidateResult] = useState<ResultEntity | null>(
    initialCandidateResult ?? null,
  );

  const [activeTaskId, setActiveTaskId] = useState<string>(initialTasks?.[0]?.task_id ?? '');
  const [awardedMarks, setAwardedMarks] = useState(0);
  const [graderComment, setGraderComment] = useState('');
  const [overrideReason, setOverrideReason] = useState('');

  const [appealIdInput, setAppealIdInput] = useState(initialAppeals[0]?.id ?? '');
  const [appealVerdict, setAppealVerdict] = useState<'cleared' | 'flagged_confirmed' | 'invalidated'>(
    'cleared',
  );
  const [resolutionNotes, setResolutionNotes] = useState('');
  const [candidateAppealReason, setCandidateAppealReason] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    if (initialTasks && initialAnalysis) {
      return;
    }
    let cancelled = false;
    async function load() {
      try {
        const [tRes, aRes] = await Promise.all([
          client.get<{ items: BlindedGradingTask[] }>(
            `/orgs/${orgId}/assessments/${assessmentId}/grading/tasks`,
          ),
          client.get<ItemAnalysisSummaryView>(
            `/orgs/${orgId}/assessments/${assessmentId}/item-analysis`,
          ),
        ]);
        if (!cancelled) {
          setTasks(tRes.data.items);
          setAnalysis(aRes.data);
          if (tRes.data.items[0]) {
            setActiveTaskId(tRes.data.items[0].task_id);
          }
        }
        if (candidateResultId && !initialCandidateResult) {
          const rRes = await client.get<ResultEntity>(`/candidate/results/${candidateResultId}`);
          if (!cancelled) {
            setCandidateResult(rRes.data);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ProblemDetailError ? err.detail : 'Failed to load grading workspace');
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [
    client,
    orgId,
    assessmentId,
    candidateResultId,
    initialTasks,
    initialAnalysis,
    initialCandidateResult,
  ]);

  const currentTask = tasks.find((t) => t.task_id === activeTaskId) ?? tasks[0] ?? null;
  const activeQuestion = currentTask?.pending_items[0] ?? null;

  async function handleSubmitScore(event: FormEvent) {
    event.preventDefault();
    const task = currentTask!;
    const question = activeQuestion!;
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/orgs/${orgId}/assessments/${assessmentId}/grading/tasks/${task.task_id}/score`,
        {
          assessment_question_id: question.assessment_question_id,
          awarded_marks: awardedMarks,
          ...(graderComment ? { comment: graderComment } : {}),
        },
      );
      setStatusMessage(`Saved blinded score for ${task.candidate_label}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to score submission');
    } finally {
      setBusy(false);
    }
  }

  async function handleOverrideScore() {
    const task = currentTask!;
    const question = activeQuestion!;
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/assessments/${assessmentId}/grading/override`, {
        submission_id: task.submission_id,
        assessment_question_id: question.assessment_question_id,
        new_awarded_marks: awardedMarks,
        reason: overrideReason,
      });
      setStatusMessage(`Audited score override applied to ${task.candidate_label}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Score override rejected');
    } finally {
      setBusy(false);
    }
  }

  async function handlePublishResults() {
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/assessments/${assessmentId}/results/publish`, {
        publish_all: true,
      });
      setStatusMessage('Published assessment results.');
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to publish results');
    } finally {
      setBusy(false);
    }
  }

  async function handleResolveAppeal(appealId: string) {
    setBusy(true);
    setError(null);
    try {
      await client.patch(`/orgs/${orgId}/appeals/${appealId}`, {
        verdict: appealVerdict,
        resolution_notes: resolutionNotes,
      });
      setStatusMessage(`Appeal ${appealId} adjudicated as ${appealVerdict}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to resolve appeal');
    } finally {
      setBusy(false);
    }
  }

  async function handleSubmitCandidateAppeal(event: FormEvent) {
    event.preventDefault();
    const result = candidateResult!;
    setBusy(true);
    setError(null);
    try {
      await client.post(`/candidate/results/${result.id}/appeals`, {
        reason: candidateAppealReason,
        supporting_file_ids: [],
      });
      setCandidateAppealReason('');
      setStatusMessage('Appeal submitted for human review.');
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to submit appeal');
    } finally {
      setBusy(false);
    }
  }

  const tabs = [
    {
      id: 'grading',
      label: 'Blinded Grading',
      content: (
        <div className="qs-split-grid">
          <Card
            title="Blinded Queue (GRAD-xxxx)"
            actions={
              <Button size="sm" variant="primary" onClick={() => void handlePublishResults()}>
                Publish All Results
              </Button>
            }
          >
            {tasks.length === 0 ? (
              <Alert tone="info">No submissions awaiting manual grading.</Alert>
            ) : (
              <ul className="qs-queue-list">
                {tasks.map((task) => (
                  <li key={task.task_id}>
                    <Button
                      size="sm"
                      variant={task.task_id === currentTask?.task_id ? 'primary' : 'secondary'}
                      onClick={() => setActiveTaskId(task.task_id)}
                    >
                      {task.candidate_label}
                    </Button>
                    <span>
                      {task.raw_score}/{task.max_possible_score} · {task.pending_items.length} pending
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title={currentTask ? `Scoring: ${currentTask.candidate_label}` : 'Select a task'}>
            {currentTask && activeQuestion ? (
              <form onSubmit={handleSubmitScore} className="qs-form">
                <p>Question: {activeQuestion.assessment_question_id}</p>
                <Input
                  label={`Awarded Marks (Max ${activeQuestion.max_marks})`}
                  type="number"
                  step="0.5"
                  value={awardedMarks}
                  onChange={(e) => setAwardedMarks(Number(e.target.value))}
                />
                <Input
                  label="Grader Comment"
                  value={graderComment}
                  onChange={(e) => setGraderComment(e.target.value)}
                />
                <Input
                  label="Override Reason (required for audited overrides)"
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                />
                <div className="qs-form-row">
                  <Button type="submit" loading={busy}>
                    Save Score
                  </Button>
                  <Button type="button" variant="secondary" loading={busy} onClick={() => void handleOverrideScore()}>
                    Apply Audited Override
                  </Button>
                </div>
              </form>
            ) : (
              <Alert tone="info">Select a blinded response with pending items from the queue.</Alert>
            )}
          </Card>
        </div>
      ),
    },
    {
      id: 'psychometrics',
      label: 'Item Analysis',
      content: analysis ? (
        <Card
          title="Psychometric Item Analysis"
          subtitle={`Sample size: n=${analysis.sample_size} · Cronbach α: ${
            analysis.cronbach_alpha !== null ? analysis.cronbach_alpha : 'Insufficient Sample (n < 10)'
          }`}
        >
          {analysis.insufficient_sample ? (
            <Alert tone="warning">
              Sample size is below 10 candidates; Cronbach alpha is suppressed for statistical validity.
            </Alert>
          ) : null}
          <table className="qs-table" aria-label="Item psychometric metrics">
            <thead>
              <tr>
                <th scope="col">Question ID</th>
                <th scope="col">Difficulty (p)</th>
                <th scope="col">Discrimination (D)</th>
                <th scope="col">Point-Biserial (r)</th>
              </tr>
            </thead>
            <tbody>
              {analysis.items.map((item) => (
                <tr key={item.assessment_question_id}>
                  <td>{item.assessment_question_id}</td>
                  <td>
                    {item.difficulty_index} <Badge tone={item.difficulty_flag === 'ok' ? 'success' : 'warning'}>{item.difficulty_flag}</Badge>
                  </td>
                  <td>
                    {item.kelley_discrimination} <Badge tone={item.discrimination_flag === 'ok' ? 'success' : 'warning'}>{item.discrimination_flag}</Badge>
                  </td>
                  <td>
                    {item.point_biserial} <Badge tone={item.correlation_flag === 'ok' ? 'success' : 'warning'}>{item.correlation_flag}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ) : (
        <Alert tone="info">Item analysis metrics unavailable.</Alert>
      ),
    },
    {
      id: 'appeals',
      label: 'Appeals',
      content: (
        <Card title="Proctoring & Integrity Appeals" subtitle="7-day candidate appeal adjudication">
          <div className="qs-form">
            <Input
              label="Appeal ID"
              value={appealIdInput}
              onChange={(e) => setAppealIdInput(e.target.value)}
            />
            <Select
              label="Adjudication Verdict"
              options={APPEAL_VERDICT_OPTIONS}
              value={appealVerdict}
              onChange={(e) =>
                setAppealVerdict(e.target.value as 'cleared' | 'flagged_confirmed' | 'invalidated')
              }
            />
            <Input
              label="Resolution Notes"
              value={resolutionNotes}
              onChange={(e) => setResolutionNotes(e.target.value)}
            />
            <Button
              size="sm"
              disabled={!appealIdInput || busy}
              onClick={() => void handleResolveAppeal(appealIdInput)}
            >
              Resolve Appeal
            </Button>
          </div>
          {appeals.map((appeal) => (
            <Card
              key={appeal.id}
              title={`Appeal ${appeal.id}`}
              subtitle={`Result: ${appeal.result_id} · Status: ${appeal.status}`}
              actions={
                <Button size="sm" onClick={() => void handleResolveAppeal(appeal.id)}>
                  Resolve This Appeal
                </Button>
              }
            >
              <p>{appeal.reason}</p>
            </Card>
          ))}
        </Card>
      ),
    },
    {
      id: 'candidate-results',
      label: 'Candidate Results',
      content: candidateResult ? (
        <Card
          title="Published Scorecard"
          subtitle={`Score: ${candidateResult.raw_score} / ${candidateResult.max_possible_score} (${candidateResult.percentage}%)`}
        >
          <div className="qs-summary-strip">
            <Badge tone={candidateResult.passed ? 'success' : 'error'}>
              {candidateResult.passed ? 'Passed' : 'Not Passed'}
            </Badge>
            <Badge tone="info">Integrity: {candidateResult.integrity_verdict}</Badge>
          </div>
          <form onSubmit={handleSubmitCandidateAppeal} className="qs-form">
            <Input
              label="Appeal Reason (min 10 characters)"
              minLength={10}
              required
              value={candidateAppealReason}
              onChange={(e) => setCandidateAppealReason(e.target.value)}
            />
            <Button type="submit" loading={busy}>
              Submit Proctoring Appeal
            </Button>
          </form>
        </Card>
      ) : (
        <Alert tone="info">No published candidate result selected.</Alert>
      ),
    },
  ];

  return (
    <div className="qs-grading-view" data-testid="grading-analytics-view">
      <header className="qs-section-header">
        <div>
          <h1>Results, Blinded Grading &amp; Psychometrics</h1>
          <p className="qs-field__hint">
            Blinded GRAD-xxxx anonymization, item analysis (p, D, α), and 7-day appeal workflow.
          </p>
        </div>
      </header>

      {error ? (
        <Alert tone="error" onDismiss={() => setError(null)}>
          {error}
        </Alert>
      ) : null}

      {statusMessage ? (
        <Alert tone="success" onDismiss={() => setStatusMessage(null)}>
          {statusMessage}
        </Alert>
      ) : null}

      <Tabs items={tabs} variant="underline" ariaLabel="Grading and analytics sections" />
    </div>
  );
}
