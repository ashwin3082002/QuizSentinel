import '@testing-library/jest-dom/vitest';
import type { AuthSessionResponse, OrganizationMembershipEntity, RoleEntity } from '@quizsentinel/contracts';
import { getSystemRolePermissions } from '@quizsentinel/domain';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const domainMockState = vi.hoisted(() => ({ throwNonErrorOnce: false }));

vi.mock('@quizsentinel/domain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@quizsentinel/domain')>();
  return {
    ...actual,
    validateCustomRoleGrants: (
      ...args: Parameters<typeof actual.validateCustomRoleGrants>
    ) => {
      if (domainMockState.throwNonErrorOnce) {
        domainMockState.throwNonErrorOnce = false;
        throw 'non-error permission failure';
      }
      return actual.validateCustomRoleGrants(...args);
    },
  };
});
import {
  clearAccessToken,
  createApiClient,
  getAccessToken,
  loadRuntimeConfig,
  ProblemDetailError,
  setAccessToken,
  type ApiClient,
} from '../../apps/web/src/lib/api-client.js';
import { AdminDashboardView } from '../../apps/web/src/views/AdminDashboardView.js';
import { AuthAndOnboardingView } from '../../apps/web/src/views/AuthAndOnboardingView.js';
import { RoleMatrixBuilderView } from '../../apps/web/src/views/RoleMatrixBuilderView.js';

afterEach(() => {
  cleanup();
  clearAccessToken();
  vi.restoreAllMocks();
});

describe('api-client.ts', () => {
  it('manages in-memory token, headers, 304, 204, RFC 9457 errors, and runtime config', async () => {
    expect(getAccessToken()).toBeNull();
    setAccessToken('tok-123');
    expect(getAccessToken()).toBe('tok-123');

    const fetchMock = vi
      .fn()
      // 0. default request('/items') -> 304
      .mockResolvedValueOnce(
        new Response(null, { status: 304, headers: { ETag: '"v0"' } }),
      )
      // 1. GET with ETag -> 304 Not Modified
      .mockResolvedValueOnce(
        new Response(null, { status: 304, headers: { ETag: '"v2"' } }),
      )
      // 2. POST -> 201 JSON + Idempotency-Key + Authorization
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { 'Content-Type': 'application/json', ETag: '"v3"' },
        }),
      )
      // 3. DELETE -> 204 No Content
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      // 4. PUT -> 422 ProblemDetail
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: 'https://quizsentinel.dev/problems/validation',
            title: 'Validation Failed',
            status: 422,
            detail: 'Contrast too low',
            code: 'CONTRAST_ERROR',
            trace_id: 'tr-1',
            errors: [{ field: 'brand_primary', message: 'Must be >= 4.5:1' }],
          }),
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      )
      // 5. PATCH -> 500 non-JSON error
      .mockResolvedValueOnce(new Response('Internal Error', { status: 500, statusText: '' }))
      // 6. loadRuntimeConfig success & failure
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            appName: 'QuizSentinel',
            apiBaseUrl: '/api/v1',
            wsBaseUrl: '',
            realtimeMode: 'delta-sync',
            features: { publicSignup: true, examFocusZoomLevels: [100, 115, 130] },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response('Missing', { status: 404 }));

    const client = createApiClient({ baseUrl: '/api/v1', fetchImpl: fetchMock as unknown as typeof fetch });

    const rDefault = await client.request('/items');
    expect(rDefault.notModified).toBe(true);
    const r304 = await client.get('/items', { etag: '"v1"' });
    expect(r304.notModified).toBe(true);
    expect(r304.etag).toBe('"v2"');
    const getInit = fetchMock.mock.calls[1]![1] as RequestInit;
    expect((getInit.headers as Record<string, string>)['Authorization']).toBe('Bearer tok-123');
    expect((getInit.headers as Record<string, string>)['If-None-Match']).toBe('"v1"');

    const rPost = await client.post('/items', { name: 'X' }, { idempotencyKey: 'idem-1' });
    expect(rPost.data).toEqual({ ok: true });
    const postInit = fetchMock.mock.calls[2]![1] as RequestInit;
    expect((postInit.headers as Record<string, string>)['Idempotency-Key']).toBe('idem-1');

    clearAccessToken();
    const rDel = await client.delete('/items/1');
    expect(rDel.status).toBe(204);
    const delInit = fetchMock.mock.calls[3]![1] as RequestInit;
    expect((delInit.headers as Record<string, string>)['Idempotency-Key']).toBeTruthy();

    await expect(client.put('/items/1', { a: 1 })).rejects.toThrow(ProblemDetailError);
    await expect(client.patch('/items/1', { a: 1 })).rejects.toMatchObject({
      status: 500,
      code: 'HTTP_ERROR',
      title: 'Request Failed',
    });

    const cfg = await loadRuntimeConfig(fetchMock as unknown as typeof fetch);
    expect(cfg.appName).toBe('QuizSentinel');
    await expect(loadRuntimeConfig(fetchMock as unknown as typeof fetch)).rejects.toThrow(
      'Failed to load /config.json (404)',
    );
  });
});

