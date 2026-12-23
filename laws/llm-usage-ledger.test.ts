// lexlegis law (stateful property test), DATABASE-BACKED: the llm-usage ledger (spec-llm-observability.md,
// "making tracking structurally unavoidable"), checked over the REAL InstrumentedChatModel (llm-provider), the
// REAL RecordUsage, PgUsageRecorder, PgUsageQuery, ListUsageEntries / GetUsageSummary / GetTotalCost, the REAL
// PgTenantResolver and the shipped llm-usage migrations. Only the RawChatModel (the provider seam) is a scripted fake.
//
// Model: per tenant, a list of expected ledger rows, one per generateJSON call, whatever its outcome:
//   - ok after k malformed attempts (k = 0..2): status success, usage = (k+1) attempts' tokens (retries are ONE call);
//   - malformed on all 3 attempts: status error / malformed_json, usage = 3 attempts, the call throws;
//   - raw provider failure (timeout / 429 / other): status error / classified type, one attempt, never retried.
// Properties, after every step:
//  - per tenant, the ledger (read back through the tenant's own ListUsageEntries) equals the model's rows:
//    exactly one row per call (no drops on failure, no duplicates on retry), same status/errorType/callSite/tokens;
//  - the summary (groupBy call_site) and total-cost call/error counts agree with the same model;
//  - a tenant's reads never contain another tenant's rows (every row's tenant is the reader; the raw table
//    holds exactly the sum of the tenants' model rows).
// LIMIT: the test DB user normally bypasses RLS (superuser), so isolation here is the adapters' own predicates,
// not the policy. Recorder-failure swallowing and suspended tenants are out of scope. Sequential only.
//
// Runs only against a dedicated test database (rule-testing rule 10): see db/db-support.ts.
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { metrics, trace } from "@opentelemetry/api";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { InstrumentedChatModel, type RawChatModel } from "../packages/llm-provider/src/index.ts";
import { GetTotalCost, GetUsageSummary, ListUsageEntries, PgUsageQuery, PgUsageRecorder, RecordUsage, CALL_SITES, type CallSite } from "../packages/llm-usage/src/index.ts";
import { PgTenantResolver } from "../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db/db-support.ts";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../packages/llm-usage/src/adapters/postgres/migrations");
const N_TENANTS = 3;
const IN_PER_ATTEMPT = 10;
const OUT_PER_ATTEMPT = 3;
const DAY = 24 * 60 * 60 * 1000;

type Outcome = "ok" | "ok_after_1" | "ok_after_2" | "malformed_exhausted" | "timeout" | "rate_limited" | "provider_error";
const OUTCOMES: Outcome[] = ["ok", "ok_after_1", "ok_after_2", "malformed_exhausted", "timeout", "rate_limited", "provider_error"];

interface Expected { key: string; status: "success" | "error"; errorType: string | null; callSite: string; inTok: number; outTok: number }
const keyOf = (e: { status: string; errorType: string | null; callSite: string; inTok: number; outTok: number }) =>
  `${e.callSite}|${e.status}|${e.errorType}|${e.inTok}|${e.outTok}`;

/** Scripted provider seam: each generateRaw call pops the next scripted step. */
class ScriptedRaw implements RawChatModel {
  readonly provider = "lm-studio";
  readonly model = "law-model";
  readonly host = "http://law.invalid";
  script: ("good" | "bad" | Error)[] = [];
  async generateRaw() {
    const step = this.script.shift();
    if (step instanceof Error) throw step;
    return { text: step === "bad" ? "not json at all" : '{"ok":true}', usage: { inputTokens: IN_PER_ATTEMPT, outputTokens: OUT_PER_ATTEMPT } };
  }
}

function plan(o: Outcome): { script: ("good" | "bad" | Error)[]; exp: Omit<Expected, "key" | "callSite"> } {
  const ok = (bad: number) => ({ script: [...Array(bad).fill("bad"), "good"] as ("good" | "bad")[], exp: { status: "success" as const, errorType: null, inTok: (bad + 1) * IN_PER_ATTEMPT, outTok: (bad + 1) * OUT_PER_ATTEMPT } });
  const fail = (e: Error, errorType: string) => ({ script: [e], exp: { status: "error" as const, errorType, inTok: 0, outTok: 0 } });
  switch (o) {
    case "ok": return ok(0);
    case "ok_after_1": return ok(1);
    case "ok_after_2": return ok(2);
    case "malformed_exhausted": return { script: ["bad", "bad", "bad"], exp: { status: "error", errorType: "malformed_json", inTok: 3 * IN_PER_ATTEMPT, outTok: 3 * OUT_PER_ATTEMPT } };
    case "timeout": return fail(new Error("request timed out"), "timeout");
    case "rate_limited": return fail(new Error("HTTP 429 too many"), "rate_limited");
    case "provider_error": return fail(new Error("boom"), "provider_error");
  }
}

