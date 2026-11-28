import '@testing-library/jest-dom/vitest';
import type { StartSessionResponse } from '@quizsentinel/contracts';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOfflineExamStore } from '../../apps/web/src/lib/offline-store.js';
import type { SebWindowLike } from '../../apps/web/src/lib/seb-bridge.js';
import {
  CandidatePreflightView,
  type CandidatePreflightAssessment,
} from '../../apps/web/src/views/CandidatePreflightView.js';
import {
  ExamFocusShell,
  ExamSessionHttpError,
} from '../../apps/web/src/views/ExamFocusShell.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const baseAssessment: CandidatePreflightAssessment = {
  assessment_id: '01957d10-1000-7000-8000-000000000010',
  title: 'CS101 Midterm',
  description: 'Closed book exam.',
  duration_seconds: 3600,
  extra_time_seconds: 600,
  extra_time_percent: 25,
  navigation_mode: 'free',
  passing_score_percent: 60,
  seb_required: true,
  seb_validation_mode: 'dynamic_ck',
  unsupported_os_policy: 'BLOCK_STRICT',
  proctoring_enabled: true,
  webcam_required: true,
  proctoring_retention_days: 30,
  requires_access_code: true,
  scheduled_start_at_ms: 1000,
  scheduled_end_at_ms: 5000,
};

function makeWin(overrides: Partial<SebWindowLike> = {}): SebWindowLike {
  return {
    location: { href: 'https://exam.example.org/seb-entry?ticket=t1&nonce=n1' },
    history: { replaceState: vi.fn() },
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)',
      maxTouchPoints: 0,
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({
          getTracks: () => [{ stop: vi.fn() }],
        })),
      },
    },
    ...overrides,
  };
}

