// lexlegis law (DATABASE-BACKED) (plan-memory-groups.md G3, G2-review finding d): MUTATION-STYLE proof that every arm and clause of the one viewer
// predicate (`viewerFilterSql`) is pinned by a discriminating check. The REAL predicate text is mutated one clause at a time, each mutant is run as
// SQL over a fixed fixture of real `documents` rows (every audience x every viewer x expired/live), and its readable-set is compared with an
// independent oracle. The genuine predicate must equal the oracle for EVERY viewer; every mutant must differ for AT LEAST ONE viewer (it is
// "killed"), so removing or weakening a clause cannot go unnoticed by the truth-table fixture the isolation law (laws/memory-viewer-isolation.test.ts)
// is built on. A mutant that matches no text in the predicate fails (stale mutation); an EQUIVALENT mutant (one the schema CHECKs make
// unrepresentable) must be proven so by an actual INSERT the database rejects.
//
// Which test catches which mutation (the written record the plan asks for):
//   M1 drop the org arm                         -> this law (a non-owner reads nobody's org note), memory-viewer-isolation (org notes probes)
//   M2 drop the owner arm                       -> this law (an owner reads nothing of its own private note), memory-viewer-isolation positive controls
//   M3 drop the group arm                       -> this law (a member of X reads no X note), memory-viewer-isolation truth table (A reads X note)
//   M4 group arm ignores the viewer's group set -> this law (E, in no group, reads X notes), truth table (E reads org only)
//   M5 group arm drops the visibility='group'   -> EQUIVALENT under CHECK documents_group_id_only_if_group_check (proved below by an INSERT the
//      conjunct                                    database rejects); viewer-filter-sql-scan pins the clause text
//   M6 drop the expiry clause                   -> this law (an expired note stays readable), agent-notes-expiry-forget-retrieval
//   M7 a NULL viewer widens (OR viewer IS NULL) -> this law (viewer none reads private and group notes), memory-viewer-isolation `none`/`unresolvable`
//   M8 an empty group set widens                -> this law (E and none read group notes), viewer-filter-sql-scan (no cardinality/IS NULL on the group line)
//   M9 group notes treated as org               -> this law (E reads X notes), truth table
//   M10 expired clause turned into OR           -> this law (expired notes of others readable)
//   M11 group arm matches ANY group of the tenant (drops `= ANY`) -> this law (B reads X notes)
//   M12 cross-tenant: tenant_id predicate is not part of the viewer filter (every adapter adds `d.tenant_id = $n`); the cross-tenant fixture rows
//      here show a colliding group id of ANOTHER tenant is excluded by the tenant clause the callers add, and the mutant that omits it reads them.
// Runs in the lexlegis outer transaction on the dedicated test database only (rule-testing rule 10).
import { randomUUID } from "node:crypto";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { viewerFilterSql, viewerGroupsParam } from "../../packages/indexing/src/adapters/postgres/viewer-filter.ts";
import { ensureIndexingVisibilitySchema, openTx, testDatabaseGate } from "./db-support.ts";

type Viewer = "A" | "B" | "C" | "D" | "E" | "none";
const VIEWERS: Viewer[] = ["A", "B", "C", "D", "E", "none"];
const SOURCE = "mutation-fixture";

interface Row { id: string; tenant: "t1" | "t2"; vis: "org" | "private" | "group"; owner?: Viewer; group?: "X" | "Y"; expired?: boolean }
const ROWS: Row[] = [
  { id: "org-live", tenant: "t1", vis: "org" },
  { id: "org-expired", tenant: "t1", vis: "org", expired: true },
  { id: "priv-A", tenant: "t1", vis: "private", owner: "A" },
  { id: "priv-B-expired", tenant: "t1", vis: "private", owner: "B", expired: true },
  { id: "grp-X-by-A", tenant: "t1", vis: "group", owner: "A", group: "X" },
  { id: "grp-X-by-B", tenant: "t1", vis: "group", owner: "B", group: "X" },
  { id: "grp-Y-by-B", tenant: "t1", vis: "group", owner: "B", group: "Y" },
  { id: "grp-X-expired", tenant: "t1", vis: "group", owner: "A", group: "X", expired: true },
  { id: "grp-X-OTHER-TENANT", tenant: "t2", vis: "group", owner: "A", group: "X" },
];
// Group X = {A, C, D}; group Y = {B, D}; E in none.
const MEMBERSHIP: Record<Viewer, Array<"X" | "Y">> = { A: ["X"], B: ["Y"], C: ["X"], D: ["X", "Y"], E: [], none: [] };

