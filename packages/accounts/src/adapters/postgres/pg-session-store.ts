// Postgres-backed `SessionStore` implementation (architecture rule 3). One
// class implements the whole port for the same reason `PgUserRepository`
// does — `findByTokenHash` is a bootstrapping resolution method (no tenant
// context yet), every other method is management-path.

import type { Role } from "../../domain/role.js";
import type { NewSession, Session, SessionWithUser } from "../../domain/session.js";
import type { SessionStore } from "../../domain/session-store.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool } from "./pg-pool.js";
import { withManagementConnection } from "./tenant-scoped.js";

interface SessionRow {
  id: string;
  user_id: string;
  tenant_id: string;
  token_hash: Buffer;
  created_at: string | Date;
  expires_at: string | Date;
  revoked_at: string | Date | null;
}

interface SessionWithUserRow extends SessionRow {
  user_email: string;
  user_role: Role;
  user_status: "active" | "suspended";
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to ISO 8601 either way (mirrors identity/'s and connectors/runtime's own pg-api-key-lister.ts/pg-sync-state-store.ts convention). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}

function mapSessionRow(row: SessionRow): Session {
  return {
    id: row.id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    tokenHash: row.token_hash.toString("hex"),
    createdAt: toIso(row.created_at),
    expiresAt: toIso(row.expires_at),
    revokedAt: toIsoOrNull(row.revoked_at),
  };
}

function mapSessionWithUserRow(row: SessionWithUserRow): SessionWithUser {
  return {
    session: mapSessionRow(row),
    user: {
      id: row.user_id,
      tenantId: row.tenant_id,
      email: row.user_email,
      role: row.user_role,
      status: row.user_status,
    },
  };
}

const RESOLVE_SESSION_BY_TOKEN_SQL = "SELECT * FROM accounts.resolve_session_by_token($1)";

const RESOLVE_SESSION_WITH_USER_SQL = "SELECT * FROM accounts.resolve_session_with_user($1)";

const INSERT_SESSION_SQL = `
  INSERT INTO accounts.session (user_id, tenant_id, token_hash, expires_at)
  VALUES ($1, $2, $3, $4)
  RETURNING *
`;

// Idempotent (architecture rule 12) — revoking an already-revoked session
// succeeds; `revoked_at` is only ever set once (`WHERE revoked_at IS NULL`
// leaves an already-revoked row's original timestamp untouched) but the
// statement itself never errors on a repeat call, satisfying the port's
// idempotency contract either way.
const REVOKE_SQL =
  "UPDATE accounts.session SET revoked_at = now() WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL";

const REVOKE_ALL_FOR_USER_SQL =
  "UPDATE accounts.session SET revoked_at = now() WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL";

export class PgSessionStore implements SessionStore {
  constructor(
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async insert(input: NewSession): Promise<Session> {
    return withManagementConnection(this.pool, input.tenantId, async (client) => {
      const { rows } = await client.query<SessionRow>(INSERT_SESSION_SQL, [
        input.userId,
        input.tenantId,
        input.tokenHash,
        input.expiresAt,
      ]);
      const row = rows[0];
      if (!row) {
        throw new Error("accounts.session insert returned no row");
      }
      return mapSessionRow(row);
    });
  }

  async findByTokenHash(tokenHash: Buffer): Promise<Session | null> {
    const { rows } = await this.resolutionClient.query<SessionRow>(RESOLVE_SESSION_BY_TOKEN_SQL, [
      tokenHash,
    ]);
    const row = rows[0];
    return row ? mapSessionRow(row) : null;
  }

  async findByTokenHashWithUser(tokenHash: Buffer): Promise<SessionWithUser | null> {
    // Single round trip via the accounts.resolve_session_with_user SECURITY
    // DEFINER function (migration 0004) — session + owning user's
    // role/status/email in one call, never the user's password_hash.
    const { rows } = await this.resolutionClient.query<SessionWithUserRow>(
      RESOLVE_SESSION_WITH_USER_SQL,
      [tokenHash],
    );
    const row = rows[0];
    return row ? mapSessionWithUserRow(row) : null;
  }

  async revoke(tenantID: string, id: string): Promise<void> {
    await withManagementConnection(this.pool, tenantID, async (client) => {
      await client.query(REVOKE_SQL, [tenantID, id]);
    });
  }

  async revokeAllForUser(tenantID: string, userId: string): Promise<void> {
    await withManagementConnection(this.pool, tenantID, async (client) => {
      await client.query(REVOKE_ALL_FOR_USER_SQL, [tenantID, userId]);
    });
  }
}
