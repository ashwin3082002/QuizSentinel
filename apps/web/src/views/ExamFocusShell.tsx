import type {
  CandidateQuestionDTO,
  CodeRunRequestSchema,
  CodeRunResponseSchema,
  StartSessionResponse,
  SubmitSessionRequestSchema,
  SubmitSessionResponseSchema,
  SyncSessionRequest,
  SyncSessionResponseSchema,
} from '@quizsentinel/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  Modal,
  QuestionPalette,
  Select,
  SyncStatusPill,
  ThemeProvider,
  TimerPill,
  type QsTheme,
  type QuestionPaletteItem,
  type SyncStatus,
} from '@quizsentinel/ui';
import {
  Accessibility,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Flag,
  LogOut,
  Play,
  Send,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { z } from 'zod';
import {
  defaultOfflineExamStore,
  type OfflineAnswerDraft,
  type OfflineAnswerPayload,
  type OfflineExamStore,
  type OfflineSyncAnswerItem,
} from '../lib/offline-store.js';

export type SyncSessionResponse = z.infer<typeof SyncSessionResponseSchema>;
export type SubmitSessionRequest = z.infer<typeof SubmitSessionRequestSchema>;
export type SubmitSessionResponse = z.infer<typeof SubmitSessionResponseSchema>;
export type CodeRunRequest = z.infer<typeof CodeRunRequestSchema>;
export type CodeRunResponse = z.infer<typeof CodeRunResponseSchema>;

export class ExamSessionHttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ExamSessionHttpError';
    this.status = status;
  }
}

function getHttpErrorStatus(err: unknown): number | null {
  if (err instanceof ExamSessionHttpError) {
    return err.status;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof (err as { status: unknown }).status === 'number'
  ) {
    return (err as { status: number }).status;
  }
  return null;
}

export interface ExamFocusShellProps {
  readonly session: StartSessionResponse;
  readonly assessmentTitle: string;
  readonly sebVerified?: boolean;
  readonly offlineStore?: OfflineExamStore;
  readonly syncIntervalMs?: number;
  readonly clock?: () => number;
  readonly onSyncSession: (
    sessionId: string,
    payload: SyncSessionRequest,
  ) => Promise<SyncSessionResponse>;
  readonly onCompleteSection?: (sessionId: string, sectionId: string) => Promise<void>;
  readonly onRunCode?: (sessionId: string, payload: CodeRunRequest) => Promise<CodeRunResponse>;
  readonly onSubmitSession: (
    sessionId: string,
    payload: SubmitSessionRequest,
  ) => Promise<SubmitSessionResponse>;
  readonly onLogout?: () => Promise<void> | void;
  readonly onExitToPortal?: () => void;
}

interface OrderedQuestionEntry {
  readonly question: CandidateQuestionDTO;
  readonly sectionId: string;
  readonly sectionIndex: number;
  readonly globalNumber: number;
}

function isPayloadAnswered(payload: OfflineAnswerPayload | undefined): boolean {
  if (!payload) {
    return false;
  }
  if (payload.selected_option_ids && payload.selected_option_ids.length > 0) {
    return true;
  }
  if (payload.boolean_value !== undefined) {
    return true;
  }
  if (payload.text_response !== undefined && payload.text_response.trim().length > 0) {
    return true;
  }
  if (payload.code_source !== undefined && payload.code_source.trim().length > 0) {
    return true;
  }
  return false;
}

