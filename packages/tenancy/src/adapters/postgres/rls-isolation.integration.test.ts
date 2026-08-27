// The CROSS-TENANT RLS ISOLATION TEMPLATE (docs/plans/plan-phase-1.md
// "1. tenancy/" Tests; docs/specs/spec-tenancy.md "Testing implications").
// This is the exact suite shape `llm-usage/` and `identity/` each replicate
// against their own tenant-scoped tables this same phase, and every later
// tenant-owning module reuses thereafter — write/read it as the pattern to
// copy, not just a one-off test.
//
// Real dependency only (rule-testing rule 7): connects to the actual
// compose Postgres container, never a mock. `tenancy.tenant` itself carries
// no RLS (it's the registry, not tenant-scoped data — spec-tenancy.md
// "Schema"), so this suite applies the canonical `tenantIsolationRlsDdl()`
// template (this module's own reusable export, the same one `llm-usage/`
// and `identity/` will call verbatim) to a disposable throwaway table.
//
// Proves:
//   1. A missing `SET LOCAL app.tenant_id` fails closed — never another
//      tenant's rows. Empirically, on a reused connection this surfaces as
//      a thrown error (invalid uuid cast on the reverted-to-empty-string
//      GUC), not a silently-empty result set — see the test's own comment;
//      isolation holds either way, but the exact mechanism is worth
//      documenting since spec-tenancy.md's prose describes only the
//      "evaluates to NULL" framing.
//   2. `SET LOCAL` (not bare `SET`) does not leak a tenant's scope across
//      transactions on a REUSED pooled connection — the specific hazard a
//      transaction-mode pooler creates for a bare `SET`.
//
// Postgres superusers always bypass RLS regardless of `FORCE` (the compose/
// CI connection role, created via `POSTGRES_USER`, is a superuser), so
// every RLS-sensitive statement below runs after `SET LOCAL ROLE` switches
// the *effective* role for that transaction to a disposable, non-owner,
// non-superuser role created for this suite. Seeding both tenants' rows
// happens over the original (bypassing) connection, since seeding
// deterministic fixture data is not itself the property under test.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d postgres

import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SET_LOCAL_TENANT_ID_SQL, tenantIsolationRlsDdl } from "./rls-template.js";

const SCHEMA = "tenancy_rls_isolation_test";
const TABLE = `${SCHEMA}.probe`;
const ROLE = "tenancy_rls_isolation_test_role";

describe("cross-tenant RLS isolation template", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantA = randomUUID();
  const tenantB = randomUUID();

  beforeAll(async () => {
    await client.connect();

    // Fresh throwaway schema/table/role every run — this suite owns none of
    // this permanently, it only borrows Postgres to prove the template.
    await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;`);
    await client.query(`CREATE SCHEMA ${SCHEMA};`);
    await client.query(`
      CREATE TABLE ${TABLE} (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id UUID NOT NULL,
        value TEXT NOT NULL
      );
    `);
    // The exact template llm-usage/ and identity/ reuse verbatim.
    await client.query(tenantIsolationRlsDdl(TABLE));

    await client.query(`DROP ROLE IF EXISTS ${ROLE};`);
    // NOLOGIN: this suite only ever reaches this role via `SET LOCAL ROLE`
    // from the superuser connection above, never a direct login — no second
    // set of credentials needs wiring through CI for this test to work.
    await client.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await client.query(`GRANT USAGE ON SCHEMA ${SCHEMA} TO ${ROLE};`);
    await client.query(`GRANT SELECT, INSERT ON ${TABLE} TO ${ROLE};`);

    // Seed both tenants' rows over the (RLS-bypassing) superuser connection
    // — deterministic fixture data, not itself exercising the policy.
    await client.query(
      `INSERT INTO ${TABLE} (tenant_id, value) VALUES ($1, 'tenant-a-row'), ($2, 'tenant-b-row');`,
      [tenantA, tenantB],
    );
  });

  afterAll(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE;`);
    await client.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await client.end();
  });

  it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${ROLE};`);
      await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

      const { rows } = await client.query<{ value: string }>(`SELECT value FROM ${TABLE};`);

      expect(rows).toEqual([{ value: "tenant-a-row" }]);
    } finally {
      await client.query("COMMIT");
    }
  });

  it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
    // Same physical connection as the previous test — this is precisely the
    // "reused pooled connection" hazard: a transaction that forgets to scope
    // itself must not inherit the prior transaction's tenant (a bare `SET`
    // would leak it) and must not see anyone's rows.
    //
    // Empirically verified against real Postgres (not assumed from prose):
    // spec-tenancy.md's literal policy predicate,
    // `current_setting('app.tenant_id')::uuid` with no `missing_ok` third
    // argument, does NOT evaluate to NULL here. On a connection that
    // already set this GUC once (exactly this "reused pooled connection"
    // case — decision 1's resolve-then-acquire sequence means any real
    // connection has done so before), `SET LOCAL`'s reversion at COMMIT
    // leaves the session-level value as an empty string, not NULL, so the
    // `::uuid` cast throws `invalid input syntax for type uuid`. Isolation
    // still holds — the query fails closed and returns zero rows, no
    // cross-tenant leak either way — but the mechanism is a thrown error,
    // not a silently-empty result set. (A genuinely fresh session that has
    // *never* set the GUC at all throws a different error,
    // `unrecognized configuration parameter`, for the same underlying
    // reason — the literal predicate has no `missing_ok` fallback for
    // either "never set" or "reverted to empty" cases.)
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${ROLE};`);
      // Deliberately no SET LOCAL app.tenant_id here.

      await expect(client.query(`SELECT value FROM ${TABLE};`)).rejects.toThrow(
        /invalid input syntax for type uuid/,
      );
    } finally {
      // The transaction is already aborted by the thrown error above —
      // ROLLBACK (not COMMIT) is the correct way to close it before the
      // next test's fresh BEGIN.
      await client.query("ROLLBACK");
    }
  });

  it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL ROLE ${ROLE};`);
      await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantB]);

      const { rows } = await client.query<{ value: string }>(`SELECT value FROM ${TABLE};`);

      expect(rows).toEqual([{ value: "tenant-b-row" }]);
    } finally {
      await client.query("COMMIT");
    }
  });
});
