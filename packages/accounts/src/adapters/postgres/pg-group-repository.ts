// Postgres-backed `GroupRepository` (architecture rules 3/11; plan-memory-groups.md G1). Every statement runs inside
// `withManagementConnection`, so `app.tenant_id` is set and the tenant RLS policy backs the explicit `tenant_id = $1` filters.
//
// Lock order for membership writes (so concurrent adds cannot deadlock or beat the per-member cap): the group row FOR SHARE,
// then the user row FOR UPDATE (the per-user serialisation point), then the membership rows.
import { GroupConflictError, GroupNotFoundError } from "../../domain/errors.js";
import type { Group, GroupMemberEntry, GroupSource, GroupSummary } from "../../domain/group.js";
import type { AddGroupMemberOutcome, DirectorySnapshotResult, GroupRepository } from "../../domain/group-repository.js";
import type { PgPool } from "./pg-pool.js";
import type { PgPoolClient } from "./pg-pool.js";
import { isUniqueViolationError, withManagementConnection } from "./tenant-scoped.js";

interface GroupRow {
  id: string;
  tenant_id: string;
  name: string;
  source: GroupSource;
  external_id: string | null;
  created_by: string | null;
  created_at: string | Date;
  updated_at: string | Date;
  member_count?: string | number;
}

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : v);

const toGroup = (r: GroupRow): Group => ({ id: r.id, tenantId: r.tenant_id, name: r.name, source: r.source, externalId: r.external_id, createdBy: r.created_by, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });
const toSummary = (r: GroupRow): GroupSummary => ({ ...toGroup(r), memberCount: Number(r.member_count ?? 0) });

const COLS = "g.id, g.tenant_id, g.name::text AS name, g.source, g.external_id, g.created_by, g.created_at, g.updated_at";
const SUMMARY_SQL = `SELECT ${COLS}, (SELECT count(*) FROM accounts.group_member m WHERE m.tenant_id = g.tenant_id AND m.group_id = g.id) AS member_count FROM accounts."group" g`;

type SnapshotCounter = "added" | "refreshed" | "ignored" | "kept";

