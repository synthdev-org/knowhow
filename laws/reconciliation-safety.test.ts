// lexlegis law: safety of reconciliation/ (spec-reconciliation.md) over the REAL ReconciliationSweep,
// PgReconciliationSource and PgConflictAdmin. DATABASE-BACKED (rule-testing rule 10: dedicated test DB only, see
// db/db-support.ts; everything lives in the lexlegis outer transaction and is rolled back).
// Only the ConflictJudge port is faked: a deterministic per-fact-pair judge whose verdict the law changes between sweeps.
// Properties, over any interleaving of verdict changes, sweeps, dismisses and reverts:
//   1. a sweep run twice with the same verdicts makes no further change (scopes, supersession edges, audit rows);
//   2. reverting a conflict restores the state it changed, exactly (edges removed / scopes restored, nothing else moves);
//      sweep-then-revert-all from a clean slate returns scopes and edges to where they started;
//   3. a sweep whose every verdict is "unresolved" only adds unresolved fact_conflicts rows and touches no fact scope or
//      supersession edge (the stand-in for "adds only the conflictFlag annotation, never changes ranking": scopes and
//      supersessions are the only things ranking reads from reconciliation);
//   4. fact_conflicts is an append-only audit log: rows never vanish, identity/pair/disposition/reasoning/snapshot never
//      change, status only leaves 'active' (unresolved -> dismissed, supersede/split_scope -> reverted) and never returns;
//   5. every reconciliation supersession edge is explained by an active 'supersede' audit row for its pair.
//   6. agent-notes documents (source "agent-notes", llm_enrichment=false, note:_ scope, embeddings identical to the confluence
//      facts so candidate generation WOULD pair them) are never judged, never narrowed, never superseded and never named in an
//      audit row (spec-agent-notes.md "Reconciliation does not apply"; ReconciliationSource hides llm_enrichment=false facts).
// LIMITS: timestamps (detected_at/resolved_at) are transaction now(), so a rewritten timestamp is not detectable in one
// outer transaction. Single tenant only (cross-tenant isolation is tenant-isolation-read-surface's job). The test DB user normally bypasses RLS; the "no ranking change" check is on scopes/supersessions, not on a real
// search call. Sweep-then-revert-all equality is only asserted when no two new split_scope rows narrow the same fact
// (reverting them out of order restores the wrong snapshot, a revert-order dependence the law does not assert on).
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { ConflictAlreadyResolvedError, PgConflictAdmin, PgDocumentStore, PgReconciliationSource } from "../packages/indexing/src/index.ts";
import { ReconciliationSweep } from "../packages/reconciliation/src/index.ts";
import { PgTenantResolver } from "../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureManagementSchemas, insertTenant, openTx, testDatabaseGate } from "./db/db-support.ts";

type Mode = "lo" | "hi" | "split" | "unres";
const MODES: Mode[] = ["lo", "hi", "split", "unres"];
const PAIRS: [number, number][] = [[0, 1], [0, 2], [1, 2]];

type Row = { id: string; a: string; b: string; disposition: string; status: string; reasoning: string; prev: string; narrowed: string | null; detected: string; note: string | null; resolved: string | null };
type Snap = { scopes: Record<string, string[]>; edges: string[]; rows: Row[] };

const dump = (s: Snap) => JSON.stringify(s);
const sameWorld = (x: Snap, y: Snap) => JSON.stringify([x.scopes, x.edges]) === JSON.stringify([y.scopes, y.edges]);

class ReconciliationSafetyLaw extends Law {
  tx?: Tx;
  pool!: any;
  tenant!: string;
  ids: string[] = []; // fact_context ids, sorted
  noteIds = new Set<string>(); // agent-notes fact_context ids: must stay invisible to reconciliation
  modes: Mode[] = [];
  forceUnresolved = false;
  judgeCalls = 0;
  snap!: Snap;
  violations: string[] = [];
  sweep!: ReconciliationSweep;
  source!: PgReconciliationSource;
  admin!: PgConflictAdmin;