/** The oracle: written from the spec (D1), independent of the SQL text. Only tenant t1 rows are asked for. */
function oracle(viewer: Viewer, r: Row): boolean {
  if (r.tenant !== "t1" || r.expired) return false;
  if (r.vis === "org") return true;
  if (viewer === "none") return false;
  if (r.owner === viewer) return true;
  return r.vis === "group" && MEMBERSHIP[viewer].includes(r.group!);
}

interface Mutant { name: string; mutate: (sql: string) => string; keepTenantClause?: boolean; equivalent?: string }
const mutants: Mutant[] = [
  { name: "M1 drop the org arm", mutate: (s) => s.replace("d.visibility = 'org' OR ", "") },
  { name: "M2 drop the owner arm", mutate: (s) => s.replace(/\s*OR d\.owner_subject = \$3::text/, "") },
  { name: "M3 drop the group arm", mutate: (s) => s.replace(/\s*OR \(d\.visibility = 'group' AND d\.group_id = ANY\(\$4::uuid\[\]\)\)/, "") },
  { name: "M4 group arm ignores the viewer's group set", mutate: (s) => s.replace("d.group_id = ANY($4::uuid[])", "d.group_id IS NOT NULL") },
  { name: "M5 group arm drops the visibility conjunct", mutate: (s) => s.replace("d.visibility = 'group' AND ", ""), equivalent: "documents_group_id_only_if_group_check" },
  { name: "M6 drop the expiry clause", mutate: (s) => s.replace(/\s*AND \(d\.expires_at IS NULL OR d\.expires_at > now\(\)\)/, "") },
  { name: "M7 a NULL viewer widens", mutate: (s) => s.replace("d.owner_subject = $3::text", "(d.owner_subject = $3::text OR $3::text IS NULL)") },
  { name: "M8 an empty group set widens", mutate: (s) => s.replace("d.group_id = ANY($4::uuid[])", "(d.group_id = ANY($4::uuid[]) OR cardinality($4::uuid[]) = 0)") },
  { name: "M9 group notes treated as org", mutate: (s) => s.replace("d.visibility = 'org'", "d.visibility IN ('org', 'group')") },
  { name: "M10 expiry clause turned into OR", mutate: (s) => s.replace("AND (d.expires_at IS NULL OR", "OR (d.expires_at IS NULL OR") },
  { name: "M11 group arm matches any group id", mutate: (s) => s.replace("d.group_id = ANY($4::uuid[])", "d.group_id IS NOT NULL AND true") },
  { name: "M12 no tenant clause around the filter", mutate: (s) => s, keepTenantClause: false },
];

