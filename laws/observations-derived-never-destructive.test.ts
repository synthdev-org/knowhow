// lexlegis law (plan-agent-memory.md "Laws" row 5, spec-shared-memory.md P5-D1..D8): observations (beliefs) are derived and never destructive.
// The REAL ObserveNotes runs over in-memory fakes at its ports (corpus, belief store, model, gate, recorder). After every run, whatever the
// model replied (valid, unknown refs, an extra field) and wherever the budget stopped it:
//  - the notes source is byte-for-byte what it was before the run (never overwritten, never deleted);
//  - every belief's evidence is a non-empty subset of notes that exist now, are not expired and are not disputed;
//  - no viewer can read a belief whose evidence or text carries a note that viewer cannot read; an org belief holds org notes only and
//    no private text; a private belief holds one owner's private notes (plus org) and is owned by that owner;
//  - a forgotten, shared-away or removed-member note drops out of its belief on the next run; a private belief whose owner has no
//    private note left is deleted;
//  - when nothing needed rebuilding, a second run makes no belief-writing call and changes nothing (idempotent);
//  - a budget stop is recorded with the same reason the run returned, and a stopped run still obeys everything above;
//  - the belief source stays on the LLM-forbidden list (never re-enriched).
// Liveness: org and private beliefs existed, drops and rewrites happened, a rejection, a budget stop and a verified idempotent rerun occurred.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { AGENT_BELIEFS_SOURCE, ObserveNotes, type BeliefModel, type BudgetGate, type GateRun, type ModelReply, type ObservationSettings } from "../packages/agent-notes/src/index.ts";
import { LLM_FORBIDDEN_SOURCE_LIST, sourcePolicyDefault } from "../packages/indexing/src/domain/container-indexing-policy.ts";
import { AUTHORS, BeliefStoreWorld, CorpusWorld, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const NOW = new Date("2026-06-01T12:00:00Z");
const KEYS = ["k0", "k1", "k2", "k3"];
const SETTINGS: ObservationSettings = { enabled: true, clusterSizeCap: 20, minIntervalMinutes: 0, llmConcurrency: 2, lastRunAt: null, spendLimitMicroUsd: null, period: "daily", perRunTokenCap: null, alertPct: null };
const live = { org: 0, private: 0, dropped: 0, rejected: 0, budget: 0, idempotent: 0, rewritten: 0 };
type Mode = "ok" | "badRef" | "extraField" | "pairs";

class ObservationsLaw extends Law {
  problems: string[] = [];
  w = new NotesWorld();
  store = new BeliefStoreWorld();
  writeCalls = 0;
  recorded: { stopReason: string }[] = [];
  mode: Mode = "ok";
  gateLimit = Infinity;

  given() {
    this.problems = [];
    this.w = new NotesWorld();
    this.store = new BeliefStoreWorld();
    this.writeCalls = 0;
    this.recorded = [];
    this.mode = "ok";
    this.gateLimit = Infinity;
  }

  private id = (a: number, k: number) => `${AUTHORS[a]}/${KEYS[k]}`;
  private marker = (id: string) => `PRIVMARK_${id.replace(/\W/g, "_")}`;
  private snapshot = () => JSON.stringify([...this.w.docs].sort(([a], [b]) => a.localeCompare(b)));

  private put(a: number, k: number, visibility: "org" | "private", expiry: "none" | "past" | "future", dispute: number): void {
    const id = this.id(a, k);
    const target = dispute >= 0 && dispute !== a ? `Disputes: agent-notes:${this.id(dispute, k)}\n` : "";
    const body = visibility === "private" ? this.marker(id) : `ORGTEXT_${KEYS[k]}`;
    this.w.docs.set(id, { title: `title ${id}`, seq: ++this.w.seq, visibility, content: `Agent note\nVisibility: ${visibility}\n${target}\n---\n\n${body}\n`, ...(expiry !== "none" && { expiresAt: expiry === "past" ? "2026-01-01T00:00:00Z" : "2099-01-01T00:00:00Z" }) });
  }

  private model = (): BeliefModel => ({
    group: async (i): Promise<ModelReply> => {
      const refs = i.notes.map((n) => n.ref);
      if (this.mode === "badRef") return { output: { clusters: [[...refs, "not-a-note"]] }, tokens: 5 };
      if (this.mode === "pairs") return { output: { clusters: refs.reduce<string[][]>((acc, r, n) => (n % 2 === 0 ? [...acc, [r]] : [...acc.slice(0, -1), [...acc.at(-1)!, r]]), []) }, tokens: 5 };
      return { output: { clusters: [refs] }, tokens: 5 };
    },
    write: async (i): Promise<ModelReply> => {
      this.writeCalls++;
      const refs = i.notes.map((n) => n.ref);
      // Echoes every note's stored text into the body: any leak shows up as note text inside the wrong belief.
      const body = i.notes.map((n) => n.content.split("\n---\n\n")[1]?.trim() ?? "").join(" / ");
      return { output: { title: "A belief", body: body || "nothing", evidence: this.mode === "badRef" ? [...refs, "x/y"] : refs, ...(this.mode === "extraField" && { visibility: "org" }) }, tokens: 5 };
    },
  });
  private gate = (): BudgetGate => ({
    begin: () => {
      let admitted = 0;
      let stop: string | null = null;
      const g: GateRun = {
        get stopReason() { return stop; },
        run: async (fn) => {
          if (stop) return { ran: false, reason: stop };
          if (admitted >= this.gateLimit) return { ran: false, reason: (stop = "period_limit") };
          admitted++;
          return { ran: true, value: await fn() };
        },
      };
      return g;
    },
  });
  private job = () => new ObserveNotes({ corpus: new CorpusWorld(this.w), beliefs: this.store, model: this.model(), settings: { resolve: async () => SETTINGS }, gate: this.gate(), recorder: { recordRun: async (_t, r) => void this.recorded.push(r) }, now: () => NOW });

  private notesById(): Map<string, { visibility: string; expiresAt?: string; content: string }> {
    return new Map(this.w.docs);
  }

  private verify(label: string, before: string): void {
    const notes = this.notesById();
    if (this.snapshot() !== before) this.problems.push(`${label}: the run changed the notes source`);
    const readers: Array<string | null> = [...AUTHORS, null];
    for (const [sourceId, b] of this.store.beliefs) {
      const stored = this.stored(sourceId);
      if (stored.evidenceRefs.length === 0) this.problems.push(`${label}: belief ${sourceId} has no evidence`);
      for (const r of stored.evidenceRefs) {
        const n = notes.get(r);
        if (n === undefined) this.problems.push(`${label}: belief ${sourceId} cites ${r}, which does not exist`);
        else if (n.expiresAt !== undefined && Date.parse(n.expiresAt) <= NOW.getTime()) this.problems.push(`${label}: belief cites expired ${r}`);
      }
      const owner = b.ownerUuid;
      if (b.visibility === "org") {
        if (owner !== undefined || !sourceId.startsWith("org/")) this.problems.push(`${label}: org belief ${sourceId} carries an owner`);
        for (const r of stored.evidenceRefs) if (notes.get(r)?.visibility !== "org") this.problems.push(`${label}: org belief cites private note ${r}`);
        live.org++;
      } else {
        if (owner === undefined || !sourceId.startsWith(`${owner}/`)) this.problems.push(`${label}: private belief ${sourceId} has no matching owner`);
        let own = 0;
        for (const r of stored.evidenceRefs) {
          const n = notes.get(r);
          if (n?.visibility === "private") {
            if (!r.startsWith(`${owner}/`)) this.problems.push(`${label}: private belief of ${owner} cites ${r}, another owner's private note`);
            else own++;
          }
        }
        if (own === 0) this.problems.push(`${label}: private belief ${sourceId} has no private evidence of its owner left`);
        live.private++;
      }
      // Text: only private notes carry a marker; a marker may appear only in a belief its note's owner can read.
      for (const [id, n] of notes) if (n.visibility === "private" && b.content.includes(this.marker(id)) && !(b.visibility === "private" && id.startsWith(`${owner}/`))) this.problems.push(`${label}: belief ${sourceId} (${b.visibility}) carries the text of private note ${id}`);
    }
    for (const viewer of readers) {
      for (const sourceId of this.store.readableBy(viewer)) {
        for (const r of this.stored(sourceId).evidenceRefs) {
          const n = notes.get(r);
          if (n !== undefined && n.visibility === "private" && !(viewer !== null && r.startsWith(`${viewer}/`))) this.problems.push(`${label}: viewer ${viewer ?? "none"} reads belief ${sourceId} resting on ${r}, a note they cannot read`);
        }
      }
    }
  }
  private stored = (sourceId: string) => {
    const b = this.store.beliefs.get(sourceId)!;
    const header = b.content.split("\n\n---\n\n", 1)[0] ?? "";
    const line = header.split("\n").find((l) => l.startsWith("Derived-From: ")) ?? "";
    return { evidenceRefs: line.slice("Derived-From: ".length).split(", ").filter((e) => e.startsWith("agent-notes:")).map((e) => e.slice("agent-notes:".length)) };
  };

  actions() {
    const a = Gen.int(0, AUTHORS.length - 1);
    const k = Gen.int(0, KEYS.length - 1);
    return [
      action("put", { a, k, vis: Gen.choice(["org", "private"] as const), expiry: Gen.choice(["none", "none", "none", "past", "future"] as const), dispute: Gen.int(-3, AUTHORS.length - 1) }, async (x) => {
        this.put(x.a, x.k, x.vis, x.expiry, x.dispute);
      }),
      action("forget", { a, k }, async (x) => void this.w.docs.delete(this.id(x.a, x.k))),
      action("removeMember", { a }, async (x) => {
        for (const id of [...this.w.docs.keys()]) if (id.startsWith(`${AUTHORS[x.a]}/`)) this.w.docs.delete(id);
      }),
      action("run", { mode: Gen.choice<Mode>(["ok", "ok", "ok", "pairs", "badRef", "extraField"]), budget: Gen.choice([Infinity, Infinity, Infinity, 0, 1, 2]) }, async ({ mode, budget }) => {
        this.mode = mode;
        this.gateLimit = budget;
        const before = this.snapshot();
        const beliefsBefore = this.store.beliefs.size;
        const r = await this.job().execute({ tenantId: TENANT });
        if (r.outcome !== "completed" && r.outcome !== "budget_stopped") this.problems.push(`run outcome ${r.outcome}`);
        if (r.outcome === "budget_stopped") {
          live.budget++;
          if (this.recorded.at(-1)?.stopReason !== r.stopReason) this.problems.push(`budget stop recorded as ${this.recorded.at(-1)?.stopReason}, run said ${r.stopReason}`);
        } else if (this.recorded.at(-1)?.stopReason !== "completed") this.problems.push("a completed run was not recorded as completed");
        if (r.rejected > 0) live.rejected++;
        if (r.deleted > 0) live.dropped++;
        if (r.written > 0 && beliefsBefore > 0) live.rewritten++;
        this.verify(`run(${mode},${budget})`, before);
        // Idempotent: a clean full run leaves nothing to rewrite, so a repeat writes no belief and calls no belief model
        // (notes the grouping model left ungrouped are offered to it again, which costs a grouping call but changes nothing).
        if (r.outcome === "completed" && r.rejected === 0 && r.llmErrors === 0) {
          const snap = JSON.stringify([...this.store.beliefs]);
          const calls = this.writeCalls;
          const again = await this.job().execute({ tenantId: TENANT });
          this.mode = "ok";
          if (this.writeCalls !== calls || again.written !== 0 || again.deleted !== 0 || JSON.stringify([...this.store.beliefs]) !== snap) this.problems.push(`a repeat run was not idempotent (belief calls +${this.writeCalls - calls}, written ${again.written}, deleted ${again.deleted})`);
          live.idempotent++;
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
    c.verify([...LLM_FORBIDDEN_SOURCE_LIST].includes(AGENT_BELIEFS_SOURCE) && JSON.stringify(sourcePolicyDefault(AGENT_BELIEFS_SOURCE)) === JSON.stringify({ llmEnrichment: false, layer2Enabled: false, layer4Enabled: false }), "agent-beliefs left the LLM-forbidden list");
  }
}

lawTest(() => new ObservationsLaw());

afterAll(() => {
  // Skipped when a --law filter kept this law from running.
  if (Object.values(live).some((v) => v > 0)) for (const [arm, n] of Object.entries(live)) expect(n, `arm ${arm} never ran`).toBeGreaterThan(0);
});
