import type {
  AnyRoleKey,
  AssessmentEntity,
  AuthSessionResponse,
  NavigationMode,
  OrganizationEntity,
  SebUnsupportedOsPolicy,
  SebValidationMode,
  SebVerifyRequest,
  StartSessionResponse,
} from '@quizsentinel/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  Select,
  SentinelLogo,
  ThemeProvider,
  type BrandThemeOverrides,
  type QsTheme,
} from '@quizsentinel/ui';
import { LogOut, Moon, Sun } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  apiClient,
  clearAccessToken,
  ProblemDetailError,
  type ApiClient,
} from './lib/api-client.js';
import { purgeAllExamDrafts } from './lib/offline-store.js';
import { AdminDashboardView } from './views/AdminDashboardView.js';
import { AuthAndOnboardingView } from './views/AuthAndOnboardingView.js';
import {
  CandidatePreflightView,
  type CandidatePreflightAssessment,
  type SebLaunchData,
} from './views/CandidatePreflightView.js';
import {
  ExamFocusShell,
  type CodeRunResponse,
  type SubmitSessionResponse,
  type SyncSessionResponse,
} from './views/ExamFocusShell.js';
import { GradingAndAnalyticsView } from './views/GradingAndAnalyticsView.js';
import { LiveInvigilatorView } from './views/LiveInvigilatorView.js';
import { QuestionAndExamAuthoringView } from './views/QuestionAndExamAuthoringView.js';
import { RoleMatrixBuilderView } from './views/RoleMatrixBuilderView.js';
import { SettingsAndIntegrationsView } from './views/SettingsAndIntegrationsView.js';

export type AppView =
  | 'auth'
  | 'dashboard'
  | 'roles'
  | 'questions'
  | 'assessments'
  | 'invigilate'
  | 'grading'
  | 'settings'
  | 'audit'
  | 'candidate-portal'
  | 'preflight'
  | 'exam-focus';

export interface CandidateAssessmentSummary {
  readonly assessment_id: string;
  readonly title: string;
  readonly description: string;
  readonly scheduled_start_at_ms: number | null;
  readonly scheduled_end_at_ms: number | null;
  readonly duration_seconds: number;
  readonly navigation_mode: NavigationMode;
  readonly seb_required: boolean;
  readonly extra_time_seconds: number;
  readonly extra_time_percent: number;
}

interface CandidatePreflightApiResponse {
  readonly assessment_id: string;
  readonly title: string;
  readonly duration_seconds: number;
  readonly seb_required: boolean;
  readonly seb_validation_mode: SebValidationMode;
  readonly proctoring_enabled: boolean;
  readonly webcam_snapshots_enabled: boolean;
  readonly os_policy?: {
    readonly status?: string;
    readonly reason?: string;
  };
}

export interface AppProps {
  readonly client?: ApiClient;
  readonly initialSession?: AuthSessionResponse | null;
  readonly initialView?: AppView;
  readonly initialOrgId?: string;
  readonly initialAssessmentId?: string;
  readonly initialPreflightAssessment?: CandidatePreflightAssessment | null;
  readonly initialExamSession?: StartSessionResponse | null;
  readonly initialBrandOverrides?: BrandThemeOverrides;
  readonly clock?: () => number;
}

const STAFF_NAV_ITEMS: readonly { readonly id: AppView; readonly label: string }[] = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'roles', label: 'Roles & Users' },
  { id: 'questions', label: 'Authoring' },
  { id: 'invigilate', label: 'Invigilate' },
  { id: 'grading', label: 'Grading' },
  { id: 'settings', label: 'Settings' },
  { id: 'candidate-portal', label: 'Candidate Portal' },
];

