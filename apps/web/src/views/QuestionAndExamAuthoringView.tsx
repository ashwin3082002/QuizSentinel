import type {
  AssessmentEntity,
  AssessmentLifecycleState,
  Difficulty,
  NavigationMode,
  QuestionEntity,
  QuestionType,
  SebUnsupportedOsPolicy,
  SebValidationMode,
} from '@quizsentinel/contracts';
import { Alert, Badge, Button, Card, Input, Select, Tabs, ThemeProvider } from '@quizsentinel/ui';
import { Lock, Plus, Send } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiClient, ProblemDetailError, type ApiClient } from '../lib/api-client.js';

export interface QuestionAndExamAuthoringViewProps {
  readonly client?: ApiClient;
  readonly orgId: string;
}

const QUESTION_TYPE_OPTIONS = [
  { value: 'mcq_single', label: 'Multiple Choice (Single)' },
  { value: 'msq_multi', label: 'Multiple Select (MSQ)' },
  { value: 'true_false', label: 'True / False' },
  { value: 'short_answer', label: 'Short Answer' },
  { value: 'long_answer', label: 'Long Answer / Essay' },
  { value: 'coding', label: 'Coding Sandbox' },
] as const;

const DIFFICULTY_OPTIONS = [
  { value: 'easy', label: 'Easy' },
  { value: 'medium', label: 'Medium' },
  { value: 'hard', label: 'Hard' },
  { value: 'expert', label: 'Expert' },
] as const;

const NAV_MODE_OPTIONS = [
  { value: 'free', label: 'Free Navigation' },
  { value: 'sequential', label: 'Sequential (Forward-Only)' },
  { value: 'section_locked', label: 'Section-Locked' },
] as const;

const SEB_MODE_OPTIONS = [
  { value: 'dynamic_ck', label: 'Dynamic Config Key + JS API' },
  { value: 'static_ck_bek', label: 'Static CK + BEK Allowlist' },
] as const;

const UNSUPPORTED_OS_OPTIONS = [
  { value: 'BLOCK_STRICT', label: 'Block Strict (Recommended)' },
  { value: 'LAB_DEVICE_REQUIRED', label: 'Lab Device Required' },
  { value: 'FALLBACK_BROWSER_PROCTORED', label: 'Fallback Proctored Browser' },
] as const;

