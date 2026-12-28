// lexlegis law (DATABASE-BACKED, plan-agent-memory.md Phase 2 law LL1): migration defaults for the shared-memory columns.
//  - identity 0007: every key row has memory_write = false unless the issuer was asked for true; the REAL PgAgentKeyIssuer writes
//    exactly `memoryWrite === true` (an omitted flag, false, and any non-true value store false); a row inserted the pre-0007
//    way (column omitted) is false; no row is ever NULL (the column is NOT NULL DEFAULT false);
//  - runtime 0013: connector_push_inbox.shared_by / shared_at exist, are nullable and have no default, so every existing and
//    every webhook row has them NULL (skipped with a reason when the test database has no connector_push_inbox yet).
// Runs in the lexlegis outer transaction on the dedicated test database only (rule-testing rule 10).
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { expect, it } from "vitest";

import { PgAgentKeyIssuer } from "../../packages/identity/src/adapters/postgres/pg-agent-key-issuer.ts";
import { ensureSchemas, insertTenant, muteIdentityRoleWarning, openTx, splitControlStatements, testDatabaseGate } from "./db-support.ts";

let issued = 0;
let legacy = 0;

class MemoryMigrationDefaultsLaw extends Law {
  tx?: Tx;
  pool: any;
  restoreWarn?: () => void;
  tenant = "";
  expected = new Map<string, boolean>();
  problems: string[] = [];

  override async beforeRun() {
    this.restoreWarn = muteIdentityRoleWarning();
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureSchemas(this.pool);
    this.tenant = randomUUID();
    await insertTenant(this.pool, this.tenant, "ll1");
    this.expected = new Map();
    this.problems = [];
  }
  override async afterRun() {
    this.restoreWarn?.();
    await this.tx?.rollback();
  }
  override runs() { return 40; }
  override maxActions() { return 8; }
  given() {}

  actions() {
    return [
      action("issue", { flag: Gen.choice<boolean | undefined>([true, false, undefined]) }, async ({ flag }) => {
        const issuer = new PgAgentKeyIssuer(splitControlStatements(this.pool));
        const k = await issuer.issue({ tenantId: this.tenant, userId: randomUUID(), displayName: "k", ...(flag !== undefined && { memoryWrite: flag }) });
        issued++;
        this.expected.set(k.id, flag === true);
        if (k.memoryWrite !== (flag === true)) this.problems.push(`issuer returned memoryWrite ${k.memoryWrite} for ${String(flag)}`);
      }),
      action("legacy_row", {}, async () => {
        // A row written the way a pre-0007 build did: the column is not named.
        const { rows } = await this.pool.query(
          "INSERT INTO identity.agent_key (tenant_id, key_hash, user_id, display_name, slot, status, expires_at) VALUES ($1, $2, $3, 'legacy', 1, 'active', now() + interval '1 day') RETURNING id",
          [this.tenant, Buffer.from(randomUUID()), randomUUID()],
        );
        legacy++;
        this.expected.set(rows[0].id, false);
      }),
    ];
  }

  async check(c: C) {
    const { rows } = await this.pool.query("SELECT id, memory_write FROM identity.agent_key WHERE tenant_id = $1", [this.tenant]);
    for (const r of rows) {
      if (r.memory_write === null || r.memory_write !== this.expected.get(r.id)) this.problems.push(`row ${r.id} memory_write=${String(r.memory_write)} expected ${String(this.expected.get(r.id))}`);
    }
    c.verify(rows.length === this.expected.size, `stored ${rows.length} rows, issued ${this.expected.size}`);
    const col = await this.pool.query("SELECT is_nullable, column_default FROM information_schema.columns WHERE table_schema='identity' AND table_name='agent_key' AND column_name='memory_write'");
    c.verify(col.rows[0]?.is_nullable === "NO" && /false/.test(col.rows[0]?.column_default ?? ""), "agent_key.memory_write is not NOT NULL DEFAULT false");
    const inbox = await this.pool.query("SELECT column_name, is_nullable, column_default FROM information_schema.columns WHERE table_name='connector_push_inbox' AND column_name IN ('shared_by','shared_at')");
    if (inbox.rows.length > 0) {
      c.verify(inbox.rows.length === 2, "connector_push_inbox lacks shared_by or shared_at");
      for (const r of inbox.rows) c.verify(r.is_nullable === "YES" && r.column_default === null, `${r.column_name} must be nullable with no default`);
    }
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

const gate = testDatabaseGate();
if (gate.ok) lawTest(() => new MemoryMigrationDefaultsLaw());
else it.skip(`memory_migration_defaults law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => expect(gate.reason).toBeTruthy());
void issued; void legacy;
