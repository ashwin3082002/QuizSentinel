import type { Transaction } from '@electric-sql/pglite';
import {
  type AnyRoleKey,
  type PermissionGrant,
  ROLE_KEYS,
  type RoleEntity,
  type RoleKey,
} from '@quizsentinel/contracts';
import {
  DomainError,
  ORG_PERMISSION_CATALOG,
  generateUuidV7,
  getSystemRolePermissions,
  isSystemRoleKey,
} from '@quizsentinel/domain';
import type { RoleRepositoryPort, TenantContextView } from '@quizsentinel/ports';
import type { PostgresAdapter } from './postgres.js';

const ROLES_EXTENSION_DDL = `
ALTER TABLE roles ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE roles ADD COLUMN IF NOT EXISTS updated_at_ms BIGINT NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_roles_org_role_key ON roles (org_id, role_key) NULLS NOT DISTINCT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_permissions_resource_action ON permissions (resource, action);

REVOKE INSERT, UPDATE, DELETE ON permissions FROM quizsentinel_app;
GRANT SELECT ON permissions TO quizsentinel_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON role_permissions TO quizsentinel_app;

ALTER TABLE role_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_permissions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS role_permissions_select_policy ON role_permissions;
CREATE POLICY role_permissions_select_policy ON role_permissions
  FOR SELECT TO quizsentinel_app
  USING (
    EXISTS (
      SELECT 1 FROM roles r
      WHERE r.id = role_permissions.role_id
        AND (r.org_id IS NULL OR r.org_id::text = NULLIF(current_setting('app.current_org_id', true), ''))
    )
  );
DROP POLICY IF EXISTS role_permissions_write_policy ON role_permissions;
CREATE POLICY role_permissions_write_policy ON role_permissions
  FOR ALL TO quizsentinel_app
  USING (
    EXISTS (
      SELECT 1 FROM roles r
      WHERE r.id = role_permissions.role_id
        AND r.org_id IS NOT NULL
        AND r.org_id::text = NULLIF(current_setting('app.current_org_id', true), '')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM roles r
      WHERE r.id = role_permissions.role_id
        AND r.org_id IS NOT NULL
        AND r.org_id::text = NULLIF(current_setting('app.current_org_id', true), '')
    )
  );
`;

const SYSTEM_ROLE_METADATA: Record<RoleKey, { displayName: string; description: string }> = {
  PLATFORM_SUPER_ADMIN: {
    displayName: 'Platform Super Admin',
    description: 'Platform-wide operator with global configuration and org lifecycle governance.',
  },
  ORG_ADMIN: {
    displayName: 'Organization Admin',
    description: 'Full administrative control over organization settings, users, roles, and exams.',
  },
  EXAM_CREATOR: {
    displayName: 'Exam Creator',
    description: 'Authors versioned questions, builds assessments, and performs blinded grading.',
  },
  INVIGILATOR: {
    displayName: 'Invigilator',
    description: 'Monitors live exam sessions, issues warnings, and logs proctoring evidence.',
  },
  CANDIDATE: {
    displayName: 'Candidate',
    description: 'Takes assigned assessments and views published results or files appeals.',
  },
  REPORTING_READ_ONLY: {
    displayName: 'Reporting Read-Only',
    description: 'Read-only access to organization results, analytics, and redacted audit logs.',
  },
};

const SELECT_ROLE_WITH_PERMS = `
  SELECT
    r.id,
    r.org_id,
    r.role_key,
    r.display_name,
    r.description,
    r.is_system_role,
    r.created_at_ms,
    r.updated_at_ms,
    COALESCE(
      json_agg(
        json_build_object('resource', p.resource, 'action', p.action)
        ORDER BY p.resource ASC, p.action ASC
      ) FILTER (WHERE p.id IS NOT NULL),
      '[]'::json
    ) AS permissions
  FROM roles r
  LEFT JOIN role_permissions rp ON rp.role_id = r.id
  LEFT JOIN permissions p ON p.id = rp.permission_id
`;

