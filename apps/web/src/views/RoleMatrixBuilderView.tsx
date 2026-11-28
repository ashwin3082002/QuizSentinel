import type {
  ActionType,
  AnyRoleKey,
  OrganizationMembershipEntity,
  PermissionGrant,
  ResourceType,
  RoleEntity,
} from '@quizsentinel/contracts';
import {
  getSystemRolePermissions,
  ORG_DELEGATABLE_PERMISSIONS,
  ORG_PERMISSION_CATALOG,
  validateCustomRoleGrants,
} from '@quizsentinel/domain';
import { Alert, Badge, Button, Card, Input, Select } from '@quizsentinel/ui';
import { Copy, Lock, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { apiClient, ProblemDetailError, type ApiClient } from '../lib/api-client.js';

export interface RoleMatrixBuilderViewProps {
  readonly client?: ApiClient;
  readonly orgId: string;
  readonly actorPermissions?: readonly PermissionGrant[];
}

function grantId(g: PermissionGrant): string {
  return `${g.resource}:${g.action}`;
}

const DELEGATABLE_SET = new Set(ORG_DELEGATABLE_PERMISSIONS.map(grantId));

const RESOURCE_GROUPS: readonly {
  readonly resource: ResourceType;
  readonly actions: readonly ActionType[];
}[] = Array.from(
  ORG_PERMISSION_CATALOG.reduce((map, grant) => {
    const list = map.get(grant.resource) ?? [];
    list.push(grant.action);
    map.set(grant.resource, list);
    return map;
  }, new Map<ResourceType, ActionType[]>()),
).map(([resource, actions]) => ({ resource, actions }));

export function RoleMatrixBuilderView({
  client = apiClient,
  orgId,
  actorPermissions = getSystemRolePermissions('ORG_ADMIN'),
}: RoleMatrixBuilderViewProps) {
  const [roles, setRoles] = useState<readonly RoleEntity[]>([]);
  const [members, setMembers] = useState<readonly OrganizationMembershipEntity[]>([]);
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [mode, setMode] = useState<'create' | 'edit' | 'clone'>('create');

  const [roleKey, setRoleKey] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedGrants, setSelectedGrants] = useState<Set<string>>(new Set());

  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRoleKey, setInviteRoleKey] = useState<AnyRoleKey>('EXAM_CREATOR');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const actorSet = new Set(actorPermissions.map(grantId));

  async function refreshAll() {
    const [rolesRes, membersRes] = await Promise.all([
      client.get<{ roles: RoleEntity[] }>(`/orgs/${orgId}/roles`),
      client.get<{ items: OrganizationMembershipEntity[] }>(`/orgs/${orgId}/members`),
    ]);
    setRoles(rolesRes.data.roles);
    setMembers(membersRes.data.items);
  }

  useEffect(() => {
    let cancelled = false;
    async function loadInitial() {
      try {
        const [rolesRes, membersRes] = await Promise.all([
          client.get<{ roles: RoleEntity[] }>(`/orgs/${orgId}/roles`),
          client.get<{ items: OrganizationMembershipEntity[] }>(`/orgs/${orgId}/members`),
        ]);
        if (!cancelled) {
          setRoles(rolesRes.data.roles);
          setMembers(membersRes.data.items);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ProblemDetailError ? err.detail : 'Failed to load roles and members');
        }
      }
    }
    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, [client, orgId]);

  const systemRoles = roles.filter((r) => r.is_system_role);
  const customRoles = roles.filter((r) => !r.is_system_role);

  function countMembersForRole(roleId: string): number {
    return members.filter((m) => m.role_id === roleId).length;
  }

  function startNewRole() {
    setMode('create');
    setSelectedRoleId(null);
    setRoleKey('');
    setDisplayName('');
    setDescription('');
    setSelectedGrants(new Set(['assessment:read', 'question_bank:read']));
    setError(null);
  }

  function startCloneRole(source: RoleEntity) {
    setMode('clone');
    setSelectedRoleId(source.id);
    setRoleKey(`${source.role_key}_CUSTOM`);
    setDisplayName(`${source.display_name} (Custom)`);
    setDescription(source.description);
    const grants = getSystemRolePermissions(source.role_key);
    setSelectedGrants(new Set(grants.map(grantId)));
    setError(null);
  }

  function startEditCustomRole(role: RoleEntity) {
    setMode('edit');
    setSelectedRoleId(role.id);
    setRoleKey(role.role_key);
    setDisplayName(role.display_name);
    setDescription(role.description);
    setSelectedGrants(new Set(role.permissions.map(grantId)));
    setError(null);
  }

  function toggleGrant(resource: ResourceType, action: ActionType) {
    const key = `${resource}:${action}`;
    setSelectedGrants((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  function buildGrantArray(): PermissionGrant[] {
    return Array.from(selectedGrants).map((entry) => {
      const [resource, action] = entry.split(':') as [ResourceType, ActionType];
      return { resource, action };
    });
  }

  async function handleSaveRole(event: FormEvent) {
    event.preventDefault();
    setError(null);
    setStatusMessage(null);
    const grants = buildGrantArray();

    try {
      if (mode !== 'clone') {
        validateCustomRoleGrants(actorPermissions, grants);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid role permissions');
      return;
    }

    setBusy(true);
    try {
      if (mode === 'clone' && selectedRoleId) {
        await client.post(`/orgs/${orgId}/roles/${selectedRoleId}/clone`, {
          role_key: roleKey,
          display_name: displayName,
          description,
        });
        setStatusMessage(`Cloned custom role ${roleKey}.`);
      } else if (mode === 'edit' && selectedRoleId) {
        await client.patch(`/orgs/${orgId}/roles/${selectedRoleId}`, {
          display_name: displayName,
          description,
          permissions: grants,
        });
        setStatusMessage(`Updated custom role ${roleKey}.`);
      } else {
        await client.post(`/orgs/${orgId}/roles`, {
          role_key: roleKey,
          display_name: displayName,
          description,
          permissions: grants,
        });
        setStatusMessage(`Created custom role ${roleKey}.`);
      }
      await refreshAll();
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to save role');
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCustomRole(role: RoleEntity) {
    setBusy(true);
    setError(null);
    try {
      await client.delete(`/orgs/${orgId}/roles/${role.id}`);
      setStatusMessage(`Deleted custom role ${role.role_key}.`);
      await refreshAll();
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to delete role');
    } finally {
      setBusy(false);
    }
  }

  async function handleAssignMemberRole(memberId: string, nextRoleKey: AnyRoleKey) {
    setBusy(true);
    setError(null);
    try {
      await client.patch(`/orgs/${orgId}/members/${memberId}`, { role_key: nextRoleKey });
      setStatusMessage(`Updated member role to ${nextRoleKey}.`);
      await refreshAll();
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to update member role');
    } finally {
      setBusy(false);
    }
  }

  async function handleInviteMember(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await client.post(`/orgs/${orgId}/invitations`, {
        invitations: [{ email: inviteEmail, role_key: inviteRoleKey }],
      });
      setInviteEmail('');
      setStatusMessage(`Invitation sent with role ${inviteRoleKey}.`);
      await refreshAll();
    } catch (err) {
      setError(err instanceof ProblemDetailError ? err.detail : 'Failed to invite member');
    } finally {
      setBusy(false);
    }
  }

  const roleOptions = roles.map((r) => ({
    value: r.role_key,
    label: r.is_system_role ? `${r.display_name} (Preset)` : `${r.display_name} (Custom)`,
  }));

  return (
    <div className="qs-role-matrix-view" data-testid="role-matrix-builder-view">
      <header className="qs-section-header">
        <div>
          <h1>Users &amp; Fine-Grained Role Matrix</h1>
          <p className="qs-field__hint">
            Immutable system presets paired with org-scoped custom roles (delegation ceiling &amp; subset anti-escalation enforced).
          </p>
        </div>
        <Button size="sm" onClick={startNewRole}>
          <Plus size={15} aria-hidden="true" /> New Custom Role
        </Button>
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

      <section aria-label="System role presets">
        <h2>Fixed System Role Presets</h2>
        <div className="qs-role-grid">
          {systemRoles.map((role) => (
            <Card
              key={role.id}
              title={role.display_name}
              subtitle={role.role_key}
              actions={
                <div className="qs-role-actions">
                  <Badge tone="neutral">
                    <Lock size={12} aria-hidden="true" /> System Preset · Immutable
                  </Badge>
                  <Button size="sm" variant="secondary" onClick={() => startCloneRole(role)}>
                    <Copy size={14} aria-hidden="true" /> Clone
                  </Button>
                </div>
              }
            >
              <p>{role.description || 'Built-in platform-defined role preset.'}</p>
            </Card>
          ))}
        </div>
      </section>

      <section aria-label="Custom organization roles">
        <h2>Organization Custom Roles</h2>
        {customRoles.length === 0 ? (
          <Alert tone="info">No custom roles yet. Create one or clone a preset above.</Alert>
        ) : (
          <div className="qs-role-grid">
            {customRoles.map((role) => {
              const assignedCount = countMembersForRole(role.id);
              return (
                <Card
                  key={role.id}
                  title={role.display_name}
                  subtitle={`${role.role_key} · ${role.permissions.length} grants · ${assignedCount} assigned`}
                  actions={
                    <div className="qs-role-actions">
                      <Button size="sm" variant="secondary" onClick={() => startEditCustomRole(role)}>
                        Edit Matrix
                      </Button>
                      <Button
                        size="sm"
                        variant="danger"
                        aria-disabled={assignedCount > 0}
                        disabled={assignedCount > 0 || busy}
                        title={
                          assignedCount > 0
                            ? 'Reassign active members before deleting this role'
                            : 'Delete custom role'
                        }
                        onClick={() => void handleDeleteCustomRole(role)}
                      >
                        <Trash2 size={14} aria-hidden="true" /> Delete
                      </Button>
                    </div>
                  }
                >
                  <p>{role.description}</p>
                </Card>
              );
            })}
          </div>
        )}
      </section>

      <Card
        title={
          mode === 'edit'
            ? `Edit Custom Role: ${roleKey}`
            : mode === 'clone'
              ? `Clone Preset into ${roleKey}`
              : 'Create Custom Role'
        }
        subtitle="Matrix checkboxes enforce Platform Delegation Ceiling and Subset Anti-Escalation"
      >
        <form onSubmit={handleSaveRole} className="qs-form">
          <div className="qs-form-row">
            <Input
              label="Role Key"
              hint="Uppercase alphanumeric & underscores (e.g. TA_GRADER)"
              required
              disabled={mode === 'edit'}
              value={roleKey}
              onChange={(e) => setRoleKey(e.target.value)}
            />
            <Input
              label="Display Name"
              required
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
            <Input
              label="Description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          {mode !== 'clone' ? (
            <div className="qs-matrix-grid" role="group" aria-label="Permission matrix">
              {RESOURCE_GROUPS.map(({ resource, actions }) => (
                <fieldset key={resource} className="qs-matrix-resource">
                  <legend>{resource}</legend>
                  <div className="qs-matrix-actions">
                    {actions.map((action) => {
                      const key = `${resource}:${action}`;
                      const inCeiling = DELEGATABLE_SET.has(key);
                      const heldByActor = actorSet.has(key);
                      const disabled = !inCeiling || !heldByActor;
                      return (
                        <label
                          key={key}
                          className="qs-matrix-cell"
                          title={
                            !inCeiling
                              ? 'Blocked by Platform Delegation Ceiling'
                              : !heldByActor
                                ? 'Blocked by Subset Grant Rule (actor lacks permission)'
                                : `Grant ${key}`
                          }
                        >
                          <input
                            type="checkbox"
                            checked={selectedGrants.has(key)}
                            disabled={disabled}
                            onChange={() => toggleGrant(resource, action)}
                          />
                          <span>{action}</span>
                          {!inCeiling ? (
                            <Badge tone="warning">
                              <ShieldAlert size={11} aria-hidden="true" /> Ceiling
                            </Badge>
                          ) : !heldByActor ? (
                            <Badge tone="neutral">Unheld</Badge>
                          ) : null}
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              ))}
            </div>
          ) : null}

          <Button type="submit" loading={busy}>
            {mode === 'edit' ? 'Save Role Matrix' : mode === 'clone' ? 'Clone Role' : 'Create Custom Role'}
          </Button>
        </form>
      </Card>

      <Card title="Members & Invitations" subtitle="Assign fixed system presets or custom roles to org members">
        <form onSubmit={handleInviteMember} className="qs-form-row">
          <Input
            label="Invite Email"
            type="email"
            required
            value={inviteEmail}
            onChange={(e) => setInviteEmail(e.target.value)}
          />
          <Select
            label="Assign Role"
            options={roleOptions}
            value={inviteRoleKey}
            onChange={(e) => setInviteRoleKey(e.target.value as AnyRoleKey)}
          />
          <Button type="submit" loading={busy}>
            Send Invite
          </Button>
        </form>

        <table className="qs-table" aria-label="Organization members">
          <thead>
            <tr>
              <th scope="col">User ID</th>
              <th scope="col">Status</th>
              <th scope="col">Role</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.id}>
                <td>{member.user_id}</td>
                <td>
                  <Badge tone={member.membership_status === 'active' ? 'success' : 'neutral'}>
                    {member.membership_status}
                  </Badge>
                </td>
                <td>
                  <Select
                    label={`Role for ${member.user_id}`}
                    options={roleOptions}
                    value={member.role_key}
                    onChange={(e) => void handleAssignMemberRole(member.id, e.target.value as AnyRoleKey)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
