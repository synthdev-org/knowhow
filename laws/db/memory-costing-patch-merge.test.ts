// lexlegis law, DATABASE-BACKED (plan-agent-memory.md Phase 4, low level LL2): PgMemoryCostingStore.set is a partial,
// idempotent merge. Oracle: an in-memory model of the same rules. Absent fields keep their stored value, an explicit null clears a
// nullable field, null on a non-nullable field is rejected and changes nothing, applying a patch twice equals once, and a
// rejected patch never partially applies. Dedicated test database only (testDatabaseGate).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { DEFAULT_MEMORY_COSTING, MEMORY_COSTING_FIELDS, validateMemoryCostingPatch, type MemoryCostingSettings } from "../../packages/indexing/src/domain/memory-costing.ts";
import { PgMemoryCostingStore } from "../../packages/indexing/src/adapters/postgres/pg-memory-costing-store.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const MIGRATION = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/indexing/src/adapters/postgres/migrations/0029_create_memory_costing_settings.sql");
// One candidate value per field, plus null for every field (a null on a non-nullable field must be rejected).
const VALUES: Record<string, unknown[]> = {
  observationsEnabled: [true, false],
  captureAllowed: [true, false],
  spendLimitMicroUsd: [0, 5_000_000, null],
  period: ["daily", "monthly"],
  perRunTokenCap: [1000, null],
  modelTier: ["general", "indexing"],
  groupingModelTier: ["general", null],
  beliefModelTier: ["indexing", null],
  clusterSizeCap: [2, 50],
  minIntervalMinutes: [1, 60],
  defaultTtlDays: [7, null],
  llmConcurrency: [1, 4],
  alertPct: [10, null],
};

class PatchMergeLaw extends Law {
  tx?: Tx;
  store!: PgMemoryCostingStore;
  tenant = randomUUID();
  model: MemoryCostingSettings = { ...DEFAULT_MEMORY_COSTING };
  problems: string[] = [];

  async given() {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureSchemas(pool);
    const { rows } = await pool.query("SELECT to_regclass('public.memory_costing_settings') IS NULL AS missing");
    if (rows[0].missing) await pool.query(readFileSync(MIGRATION, "utf-8"));
    await pool.query(readFileSync(MIGRATION.replace("0029_create_memory_costing_settings.sql", "0030_memory_costing_capture_allowed.sql"), "utf-8")); // idempotent
    await pool.query(readFileSync(MIGRATION.replace("0029_create_memory_costing_settings.sql", "0032_memory_costing_reflect.sql"), "utf-8")); // idempotent
    this.tenant = randomUUID();
    await insertTenant(pool, this.tenant, "costing-merge");
    this.store = new PgMemoryCostingStore({ default: pool }, new PgTenantResolver(pool));
    this.model = { ...DEFAULT_MEMORY_COSTING };
    this.problems = [];
  }

  private same(label: string, got: MemoryCostingSettings) {
    for (const f of MEMORY_COSTING_FIELDS) if (got[f] !== this.model[f]) this.problems.push(`${label}: ${f} is ${String(got[f])}, model ${String(this.model[f])}`);
  }

  actions() {
    return [
      action("patch", { a: Gen.int(0, 11), av: Gen.int(0, 2), b: Gen.int(0, 11), bv: Gen.int(0, 2), twice: Gen.bool(), useB: Gen.bool() }, async ({ a, av, b, bv, twice, useB }) => {
        const patch: Record<string, unknown> = {};
        for (const [i, v] of [[a, av], ...(useB ? [[b, bv]] : [])] as Array<[number, number]>) {
          const f = MEMORY_COSTING_FIELDS[i]!;
          const opts = [...VALUES[f]!, null]; // null last: invalid for non-nullable fields
          patch[f] = opts[v % opts.length];
        }
        const valid = validateMemoryCostingPatch(patch).ok;
        const before = { ...this.model };
        try {
          const first = await this.store.set(this.tenant, patch as never);
          if (!valid) this.problems.push(`invalid patch accepted: ${JSON.stringify(patch)}`);
          else {
            Object.assign(this.model, patch);
            this.same("after set", first);
            if (twice) this.same("idempotent second set", await this.store.set(this.tenant, patch as never));
          }
        } catch {
          if (valid) this.problems.push(`valid patch rejected: ${JSON.stringify(patch)}`);
          this.model = before;
        }
        this.same("read back", await this.store.get(this.tenant));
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
  lawTest(() => new PatchMergeLaw());
} else {
  it.skip(`memory costing patch-merge law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