function mapRoleRow(row: Record<string, unknown>): RoleEntity {
  return {
    id: row['id'] as string,
    org_id: row['org_id'] as string | null,
    role_key: row['role_key'] as AnyRoleKey,
    display_name: row['display_name'] as string,
    description: row['description'] as string,
    is_system_role: Boolean(row['is_system_role']),
    permissions: row['permissions'] as PermissionGrant[],
    created_at_ms: Number(row['created_at_ms']),
    updated_at_ms: Number(row['updated_at_ms']),
  };
}

async function seedCatalogAndSystemRoles(tx: Transaction): Promise<void> {
  const now = Date.now();

  for (const grant of ORG_PERMISSION_CATALOG) {
    await tx.query(
      `INSERT INTO permissions (id, resource, action, description)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (resource, action) DO NOTHING`,
      [generateUuidV7(now), grant.resource, grant.action, `${grant.action} ${grant.resource}`],
    );
  }

  const permRes = await tx.query<{ id: string; resource: string; action: string }>(
    'SELECT id, resource, action FROM permissions',
  );
  const permIdByKey = new Map<string, string>();
  for (const row of permRes.rows) {
    permIdByKey.set(`${row.resource}:${row.action}`, row.id);
  }

  for (const roleKey of ROLE_KEYS) {
    const meta = SYSTEM_ROLE_METADATA[roleKey];
    await tx.query(
      `INSERT INTO roles (id, org_id, role_key, display_name, description, is_system_role, created_at_ms, updated_at_ms)
       VALUES ($1, NULL, $2, $3, $4, true, $5, $5)
       ON CONFLICT (org_id, role_key) DO NOTHING`,
      [generateUuidV7(now), roleKey, meta.displayName, meta.description, now],
    );
  }

  const roleRes = await tx.query<{ id: string; role_key: RoleKey }>(
    'SELECT id, role_key FROM roles WHERE org_id IS NULL AND is_system_role = true',
  );
  for (const roleRow of roleRes.rows) {
    const grants = getSystemRolePermissions(roleRow.role_key);
    for (const grant of grants) {
      const permId = permIdByKey.get(`${grant.resource}:${grant.action}`)!;
      await tx.query(
        'INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [roleRow.id, permId],
      );
    }
  }
}

async function syncCustomRolePermissions(
  tx: Transaction,
  roleId: string,
  grants: readonly PermissionGrant[],
): Promise<void> {
  await tx.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
  for (const grant of grants) {
    const permRes = await tx.query<{ id: string }>(
      'SELECT id FROM permissions WHERE resource = $1 AND action = $2',
      [grant.resource, grant.action],
    );
    const permRow = permRes.rows[0];
    if (!permRow) {
      throw new DomainError(
        'UNKNOWN_PERMISSION',
        422,
        `Permission '${grant.resource}:${grant.action}' does not exist in catalog`,
      );
    }
    await tx.query(
      'INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [roleId, permRow.id],
    );
  }
}

async function fetchRoleByIdInTx(tx: Transaction, roleId: string): Promise<RoleEntity | null> {
  const res = await tx.query<Record<string, unknown>>(
    `${SELECT_ROLE_WITH_PERMS} WHERE r.id = $1 GROUP BY r.id`,
    [roleId],
  );
  return res.rows[0] ? mapRoleRow(res.rows[0]) : null;
}