/** Upserts one directory group and this user's membership in it; reports which counter moved (refreshed also covers a local row left alone). */
async function applyDirectoryGroup(c: PgPoolClient, tenantId: string, userId: string, g: { externalId: string; name: string }, maxGroupsPerMember: number): Promise<{ groupId?: string; counter: SnapshotCounter }> {
  // No unique constraint on (tenant, external_id): serialise creators of the same directory group instead.
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${tenantId}:${g.externalId}`]);
  await c.query(
    `INSERT INTO accounts."group" (tenant_id, name, source, external_id)
     SELECT $1, $2, 'directory', $3 WHERE NOT EXISTS (SELECT 1 FROM accounts."group" WHERE tenant_id = $1 AND source = 'directory' AND external_id = $3)
     ON CONFLICT DO NOTHING`,
    [tenantId, g.name, g.externalId],
  );
  const found = await c.query<{ id: string }>(`SELECT id FROM accounts."group" WHERE tenant_id = $1 AND source = 'directory' AND external_id = $2`, [tenantId, g.externalId]);
  const groupId = found.rows.at(0)?.id;
  if (groupId === undefined) return { counter: "ignored" };
  const held = await c.query<{ source: GroupSource }>(`SELECT source FROM accounts.group_member WHERE group_id = $1 AND user_id = $2`, [groupId, userId]);
  const heldRow = held.rows.at(0);
  if (heldRow === undefined) {
    const n = await c.query<{ n: string }>(`SELECT count(*) AS n FROM accounts.group_member WHERE tenant_id = $1 AND user_id = $2`, [tenantId, userId]);
    if (Number(n.rows[0]?.n ?? 0) >= maxGroupsPerMember) return { counter: "ignored" };
    await c.query(`INSERT INTO accounts.group_member (group_id, tenant_id, user_id, source, synced_at) VALUES ($1, $2, $3, 'directory', now())`, [groupId, tenantId, userId]);
    return { groupId, counter: "added" };
  }
  if (heldRow.source !== "directory") return { groupId, counter: "kept" };
  await c.query(`UPDATE accounts.group_member SET synced_at = now() WHERE group_id = $1 AND user_id = $2 AND source = 'directory'`, [groupId, userId]);
  return { groupId, counter: "refreshed" };
}

export class PgGroupRepository implements GroupRepository {
  constructor(private readonly pool: PgPool) {}

  async create(input: { tenantId: string; name: string; createdBy: string }): Promise<Group> {
    try {
      return await withManagementConnection(this.pool, input.tenantId, async (c) => {
        const { rows } = await c.query<GroupRow>(
          `INSERT INTO accounts."group" AS g (tenant_id, name, created_by) VALUES ($1, $2, $3) RETURNING ${COLS}`,
          [input.tenantId, input.name, input.createdBy],
        );
        if (!rows[0]) throw new Error("accounts.group insert returned no row");
        return toGroup(rows[0]);
      });
    } catch (error) {
      if (isUniqueViolationError(error)) throw new GroupConflictError("name_taken");
      throw error;
    }
  }

  async rename(tenantId: string, groupId: string, name: string): Promise<Group | null> {
    try {
      return await withManagementConnection(this.pool, tenantId, async (c) => {
        const current = await c.query<{ source: GroupSource }>(`SELECT source FROM accounts."group" WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, groupId]);
        if (!current.rows[0]) return null;
        if (current.rows[0].source !== "local") throw new GroupConflictError("directory_readonly");
        const { rows } = await c.query<GroupRow>(
          `UPDATE accounts."group" AS g SET name = $3, updated_at = now() WHERE g.tenant_id = $1 AND g.id = $2 RETURNING ${COLS}`,
          [tenantId, groupId, name],
        );
        return rows[0] ? toGroup(rows[0]) : null;
      });
    } catch (error) {
      if (isUniqueViolationError(error)) throw new GroupConflictError("name_taken");
      throw error;
    }
  }

  async findById(tenantId: string, groupId: string): Promise<Group | null> {
    return withManagementConnection(this.pool, tenantId, async (c) => {
      const { rows } = await c.query<GroupRow>(`SELECT ${COLS} FROM accounts."group" g WHERE g.tenant_id = $1 AND g.id = $2`, [tenantId, groupId]);
      return rows[0] ? toGroup(rows[0]) : null;
    });
  }

  async delete(tenantId: string, groupId: string): Promise<boolean> {
    return withManagementConnection(this.pool, tenantId, async (c) => {
      const current = await c.query<{ source: GroupSource }>(`SELECT source FROM accounts."group" WHERE tenant_id = $1 AND id = $2 FOR UPDATE`, [tenantId, groupId]);
      if (!current.rows[0]) return false;
      if (current.rows[0].source !== "local") throw new GroupConflictError("directory_readonly");
      // Membership first, then the group row: revocation holds after the first statement (plan D4 ordering rule).
      await c.query(`DELETE FROM accounts.group_member WHERE tenant_id = $1 AND group_id = $2`, [tenantId, groupId]);
      await c.query(`DELETE FROM accounts."group" WHERE tenant_id = $1 AND id = $2`, [tenantId, groupId]);
      return true;
    });
  }

  async listAll(tenantId: string): Promise<GroupSummary[]> {
    return withManagementConnection(this.pool, tenantId, async (c) => {
      const { rows } = await c.query<GroupRow>(`${SUMMARY_SQL} WHERE g.tenant_id = $1 ORDER BY g.name`, [tenantId]);
      return rows.map(toSummary);
    });
  }

  async listForUser(tenantId: string, userId: string): Promise<GroupSummary[]> {
    return withManagementConnection(this.pool, tenantId, async (c) => {
      const { rows } = await c.query<GroupRow>(
        `${SUMMARY_SQL} WHERE g.tenant_id = $1 AND EXISTS (SELECT 1 FROM accounts.group_member m WHERE m.tenant_id = g.tenant_id AND m.group_id = g.id AND m.user_id = $2) ORDER BY g.name`,
        [tenantId, userId],
      );
      return rows.map(toSummary);
    });
  }

  async listMembers(tenantId: string, groupId: string): Promise<GroupMemberEntry[]> {
    return withManagementConnection(this.pool, tenantId, async (c) => {
      const { rows } = await c.query<{ group_id: string; user_id: string; email: string; source: GroupSource; added_at: string | Date }>(
        `SELECT m.group_id, m.user_id, u.email::text AS email, m.source, m.added_at FROM accounts.group_member m
         JOIN accounts.user u ON u.tenant_id = m.tenant_id AND u.id = m.user_id
         WHERE m.tenant_id = $1 AND m.group_id = $2 ORDER BY u.email`,
        [tenantId, groupId],
      );
      return rows.map((r) => ({ groupId: r.group_id, userId: r.user_id, email: r.email, source: r.source, addedAt: iso(r.added_at) }));
    });
  }

  async addMember(input: { tenantId: string; groupId: string; userId: string; addedBy: string; maxGroupsPerMember: number }): Promise<AddGroupMemberOutcome> {
    return withManagementConnection(this.pool, input.tenantId, async (c) => {
      const group = await c.query<{ source: GroupSource }>(`SELECT source FROM accounts."group" WHERE tenant_id = $1 AND id = $2 FOR SHARE`, [input.tenantId, input.groupId]);
      if (!group.rows[0]) throw new GroupNotFoundError();
      if (group.rows[0].source !== "local") throw new GroupConflictError("directory_readonly");
      const user = await c.query(`SELECT 1 FROM accounts.user WHERE tenant_id = $1 AND id = $2 AND status = 'active' FOR UPDATE`, [input.tenantId, input.userId]);
      if (!user.rows[0]) throw new GroupConflictError("user_not_active");
      const existing = await c.query(`SELECT 1 FROM accounts.group_member WHERE group_id = $1 AND user_id = $2`, [input.groupId, input.userId]);
      if (existing.rows[0]) return "exists";
      const count = await c.query<{ n: string }>(`SELECT count(*) AS n FROM accounts.group_member WHERE tenant_id = $1 AND user_id = $2`, [input.tenantId, input.userId]);
      if (Number(count.rows[0]?.n ?? 0) >= input.maxGroupsPerMember) throw new GroupConflictError("member_cap");
      await c.query(`INSERT INTO accounts.group_member (group_id, tenant_id, user_id, source, added_by) VALUES ($1, $2, $3, 'local', $4)`, [input.groupId, input.tenantId, input.userId, input.addedBy]);
      return "added";
    });
  }

  async removeMember(tenantId: string, groupId: string, userId: string): Promise<boolean> {
    return withManagementConnection(this.pool, tenantId, async (c) => {
      const group = await c.query<{ source: GroupSource }>(`SELECT source FROM accounts."group" WHERE tenant_id = $1 AND id = $2`, [tenantId, groupId]);
      if (!group.rows[0]) throw new GroupNotFoundError();
      if (group.rows[0].source !== "local") throw new GroupConflictError("directory_readonly");
      const r = await c.query(`DELETE FROM accounts.group_member WHERE tenant_id = $1 AND group_id = $2 AND user_id = $3 RETURNING 1`, [tenantId, groupId, userId]);
      return r.rows.length > 0;
    });
  }

  async deleteMembershipsForUser(tenantId: string, userId: string): Promise<number> {
    return withManagementConnection(this.pool, tenantId, async (c) => {
      const r = await c.query(`DELETE FROM accounts.group_member WHERE tenant_id = $1 AND user_id = $2 RETURNING 1`, [tenantId, userId]);
      return r.rows.length;
    });
  }

  async listGroupIdsForUser(tenantId: string, userId: string, opts?: { directoryMaxStalenessMs?: number }): Promise<string[]> {
    const staleMs = opts?.directoryMaxStalenessMs ?? 0;
    return withManagementConnection(this.pool, tenantId, async (c) => {
      // A deleted group has no membership rows (cascade); a suspended user holds nothing. A directory row with no or an old
      // `synced_at` is ignored when a staleness limit is set (fail closed, plan D9).
      const { rows } = await c.query<{ group_id: string }>(
        `SELECT DISTINCT m.group_id FROM accounts.group_member m
         JOIN accounts."group" g ON g.tenant_id = m.tenant_id AND g.id = m.group_id
         JOIN accounts.user u ON u.tenant_id = m.tenant_id AND u.id = m.user_id AND u.status = 'active'
         WHERE m.tenant_id = $1 AND m.user_id = $2
           AND (m.source = 'local' OR $3::bigint = 0 OR m.synced_at > now() - ($3::bigint * interval '1 millisecond'))`,
        [tenantId, userId, staleMs],
      );
      return rows.map((r) => r.group_id).sort();
    });
  }

  async applyDirectorySnapshot(input: { tenantId: string; userId: string; groups: readonly { externalId: string; name: string }[]; maxGroupsPerMember: number }): Promise<DirectorySnapshotResult> {
    const { tenantId, userId } = input;
    const result: DirectorySnapshotResult = { added: 0, removed: 0, refreshed: 0, ignored: 0 };
    return withManagementConnection(this.pool, tenantId, async (c) => {
      // The per-user serialisation point, as in addMember.
      const user = await c.query(`SELECT 1 FROM accounts.user WHERE tenant_id = $1 AND id = $2 AND status = 'active' FOR UPDATE`, [tenantId, userId]);
      if (!user.rows[0]) return result;
      const keep: string[] = [];
      for (const g of input.groups) {
        const applied = await applyDirectoryGroup(c, tenantId, userId, g, input.maxGroupsPerMember);
        if (applied.groupId !== undefined) keep.push(applied.groupId);
        if (applied.counter !== "kept") result[applied.counter] += 1;
      }
      const gone = await c.query(`DELETE FROM accounts.group_member WHERE tenant_id = $1 AND user_id = $2 AND source = 'directory' AND group_id <> ALL($3::uuid[]) RETURNING 1`, [tenantId, userId, keep]);
      result.removed = gone.rows.length;
      return result;
    });
  }
}