describe('AuthAndOnboardingView.tsx', () => {
  const sampleSession: AuthSessionResponse = {
    user_id: '01957d10-1000-7000-8000-000000000001',
    session_id: '01957d10-1000-7000-8000-000000000002',
    access_token: 'mem-token-1',
    mfa_required: false,
    memberships: [],
  };

  const sessionWithMembership: AuthSessionResponse = {
    ...sampleSession,
    memberships: [
      {
        org_id: 'org-1',
        org_slug: 'uni',
        role_key: 'ORG_ADMIN',
      },
    ],
  };

  it('navigates landing, login, MFA, register, and 3-step org onboarding with WCAG contrast checks', async () => {
    const client: ApiClient = {
      request: vi.fn(),
      get: vi.fn(),
      post: vi
        .fn()
        // 1. Login -> MFA required
        .mockResolvedValueOnce({
          status: 200,
          notModified: false,
          etag: null,
          data: { ...sampleSession, mfa_required: true, mfa_challenge_token: 'chal-1' },
        })
        // 2. MFA verify error (ProblemDetailError), then success
        .mockRejectedValueOnce(
          new ProblemDetailError({
            type: 'about:blank',
            title: 'Invalid MFA',
            status: 401,
            detail: 'Invalid TOTP code',
            code: 'INVALID_MFA',
          }),
        )
        .mockResolvedValueOnce({
          status: 200,
          notModified: false,
          etag: null,
          data: sampleSession,
        })
        // 3. Direct login error (non-ProblemDetailError) & success without MFA
        .mockRejectedValueOnce(new Error('network'))
        .mockResolvedValueOnce({
          status: 200,
          notModified: false,
          etag: null,
          data: sampleSession,
        })
        // 4. Register error & success
        .mockRejectedValueOnce(new Error('reg fail'))
        .mockResolvedValueOnce({
          status: 201,
          notModified: false,
          etag: null,
          data: sampleSession,
        })
        // 5. Create org
        .mockResolvedValueOnce({
          status: 201,
          notModified: false,
          etag: null,
          data: {
            organization: {
              id: '01957d10-1000-7000-8000-000000000099',
              slug: 'mit-cs',
              name: 'MIT CS',
              data_residency_region: 'EU',
              plan_tier: 'free',
              status: 'active',
              branding: { brand_primary: '#1D4ED8', brand_accent: '#0F766E' },
              security_policy: { require_staff_mfa: true },
              created_at_ms: 1,
              updated_at_ms: 1,
            },
            admin_user_id: sampleSession.user_id,
          },
        }),
      put: vi.fn(),
      patch: vi
        .fn()
        .mockRejectedValueOnce(new Error('patch fail'))
        .mockResolvedValueOnce({
          status: 200,
          notModified: false,
          etag: null,
          data: {
            organization: {
              id: '01957d10-1000-7000-8000-000000000099',
              slug: 'mit-cs',
              name: 'MIT CS',
              data_residency_region: 'EU',
              plan_tier: 'free',
              status: 'active',
              branding: { brand_primary: '#1D4ED8', brand_accent: '#0F766E' },
              security_policy: { require_staff_mfa: true },
              created_at_ms: 1,
              updated_at_ms: 2,
            },
          },
        }),
      delete: vi.fn(),
    };

    const onAuthenticated = vi.fn();
    const onOrgCreated = vi.fn();
    const onNavigateExam = vi.fn();

    render(
      <AuthAndOnboardingView
        client={client}
        onAuthenticated={onAuthenticated}
        onOrgCreated={onOrgCreated}
        onNavigateExam={onNavigateExam}
      />,
    );

    // Landing CTAs
    fireEvent.click(screen.getByRole('button', { name: 'Take an Exam' }));
    expect(onNavigateExam).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Start Free Org' }));
    expect(screen.getByText('Organization Onboarding — Step 1 of 3')).toBeInTheDocument();

    // Switch to Sign In -> MFA flow
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.change(screen.getByLabelText('Work or Student Email'), {
      target: { value: 'alice@uni.edu' },
    });
    fireEvent.change(screen.getByLabelText('Password'), {
      target: { value: 'correcthorsebatterystaple' },
    });
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);

    await waitFor(() => expect(screen.getByText('Two-Factor Verification')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Verification Method'), {
      target: { value: 'backup_code' },
    });
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '123456' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Verify MFA' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Invalid TOTP code')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    fireEvent.submit(screen.getByRole('button', { name: 'Verify MFA' }).closest('form')!);
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(1));

    // Direct Sign In error + success
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText('Unable to sign in')).toBeInTheDocument());
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledTimes(2));

    // Register flow
    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: 'Alice' } });
    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'alice@uni.edu' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'supersecretpassword12' } });
    fireEvent.change(screen.getByLabelText('Organization Invite Token (optional)'), {
      target: { value: 'inv-1' },
    });
    fireEvent.submit(screen.getByRole('button', { name: 'Create Account' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Registration failed')).toBeInTheDocument());

    fireEvent.submit(screen.getByRole('button', { name: 'Create Account' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Organization Onboarding — Step 1 of 3')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    // 3-Step Org Onboarding Wizard
    fireEvent.change(screen.getByLabelText('Organization Name'), { target: { value: 'MIT CS' } });
    fireEvent.change(screen.getByLabelText('Organization Slug'), { target: { value: 'mit-cs' } });
    fireEvent.change(screen.getByLabelText('Data Residency Region'), { target: { value: 'US' } });
    fireEvent.change(screen.getByLabelText('Primary Admin Email'), {
      target: { value: 'admin@mit.edu' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Defaults' }));

    fireEvent.change(screen.getByLabelText('Plan Tier'), { target: { value: 'starter' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Defaults' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Safe Branding' }));

    // Invalid contrast blocks submission (both primary & accent invalid hex)
    fireEvent.change(screen.getByLabelText('Brand Primary Color (Hex)'), {
      target: { value: 'not-hex' },
    });
    fireEvent.change(screen.getByLabelText('Brand Accent Color (Hex)'), {
      target: { value: 'also-bad' },
    });
    expect(screen.getByText('Contrast Check Failed')).toBeInTheDocument();
    fireEvent.submit(
      screen.getByRole('button', { name: 'Complete Organization Setup' }).closest('form')!,
    );
    expect(
      screen.getByText('Brand colors must achieve at least 4.50:1 WCAG AA contrast on #FFFFFF.'),
    ).toBeInTheDocument();

    // Valid contrast
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Safe Branding' }));
    fireEvent.change(screen.getByLabelText('Brand Primary Color (Hex)'), {
      target: { value: '#1D4ED8' },
    });
    fireEvent.change(screen.getByLabelText('Brand Accent Color (Hex)'), {
      target: { value: '#0F766E' },
    });
    expect(screen.getByText('WCAG AA Pass (>= 4.50:1)')).toBeInTheDocument();

    // First submit hits patch error, second hits ProblemDetailError, third succeeds (with empty adminEmail fallback)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.change(screen.getByLabelText('Primary Admin Email'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Defaults' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Safe Branding' }));

    fireEvent.submit(
      screen.getByRole('button', { name: 'Complete Organization Setup' }).closest('form')!,
    );
    await waitFor(() => expect(screen.getByText('Organization creation failed')).toBeInTheDocument());

    (client.post as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ProblemDetailError({
        type: 'about:blank',
        title: 'Slug taken',
        status: 409,
        detail: 'Slug already exists',
        code: 'SLUG_TAKEN',
      }),
    );
    fireEvent.submit(
      screen.getByRole('button', { name: 'Complete Organization Setup' }).closest('form')!,
    );
    await waitFor(() => expect(screen.getByText('Slug already exists')).toBeInTheDocument());

    // Note create org mock had 1 response; add another for retry
    (client.post as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 201,
      notModified: false,
      etag: null,
      data: {
        organization: {
          id: '01957d10-1000-7000-8000-000000000099',
          slug: 'mit-cs',
          name: 'MIT CS',
          data_residency_region: 'EU',
          plan_tier: 'free',
          status: 'active',
          branding: { brand_primary: '#1D4ED8', brand_accent: '#0F766E' },
          security_policy: { require_staff_mfa: true },
          created_at_ms: 1,
          updated_at_ms: 1,
        },
        admin_user_id: sampleSession.user_id,
      },
    });
    fireEvent.submit(
      screen.getByRole('button', { name: 'Complete Organization Setup' }).closest('form')!,
    );
    await waitFor(() => expect(onOrgCreated).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Home' }));
    expect(screen.getByText('Calm, verifiable assessments without vendor lock-in.')).toBeInTheDocument();
  });

  it('surfaces ProblemDetailError and fallback errors on login, MFA, register, and org creation', async () => {
    const prob = (detail: string) =>
      new ProblemDetailError({
        type: 'about:blank',
        title: 'Err',
        status: 422,
        detail,
        code: 'ERR',
      });
    const client: ApiClient = {
      request: vi.fn(),
      get: vi.fn(),
      post: vi
        .fn()
        .mockRejectedValueOnce(prob('Bad creds'))
        .mockResolvedValueOnce({
          status: 200,
          notModified: false,
          etag: null,
          data: { ...sampleSession, mfa_required: true },
        })
        .mockRejectedValueOnce(new Error('mfa net'))
        .mockRejectedValueOnce(prob('Email taken'))
        .mockRejectedValueOnce(prob('Slug already exists')),
      put: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    };

    render(<AuthAndOnboardingView client={client} initialMode="login" />);
    fireEvent.change(screen.getByLabelText('Work or Student Email'), {
      target: { value: 'a@b.edu' },
    });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password12345' } });
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText('Bad creds')).toBeInTheDocument());

    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText('Two-Factor Verification')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Verification Code'), { target: { value: '000000' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Verify MFA' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('MFA verification failed')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    fireEvent.change(screen.getByLabelText('Full Name'), { target: { value: 'Bob' } });
    fireEvent.change(screen.getByLabelText('Email Address'), { target: { value: 'b@b.edu' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password12345' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Create Account' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Email taken')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Org Wizard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Defaults' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to Safe Branding' }));
    fireEvent.submit(
      screen.getByRole('button', { name: 'Complete Organization Setup' }).closest('form')!,
    );
    await waitFor(() => expect(screen.getByText('Slug already exists')).toBeInTheDocument());

    // Sessions without access_token & with non-empty memberships exercise both branches in handleLogin/handleMfaVerify (#166)
    const noTokenSession: AuthSessionResponse = { ...sampleSession, access_token: undefined };
    (client.post as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: noTokenSession })
      .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: sessionWithMembership })
      .mockResolvedValueOnce({
        status: 200,
        notModified: false,
        etag: null,
        data: { ...noTokenSession, mfa_required: true },
      })
      .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: noTokenSession })
      .mockResolvedValueOnce({
        status: 200,
        notModified: false,
        etag: null,
        data: { ...sessionWithMembership, mfa_required: true },
      })
      .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: sessionWithMembership })
      .mockResolvedValueOnce({ status: 201, notModified: false, etag: null, data: noTokenSession });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText(/Organization Onboarding/)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText('Sign in to QuizSentinel')).toBeInTheDocument());

    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText('Two-Factor Verification')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: 'Verify MFA' }).closest('form')!);
    await waitFor(() => expect(screen.getByText(/Organization Onboarding/)).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    fireEvent.submit(screen.getAllByRole('button', { name: 'Sign In' })[1]!.closest('form')!);
    await waitFor(() => expect(screen.getByText('Two-Factor Verification')).toBeInTheDocument());
    fireEvent.submit(screen.getByRole('button', { name: 'Verify MFA' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Two-Factor Verification')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Register' }));
    fireEvent.submit(screen.getByRole('button', { name: 'Create Account' }).closest('form')!);
    await waitFor(() => expect(screen.getByText(/Organization Onboarding/)).toBeInTheDocument());
  });
});