export async function createPostgresRoleRepository(
  adapter: PostgresAdapter,
): Promise<RoleRepositoryPort> {
  await adapter.pglite.exec(ROLES_EXTENSION_DDL);
  await adapter.withPlatformAdminTx(seedCatalogAndSystemRoles);

  return {
    listRolesByOrg(ctx: TenantContextView) {
      return adapter.withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `${SELECT_ROLE_WITH_PERMS}
           WHERE r.role_key <> 'PLATFORM_SUPER_ADMIN'
           GROUP BY r.id
           ORDER BY r.is_system_role DESC, r.created_at_ms ASC, r.role_key ASC`,
        );
        return res.rows.map(mapRoleRow);
      });
    },

    findById(ctx: TenantContextView, roleId: string) {
      return adapter.withTenantTx(ctx.orgId, (tx) => fetchRoleByIdInTx(tx, roleId));
    },

    findByKey(ctx: TenantContextView, roleKey: string) {
      return adapter.withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<Record<string, unknown>>(
          `${SELECT_ROLE_WITH_PERMS}
           WHERE r.role_key = $1
           GROUP BY r.id
           ORDER BY r.org_id NULLS LAST
           LIMIT 1`,
          [roleKey],
        );
        return res.rows[0] ? mapRoleRow(res.rows[0]) : null;
      });
    },

    async createCustomRole(ctx: TenantContextView, role: RoleEntity) {
      if (role.is_system_role || isSystemRoleKey(role.role_key)) {
        throw new DomainError(
          'SYSTEM_ROLE_IMMUTABLE',
          403,
          'Cannot create or overwrite a reserved system role',
        );
      }
      return adapter.withTenantTx(ctx.orgId, async (tx) => {
        const existing = await tx.query<{ id: string }>(
          'SELECT id FROM roles WHERE org_id = $1 AND role_key = $2',
          [ctx.orgId, role.role_key],
        );
        if (existing.rows.length > 0) {
          throw new DomainError(
            'ROLE_ALREADY_EXISTS',
            409,
            `Custom role '${role.role_key}' already exists in this organization`,
          );
        }
        await tx.query(
          `INSERT INTO roles (id, org_id, role_key, display_name, description, is_system_role, created_at_ms, updated_at_ms)
           VALUES ($1, $2, $3, $4, $5, false, $6, $7)`,
          [
            role.id,
            ctx.orgId,
            role.role_key,
            role.display_name,
            role.description,
            role.created_at_ms,
            role.updated_at_ms,
          ],
        );
        await syncCustomRolePermissions(tx, role.id, role.permissions);
        return (await fetchRoleByIdInTx(tx, role.id))!;
      });
    },

    updateCustomRole(ctx: TenantContextView, role: RoleEntity) {
      return adapter.withTenantTx(ctx.orgId, async (tx) => {
        const existing = await fetchRoleByIdInTx(tx, role.id);
        if (!existing) {
          throw new DomainError('ROLE_NOT_FOUND', 404, `Role '${role.id}' was not found`);
        }
        if (existing.is_system_role) {
          throw new DomainError(
            'SYSTEM_ROLE_IMMUTABLE',
            403,
            'System roles are immutable and cannot be modified',
          );
        }
        await tx.query(
          `UPDATE roles
           SET display_name = $2, description = $3, updated_at_ms = $4
           WHERE id = $1 AND org_id = $5`,
          [role.id, role.display_name, role.description, role.updated_at_ms, ctx.orgId],
        );
        await syncCustomRolePermissions(tx, role.id, role.permissions);
        return (await fetchRoleByIdInTx(tx, role.id))!;
      });
    },

    deleteCustomRole(ctx: TenantContextView, roleId: string) {
      return adapter.withTenantTx(ctx.orgId, async (tx) => {
        const existing = await fetchRoleByIdInTx(tx, roleId);
        if (!existing) {
          throw new DomainError('ROLE_NOT_FOUND', 404, `Role '${roleId}' was not found`);
        }
        if (existing.is_system_role) {
          throw new DomainError(
            'SYSTEM_ROLE_IMMUTABLE',
            403,
            'System roles are immutable and cannot be deleted',
          );
        }
        const countRes = await tx.query<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM organization_memberships WHERE role_id = $1 AND org_id = $2',
          [roleId, ctx.orgId],
        );
        if (Number(countRes.rows[0]!.cnt) > 0) {
          throw new DomainError(
            'ROLE_IN_USE',
            409,
            'Cannot delete a custom role that is currently assigned to members',
          );
        }
        await tx.query('DELETE FROM role_permissions WHERE role_id = $1', [roleId]);
        await tx.query('DELETE FROM roles WHERE id = $1 AND org_id = $2', [roleId, ctx.orgId]);
      });
    },

    countMembersAssignedToRole(ctx: TenantContextView, roleId: string) {
      return adapter.withTenantTx(ctx.orgId, async (tx) => {
        const res = await tx.query<{ cnt: number }>(
          'SELECT COUNT(*)::int AS cnt FROM organization_memberships WHERE role_id = $1 AND org_id = $2',
          [roleId, ctx.orgId],
        );
        return Number(res.rows[0]!.cnt);
      });
    },
  };
}
