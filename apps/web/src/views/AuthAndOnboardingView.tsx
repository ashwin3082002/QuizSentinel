import type { AuthSessionResponse, OrganizationEntity, PlanTier } from '@quizsentinel/contracts';
import { computeContrastRatio } from '@quizsentinel/domain';
import { Alert, Badge, Button, Card, Input, Select, SentinelLogo } from '@quizsentinel/ui';
import { ShieldCheck, Sparkles, Wifi } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { apiClient, ProblemDetailError, setAccessToken, type ApiClient } from '../lib/api-client.js';

export type AuthOnboardingMode = 'landing' | 'login' | 'register' | 'mfa' | 'onboarding';

export interface AuthAndOnboardingViewProps {
  readonly client?: ApiClient;
  readonly initialMode?: AuthOnboardingMode;
  readonly onAuthenticated?: (session: AuthSessionResponse) => void;
  readonly onOrgCreated?: (org: OrganizationEntity) => void;
  readonly onNavigateExam?: () => void;
}

const PLAN_OPTIONS = [
  { value: 'free', label: 'Free ($0/mo Pilot)' },
  { value: 'starter', label: 'Starter' },
  { value: 'institution', label: 'Institution' },
  { value: 'enterprise', label: 'Enterprise' },
] as const;

const REGION_OPTIONS = [
  { value: 'EU', label: 'EU (Frankfurt)' },
  { value: 'US', label: 'US (Virginia)' },
  { value: 'IN', label: 'IN (Mumbai)' },
  { value: 'AU', label: 'AU (Sydney)' },
] as const;

const MFA_METHODS = [
  { value: 'totp', label: 'Authenticator App (TOTP)' },
  { value: 'backup_code', label: 'Recovery Backup Code' },
] as const;

function safeContrast(hex: string): number | null {
  try {
    return computeContrastRatio(hex, '#FFFFFF');
  } catch {
    return null;
  }
}

