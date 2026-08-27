// Postgres-backed `PasswordResetRepository` implementation (architecture
// rule 3). One class implements the whole port for the same reason
// `PgUserRepository` does — `findByTokenHash` is a bootstrapping resolution
// method (no tenant context yet), every other method is management-path.

import type { NewPasswordReset, PasswordReset } from "../../domain/password-reset.js";
import type { PasswordResetRepository } from "../../domain/password-reset-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool } from "./pg-pool.js";
import { withManagementConnection } from "./tenant-scoped.js";

interface PasswordResetRow {
  id: string;
  tenant_id: string;
  user_id: string;
  token_hash: Buffer;
  status: PasswordReset["status"];
  expires_at: string | Date;
  created_at: string | Date;
}

/** node-pg returns `timestamptz` columns as `Date` by default; normalize to ISO 8601 either way (mirrors identity/'s and connectors/runtime's own pg-api-key-lister.ts/pg-sync-state-store.ts convention). */
function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapPasswordResetRow(row: PasswordResetRow): PasswordReset {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    tokenHash: row.token_hash.toString("hex"),
    status: row.status,
    expiresAt: toIso(row.expires_at),
    createdAt: toIso(row.created_at),
  };
}

const RESOLVE_PASSWORD_RESET_BY_TOKEN_SQL =
  "SELECT * FROM accounts.resolve_password_reset_by_token($1)";

const INSERT_PASSWORD_RESET_SQL = `
  INSERT INTO accounts.password_reset (tenant_id, user_id, token_hash, expires_at)
  VALUES ($1, $2, $3, $4)
  RETURNING *
`;

const MARK_USED_SQL =
  "UPDATE accounts.password_reset SET status = 'used' WHERE tenant_id = $1 AND id = $2";

export class PgPasswordResetRepository implements PasswordResetRepository {
  constructor(
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async insert(input: NewPasswordReset): Promise<PasswordReset> {
    return withManagementConnection(this.pool, input.tenantId, async (client) => {
      const { rows } = await client.query<PasswordResetRow>(INSERT_PASSWORD_RESET_SQL, [
        input.tenantId,
        input.userId,
        input.tokenHash,
        input.expiresAt,
      ]);
      const row = rows[0];
      if (!row) {
        throw new Error("accounts.password_reset insert returned no row");
      }
      return mapPasswordResetRow(row);
    });
  }

  async findByTokenHash(tokenHash: Buffer): Promise<PasswordReset | null> {
    const { rows } = await this.resolutionClient.query<PasswordResetRow>(
      RESOLVE_PASSWORD_RESET_BY_TOKEN_SQL,
      [tokenHash],
    );
    const row = rows[0];
    return row ? mapPasswordResetRow(row) : null;
  }

  async markUsed(tenantID: string, id: string): Promise<void> {
    await withManagementConnection(this.pool, tenantID, async (client) => {
      await client.query(MARK_USED_SQL, [tenantID, id]);
    });
  }
}