describe('AdminDashboardView.tsx', () => {
  it('loads usage stats, handles error, and scopes navigation hubs by role & custom permissions', async () => {
    const onNavigate = vi.fn();
    const client = {
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('down'))
        .mockRejectedValueOnce(
          new ProblemDetailError({
            type: 'about:blank',
            title: 'Forbidden',
            status: 403,
            detail: 'Usage restricted',
            code: 'FORBIDDEN',
          }),
        )
        .mockResolvedValueOnce({
          status: 200,
          notModified: false,
          etag: null,
          data: {
            org_id: 'org-1',
            counts: {
              active_members: 12,
              questions: 55,
              assessments: 4,
              exam_sessions: 120,
              storage_bytes: 20480,
            },
          },
        }),
    } as unknown as ApiClient;

    const { rerender } = render(
      <AdminDashboardView
        client={client}
        orgId="org-1"
        activeRole="CUSTOM_EMPTY"
        customPermissions={[]}
        onNavigate={onNavigate}
      />,
    );
    expect(screen.getByText('Loading metrics...')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('Unable to load workspace metrics')).toBeInTheDocument());
    expect(
      screen.getByText('No administrative modules are enabled for role CUSTOM_EMPTY.'),
    ).toBeInTheDocument();

    rerender(
      <AdminDashboardView
        key="admin-problem"
        client={client}
        orgId="org-1"
        activeRole="ORG_ADMIN"
        onNavigate={onNavigate}
      />,
    );
    await waitFor(() => expect(screen.getByText('Usage restricted')).toBeInTheDocument());

    rerender(
      <AdminDashboardView
        key="admin-loaded"
        client={client}
        orgId="org-1"
        orgName="Acme University"
        activeRole="ORG_ADMIN"
        onNavigate={onNavigate}
      />,
    );
    await waitFor(() => expect(screen.getByText('120')).toBeInTheDocument());
    expect(screen.getByText('Storage: 20 KB')).toBeInTheDocument();

    const openButtons = screen.getAllByRole('button', { name: 'Open' });
    fireEvent.click(openButtons[0]!);
    expect(onNavigate).toHaveBeenCalledWith('questions');

    // Initial stats provided -> skips fetch
    rerender(
      <AdminDashboardView
        key="custom-role"
        client={client}
        orgId="org-1"
        activeRole="TA_GRADER"
        customPermissions={[{ resource: 'results', action: 'read' }]}
        initialStats={{
          active_members: 1,
          questions: 2,
          assessments: 3,
          exam_sessions: 4,
          storage_bytes: 1024,
        }}
        onNavigate={onNavigate}
      />,
    );
    expect(screen.getByText('Blinded Grading & Psychometrics')).toBeInTheDocument();
    expect(screen.queryByText('Users & Custom Role Matrix')).not.toBeInTheDocument();
  });
});

