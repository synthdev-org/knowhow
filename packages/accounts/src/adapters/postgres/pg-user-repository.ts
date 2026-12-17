// Postgres-backed `UserRepository` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `UserRepository`, this adapter package provides `PgUserRepository`).
//
// One class implements the WHOLE port because `UserRepository` itself mixes
// a bootstrapping resolution method (`findByEmail` — no tenant context yet)
// with ordinary management-path methods (everything else, always under a
// known `tenantID`) — unlike identity/, which splits those across two
// separate ports/adapters (`ApiKeyStore` vs. `ApiKeyIssuer`) because it has
// no single port straddling both shapes. This class is handed two separate
// connections at the composition root: a `PgClient` for the SECURITY DEFINER
// resolution call (potentially a lesser-privileged connection in a real
// deployment — see the migration's "REQUIRED GRANTS" comment) and a `PgPool`
// for every SET-LOCAL-scoped management-path transaction.

import type { NewUser, User } from "../../domain/user.js";
import type { UserRepository } from "../../domain/user-repository.js";
import type { Role } from "../../domain/role.js";
import { EmailAlreadyInUseError, LastAdminError } from "../../domain/errors.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { isUniqueViolationError, withManagementConnection } from "./tenant-scoped.js";

export interface UserRow {
  id: string;
  tenant_id: string;
  email: string;
  password_hash: string;
  role: Role;
  status: "active" | "suspended";
  created_at: string | Date;
  updated_at: string | Date;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to ISO 8601 either way (mirrors identity/'s and connectors/runtime's own pg-api-key-lister.ts/pg-sync-state-store.ts convention). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

export function mapUserRow(row: UserRow): User {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    passwordHash: row.password_hash,
    role: row.role,
    status: row.status,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

const RESOLVE_USER_BY_EMAIL_SQL = "SELECT * FROM accounts.resolve_user_by_email($1)";

const EMAIL_IN_USE_SQL = "SELECT accounts.email_in_use($1) AS in_use";

const ANY_USER_EXISTS_SQL = "SELECT accounts.any_user_exists() AS any_exists";

// Serializes claimants (plan-first-run.md Phase 1). Held to COMMIT/ROLLBACK.
const CLAIM_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('accounts.claim_install'))";

export const INSERT_USER_SQL = `
  INSERT INTO accounts.user (tenant_id, email, password_hash, role)
  VALUES ($1, $2, $3, $4)
  RETURNING *
`;

const FIND_BY_ID_SQL = "SELECT * FROM accounts.user WHERE tenant_id = $1 AND id = $2";

const FIND_ACTIVE_BY_TENANT_SQL =
  "SELECT * FROM accounts.user WHERE tenant_id = $1 AND status = 'active'";

// The "last admin" guard's lock query (see assertNotLastActiveAdmin). FOR
// UPDATE serializes every admin-reducing write for a tenant on its
// active-admin rows: a concurrent guarded write blocks here until the first
// commits, and READ COMMITTED's locking-clause recheck then re-evaluates the
// WHERE against the newly committed row versions — a just-demoted/suspended
// admin drops out of the set, so the second writer correctly sees the
// invariant would break and aborts. ORDER BY id keeps two racers acquiring
// the row locks in the same order (no deadlock-abort in place of the typed
// error).
const LOCK_ACTIVE_ADMINS_SQL =
  "SELECT id FROM accounts.user WHERE tenant_id = $1 AND role = 'admin' AND status = 'active' ORDER BY id FOR UPDATE";

const IS_ACTIVE_ADMIN = "role = 'admin' AND status = 'active' AS active_admin";

const LOCK_USER_SQL = `SELECT ${IS_ACTIVE_ADMIN} FROM accounts.user WHERE tenant_id = $1 AND id = $2 FOR UPDATE`;

const UPDATE_ROLE_SQL = `UPDATE accounts.user SET role = $1, updated_at = now() WHERE tenant_id = $2 AND id = $3 RETURNING ${IS_ACTIVE_ADMIN}`;

const UPDATE_STATUS_SQL = `UPDATE accounts.user SET status = $1, updated_at = now() WHERE tenant_id = $2 AND id = $3 RETURNING ${IS_ACTIVE_ADMIN}`;

const REVOKE_SENT_INVITATIONS_SQL =
  "UPDATE accounts.invitation SET status = 'revoked' WHERE tenant_id = $1 AND invited_by_user_id = $2 AND status = 'pending'";

const DELETE_CREATED_LINK_SQL = "DELETE FROM accounts.invite_link WHERE tenant_id = $1 AND created_by_user_id = $2";

const UPDATE_PASSWORD_HASH_SQL =
  "UPDATE accounts.user SET password_hash = $1, updated_at = now() WHERE tenant_id = $2 AND id = $3";

export class PgUserRepository implements UserRepository {
  constructor(
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async insert(input: NewUser): Promise<User> {
    return this.insertWithGuard(input, false);
  }

  async insertFirstAdmin(input: NewUser): Promise<User | null> {
    return this.insertWithGuard(input, true);
  }

  private async insertWithGuard(input: NewUser, firstOnly: false): Promise<User>;
  private async insertWithGuard(input: NewUser, firstOnly: boolean): Promise<User | null>;
  private async insertWithGuard(input: NewUser, firstOnly: boolean): Promise<User | null> {
    try {
      return await withManagementConnection(this.pool, input.tenantId, async (client) => {
        if (firstOnly) {
          await client.query(CLAIM_LOCK_SQL);
          const { rows: existing } = await client.query<{ any_exists: boolean }>(ANY_USER_EXISTS_SQL);
          if (existing[0]?.any_exists === true) {
            return null;
          }
        }
        const { rows } = await client.query<UserRow>(INSERT_USER_SQL, [
          input.tenantId,
          input.email,
          input.passwordHash,
          input.role,
        ]);
        const row = rows[0];
        if (!row) {
          throw new Error("accounts.user insert returned no row");
        }
        return mapUserRow(row);
      });
    } catch (error) {
      if (isUniqueViolationError(error)) {
        throw new EmailAlreadyInUseError(input.email);
      }
      throw error;
    }
  }

  async anyUserExists(): Promise<boolean> {
    // Same resolution connection and reasoning as emailInUse (migration 0010).
    const { rows } = await this.resolutionClient.query<{ any_exists: boolean }>(ANY_USER_EXISTS_SQL);
    return rows[0]?.any_exists === true;
  }

  async findByEmail(email: string): Promise<User | null> {
    const { rows } = await this.resolutionClient.query<UserRow>(RESOLVE_USER_BY_EMAIL_SQL, [email]);
    const row = rows[0];
    return row ? mapUserRow(row) : null;
  }

  async emailInUse(email: string): Promise<boolean> {
    // Cross-tenant boolean via the accounts.email_in_use SECURITY DEFINER
    // function (migration 0003) — same resolution connection as findByEmail
    // (no tenant context; RLS would fail closed on a direct SELECT).
    const { rows } = await this.resolutionClient.query<{ in_use: boolean }>(EMAIL_IN_USE_SQL, [
      email,
    ]);
    return rows[0]?.in_use === true;
  }

  async findById(tenantID: string, id: string): Promise<User | null> {
    return withManagementConnection(this.pool, tenantID, async (client) => {
      const { rows } = await client.query<UserRow>(FIND_BY_ID_SQL, [tenantID, id]);
      const row = rows[0];
      return row ? mapUserRow(row) : null;
    });
  }

  async findActiveByTenantId(tenantID: string): Promise<User[]> {
    return withManagementConnection(this.pool, tenantID, async (client) => {
      const { rows } = await client.query<UserRow>(FIND_ACTIVE_BY_TENANT_SQL, [tenantID]);
      return rows.map(mapUserRow);
    });
  }

  async updateRole(tenantID: string, id: string, role: Role): Promise<void> {
    await withManagementConnection(this.pool, tenantID, async (client) => {
      if (role === "member") {
        await assertNotLastActiveAdmin(client, tenantID, id);
      }
      await writeAdminStanding(client, tenantID, id, UPDATE_ROLE_SQL, role);
    });
  }

  async updateStatus(tenantID: string, id: string, status: "active" | "suspended"): Promise<void> {
    await withManagementConnection(this.pool, tenantID, async (client) => {
      if (status === "suspended") {
        await assertNotLastActiveAdmin(client, tenantID, id);
      }
      await writeAdminStanding(client, tenantID, id, UPDATE_STATUS_SQL, status);
    });
  }

  async updatePasswordHash(tenantID: string, id: string, passwordHash: string): Promise<void> {
    await withManagementConnection(this.pool, tenantID, async (client) => {
      await client.query(UPDATE_PASSWORD_HASH_SQL, [passwordHash, tenantID, id]);
    });
  }
}

/**
 * The port's "last admin" guard (domain/user-repository.ts — `updateRole`/
 * `updateStatus`'s contract), run INSIDE the same transaction as the
 * admin-reducing UPDATE that follows it: locks the tenant's active-admin
 * rows (see LOCK_ACTIVE_ADMINS_SQL's serialization note) and throws
 * {@link LastAdminError} — rolling the transaction back via
 * withManagementConnection's catch — when `id` is the only active admin
 * left. Throwing a typed domain error from the adapter mirrors `insert`'s
 * unique-violation -> EmailAlreadyInUseError translation.
 */
async function assertNotLastActiveAdmin(
  client: PgPoolClient,
  tenantID: string,
  id: string,
): Promise<void> {
  const { rows } = await client.query<{ id: string }>(LOCK_ACTIVE_ADMINS_SQL, [tenantID]);
  const targetIsActiveAdmin = rows.some((row) => row.id === id);
  const otherActiveAdmins = rows.length - (targetIsActiveAdmin ? 1 : 0);
  if (targetIsActiveAdmin && otherActiveAdmins === 0) {
    throw new LastAdminError(tenantID);
  }
}

/**
 * Runs a role/status write and revokes the pending invitations the user sent,
 * and deletes the invite link they created, unless they were an active admin
 * both before and after it. Revoking on the
 * way back up too covers invitations left pending by a demotion that predates
 * this rule. The user row is locked before any invitation or link row, the
 * order `PgInvitationRepository` and `PgInviteLinkRepository` use.
 */
async function writeAdminStanding(
  client: PgPoolClient,
  tenantID: string,
  id: string,
  updateSql: string,
  value: string,
): Promise<void> {
  type Standing = { active_admin: boolean };
  const before = await client.query<Standing>(LOCK_USER_SQL, [tenantID, id]);
  const after = await client.query<Standing>(updateSql, [value, tenantID, id]);
  if (!(before.rows[0]?.active_admin && after.rows[0]?.active_admin)) {
    await client.query(REVOKE_SENT_INVITATIONS_SQL, [tenantID, id]);
    await client.query(DELETE_CREATED_LINK_SQL, [tenantID, id]);
  }
}