  judge = {
    judgeConflict: async (req: { factA: { id: string }; factB: { id: string } }) => {
      const [lo, hi] = [req.factA.id, req.factB.id].sort();
      const pair = PAIRS.findIndex(([i, j]) => this.ids[i] === lo && this.ids[j] === hi);
      this.judgeCalls++;
      if (this.noteIds.has(req.factA.id) || this.noteIds.has(req.factB.id)) this.violations.push("the judge was handed an agent-notes fact");
      const mode: Mode = this.forceUnresolved ? "unres" : this.modes[pair];
      if (mode === "lo" || mode === "hi") return { disposition: "supersede" as const, supersedingId: mode === "lo" ? lo : hi, reasoning: `verdict-${mode}` };
      if (mode === "split") return { disposition: "split_scope" as const, scopeNarrowing: [{ factId: lo, newScopes: ["global"] }], reasoning: "verdict-split" };
      return { disposition: "unresolved" as const, reasoning: "verdict-unres" };
    },
  };

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureManagementSchemas(this.pool);
    this.tenant = randomUUID();
    await insertTenant(this.pool, this.tenant, "reconciliation");
    const resolver = new PgTenantResolver(this.pool);
    const pools = { default: this.pool } as any;
    const store = new PgDocumentStore(pools, resolver);
    this.source = new PgReconciliationSource(pools, resolver);
    this.admin = new PgConflictAdmin(pools, resolver);
    this.sweep = new ReconciliationSweep({
      reconciliationSource: this.source,
      conflictJudge: this.judge as never,
      tenantResolver: resolver,
      maxJudgmentsPerRun: 100,
      preFilterThreshold: 0,
      findCandidatesLimit: 10,
      listFactIdsPageSize: 10,
      onDegrade: (e) => this.violations.push(`sweep degraded at ${e.stage}: ${String(e.error)}`),
    });
    const vec = Array.from({ length: 384 }, (_, i) => (i + 1) / 1000);
    await store.writeDocument(this.tenant, {
      source: "confluence", sourceID: `doc-${randomUUID()}`, sourceUrl: null, title: "t", content: "doc", metadata: { format: "markdown" },
      chunks: [0, 1, 2].map((n) => ({
        id: randomUUID(), content: `claim ${n}`, chunkIndex: n, tokenCount: 3, metadata: {}, embedding: vec, embeddingModel: "law-model", propositions: [],
        factContext: { scopes: ["global", "x"], scopeSource: "inherited" as const, assertedAt: "2026-01-01T00:00:00Z", trustTier: 2 as const, sensitivity: "internal" as const, epistemicStatus: "stated" as const, components: [] },
      })),
    });
    const { rows } = await this.pool.query("SELECT id FROM fact_context WHERE tenant_id = $1 ORDER BY id", [this.tenant]);
    this.ids = rows.map((r: any) => r.id);
    await store.writeDocument(this.tenant, {
      source: "agent-notes", sourceID: `agent-notes:note-${randomUUID()}`, sourceUrl: null, title: "n", content: "note", metadata: { format: "plaintext" }, containerKey: "agent-notes", llmEnrichment: false,
      chunks: [0, 1].map((n) => ({
        id: randomUUID(), content: `note ${n}`, chunkIndex: n, tokenCount: 3, metadata: {}, embedding: vec, embeddingModel: "law-model", propositions: [],
        factContext: { scopes: ["note:_"], scopeSource: "explicit" as const, assertedAt: "2026-01-01T00:00:00Z", trustTier: 3 as const, sensitivity: "internal" as const, epistemicStatus: "stated" as const, components: [] },
      })),
    });
    const all = await this.pool.query("SELECT id FROM fact_context WHERE tenant_id = $1", [this.tenant]);
    this.noteIds = new Set(all.rows.map((r: any) => r.id).filter((id: string) => !this.ids.includes(id)));
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  given() {
    this.modes = PAIRS.map(() => "unres");
    this.forceUnresolved = false;
    this.violations = [];
    this.judgeCalls = 0;
    this.snap = { scopes: {}, edges: [], rows: [] };
  }
  override runs() { return 20; }
  override maxActions() { return 20; }

  async snapshot(): Promise<Snap> {
    const q = (sql: string) => this.pool.query(sql, [this.tenant]).then((r: any) => r.rows);
    const scopes: Record<string, string[]> = {};
    for (const r of await q("SELECT id, scopes FROM fact_context WHERE tenant_id = $1 ORDER BY id")) scopes[r.id] = r.scopes;
    const edges = (await q("SELECT superseding_id, superseded_id, detected_by FROM fact_supersessions WHERE tenant_id = $1")).map((r: any) => `${r.superseding_id}>${r.superseded_id}:${r.detected_by}`).sort();
    const rows: Row[] = (await q("SELECT id, fact_a_id, fact_b_id, disposition, status, reasoning, previous_scopes, narrowed_fact_id, detected_at::text AS detected, admin_note, resolved_at::text AS resolved FROM fact_conflicts WHERE tenant_id = $1 ORDER BY id"))
      .map((r: any) => ({ id: r.id, a: r.fact_a_id, b: r.fact_b_id, disposition: r.disposition, status: r.status, reasoning: r.reasoning, prev: JSON.stringify(r.previous_scopes), narrowed: r.narrowed_fact_id, detected: r.detected, note: r.admin_note, resolved: r.resolved }));
    return { scopes, edges, rows };
  }

