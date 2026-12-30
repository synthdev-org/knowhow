// lexlegis law (plan-agent-memory.md Phase 4, low-level): costing settings are read per tenant from the database, never from an
// environment variable. Two arms:
//  1. structural: the settings, budget-guard, TTL-resolver and use-case source files contain no `process.env`;
//  2. behavioural, REAL Postgres (dedicated test database only; without one this registers a skipped test and never connects):
//     whatever sequence of settings writes happens, the very next guard decision and the very next remember TTL follow the row,
//     computed by an oracle from the last write, with the environment untouched.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { PgMemoryCostingStore } from "../packages/indexing/src/adapters/postgres/pg-memory-costing-store.ts";
import { BudgetGuard } from "../packages/llm-usage/src/app/budget-guard.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { MemoryCostingTtl } from "../packages/agent-notes/src/adapters/indexing/memory-costing-ttl.ts";
import { PgTenantResolver } from "../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db/db-support.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILES = [
  "packages/indexing/src/domain/memory-costing.ts",
  "packages/indexing/src/adapters/postgres/pg-memory-costing-store.ts",
  "packages/llm-usage/src/app/budget-guard.ts",
  "packages/agent-notes/src/adapters/indexing/memory-costing-ttl.ts",
  "packages/accounts/src/app/get-memory-costing.ts",
  "packages/accounts/src/app/update-memory-costing.ts",
  "packages/accounts/src/app/get-memory-costing-spend.ts",
];
const MIGRATION = path.join(ROOT, "packages/indexing/src/adapters/postgres/migrations/0029_create_memory_costing_settings.sql");
const DAY_MS = 86_400_000;
const MICRO = 1_000_000;
const SPEND_MICRO = 2 * MICRO; // the fake ledger's period spend

class SettingsFromDbLaw extends Law {
  tx?: Tx;
  store!: PgMemoryCostingStore;
  tenant = randomUUID();
  limit: number | null = null;
  ttl: number | null = null;
  problems: string[] = [];
  n = 0;
  guard = new BudgetGuard({ summarize: async () => [{ groupKey: "observations_grouping", inputTokens: 0, outputTokens: 0, costUsd: SPEND_MICRO / MICRO, callCount: 1, errorCount: 0 }] }, () => new Date("2026-12-27T10:00:00Z"));

  async given() {
    // Structural arm, every run: no env read in the settings path.
    for (const f of FILES) {
      const src = readFileSync(path.join(ROOT, f), "utf-8").replace(/\/\/.*$/gm, "");
      if (/process\.env|import\.meta\.env/.test(src)) throw new Error(`${f} reads the environment`);
    }
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    const { rows } = await pool.query("SELECT to_regclass('public.memory_costing_settings') IS NULL AS missing");
    if (rows[0].missing) await pool.query(readFileSync(MIGRATION, "utf-8"));
    await pool.query(readFileSync(MIGRATION.replace("0029_create_memory_costing_settings.sql", "0030_memory_costing_capture_allowed.sql"), "utf-8")); // idempotent
    await pool.query(readFileSync(MIGRATION.replace("0029_create_memory_costing_settings.sql", "0032_memory_costing_reflect.sql"), "utf-8")); // idempotent
    this.tenant = randomUUID();
    await insertTenant(pool, this.tenant, "costing-db");
    this.store = new PgMemoryCostingStore({ default: pool }, new PgTenantResolver(pool));
    this.limit = null;
    this.ttl = null;
    this.problems = [];
    this.n = 0;
  }

  actions() {
    return [
      action("set_limit", { v: Gen.int(0, 4) }, async ({ v }) => {
        this.limit = v === 0 ? null : v * MICRO;
        await this.store.set(this.tenant, { spendLimitMicroUsd: this.limit });
      }),
      action("set_ttl", { v: Gen.int(0, 3) }, async ({ v }) => {
        this.ttl = v === 0 ? null : v * 10;
        await this.store.set(this.tenant, { defaultTtlDays: this.ttl });
      }),
      action("next_run_and_write", {}, async () => {
        const s = await this.store.resolve(this.tenant);
        const d = await this.guard.checkBeforeCall({ tenantId: this.tenant, limitMicroUsd: s.spendLimitMicroUsd, period: s.period, perRunTokenCap: 1_000_000, runTokensSoFar: 0 });
        const want = this.limit !== null && SPEND_MICRO >= this.limit ? "stop" : "ok";
        if (d.kind !== want) this.problems.push(`guard said ${d.kind} for limit ${this.limit}, row says ${want}`);

        const world = new NotesWorld();
        const events: Array<{ expiresAt?: string }> = [];
        const push = world.push.bind(world);
        world.push = async (t, e) => (events.push(e as never), push(t, e));
        const now = Date.parse("2026-12-27T00:00:00Z");
        // NotesWorld accepts only its own TENANT id, so the resolver is bridged onto the real row's tenant.
        const settings = new MemoryCostingTtl({ resolve: () => this.store.resolve(this.tenant) });
        await new RememberNote({ pusher: world, catalog: world, inbox: world, tenantSettings: settings, now: () => now }).execute({ tenantId: TENANT, authorUuid: AUTHORS[0]!, authorDisplayName: "d", key: `k${this.n++}`, payload: { title: "t", body: "b" } });
        const got = events.at(-1)?.expiresAt;
        const wantTtl = this.ttl === null ? undefined : new Date(now + this.ttl * DAY_MS).toISOString();
        if (got !== wantTtl) this.problems.push(`remember ttl ${String(got)} for row ttl ${this.ttl}`);
      }),
    ];
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new SettingsFromDbLaw());
} else {
  it.skip(`memory costing settings-from-db law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