export function AuthAndOnboardingView({
  client = apiClient,
  initialMode = 'landing',
  onAuthenticated,
  onOrgCreated,
  onNavigateExam,
}: AuthAndOnboardingViewProps) {
  const [mode, setMode] = useState<AuthOnboardingMode>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [inviteToken, setInviteToken] = useState('');
  const [mfaChallengeToken, setMfaChallengeToken] = useState('');
  const [mfaCode, setMfaCode] = useState('');
  const [mfaMethod, setMfaMethod] = useState<'totp' | 'backup_code'>('totp');

  // 3-step onboarding wizard state
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1);
  const [orgName, setOrgName] = useState('');
  const [orgSlug, setOrgSlug] = useState('');
  const [region, setRegion] = useState('EU');
  const [planTier, setPlanTier] = useState<PlanTier>('free');
  const [adminEmail, setAdminEmail] = useState('');
  const [requireStaffMfa, setRequireStaffMfa] = useState(true);
  const [brandPrimary, setBrandPrimary] = useState('#1D4ED8');
  const [brandAccent, setBrandAccent] = useState('#0F766E');

  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const primaryContrast = safeContrast(brandPrimary);
  const accentContrast = safeContrast(brandAccent);
  const contrastValid =
    primaryContrast !== null &&
    accentContrast !== null &&
    primaryContrast >= 4.5 &&
    accentContrast >= 4.5;

  async function handleLogin(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await client.post<AuthSessionResponse>('/auth/login', { email, password });
      if (res.data.mfa_required) {
        setMfaChallengeToken(res.data.mfa_challenge_token ?? '');
        setMode('mfa');
      } else {
        setAccessToken(res.data.access_token ?? null);
        onAuthenticated?.(res.data);
        if (res.data.memberships.length === 0) {
          setMode('onboarding');
        }
      }
    } catch (err) {
      setErrorMessage(err instanceof ProblemDetailError ? err.detail : 'Unable to sign in');
    } finally {
      setBusy(false);
    }
  }

  async function handleRegister(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    try {
      const payload = {
        email,
        password,
        display_name: displayName,
        ...(inviteToken.trim() ? { org_invite_token: inviteToken.trim() } : {}),
      };
      const res = await client.post<AuthSessionResponse>('/auth/register', payload);
      setAccessToken(res.data.access_token ?? null);
      setStatusMessage('Account created. Continue to organization setup.');
      onAuthenticated?.(res.data);
      setMode('onboarding');
    } catch (err) {
      setErrorMessage(err instanceof ProblemDetailError ? err.detail : 'Registration failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleMfaVerify(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setErrorMessage(null);
    try {
      const res = await client.post<AuthSessionResponse>('/auth/mfa/verify', {
        challenge_token: mfaChallengeToken,
        code: mfaCode,
        method: mfaMethod,
      });
      setAccessToken(res.data.access_token ?? null);
      onAuthenticated?.(res.data);
      if (res.data.memberships.length === 0) {
        setMode('onboarding');
      }
    } catch (err) {
      setErrorMessage(err instanceof ProblemDetailError ? err.detail : 'MFA verification failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateOrg(event: FormEvent) {
    event.preventDefault();
    if (!contrastValid) {
      setErrorMessage('Brand colors must achieve at least 4.50:1 WCAG AA contrast on #FFFFFF.');
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const created = await client.post<{ organization: OrganizationEntity; admin_user_id: string }>(
        '/platform/orgs',
        {
          slug: orgSlug,
          name: orgName,
          data_residency_region: region,
          plan_tier: planTier,
          admin_email: adminEmail || email,
        },
      );
      const updated = await client.patch<{ organization: OrganizationEntity }>(
        `/orgs/${created.data.organization.id}`,
        {
          branding: {
            brand_primary: brandPrimary,
            brand_accent: brandAccent,
          },
          security_policy: {
            require_staff_mfa: requireStaffMfa,
          },
        },
      );
      setStatusMessage(`Organization ${updated.data.organization.name} provisioned.`);
      onOrgCreated?.(updated.data.organization);
    } catch (err) {
      setErrorMessage(err instanceof ProblemDetailError ? err.detail : 'Organization creation failed');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="qs-auth-shell" data-testid="auth-onboarding-view">
      <header className="qs-auth-header">
        <SentinelLogo size={28} />
        <nav aria-label="Account navigation" className="qs-auth-nav">
          <Button variant="ghost" size="sm" onClick={() => setMode('landing')}>
            Home
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setMode('login')}>
            Sign In
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setMode('register')}>
            Register
          </Button>
          <Button variant="primary" size="sm" onClick={() => setMode('onboarding')}>
            Org Wizard
          </Button>
        </nav>
      </header>

      {errorMessage ? (
        <Alert tone="error" title="Action could not be completed" onDismiss={() => setErrorMessage(null)}>
          {errorMessage}
        </Alert>
      ) : null}

      {statusMessage ? (
        <Alert tone="success" onDismiss={() => setStatusMessage(null)}>
          {statusMessage}
        </Alert>
      ) : null}

      {mode === 'landing' ? (
        <main className="qs-landing">
          <section className="qs-hero">
            <Badge tone="accent">MPL-2.0 Open Assessment Platform</Badge>
            <h1>Calm, verifiable assessments without vendor lock-in.</h1>
            <p>
              Exam Focus mode, dual Safe Exam Browser verification, offline encrypted drafting, and
              human-in-the-loop integrity review.
            </p>
            <div className="qs-hero__ctas">
              <Button variant="primary" onClick={() => setMode('onboarding')}>
                Start Free Org
              </Button>
              <Button variant="secondary" onClick={() => onNavigateExam?.()}>
                Take an Exam
              </Button>
            </div>
          </section>

          <section className="qs-pillars" aria-label="Platform pillars">
            <Card title="Calm Exam Focus">
              <Sparkles size={18} aria-hidden="true" />
              <p>WCAG 2.2 AAA question prose on warm alabaster canvas with 44x44px hit targets.</p>
            </Card>
            <Card title="Defense-in-Depth SEB">
              <ShieldCheck size={18} aria-hidden="true" />
              <p>Dynamic Config Key + JS API verification with zero automated candidate auto-fails.</p>
            </Card>
            <Card title="Offline Resilient">
              <Wifi size={18} aria-hidden="true" />
              <p>WebCrypto AES-GCM IndexedDB buffering keeps answers safe through campus Wi-Fi drops.</p>
            </Card>
          </section>
        </main>
      ) : null}

      {mode === 'login' ? (
        <main>
          <Card title="Sign in to QuizSentinel" subtitle="Password-manager paste is enabled for accessibility">
            <form onSubmit={handleLogin} className="qs-form">
              <Input
                label="Work or Student Email"
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <Input
                label="Password"
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <Button type="submit" loading={busy}>
                Sign In
              </Button>
            </form>
          </Card>
        </main>
      ) : null}

      {mode === 'register' ? (
        <main>
          <Card title="Create an account" subtitle="Minimum 12-character password per RFC 9106 / Argon2id policy">
            <form onSubmit={handleRegister} className="qs-form">
              <Input
                label="Full Name"
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
              <Input
                label="Email Address"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <Input
                label="Password"
                type="password"
                minLength={12}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <Input
                label="Organization Invite Token (optional)"
                value={inviteToken}
                onChange={(e) => setInviteToken(e.target.value)}
              />
              <Button type="submit" loading={busy}>
                Create Account
              </Button>
            </form>
          </Card>
        </main>
      ) : null}

      {mode === 'mfa' ? (
        <main>
          <Card title="Two-Factor Verification" subtitle="Enter a code from your authenticator or recovery list">
            <form onSubmit={handleMfaVerify} className="qs-form">
              <Select
                label="Verification Method"
                options={MFA_METHODS}
                value={mfaMethod}
                onChange={(e) => setMfaMethod(e.target.value as 'totp' | 'backup_code')}
              />
              <Input
                label="Verification Code"
                required
                value={mfaCode}
                onChange={(e) => setMfaCode(e.target.value)}
              />
              <Button type="submit" loading={busy}>
                Verify MFA
              </Button>
            </form>
          </Card>
        </main>
      ) : null}

      {mode === 'onboarding' ? (
        <main>
          <Card
            title={`Organization Onboarding — Step ${wizardStep} of 3`}
            subtitle="3-step setup: Identity, Security Defaults, and Safe WCAG AA Branding"
          >
            <form onSubmit={handleCreateOrg} className="qs-form">
              {wizardStep === 1 ? (
                <div className="qs-wizard-step">
                  <Input
                    label="Organization Name"
                    required
                    value={orgName}
                    onChange={(e) => setOrgName(e.target.value)}
                  />
                  <Input
                    label="Organization Slug"
                    hint="Lowercase letters, numbers, and hyphens only"
                    required
                    value={orgSlug}
                    onChange={(e) => setOrgSlug(e.target.value)}
                  />
                  <Select
                    label="Data Residency Region"
                    options={REGION_OPTIONS}
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                  />
                  <Input
                    label="Primary Admin Email"
                    type="email"
                    required
                    value={adminEmail}
                    onChange={(e) => setAdminEmail(e.target.value)}
                  />
                  <Button type="button" onClick={() => setWizardStep(2)}>
                    Continue to Defaults
                  </Button>
                </div>
              ) : null}

              {wizardStep === 2 ? (
                <div className="qs-wizard-step">
                  <Select
                    label="Plan Tier"
                    options={PLAN_OPTIONS}
                    value={planTier}
                    onChange={(e) => setPlanTier(e.target.value as PlanTier)}
                  />
                  <label className="qs-checkbox">
                    <input
                      type="checkbox"
                      checked={requireStaffMfa}
                      onChange={(e) => setRequireStaffMfa(e.target.checked)}
                    />
                    <span>Enforce mandatory MFA for Org Staff &amp; Invigilators</span>
                  </label>
                  <div className="qs-wizard-actions">
                    <Button variant="secondary" type="button" onClick={() => setWizardStep(1)}>
                      Back
                    </Button>
                    <Button type="button" onClick={() => setWizardStep(3)}>
                      Continue to Safe Branding
                    </Button>
                  </div>
                </div>
              ) : null}

              {wizardStep === 3 ? (
                <div className="qs-wizard-step">
                  <Input
                    label="Brand Primary Color (Hex)"
                    value={brandPrimary}
                    onChange={(e) => setBrandPrimary(e.target.value)}
                    error={
                      primaryContrast === null || primaryContrast < 4.5
                        ? 'Must achieve >= 4.50:1 contrast against #FFFFFF'
                        : undefined
                    }
                  />
                  <Input
                    label="Brand Accent Color (Hex)"
                    value={brandAccent}
                    onChange={(e) => setBrandAccent(e.target.value)}
                    error={
                      accentContrast === null || accentContrast < 4.5
                        ? 'Must achieve >= 4.50:1 contrast against #FFFFFF'
                        : undefined
                    }
                  />
                  <div className="qs-contrast-summary" role="status" aria-live="polite">
                    <Badge tone={contrastValid ? 'success' : 'error'}>
                      {contrastValid ? 'WCAG AA Pass (>= 4.50:1)' : 'Contrast Check Failed'}
                    </Badge>
                    <span>
                      Primary: {primaryContrast !== null ? `${primaryContrast}:1` : 'Invalid'} · Accent:{' '}
                      {accentContrast !== null ? `${accentContrast}:1` : 'Invalid'}
                    </span>
                  </div>
                  <p className="qs-field__hint">
                    Candidate Exam Focus mode remains locked to warm alabaster (#FAF9F5) for readability.
                  </p>
                  <div className="qs-wizard-actions">
                    <Button variant="secondary" type="button" onClick={() => setWizardStep(2)}>
                      Back
                    </Button>
                    <Button type="submit" loading={busy} disabled={!contrastValid}>
                      Complete Organization Setup
                    </Button>
                  </div>
                </div>
              ) : null}
            </form>
          </Card>
        </main>
      ) : null}
    </div>
  );
}
