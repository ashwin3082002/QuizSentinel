import '@testing-library/jest-dom/vitest';
import type { AuthSessionResponse, StartSessionResponse } from '@quizsentinel/contracts';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../apps/web/src/App.js';
import { ProblemDetailError, type ApiClient } from '../../apps/web/src/lib/api-client.js';
import type { SebWindowLike } from '../../apps/web/src/lib/seb-bridge.js';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const adminSession: AuthSessionResponse = {
  user_id: '01957d10-1000-7000-8000-000000000001',
  session_id: '01957d10-1000-7000-8000-000000000002',
  access_token: 'tok-admin',
  mfa_required: false,
  memberships: [
    {
      org_id: 'org-1',
      org_slug: 'uni-org',
      role_key: 'ORG_ADMIN',
    },
  ],
};

const candidateSession: AuthSessionResponse = {
  ...adminSession,
  memberships: [
    {
      org_id: 'org-1',
      org_slug: 'uni-org',
      role_key: 'CANDIDATE',
    },
  ],
};

const sampleExamSession: StartSessionResponse = {
  session_id: 'sess-app-1',
  attempt_number: 1,
  started_at_ms: 1_000_000,
  server_deadline_at_ms: 1_600_000,
  grace_period_seconds: 60,
  navigation_mode: 'section_locked',
  session_key_ram_only: 'ram-key-01234567890123456789012345',
  blueprint: {
    sections: [
      { section_id: 's1', assessment_question_ids: ['aq1'], option_orders: {} },
      { section_id: 's2', assessment_question_ids: ['aq2'], option_orders: {} },
    ],
  },
  questions: [
    {
      assessment_question_id: 'aq1',
      question_version_id: 'qv1',
      question_type: 'coding',
      prompt_body: 'Write code',
      prompt_file_id: null,
      marks: 5,
      negative_marks: 0,
      options: [],
      allowed_languages: ['javascript'],
    },
    {
      assessment_question_id: 'aq2',
      question_version_id: 'qv2',
      question_type: 'true_false',
      prompt_body: 'TF',
      prompt_file_id: null,
      marks: 1,
      negative_marks: 0,
      options: [],
    },
  ],
};