class LlmUsageLedgerLaw extends Law {
  tx?: Tx;
  pool: any;
  tenants: string[] = [];
  expected: Expected[][] = [];
  raw = new ScriptedRaw();
  model!: InstrumentedChatModel;
  list!: ListUsageEntries;
  summary!: GetUsageSummary;
  total!: GetTotalCost;
  problems: string[] = [];

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureSchemas(this.pool);
    if ((await this.pool.query("SELECT to_regclass('public.llm_usage_log') IS NULL AS m")).rows[0].m) {
      for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) await this.pool.query(readFileSync(path.join(MIGRATIONS, f), "utf-8"));
    }
    this.tenants = [];
    this.expected = [];
    this.problems = [];
    for (let i = 0; i < N_TENANTS; i++) {
      const id = randomUUID();
      await insertTenant(this.pool, id, `ledger-${i}`);
      this.tenants.push(id);
      this.expected.push([]);
    }
    const resolver = new PgTenantResolver(this.pool);
    const pools = { default: this.pool } as never;
    const query = new PgUsageQuery(pools, resolver);
    this.model = new InstrumentedChatModel(this.raw, new RecordUsage(resolver, new PgUsageRecorder(pools, resolver)), trace.getTracer("law"), metrics.getMeter("law"));
    this.list = new ListUsageEntries(resolver, query);
    this.summary = new GetUsageSummary(resolver, query);
    this.total = new GetTotalCost(resolver, query);
  }
  override async afterRun() {
    await this.tx?.rollback();
  }

  override runs() { return 30; }
  override maxActions() { return 15; }
  given() {}

  private range() {
    const now = Date.now();
    return { from: new Date(now - DAY).toISOString(), to: new Date(now + DAY).toISOString() };
  }

  actions() {
    return [
      action("call", { t: Gen.int(0, N_TENANTS - 1), o: Gen.choice(OUTCOMES), s: Gen.int(0, CALL_SITES.length - 1) }, async ({ t, o, s }) => {
        const { script, exp } = plan(o);
        const callSite: CallSite = CALL_SITES[s]!;
        this.raw.script = script;
        const log = console.error;
        console.error = () => {}; // the decorator logs only if recording fails; keep a failure loud via the ledger check instead
        let threw = false;
        try {
          await this.model.generateJSON("p", { tenantId: this.tenants[t]!, callSite });
        } catch {
          threw = true;
        } finally {
          console.error = log;
        }
        if (threw !== (exp.status === "error")) this.problems.push(`${o}: call ${threw ? "threw" : "returned"} but status should be ${exp.status}`);
        if (this.raw.script.length !== 0) this.problems.push(`${o}: ${this.raw.script.length} scripted attempts unused (wrong retry count)`);
        const e = { ...exp, callSite };
        this.expected[t]!.push({ ...e, key: keyOf(e) });
      }),
    ];
  }

  async check(c: C) {
    await this.readBack();
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
  }

  private async readBack() {
    const r = this.range();
    let total = 0;
    for (const [i, tenant] of this.tenants.entries()) {
      const want = this.expected[i]!;
      total += want.length;
      // Always read, even for a tenant with no calls: that is where a missing tenant predicate (cross-tenant leak) shows up.
      const page = await this.list.execute(tenant, { ...r, limit: 50 });
      const got = page.entries.map((e: any) => keyOf({ status: e.status, errorType: e.errorType, callSite: e.callSite, inTok: e.inputTokens, outTok: e.outputTokens }));
      if (got.slice().sort().join("\n") !== want.map((w) => w.key).sort().join("\n")) {
        this.problems.push(`tenant ${i}: ledger has ${got.length} rows, ${want.length} calls were made (or the rows differ)\n  expected: ${JSON.stringify(want.map((w) => w.key).sort())}\n  actual:   ${JSON.stringify(got.slice().sort())}`);
      }
      const bySite = await this.summary.execute(tenant, { ...r, groupBy: "call_site" });
      const calls = bySite.reduce((n, g) => n + g.callCount, 0);
      const errors = bySite.reduce((n, g) => n + g.errorCount, 0);
      if (calls !== want.length || errors !== want.filter((w) => w.status === "error").length) this.problems.push(`tenant ${i}: summary says ${calls} calls/${errors} errors, model ${want.length}/${want.filter((w) => w.status === "error").length}`);
      const tc = await this.total.execute(tenant, r);
      if (tc.callCount !== want.length) this.problems.push(`tenant ${i}: total cost callCount ${tc.callCount} != ${want.length}`);
    }
    const { rows } = await this.pool.query("SELECT tenant_id, count(*)::int AS n FROM llm_usage_log WHERE tenant_id = ANY($1::uuid[]) GROUP BY tenant_id", [this.tenants]);
    const raw = rows.reduce((n: number, row: any) => n + row.n, 0);
    if (raw !== total) this.problems.push(`raw table holds ${raw} rows for the law's tenants, ${total} calls were made`);
    for (const row of rows) if (this.expected[this.tenants.indexOf(row.tenant_id)]?.length !== row.n) this.problems.push(`tenant ${row.tenant_id} row count ${row.n} mismatch`);
  }
}

const gate = testDatabaseGate();
if (gate.ok) lawTest(() => new LlmUsageLedgerLaw());
else it.skip(`llm-usage ledger law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
