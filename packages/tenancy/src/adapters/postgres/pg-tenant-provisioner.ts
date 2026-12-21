// Postgres-backed `TenantProvisioner` implementation (architecture rule 3 —
// adapters implement domain-defined ports; naming convention: `domain`
// defines `TenantProvisioner`, this adapter package provides
// `PgTenantProvisioner`).
//
// Writes `tenancy.tenant` (migrations/0001_create_tenant.sql) — the table has
// no `tenant_id` column of its own and no RLS (it IS the registry, not
// tenant-scoped data — spec-tenancy.md "Schema"), so a plain statement over
// whichever connection this adapter is handed is sufficient; no
// resolve-then-acquire/SET LOCAL sequence applies here (that pattern exists
// for tables a TENANT owns, not for the registry itself). Mirrors
// `PgTenantResolver`'s own "wired to exactly one fixed connection, wiring
// choice lives in the composition root" convention.
//
// Idempotent on `key` AND creation-observable (the port's two contracts —
// see domain/tenant-provisioner.ts): a call with an existing `key` never
// errors, never inserts a duplicate, never touches the existing row's
// `name`/`status` — and reports `created: false` so callers like `accounts/`'s
// `RegisterAccount` can reject a registration against an established tenant
// instead of silently adopting it. Shape: `ON CONFLICT (key) DO NOTHING ...
// RETURNING` — a returned row proves THIS statement inserted it
// (`created: true`); no row means the key already existed, so a follow-up
// SELECT fetches the established row (`created: false`). The insert-vs-select
// race resolves correctly: `DO NOTHING` waits out a concurrent in-flight
// insert on the same key, so of N concurrent callers exactly one observes
// `created: true`; the losers' follow-up SELECT sees the committed winner.
// (If the winner's transaction instead aborts, the loser's SELECT finds no
// row. The whole insert-then-select sequence is itself idempotent — VALUES
// ($1,$2) + ON CONFLICT DO NOTHING — so this adapter retries it a bounded
// number of times (architecture rule 12: mutating port calls must be safe to
// retry) before giving up and throwing.)
//
// Deliberately NOT `DO UPDATE SET key = EXCLUDED.key` (the
// no-op-self-assign-to-get-RETURNING trick this adapter previously used):
// that shape returns a row on conflict and fresh insert alike, making
// "did I create this tenant?" unobservable — the hole behind the
// dormant-tenant-takeover finding fixed here.

import type {
  ProvisionedTenant,
  ProvisionTenantInput,
  ProvisionTenantResult,
  TenantProvisioner,
} from "../../domain/tenant-provisioner.js";
import type { PgClient, PgConnectable } from "./pg-client.js";

interface TenantRow {
  id: string;
  key: string;
  name: string;
  status: "active" | "suspended" | "offboarding";
}

const INSERT_TENANT_SQL = `
  INSERT INTO tenancy.tenant (key, name)
  VALUES ($1, $2)
  ON CONFLICT (key) DO NOTHING
  RETURNING id, key, name, status
`;

const SELECT_TENANT_BY_KEY_SQL = `
  SELECT id, key, name, status
  FROM tenancy.tenant
  WHERE key = $1
`;

function toResult(row: TenantRow, created: boolean): ProvisionTenantResult {
  return {
    tenant: { id: row.id, key: row.key, name: row.name, status: row.status },
    created,
  };
}

// Bounded attempts for the insert-then-select sequence: 1 initial attempt
// plus 2 retries. This covers only the narrow race where a concurrent
// winner's transaction aborts between our INSERT and SELECT (see class
// comment above) — it should essentially never happen even once, let alone
// on every retry, so a small constant with no backoff is sufficient; this is
// an in-process DB round-trip retry, not a network retry policy.
const MAX_PROVISION_ATTEMPTS = 3;

// Fixed key of the advisory lock that serializes provisionSoleTenant callers.
const SOLE_TENANT_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtext('tenancy.provision_sole_tenant'))";

const SELECT_TWO_TENANTS_SQL = "SELECT id, key, name, status FROM tenancy.tenant LIMIT 2";

const PLAIN_INSERT_TENANT_SQL = "INSERT INTO tenancy.tenant (key, name) VALUES ($1, $2) RETURNING id, key, name, status";

export class PgTenantProvisioner implements TenantProvisioner {
  /** `pool` is only required by {@link provisionSoleTenant} (see PgConnectable). */
  constructor(
    private readonly client: PgClient,
    private readonly pool?: PgConnectable,
  ) {}

  async provisionSoleTenant(input: ProvisionTenantInput): Promise<ProvisionedTenant | null> {
    if (!this.pool) {
      throw new Error("PgTenantProvisioner: provisionSoleTenant needs a connectable pool (one connection for the lock)");
    }
    const conn = await this.pool.connect();
    try {
      await conn.query("BEGIN");
      await conn.query(SOLE_TENANT_LOCK_SQL);
      const { rows } = await conn.query<TenantRow>(SELECT_TWO_TENANTS_SQL);
      let row: TenantRow | undefined;
      if (rows.length === 0) {
        row = (await conn.query<TenantRow>(PLAIN_INSERT_TENANT_SQL, [input.key, input.name])).rows[0];
      } else if (rows.length === 1) {
        row = rows[0];
      }
      await conn.query("COMMIT");
      return row ? { id: row.id, key: row.key, name: row.name, status: row.status } : null;
    } catch (error) {
      await conn.query("ROLLBACK").catch(() => {
        // Best-effort; releasing the connection is what matters for pool health.
      });
      throw error;
    } finally {
      conn.release();
    }
  }

  async provision(input: ProvisionTenantInput): Promise<ProvisionTenantResult> {
    let lastMissError: Error | undefined;

    for (let attempt = 1; attempt <= MAX_PROVISION_ATTEMPTS; attempt++) {
      const inserted = await this.client.query<TenantRow>(INSERT_TENANT_SQL, [input.key, input.name]);
      const insertedRow = inserted.rows[0];
      if (insertedRow) {
        return toResult(insertedRow, true);
      }

      // ON CONFLICT DO NOTHING returned no row — the key already existed (or a
      // concurrent winner just committed it). Fetch the established row.
      const existing = await this.client.query<TenantRow>(SELECT_TENANT_BY_KEY_SQL, [input.key]);
      const existingRow = existing.rows[0];
      if (existingRow) {
        return toResult(existingRow, false);
      }

      // Conflicting insert aborted between our statements. Retry the whole
      // sequence — it's idempotent, so a fresh concurrent insert landing
      // since is still handled correctly (this retry's SELECT finds it, or
      // this retry's own INSERT wins).
      lastMissError = new Error(
        `tenancy.tenant provision found neither an inserted nor an existing row for key ${input.key}`,
      );
    }

    // Retries exhausted — something is very wrong (e.g. the row was deleted
    // between statements repeatedly).
    throw lastMissError;
  }
}
