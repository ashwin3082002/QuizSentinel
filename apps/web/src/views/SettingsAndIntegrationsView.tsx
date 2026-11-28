import type {
  AuditLogEntity,
  IntegrationPublicView,
  OverridePolicy,
} from '@quizsentinel/contracts';
import { Alert, Badge, Button, Card, Input, Tabs } from '@quizsentinel/ui';
import { Lock, RefreshCw, ShieldCheck } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiClient, ProblemDetailError, type ApiClient } from '../lib/api-client.js';

export interface ResolvedOrgConfigItem {
  readonly key: string;
  readonly value: unknown;
  readonly source: 'platform_default' | 'org_override' | 'floor_clamped';
  readonly override_policy: OverridePolicy;
}

export interface OrgUsageSnapshot {
  readonly active_members: number;
  readonly questions: number;
  readonly assessments: number;
  readonly exam_sessions: number;
  readonly storage_bytes: number;
}

export interface SettingsAndIntegrationsViewProps {
  readonly client?: ApiClient;
  readonly orgId: string;
  readonly initialConfigs?: readonly ResolvedOrgConfigItem[];
  readonly initialIntegrations?: readonly IntegrationPublicView[];
  readonly initialAuditLogs?: readonly AuditLogEntity[];
  readonly initialChainValid?: boolean;
  readonly initialUsage?: OrgUsageSnapshot;
}

