import type { ProctoringEventEntity } from '@quizsentinel/contracts';
import { Alert, Badge, Button, Card, Input } from '@quizsentinel/ui';
import { Clock, MessageSquareWarning, ShieldCheck } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiClient, ProblemDetailError, type ApiClient } from '../lib/api-client.js';

export interface LiveSessionSummary {
  readonly session_id: string;
  readonly candidate_user_id: string;
  readonly session_state: string;
  readonly seb_verified: boolean;
  readonly last_heartbeat_at_ms: number;
  readonly flag_count: number;
}

export interface LiveDeltaPayload {
  readonly latest_seq: number;
  readonly sessions: readonly LiveSessionSummary[];
}

export interface LiveInvigilatorViewProps {
  readonly client?: ApiClient;
  readonly orgId: string;
  readonly assessmentId: string;
  readonly assessmentTitle?: string;
  readonly transportMode?: 'delta-sync' | 'ws';
  readonly initialSessions?: readonly LiveSessionSummary[];
  readonly initialEvents?: readonly ProctoringEventEntity[];
}

export function LiveInvigilatorView({
  client = apiClient,
  orgId,
  assessmentId,
  assessmentTitle = 'Live Proctored Exam',
  transportMode = 'delta-sync',
  initialSessions,
  initialEvents = [],
}: LiveInvigilatorViewProps) {
  const [sessions, setSessions] = useState<readonly LiveSessionSummary[]>(initialSessions ?? []);
  const [latestSeq, setLatestSeq] = useState(0);
  const [etag, setEtag] = useState<string | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(
    initialSessions?.[0]?.session_id ?? null,
  );
  const [events, setEvents] = useState<readonly ProctoringEventEntity[]>(initialEvents);

  const [warningText, setWarningText] = useState('');
  const [pauseOnWarn, setPauseOnWarn] = useState(false);
  const [addedSeconds, setAddedSeconds] = useState(300);
  const [extensionReason, setExtensionReason] = useState('Approved accommodation / technical grace');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  async function pollDelta() {
    try {
      const res = await client.get<LiveDeltaPayload>(
        `/orgs/${orgId}/assessments/${assessmentId}/proctoring/live-delta?since_seq=${latestSeq}`,
        { etag },
      );
      if (!res.notModified) {
        setSessions(res.data.sessions);
        setLatestSeq(res.data.latest_seq);
        setEtag(res.etag);
        if (!selectedSessionId && res.data.sessions[0]) {
          setSelectedSessionId(res.data.sessions[0].session_id);
        }
      }
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Unable to fetch live delta');
    }
  }

  useEffect(() => {
    if (initialSessions) {
      return;
    }
    void pollDelta();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orgId, assessmentId]);

  function selectSession(sessionId: string) {
    setSelectedSessionId(sessionId);
  }

  async function handleSendWarning(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/assessments/${assessmentId}/proctoring/warnings`, {
        exam_session_id: selectedSessionId!,
        message: warningText,
        pause_session: pauseOnWarn,
      });
      setWarningText('');
      setStatusMessage('Warning dispatched to candidate session.');
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to dispatch warning');
    } finally {
      setBusy(false);
    }
  }

  async function handleExtendTime(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/assessments/${assessmentId}/proctoring/extend-time`, {
        exam_session_id: selectedSessionId!,
        added_seconds: addedSeconds,
        reason: extensionReason,
      });
      setStatusMessage(`Granted +${addedSeconds}s extension (audited).`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to extend time');
    } finally {
      setBusy(false);
    }
  }

  async function handleReviewFlag(flagId: string, decision: 'clear' | 'confirm_flag') {
    setBusy(true);
    setError(null);
    try {
      await client.post(
        `/orgs/${orgId}/assessments/${assessmentId}/proctoring/flags/${flagId}/review`,
        {
          exam_session_id: selectedSessionId!,
          decision,
          notes:
            decision === 'clear'
              ? 'Human reviewer cleared advisory flag.'
              : 'Flagged for post-exam human appeal adjudication.',
        },
      );
      setStatusMessage(`Flag ${flagId} marked as ${decision}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to review flag');
    } finally {
      setBusy(false);
    }
  }

  const activeCount = sessions.filter((s) => s.session_state === 'active').length;
  const flaggedCount = sessions.filter((s) => s.flag_count > 0).length;
  const submittedCount = sessions.filter((s) => s.session_state === 'submitted').length;
  const selectedSession = sessions.find((s) => s.session_id === selectedSessionId) ?? null;
  const visibleEvents = selectedSession
    ? events.filter((ev) => ev.exam_session_id === selectedSession.session_id)
    : [];

  return (
    <div className="qs-invigilator-view" data-testid="live-invigilator-view">
      <header className="qs-section-header">
        <div>
          <h1>LIVE: {assessmentTitle}</h1>
          <p className="qs-field__hint">
            Advisory telemetry only — automated failure is architecturally prohibited; human review required.
          </p>
        </div>
        <div className="qs-header-badges">
          <Badge tone={transportMode === 'ws' ? 'success' : 'info'}>
            {transportMode === 'ws' ? 'Live: wss://' : 'Delta Sync: ETag/304'}
          </Badge>
          <Button size="sm" variant="secondary" onClick={() => void pollDelta()}>
            Refresh Delta
          </Button>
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

      <div className="qs-summary-strip" role="status">
        <Badge tone="success">Active: {activeCount}</Badge>
        <Badge tone="warning">Flagged: {flaggedCount}</Badge>
        <Badge tone="neutral">Submitted: {submittedCount}</Badge>
      </div>

      <div className="qs-split-grid">
        <Card title="Candidate Roster" subtitle="Sorted by active state and advisory flags">
          {sessions.length === 0 ? (
            <Alert tone="info">No active candidate sessions yet.</Alert>
          ) : (
            <table className="qs-table" aria-label="Candidate invigilation roster">
              <thead>
                <tr>
                  <th scope="col">Candidate</th>
                  <th scope="col">State</th>
                  <th scope="col">SEB</th>
                  <th scope="col">Flags</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.session_id}>
                    <td>{s.candidate_user_id}</td>
                    <td>{s.session_state}</td>
                    <td>
                      <Badge tone={s.seb_verified ? 'success' : 'warning'}>
                        {s.seb_verified ? 'SEB OK' : 'Unverified'}
                      </Badge>
                    </td>
                    <td>{s.flag_count}</td>
                    <td>
                      <Button size="sm" variant="secondary" onClick={() => selectSession(s.session_id)}>
                        Inspect
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>

        <Card
          title={selectedSession ? `Timeline: ${selectedSession.candidate_user_id}` : 'Candidate Timeline Drawer'}
          subtitle="Audited interventions & advisory flag review"
        >
          {selectedSession ? (
            <div className="qs-drawer-body">
              <div className="qs-drawer-meta">
                <Badge tone="primary">State: {selectedSession.session_state}</Badge>
                <Badge tone={selectedSession.seb_verified ? 'success' : 'warning'}>
                  <ShieldCheck size={12} aria-hidden="true" />{' '}
                  {selectedSession.seb_verified ? 'SEB Verified' : 'Non-SEB'}
                </Badge>
              </div>

              <ul className="qs-timeline-list" aria-label="Candidate telemetry events">
                {visibleEvents.map((ev) => (
                  <li key={ev.id} className="qs-timeline-item">
                    <span>
                      <strong>{ev.event_type}</strong> ({ev.severity})
                    </span>
                    <div className="qs-timeline-actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleReviewFlag(ev.id, 'clear')}
                      >
                        Clear Flag
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void handleReviewFlag(ev.id, 'confirm_flag')}
                      >
                        Confirm Flag for Review
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>

              <form onSubmit={handleSendWarning} className="qs-form">
                <Input
                  label="Warning Message"
                  required
                  value={warningText}
                  onChange={(e) => setWarningText(e.target.value)}
                />
                <label className="qs-checkbox">
                  <input
                    type="checkbox"
                    checked={pauseOnWarn}
                    onChange={(e) => setPauseOnWarn(e.target.checked)}
                  />
                  <span>Pause session until acknowledged</span>
                </label>
                <Button type="submit" variant="secondary" loading={busy}>
                  <MessageSquareWarning size={14} aria-hidden="true" /> Send Warning
                </Button>
              </form>

              <form onSubmit={handleExtendTime} className="qs-form">
                <Input
                  label="Add Time (seconds)"
                  type="number"
                  required
                  value={addedSeconds}
                  onChange={(e) => setAddedSeconds(Number(e.target.value))}
                />
                <Input
                  label="Audit Reason"
                  required
                  value={extensionReason}
                  onChange={(e) => setExtensionReason(e.target.value)}
                />
                <Button type="submit" variant="primary" loading={busy}>
                  <Clock size={14} aria-hidden="true" /> +Time Extension
                </Button>
              </form>
            </div>
          ) : (
            <Alert tone="info">Select a candidate from the roster to view telemetry and controls.</Alert>
          )}
        </Card>
      </div>
    </div>
  );
}