export function QuestionAndExamAuthoringView({
  client = apiClient,
  orgId,
}: QuestionAndExamAuthoringViewProps) {
  const [questions, setQuestions] = useState<readonly QuestionEntity[]>([]);
  const [assessments, setAssessments] = useState<readonly AssessmentEntity[]>([]);

  // Question editor state
  const [editingQuestionId, setEditingQuestionId] = useState<string | null>(null);
  const [titleSummary, setTitleSummary] = useState('');
  const [questionType, setQuestionType] = useState<QuestionType>('mcq_single');
  const [difficulty, setDifficulty] = useState<Difficulty>('medium');
  const [promptBody, setPromptBody] = useState('');
  const [optionAText, setOptionAText] = useState('Option A');
  const [optionBText, setOptionBText] = useState('Option B');

  // Assessment builder state
  const [selectedAssessmentId, setSelectedAssessmentId] = useState<string | null>(null);
  const [assessTitle, setAssessTitle] = useState('');
  const [durationSeconds, setDurationSeconds] = useState(3600);
  const [graceSeconds, setGraceSeconds] = useState(60);
  const [maxAttempts, setMaxAttempts] = useState(1);
  const [navigationMode, setNavigationMode] = useState<NavigationMode>('free');
  const [sebRequired, setSebRequired] = useState(true);
  const [sebMode, setSebMode] = useState<SebValidationMode>('dynamic_ck');
  const [unsupportedOsPolicy, setUnsupportedOsPolicy] =
    useState<SebUnsupportedOsPolicy>('BLOCK_STRICT');
  const [blindGrading, setBlindGrading] = useState(true);

  const [sectionTitle, setSectionTitle] = useState('Part A');
  const [pickRandomCount, setPickRandomCount] = useState('');
  const [lastSectionId, setLastSectionId] = useState('');
  const [assignCandidateId, setAssignCandidateId] = useState('');
  const [assignExtraSec, setAssignExtraSec] = useState(0);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  async function loadAll() {
    const [qRes, aRes] = await Promise.all([
      client.get<{ items: QuestionEntity[] }>(`/orgs/${orgId}/questions`),
      client.get<{ items: AssessmentEntity[] }>(`/orgs/${orgId}/assessments`),
    ]);
    setQuestions(qRes.data.items);
    setAssessments(aRes.data.items);
    if (aRes.data.items[0] && !selectedAssessmentId) {
      setSelectedAssessmentId(aRes.data.items[0].id);
    }
  }

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const [qRes, aRes] = await Promise.all([
          client.get<{ items: QuestionEntity[] }>(`/orgs/${orgId}/questions`),
          client.get<{ items: AssessmentEntity[] }>(`/orgs/${orgId}/assessments`),
        ]);
        if (!cancelled) {
          setQuestions(qRes.data.items);
          setAssessments(aRes.data.items);
          if (aRes.data.items[0]) {
            setSelectedAssessmentId(aRes.data.items[0].id);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ProblemDetailError ? err.detail : 'Failed to load authoring workspace');
        }
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [client, orgId]);

  async function handleSaveQuestion(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const options =
        questionType === 'mcq_single' || questionType === 'msq_multi'
          ? [
              { option_id: 'opt_a', label_html: optionAText },
              { option_id: 'opt_b', label_html: optionBText },
            ]
          : [];
      const payload = {
        primary_category_id: null,
        question_type: questionType,
        difficulty,
        title_summary: titleSummary,
        tag_slugs: [],
        prompt_body: promptBody,
        prompt_file_id: null,
        options,
        answer_key: options.length > 0 ? { correct_option_ids: ['opt_a'] } : null,
        coding_spec: null,
        grading_rubric: [],
      };
      if (editingQuestionId) {
        await client.patch(`/orgs/${orgId}/questions/${editingQuestionId}`, payload);
        setStatusMessage('Created new immutable QuestionVersion (vN+1).');
      } else {
        await client.post(`/orgs/${orgId}/questions`, payload);
        setStatusMessage('Question created with immutable QuestionVersion v1.');
      }
      await loadAll();
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to save question');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAssessment(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const payload = {
        title: assessTitle,
        description: '',
        duration_seconds: durationSeconds,
        grace_period_seconds: graceSeconds,
        max_attempts: maxAttempts,
        navigation_mode: navigationMode,
        seb_required: sebRequired,
        seb_validation_mode: sebMode,
        seb_config_template: sebRequired
          ? {
              allow_quit: false,
              unsupported_os_policy: unsupportedOsPolicy,
            }
          : null,
        blind_grading: blindGrading,
      };
      const res = selectedAssessmentId
        ? await client.patch<AssessmentEntity>(`/orgs/${orgId}/assessments/${selectedAssessmentId}`, payload)
        : await client.post<AssessmentEntity>(`/orgs/${orgId}/assessments`, payload);
      setSelectedAssessmentId(res.data.id);
      setStatusMessage(`Assessment "${res.data.title}" saved.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to save assessment');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddSection(event: FormEvent) {
    event.preventDefault();
    if (!selectedAssessmentId) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await client.post<{ id: string }>(
        `/orgs/${orgId}/assessments/${selectedAssessmentId}/sections`,
        {
          title: sectionTitle,
          sort_order: 0,
          section_duration_seconds: null,
          pick_random_count: pickRandomCount ? Number(pickRandomCount) : null,
          min_passing_percent: null,
        },
      );
      setLastSectionId(res.data.id);
      setStatusMessage(`Section "${sectionTitle}" added.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to add section');
    } finally {
      setBusy(false);
    }
  }

  async function handlePinFirstQuestion() {
    setBusy(true);
    setError(null);
    try {
      await client.put(
        `/orgs/${orgId}/assessments/${selectedAssessmentId}/sections/${lastSectionId}/items`,
        {
          items: [
            {
              question_id: questions[0]!.id,
              sort_order: 0,
              marks_override: 2,
              negative_marks_override: 0,
              msq_mode: 'all_or_nothing',
            },
          ],
        },
      );
      setStatusMessage('Pinned question version to section.');
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to pin question');
    } finally {
      setBusy(false);
    }
  }

  async function handlePublishAssessment() {
    setBusy(true);
    setError(null);
    try {
      await client.post<{ lifecycle_state: AssessmentLifecycleState }>(
        `/orgs/${orgId}/assessments/${selectedAssessmentId}/publish`,
      );
      setStatusMessage('Assessment published with pinned question versions locked.');
      await loadAll();
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Publish validation failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleAssignCandidate(event: FormEvent) {
    event.preventDefault();
    if (!selectedAssessmentId) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/assessments/${selectedAssessmentId}/assignments`, {
        candidate_user_ids: [assignCandidateId],
        extra_time_seconds: assignExtraSec,
        extra_time_percent: 0,
        max_attempts_override: null,
      });
      setAssignCandidateId('');
      setStatusMessage('Candidate assigned with accommodations.');
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to assign candidate');
    } finally {
      setBusy(false);
    }
  }

  const builderTabs = [
    {
      id: 'structure',
      label: 'Structure',
      content: (
        <div className="qs-builder-tab">
          <form onSubmit={handleAddSection} className="qs-form-row">
            <Input
              label="Section Title"
              required
              value={sectionTitle}
              onChange={(e) => setSectionTitle(e.target.value)}
            />
            <Input
              label="Random Pool Count (optional)"
              type="number"
              value={pickRandomCount}
              onChange={(e) => setPickRandomCount(e.target.value)}
            />
            <Button type="submit" disabled={!selectedAssessmentId || busy}>
              <Plus size={14} aria-hidden="true" /> Add Section
            </Button>
          </form>
          <div className="qs-builder-actions">
            <Button
              variant="secondary"
              disabled={!selectedAssessmentId || !lastSectionId || questions.length === 0 || busy}
              onClick={() => void handlePinFirstQuestion()}
            >
              Pin Question to Section
            </Button>
            <Button
              variant="primary"
              disabled={!selectedAssessmentId || busy}
              onClick={() => void handlePublishAssessment()}
            >
              <Send size={14} aria-hidden="true" /> Publish Assessment
            </Button>
          </div>
        </div>
      ),
    },
    {
      id: 'timing',
      label: 'Timing',
      content: (
        <div className="qs-form">
          <Input
            label="Duration (seconds)"
            type="number"
            value={durationSeconds}
            onChange={(e) => setDurationSeconds(Number(e.target.value))}
          />
          <Input
            label="Grace Period (seconds, 0-300)"
            type="number"
            value={graceSeconds}
            onChange={(e) => setGraceSeconds(Number(e.target.value))}
          />
          <Input
            label="Max Attempts"
            type="number"
            value={maxAttempts}
            onChange={(e) => setMaxAttempts(Number(e.target.value))}
          />
          <Select
            label="Navigation Mode"
            options={NAV_MODE_OPTIONS}
            value={navigationMode}
            onChange={(e) => setNavigationMode(e.target.value as NavigationMode)}
          />
        </div>
      ),
    },
    {
      id: 'security',
      label: 'Security & SEB',
      content: (
        <div className="qs-form">
          <label className="qs-checkbox">
            <input
              type="checkbox"
              checked={sebRequired}
              onChange={(e) => setSebRequired(e.target.checked)}
            />
            <span>Require Safe Exam Browser (SEB)</span>
          </label>
          <Select
            label="SEB Validation Mode"
            options={SEB_MODE_OPTIONS}
            value={sebMode}
            onChange={(e) => setSebMode(e.target.value as SebValidationMode)}
          />
          <Select
            label="Unsupported OS Policy (Linux/Android)"
            options={UNSUPPORTED_OS_OPTIONS}
            value={unsupportedOsPolicy}
            onChange={(e) => setUnsupportedOsPolicy(e.target.value as SebUnsupportedOsPolicy)}
          />
          <label className="qs-checkbox">
            <input
              type="checkbox"
              checked={blindGrading}
              onChange={(e) => setBlindGrading(e.target.checked)}
            />
            <span>Enforce Blinded Grading (GRAD-xxxx)</span>
          </label>
        </div>
      ),
    },
    {
      id: 'assignments',
      label: 'Assignments',
      content: (
        <form onSubmit={handleAssignCandidate} className="qs-form">
          <Input
            label="Candidate User ID (UUID)"
            required
            value={assignCandidateId}
            onChange={(e) => setAssignCandidateId(e.target.value)}
          />
          <Input
            label="Extra Time Accommodation (seconds)"
            type="number"
            value={assignExtraSec}
            onChange={(e) => setAssignExtraSec(Number(e.target.value))}
          />
          <Button type="submit" disabled={!selectedAssessmentId || busy}>
            Assign Candidate
          </Button>
        </form>
      ),
    },
  ];

  return (
    <div className="qs-authoring-view" data-testid="authoring-view">
      <header className="qs-section-header">
        <div>
          <h1>Question Bank &amp; Assessment Builder</h1>
          <p className="qs-field__hint">
            Questions create immutable QuestionVersions; assessments pin exact versions on publish.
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

      <div className="qs-split-grid">
        <Card
          title={editingQuestionId ? 'Edit Question (Creates vN+1)' : 'Create Question'}
          subtitle="Immutable QuestionVersion Notice: published exams remain pinned to prior versions."
        >
          <Alert tone="info">
            <Lock size={14} aria-hidden="true" /> Updating a question creates an immutable QuestionVersion vN+1.
          </Alert>
          <form onSubmit={handleSaveQuestion} className="qs-form">
            <Input
              label="Question Title Summary"
              required
              value={titleSummary}
              onChange={(e) => setTitleSummary(e.target.value)}
            />
            <div className="qs-form-row">
              <Select
                label="Question Type"
                options={QUESTION_TYPE_OPTIONS}
                value={questionType}
                onChange={(e) => setQuestionType(e.target.value as QuestionType)}
              />
              <Select
                label="Difficulty"
                options={DIFFICULTY_OPTIONS}
                value={difficulty}
                onChange={(e) => setDifficulty(e.target.value as Difficulty)}
              />
            </div>
            <Input
              label="Prompt Body"
              required
              value={promptBody}
              onChange={(e) => setPromptBody(e.target.value)}
            />
            {questionType === 'mcq_single' || questionType === 'msq_multi' ? (
              <div className="qs-form-row">
                <Input
                  label="Option A"
                  value={optionAText}
                  onChange={(e) => setOptionAText(e.target.value)}
                />
                <Input
                  label="Option B"
                  value={optionBText}
                  onChange={(e) => setOptionBText(e.target.value)}
                />
              </div>
            ) : null}
            <div className="qs-form-row">
              <Button type="submit" loading={busy}>
                Save Question Version
              </Button>
              {editingQuestionId ? (
                <Button variant="ghost" type="button" onClick={() => setEditingQuestionId(null)}>
                  New Question
                </Button>
              ) : null}
            </div>
          </form>

          <h3>Question Bank ({questions.length})</h3>
          <ul className="qs-question-list">
            {questions.map((q) => (
              <li key={q.id}>
                <span>
                  {q.title_summary} <Badge tone="neutral">v{q.latest_version_number}</Badge>
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setEditingQuestionId(q.id);
                    setTitleSummary(q.title_summary);
                    setQuestionType(q.question_type);
                    setDifficulty(q.difficulty);
                  }}
                >
                  Edit
                </Button>
              </li>
            ))}
          </ul>
        </Card>

        <Card title="Live Exam Focus Preview" subtitle="Exact candidate rendering (#FAF9F5 warm canvas)">
          <ThemeProvider theme="exam-focus">
            <div className="qs-focus-preview" data-testid="exam-focus-preview">
              <Badge tone="primary">{questionType}</Badge>
              <h4>{titleSummary || 'Question Preview'}</h4>
              <p>{promptBody || 'Enter a prompt body to preview Exam Focus typography.'}</p>
              {questionType === 'mcq_single' || questionType === 'msq_multi' ? (
                <ul>
                  <li>A) {optionAText}</li>
                  <li>B) {optionBText}</li>
                </ul>
              ) : null}
            </div>
          </ThemeProvider>
        </Card>
      </div>

      <Card
        title="Assessment Builder"
        subtitle={`Assessments in catalog: ${assessments.length}`}
      >
        <form onSubmit={handleSaveAssessment} className="qs-form">
          <div className="qs-form-row">
            <Input
              label="Assessment Title"
              required
              value={assessTitle}
              onChange={(e) => setAssessTitle(e.target.value)}
            />
            <Button type="submit" loading={busy}>
              Save Assessment Draft
            </Button>
            {selectedAssessmentId ? (
              <Button type="button" variant="ghost" onClick={() => setSelectedAssessmentId(null)}>
                New Draft
              </Button>
            ) : null}
          </div>
        </form>
        <Tabs items={builderTabs} variant="underline" ariaLabel="Assessment configuration tabs" />
      </Card>
    </div>
  );
}
