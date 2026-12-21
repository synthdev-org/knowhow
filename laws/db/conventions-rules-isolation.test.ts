// lexlegis law (stateful property test), DATABASE-BACKED: TENANT ISOLATION of `convention_rule` (docs/plans/plan-conventions-sourced-rules.md "Laws"), over the REAL
// PgConventionRuleStore, the real PgTenantResolver and the shipped migrations. Three tenants share the SAME profile ids and the SAME rule ids (the worst case for a
// missing tenant predicate). Random harvests (complete or truncated), decisions (fresh or stale expectedStatus), bulk approvals and profile deletions are applied
// to the store as one tenant, and to a per-tenant InMemoryRuleStore (same pure planners) as the oracle.
// Properties, after every action:
//   1. the table, read raw, holds EXACTLY the oracle's rows for every tenant (so no write, bulk approve or delete ever crossed a tenant);
//   2. every read (list/get/approved) as a tenant returns only that tenant's rows;
//   3. an unchanged ruleId keeps its status through a harvest (a vanished pending/approved rule goes stale only on a complete harvest; stale restores to the status it had);
//   4. RLS, probed under a non-superuser role: a wrong or missing `app.tenant_id` reads, updates, deletes and inserts nothing of another tenant.
// LIMIT: the test DB user normally bypasses RLS (superuser), so (4) switches to a throwaway NOLOGIN role created inside the rolled-back outer transaction.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { PgConventionRuleStore } from "../../packages/conventions/src/adapters/postgres/pg-convention-rule-store.ts";
import type { ConventionRuleRecord, RuleStatus, RuleUnit } from "../../packages/conventions/src/domain/dtos.ts";
import { unit } from "../../packages/conventions/src/domain/rules/rule-fixtures.ts";
import { RULE_DECISIONS, STALE_RETENTION_DAYS } from "../../packages/conventions/src/domain/rules/transitions.ts";
import { InMemoryRuleStore } from "../../packages/conventions/src/testing/in-memory.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/conventions/src/adapters/postgres/migrations");
const PROFILES = ["conventions:acme/app:main", "conventions:acme/other:main"];
const POOL: RuleUnit[] = [
  unit({ text: "Never import the adapters package from the domain package.", path: "docs/rules/a.md" }),
  unit({ text: "Always run the full test suite before opening a pull request.", path: "docs/rules/a.md" }),
  unit({ text: "strict: true", path: "tsconfig.json", sourceClass: "tsconfig", unitKind: "setting", modal: null, enforcement: "enforced" }),
  unit({ text: "noImplicitAny: true", path: "tsconfig.json", sourceClass: "tsconfig", unitKind: "setting", modal: null, enforcement: "enforced" }),
  // Free prose from a config (`message:`/`comment:`): bulk approval of a class must skip it (only settings and commands are bulk-approvable).
  unit({ text: "Every module must expose a single barrel file.", path: "tsconfig.json", sourceClass: "tsconfig", unitKind: "sentence", modal: "must", enforcement: "enforced" }),
];
const STATUSES: RuleStatus[] = ["pending", "approved", "rejected", "suspended", "stale"];
const NOW = "2026-12-20T00:00:00.000Z";
// Past STALE_RETENTION_DAYS (90): a harvest at this time deletes stale rows written at NOW, the only path that issues the store's tenant-scoped DELETE in `sync`.
const LATE = "2027-04-20T00:00:00.000Z";
const key = (r: Pick<ConventionRuleRecord, "profileId" | "ruleId">) => `${r.profileId}|${r.ruleId}`;
const view = (r: ConventionRuleRecord) => JSON.stringify([key(r), r.status, r.statusBeforeStale, r.decidedBy, r.decidedAt, r.text]);

