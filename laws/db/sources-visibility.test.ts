// lexlegis law (DATABASE-BACKED) (spec-mcp-server.md "knowhow_sources"): the per-source coverage read a caller gets from
// `knowhow_sources` is EXACTLY what the caller can read, nothing more. For every caller (access level x viewer x group
// membership) the real `SOURCE_COVERAGE_SQL` returns the same (source, container) -> document-count map as an oracle
// written from the visibility rules (a document counts iff its audience admits the viewer AND it has a chunk whose fact
// sensitivity is within the caller's level; another tenant's rows never count). A source with nothing readable is absent,
// and a count never includes a document the caller cannot read, so neither the list, a count nor a total can reveal a
// restricted source.
//
// MUTATION-STYLE proof, as in viewer-predicate-mutations: each clause of the real SQL is mutated in turn and the mutant must
// differ from the oracle for at least one caller (it is "killed"). A mutant that no longer matches the SQL text fails (stale).
//   M1 drop the viewer filter          -> another member's private/group documents are counted
//   M2 drop the sensitivity predicate  -> restricted/confidential documents are counted for a lower caller
//   M3 sensitivity compared the wrong way (>=) -> the caller sees only what is ABOVE their level
//   M4 drop the chunk-existence clause -> a document search could never return is counted
//   M5 drop the tenant clause          -> another tenant's documents are counted
//   M6 group by source only            -> containers merge, so a hidden container's count leaks into a visible one
// Runs in the lexlegis outer transaction on the dedicated test database only (rule-testing rule 10).
import { randomUUID } from "node:crypto";