describe('RoleMatrixBuilderView.tsx', () => {
  const sysRole: RoleEntity = {
    id: '01957d10-1000-7000-8000-000000000101',
    org_id: null,
    role_key: 'EXAM_CREATOR',
    display_name: 'Exam Creator',
    description: '',
    is_system_role: true,
    permissions: [],
    created_at_ms: 1,
    updated_at_ms: 1,
  };
  const customInUse: RoleEntity = {
    id: '01957d10-1000-7000-8000-000000000102',
    org_id: 'org-1',
    role_key: 'TA_GRADER',
    display_name: 'TA Grader',
    description: 'Grades essays',
    is_system_role: false,
    permissions: [{ resource: 'results', action: 'read' }],
    created_at_ms: 1,
    updated_at_ms: 1,
  };
  const customUnused: RoleEntity = {
    id: '01957d10-1000-7000-8000-000000000103',
    org_id: 'org-1',
    role_key: 'GUEST_AUDITOR',
    display_name: 'Guest Auditor',
    description: 'Read only',
    is_system_role: false,
    permissions: [{ resource: 'org_roles', action: 'manage' }],
    created_at_ms: 1,
    updated_at_ms: 1,
  };
  const membersList: OrganizationMembershipEntity[] = [
    {
      id: 'mem-1',
      org_id: 'org-1',
      user_id: 'user-1',
      role_id: customInUse.id,
      role_key: 'TA_GRADER',
      membership_status: 'active',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: 1,
      updated_at_ms: 1,
    },
    {
      id: 'mem-2',
      org_id: 'org-1',
      user_id: 'user-2',
      role_id: sysRole.id,
      role_key: 'EXAM_CREATOR',
      membership_status: 'invited',
      invite_token_hash: null,
      invite_expires_at_ms: null,
      external_org_ref: null,
      created_at_ms: 1,
      updated_at_ms: 1,
    },
  ];

  it('supports create, clone, edit, delete, anti-escalation validation, member assignment & invite', async () => {
    const client = {
      request: vi.fn(),
      get: vi.fn(async (path: string) => {
        if (path.endsWith('/roles')) {
          return { status: 200, notModified: false, etag: null, data: { roles: [sysRole, customInUse, customUnused] } };
        }
        return { status: 200, notModified: false, etag: null, data: { items: membersList } };
      }),
      post: vi.fn().mockResolvedValue({ status: 201, notModified: false, etag: null, data: {} }),
      patch: vi.fn().mockResolvedValue({ status: 200, notModified: false, etag: null, data: {} }),
      delete: vi.fn().mockResolvedValue({ status: 204, notModified: false, etag: null, data: undefined }),
      put: vi.fn(),
    } as unknown as ApiClient;

    render(
      <RoleMatrixBuilderView
        client={client}
        orgId="org-1"
        actorPermissions={getSystemRolePermissions('EXAM_CREATOR')}
      />,
    );

    await waitFor(() => expect(screen.getByText('TA Grader')).toBeInTheDocument());
    expect(screen.getByText('Built-in platform-defined role preset.')).toBeInTheDocument();

    // Unheld and Ceiling badges visible for non-ORG_ADMIN actor
    expect(screen.getAllByText('Ceiling').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Unheld').length).toBeGreaterThan(0);

    // Clone preset -> submit
    fireEvent.click(screen.getByRole('button', { name: 'Clone' }));
    expect(screen.getByText('Clone Preset into EXAM_CREATOR_CUSTOM')).toBeInTheDocument();
    fireEvent.submit(screen.getByRole('button', { name: 'Clone Role' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Cloned custom role EXAM_CREATOR_CUSTOM.')).toBeInTheDocument());

    // Edit customUnused (which has org_roles:manage -> fails validateCustomRoleGrants for EXAM_CREATOR) BEFORE deleting it
    const editButtons = screen.getAllByRole('button', { name: 'Edit Matrix' });
    fireEvent.click(editButtons[1]!);
    fireEvent.submit(screen.getByRole('button', { name: 'Save Role Matrix' }).closest('form')!);
    await waitFor(() => expect(screen.getByText(/cannot grant/i)).toBeInTheDocument());

    // Edit customInUse (TA_GRADER) with valid grant -> exercises client.patch (lines 186-191)
    fireEvent.click(editButtons[0]!);
    fireEvent.submit(screen.getByRole('button', { name: 'Save Role Matrix' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Updated custom role TA_GRADER.')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'New Custom Role' }));
    // Uncheck both default checked grants -> triggers validateCustomRoleGrants empty grants error!
    const checkedBoxes = screen.getAllByRole('checkbox').filter((cb) => (cb as HTMLInputElement).checked);
    for (const cb of checkedBoxes) {
      fireEvent.click(cb);
    }
    fireEvent.change(screen.getByLabelText('Role Key'), { target: { value: 'LAB_PROCTOR' } });
    fireEvent.change(screen.getByLabelText('Display Name'), { target: { value: 'Lab Proctor' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Lab role' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Create Custom Role' }).closest('form')!);
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    // Re-check a valid grant and create
    const enabledCheckboxes = screen
      .getAllByRole('checkbox')
      .filter((cb) => !(cb as HTMLInputElement).disabled);
    fireEvent.click(enabledCheckboxes[0]!);
    fireEvent.submit(screen.getByRole('button', { name: 'Create Custom Role' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Created custom role LAB_PROCTOR.')).toBeInTheDocument());

    // Delete unused custom role (in-use role button is disabled)
    const deleteButtons = screen.getAllByRole('button', { name: 'Delete' });
    expect(deleteButtons[0]).toBeDisabled();
    expect(deleteButtons[1]).not.toBeDisabled();
    fireEvent.click(deleteButtons[1]!);
    await waitFor(() => expect(screen.getByText('Deleted custom role GUEST_AUDITOR.')).toBeInTheDocument());

    // Invite member & reassign member role
    fireEvent.change(screen.getByLabelText('Invite Email'), { target: { value: 'newta@uni.edu' } });
    fireEvent.change(screen.getByLabelText('Assign Role'), { target: { value: 'TA_GRADER' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Send Invite' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Invitation sent with role TA_GRADER.')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Role for user-1'), { target: { value: 'EXAM_CREATOR' } });
    await waitFor(() => expect(screen.getByText('Updated member role to EXAM_CREATOR.')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));
  });

  it('handles initial load errors, empty custom roles, and mutation failures', async () => {
    const client = {
      request: vi.fn(),
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error('load fail'))
        .mockResolvedValue({ status: 200, notModified: false, etag: null, data: { roles: [], items: [] } }),
      post: vi.fn().mockRejectedValue(
        new ProblemDetailError({
          type: 'about:blank',
          title: 'Conflict',
          status: 409,
          detail: 'Role already exists',
          code: 'ROLE_ALREADY_EXISTS',
        }),
      ),
      patch: vi.fn().mockRejectedValue(new Error('patch fail')),
      delete: vi.fn().mockRejectedValue(new Error('del fail')),
      put: vi.fn(),
    } as unknown as ApiClient;

    const { rerender } = render(<RoleMatrixBuilderView client={client} orgId="org-1" />);
    await waitFor(() => expect(screen.getByText('Failed to load roles and members')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }));

    rerender(<RoleMatrixBuilderView key="empty-roles" client={client} orgId="org-2" />);
    await waitFor(() =>
      expect(screen.getByText('No custom roles yet. Create one or clone a preset above.')).toBeInTheDocument(),
    );

    // Attempt create -> ProblemDetailError, non-Error permission validation failure, and plain Error save failure
    fireEvent.click(screen.getByRole('button', { name: 'New Custom Role' }));
    fireEvent.change(screen.getByLabelText('Role Key'), { target: { value: 'NEW_ROLE' } });
    fireEvent.change(screen.getByLabelText('Display Name'), { target: { value: 'New Role' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Create Custom Role' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Role already exists')).toBeInTheDocument());

    domainMockState.throwNonErrorOnce = true;
    fireEvent.submit(screen.getByRole('button', { name: 'Create Custom Role' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Invalid role permissions')).toBeInTheDocument());

    (client.post as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('network'));
    fireEvent.submit(screen.getByRole('button', { name: 'Create Custom Role' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to save role')).toBeInTheDocument());

    // Invite error
    fireEvent.change(screen.getByLabelText('Invite Email'), { target: { value: 'a@b.com' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Send Invite' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Role already exists')).toBeInTheDocument());

    // Also test delete & member assign errors with a custom role, plus ProblemDetailError on loadInitial
    (client.get as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(
        new ProblemDetailError({
          type: 'about:blank',
          title: 'Forbidden',
          status: 403,
          detail: 'Role list forbidden',
          code: 'FORBIDDEN',
        }),
      )
      .mockResolvedValueOnce({ status: 200, notModified: false, etag: null, data: { items: [] } })
      .mockResolvedValueOnce({
        status: 200,
        notModified: false,
        etag: null,
        data: { roles: [customUnused] },
      })
      .mockResolvedValueOnce({
        status: 200,
        notModified: false,
        etag: null,
        data: { items: [membersList[1]!] },
      });
    rerender(<RoleMatrixBuilderView key="err-roles-prob" client={client} orgId="org-3a" />);
    await waitFor(() => expect(screen.getByText('Role list forbidden')).toBeInTheDocument());

    rerender(<RoleMatrixBuilderView key="err-roles" client={client} orgId="org-3" />);
    await waitFor(() => expect(screen.getByText('Guest Auditor')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByText('Failed to delete role')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Role for user-2'), { target: { value: 'GUEST_AUDITOR' } });
    await waitFor(() => expect(screen.getByText('Failed to update member role')).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText('Invite Email'), { target: { value: 'x@y.com' } });
    (client.post as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('net err'));
    fireEvent.submit(screen.getByRole('button', { name: 'Send Invite' }).closest('form')!);
    await waitFor(() => expect(screen.getByText('Failed to invite member')).toBeInTheDocument());
    (client.delete as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ProblemDetailError({
        type: 'about:blank',
        title: 'In use',
        status: 409,
        detail: 'Cannot delete role in use',
        code: 'ROLE_IN_USE',
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByText('Cannot delete role in use')).toBeInTheDocument());
    (client.patch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ProblemDetailError({
        type: 'about:blank',
        title: 'Forbidden',
        status: 403,
        detail: 'Cannot demote last admin',
        code: 'LAST_ADMIN',
      }),
    );
    fireEvent.change(screen.getByLabelText('Role for user-2'), { target: { value: 'GUEST_AUDITOR' } });
    await waitFor(() => expect(screen.getByText('Cannot demote last admin')).toBeInTheDocument());
  });
});
