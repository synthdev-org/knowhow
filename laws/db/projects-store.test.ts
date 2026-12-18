// Phase 2 law, DATABASE-BACKED: the projects law (support/projects-law.ts) over the REAL PgProjectStore and
// PgTenantResolver, so the unique constraints and tenant predicates are the real ones. Runs only against a dedicated test
// database (rule-testing rule 10): see db-support.ts. Without one it registers a skipped test and never connects.
// LIMIT: the test DB user normally bypasses RLS (superuser); isolation here is the store's explicit tenant predicates.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { PgProjectStore } from "../../packages/projects/src/adapters/postgres/pg-project-store.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ProjectsLaw } from "../support/projects-law.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/projects/src/adapters/postgres/migrations/0001_create_project.sql");

class PgProjectsLaw extends ProjectsLaw {
  tx?: Tx;

  protected async world() {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    const { rows } = await pool.query("SELECT to_regclass('public.project') IS NULL AS missing");
    if (rows[0].missing) await pool.query(readFileSync(MIGRATION, "utf-8"));
    const tenants: [string, string] = [randomUUID(), randomUUID()];
    await insertTenant(pool, tenants[0], "projects-0");
    await insertTenant(pool, tenants[1], "projects-1");
    return { store: new PgProjectStore({ pools: { default: pool }, tenantResolver: new PgTenantResolver(pool) }), tenants };
  }

  override async afterRun() {
    await this.tx?.rollback();
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new PgProjectsLaw());
} else {
  it.skip(`projects store law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
