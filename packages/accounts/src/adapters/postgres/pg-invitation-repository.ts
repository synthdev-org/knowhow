// Postgres-backed `InvitationRepository` implementation (architecture rule
// 3). One class implements the whole port for the same reason
// `PgUserRepository` does — `findByTokenHash` is a bootstrapping resolution
// method (no tenant context yet), every other method is management-path.

import type { Invitation, NewInvitation } from "../../domain/invitation.js";
import type { InvitationRepository } from "../../domain/invitation-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool, PgPoolClient } from "./pg-pool.js";
import { withManagementConnection } from "./tenant-scoped.js";

interface InvitationRow {
  id: string;
  tenant_id: string;
  email: string;
  role: Invitation["role"];
  invited_by_user_id: string;
  token_hash: Buffer;
  status: Invitation["status"];
  expires_at: string | Date;
  created_at: string | Date;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to ISO 8601 either way (mirrors identity/'s and connectors/runtime's own pg-api-key-lister.ts/pg-sync-state-store.ts convention). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapInvitationRow(row: InvitationRow): Invitation {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    email: row.email,
    role: row.role,
    invitedByUserId: row.invited_by_user_id,
    tokenHash: row.token_hash.toString("hex"),
    status: row.status,
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
  };
}

const RESOLVE_INVITATION_BY_TOKEN_SQL = "SELECT * FROM accounts.resolve_invitation_by_token($1)";

const INSERT_INVITATION_SQL = `
  INSERT INTO accounts.invitation (tenant_id, email, role, invited_by_user_id, token_hash, expires_at)
  VALUES ($1, $2, $3, $4, $5, $6)
  RETURNING *
`;

const FIND_BY_ID_SQL = "SELECT * FROM accounts.invitation WHERE tenant_id = $1 AND id = $2";

// Every writer of one (tenant, email)'s invitations takes this lock first, so
// at most one stays pending even under concurrency.
const LOCK_PREFIX = "SELECT pg_advisory_xact_lock(hashtextextended('accounts.invitation:' || ";
const LOCK_BY_EMAIL_SQL = `${LOCK_PREFIX}$1::uuid::text || ':' || lower($2::text), 0))`;
const LOCK_BY_ID_SQL = `${LOCK_PREFIX}tenant_id::text || ':' || lower(email::text), 0))
  FROM accounts.invitation WHERE tenant_id = $1 AND id = $2`;

// `lower()`, because citext's own `=` is not on the search_path and a bare `=`
// would silently compare case-sensitively.
const REVOKE_PENDING_BY_EMAIL_SQL = `
  UPDATE accounts.invitation SET status = 'revoked'
  WHERE tenant_id = $1 AND lower(email::text) = lower($2) AND status = 'pending'
`;

// Resolves the pending invitation and revokes any other pending one for its
// email (rows written before inviting cancelled the earlier ones).
const UPDATE_STATUS_SQL = `
  UPDATE accounts.invitation SET status = CASE WHEN id = $3 THEN $1 ELSE 'revoked' END
  WHERE tenant_id = $2 AND status = 'pending' AND lower(email::text) =
    (SELECT lower(email::text) FROM accounts.invitation WHERE tenant_id = $2 AND id = $3 AND status = 'pending')
`;

// The newest pending invitation, only if unexpired: an older one is superseded.
const CLAIM_BY_EMAIL_SQL = `
  UPDATE accounts.invitation SET status = 'accepted'
  WHERE tenant_id = $1 AND status = 'pending' AND expires_at > now() AND id = (
    SELECT id FROM accounts.invitation
    WHERE tenant_id = $1 AND lower(email::text) = lower($2) AND status = 'pending'
    ORDER BY created_at DESC
    LIMIT 1
  )
  RETURNING id, role
`;

/** Claims the invitation an SSO sign-in provisions from, inside the caller's transaction. */
export async function claimInvitationByEmail(
  client: PgPoolClient,
  tenantId: string,
  email: string,
): Promise<{ id: string; role: Invitation["role"] } | undefined> {
  await client.query(LOCK_BY_EMAIL_SQL, [tenantId, email]);
  const { rows } = await client.query<{ id: string; role: Invitation["role"] }>(CLAIM_BY_EMAIL_SQL, [tenantId, email]);
  if (rows[0]) {
    await client.query(REVOKE_PENDING_BY_EMAIL_SQL, [tenantId, email]);
  }
  return rows[0];
}

export class PgInvitationRepository implements InvitationRepository {
  constructor(
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async insert(input: NewInvitation): Promise<Invitation> {
    return withManagementConnection(this.pool, input.tenantId, async (client) => {
      await client.query(LOCK_BY_EMAIL_SQL, [input.tenantId, input.email]);
      await client.query(REVOKE_PENDING_BY_EMAIL_SQL, [input.tenantId, input.email]);
      const { rows } = await client.query<InvitationRow>(INSERT_INVITATION_SQL, [
        input.tenantId,
        input.email,
        input.role,
        input.invitedByUserId,
        input.tokenHash,
        input.expiresAt,
      ]);
      const row = rows[0];
      if (!row) {
        throw new Error("accounts.invitation insert returned no row");
      }
      return mapInvitationRow(row);
    });
  }

  async findByTokenHash(tokenHash: Buffer): Promise<Invitation | null> {
    const { rows } = await this.resolutionClient.query<InvitationRow>(
      RESOLVE_INVITATION_BY_TOKEN_SQL,
      [tokenHash],
    );
    const row = rows[0];
    return row ? mapInvitationRow(row) : null;
  }

  async findById(tenantID: string, id: string): Promise<Invitation | null> {
    return withManagementConnection(this.pool, tenantID, async (client) => {
      const { rows } = await client.query<InvitationRow>(FIND_BY_ID_SQL, [tenantID, id]);
      const row = rows[0];
      return row ? mapInvitationRow(row) : null;
    });
  }

  async updateStatus(tenantID: string, id: string, status: Invitation["status"]): Promise<void> {
    await withManagementConnection(this.pool, tenantID, async (client) => {
      await client.query(LOCK_BY_ID_SQL, [tenantID, id]);
      await client.query(UPDATE_STATUS_SQL, [status, tenantID, id]);
    });
  }
}