class ViewerPredicateMutationsLaw extends Law {
  tx?: Tx;
  pool: any;
  problems: string[] = [];
  killed = new Set<string>();
  gid = { X: randomUUID(), Y: randomUUID() };
  tenants = { t1: randomUUID(), t2: randomUUID() };
  ids = new Map<string, string>(); // fixture id -> source_id
  member = new Map<Viewer, string>();

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureIndexingVisibilitySchema(this.pool);
    this.problems = [];
    this.killed = new Set();
    for (const v of VIEWERS) this.member.set(v, randomUUID());
    for (const r of ROWS) {
      const owner = r.owner ? `user:${this.member.get(r.owner)}` : null;
      const sourceId = `${SOURCE}:${r.id}`;
      await this.pool.query(
        `INSERT INTO documents (tenant_id, source, source_id, title, content, metadata, visibility, owner_subject, group_id, expires_at)
         VALUES ($1, $2, $3, $3, 'x', '{}'::jsonb, $4, $5, $6, ${r.expired ? "now() - interval '1 day'" : "now() + interval '1 day'"})`,
        [this.tenants[r.tenant], SOURCE, sourceId, r.vis, owner, r.group ? this.gid[r.group] : null],
      );
      this.ids.set(r.id, sourceId);
    }
    // The fixture is fixed, so the evaluation is done once here; `check` is also evaluated before any step, so it must hold in the initial state.
    await this.evaluate();
  }
  override async afterRun() {
    await this.tx?.rollback();
  }
  override runs() { return 1; }
  override maxActions() { return 1; }
  given() {}
  actions() {
    return [action("noop", {}, async () => {})];
  }

  private readable(sql: string, viewer: Viewer, withTenant: boolean): Promise<Set<string>> {
    const subject = viewer === "none" ? null : `user:${this.member.get(viewer)}`;
    const groups = viewerGroupsParam(subject, MEMBERSHIP[viewer].map((k) => this.gid[k]));
    const tenantClause = withTenant ? "d.tenant_id = $1 AND " : "";
    return this.pool
      .query(`SELECT d.source_id FROM documents d WHERE ${tenantClause}d.source = $2 AND (($3::text IS NULL OR true) AND $1::uuid IS NOT NULL AND cardinality($4::uuid[]) >= 0) AND ${sql}`, [this.tenants.t1, SOURCE, subject, groups])
      .then((r: { rows: Array<{ source_id: string }> }) => new Set(r.rows.map((x) => x.source_id)));
  }
  private expected(viewer: Viewer): Set<string> {
    return new Set(ROWS.filter((r) => oracle(viewer, r)).map((r) => this.ids.get(r.id)!));
  }
  private same(a: Set<string>, b: Set<string>): boolean {
    return a.size === b.size && [...a].every((x) => b.has(x));
  }

  private async evaluate() {
    const real = viewerFilterSql("d", "$3", "$4");
    // The genuine predicate equals the oracle for every viewer (so the oracle and the SQL cannot share one mistake: the oracle is written from the spec).
    for (const v of VIEWERS) if (!this.same(await this.readable(real, v, true), this.expected(v))) this.problems.push(`the genuine predicate disagrees with the oracle for viewer ${v}`);
    for (const m of mutants) {
      if (m.keepTenantClause === false) {
        const leaked = await this.readable(real, "A", false);
        const cross = [...leaked].filter((s) => s === this.ids.get("grp-X-OTHER-TENANT")).length;
        if (cross === 0) this.problems.push(`${m.name}: a cross-tenant group note with a colliding group id was NOT visible without the tenant clause, so the fixture cannot show the clause matters`);
        else this.killed.add(m.name);
        continue;
      }
      const sql = m.mutate(real);
      if (sql === real) { this.problems.push(`${m.name}: the mutation matched nothing in the predicate (stale mutation; the predicate text changed)`); continue; }
      let diff = false;
      for (const v of VIEWERS) if (!this.same(await this.readable(sql, v, true), this.expected(v))) diff = true;
      if (m.equivalent) {
        // Equivalent under the schema: prove the row that would distinguish it cannot exist.
        if (diff) this.problems.push(`${m.name} was marked equivalent but changes the readable set`);
        const lease = await this.pool.connect();
        await lease.query("BEGIN");
        let rejected = false;
        try {
          await lease.query("INSERT INTO documents (tenant_id, source, source_id, title, content, metadata, visibility, owner_subject, group_id) VALUES ($1, $2, 'stray', 't', 'x', '{}'::jsonb, 'private', 'user:x', $3)", [this.tenants.t1, SOURCE, this.gid.X]);
        } catch (e) {
          rejected = String((e as Error).message).includes(m.equivalent);
        }
        await lease.query("ROLLBACK");
        lease.release();
        if (!rejected) this.problems.push(`${m.name}: the database did not reject a private row carrying a group id (${m.equivalent})`);
        else this.killed.add(m.name);
        continue;
      }
      if (!diff) this.problems.push(`${m.name}: SURVIVED, no viewer saw a different readable set; the fixture does not pin this clause`);
      else this.killed.add(m.name);
    }
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 5).join(" | "));
    c.verify(this.killed.size === mutants.length, `only ${this.killed.size} of ${mutants.length} mutants were killed or proven equivalent`);
  }
}

const gate = testDatabaseGate();
if (gate.ok) lawTest(() => new ViewerPredicateMutationsLaw());
else it.skip(`viewer_predicate_mutations law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
