// Phase 4 law, DATABASE-BACKED (plan-agent-memory.md Phase 4): tenant A's costing settings and spend are invisible to tenant B,
// and only an admin can write. Real PgMemoryCostingStore + PgTenantResolver over a dedicated test database (rule-testing
// rule 10), driven through the real accounts use cases (CASL gate). Spend goes through the REAL PgUsageRecorder, llm_usage_log and PgUsageQuery (priced observations rows), read back by both the readout and the BudgetGuard.
// LIMIT: the test DB user normally bypasses RLS (superuser); isolation here is the store's explicit tenant predicates. The
// FORCE RLS policy itself is proven by pg-memory-costing-store.integration.test.ts under a disposable non-superuser role.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { GetMemoryCosting } from "../../packages/accounts/src/app/get-memory-costing.ts";
import { GetMemoryCostingSpend } from "../../packages/accounts/src/app/get-memory-costing-spend.ts";
import { UpdateMemoryCosting } from "../../packages/accounts/src/app/update-memory-costing.ts";
import { PgMemoryCostingStore } from "../../packages/indexing/src/adapters/postgres/pg-memory-costing-store.ts";
import { BudgetGuard, GetUsageSummary, PgUsageQuery, PgUsageRecorder } from "../../packages/llm-usage/src/index.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/indexing/src/adapters/postgres/migrations/0029_create_memory_costing_settings.sql");
const LLM_MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/llm-usage/src/adapters/postgres/migrations");
const TTLS = [1, 7, 30, 90];

class CostingIsolationLaw extends Law {
  tx?: Tx;
  tenants: [string, string] = [randomUUID(), randomUUID()];
  store!: PgMemoryCostingStore;
  recorder!: PgUsageRecorder;
  query!: PgUsageQuery;
  summary!: GetUsageSummary;
  ledger = new Map<string, number>(); // model: USD recorded per tenant (1000 input tokens = 1 USD)
  expect: Array<number | null> = [null, null]; // model: defaultTtlDays per tenant
  problems: string[] = [];

  async given() {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    const { rows } = await pool.query("SELECT to_regclass('public.memory_costing_settings') IS NULL AS missing");
    if (rows[0].missing) await pool.query(readFileSync(MIGRATION, "utf-8"));
    await pool.query(readFileSync(MIGRATION.replace("0029_create_memory_costing_settings.sql", "0030_memory_costing_capture_allowed.sql"), "utf-8")); // idempotent
    await pool.query(readFileSync(MIGRATION.replace("0029_create_memory_costing_settings.sql", "0032_memory_costing_reflect.sql"), "utf-8")); // idempotent
    if ((await pool.query("SELECT to_regclass('public.llm_usage_log') IS NULL AS m")).rows[0].m) {
      for (const f of readdirSync(LLM_MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) await pool.query(readFileSync(path.join(LLM_MIGRATIONS, f), "utf-8"));
    }
    await pool.query("INSERT INTO llm_pricing (provider, model, input_cost_per_1k, output_cost_per_1k) VALUES ('law-p', 'law-m', 1, 1) ON CONFLICT DO NOTHING");
    this.tenants = [randomUUID(), randomUUID()];
    await insertTenant(pool, this.tenants[0], "costing-0");
    await insertTenant(pool, this.tenants[1], "costing-1");
    const resolver = new PgTenantResolver(pool);
    this.store = new PgMemoryCostingStore({ default: pool }, resolver);
    this.recorder = new PgUsageRecorder({ default: pool }, resolver);
    this.query = new PgUsageQuery({ default: pool }, resolver);
    this.summary = new GetUsageSummary(resolver, this.query);
    this.ledger = new Map();
    this.expect = [null, null];
    this.problems = [];
  }

  private update(audit: unknown[] = []) {
    return new UpdateMemoryCosting({ memoryCostingAdmin: this.store, expiryEnabled: true, auditLog: (_e, f) => void audit.push(f) });
  }

  actions() {
    return [
      action("admin_write", { t: Gen.int(0, 1), ttl: Gen.int(0, TTLS.length - 1), on: Gen.bool() }, async ({ t, ttl, on }) => {
        await this.update().execute({ actingRole: "admin", actingUserId: "u", tenantId: this.tenants[t]!, patch: { defaultTtlDays: TTLS[ttl]!, observationsEnabled: on, perRunTokenCap: 1000 } });
        this.expect[t] = TTLS[ttl]!;
      }),
      action("member_write", { t: Gen.int(0, 1) }, async ({ t }) => {
        const before = await this.store.get(this.tenants[t]!);
        try {
          await this.update().execute({ actingRole: "member", actingUserId: "u", tenantId: this.tenants[t]!, patch: { observationsEnabled: true, perRunTokenCap: 1000, defaultTtlDays: 3 } });
          this.problems.push("a member wrote costing settings");
        } catch {
          // forbidden, expected
        }
        const after = await this.store.get(this.tenants[t]!);
        if (JSON.stringify(before) !== JSON.stringify(after)) this.problems.push("a refused member write changed the row");
      }),
      action("spend", { t: Gen.int(0, 1), usd: Gen.int(1, 9) }, async ({ t, usd }) => {
        await this.recorder.record({ tenantId: this.tenants[t]!, provider: "law-p", model: "law-m", host: "h", callSite: "observations_grouping", usage: { inputTokens: usd * 1000, outputTokens: 0 }, latencyMs: 1, status: "success" });
        this.ledger.set(this.tenants[t]!, (this.ledger.get(this.tenants[t]!) ?? 0) + usd);
      }),
      action("reset", { t: Gen.int(0, 1) }, async ({ t }) => {
        await this.store.reset(this.tenants[t]!);
        this.expect[t] = null;
      }),
      action("read_both", {}, async () => {
        const get = new GetMemoryCosting({ memoryCostingAdmin: this.store });
        const spend = new GetMemoryCostingSpend({
          memoryCostingAdmin: this.store,
          usageSummary: this.summary,
        });
        const guard = new BudgetGuard(this.query, () => new Date());
        for (const t of [0, 1]) {
          const id = this.tenants[t]!;
          for (const role of ["admin", "member"] as const) {
            const view = await get.execute({ actingRole: role, tenantId: id });
            if (view.defaultTtlDays !== this.expect[t]) this.problems.push(`tenant ${t} read ${view.defaultTtlDays}, expected ${this.expect[t]} (a neighbour's value leaked?)`);
            const s = await spend.execute({ actingRole: role, tenantId: id });
            const own = this.ledger.get(id) ?? 0;
            if (Math.abs(s.spendUsd - own) > 1e-9) this.problems.push(`tenant ${t} spend ${s.spendUsd} is not its own ledger ${own}`);
            const d = await guard.checkBeforeCall({ tenantId: id, limitMicroUsd: 1e12, period: "monthly", perRunTokenCap: null, runTokensSoFar: 0 });
            if (d.kind !== "ok" || d.spendMicroUsd !== own * 1_000_000) this.problems.push(`tenant ${t} guard saw ${JSON.stringify(d)}, own ledger ${own}`);
          }
        }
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
  lawTest(() => new CostingIsolationLaw());
} else {
  it.skip(`memory costing isolation law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