  /** Runs one mutation, then checks the audit-log and edge-explanation invariants against the previous snapshot. */
  async step(label: string, fn: () => Promise<void>): Promise<{ before: Snap; after: Snap }> {
    // Fresh snapshot, not this.snap: before the first step this.snap is the empty placeholder from given(), which would make
    // the seeded scopes look "changed" by any sweep.
    const before = await this.snapshot();
    await fn();
    const after = await this.snapshot();
    for (const id of this.noteIds) if (JSON.stringify(after.scopes[id]) !== JSON.stringify(["note:_"])) this.violations.push(`${label}: agent-notes fact ${id} scopes changed to ${JSON.stringify(after.scopes[id])}`);
    for (const e of after.edges) if ([...this.noteIds].some((id) => e.includes(id))) this.violations.push(`${label}: supersession edge ${e} touches an agent-notes fact`);
    for (const r of after.rows) if (this.noteIds.has(r.a) || this.noteIds.has(r.b) || (r.narrowed !== null && this.noteIds.has(r.narrowed))) this.violations.push(`${label}: audit row ${r.id} names an agent-notes fact`);
    const byId = new Map(after.rows.map((r) => [r.id, r]));
    for (const p of before.rows) {
      const n = byId.get(p.id);
      if (!n) { this.violations.push(`${label}: audit row ${p.id} vanished`); continue; }
      if ([p.a, p.b, p.disposition, p.reasoning, p.prev, p.narrowed, p.detected].join("|") !== [n.a, n.b, n.disposition, n.reasoning, n.prev, n.narrowed, n.detected].join("|")) this.violations.push(`${label}: audit row ${p.id} was rewritten`);
      const legalTerminal = p.disposition === "unresolved" ? "dismissed" : "reverted";
      if (n.status !== p.status && !(p.status === "active" && n.status === legalTerminal)) this.violations.push(`${label}: audit row ${p.id} status ${p.status} -> ${n.status}`);
      if (p.status !== "active" && (n.note !== p.note || n.resolved !== p.resolved)) this.violations.push(`${label}: resolved audit row ${p.id} was edited`);
    }
    for (const e of after.edges.filter((x) => x.endsWith(":reconciliation"))) {
      const [sup, sub] = e.split(":")[0].split(">");
      const lo = sup < sub ? sup : sub;
      const hi = sup < sub ? sub : sup;
      if (!after.rows.some((r) => r.disposition === "supersede" && r.status === "active" && r.a === lo && r.b === hi)) this.violations.push(`${label}: reconciliation edge ${e} has no active supersede audit row`);
    }
    this.snap = after;
    return { before, after };
  }

  async runSweep() {
    const known = new Set(this.snap.rows.map((r) => r.id));
    const calls = this.judgeCalls;
    await this.sweep.execute(this.tenant);
    // Anti-vacuity: the first sweep over three identical-embedding facts must reach the judge, and every new audit row must
    // carry the verdict the judge gave, otherwise the law would pass while exercising nothing.
    if (this.snap.rows.length === 0 && this.judgeCalls === calls) this.violations.push("first sweep never called the judge: the law is vacuous (candidate generation found nothing)");
    const after = await this.snapshot();
    for (const r of after.rows.filter((x) => !known.has(x.id))) {
      const pair = PAIRS.findIndex(([i, j]) => this.ids[i] === r.a && this.ids[j] === r.b);
      const mode: Mode = this.forceUnresolved ? "unres" : this.modes[pair];
      const want = mode === "lo" || mode === "hi" ? "supersede" : mode === "split" ? "split_scope" : "unresolved";
      if (r.disposition !== want) this.violations.push(`sweep wrote ${r.disposition} for pair ${pair} but the verdict was ${want}`);
    }
  }

