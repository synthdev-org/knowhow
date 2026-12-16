// Postgres-backed `InvitationRepository` implementation (architecture rule
// 3). One class implements the whole port for the same reason
// `PgUserRepository` does — `findByTokenHash` is a bootstrapping resolution
// method (no tenant context yet), every other method is management-path.

import type { Invitation, NewInvitation } from "../../domain/invitation.js";
import type { InvitationRepository } from "../../domain/invitation-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool } from "./pg-pool.js";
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

const UPDATE_STATUS_SQL =
  "UPDATE accounts.invitation SET status = $1 WHERE tenant_id = $2 AND id = $3 AND status = 'pending'";

export class PgInvitationRepository implements InvitationRepository {
  constructor(
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async insert(input: NewInvitation): Promise<Invitation> {
    return withManagementConnection(this.pool, input.tenantId, async (client) => {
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
      await client.query(UPDATE_STATUS_SQL, [status, tenantID, id]);
    });
  }
}