describe('CandidatePreflightView.tsx', () => {
  it('handles schedule windows, OS blocking/fallback, camera checks, SEB launch & errors', async () => {
    const onBack = vi.fn();
    const onStartSession = vi.fn(async () => {});
    const onRequestSebLaunch = vi.fn(async () => ({
      config_token: 'tok-1',
      sebs_uri: 'sebs://exam.example.org/api/v1/seb/configs/tok-1.seb',
      download_url: '/api/v1/seb/configs/tok-1.seb',
      expires_at_ms: 999999,
    }));

    // Before window & Linux BLOCK_STRICT
    const linuxWin = makeWin({
      navigator: { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
    });
    const { rerender } = render(
      <CandidatePreflightView
        assessment={baseAssessment}
        onBack={onBack}
        onRequestSebLaunch={onRequestSebLaunch}
        onStartSession={onStartSession}
        win={linuxWin}
        indexedDb={null}
        nowMs={500}
      />,
    );
    expect(screen.getByText('Assessment Not Yet Open')).toBeInTheDocument();
    expect(screen.getByText('SEB Unsupported on This OS')).toBeInTheDocument();
    expect(screen.getByText('Unsupported / Blocked')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to Exams' }));
    expect(onBack).toHaveBeenCalledTimes(1);

    // After window & Linux FALLBACK_BROWSER_PROCTORED + sequential mode + camera failures
    rerender(
      <CandidatePreflightView
        assessment={{
          ...baseAssessment,
          description: '',
          extra_time_seconds: 0,
          extra_time_percent: 0,
          navigation_mode: 'sequential',
          unsupported_os_policy: 'FALLBACK_BROWSER_PROCTORED',
          scheduled_start_at_ms: null,
          scheduled_end_at_ms: 4000,
        }}
        onStartSession={onStartSession}
        win={linuxWin}
        indexedDb={null}
        nowMs={6000}
      />,
    );
    expect(screen.getByText('Assessment Window Closed')).toBeInTheDocument();
    expect(screen.getByText('Browser Proctored Fallback Active')).toBeInTheDocument();

    // Consent + camera unavailable -> error
    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Test Camera' }));
    await waitFor(() => {
      expect(screen.getByText('Camera API is unavailable in this browser.')).toBeInTheDocument();
    });

    // Camera rejects with Error, then non-Error, then succeeds
    const camRejectWin = makeWin({
      navigator: {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0)',
        mediaDevices: {
          getUserMedia: vi
            .fn()
            .mockRejectedValueOnce(new Error('Permission denied'))
            .mockRejectedValueOnce('raw failure')
            .mockResolvedValueOnce({ getTracks: () => [{ stop: vi.fn() }] }),
        },
      },
    });
    rerender(
      <CandidatePreflightView
        assessment={{ ...baseAssessment, navigation_mode: 'section_locked' }}
        onRequestSebLaunch={onRequestSebLaunch}
        onStartSession={onStartSession}
        win={camRejectWin}
        nowMs={3000}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Re-run Check' }));
    fireEvent.click(screen.getByRole('button', { name: 'Test Camera' }));
    await waitFor(() => expect(screen.getByText('Permission denied')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Test Camera' }));
    await waitFor(() => expect(screen.getByText('Camera permission denied')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Test Camera' }));
    await waitFor(() => expect(screen.getByText('Camera Verified')).toBeInTheDocument());

    // SEB launch generation error then success
    onRequestSebLaunch.mockRejectedValueOnce(new Error('Launch failed')).mockRejectedValueOnce('str');
    fireEvent.click(screen.getByRole('button', { name: 'Generate SEB Launch Package' }));
    await waitFor(() => expect(screen.getByText('Launch failed')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    fireEvent.click(screen.getByRole('button', { name: 'Generate SEB Launch Package' }));
    await waitFor(() => expect(screen.getByText('Preflight Error')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Generate SEB Launch Package' }));
    await waitFor(() => expect(screen.getByText('Launch via sebs://')).toBeInTheDocument());
    expect(screen.getByText('Download .seb Config')).toBeInTheDocument();
  });

  it('verifies SEB entry inside SEB and starts exam with or without access code & proctoring', async () => {
    const onVerifySebEntry = vi.fn(async () => {});
    const onStartSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('Bad access code'))
      .mockRejectedValueOnce('raw err')
      .mockResolvedValueOnce(undefined);

    const sebWin = makeWin({
      SafeExamBrowser: {
        security: {
          updateKeys: (cb) => cb('ck-1', 'bek-1'),
        },
      },
    });

    const { rerender } = render(
      <CandidatePreflightView
        assessment={{
          ...baseAssessment,
          proctoring_enabled: false,
          webcam_required: false,
        }}
        onVerifySebEntry={onVerifySebEntry}
        onStartSession={onStartSession}
        win={sebWin}
        nowMs={3000}
      />,
    );

    expect(screen.getByText('Detected (SEB Client)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Exam Access Code'), { target: { value: 'SECRET' } });

    fireEvent.click(screen.getByRole('button', { name: 'Start Exam' }));
    await waitFor(() => expect(screen.getByText('Bad access code')).toBeInTheDocument());
    expect(onVerifySebEntry).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Start Exam' }));
    await waitFor(() => expect(screen.getByText('Unable to start exam session')).toBeInTheDocument());

    // Inside SEB without ticket/nonce in URL -> skips onVerifySebEntry; no access code
    const sebNoTicketWin = makeWin({
      location: { href: 'https://exam.example.org/seb-entry' },
      SafeExamBrowser: { version: '3.7.0', security: { updateKeys: (cb) => cb('ck', 'bek') } },
    });
    rerender(
      <CandidatePreflightView
        assessment={{
          ...baseAssessment,
          proctoring_enabled: false,
          webcam_required: false,
          requires_access_code: false,
        }}
        onVerifySebEntry={onVerifySebEntry}
        onStartSession={onStartSession}
        win={sebNoTicketWin}
        nowMs={3000}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Start Exam' }));
    await waitFor(() => expect(onStartSession).toHaveBeenCalledTimes(3));
    expect(onVerifySebEntry).toHaveBeenCalledTimes(2);

    // Non-SEB assessment without WebCrypto, plus win omitted + indexedDb present + missing onRequestSebLaunch
    const uaSpy = vi
      .spyOn(globalThis.navigator, 'userAgent', 'get')
      .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)');
    rerender(
      <CandidatePreflightView
        assessment={{
          ...baseAssessment,
          seb_required: true,
          proctoring_enabled: true,
          webcam_required: true,
        }}
        onStartSession={onStartSession}
        indexedDb={{} as IDBFactory}
        nowMs={3000}
      />,
    );
    expect(screen.getByText('IndexedDB (qs_exam_runtime_v1) + AES-GCM Ready')).toBeInTheDocument();
    // win omitted -> globalThis.navigator.mediaDevices (undefined in jsdom)
    fireEvent.click(screen.getByRole('button', { name: 'Test Camera' }));
    await waitFor(() =>
      expect(screen.getByText('Camera API is unavailable in this browser.')).toBeInTheDocument(),
    );
    // onRequestSebLaunch omitted -> safe no-op
    fireEvent.click(screen.getByRole('button', { name: 'Generate SEB Launch Package' }));
    uaSpy.mockRestore();

    const originalCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, 'crypto', {
      value: { ...originalCrypto, subtle: undefined },
      configurable: true,
    });
    try {
      rerender(
        <CandidatePreflightView
          assessment={{
            ...baseAssessment,
            seb_required: false,
            proctoring_enabled: true,
            webcam_required: false,
          }}
          onStartSession={onStartSession}
          nowMs={3000}
        />,
      );
      expect(screen.getByText('WebCrypto Unavailable')).toBeInTheDocument();
    } finally {
      Object.defineProperty(globalThis, 'crypto', {
        value: originalCrypto,
        configurable: true,
      });
    }
  });
});

function buildSampleSession(navigationMode: 'free' | 'sequential' | 'section_locked' = 'free'): StartSessionResponse {
  return {
    session_id: '01957d10-2000-7000-8000-000000000001',
    attempt_number: 1,
    navigation_mode: navigationMode,
    started_at_ms: 1_000_000,
    server_deadline_at_ms: 1_600_000,
    grace_period_seconds: 60,
    session_key_ram_only: 'ram-secret-012345678901234567890123',
    blueprint: {
      sections: [
        {
          section_id: 'sec-1',
          assessment_question_ids: ['aq-1', 'aq-2', 'aq-3', 'aq-4', 'aq-missing'],
          option_orders: {},
        },
        {
          section_id: 'sec-2',
          assessment_question_ids: ['aq-5', 'aq-6'],
          option_orders: {},
        },
      ],
    },
    questions: [
      {
        assessment_question_id: 'aq-1',
        question_version_id: 'qv-1',
        question_type: 'mcq_single',
        prompt_body: 'Pick HTTP 409',
        prompt_file_id: null,
        marks: 2,
        negative_marks: 0.5,
        options: [
          { option_id: 'o1', label_html: '400' },
          { option_id: 'o2', label_html: '409' },
        ],
      },
      {
        assessment_question_id: 'aq-2',
        question_version_id: 'qv-2',
        question_type: 'msq_multi',
        prompt_body: 'Select primes',
        prompt_file_id: null,
        marks: 4,
        negative_marks: 0,
        options: [
          { option_id: 'p2', label_html: '2' },
          { option_id: 'p3', label_html: '3' },
        ],
      },
      {
        assessment_question_id: 'aq-3',
        question_version_id: 'qv-3',
        question_type: 'true_false',
        prompt_body: 'Sky is blue',
        prompt_file_id: null,
        marks: 1,
        negative_marks: 0,
        options: [],
      },
      {
        assessment_question_id: 'aq-4',
        question_version_id: 'qv-4',
        question_type: 'short_answer',
        prompt_body: 'Name port',
        prompt_file_id: null,
        marks: 2,
        negative_marks: 0,
        options: [],
      },
      {
        assessment_question_id: 'aq-5',
        question_version_id: 'qv-5',
        question_type: 'long_answer',
        prompt_body: 'Explain TLS',
        prompt_file_id: null,
        marks: 5,
        negative_marks: 0,
        options: [],
      },
      {
        assessment_question_id: 'aq-6',
        question_version_id: 'qv-6',
        question_type: 'coding',
        prompt_body: 'Write add()',
        prompt_file_id: null,
        marks: 10,
        negative_marks: 0,
        options: [],
        allowed_languages: ['javascript', 'python'],
        starter_code: { javascript: 'function add() {}', python: 'def add(): pass' },
      },
    ],
  };
}

describe('ExamFocusShell.tsx', () => {
  it('renders all 6 question types, a11y controls, code runner, offline store restore, and receipt', async () => {
    let now = 1_000_000;
    const store = createOfflineExamStore({ indexedDb: null, clock: () => now });
    const session = buildSampleSession('free');
    await store.initSessionKey(session.session_id, session.session_key_ram_only);
    await store.saveDraft(session.session_id, {
      assessment_question_id: 'aq-1',
      response_payload: { selected_option_ids: ['o2'] },
      attachment_file_id: null,
      is_flagged_for_review: false,
      time_spent_ms: 100,
    });

    const onSyncSession = vi.fn(async (_id, payload) => ({
      ack_seq: payload.client_seq,
      server_now_ms: now,
      server_deadline_at_ms: 1_660_000,
      status: 'IN_PROGRESS' as const,
      pending_commands: [
        { command_id: 'c1', type: 'WARNING' as const, message: 'Eyes on screen', issued_at_ms: now },
        { command_id: 'c2', type: 'PAUSE' as const, issued_at_ms: now },
        { command_id: 'c3', type: 'RESUME' as const, issued_at_ms: now },
        { command_id: 'c4', type: 'TIME_EXTENSION' as const, added_seconds: 120, issued_at_ms: now },
      ],
    }));

    const onRunCode = vi.fn(async () => ({
      run_id: 'run-1',
      status: 'completed' as const,
      stdout: 'ok',
      stderr: 'warn',
      duration_ms: 12,
    }));

    const onSubmitSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('Transient submit error'))
      .mockRejectedValueOnce('raw submit error')
      .mockResolvedValueOnce({
        submission_id: 'sub-1',
        status: 'submitted_pending_grading' as const,
        submitted_at_ms: 1_100_000,
        receipt_sha256: 'a'.repeat(64),
      });

    const onLogout = vi.fn();
    const onExitToPortal = vi.fn();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    render(
      <ExamFocusShell
        session={session}
        assessmentTitle="CS101 Midterm"
        sebVerified
        offlineStore={store}
        syncIntervalMs={60000}
        clock={() => now}
        onSyncSession={onSyncSession}
        onRunCode={onRunCode}
        onSubmitSession={onSubmitSession}
        onLogout={onLogout}
        onExitToPortal={onExitToPortal}
      />,
    );

    await waitFor(() => expect(screen.getByRole('radio', { name: '409' })).toBeChecked());
    expect(screen.getByText('SEB: Verified')).toBeInTheDocument();

    // A11y panel toggles
    fireEvent.click(screen.getByRole('button', { name: /A11y/ }));
    fireEvent.click(screen.getByRole('button', { name: /Theme: Calm Alabaster/ }));
    expect(screen.getByRole('button', { name: /Theme: Calm Dark/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Theme: Calm Dark/ }));
    expect(screen.getByRole('button', { name: /Theme: Calm Alabaster/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Font: Inter/ }));
    expect(screen.getByRole('button', { name: /Font: Atkinson Hyperlegible/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '115%' }));

    // Flag & unflag
    fireEvent.click(screen.getByRole('button', { name: 'Flag' }));
    expect(screen.getByRole('button', { name: 'Flagged' })).toBeInTheDocument();

    // MCQ select + Clear Response
    fireEvent.click(screen.getByRole('radio', { name: '400' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear Response' }));

    // Navigate Save & Next through MSQ, TF, Short, Long, Coding
    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Dismiss alert' })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    // MSQ check + uncheck
    fireEvent.click(screen.getByRole('checkbox', { name: '2' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '3' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '2' }));

    // Previous & palette navigation + hide/show palette
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByRole('navigation', { name: 'Question navigation' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show' }));

    // Jump to Q3 (TF)
    fireEvent.click(screen.getByRole('button', { name: /Question 3,/ }));
    fireEvent.click(screen.getByRole('radio', { name: 'True' }));

    // Q4 (short_answer)
    fireEvent.click(screen.getByRole('button', { name: /Question 4,/ }));
    fireEvent.change(screen.getByLabelText('Short Answer Response'), { target: { value: '443' } });

    // Q5 (long_answer)
    fireEvent.click(screen.getByRole('button', { name: /Question 5,/ }));
    fireEvent.change(screen.getByLabelText('Written Response'), { target: { value: 'TLS handshake' } });

    // Q6 (coding)
    fireEvent.click(screen.getByRole('button', { name: /Question 6,/ }));
    fireEvent.change(screen.getByLabelText('Programming Language'), { target: { value: 'python' } });
    fireEvent.change(screen.getByLabelText('Source Code'), { target: { value: 'def add(a,b): return a+b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run Sample Tests' }));
    await waitFor(() => expect(screen.getByText(/Status: completed/)).toBeInTheDocument());

    // Logout purges drafts
    fireEvent.click(screen.getByRole('button', { name: 'Logout' }));
    await waitFor(() => expect(onLogout).toHaveBeenCalledTimes(1));

    // Submit modal open/cancel, then submit error twice, then success receipt
    fireEvent.click(screen.getByRole('button', { name: 'Submit Exam' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Submit Exam' }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Submit/ }));
    await waitFor(() => expect(screen.getByText('Transient submit error')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Confirm & Submit/ }));
    await waitFor(() => expect(screen.getByText('Submission failed; please retry.')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Confirm & Submit/ }));
    await waitFor(() => expect(screen.getByText('Submission Receipt')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Copy SHA-256 Receipt' }));
    expect(writeText).toHaveBeenCalledWith('a'.repeat(64));
    expect(screen.getByRole('button', { name: 'Receipt Copied' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Return to Portal' }));
    expect(onExitToPortal).toHaveBeenCalledTimes(1);
  });

  it('enforces sequential and section_locked navigation, PAUSE/FORCE_TERMINATE, and 410 expiry', async () => {
    const seqSession = buildSampleSession('sequential');
    const onSyncSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce('err')
      .mockRejectedValueOnce({ status: '500' });
    const onSubmitSession = vi.fn().mockRejectedValueOnce(new ExamSessionHttpError(410, 'Expired'));

    const { rerender } = render(
      <ExamFocusShell
        session={seqSession}
        assessmentTitle="Seq Exam"
        offlineStore={createOfflineExamStore({ indexedDb: null })}
        syncIntervalMs={60000}
        onSyncSession={onSyncSession}
        onSubmitSession={onSubmitSession}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Previous' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Question 2,/ }));
    // Backward click in sequential mode is ignored
    fireEvent.click(screen.getByRole('button', { name: /Question 1,/ }));
    expect(screen.getByText('Question 2 of 6')).toBeInTheDocument();

    // First sync error (bufferedCount = 0 -> Reconnecting)
    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() => expect(screen.getByText('Reconnecting')).toBeInTheDocument());

    // Save draft then sync errors ({ status: 500 }, 'err', { status: '500' }) -> Offline Buffered, then 410 via submit
    fireEvent.click(screen.getByRole('radio', { name: 'True' }));
    await waitFor(() => expect(screen.getByText('Offline Buffered (1)')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() => expect(onSyncSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('Offline Buffered (1)')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() => expect(onSyncSession).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByText('Offline Buffered (1)')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() => expect(onSyncSession).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(screen.getByText('Offline Buffered (1)')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Submit Exam' }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Submit/ }));
    await waitFor(() =>
      expect(screen.getByText('Session expired before submission (410). Drafts purged.')).toBeInTheDocument(),
    );

    // section_locked + PAUSE + interval sync + 410 on sync
    vi.useFakeTimers();
    const lockedSession = buildSampleSession('section_locked');
    const onCompleteSection = vi.fn(async () => {});
    const onSyncLocked = vi
      .fn()
      .mockResolvedValueOnce({
        ack_seq: 1,
        server_now_ms: 1_000_000,
        server_deadline_at_ms: 1_600_000,
        status: 'PAUSED',
        pending_commands: [{ command_id: 'p1', type: 'PAUSE', issued_at_ms: 1_000_000 }],
      })
      .mockResolvedValueOnce({
        ack_seq: 2,
        server_now_ms: 1_000_000,
        server_deadline_at_ms: 1_600_000,
        status: 'FORCE_TERMINATED',
        pending_commands: [{ command_id: 'f1', type: 'FORCE_TERMINATE', issued_at_ms: 1_000_000 }],
      });

    rerender(
      <ExamFocusShell
        key="locked-exam"
        session={lockedSession}
        assessmentTitle="Locked Exam"
        offlineStore={createOfflineExamStore({ indexedDb: null })}
        syncIntervalMs={1000}
        onSyncSession={onSyncLocked}
        onCompleteSection={onCompleteSection}
        onSubmitSession={onSubmitSession}
      />,
    );

    // Complete section 1 moves to section 2 (Q5) and locks section 1
    fireEvent.click(screen.getByRole('button', { name: 'Complete Section' }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onCompleteSection).toHaveBeenCalledWith(lockedSession.session_id, 'sec-1');
    expect(screen.getByText('Question 5 of 6')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();

    // Clicking locked section question in palette is ignored
    fireEvent.click(screen.getByRole('button', { name: /Question 1,/ }));
    expect(screen.getByText('Question 5 of 6')).toBeInTheDocument();

    // Trigger interval sync -> PAUSE, then FORCE_TERMINATE
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(screen.getByText('Session Paused')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100);
    });
    expect(screen.getByText('Session terminated by invigilator.')).toBeInTheDocument();
  });

  it('handles 410 during sync, empty blueprint questions, and coding fallback defaults', async () => {
    vi.useFakeTimers();
    const emptySession: StartSessionResponse = {
      ...buildSampleSession('free'),
      blueprint: { sections: [{ section_id: 's1', assessment_question_ids: [], option_orders: {} }] },
      questions: [],
    };
    const onSync410 = vi.fn().mockRejectedValueOnce(new ExamSessionHttpError(410, 'Gone'));
    const { rerender } = render(
      <ExamFocusShell
        session={emptySession}
        assessmentTitle="Empty Exam"
        offlineStore={createOfflineExamStore({ indexedDb: null })}
        syncIntervalMs={500}
        onSyncSession={onSync410}
        onSubmitSession={vi.fn()}
      />,
    );
    expect(screen.getByText('0% answered')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.getByText(/Session deadline expired \(410\)/)).toBeInTheDocument();

    // Subsequent timer tick skips sync once sessionExpiredError is set
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(onSync410).toHaveBeenCalledTimes(1);

    // Coding question without allowed_languages (with starter_code: {}) and coding question with allowed_languages/starter_code
    vi.useRealTimers();
    cleanup();
    const codingSession: StartSessionResponse = {
      ...buildSampleSession('free'),
      blueprint: {
        sections: [
          { section_id: 's1', assessment_question_ids: ['aq-c', 'aq-c2', 'aq-c3', 'aq-c4'], option_orders: {} },
        ],
      },
      questions: [
        {
          assessment_question_id: 'aq-c',
          question_version_id: 'qv-c',
          question_type: 'coding',
          prompt_body: 'Code',
          prompt_file_id: null,
          marks: 5,
          negative_marks: 0,
          options: [],
          starter_code: {},
        },
        {
          assessment_question_id: 'aq-c2',
          question_version_id: 'qv-c2',
          question_type: 'coding',
          prompt_body: 'Code Python',
          prompt_file_id: null,
          marks: 5,
          negative_marks: 0,
          options: [],
          allowed_languages: ['python'],
          starter_code: { python: 'def f(): pass' },
        },
        {
          assessment_question_id: 'aq-c3',
          question_version_id: 'qv-c3',
          question_type: 'coding',
          prompt_body: 'Code No Starter',
          prompt_file_id: null,
          marks: 5,
          negative_marks: 0,
          options: [],
          allowed_languages: ['go', 'rust'],
        },
        {
          assessment_question_id: 'aq-c4',
          question_version_id: 'qv-c4',
          question_type: 'coding',
          prompt_body: 'Code Partial Starter',
          prompt_file_id: null,
          marks: 5,
          negative_marks: 0,
          options: [],
          allowed_languages: ['go', 'rust'],
          starter_code: { go: 'package main' },
        },
      ],
    };
    const onRunMinimal = vi.fn(async () => ({
      run_id: 'run-2',
      status: 'failed' as const,
      stdout: '',
      stderr: '',
      duration_ms: 5,
    }));
    render(
      <ExamFocusShell
        session={codingSession}
        assessmentTitle="Coding"
        offlineStore={createOfflineExamStore({ indexedDb: null })}
        onSyncSession={vi.fn()}
        onRunCode={onRunMinimal}
        onSubmitSession={vi.fn()}
      />,
    );
    // Run Code and edit Source Code BEFORE touching language selector to hit 'javascript' & '' fallbacks
    fireEvent.click(screen.getByRole('button', { name: 'Run Sample Tests' }));
    await waitFor(() => expect(screen.getByText('Status: failed')).toBeInTheDocument());
    expect(onRunMinimal).toHaveBeenCalledWith(codingSession.session_id, {
      assessment_question_id: 'aq-c',
      language: 'javascript',
      source_code: '',
    });
    fireEvent.change(screen.getByLabelText('Source Code'), { target: { value: 'return 1;' } });

    // Switch to aq-c2 (allowed_languages: ['python'], starter_code: { python: 'def f(): pass' })
    fireEvent.click(screen.getByRole('button', { name: /Question 2,/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Run Sample Tests' }));
    await waitFor(() =>
      expect(onRunMinimal).toHaveBeenCalledWith(codingSession.session_id, {
        assessment_question_id: 'aq-c2',
        language: 'python',
        source_code: 'def f(): pass',
      }),
    );
    fireEvent.change(screen.getByLabelText('Source Code'), { target: { value: 'def f(): return 1' } });

    // Switch to aq-c3 (starter_code undefined) and change language -> '' fallback
    fireEvent.click(screen.getByRole('button', { name: /Question 3,/ }));
    fireEvent.change(screen.getByLabelText('Programming Language'), { target: { value: 'rust' } });
    fireEvent.change(screen.getByLabelText('Source Code'), { target: { value: 'fn main() {}' } });
    fireEvent.change(screen.getByLabelText('Programming Language'), { target: { value: 'go' } });

    // Switch to aq-c4 (starter_code omits 'rust') and change language -> '' fallback
    fireEvent.click(screen.getByRole('button', { name: /Question 4,/ }));
    fireEvent.change(screen.getByLabelText('Programming Language'), { target: { value: 'rust' } });

    // file_upload + drafts fallback when loadSessionState returns null + Escape modal + command variants
    const baseStore = createOfflineExamStore({ indexedDb: null });
    const nullLoadStore = {
      ...baseStore,
      loadSessionState: vi.fn(async () => null),
    };
    const multiSession: StartSessionResponse = {
      ...buildSampleSession('section_locked'),
      blueprint: {
        sections: [
          { section_id: 'sec-a', assessment_question_ids: ['aq-fu', 'aq-code-min', 'aq-last'], option_orders: {} },
          { section_id: 'sec-b', assessment_question_ids: [], option_orders: {} },
        ],
      },
      questions: [
        {
          assessment_question_id: 'aq-fu',
          question_version_id: 'qv-fu',
          question_type: 'file_upload',
          prompt_body: 'Upload or write notes',
          prompt_file_id: null,
          marks: 3,
          negative_marks: 0,
          options: [],
        },
        {
          assessment_question_id: 'aq-code-min',
          question_version_id: 'qv-cm',
          question_type: 'coding',
          prompt_body: 'Code minimal',
          prompt_file_id: null,
          marks: 5,
          negative_marks: 0,
          options: [],
        },
        {
          assessment_question_id: 'aq-last',
          question_version_id: 'qv-last',
          question_type: 'true_false',
          prompt_body: 'Last',
          prompt_file_id: null,
          marks: 1,
          negative_marks: 0,
          options: [],
        },
      ],
    };
    const onSyncVariants = vi
      .fn()
      .mockResolvedValueOnce({
        ack_seq: 1,
        server_now_ms: 1_000_000,
        server_deadline_at_ms: 1_600_000,
        status: 'IN_PROGRESS' as const,
        pending_commands: [
          { command_id: 'w1', type: 'WARNING' as const, issued_at_ms: 1_000_000 },
          { command_id: 't1', type: 'TIME_EXTENSION' as const, issued_at_ms: 1_000_000 },
        ],
      })
      .mockResolvedValueOnce({
        ack_seq: 2,
        server_now_ms: 1_000_000,
        server_deadline_at_ms: 1_600_000,
        status: 'PAUSED' as const,
        pending_commands: [
          { command_id: 'p1', type: 'PAUSE' as const, message: 'Hold on', issued_at_ms: 1_000_000 },
        ],
      });
    const onCompleteOnlySec = vi.fn(async () => {});
    const onSubmitOk = vi.fn(async () => ({
      submission_id: 'sub-2',
      status: 'graded' as const,
      submitted_at_ms: 1_100_000,
      receipt_sha256: 'b'.repeat(64),
    }));

    cleanup();
    render(
      <ExamFocusShell
        key="variants-exam"
        session={multiSession}
        assessmentTitle="Variants Exam"
        offlineStore={nullLoadStore}
        syncIntervalMs={60000}
        onSyncSession={onSyncVariants}
        onCompleteSection={onCompleteOnlySec}
        onSubmitSession={onSubmitOk}
      />,
    );

    fireEvent.change(screen.getByLabelText('Written Response'), { target: { value: 'essay notes' } });
    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() => expect(onSyncVariants).toHaveBeenCalledTimes(1));

    // Coding without onRunCode and with starter_code undefined
    fireEvent.change(screen.getByLabelText('Source Code'), { target: { value: 'console.log(1)' } });
    expect(screen.queryByRole('button', { name: 'Run Sample Tests' })).not.toBeInTheDocument();

    // Complete section when next section has no questions -> stays on current index
    fireEvent.click(screen.getByRole('button', { name: 'Complete Section' }));
    await waitFor(() => expect(onCompleteOnlySec).toHaveBeenCalled());

    // Open modal and close via Escape, then submit without onExitToPortal
    fireEvent.click(screen.getByRole('button', { name: 'Submit Exam' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Trigger second sync -> PAUSE with custom message 'Hold on'
    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() => expect(screen.getByText('Hold on')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Submit Exam' }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Submit/ }));
    await waitFor(() => expect(screen.getByText('Submission Receipt')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Return to Portal' })).not.toBeInTheDocument();
  });

  it('skips sync timer ticks once submission receipt is set', async () => {
    vi.useFakeTimers();
    const onSyncSession = vi.fn();
    const onSubmitSession = vi.fn(async () => ({
      submission_id: 'sub-timer',
      status: 'submitted_pending_grading' as const,
      submitted_at_ms: 1_100_000,
      receipt_sha256: 'c'.repeat(64),
    }));

    render(
      <ExamFocusShell
        session={buildSampleSession('free')}
        assessmentTitle="Timer Receipt Exam"
        offlineStore={createOfflineExamStore({ indexedDb: null })}
        syncIntervalMs={500}
        onSyncSession={onSyncSession}
        onSubmitSession={onSubmitSession}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Submit Exam' }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Submit/ }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByText('Submission Receipt')).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(onSyncSession).not.toHaveBeenCalled();
  });
});