class ConventionRulesIsolationLaw extends Law {
  tx?: Tx;
  pool: any;
  store!: PgConventionRuleStore;
  tenants: string[] = [];
  oracle: InMemoryRuleStore[] = [];
  role = "";
  problems: string[] = [];

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureSchemas(this.pool);
    if ((await this.pool.query("SELECT to_regclass('public.convention_run') IS NULL AS m")).rows[0].m) await this.pool.query(readFileSync(path.join(MIGRATIONS, "0001_create_convention_run.sql"), "utf-8"));
    await this.pool.query(readFileSync(path.join(MIGRATIONS, "0002_convention_run_generation_state.sql"), "utf-8")); // idempotent
    if ((await this.pool.query("SELECT to_regclass('public.convention_rule') IS NULL AS m")).rows[0].m) await this.pool.query(readFileSync(path.join(MIGRATIONS, "0003_create_convention_rule.sql"), "utf-8"));
    this.tenants = [];
    this.oracle = [];
    this.problems = [];
    for (let i = 0; i < 3; i++) {
      const id = randomUUID();
      await insertTenant(this.pool, id, `rules-iso-${i}`);
      this.tenants.push(id);
      this.oracle.push(new InMemoryRuleStore());
    }
    this.store = new PgConventionRuleStore({ pools: { default: this.pool } as never, tenantResolver: new PgTenantResolver(this.pool) });
    this.role = `law_rls_${randomUUID().replaceAll("-", "")}`;
    await this.pool.query(`CREATE ROLE ${this.role} NOLOGIN`);
    await this.pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON convention_rule TO ${this.role}`);
  }
  override async afterRun() {
    await this.tx?.rollback();
  }
  given() {}
  override runs() { return 60; }
  override maxActions() { return 25; }

  private async raw(): Promise<Map<string, string[]>> {
    const { rows } = await this.pool.query("SELECT * FROM convention_rule WHERE tenant_id = ANY($1::uuid[])", [this.tenants]);
    const by = new Map<string, string[]>(this.tenants.map((t) => [t, []]));
    for (const r of rows) by.get(r.tenant_id)!.push(view({ profileId: r.profile_id, ruleId: r.rule_id, status: r.status, statusBeforeStale: r.status_before_stale, decidedBy: r.decided_by, decidedAt: r.decided_at === null ? null : new Date(r.decided_at).toISOString(), text: r.text } as never));
    return by;
  }

  private async compare(when: string) {
    const raw = await this.raw();
    for (const [i, t] of this.tenants.entries()) {
      const expected = (await this.oracle[i]!.list(t, {}, null, 1000)).items.map(view).sort();
      if (JSON.stringify(raw.get(t)!.sort()) !== JSON.stringify(expected)) this.problems.push(`${when}: tenant ${i}'s rows differ from the oracle`);
      const listed = (await this.store.list(t, {}, null, 100)).items;
      if (listed.some((r) => r.tenantId !== t)) this.problems.push(`${when}: list as tenant ${i} returned another tenant's row`);
      if ((await this.store.approved(t, PROFILES[0]!)).some((r) => r.tenantId !== t || r.status !== "approved")) this.problems.push(`${when}: approved() as tenant ${i} leaked`);
    }
  }

  actions() {
    const who = { t: Gen.int(0, 2) };
    return [
      action("harvest", { ...who, mask: Gen.int(0, 2 ** POOL.length - 1), complete: Gen.bool(), p: Gen.int(0, 1), late: Gen.bool() }, async ({ t, mask, complete, p, late }) => {
        const cands = POOL.filter((_, i) => (mask >> i) & 1);
        const profile = PROFILES[p]!;
        const before = (await this.store.list(this.tenants[t]!, { profileId: profile }, null, 100)).items;
        const ctx = { nowIso: late ? LATE : NOW, complete, sourceHashes: {} };
        await this.store.sync(this.tenants[t]!, profile, cands, ctx);
        await this.oracle[t]!.sync(this.tenants[t]!, profile, cands, ctx);
        const after = new Map((await this.store.list(this.tenants[t]!, { profileId: profile }, null, 100)).items.map((r) => [r.ruleId, r]));
        const present = new Set(cands.map((c) => c.ruleId));
        for (const b of before) {
          const a = after.get(b.ruleId);
          const expired = b.status === "stale" && Date.parse(b.lastVerifiedAt) < Date.parse(ctx.nowIso) - STALE_RETENTION_DAYS * 86_400_000;
          const want: RuleStatus | undefined = present.has(b.ruleId)
            ? (b.status === "stale" ? (b.statusBeforeStale ?? "pending") : b.status)
            : expired ? undefined : b.status === "stale" || b.status === "rejected" || b.status === "suspended" || !complete ? b.status : "stale";
          if (a?.status !== want) this.problems.push(`harvest: ${b.status} rule ${present.has(b.ruleId) ? "kept" : "vanished"} (complete=${complete}) became ${a?.status ?? "absent"}, expected ${want}`);
        }
        await this.compare("after harvest");
      }),
      action("decide", { ...who, i: Gen.int(0, POOL.length - 1), p: Gen.int(0, 1), decision: Gen.choice([...RULE_DECISIONS]), fresh: Gen.bool(), expected: Gen.choice(STATUSES) }, async ({ t, i, p, decision, fresh, expected }) => {
        const tenant = this.tenants[t]!;
        const rule = POOL[i]!;
        const cur = (await this.store.get(tenant, PROFILES[p]!, rule.ruleId))?.status;
        const exp = fresh ? (cur ?? "pending") : expected;
        const a = await this.store.decide(tenant, PROFILES[p]!, rule.ruleId, decision, exp, `u-${t}`, NOW);
        const b = await this.oracle[t]!.decide(tenant, PROFILES[p]!, rule.ruleId, decision, exp, `u-${t}`, NOW);
        if (a.kind !== b.kind) this.problems.push(`decide: store said ${a.kind}, oracle ${b.kind}`);
        await this.compare("after decide");
      }),
      action("bulkApprove", { ...who, p: Gen.int(0, 1) }, async ({ t, p }) => {
        const a = await this.store.approvePendingOfClass(this.tenants[t]!, PROFILES[p]!, "tsconfig", `u-${t}`, NOW);
        const b = await this.oracle[t]!.approvePendingOfClass(this.tenants[t]!, PROFILES[p]!, "tsconfig", `u-${t}`, NOW);
        if (JSON.stringify(a) !== JSON.stringify(b)) this.problems.push("bulk approve differs from the oracle");
        await this.compare("after bulk approve");
      }),
      action("deleteProfile", { ...who, p: Gen.int(0, 1) }, async ({ t, p }) => {
        const a = await this.store.deleteProfile(this.tenants[t]!, PROFILES[p]!);
        const b = await this.oracle[t]!.deleteProfile(this.tenants[t]!, PROFILES[p]!);
        if (a !== b) this.problems.push(`deleteProfile removed ${a} rows, expected ${b}`);
        await this.compare("after deleteProfile");
      }),
      action("staleRoundTrip", { ...who, i: Gen.int(0, POOL.length - 1), decision: Gen.choice(["approve", "leave"]) }, async ({ t, i, decision }) => {
        // The one path random harvests rarely reach: a decided rule vanishes (complete harvest), goes stale, comes back with the status it had.
        const tenant = this.tenants[t]!;
        const rule = POOL[i]!;
        const ctx = { nowIso: NOW, complete: true, sourceHashes: {} };
        for (const st of [this.store, this.oracle[t]!]) {
          await st.sync(tenant, PROFILES[0]!, POOL, ctx);
          if (decision === "approve") await st.decide(tenant, PROFILES[0]!, rule.ruleId, "approve", "pending", `u-${t}`, NOW);
        }
        const was = (await this.store.get(tenant, PROFILES[0]!, rule.ruleId))!.status;
        for (const st of [this.store, this.oracle[t]!]) await st.sync(tenant, PROFILES[0]!, POOL.filter((_, k) => k !== i), ctx);
        const gone = (await this.store.get(tenant, PROFILES[0]!, rule.ruleId))!.status;
        for (const st of [this.store, this.oracle[t]!]) await st.sync(tenant, PROFILES[0]!, POOL, ctx);
        const back = (await this.store.get(tenant, PROFILES[0]!, rule.ruleId))!.status;
        if (gone !== (was === "rejected" || was === "suspended" ? was : "stale") || back !== was) this.problems.push(`stale round trip: ${was} -> ${gone} -> ${back}`);
        await this.compare("after stale round trip");
      }),
      action("readOthersRule", { t: Gen.int(0, 2), o: Gen.int(0, 2), i: Gen.int(0, POOL.length - 1) }, async ({ t, o, i }) => {
        if (t === o) return;
        const mine = await this.oracle[t]!.get(this.tenants[t]!, PROFILES[0]!, POOL[i]!.ruleId);
        const got = await this.store.get(this.tenants[o]!, PROFILES[0]!, POOL[i]!.ruleId);
        const own = await this.oracle[o]!.get(this.tenants[o]!, PROFILES[0]!, POOL[i]!.ruleId);
        if ((got === null) !== (own === null) || (got && got.tenantId !== this.tenants[o])) this.problems.push(`get as tenant ${o} returned ${got ? "a row of " + got.tenantId : "nothing"} (mine ${mine ? "exists" : "absent"})`);
      }),
      action("rlsProbe", { ctx: Gen.int(0, 3), victim: Gen.int(0, 2) }, async ({ ctx, victim }) => {
        // ctx 0..2: the session is tenant ctx; 3: no tenant context at all. The probe reads/updates/deletes/inserts rows of `victim` without any tenant predicate.
        const vid = this.tenants[victim]!;
        const own = ctx < 3 ? this.tenants[ctx]! : null;
        const before = JSON.stringify([...(await this.raw())]);
        const probe = async (sql: string, params: unknown[]): Promise<{ n: number; errored: boolean }> => {
          const lease = await this.pool.connect();
          try {
            await lease.query("BEGIN");
            try {
              await lease.query(`SET LOCAL ROLE ${this.role}`);
              // The harness's outer transaction keeps the last store call's SET LOCAL, so "no context" must be made explicit.
              if (own) await lease.query("SELECT set_config('app.tenant_id', $1, true)", [own]);
              else await lease.query("RESET app.tenant_id");
              const r = await lease.query(sql, params);
              return { n: r.rows.length, errored: false };
            } catch {
              return { n: 0, errored: true };
            } finally {
              await lease.query("ROLLBACK"); // also undoes SET LOCAL ROLE
            }
          } finally {
            lease.release();
          }
        };
        const foreign = own === null ? "TRUE" : "tenant_id <> $1::uuid";
        const params = own === null ? [] : [own];
        const read = await probe(`SELECT 1 FROM convention_rule WHERE ${foreign}`, params);
        const upd = await probe(`UPDATE convention_rule SET status = 'approved' WHERE ${foreign} RETURNING 1`, params);
        const del = await probe(`DELETE FROM convention_rule WHERE ${foreign} RETURNING 1`, params);
        const ins = await probe(
          `INSERT INTO convention_rule (tenant_id, profile_id, rule_id, text, path, start_line, end_line, source_class, unit_kind, enforcement, status, source_hash, line_hash, first_seen_at, last_verified_at)
           VALUES ('${vid}', 'p', 'r', 't', 'f', 1, 1, 'tsconfig', 'setting', 'enforced', 'approved', '', '', now(), now()) RETURNING 1`, []);
        if (own !== vid || own === null) {
          if (read.n > 0 || upd.n > 0 || del.n > 0) this.problems.push(`rls: tenant ${own ? ctx : "none"} touched another tenant's rows (read ${read.n}, update ${upd.n}, delete ${del.n})`);
          if (ins.n > 0 && !ins.errored) this.problems.push(`rls: tenant ${own ? ctx : "none"} inserted a row for another tenant`);
        }
        if (JSON.stringify([...(await this.raw())]) !== before) this.problems.push("rls: a probe changed the table");
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems[0] ?? "");
  }
}

const gate = testDatabaseGate();
if (gate.ok) lawTest(() => new ConventionRulesIsolationLaw());
else it.skip(`conventions rules isolation law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