function formatTimeOfDay(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function ExamFocusShell({
  session,
  assessmentTitle,
  sebVerified = false,
  offlineStore = defaultOfflineExamStore,
  syncIntervalMs = 20000,
  clock = () => Date.now(),
  onSyncSession,
  onCompleteSection,
  onRunCode,
  onSubmitSession,
  onLogout,
  onExitToPortal,
}: ExamFocusShellProps) {
  const orderedQuestions = useMemo<OrderedQuestionEntry[]>(() => {
    const byId = new Map(session.questions.map((q) => [q.assessment_question_id, q]));
    const list: OrderedQuestionEntry[] = [];
    let num = 1;
    session.blueprint.sections.forEach((sec, secIdx) => {
      for (const qId of sec.assessment_question_ids) {
        const question = byId.get(qId);
        if (question) {
          list.push({
            question,
            sectionId: sec.section_id,
            sectionIndex: secIdx,
            globalNumber: num++,
          });
        }
      }
    });
    return list;
  }, [session.blueprint.sections, session.questions]);

  const [focusTheme, setFocusTheme] = useState<Extract<QsTheme, 'exam-focus' | 'exam-focus-dark'>>(
    'exam-focus',
  );
  const [accessibleFont, setAccessibleFont] = useState<boolean>(false);
  const [zoomPercent, setZoomPercent] = useState<100 | 115 | 130>(100);
  const [a11yOpen, setA11yOpen] = useState<boolean>(false);
  const [paletteVisible, setPaletteVisible] = useState<boolean>(true);

  const [currentIndex, setCurrentIndex] = useState<number>(0);
  const [lockedSections, setLockedSections] = useState<ReadonlySet<string>>(() => new Set());
  const [drafts, setDrafts] = useState<Record<string, OfflineAnswerDraft>>({});
  const [bufferedCount, setBufferedCount] = useState<number>(0);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('saved');
  const [lastSavedLabel, setLastSavedLabel] = useState<string>(() => formatTimeOfDay(clock()));

  const [deadlineMs, setDeadlineMs] = useState<number>(session.server_deadline_at_ms);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(() =>
    Math.max(0, Math.floor((session.server_deadline_at_ms - clock()) / 1000)),
  );
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);
  const [sessionExpiredError, setSessionExpiredError] = useState<string | null>(null);
  const [isPaused, setIsPaused] = useState<boolean>(false);

  const [codeRunOutput, setCodeRunOutput] = useState<Record<string, CodeRunResponse>>({});
  const [codeRunning, setCodeRunning] = useState<boolean>(false);
  const [confirmSubmitOpen, setConfirmSubmitOpen] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [receipt, setReceipt] = useState<SubmitSessionResponse | null>(null);
  const [copiedReceipt, setCopiedReceipt] = useState<boolean>(false);

  const clientSeqRef = useRef<number>(0);
  const questionStartMsRef = useRef<number>(clock());

  useEffect(() => {
    let active = true;
    const init = async () => {
      await offlineStore.initSessionKey(session.session_id, session.session_key_ram_only);
      const restored = await offlineStore.loadSessionState(session.session_id);
      if (active && restored !== null) {
        clientSeqRef.current = restored.clientSeq;
        setDrafts(restored.answers);
        setBufferedCount(restored.outbox.length);
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [offlineStore, session.session_id, session.session_key_ram_only]);

  useEffect(() => {
    const updateClock = () => {
      setRemainingSeconds(Math.max(0, Math.floor((deadlineMs - clock()) / 1000)));
    };
    updateClock();
    const timer = setInterval(updateClock, 1000);
    return () => clearInterval(timer);
  }, [deadlineMs, clock]);

  const flushSync = useCallback(async () => {
    if (receipt !== null || sessionExpiredError !== null) {
      return;
    }
    const state = await offlineStore.loadSessionState(session.session_id);
    const pendingAnswers: OfflineSyncAnswerItem[] = state
      ? Object.values(state.answers).map((a) => ({
          assessment_question_id: a.assessment_question_id,
          response_payload: a.response_payload,
          attachment_file_id: a.attachment_file_id,
          is_flagged_for_review: a.is_flagged_for_review,
          time_spent_ms: a.time_spent_ms,
        }))
      : Object.values(drafts).map((a) => ({
          assessment_question_id: a.assessment_question_id,
          response_payload: a.response_payload,
          attachment_file_id: a.attachment_file_id,
          is_flagged_for_review: a.is_flagged_for_review,
          time_spent_ms: a.time_spent_ms,
        }));

    const nextSeq = ++clientSeqRef.current;
    setSyncStatus('saving');
    try {
      const res = await onSyncSession(session.session_id, {
        client_seq: nextSeq,
        client_time_ms: clock(),
        answers: pendingAnswers,
        proctoring_events: [],
      });
      await offlineStore.markSynced(session.session_id, res.ack_seq);
      setDeadlineMs(res.server_deadline_at_ms);
      setBufferedCount(0);
      setSyncStatus('saved');
      setLastSavedLabel(formatTimeOfDay(res.server_now_ms));

      for (const cmd of res.pending_commands) {
        if (cmd.type === 'WARNING' && cmd.message) {
          setNoticeBanner(`Invigilator notice: ${cmd.message}`);
        } else if (cmd.type === 'PAUSE') {
          setIsPaused(true);
          setNoticeBanner(cmd.message ?? 'Session paused by invigilator.');
        } else if (cmd.type === 'RESUME') {
          setIsPaused(false);
          setNoticeBanner('Session resumed.');
        } else if (cmd.type === 'TIME_EXTENSION' && cmd.added_seconds) {
          setNoticeBanner(`+${Math.round(cmd.added_seconds / 60)} min time extension granted.`);
        } else if (cmd.type === 'FORCE_TERMINATE') {
          await offlineStore.purgeAllExamDrafts();
          setSessionExpiredError('Session terminated by invigilator.');
        }
      }
    } catch (err) {
      if (getHttpErrorStatus(err) === 410) {
        await offlineStore.purgeAllExamDrafts();
        setSessionExpiredError('Session deadline expired (410). Local encrypted drafts purged.');
        setSyncStatus('error');
        return;
      }
      setSyncStatus(bufferedCount > 0 ? 'offline-buffered' : 'reconnecting');
    }
  }, [
    bufferedCount,
    clock,
    drafts,
    offlineStore,
    onSyncSession,
    receipt,
    session.session_id,
    sessionExpiredError,
  ]);

  useEffect(() => {
    const timer = setInterval(() => {
      void flushSync();
    }, syncIntervalMs);
    return () => clearInterval(timer);
  }, [flushSync, syncIntervalMs]);

  const currentEntry = orderedQuestions[currentIndex] ?? null;

  const persistDraft = async (
    questionId: string,
    payload: OfflineAnswerPayload,
    flagged: boolean,
  ) => {
    const now = clock();
    const existing = drafts[questionId];
    const elapsed = Math.max(0, now - questionStartMsRef.current);
    questionStartMsRef.current = now;

    const nextItem: OfflineSyncAnswerItem = {
      assessment_question_id: questionId,
      response_payload: payload,
      attachment_file_id: existing?.attachment_file_id ?? null,
      is_flagged_for_review: flagged,
      time_spent_ms: (existing?.time_spent_ms ?? 0) + elapsed,
    };

    const optimistic: OfflineAnswerDraft = {
      ...nextItem,
      updated_at_ms: now,
    };
    setDrafts((prev) => ({ ...prev, [questionId]: optimistic }));

    const snap = await offlineStore.saveDraft(session.session_id, nextItem);
    clientSeqRef.current = Math.max(clientSeqRef.current, snap.clientSeq);
    setBufferedCount(snap.outbox.length);
    setSyncStatus('offline-buffered');
  };

  const handleSelectQuestionById = (questionId: string) => {
    const targetIdx = orderedQuestions.findIndex(
      (entry) => entry.question.assessment_question_id === questionId,
    );
    const targetEntry = orderedQuestions[targetIdx]!;
    if (session.navigation_mode === 'sequential' && targetIdx < currentIndex) {
      return;
    }
    if (
      session.navigation_mode === 'section_locked' &&
      lockedSections.has(targetEntry.sectionId)
    ) {
      return;
    }
    questionStartMsRef.current = clock();
    setCurrentIndex(targetIdx);
  };

  const handleCompleteCurrentSection = async (
    sectionId: string,
    completeSection: (sessionId: string, sectionId: string) => Promise<void>,
  ) => {
    await completeSection(session.session_id, sectionId);
    setLockedSections((prev) => new Set([...prev, sectionId]));
    const nextSectionIdx = orderedQuestions.findIndex(
      (entry, idx) => idx > currentIndex && entry.sectionId !== sectionId,
    );
    if (nextSectionIdx >= 0) {
      setCurrentIndex(nextSectionIdx);
    }
  };

  const handleRunCode = async (
    q: CandidateQuestionDTO,
    runCode: (sessionId: string, payload: CodeRunRequest) => Promise<CodeRunResponse>,
  ) => {
    const currentDraft = drafts[q.assessment_question_id];
    const language =
      currentDraft?.response_payload.code_language ?? q.allowed_languages?.[0] ?? 'javascript';
    const sourceCode =
      currentDraft?.response_payload.code_source ?? q.starter_code?.[language] ?? '';

    setCodeRunning(true);
    try {
      const result = await runCode(session.session_id, {
        assessment_question_id: q.assessment_question_id,
        language,
        source_code: sourceCode,
      });
      setCodeRunOutput((prev) => ({ ...prev, [q.assessment_question_id]: result }));
    } finally {
      setCodeRunning(false);
    }
  };

  const handleConfirmSubmit = async () => {
    setSubmitting(true);
    try {
      const finalAnswers: OfflineSyncAnswerItem[] = Object.values(drafts).map((a) => ({
        assessment_question_id: a.assessment_question_id,
        response_payload: a.response_payload,
        attachment_file_id: a.attachment_file_id,
        is_flagged_for_review: a.is_flagged_for_review,
        time_spent_ms: a.time_spent_ms,
      }));
      const res = await onSubmitSession(session.session_id, {
        final_client_seq: clientSeqRef.current,
        answers: finalAnswers,
      });
      await offlineStore.purgeAllExamDrafts();
      setConfirmSubmitOpen(false);
      setReceipt(res);
    } catch (err) {
      if (getHttpErrorStatus(err) === 410) {
        await offlineStore.purgeAllExamDrafts();
        setSessionExpiredError('Session expired before submission (410). Drafts purged.');
        setConfirmSubmitOpen(false);
      } else {
        setNoticeBanner(err instanceof Error ? err.message : 'Submission failed; please retry.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogoutClick = async () => {
    await offlineStore.purgeAllExamDrafts();
    if (onLogout) {
      await onLogout();
    }
  };

  const paletteItems = useMemo<QuestionPaletteItem[]>(
    () =>
      orderedQuestions.map((entry, idx) => {
        const qId = entry.question.assessment_question_id;
        const draft = drafts[qId];
        const status: QuestionPaletteItem['status'] =
          idx === currentIndex
            ? 'current'
            : draft?.is_flagged_for_review
              ? 'flagged'
              : isPayloadAnswered(draft?.response_payload)
                ? 'answered'
                : 'unvisited';
        return {
          id: qId,
          number: entry.globalNumber,
          status,
        };
      }),
    [orderedQuestions, drafts, currentIndex],
  );

  const answeredCount = orderedQuestions.filter((entry) =>
    isPayloadAnswered(drafts[entry.question.assessment_question_id]?.response_payload),
  ).length;
  const flaggedCount = orderedQuestions.filter(
    (entry) => drafts[entry.question.assessment_question_id]?.is_flagged_for_review,
  ).length;
  const unansweredCount = orderedQuestions.length - answeredCount;
  const progressPct =
    orderedQuestions.length > 0 ? Math.round((answeredCount / orderedQuestions.length) * 100) : 0;

  if (receipt !== null) {
    return (
      <ThemeProvider theme={focusTheme} className="min-h-screen p-6">
        <main className="mx-auto flex max-w-2xl flex-col gap-6 py-8">
          <Card
            title="Submission Receipt"
            subtitle="Your exam responses have been submitted and local encrypted drafts purged."
          >
            <dl className="grid grid-cols-1 gap-3 text-sm">
              <div>
                <dt className="font-semibold">Assessment</dt>
                <dd>{assessmentTitle}</dd>
              </div>
              <div>
                <dt className="font-semibold">Submission ID</dt>
                <dd className="font-mono">{receipt.submission_id}</dd>
              </div>
              <div>
                <dt className="font-semibold">Status</dt>
                <dd>
                  <Badge tone="success">{receipt.status}</Badge>
                </dd>
              </div>
              <div>
                <dt className="font-semibold">Submitted At (UTC)</dt>
                <dd>{new Date(receipt.submitted_at_ms).toUTCString()}</dd>
              </div>
              <div>
                <dt className="font-semibold">SHA-256 Receipt Digest</dt>
                <dd className="break-all rounded border border-[var(--qs-border-default)] bg-[var(--qs-bg-surface-subtle)] p-2 font-mono text-xs">
                  {receipt.receipt_sha256}
                </dd>
              </div>
            </dl>
            <div className="mt-5 flex flex-wrap gap-3">
              <Button
                variant="secondary"
                size="exam"
                onClick={() => {
                  void navigator.clipboard?.writeText(receipt.receipt_sha256);
                  setCopiedReceipt(true);
                }}
              >
                {copiedReceipt ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                {copiedReceipt ? 'Receipt Copied' : 'Copy SHA-256 Receipt'}
              </Button>
              {onExitToPortal ? (
                <Button variant="primary" size="exam" onClick={onExitToPortal}>
                  Return to Portal
                </Button>
              ) : null}
            </div>
          </Card>
        </main>
      </ThemeProvider>
    );
  }

  const q = currentEntry?.question ?? null;
  const activeDraft = q ? drafts[q.assessment_question_id] : undefined;
  const activePayload = activeDraft?.response_payload ?? {};
  const isFlagged = activeDraft?.is_flagged_for_review ?? false;
  const activeRunResult = q ? codeRunOutput[q.assessment_question_id] : undefined;

  return (
    <ThemeProvider theme={focusTheme} className="min-h-screen">
      <div
        className="flex min-h-screen flex-col"
        style={{
          fontFamily: accessibleFont ? 'var(--qs-font-accessible)' : 'var(--qs-font-sans)',
          fontSize: `${zoomPercent}%`,
        }}
      >
        <header className="border-b border-[var(--qs-border-default)] bg-[var(--qs-bg-surface)] px-4 py-3">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold">{assessmentTitle}</h1>
                <Badge tone="neutral">
                  Section {(currentEntry?.sectionIndex ?? 0) + 1}/{session.blueprint.sections.length}
                </Badge>
                {sebVerified ? <Badge tone="success">SEB: Verified</Badge> : null}
              </div>
              <div
                className="flex items-center gap-2 text-xs text-[var(--qs-text-secondary)]"
                aria-label={`Progress ${progressPct}%`}
              >
                <progress max={100} value={progressPct} className="h-2 w-32" />
                <span>{progressPct}% answered</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <SyncStatusPill
                status={syncStatus}
                lastSavedLabel={lastSavedLabel}
                bufferedCount={bufferedCount}
              />
              <TimerPill remainingSeconds={remainingSeconds} />
              <Button
                variant="ghost"
                size="exam"
                aria-expanded={a11yOpen}
                onClick={() => setA11yOpen((prev) => !prev)}
              >
                <Accessibility size={16} aria-hidden="true" />
                A11y
              </Button>
              {onLogout ? (
                <Button variant="ghost" size="exam" onClick={handleLogoutClick}>
                  <LogOut size={16} aria-hidden="true" />
                  Logout
                </Button>
              ) : null}
            </div>
          </div>

          {a11yOpen ? (
            <div
              className="mx-auto mt-3 flex max-w-6xl flex-wrap items-center gap-4 border-t border-[var(--qs-border-default)] pt-3 text-sm"
              aria-label="Accessibility display controls"
            >
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  setFocusTheme((t) => (t === 'exam-focus' ? 'exam-focus-dark' : 'exam-focus'))
                }
              >
                Theme: {focusTheme === 'exam-focus' ? 'Calm Alabaster' : 'Calm Dark'}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                aria-pressed={accessibleFont}
                onClick={() => setAccessibleFont((v) => !v)}
              >
                Font: {accessibleFont ? 'Atkinson Hyperlegible' : 'Inter'}
              </Button>
              <div className="flex items-center gap-1">
                <span>Zoom:</span>
                {([100, 115, 130] as const).map((lvl) => (
                  <Button
                    key={lvl}
                    variant={zoomPercent === lvl ? 'primary' : 'secondary'}
                    size="sm"
                    onClick={() => setZoomPercent(lvl)}
                  >
                    {lvl}%
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </header>

        <div className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 p-4">
          {sessionExpiredError ? (
            <Alert tone="error" title="Session Expired">
              {sessionExpiredError}
            </Alert>
          ) : null}

          {noticeBanner ? (
            <Alert tone="warning" title="Notice" onDismiss={() => setNoticeBanner(null)}>
              {noticeBanner}
            </Alert>
          ) : null}

          {isPaused ? (
            <Alert tone="warning" title="Session Paused">
              Your exam session has been paused by the invigilator. Editing is temporarily locked.
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1fr_280px]">
            <main aria-label="Active exam question">
              {q && currentEntry ? (
                <Card
                  title={`Question ${currentEntry.globalNumber} of ${orderedQuestions.length}`}
                  subtitle={`${q.marks} Points${q.negative_marks > 0 ? ` (-${q.negative_marks} negative)` : ''}`}
                  actions={
                    <Button
                      variant={isFlagged ? 'primary' : 'secondary'}
                      size="exam"
                      aria-pressed={isFlagged}
                      disabled={isPaused}
                      onClick={() =>
                        void persistDraft(q.assessment_question_id, activePayload, !isFlagged)
                      }
                    >
                      <Flag size={16} aria-hidden="true" />
                      {isFlagged ? 'Flagged' : 'Flag'}
                    </Button>
                  }
                >
                  <div
                    className="mb-6"
                    style={{
                      maxWidth: 'var(--qs-measure-exam)',
                      fontSize: 'var(--qs-text-exam)',
                      lineHeight: 'var(--qs-leading-exam)',
                    }}
                  >
                    <p>{q.prompt_body}</p>
                  </div>

                  {q.question_type === 'mcq_single' ? (
                    <fieldset className="flex flex-col gap-2" disabled={isPaused}>
                      <legend className="sr-only">Select one option</legend>
                      {q.options.map((opt) => {
                        const checked = activePayload.selected_option_ids?.[0] === opt.option_id;
                        return (
                          <label
                            key={opt.option_id}
                            className="qs-exam-target flex cursor-pointer items-center gap-3 rounded-lg border border-[var(--qs-border-strong)] bg-[var(--qs-bg-surface)] px-4 py-2"
                          >
                            <input
                              type="radio"
                              name={`q-${q.assessment_question_id}`}
                              checked={checked}
                              onChange={() =>
                                void persistDraft(
                                  q.assessment_question_id,
                                  { selected_option_ids: [opt.option_id] },
                                  isFlagged,
                                )
                              }
                            />
                            <span>{opt.label_html}</span>
                          </label>
                        );
                      })}
                    </fieldset>
                  ) : null}

                  {q.question_type === 'msq_multi' ? (
                    <fieldset className="flex flex-col gap-2" disabled={isPaused}>
                      <legend className="sr-only">Select all applicable options</legend>
                      {q.options.map((opt) => {
                        const selectedList = activePayload.selected_option_ids ?? [];
                        const checked = selectedList.includes(opt.option_id);
                        return (
                          <label
                            key={opt.option_id}
                            className="qs-exam-target flex cursor-pointer items-center gap-3 rounded-lg border border-[var(--qs-border-strong)] bg-[var(--qs-bg-surface)] px-4 py-2"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                const next = checked
                                  ? selectedList.filter((id) => id !== opt.option_id)
                                  : [...selectedList, opt.option_id];
                                void persistDraft(
                                  q.assessment_question_id,
                                  { selected_option_ids: next },
                                  isFlagged,
                                );
                              }}
                            />
                            <span>{opt.label_html}</span>
                          </label>
                        );
                      })}
                    </fieldset>
                  ) : null}

                  {q.question_type === 'true_false' ? (
                    <fieldset className="flex flex-col gap-2" disabled={isPaused}>
                      <legend className="sr-only">True or False</legend>
                      {([true, false] as const).map((boolVal) => (
                        <label
                          key={String(boolVal)}
                          className="qs-exam-target flex cursor-pointer items-center gap-3 rounded-lg border border-[var(--qs-border-strong)] bg-[var(--qs-bg-surface)] px-4 py-2"
                        >
                          <input
                            type="radio"
                            name={`tf-${q.assessment_question_id}`}
                            checked={activePayload.boolean_value === boolVal}
                            onChange={() =>
                              void persistDraft(
                                q.assessment_question_id,
                                { boolean_value: boolVal },
                                isFlagged,
                              )
                            }
                          />
                          <span>{boolVal ? 'True' : 'False'}</span>
                        </label>
                      ))}
                    </fieldset>
                  ) : null}

                  {q.question_type === 'short_answer' ? (
                    <div className="qs-field">
                      <label htmlFor={`short-${q.assessment_question_id}`} className="qs-field__label">
                        Short Answer Response
                      </label>
                      <input
                        id={`short-${q.assessment_question_id}`}
                        type="text"
                        className="qs-input qs-exam-target"
                        disabled={isPaused}
                        value={activePayload.text_response ?? ''}
                        onChange={(e) =>
                          void persistDraft(
                            q.assessment_question_id,
                            { text_response: e.target.value },
                            isFlagged,
                          )
                        }
                      />
                    </div>
                  ) : null}

                  {q.question_type === 'long_answer' || q.question_type === 'file_upload' ? (
                    <div className="qs-field">
                      <label htmlFor={`long-${q.assessment_question_id}`} className="qs-field__label">
                        Written Response
                      </label>
                      <textarea
                        id={`long-${q.assessment_question_id}`}
                        rows={7}
                        className="qs-input"
                        disabled={isPaused}
                        value={activePayload.text_response ?? ''}
                        onChange={(e) =>
                          void persistDraft(
                            q.assessment_question_id,
                            { text_response: e.target.value },
                            isFlagged,
                          )
                        }
                      />
                    </div>
                  ) : null}

                  {q.question_type === 'coding' ? (
                    <div className="flex flex-col gap-3">
                      <Select
                        label="Programming Language"
                        disabled={isPaused}
                        value={
                          activePayload.code_language ?? q.allowed_languages?.[0] ?? 'javascript'
                        }
                        options={(q.allowed_languages ?? ['javascript']).map((lang) => ({
                          value: lang,
                          label: lang,
                        }))}
                        onChange={(e) => {
                          const lang = e.target.value;
                          const starter = q.starter_code?.[lang] ?? '';
                          void persistDraft(
                            q.assessment_question_id,
                            {
                              code_language: lang,
                              code_source: activePayload.code_source ?? starter,
                            },
                            isFlagged,
                          );
                        }}
                      />
                      <div className="qs-field">
                        <label
                          htmlFor={`code-${q.assessment_question_id}`}
                          className="qs-field__label"
                        >
                          Source Code
                        </label>
                        <textarea
                          id={`code-${q.assessment_question_id}`}
                          rows={10}
                          className="qs-input font-mono"
                          style={{ fontVariantLigatures: 'none' }}
                          disabled={isPaused}
                          value={
                            activePayload.code_source ??
                            q.starter_code?.[
                              activePayload.code_language ?? q.allowed_languages?.[0] ?? 'javascript'
                            ] ??
                            ''
                          }
                          onChange={(e) =>
                            void persistDraft(
                              q.assessment_question_id,
                              {
                                code_language:
                                  activePayload.code_language ??
                                  q.allowed_languages?.[0] ??
                                  'javascript',
                                code_source: e.target.value,
                              },
                              isFlagged,
                            )
                          }
                        />
                      </div>
                      {onRunCode ? (
                        <div className="flex flex-wrap items-center gap-3">
                          <Button
                            variant="secondary"
                            size="exam"
                            loading={codeRunning}
                            disabled={isPaused}
                            onClick={() => handleRunCode(q, onRunCode)}
                          >
                            <Play size={16} aria-hidden="true" />
                            Run Sample Tests
                          </Button>
                          {activeRunResult ? (
                            <span className="font-mono text-xs">
                              Status: {activeRunResult.status}
                              {activeRunResult.stdout ? ` | stdout: ${activeRunResult.stdout}` : ''}
                              {activeRunResult.stderr ? ` | stderr: ${activeRunResult.stderr}` : ''}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </Card>
              ) : null}
            </main>

            <aside aria-label="Question palette panel">
              <Card
                title="Questions"
                actions={
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setPaletteVisible((v) => !v)}
                  >
                    {paletteVisible ? 'Hide' : 'Show'}
                  </Button>
                }
              >
                {paletteVisible ? (
                  <QuestionPalette
                    items={paletteItems}
                    onSelect={handleSelectQuestionById}
                  />
                ) : null}
              </Card>
            </aside>
          </div>
        </div>

        <footer className="border-t border-[var(--qs-border-default)] bg-[var(--qs-bg-surface)] px-4 py-3">
          <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {session.navigation_mode !== 'sequential' ? (
                <Button
                  variant="secondary"
                  size="exam"
                  disabled={
                    currentIndex <= 0 ||
                    isPaused ||
                    (session.navigation_mode === 'section_locked' &&
                      lockedSections.has(orderedQuestions[currentIndex - 1]!.sectionId))
                  }
                  onClick={() => setCurrentIndex((idx) => Math.max(0, idx - 1))}
                >
                  <ChevronLeft size={16} aria-hidden="true" />
                  Previous
                </Button>
              ) : null}
              {q ? (
                <Button
                  variant="ghost"
                  size="exam"
                  disabled={isPaused}
                  onClick={() => void persistDraft(q.assessment_question_id, {}, isFlagged)}
                >
                  Clear Response
                </Button>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {session.navigation_mode === 'section_locked' &&
              onCompleteSection &&
              currentEntry &&
              currentEntry.sectionIndex < session.blueprint.sections.length - 1 ? (
                <Button
                  variant="secondary"
                  size="exam"
                  disabled={isPaused}
                  onClick={() =>
                    handleCompleteCurrentSection(currentEntry.sectionId, onCompleteSection)
                  }
                >
                  Complete Section
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="exam"
                disabled={currentIndex >= orderedQuestions.length - 1 || isPaused}
                onClick={() => {
                  void flushSync();
                  setCurrentIndex((idx) => Math.min(orderedQuestions.length - 1, idx + 1));
                }}
              >
                Save &amp; Next
                <ChevronRight size={16} aria-hidden="true" />
              </Button>
              <Button
                variant="primary"
                size="exam"
                disabled={sessionExpiredError !== null}
                onClick={() => setConfirmSubmitOpen(true)}
              >
                <Send size={16} aria-hidden="true" />
                Submit Exam
              </Button>
            </div>
          </div>
        </footer>

        <Modal
          open={confirmSubmitOpen}
          onClose={() => setConfirmSubmitOpen(false)}
          title="Confirm Exam Submission"
          description="Once submitted, you cannot edit your responses and local encrypted drafts will be purged."
          footer={
            <>
              <Button
                variant="secondary"
                size="exam"
                onClick={() => setConfirmSubmitOpen(false)}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                size="exam"
                loading={submitting}
                onClick={handleConfirmSubmit}
              >
                Confirm &amp; Submit
              </Button>
            </>
          }
        >
          <ul className="flex flex-col gap-2 text-sm">
            <li>
              <strong>Answered:</strong> {answeredCount} of {orderedQuestions.length}
            </li>
            <li>
              <strong>Unanswered:</strong> {unansweredCount}
            </li>
            <li>
              <strong>Flagged for Review:</strong> {flaggedCount}
            </li>
          </ul>
        </Modal>
      </div>
    </ThemeProvider>
  );
}