export function App({
  client = apiClient,
  initialSession = null,
  initialView = 'auth',
  initialOrgId,
  initialAssessmentId = '',
  initialPreflightAssessment = null,
  initialExamSession = null,
  initialBrandOverrides,
  clock,
}: AppProps) {
  const [session, setSession] = useState<AuthSessionResponse | null>(initialSession);
  const [view, setView] = useState<AppView>(initialView);
  const [theme, setTheme] = useState<Extract<QsTheme, 'light' | 'dark'>>('light');
  const [orgId, setOrgId] = useState<string>(
    initialOrgId ?? initialSession?.memberships[0]?.org_id ?? '',
  );
  const [orgName, setOrgName] = useState<string>(
    initialSession?.memberships[0]?.org_slug ?? 'Organization Workspace',
  );
  const [activeRole, setActiveRole] = useState<AnyRoleKey>(
    initialSession?.memberships[0]?.role_key ?? 'CANDIDATE',
  );
  const [brandOverrides, setBrandOverrides] = useState<BrandThemeOverrides | undefined>(
    initialBrandOverrides,
  );

  const [orgAssessments, setOrgAssessments] = useState<readonly AssessmentEntity[]>([]);
  const [selectedAssessmentId, setSelectedAssessmentId] = useState<string>(initialAssessmentId);
  const [candidateAssessments, setCandidateAssessments] = useState<
    readonly CandidateAssessmentSummary[]
  >([]);
  const [preflightAssessment, setPreflightAssessment] =
    useState<CandidatePreflightAssessment | null>(initialPreflightAssessment);
  const [activeExamSession, setActiveExamSession] = useState<StartSessionResponse | null>(
    initialExamSession,
  );
  const [sebVerified, setSebVerified] = useState<boolean>(false);
  const [portalError, setPortalError] = useState<string | null>(null);
  const pendingSebVerifyRef = useRef<SebVerifyRequest | null>(null);

  useEffect(() => {
    if (view !== 'candidate-portal' || !session) {
      return;
    }
    let cancelled = false;
    async function loadCandidateList() {
      try {
        const res = await client.get<{ items: CandidateAssessmentSummary[] }>(
          '/candidate/assessments',
        );
        if (!cancelled) {
          setCandidateAssessments(res.data.items);
          setPortalError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setPortalError(
            err instanceof ProblemDetailError ? err.detail : 'Unable to load candidate assessments',
          );
        }
      }
    }
    void loadCandidateList();
    return () => {
      cancelled = true;
    };
  }, [client, session, view]);

  useEffect(() => {
    if (!orgId || (view !== 'invigilate' && view !== 'grading') || selectedAssessmentId) {
      return;
    }
    let cancelled = false;
    async function loadOrgAssessments() {
      try {
        const res = await client.get<{ items: AssessmentEntity[] }>(`/orgs/${orgId}/assessments`);
        if (!cancelled) {
          setOrgAssessments(res.data.items);
          if (res.data.items[0]) {
            setSelectedAssessmentId(res.data.items[0].id);
          }
        }
      } catch {
        // View components surface their own API error details.
      }
    }
    void loadOrgAssessments();
    return () => {
      cancelled = true;
    };
  }, [client, orgId, selectedAssessmentId, view]);

  function handleAuthenticated(nextSession: AuthSessionResponse) {
    setSession(nextSession);
    const primaryMembership = nextSession.memberships[0];
    if (primaryMembership) {
      setOrgId(primaryMembership.org_id);
      setOrgName(primaryMembership.org_slug);
      setActiveRole(primaryMembership.role_key);
      setView(primaryMembership.role_key === 'CANDIDATE' ? 'candidate-portal' : 'dashboard');
    } else {
      setView('auth');
    }
  }

  function handleOrgCreated(org: OrganizationEntity) {
    setOrgId(org.id);
    setOrgName(org.name);
    setActiveRole('ORG_ADMIN');
    setBrandOverrides({
      primary: org.branding_json.brand_primary,
      accent: org.branding_json.brand_accent,
    });
    setView('dashboard');
  }

  async function handleLogout() {
    try {
      await client.post('/auth/logout');
    } catch {
      // Proceed with client-side cleanup even if session already expired.
    }
    clearAccessToken();
    await purgeAllExamDrafts();
    pendingSebVerifyRef.current = null;
    setSession(null);
    setActiveExamSession(null);
    setPreflightAssessment(null);
    setSebVerified(false);
    setView('auth');
  }

  async function handleOpenPreflight(item: CandidateAssessmentSummary) {
    setPortalError(null);
    try {
      const res = await client.get<CandidatePreflightApiResponse>(
        `/candidate/assessments/${item.assessment_id}/preflight`,
      );
      const unsupportedOsPolicy: SebUnsupportedOsPolicy =
        res.data.os_policy?.status === 'bypassed_policy_override'
          ? 'FALLBACK_BROWSER_PROCTORED'
          : res.data.os_policy?.reason === 'LAB_DEVICE_REQUIRED'
            ? 'LAB_DEVICE_REQUIRED'
            : 'BLOCK_STRICT';
      setPreflightAssessment({
        assessment_id: item.assessment_id,
        title: res.data.title,
        description: item.description,
        duration_seconds: res.data.duration_seconds,
        extra_time_seconds: item.extra_time_seconds,
        extra_time_percent: item.extra_time_percent,
        navigation_mode: item.navigation_mode,
        passing_score_percent: 50,
        seb_required: res.data.seb_required,
        seb_validation_mode: res.data.seb_validation_mode,
        unsupported_os_policy: unsupportedOsPolicy,
        proctoring_enabled: res.data.proctoring_enabled,
        webcam_required: res.data.webcam_snapshots_enabled,
        proctoring_retention_days: 30,
        requires_access_code: false,
        scheduled_start_at_ms: item.scheduled_start_at_ms,
        scheduled_end_at_ms: item.scheduled_end_at_ms,
      });
      setView('preflight');
    } catch (err) {
      setPortalError(err instanceof ProblemDetailError ? err.detail : 'Preflight check failed');
    }
  }

  async function handleStartExamSession(assessmentId: string, accessCode?: string) {
    const body = accessCode ? { access_code: accessCode } : {};
    const res = await client.post<StartSessionResponse>(
      `/candidate/assessments/${assessmentId}/sessions`,
      body,
    );
    let sessionPayload = res.data;
    let verified = false;
    if (pendingSebVerifyRef.current) {
      await client.post(`/sessions/${res.data.session_id}/seb/verify`, pendingSebVerifyRef.current);
      pendingSebVerifyRef.current = null;
      const qRes = await client.get<{ questions: StartSessionResponse['questions'] }>(
        `/sessions/${res.data.session_id}/questions`,
      );
      sessionPayload = { ...res.data, questions: qRes.data.questions };
      verified = true;
    }
    setSebVerified(verified);
    setActiveExamSession(sessionPayload);
    setView('exam-focus');
  }

  if (view === 'exam-focus' && activeExamSession) {
    return (
      <ExamFocusShell
        session={activeExamSession}
        assessmentTitle={preflightAssessment?.title ?? 'Assessment'}
        sebVerified={sebVerified}
        clock={clock}
        onSyncSession={async (sid, payload) =>
          (await client.post<SyncSessionResponse>(`/sessions/${sid}/sync`, payload)).data
        }
        onCompleteSection={async (sid, secId) => {
          await client.post(`/sessions/${sid}/sections/${secId}/complete`);
        }}
        onRunCode={async (sid, payload) =>
          (await client.post<CodeRunResponse>(`/sessions/${sid}/code-runs`, payload)).data
        }
        onSubmitSession={async (sid, payload) =>
          (await client.post<SubmitSessionResponse>(`/sessions/${sid}/submit`, payload)).data
        }
        onLogout={handleLogout}
        onExitToPortal={() => {
          setActiveExamSession(null);
          setView('candidate-portal');
        }}
      />
    );
  }

  const assessmentOptions = orgAssessments.map((a) => ({ value: a.id, label: a.title }));

  return (
    <ThemeProvider theme={theme} brandOverrides={brandOverrides} className="qs-workspace">
      {view === 'auth' ? (
        <>
          {portalError ? (
            <div className="qs-auth-shell">
              <Alert tone="error" onDismiss={() => setPortalError(null)}>
                {portalError}
              </Alert>
            </div>
          ) : null}
          <AuthAndOnboardingView
            client={client}
            onAuthenticated={handleAuthenticated}
            onOrgCreated={handleOrgCreated}
            onNavigateExam={() => {
              if (session) {
                setView('candidate-portal');
              } else {
                setPortalError('Please sign in first to view your assigned assessments.');
              }
            }}
          />
        </>
      ) : (
        <>
          <header className="qs-workspace-header">
            <SentinelLogo size={26} />
            <nav aria-label="Workspace navigation" className="qs-workspace-nav">
              {STAFF_NAV_ITEMS.map((item) => (
                <Button
                  key={item.id}
                  size="sm"
                  variant={view === item.id ? 'primary' : 'ghost'}
                  onClick={() => setView(item.id)}
                >
                  {item.label}
                </Button>
              ))}
            </nav>
            <div className="qs-header-badges">
              <Badge tone="accent">{activeRole}</Badge>
              <Button
                size="sm"
                variant="secondary"
                aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
                onClick={() => setTheme((prev) => (prev === 'light' ? 'dark' : 'light'))}
              >
                {theme === 'light' ? (
                  <Moon size={14} aria-hidden="true" />
                ) : (
                  <Sun size={14} aria-hidden="true" />
                )}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => void handleLogout()}>
                <LogOut size={14} aria-hidden="true" />
                Sign Out
              </Button>
            </div>
          </header>

          <main className="qs-workspace-main">
            {portalError ? (
              <Alert tone="error" onDismiss={() => setPortalError(null)}>
                {portalError}
              </Alert>
            ) : null}

            {view === 'dashboard' && orgId ? (
              <AdminDashboardView
                client={client}
                orgId={orgId}
                orgName={orgName}
                activeRole={activeRole}
                onNavigate={(destination) => setView(destination as AppView)}
              />
            ) : null}

            {view === 'roles' && orgId ? (
              <RoleMatrixBuilderView client={client} orgId={orgId} />
            ) : null}

            {(view === 'questions' || view === 'assessments') && orgId ? (
              <QuestionAndExamAuthoringView client={client} orgId={orgId} />
            ) : null}

            {(view === 'invigilate' || view === 'grading') && orgId ? (
              <>
                {assessmentOptions.length > 0 ? (
                  <Select
                    label="Active Assessment"
                    options={assessmentOptions}
                    value={selectedAssessmentId}
                    onChange={(e) => setSelectedAssessmentId(e.target.value)}
                  />
                ) : null}
                {view === 'invigilate' && selectedAssessmentId ? (
                  <LiveInvigilatorView
                    client={client}
                    orgId={orgId}
                    assessmentId={selectedAssessmentId}
                  />
                ) : null}
                {view === 'grading' && selectedAssessmentId ? (
                  <GradingAndAnalyticsView
                    client={client}
                    orgId={orgId}
                    assessmentId={selectedAssessmentId}
                  />
                ) : null}
              </>
            ) : null}

            {(view === 'settings' || view === 'audit') && orgId ? (
              <SettingsAndIntegrationsView client={client} orgId={orgId} />
            ) : null}

            {view === 'candidate-portal' ? (
              <section className="qs-form" data-testid="candidate-portal-view">
                <h1>Assigned Assessments</h1>
                {candidateAssessments.length === 0 ? (
                  <Alert tone="info">No assigned assessments available right now.</Alert>
                ) : (
                  <div className="qs-role-grid">
                    {candidateAssessments.map((item) => (
                      <Card
                        key={item.assessment_id}
                        title={item.title}
                        subtitle={`${Math.round(item.duration_seconds / 60)} min · ${item.seb_required ? 'SEB Required' : 'Standard Browser'}`}
                        actions={
                          <Button size="sm" onClick={() => void handleOpenPreflight(item)}>
                            Launch Preflight
                          </Button>
                        }
                      >
                        <p>{item.description}</p>
                      </Card>
                    ))}
                  </div>
                )}
              </section>
            ) : null}

            {view === 'preflight' && preflightAssessment ? (
              <CandidatePreflightView
                assessment={preflightAssessment}
                onRequestSebLaunch={async (id) =>
                  (
                    await client.post<SebLaunchData>(
                      `/candidate/assessments/${id}/seb-launch`,
                    )
                  ).data
                }
                onVerifySebEntry={async (payload) => {
                  pendingSebVerifyRef.current = payload;
                }}
                onStartSession={handleStartExamSession}
                onBack={() => setView('candidate-portal')}
              />
            ) : null}
          </main>
        </>
      )}
    </ThemeProvider>
  );
}
