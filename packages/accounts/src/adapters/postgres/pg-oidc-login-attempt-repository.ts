// Postgres-backed `OidcLoginAttemptRepository` implementation (architecture
// rule 3). `insert`/`markConsumed` are ordinary RLS-scoped management-path
// writes (the tenant is already known by `StartOidcLogin` time); only
// `findByStateHash` is a bootstrapping resolution (mirrors
// `PgPasswordResetRepository`'s own split). `deleteExpired` is the purge
// scheduler's own maintenance query — unscoped by tenant (it sweeps every
// tenant's expired rows in one statement), so it runs on the raw pool
// connection rather than through `withManagementConnection` (there is no
// single tenant to `SET LOCAL` for a cross-tenant sweep); this is safe
// because it is a schema-owner-privileged maintenance operation, not a
// tenant-facing read/write.

import type { NewOidcLoginAttempt, OidcLoginAttempt } from "../../domain/oidc-login-attempt.js";
import type { OidcLoginAttemptRepository } from "../../domain/oidc-login-attempt-repository.js";
import type { PgClient } from "./pg-client.js";
import type { PgPool } from "./pg-pool.js";
import { withManagementConnection } from "./tenant-scoped.js";

interface OidcLoginAttemptRow {
  id: string;
  tenant_id: string;
  state_hash: Buffer;
  pkce_verifier: string;
  nonce: string | null;
  browser_binding_hash: Buffer | null;
  expires_at: string | Date;
  consumed_at: string | Date | null;
  created_at: string | Date;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

function toIsoOrNull(value: string | Date | null): string | null {
  return value === null ? null : toIso(value);
}

function mapRow(row: OidcLoginAttemptRow): OidcLoginAttempt {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    stateHash: row.state_hash.toString("hex"),
    pkceVerifier: row.pkce_verifier,
    nonce: row.nonce,
    browserBindingHash: row.browser_binding_hash?.toString("hex") ?? null,
    expiresAt: toIso(row.expires_at),
    consumedAt: toIsoOrNull(row.consumed_at),
    createdAt: toIso(row.created_at),
  };
}

const INSERT_SQL = `
  INSERT INTO accounts.oidc_login_attempt (tenant_id, state_hash, pkce_verifier, expires_at, nonce, browser_binding_hash)
  VALUES ($1, $2, $3, $4, $5, $6)
  RETURNING *
`;

const RESOLVE_BY_STATE_HASH_SQL = "SELECT * FROM accounts.resolve_oidc_login_attempt_bound($1)";

const MARK_CONSUMED_SQL =
  "UPDATE accounts.oidc_login_attempt SET consumed_at = now() WHERE tenant_id = $1 AND id = $2 AND consumed_at IS NULL RETURNING id";

// RETURNING id (rather than relying on the driver's rowCount) — this
// module's own minimal PgConnection/PgClient shapes (pg-pool.ts) declare
// only `{ rows: T[] }`, not a rowCount field, so counting `rows.length` stays
// within that deliberately narrow interface (architecture rule 5 — no
// dependency on `pg`'s own richer QueryResult type).
const DELETE_EXPIRED_SQL = "DELETE FROM accounts.oidc_login_attempt WHERE expires_at <= $1 RETURNING id";

export class PgOidcLoginAttemptRepository implements OidcLoginAttemptRepository {
  constructor(
    private readonly resolutionClient: PgClient,
    private readonly pool: PgPool,
  ) {}

  async insert(input: NewOidcLoginAttempt): Promise<OidcLoginAttempt> {
    return withManagementConnection(this.pool, input.tenantId, async (client) => {
      const { rows } = await client.query<OidcLoginAttemptRow>(INSERT_SQL, [
        input.tenantId,
        input.stateHash,
        input.pkceVerifier,
        input.expiresAt,
        input.nonce,
        input.browserBindingHash,
      ]);
      const row = rows[0];
      if (!row) {
        throw new Error("accounts.oidc_login_attempt insert returned no row");
      }
      return mapRow(row);
    });
  }

  async findByStateHash(stateHash: Buffer): Promise<OidcLoginAttempt | null> {
    const { rows } = await this.resolutionClient.query<OidcLoginAttemptRow>(RESOLVE_BY_STATE_HASH_SQL, [stateHash]);
    const row = rows[0];
    return row ? mapRow(row) : null;
  }

  async markConsumed(tenantId: string, id: string): Promise<boolean> {
    return withManagementConnection(this.pool, tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>(MARK_CONSUMED_SQL, [tenantId, id]);
      return rows.length > 0;
    });
  }

  async deleteExpired(now: string): Promise<number> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query<{ id: string }>(DELETE_EXPIRED_SQL, [now]);
      return rows.length;
    } finally {
      client.release();
    }
  }
}
