import type {
  NavigationMode,
  SebLaunchResponseSchema,
  SebUnsupportedOsPolicy,
  SebValidationMode,
  SebVerifyRequest,
} from '@quizsentinel/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  Input,
  SentinelLogo,
} from '@quizsentinel/ui';
import {
  Camera,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import type { z } from 'zod';
import {
  buildSebVerifyRequest,
  captureSebKeysAndSanitizeUrl,
  probeSystemCompatibility,
  type SebWindowLike,
  type SystemCompatibilityProbe,
} from '../lib/seb-bridge.js';

export type SebLaunchData = z.infer<typeof SebLaunchResponseSchema>;

export interface CandidatePreflightAssessment {
  readonly assessment_id: string;
  readonly title: string;
  readonly description: string;
  readonly duration_seconds: number;
  readonly extra_time_seconds: number;
  readonly extra_time_percent: number;
  readonly navigation_mode: NavigationMode;
  readonly passing_score_percent: number;
  readonly seb_required: boolean;
  readonly seb_validation_mode: SebValidationMode;
  readonly unsupported_os_policy: SebUnsupportedOsPolicy;
  readonly proctoring_enabled: boolean;
  readonly webcam_required: boolean;
  readonly proctoring_retention_days: number;
  readonly requires_access_code: boolean;
  readonly scheduled_start_at_ms: number | null;
  readonly scheduled_end_at_ms: number | null;
}

export interface CandidatePreflightViewProps {
  readonly assessment: CandidatePreflightAssessment;
  readonly onRequestSebLaunch?: (assessmentId: string) => Promise<SebLaunchData>;
  readonly onVerifySebEntry?: (payload: SebVerifyRequest) => Promise<void>;
  readonly onStartSession: (assessmentId: string, accessCode?: string) => Promise<void>;
  readonly onBack?: () => void;
  readonly win?: SebWindowLike;
  readonly indexedDb?: IDBFactory | null;
  readonly nowMs?: number;
}

function formatMinutesLabel(seconds: number): string {
  const mins = Math.round(seconds / 60);
  return `${mins} min`;
}

function describeNavigationMode(mode: NavigationMode): string {
  if (mode === 'sequential') {
    return 'Sequential (forward-only; previous questions cannot be revisited)';
  }
  if (mode === 'section_locked') {
    return 'Section-locked (sections lock permanently once completed)';
  }
  return 'Free navigation across all questions';
}

export function CandidatePreflightView({
  assessment,
  onRequestSebLaunch,
  onVerifySebEntry,
  onStartSession,
  onBack,
  win,
  indexedDb,
  nowMs = Date.now(),
}: CandidatePreflightViewProps) {
  const runProbe = useCallback(
    (): SystemCompatibilityProbe =>
      probeSystemCompatibility({
        sebRequired: assessment.seb_required,
        unsupportedOsPolicy: assessment.unsupported_os_policy,
        win,
        indexedDb,
      }),
    [assessment.seb_required, assessment.unsupported_os_policy, win, indexedDb],
  );

  const [probe, setProbe] = useState<SystemCompatibilityProbe>(runProbe);
  const [consentAccepted, setConsentAccepted] = useState<boolean>(!assessment.proctoring_enabled);
  const [cameraStatus, setCameraStatus] = useState<'idle' | 'verified' | 'error'>('idle');
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [sebLaunch, setSebLaunch] = useState<SebLaunchData | null>(null);
  const [accessCode, setAccessCode] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    setProbe(runProbe());
  }, [runProbe]);

  const totalExtraSeconds =
    Math.round((assessment.duration_seconds * assessment.extra_time_percent) / 100) +
    assessment.extra_time_seconds;

  const isBeforeWindow =
    assessment.scheduled_start_at_ms !== null && nowMs < assessment.scheduled_start_at_ms;
  const isAfterWindow =
    assessment.scheduled_end_at_ms !== null && nowMs > assessment.scheduled_end_at_ms;
  const windowOpen = !isBeforeWindow && !isAfterWindow;

  const handleRerunChecks = () => {
    setProbe(runProbe());
    setErrorMessage(null);
  };

  const handleTestCamera = async () => {
    setCameraError(null);
    const mediaDevices = win
      ? win.navigator?.mediaDevices
      : globalThis.navigator?.mediaDevices;
    const getUserMedia = mediaDevices?.getUserMedia as
      | ((constraints: MediaStreamConstraints) => Promise<MediaStream>)
      | undefined;

    if (typeof getUserMedia !== 'function') {
      setCameraStatus('error');
      setCameraError('Camera API is unavailable in this browser.');
      return;
    }

    try {
      const stream = await getUserMedia.call(mediaDevices, { video: true });
      for (const track of stream.getTracks()) {
        track.stop();
      }
      setCameraStatus('verified');
    } catch (err) {
      setCameraStatus('error');
      setCameraError(err instanceof Error ? err.message : 'Camera permission denied');
    }
  };

  const handlePrepareSebLaunch = async () => {
    if (!onRequestSebLaunch) {
      return;
    }
    setBusy(true);
    setErrorMessage(null);
    try {
      const data = await onRequestSebLaunch(assessment.assessment_id);
      setSebLaunch(data);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to generate SEB launch package');
    } finally {
      setBusy(false);
    }
  };

  const handleStartExam = async () => {
    setBusy(true);
    setErrorMessage(null);
    try {
      if (assessment.seb_required && probe.sebRuntime.isInsideSeb && onVerifySebEntry) {
        const captured = await captureSebKeysAndSanitizeUrl({ win });
        const verifyPayload = buildSebVerifyRequest(captured);
        if (verifyPayload !== null) {
          await onVerifySebEntry(verifyPayload);
        }
      }
      await onStartSession(
        assessment.assessment_id,
        accessCode.trim().length > 0 ? accessCode.trim() : undefined,
      );
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to start exam session');
    } finally {
      setBusy(false);
    }
  };

  const needsSebLaunchStep =
    assessment.seb_required &&
    !probe.sebRuntime.isInsideSeb &&
    probe.osProbe.policyEvaluation.status === 'supported';

  const canStartNow =
    probe.canProceed &&
    windowOpen &&
    consentAccepted &&
    (!assessment.webcam_required || cameraStatus === 'verified') &&
    !needsSebLaunchStep;

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <SentinelLogo size={28} />
          <div>
            <h1 className="text-xl font-bold">{assessment.title}</h1>
            <p className="text-sm text-[var(--qs-text-secondary)]">
              Candidate Instructions &amp; System Preflight
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={assessment.seb_required ? 'primary' : 'neutral'}>
            {assessment.seb_required ? 'SEB Protected' : 'Standard Browser'}
          </Badge>
          {onBack ? (
            <Button variant="secondary" size="sm" onClick={onBack}>
              Back to Exams
            </Button>
          ) : null}
        </div>
      </header>

      {errorMessage ? (
        <Alert tone="error" title="Preflight Error" onDismiss={() => setErrorMessage(null)}>
          {errorMessage}
        </Alert>
      ) : null}

      {isBeforeWindow ? (
        <Alert tone="info" title="Assessment Not Yet Open">
          Scheduled start: {new Date(assessment.scheduled_start_at_ms!).toUTCString()}
        </Alert>
      ) : null}

      {isAfterWindow ? (
        <Alert tone="warning" title="Assessment Window Closed">
          The scheduled submission window for this assessment has ended.
        </Alert>
      ) : null}

      <Card
        title="1. Exam Instructions & Rules"
        subtitle="Review timing, accommodations, and navigation rules before starting."
      >
        {assessment.description ? (
          <p className="mb-4 text-sm text-[var(--qs-text-secondary)]">{assessment.description}</p>
        ) : null}
        <dl className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-semibold">Duration</dt>
            <dd>
              {formatMinutesLabel(assessment.duration_seconds)}
              {totalExtraSeconds > 0
                ? ` (+${formatMinutesLabel(totalExtraSeconds)} accommodation)`
                : ''}
            </dd>
          </div>
          <div>
            <dt className="font-semibold">Passing Score</dt>
            <dd>{assessment.passing_score_percent}%</dd>
          </div>
          <div className="sm:col-span-2">
            <dt className="font-semibold">Navigation Mode</dt>
            <dd>{describeNavigationMode(assessment.navigation_mode)}</dd>
          </div>
        </dl>
      </Card>

      <Card
        title="2. System Compatibility Check"
        subtitle="Verifies OS compatibility, Safe Exam Browser runtime, encrypted offline storage, and media devices."
        actions={
          <Button variant="secondary" size="sm" onClick={handleRerunChecks}>
            <RefreshCw size={14} aria-hidden="true" />
            Re-run Check
          </Button>
        }
      >
        <ul className="flex flex-col gap-3 text-sm" aria-label="Compatibility check results">
          <li className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--qs-border-default)] pb-2">
            <div>
              <strong>Operating System:</strong>{' '}
              <span className="uppercase">{probe.osProbe.os}</span>
              {probe.osProbe.flagMessage ? (
                <p className="mt-1 text-[var(--qs-error-text)]">{probe.osProbe.flagMessage}</p>
              ) : null}
            </div>
            <Badge
              tone={
                probe.osProbe.isOfficialSebSupported
                  ? 'success'
                  : probe.osProbe.policyEvaluation.allowed
                    ? 'warning'
                    : 'error'
              }
            >
              {probe.osProbe.isOfficialSebSupported
                ? 'Supported'
                : probe.osProbe.policyEvaluation.allowed
                  ? 'Fallback Override Allowed'
                  : 'Unsupported / Blocked'}
            </Badge>
          </li>

          <li className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--qs-border-default)] pb-2">
            <div>
              <strong>Safe Exam Browser Runtime:</strong>{' '}
              {probe.sebRuntime.isInsideSeb
                ? `Detected (${probe.sebRuntime.sebVersion ?? 'SEB Client'})`
                : 'Standard Browser'}
            </div>
            <Badge
              tone={
                probe.sebRuntime.isInsideSeb || !assessment.seb_required ? 'success' : 'warning'
              }
            >
              {probe.sebRuntime.isInsideSeb
                ? 'Inside SEB'
                : assessment.seb_required
                  ? 'SEB Launch Required'
                  : 'Optional'}
            </Badge>
          </li>

          <li className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <strong>Encrypted Offline Draft Store:</strong>{' '}
              {probe.indexedDbReady
                ? 'IndexedDB (qs_exam_runtime_v1) + AES-GCM Ready'
                : 'In-Memory Encrypted Fallback (IndexedDB unavailable)'}
            </div>
            <Badge tone={probe.webCryptoReady ? 'success' : 'error'}>
              {probe.webCryptoReady ? 'WebCrypto Ready' : 'WebCrypto Unavailable'}
            </Badge>
          </li>
        </ul>

        {!probe.osProbe.policyEvaluation.allowed && assessment.seb_required ? (
          <Alert tone="error" title="SEB Unsupported on This OS" className="mt-4">
            {probe.osProbe.flagMessage} Policy ({assessment.unsupported_os_policy}) requires a
            supported Windows, macOS, or iPadOS/iOS device.
          </Alert>
        ) : null}

        {probe.osProbe.policyEvaluation.status === 'bypassed_policy_override' &&
        assessment.seb_required ? (
          <Alert tone="warning" title="Browser Proctored Fallback Active" className="mt-4">
            Official SEB is unavailable on {probe.osProbe.os}. Continuing logs a
            SEB_BYPASSED_POLICY_OVERRIDE audit event for invigilator review.
          </Alert>
        ) : null}
      </Card>

      {assessment.proctoring_enabled ? (
        <Card
          title="3. Proctoring Disclosure & Camera Check"
          subtitle="Proctoring telemetry is strictly advisory — automated fail is prohibited."
        >
          <p className="mb-3 text-sm text-[var(--qs-text-secondary)]">
            Focus transitions and periodic snapshots (if enabled) are retained for{' '}
            <strong>{assessment.proctoring_retention_days} days</strong> and reviewed exclusively by
            human invigilators. You have a 7-day appeal right on any integrity flag.
          </p>
          <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={consentAccepted}
              onChange={(e) => setConsentAccepted(e.target.checked)}
            />
            <span>
              I acknowledge the proctoring disclosure and consent to session telemetry
              {assessment.webcam_required ? ' and webcam checks' : ''}.
            </span>
          </label>
          {assessment.webcam_required ? (
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="secondary"
                size="sm"
                disabled={!consentAccepted}
                onClick={handleTestCamera}
              >
                <Camera size={14} aria-hidden="true" />
                Test Camera
              </Button>
              {cameraStatus === 'verified' ? (
                <Badge tone="success">
                  <CheckCircle2 size={14} aria-hidden="true" />
                  Camera Verified
                </Badge>
              ) : null}
              {cameraStatus === 'error' ? (
                <Badge tone="error">
                  <ShieldAlert size={14} aria-hidden="true" />
                  {cameraError}
                </Badge>
              ) : null}
            </div>
          ) : null}
        </Card>
      ) : null}

      <Card
        title={
          needsSebLaunchStep
            ? 'Launch Safe Exam Browser'
            : 'Ready to Begin Assessment'
        }
      >
        {needsSebLaunchStep ? (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-[var(--qs-text-secondary)]">
              This assessment requires Safe Exam Browser ({assessment.seb_validation_mode}). Generate
              a single-use launch package and open it with SEB.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button
                variant="primary"
                size="exam"
                loading={busy}
                disabled={!windowOpen || !consentAccepted}
                onClick={handlePrepareSebLaunch}
              >
                <ShieldCheck size={16} aria-hidden="true" />
                Generate SEB Launch Package
              </Button>
              {sebLaunch ? (
                <>
                  <a href={sebLaunch.sebs_uri} className="qs-btn qs-btn--primary qs-btn--exam">
                    <ExternalLink size={16} aria-hidden="true" />
                    Launch via sebs://
                  </a>
                  <a
                    href={sebLaunch.download_url}
                    download="quizsentinel-exam.seb"
                    className="qs-btn qs-btn--secondary qs-btn--exam"
                  >
                    <Download size={16} aria-hidden="true" />
                    Download .seb Config
                  </a>
                </>
              ) : null}
            </div>
            <details className="text-sm text-[var(--qs-text-secondary)]">
              <summary className="cursor-pointer font-semibold">
                SEB Launch Troubleshooting
              </summary>
              <p className="mt-2">
                If clicking the sebs:// link does not open Safe Exam Browser automatically, download
                the .seb configuration file and double-click it to launch your locked session.
              </p>
            </details>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {assessment.requires_access_code ? (
              <Input
                label="Exam Access Code"
                value={accessCode}
                onChange={(e) => setAccessCode(e.target.value)}
                placeholder="Enter proctor access code"
              />
            ) : null}
            <div>
              <Button
                variant="primary"
                size="exam"
                loading={busy}
                disabled={!canStartNow}
                onClick={handleStartExam}
              >
                <ShieldCheck size={16} aria-hidden="true" />
                Start Exam
              </Button>
            </div>
          </div>
        )}
      </Card>
    </main>
  );
}