export function SettingsAndIntegrationsView({
  client = apiClient,
  orgId,
  initialConfigs,
  initialIntegrations,
  initialAuditLogs,
  initialChainValid = true,
  initialUsage,
}: SettingsAndIntegrationsViewProps) {
  const [configs, setConfigs] = useState<readonly ResolvedOrgConfigItem[]>(initialConfigs ?? []);
  const [integrations, setIntegrations] = useState<readonly IntegrationPublicView[]>(
    initialIntegrations ?? [],
  );
  const [auditLogs, setAuditLogs] = useState<readonly AuditLogEntity[]>(initialAuditLogs ?? []);
  const [chainValid, setChainValid] = useState(initialChainValid);
  const [usage, setUsage] = useState<OrgUsageSnapshot | null>(initialUsage ?? null);

  // Config override editor
  const [overrideKey, setOverrideKey] = useState('');
  const [overrideVal, setOverrideVal] = useState('');

  // Integration secret write-only editor
  const [category, setCategory] = useState('email_smtp');
  const [providerKey, setProviderKey] = useState('smtp');
  const [endpointUrl, setEndpointUrl] = useState('https://smtp.example.org');
  const [secretPayload, setSecretPayload] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    if (initialConfigs && initialIntegrations && initialAuditLogs && initialUsage) {
      return;
    }
    let cancelled = false;
    async function load() {
      try {
        const [cfgRes, intRes, audRes, usgRes] = await Promise.all([
          client.get<{ entries: ResolvedOrgConfigItem[] }>(`/orgs/${orgId}/config`),
          client.get<{ integrations: IntegrationPublicView[] }>(`/orgs/${orgId}/integrations`),
          client.get<{ items: AuditLogEntity[]; chain_valid: boolean | null }>(
            `/orgs/${orgId}/audit-logs?verify_chain=true`,
          ),
          client.get<{ org_id: string; counts: OrgUsageSnapshot }>(`/orgs/${orgId}/usage`),
        ]);
        if (!cancelled) {
          setConfigs(cfgRes.data.entries);
          setIntegrations(intRes.data.integrations);
          setAuditLogs(audRes.data.items);
          setChainValid(audRes.data.chain_valid !== false);
          setUsage(usgRes.data.counts);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ProblemDetailError ? err.detail : 'Failed to load settings');
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [client, orgId, initialConfigs, initialIntegrations, initialAuditLogs, initialUsage]);

  async function handleSaveOverride(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await client.patch(`/orgs/${orgId}/config`, {
        overrides: { [overrideKey]: overrideVal },
      });
      setStatusMessage(`Updated override for ${overrideKey}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Override rejected by security floor');
    } finally {
      setBusy(false);
    }
  }

  async function handleUpsertIntegration(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await client.put(`/orgs/${orgId}/integrations/${category}`, {
        provider_key: providerKey,
        is_enabled: true,
        config_public: { url: endpointUrl },
        ...(secretPayload ? { secret_payload: secretPayload } : {}),
      });
      setSecretPayload('');
      setStatusMessage(`Saved write-only integration envelope for ${category}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to update integration');
    } finally {
      setBusy(false);
    }
  }

  async function handleTestIntegration(targetCategory: string) {
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/integrations/${targetCategory}/test`);
      setStatusMessage(`Connection test passed for ${targetCategory}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Connection test failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleRotateIntegration(targetCategory: string) {
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/integrations/${targetCategory}/rotate`);
      setStatusMessage(`Dual-key rotated secret for ${targetCategory}.`);
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Key rotation failed');
    } finally {
      setBusy(false);
    }
  }

  const tabs = [
    {
      id: 'config',
      label: '3-Tier Config & Floors',
      content: (
        <div className="qs-config-tab">
          <table className="qs-table" aria-label="3-tier configuration settings">
            <thead>
              <tr>
                <th scope="col">Key</th>
                <th scope="col">Effective Value</th>
                <th scope="col">Inheritance Source</th>
                <th scope="col">Floor Policy</th>
              </tr>
            </thead>
            <tbody>
              {configs.map((entry) => (
                <tr key={entry.key}>
                  <td>{entry.key}</td>
                  <td>{String(entry.value)}</td>
                  <td>
                    <Badge tone={entry.source === 'floor_clamped' ? 'warning' : 'info'}>
                      {entry.source}
                    </Badge>
                  </td>
                  <td>
                    {entry.override_policy === 'not_allowed' ? (
                      <Badge tone="neutral">
                        <Lock size={11} aria-hidden="true" /> Locked Platform Floor
                      </Badge>
                    ) : (
                      <span>{entry.override_policy}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <form onSubmit={handleSaveOverride} className="qs-form-row">
            <Input
              label="Config Key"
              required
              value={overrideKey}
              onChange={(e) => setOverrideKey(e.target.value)}
            />
            <Input
              label="Override Value"
              required
              value={overrideVal}
              onChange={(e) => setOverrideVal(e.target.value)}
            />
            <Button type="submit" loading={busy}>
              Save Override
            </Button>
          </form>
        </div>
      ),
    },
    {
      id: 'integrations',
      label: 'Integration Secrets',
      content: (
        <div className="qs-integrations-tab">
          <Alert tone="info">
            Secrets are write-only (AES-256-GCM envelope encrypted). Decrypted credentials are never returned to browsers.
          </Alert>
          <div className="qs-role-grid">
            {integrations.map((intg) => (
              <Card
                key={intg.category}
                title={`${intg.category} (${intg.provider_key})`}
                subtitle={
                  intg.has_secret
                    ? `Write-only Secret: ${intg.secret_hint ?? '••••'} · v${intg.key_version}`
                    : 'No secret configured'
                }
                actions={
                  <div className="qs-role-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => void handleTestIntegration(intg.category)}
                    >
                      Test Connection
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void handleRotateIntegration(intg.category)}
                    >
                      <RefreshCw size={13} aria-hidden="true" /> Rotate Key
                    </Button>
                  </div>
                }
              >
                <Badge tone={intg.is_enabled ? 'success' : 'neutral'}>
                  {intg.is_enabled ? 'Enabled' : 'Disabled'}
                </Badge>
              </Card>
            ))}
          </div>

          <form onSubmit={handleUpsertIntegration} className="qs-form">
            <div className="qs-form-row">
              <Input
                label="Category"
                required
                value={category}
                onChange={(e) => setCategory(e.target.value)}
              />
              <Input
                label="Provider Key"
                required
                value={providerKey}
                onChange={(e) => setProviderKey(e.target.value)}
              />
            </div>
            <Input
              label="HTTPS Endpoint URL (SSRF-checked)"
              type="url"
              required
              value={endpointUrl}
              onChange={(e) => setEndpointUrl(e.target.value)}
            />
            <Input
              label="New Secret Payload (write-only)"
              type="password"
              value={secretPayload}
              onChange={(e) => setSecretPayload(e.target.value)}
            />
            <Button type="submit" loading={busy}>
              Stage &amp; Encrypt Integration
            </Button>
          </form>
        </div>
      ),
    },
    {
      id: 'audit',
      label: 'Audit Logs',
      content: (
        <Card
          title="Tamper-Evident Audit Chain"
          actions={
            <Badge tone={chainValid ? 'success' : 'error'}>
              <ShieldCheck size={12} aria-hidden="true" />{' '}
              {chainValid ? 'SHA-256 Chain Verified' : 'Chain Mismatch Detected'}
            </Badge>
          }
        >
          <table className="qs-table" aria-label="Organization audit logs">
            <thead>
              <tr>
                <th scope="col">Action</th>
                <th scope="col">Target</th>
                <th scope="col">Role</th>
                <th scope="col">Entry Hash</th>
              </tr>
            </thead>
            <tbody>
              {auditLogs.map((log) => (
                <tr key={log.id}>
                  <td>{log.action}</td>
                  <td>
                    {log.target_entity}:{log.target_id}
                  </td>
                  <td>{log.actor_role ?? 'system'}</td>
                  <td>{log.entry_hash.slice(0, 12)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      ),
    },
    {
      id: 'usage',
      label: 'Usage & Quotas',
      content: usage ? (
        <div className="qs-kpi-grid">
          <Card title="Active Members">
            <div>{usage.active_members}</div>
          </Card>
          <Card title="Questions">
            <div>{usage.questions}</div>
          </Card>
          <Card title="Assessments & Sessions">
            <div>
              {usage.assessments} assessments · {usage.exam_sessions} sessions
            </div>
          </Card>
          <Card title="Storage Usage">
            <div>{Math.round(usage.storage_bytes / 1024)} KB</div>
            <Badge tone="success">Active exams unaffected by quota warnings</Badge>
          </Card>
        </div>
      ) : (
        <Alert tone="info">Quota telemetry unavailable.</Alert>
      ),
    },
  ];

  return (
    <div className="qs-settings-view" data-testid="settings-integrations-view">
      <header className="qs-section-header">
        <div>
          <h1>Settings, Integrations &amp; Governance</h1>
          <p className="qs-field__hint">
            Non-weakening 3-tier floors, write-only KMS secrets, hash-chained audit logs, and quotas.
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

      <Tabs items={tabs} variant="underline" ariaLabel="Organization settings sections" />
    </div>
  );
}