import { action, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { viewerGroupsParam } from "../../packages/indexing/src/adapters/postgres/viewer-filter.ts";
import { SOURCE_COVERAGE_SQL } from "../../packages/indexing/src/adapters/postgres/pg-source-coverage-reader.ts";
import { ensureIndexingVisibilitySchema, openTx, testDatabaseGate } from "./db-support.ts";

type Level = "public" | "internal" | "restricted" | "confidential";
const LEVELS: Level[] = ["public", "internal", "restricted", "confidential"];
const RANK: Record<Level, number> = { public: 0, internal: 1, restricted: 2, confidential: 3 };
type Viewer = "A" | "B" | "E" | "none";
const VIEWERS: Viewer[] = ["A", "B", "E", "none"];
// Group X = {A}; B and E are in none.
const MEMBERSHIP: Record<Viewer, "X"[]> = { A: ["X"], B: [], E: [], none: [] };

interface Doc { id: string; tenant: "t1" | "t2"; source: string; container: string; levels: Level[]; vis: "org" | "private" | "group"; owner?: Viewer; group?: "X"; noChunk?: boolean }
const DOCS: Doc[] = [
  { id: "code-open-1", tenant: "t1", source: "code", container: "open", levels: ["internal"], vis: "org" },
  { id: "code-open-2", tenant: "t1", source: "code", container: "open", levels: ["public"], vis: "org" },
  { id: "code-mixed-1", tenant: "t1", source: "code", container: "mixed", levels: ["internal"], vis: "org" },
  { id: "code-mixed-2", tenant: "t1", source: "code", container: "mixed", levels: ["confidential"], vis: "org" },
  { id: "code-hidden-1", tenant: "t1", source: "code", container: "hidden", levels: ["restricted"], vis: "org" },
  { id: "code-hidden-2", tenant: "t1", source: "code", container: "hidden", levels: ["confidential"], vis: "org" },
  // a document whose chunks straddle levels is readable as soon as ONE chunk is within the caller's level
  { id: "wiki-straddle", tenant: "t1", source: "confluence", container: "ENG", levels: ["confidential", "internal"], vis: "org" },
  { id: "wiki-chunkless", tenant: "t1", source: "confluence", container: "EMPTY", levels: [], vis: "org", noChunk: true },
  { id: "notes-org", tenant: "t1", source: "agent-notes", container: "notes", levels: ["internal"], vis: "org" },
  { id: "notes-priv-A", tenant: "t1", source: "agent-notes", container: "notes", levels: ["internal"], vis: "private", owner: "A" },
  { id: "notes-priv-B", tenant: "t1", source: "agent-notes", container: "notes", levels: ["internal"], vis: "private", owner: "B" },
  { id: "notes-grp-X", tenant: "t1", source: "agent-notes", container: "notes", levels: ["internal"], vis: "group", owner: "B", group: "X" },
  { id: "priv-only-B", tenant: "t1", source: "agent-notes", container: "b-private", levels: ["public"], vis: "private", owner: "B" },
  { id: "t2-code-open", tenant: "t2", source: "code", container: "open", levels: ["public"], vis: "org" },
  { id: "t2-other", tenant: "t2", source: "slack", container: "#other-tenant", levels: ["public"], vis: "org" },
];

function oracle(level: Level, viewer: Viewer): Map<string, number> {
  const out = new Map<string, number>();
  for (const d of DOCS) {
    if (d.tenant !== "t1" || d.noChunk) continue;
    const audience = d.vis === "org" || d.owner === viewer || (d.vis === "group" && viewer !== "none" && MEMBERSHIP[viewer].includes(d.group!));
    const owner = d.vis === "private" ? d.owner === viewer && viewer !== "none" : audience;
    if (!owner) continue;
    if (!d.levels.some((l) => RANK[l] <= RANK[level])) continue;
    const k = `${d.source}/${d.container}`;
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

interface Mutant { name: string; mutate: (sql: string) => string }
const mutants: Mutant[] = [
  { name: "M1 drop the viewer filter", mutate: (s) => s.replace("AND ((d.visibility = 'org'", "AND (true OR (d.visibility = 'org'") },
  { name: "M2 drop the sensitivity predicate", mutate: (s) => s.replace(/\) <= \$2/, ") <= 3 + 0 * $2") },
  { name: "M3 sensitivity compared the wrong way", mutate: (s) => s.replace(/\) <= \$2/, ") >= $2") },
  { name: "M4 drop the chunk-existence clause", mutate: (s) => s.replace("WHERE c.document_id = d.id AND c.tenant_id = d.tenant_id", "WHERE true OR (c.document_id = d.id AND c.tenant_id = d.tenant_id)") },
  { name: "M5 drop the tenant clause", mutate: (s) => s.replace("WHERE d.tenant_id = $1", "WHERE $1::uuid IS NOT NULL") },
  { name: "M6 group by source only", mutate: (s) => s.replace("GROUP BY d.source, d.container_key", "GROUP BY d.source").replace("SELECT d.source, d.container_key,", "SELECT d.source, min(d.container_key) AS container_key,").replace("ORDER BY d.source ASC, d.container_key ASC NULLS FIRST", "ORDER BY d.source ASC") },
];

class SourcesVisibilityLaw extends Law {
  tx?: Tx;
  pool: any;
  problems: string[] = [];
  killed = new Set<string>();
  gid = { X: randomUUID() };
  tenants = { t1: randomUUID(), t2: randomUUID() };
  member = new Map<Viewer, string>();

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureIndexingVisibilitySchema(this.pool);
    this.problems = [];
    this.killed = new Set();
    for (const v of VIEWERS) this.member.set(v, randomUUID());
    for (const d of DOCS) {
      const owner = d.owner ? `user:${this.member.get(d.owner)}` : null;
      const { rows } = await this.pool.query(
        `INSERT INTO documents (tenant_id, source, source_id, title, content, metadata, container_key, visibility, owner_subject, group_id)
         VALUES ($1, $2, $3, $3, 'x', '{}'::jsonb, $4, $5, $6, $7) RETURNING id`,
        [this.tenants[d.tenant], d.source, d.id, d.container, d.vis, owner, d.group ? this.gid[d.group] : null],
      );
      let i = 0;
      for (const level of d.levels) {
        const chunk = await this.pool.query("INSERT INTO chunks (tenant_id, document_id, content, chunk_index) VALUES ($1, $2, 'x', $3) RETURNING id", [this.tenants[d.tenant], rows[0].id, i++]);
        await this.pool.query("INSERT INTO fact_context (tenant_id, subject_type, subject_id, asserted_at, sensitivity) VALUES ($1, 'chunk', $2, now(), $3)", [this.tenants[d.tenant], chunk.rows[0].id, level]);
      }
    }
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

  private async read(sql: string, level: Level, viewer: Viewer): Promise<Map<string, number>> {
    const subject = viewer === "none" ? null : `user:${this.member.get(viewer)}`;
    const groups = viewerGroupsParam(subject, MEMBERSHIP[viewer].map((k) => this.gid[k]));
    const { rows } = await this.pool.query(sql, [this.tenants.t1, RANK[level], subject, groups, 500]);
    return new Map(rows.map((r: { source: string; container_key: string; n: string }) => [`${r.source}/${r.container_key}`, Number(r.n)]));
  }
  private same(a: Map<string, number>, b: Map<string, number>): boolean {
    return a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
  }

  private async evaluate() {
    for (const level of LEVELS) {
      for (const viewer of VIEWERS) {
        if (!this.same(await this.read(SOURCE_COVERAGE_SQL, level, viewer), oracle(level, viewer))) this.problems.push(`the real read disagrees with the oracle for ${level}/${viewer}`);
      }
    }
    for (const m of mutants) {
      const sql = m.mutate(SOURCE_COVERAGE_SQL);
      if (sql === SOURCE_COVERAGE_SQL) { this.problems.push(`${m.name}: the mutation matched nothing (stale mutation; the SQL text changed)`); continue; }
      let diff = false;
      for (const level of LEVELS) for (const viewer of VIEWERS) if (!this.same(await this.read(sql, level, viewer), oracle(level, viewer))) diff = true;
      if (!diff) this.problems.push(`${m.name}: SURVIVED, no caller saw a different result; the fixture does not pin this clause`);
      else this.killed.add(m.name);
    }
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 5).join(" | "));
    c.verify(this.killed.size === mutants.length, `only ${this.killed.size} of ${mutants.length} mutants were killed`);
  }
}

const gate = testDatabaseGate();
if (gate.ok) lawTest(() => new SourcesVisibilityLaw());
else it.skip(`sources_visibility law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