  actions() {
    const conflict = Gen.choice(() => this.snap.rows.map((_, i) => i));
    return [
      action("setVerdict", { pair: Gen.int(0, 2), mode: Gen.choice(MODES) }, async ({ pair, mode }) => { this.modes[pair] = mode; }),
      action("sweep", {}, async () => { await this.step("sweep", () => this.runSweep()); }),
      action("sweepTwice", {}, async () => {
        const { after: first } = await this.step("sweepTwice#1", () => this.runSweep());
        const { after: second } = await this.step("sweepTwice#2", () => this.runSweep());
        if (dump(first) !== dump(second)) this.violations.push(`second sweep changed state:\n${dump(first)}\n${dump(second)}`);
      }),
      action("sweepUnresolvedOnly", {}, async () => {
        this.forceUnresolved = true;
        try {
          const { before, after } = await this.step("sweepUnresolvedOnly", () => this.runSweep());
          if (!sameWorld(before, after)) this.violations.push(`an all-unresolved sweep changed scopes or supersession edges: scopes ${JSON.stringify(before.scopes)} -> ${JSON.stringify(after.scopes)}; edges ${JSON.stringify(before.edges)} -> ${JSON.stringify(after.edges)}`);
          const known = new Set(before.rows.map((r) => r.id));
          if (after.rows.some((r) => !known.has(r.id) && r.disposition !== "unresolved")) this.violations.push("an all-unresolved sweep wrote a non-unresolved audit row");
        } finally {
          this.forceUnresolved = false;
        }
      }),
      action("sweepRevertAll", {}, async () => {
        const clean = !this.snap.rows.some((r) => r.status === "active" && r.disposition !== "unresolved");
        const { before, after } = await this.step("sweepRevertAll#sweep", () => this.runSweep());
        const known = new Set(before.rows.map((r) => r.id));
        const fresh = after.rows.filter((r) => !known.has(r.id) && r.disposition !== "unresolved");
        for (const r of fresh) await this.step("sweepRevertAll#revert", () => this.admin.revertResolution({ tenantId: this.tenant, conflictId: r.id, note: "undo" }));
        const narrowed = fresh.filter((r) => r.disposition === "split_scope").map((r) => r.narrowed);
        if (clean && new Set(narrowed).size === narrowed.length && !sameWorld(before, this.snap)) this.violations.push(`reverting every change of a sweep did not restore the starting state:\n${dump(before)}\n${dump(this.snap)}`);
      }),
      action("dismiss", { c: conflict }, async ({ c }) => {
        const row = this.snap.rows[c];
        const ok = row.disposition === "unresolved" && row.status === "active";
        const { before, after } = await this.step("dismiss", async () => {
          try {
            await this.admin.dismissConflict({ tenantId: this.tenant, conflictId: row.id, note: "n" });
            if (!ok) this.violations.push(`dismiss of ${row.disposition}/${row.status} row succeeded`);
          } catch (e) {
            if (!(e instanceof ConflictAlreadyResolvedError) || ok) throw e;
          }
        });
        if (!ok && dump(before) !== dump(after)) this.violations.push("a rejected dismiss changed state");
        if (!sameWorld(before, after)) this.violations.push("dismiss changed scopes or supersession edges");
      }).when(() => this.snap.rows.length > 0),
      action("revert", { c: conflict }, async ({ c }) => {
        const row = this.snap.rows[c];
        const ok = row.status === "active" && row.disposition !== "unresolved";
        const { before, after } = await this.step("revert", async () => {
          try {
            await this.admin.revertResolution({ tenantId: this.tenant, conflictId: row.id, note: "n" });
            if (!ok) this.violations.push(`revert of ${row.disposition}/${row.status} row succeeded`);
          } catch (e) {
            if (!(e instanceof ConflictAlreadyResolvedError) || ok) throw e;
          }
        });
        if (!ok) {
          if (dump(before) !== dump(after)) this.violations.push("a rejected revert changed state");
          return;
        }
        const expectedScopes = { ...before.scopes };
        let expectedEdges = before.edges;
        if (row.disposition === "split_scope") expectedScopes[row.narrowed!] = JSON.parse(row.prev);
        else expectedEdges = before.edges.filter((e) => { const [s, t] = e.split(":")[0].split(">"); return !((s === row.a && t === row.b) || (s === row.b && t === row.a)); });
        if (JSON.stringify([expectedScopes, expectedEdges]) !== JSON.stringify([after.scopes, after.edges])) this.violations.push(`revert of ${row.disposition} row ${row.id} did not restore exactly:\n${dump(before)}\n${dump(after)}`);
      }).when(() => this.snap.rows.length > 0),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.join("; "));
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new ReconciliationSafetyLaw());
} else {
  it.skip(`reconciliation safety law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