describe('App.tsx', () => {
  it('handles unauthenticated Take an Exam guard, login, org creation, theme toggle, and all staff routes', async () => {
    const client = {
      request: vi.fn(),
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/usage')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              org_id: 'org-1',
              counts: { active_members: 5, questions: 10, assessments: 2, exam_sessions: 3, storage_bytes: 1024 },
            },
          };
        }
        if (path.endsWith('/assessments')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              items: [
                {
                  id: 'assess-1',
                  org_id: 'org-1',
                  title: 'Midterm 1',
                  description: '',
                  lifecycle_state: 'active',
                  duration_seconds: 3600,
                  grace_period_seconds: 60,
                  max_attempts: 1,
                  navigation_mode: 'free',
                  passing_score_percent: 50,
                  seb_required: false,
                  seb_validation_mode: 'dynamic_ck',
                  seb_config_template: null,
                  proctoring_enabled: false,
                  blind_grading: true,
                  scheduled_start_at_ms: null,
                  scheduled_end_at_ms: null,
                  created_by: 'u1',
                  created_at_ms: 1,
                  updated_at_ms: 1,
                },
              ],
            },
          };
        }
        if (path.endsWith('/roles')) {
          return { status: 200, notModified: false, etag: null, data: { roles: [] } };
        }
        if (path.endsWith('/items') || path.endsWith('/members') || path.endsWith('/questions') || path.endsWith('/integrations')) {
          return { status: 200, notModified: false, etag: null, data: { items: [], integrations: [] } };
        }
        if (path.includes('/live-delta')) {
          return { status: 200, notModified: false, etag: '"1"', data: { latest_seq: 1, sessions: [] } };
        }
        if (path.includes('/item-analysis')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: { assessment_id: 'assess-1', sample_size: 0, insufficient_sample: true, cronbach_alpha: null, items: [] },
          };
        }
        if (path.endsWith('/config')) {
          return { status: 200, notModified: false, etag: null, data: { entries: [] } };
        }
        if (path.includes('/audit-logs')) {
          return { status: 200, notModified: false, etag: null, data: { items: [], chain_valid: true } };
        }
        return { status: 200, notModified: false, etag: null, data: { items: [] } };
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/auth/login') {
          const callCount = ((client.post as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === '/auth/login').length);
          if (callCount === 1) {
            return { status: 200, notModified: false, etag: null, data: adminSession };
          }
          return { status: 200, notModified: false, etag: null, data: { ...adminSession, memberships: [] } };
        }
        if (path === '/auth/logout') {
          const logoutCalls = (client.post as ReturnType<typeof vi.fn>).mock.calls.filter(
            (c) => c[0] === '/auth/logout',
          ).length;
          if (logoutCalls === 1) {
            throw new Error('already expired');
          }
          return { status: 204, notModified: false, etag: null, data: undefined };
        }
        if (path === '/platform/orgs') {
          return {
            status: 201,
            notModified: false,
            etag: null,
            data: {
              organization: {
                id: 'org-new',
                slug: 'new-org',
                name: 'New Org',
                data_residency_region: 'EU',
                plan_tier: 'free',
                status: 'active',
                branding_json: { brand_primary: '#1D4ED8', brand_accent: '#0F766E' },
                security_policy_json: { require_staff_mfa: true },
                created_at_ms: 1,
                updated_at_ms: 1,
              },
              admin_user_id: 'u1',
            },
          };
        }
        return { status: 200, notModified: false, etag: null, data: {} };
      }),
      put: vi.fn(),
      patch: vi.fn().mockResolvedValueOnce({
        status: 200,
        notModified: false,
        etag: null,
        data: {
          organization: {
            id: 'org-new',
            slug: 'new-org',
            name: 'New Org',
            data_residency_region: 'EU',
            plan_tier: 'free',
            status: 'active',
            branding_json: { brand_primary: '#1D4ED8', brand_accent: '#0F766E' },
            security_policy_json: { require_staff_mfa: true },
            created_at_ms: 1,
            updated_at_ms: 1,
          },
        },
      }),
      delete: vi.fn(),
    } as unknown as ApiClient;

    const { rerender } = render(<App client={client} />);

    // Take an Exam while unauthenticated -> shows error & dismisses
    fireEvent.click(screen.getByRole('button', { name: 'Take an Exam' }));
    expect(screen.getByText('Please sign in first to view your assigned assessments.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    // Sign in as ORG_ADMIN
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.change(screen.getByLabelText('Work or Student Email'), { target: { value: 'admin@uni.edu' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correcthorsebatterystaple' } });
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);

    await waitFor(() => expect(screen.getByTestId('admin-dashboard-view')).toBeInTheDocument());

    // Toggle dark/light theme
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark theme' }));
    expect(screen.getByRole('button', { name: 'Switch to light theme' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));

    // Navigate through staff views
    fireEvent.click(screen.getByRole('button', { name: 'Roles & Users' }));
    expect(screen.getByTestId('role-matrix-builder-view')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Authoring' }));
    expect(screen.getByTestId('authoring-view')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Invigilate' }));
    await waitFor(() => expect(screen.getByTestId('live-invigilator-view')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Active Assessment'), { target: { value: 'assess-1' } });

    fireEvent.click(screen.getByRole('button', { name: 'Grading' }));
    await waitFor(() => expect(screen.getByTestId('grading-analytics-view')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(screen.getByTestId('settings-integrations-view')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Dashboard' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Open' })[0]!);
    expect(screen.getByTestId('authoring-view')).toBeInTheDocument();

    // Sign Out (logout fails -> still returns to auth)
    fireEvent.click(screen.getByRole('button', { name: 'Sign Out' }));
    await waitFor(() => expect(screen.getByTestId('auth-onboarding-view')).toBeInTheDocument());

    // Sign in with empty memberships -> stays on auth view & transitions to 3-step Org Onboarding Wizard (#163/#166)
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.change(screen.getByLabelText('Work or Student Email'), { target: { value: 'u@uni.edu' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correcthorsebatterystaple' } });
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText('Organization Onboarding — Step 1 of 3')).toBeInTheDocument());

    // Complete Org Wizard -> onOrgCreated sets brandOverrides & goes to dashboard
    fireEvent.change(screen.getByLabelText('Organization Name'), { target: { value: 'New Org' } });
    fireEvent.change(screen.getByLabelText('Organization Slug'), { target: { value: 'new-org' } });
    fireEvent.change(screen.getByLabelText('Primary Admin Email'), { target: { value: 'a@new.org' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Defaults' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Safe Branding' }));
    fireEvent.submit(
      screen.getByRole('button', { name: 'Complete Organization Setup' }).closest('form')!,
    );
    await waitFor(() => expect(screen.getByTestId('admin-dashboard-view')).toBeInTheDocument());

    // Sign in as CANDIDATE -> routes directly to candidate-portal (line 214)
    fireEvent.click(screen.getByRole('button', { name: 'Sign Out' }));
    await waitFor(() => expect(screen.getByTestId('auth-onboarding-view')).toBeInTheDocument());
    (client.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 200,
      notModified: false,
      etag: null,
      data: candidateSession,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.change(screen.getByLabelText('Work or Student Email'), { target: { value: 'cand@uni.edu' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correcthorsebatterystaple' } });
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByTestId('candidate-portal-view')).toBeInTheDocument());

    // Empty org assessments on invigilate (line 193)
    (client.get as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 200,
      notModified: false,
      etag: null,
      data: { items: [] },
    });
    rerender(<App key="invig-empty" client={client} initialSession={adminSession} initialView="invigilate" />);
    await waitFor(() => expect(client.get).toHaveBeenCalledWith('/orgs/org-1/assessments'));
    expect(screen.queryByLabelText('Active Assessment')).not.toBeInTheDocument();
  });

  it('handles candidate portal, preflight OS policies, SEB verify, and ExamFocusShell callbacks', async () => {
    let candidateListCalls = 0;
    let preflightCalls = 0;
    const client = {
      request: vi.fn(),
      get: vi.fn(async (path: string) => {
        if (path === '/candidate/assessments') {
          candidateListCalls += 1;
          if (candidateListCalls === 1) {
            throw new Error('portal down');
          }
          if (candidateListCalls === 2) {
            throw new ProblemDetailError({
              type: 'about:blank',
              title: 'Suspended',
              status: 403,
              detail: 'Portal access suspended',
              code: 'FORBIDDEN',
            });
          }
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              items: [
                {
                  assessment_id: 'a-seb',
                  title: 'SEB Exam',
                  description: 'Desc',
                  scheduled_start_at_ms: null,
                  scheduled_end_at_ms: null,
                  duration_seconds: 3600,
                  navigation_mode: 'free',
                  seb_required: true,
                  extra_time_seconds: 0,
                  extra_time_percent: 0,
                },
                {
                  assessment_id: 'a-std',
                  title: 'Std Exam',
                  description: 'Desc 2',
                  scheduled_start_at_ms: null,
                  scheduled_end_at_ms: null,
                  duration_seconds: 1800,
                  navigation_mode: 'free',
                  seb_required: false,
                  extra_time_seconds: 0,
                  extra_time_percent: 0,
                },
              ],
            },
          };
        }
        if (path.endsWith('/preflight')) {
          preflightCalls += 1;
          if (preflightCalls === 1) {
            throw new ProblemDetailError({
              type: 'about:blank',
              title: 'Err',
              status: 403,
              detail: 'Not assigned',
              code: 'FORBIDDEN',
            });
          }
          if (preflightCalls === 2) {
            throw new Error('preflight net down');
          }
          if (preflightCalls === 3) {
            return {
              status: 200,
              notModified: false,
              etag: null,
              data: {
                assessment_id: 'a-seb',
                title: 'SEB Exam',
                duration_seconds: 3600,
                seb_required: true,
                seb_validation_mode: 'dynamic_ck',
                proctoring_enabled: false,
                webcam_snapshots_enabled: false,
                os_policy: { status: 'bypassed_policy_override' },
              },
            };
          }
          if (preflightCalls === 4) {
            return {
              status: 200,
              notModified: false,
              etag: null,
              data: {
                assessment_id: 'a-std',
                title: 'Std Exam',
                duration_seconds: 1800,
                seb_required: false,
                seb_validation_mode: 'dynamic_ck',
                proctoring_enabled: false,
                webcam_snapshots_enabled: false,
                os_policy: { reason: 'LAB_DEVICE_REQUIRED' },
              },
            };
          }
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              assessment_id: 'a-std',
              title: 'Std Exam Default Policy',
              duration_seconds: 1800,
              seb_required: false,
              seb_validation_mode: 'dynamic_ck',
              proctoring_enabled: false,
              webcam_snapshots_enabled: false,
            },
          };
        }
        return { status: 200, notModified: false, etag: null, data: { items: [] } };
      }),
      post: vi.fn(async (path: string) => {
        if (path.includes('/seb-launch')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              config_token: 't1',
              sebs_uri: 'sebs://x',
              download_url: '/dl',
              expires_at_ms: 999999,
            },
          };
        }
        if (path.includes('/sessions') && !path.includes('/sync') && !path.includes('/complete') && !path.includes('/code-runs') && !path.includes('/submit') && !path.includes('/seb/verify')) {
          return { status: 201, notModified: false, etag: null, data: sampleExamSession };
        }
        if (path.includes('/sync')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              ack_seq: 1,
              server_now_ms: 1_000_000,
              server_deadline_at_ms: 1_600_000,
              status: 'IN_PROGRESS',
              pending_commands: [],
            },
          };
        }
        if (path.includes('/code-runs')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: { run_id: 'run-app-1', status: 'completed', stdout: 'hi', stderr: '', duration_ms: 10 },
          };
        }
        if (path.includes('/submit')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: {
              submission_id: 'sub-app',
              status: 'submitted_pending_grading',
              submitted_at_ms: 1_000_000,
              receipt_sha256: 'c'.repeat(64),
            },
          };
        }
        return { status: 200, notModified: false, etag: null, data: {} };
      }),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    } as unknown as ApiClient;

    const { rerender } = render(
      <App
        client={client}
        initialSession={candidateSession}
        initialView="candidate-portal"
      />,
    );
    await waitFor(() =>
      expect(screen.getByText('Unable to load candidate assessments')).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    // Re-mount candidate-portal -> ProblemDetailError (line 172), then load list
    rerender(
      <App
        key="cand-prob"
        client={client}
        initialSession={candidateSession}
        initialView="candidate-portal"
      />,
    );
    await waitFor(() => expect(screen.getByText('Portal access suspended')).toBeInTheDocument());

    rerender(
      <App
        key="cand-2"
        client={client}
        initialSession={candidateSession}
        initialView="candidate-portal"
      />,
    );
    await waitFor(() => expect(screen.getByText('SEB Exam')).toBeInTheDocument());

    const launchBtns = screen.getAllByRole('button', { name: 'Launch Preflight' });
    // First click -> ProblemDetailError, second click -> generic Error (line 280)
    fireEvent.click(launchBtns[0]!);
    await waitFor(() => expect(screen.getByText('Not assigned')).toBeInTheDocument());
    fireEvent.click(launchBtns[0]!);
    await waitFor(() => expect(screen.getByText('Preflight check failed')).toBeInTheDocument());

    // Third click -> bypassed_policy_override
    fireEvent.click(launchBtns[0]!);
    await waitFor(() => expect(screen.getByText('1. Exam Instructions & Rules')).toBeInTheDocument());
    // Go back to portal
    fireEvent.click(screen.getByRole('button', { name: 'Back to Exams' }));
    await waitFor(() => expect(screen.getByTestId('candidate-portal-view')).toBeInTheDocument());

    // Launch Std Exam (LAB_DEVICE_REQUIRED branch), then go back and launch again for default BLOCK_STRICT branch
    fireEvent.click(screen.getAllByRole('button', { name: 'Launch Preflight' })[1]!);
    await waitFor(() => expect(screen.getByText('Std Exam')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Back to Exams' }));
    await waitFor(() => expect(screen.getByTestId('candidate-portal-view')).toBeInTheDocument());
    fireEvent.click(screen.getAllByRole('button', { name: 'Launch Preflight' })[1]!);
    await waitFor(() => expect(screen.getByText('Std Exam Default Policy')).toBeInTheDocument());

    // Start Exam -> enters ExamFocusShell
    fireEvent.click(screen.getByRole('button', { name: 'Start Exam' }));
    await waitFor(() => expect(screen.getByText('Question 1 of 2')).toBeInTheDocument());

    // Exercise ExamFocusShell wired callbacks: Run Sample Tests, Save & Next (triggers onSyncSession line 309!), Complete Section, Submit, Return to Portal
    fireEvent.click(screen.getByRole('button', { name: 'Run Sample Tests' }));
    await waitFor(() => expect(screen.getByText(/Status: completed/)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Save & Next/ }));
    await waitFor(() => expect(screen.getByText('Question 2 of 2')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    fireEvent.click(screen.getByRole('button', { name: 'Complete Section' }));
    await waitFor(() => expect(screen.getByText('Question 2 of 2')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Submit Exam' }));
    fireEvent.click(screen.getByRole('button', { name: /Confirm & Submit/ }));
    await waitFor(() => expect(screen.getByText('Submission Receipt')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Return to Portal' }));
    await waitFor(() => expect(screen.getByTestId('candidate-portal-view')).toBeInTheDocument());

    // Also test direct ExamFocusShell with null preflightAssessment (uses 'Assessment' fallback) + onVerifySebEntry inside SEB + auth onNavigateExam when signed in
    rerender(
      <App
        key="direct-exam"
        client={client}
        initialSession={candidateSession}
        initialView="exam-focus"
        initialExamSession={sampleExamSession}
      />,
    );
    expect(screen.getByText('Assessment')).toBeInTheDocument();

    rerender(
      <App
        key="auth-signed-in"
        client={client}
        initialSession={candidateSession}
        initialView="auth"
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Take an Exam' }));
    await waitFor(() => expect(screen.getByTestId('candidate-portal-view')).toBeInTheDocument());
  });

  it('triggers onRequestSebLaunch and pendingSebVerifyRef inside preflight and covers invigilate load error', async () => {
    const winWithSeb: SebWindowLike = {
      location: { href: 'https://exam.example.org/seb-entry?ticket=t1&nonce=n1' },
      history: { replaceState: vi.fn() },
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)' },
      SafeExamBrowser: { security: { updateKeys: (cb) => cb('ck', 'bek') } },
    };
    const origWindow = globalThis.window;
    // Also test invigilate silent catch on /assessments failure
    const client = {
      request: vi.fn(),
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/questions')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: { questions: sampleExamSession.questions },
          };
        }
        throw new Error('fail');
      }),
      post: vi.fn(async (path: string) => {
        if (path.includes('/seb-launch')) {
          return {
            status: 200,
            notModified: false,
            etag: null,
            data: { config_token: 'tok', sebs_uri: 'sebs://a', download_url: '/a.seb', expires_at_ms: 999 },
          };
        }
        if (path.endsWith('/sessions')) {
          return { status: 201, notModified: false, etag: null, data: { ...sampleExamSession, questions: [] } };
        }
        return { status: 200, notModified: false, etag: null, data: {} };
      }),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    } as unknown as ApiClient;

    const { rerender } = render(
      <App
        client={client}
        initialSession={adminSession}
        initialView="invigilate"
      />,
    );
    await waitFor(() => expect(client.get).toHaveBeenCalled());

    const uaSpy = vi
      .spyOn(globalThis.navigator, 'userAgent', 'get')
      .mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)');

    rerender(
      <App
        key="preflight-seb-launch"
        client={client}
        initialSession={candidateSession}
        initialView="preflight"
        initialPreflightAssessment={{
          assessment_id: 'a-1',
          title: 'SEB Preflight',
          description: '',
          duration_seconds: 1800,
          extra_time_seconds: 0,
          extra_time_percent: 0,
          navigation_mode: 'free',
          passing_score_percent: 50,
          seb_required: true,
          seb_validation_mode: 'dynamic_ck',
          unsupported_os_policy: 'BLOCK_STRICT',
          proctoring_enabled: false,
          webcam_required: false,
          proctoring_retention_days: 30,
          requires_access_code: false,
          scheduled_start_at_ms: null,
          scheduled_end_at_ms: null,
        }}
      />,
    );

    const genBtn = screen.getByRole('button', { name: 'Generate SEB Launch Package' });
    fireEvent.click(genBtn);
    await waitFor(() => expect(screen.getByText('Launch via sebs://')).toBeInTheDocument());

    // Simulate inside SEB with ticket + nonce -> triggers onVerifySebEntry + POST /sessions/:id/seb/verify
    const origHref = window.location.href;
    window.history.replaceState(null, '', '/seb-entry?ticket=t1&nonce=n1');
    Object.defineProperty(window, 'SafeExamBrowser', {
      value: winWithSeb.SafeExamBrowser,
      configurable: true,
    });
    try {
      rerender(
        <App
          key="preflight-inside-seb"
          client={client}
          initialSession={candidateSession}
          initialView="preflight"
          initialPreflightAssessment={{
            assessment_id: 'a-1',
            title: 'SEB Inside',
            description: '',
            duration_seconds: 1800,
            extra_time_seconds: 0,
            extra_time_percent: 0,
            navigation_mode: 'free',
            passing_score_percent: 50,
            seb_required: true,
            seb_validation_mode: 'dynamic_ck',
            unsupported_os_policy: 'BLOCK_STRICT',
            proctoring_enabled: false,
            webcam_required: false,
            proctoring_retention_days: 30,
            requires_access_code: true,
            scheduled_start_at_ms: null,
            scheduled_end_at_ms: null,
          }}
        />,
      );
      fireEvent.change(screen.getByLabelText('Exam Access Code'), { target: { value: 'PIN-99' } });
      fireEvent.click(screen.getByRole('button', { name: 'Start Exam' }));
      await waitFor(() => expect(screen.getByText('SEB: Verified')).toBeInTheDocument());
      expect(client.post).toHaveBeenCalledWith(
        '/sessions/sess-app-1/seb/verify',
        expect.objectContaining({ ticket: 't1', nonce: 'n1' }),
      );
      expect(client.get).toHaveBeenCalledWith('/sessions/sess-app-1/questions');
      expect(screen.getByText('Write code')).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'SafeExamBrowser', { value: undefined, configurable: true });
      window.history.replaceState(null, '', origHref);
      uaSpy.mockRestore();
    }
    expect(origWindow).toBeDefined();
  });
});
