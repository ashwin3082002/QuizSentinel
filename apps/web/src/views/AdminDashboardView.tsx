import type { AnyRoleKey, PermissionGrant, ResourceType, ActionType } from '@quizsentinel/contracts';
import { hasPermission } from '@quizsentinel/domain';
import { Alert, Badge, Button, Card } from '@quizsentinel/ui';
import {
  Activity,
  BarChart3,
  BookOpen,
  ClipboardCheck,
  FileText,
  KeyRound,
  Settings,
  Shield,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { apiClient, ProblemDetailError, type ApiClient } from '../lib/api-client.js';

export interface DashboardStats {
  readonly active_members: number;
  readonly questions: number;
  readonly assessments: number;
  readonly exam_sessions: number;
  readonly storage_bytes: number;
}

export interface AdminDashboardViewProps {
  readonly client?: ApiClient;
  readonly orgId: string;
  readonly orgName?: string;
  readonly activeRole: AnyRoleKey;
  readonly customPermissions?: readonly PermissionGrant[];
  readonly initialStats?: DashboardStats;
  readonly onNavigate: (destination: string) => void;
}

interface NavHubItem {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly resource: ResourceType;
  readonly action: ActionType;
  readonly Icon: typeof BookOpen;
}

const HUB_ITEMS: readonly NavHubItem[] = [
  {
    id: 'questions',
    title: 'Question Bank & Authoring',
    description: 'Author versioned items, taxonomies, and exam blueprints.',
    resource: 'question_bank',
    action: 'read',
    Icon: BookOpen,
  },
  {
    id: 'assessments',
    title: 'Assessment Builder',
    description: 'Configure sections, SEB policies, and candidate rosters.',
    resource: 'assessment',
    action: 'read',
    Icon: FileText,
  },
  {
    id: 'invigilate',
    title: 'Live Invigilator Console',
    description: 'Monitor live sessions, issue warnings, and grant extensions.',
    resource: 'proctoring_telemetry',
    action: 'read',
    Icon: Activity,
  },
  {
    id: 'grading',
    title: 'Blinded Grading & Psychometrics',
    description: 'Score subjective responses, run item analysis, and review appeals.',
    resource: 'results',
    action: 'read',
    Icon: ClipboardCheck,
  },
  {
    id: 'roles',
    title: 'Users & Custom Role Matrix',
    description: 'Manage staff memberships, fixed presets, and fine-grained custom roles.',
    resource: 'org_roles',
    action: 'read',
    Icon: KeyRound,
  },
  {
    id: 'settings',
    title: 'Config & Integration Secrets',
    description: 'Review 3-tier security floors, write-only secrets, and key rotation.',
    resource: 'org_settings',
    action: 'read',
    Icon: Settings,
  },
  {
    id: 'audit',
    title: 'Tamper-Evident Audit Logs',
    description: 'Inspect hash-chained governance trails and quota usage.',
    resource: 'audit_logs',
    action: 'read',
    Icon: Shield,
  },
];

export function AdminDashboardView({
  client = apiClient,
  orgId,
  orgName = 'Organization Workspace',
  activeRole,
  customPermissions,
  initialStats,
  onNavigate,
}: AdminDashboardViewProps) {
  const [stats, setStats] = useState<DashboardStats | null>(initialStats ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialStats) {
      return;
    }
    let cancelled = false;
    async function loadSummary() {
      try {
        const res = await client.get<{ org_id: string; counts: DashboardStats }>(`/orgs/${orgId}/usage`);
        if (!cancelled) {
          setStats(res.data.counts);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ProblemDetailError ? err.detail : 'Unable to load workspace metrics');
        }
      }
    }
    void loadSummary();
    return () => {
      cancelled = true;
    };
  }, [client, orgId, initialStats]);

  const authorizedHubs = HUB_ITEMS.filter((item) =>
    hasPermission([activeRole], item.resource, item.action, customPermissions),
  );

  return (
    <div className="qs-dashboard" data-testid="admin-dashboard-view">
      <header className="qs-section-header">
        <div>
          <h1>{orgName}</h1>
          <p className="qs-field__hint">Role-scoped operational overview</p>
        </div>
        <Badge tone="primary">{activeRole}</Badge>
      </header>

      {error ? <Alert tone="error">{error}</Alert> : null}

      <section className="qs-kpi-grid" aria-label="Workspace key metrics">
        {stats === null ? (
          <Card title="Loading metrics..." className="qs-skeleton-card">
            <p>Fetching active exam and quota telemetry.</p>
          </Card>
        ) : (
          <>
            <Card title="Active Members">
              <div className="qs-kpi-value">{stats.active_members}</div>
            </Card>
            <Card title="Question Bank">
              <div className="qs-kpi-value">{stats.questions}</div>
            </Card>
            <Card title="Assessments">
              <div className="qs-kpi-value">{stats.assessments}</div>
            </Card>
            <Card title="Exam Sessions">
              <div className="qs-kpi-value">
                <BarChart3 size={18} aria-hidden="true" /> {stats.exam_sessions}
              </div>
              <Badge tone="success">Storage: {Math.round(stats.storage_bytes / 1024)} KB</Badge>
            </Card>
          </>
        )}
      </section>

      <section className="qs-hub-grid" aria-label="Authorized modules">
        {authorizedHubs.length === 0 ? (
          <Alert tone="info">No administrative modules are enabled for role {activeRole}.</Alert>
        ) : (
          authorizedHubs.map(({ id, title, description, Icon }) => (
            <Card
              key={id}
              title={title}
              subtitle={description}
              actions={
                <Button size="sm" variant="secondary" onClick={() => onNavigate(id)}>
                  Open
                </Button>
              }
            >
              <Icon size={20} aria-hidden="true" />
            </Card>
          ))
        )}
      </section>
    </div>
  );
}
