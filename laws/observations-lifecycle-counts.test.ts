// lexlegis law (plan-agent-memory.md Phase 5 laws HL5 and LL-H; spec-shared-memory.md P5-D5, P5-D7). The REAL ObserveNotes over fakes at its ports.
// Over random put/forget/expire/dispute/run sequences on org notes:
//  - HL5: the `evidenceDropped` metric, summed per reason over a run, equals what an independent count says: for every belief the run
//    removed, each of its evidence notes that is now absent (forgotten), expired, or disputed by another existing note;
//  - after a run no belief cites a note that is absent, expired or disputed, and no belief has empty evidence;
//  - LL-H: a run makes at most one grouping call (one candidate, under the batch size); a run right after a clean run, with no change in
//    between, makes no belief-writing call, no upsert and no delete and records zero drops.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { ObserveNotes, type BeliefModel, type ObservationMetrics, type ObservationSettings } from "../packages/agent-notes/src/index.ts";
import { parseBelief } from "../apps/server/src/agent-notes-runtime/compose-observations.ts";
import { AUTHORS, BeliefStoreWorld, CorpusWorld, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const NOW = new Date("2026-06-01T12:00:00Z");
const KEYS = ["k0", "k1", "k2", "k3", "k4"];
const SETTINGS: ObservationSettings = { enabled: true, clusterSizeCap: 20, minIntervalMinutes: 0, llmConcurrency: 2, lastRunAt: null, spendLimitMicroUsd: null, period: "daily", perRunTokenCap: null, alertPct: null };
const live = { drops: 0, forgotten: 0, expired: 0, disputed: 0, quietRepeat: 0 };

class LifecycleCountsLaw extends Law {
  problems: string[] = [];
  w = new NotesWorld();
  store = new BeliefStoreWorld();
  groupCalls = 0;
  writeCalls = 0;
  dropped: Record<string, number> = {};

  given() {
    this.problems = [];
    this.w = new NotesWorld();
    this.store = new BeliefStoreWorld();
    this.groupCalls = 0;
    this.writeCalls = 0;
    this.dropped = {};
  }
  override runs() {
    return 250;
  }

  private id = (a: number, k: number) => `${AUTHORS[a]}/${KEYS[k]}`;
  private job() {
    const model: BeliefModel = {
      group: async (i) => (this.groupCalls++, { output: { clusters: [i.notes.map((n) => n.ref)] }, tokens: 1 }),
      write: async (i) => (this.writeCalls++, { output: { title: "Belief", body: "summary", evidence: i.notes.map((n) => n.ref) }, tokens: 1 }),
    };
    const metrics = { run() {}, duration() {}, corpusSize() {}, stageError() {}, group() {}, rejected() {}, llmError() {}, evidenceDropped: (r: string, n: number) => void (this.dropped[r] = (this.dropped[r] ?? 0) + n) } as ObservationMetrics;
    const gate = { begin: () => ({ stopReason: null, run: async <T>(fn: () => Promise<T>) => ({ ran: true as const, value: await fn() }) }) };
    return new ObserveNotes({ corpus: new CorpusWorld(this.w), beliefs: this.store, model, settings: { resolve: async () => SETTINGS }, gate, recorder: { recordRun: async () => undefined }, metrics, now: () => NOW });
  }
  /** Independent classification of one evidence ref against the current notes. */
  private classify(ref: string): "forgotten" | "expired" | "disputed" | null {
    const n = this.w.docs.get(ref);
    if (n === undefined) return "forgotten";
    if (n.expiresAt !== undefined && Date.parse(n.expiresAt) <= NOW.getTime()) return "expired";
    for (const [id, o] of this.w.docs) if (id !== ref && o.content.includes(`Disputes: agent-notes:${ref}\n`)) return "disputed";
    return null;
  }

  actions() {
    const a = Gen.int(0, AUTHORS.length - 1);
    const k = Gen.int(0, KEYS.length - 1);
    return [
      action("put", { a, k, expiry: Gen.choice(["none", "none", "none", "past"] as const), dispute: Gen.int(-4, AUTHORS.length - 1), dk: k }, async (x) => {
        const target = x.dispute >= 0 && this.id(x.dispute, x.dk) !== this.id(x.a, x.k) ? `Disputes: agent-notes:${this.id(x.dispute, x.dk)}\n` : "";
        this.w.docs.set(this.id(x.a, x.k), { title: `t ${x.k}`, seq: ++this.w.seq, visibility: "org", content: `Agent note\nVisibility: org\n${target}\n---\n\nbody\n`, ...(x.expiry === "past" && { expiresAt: "2026-01-01T00:00:00Z" }) });
      }),
      action("forget", { a, k }, async (x) => void this.w.docs.delete(this.id(x.a, x.k))),
      action("run", {}, async () => {
        const before = new Map((await this.store.list()).map((b) => [b.sourceId, b.evidenceRefs]));
        this.dropped = {};
        this.groupCalls = 0;
        const r = await this.job().execute({ tenantId: TENANT });
        if (r.outcome !== "completed") return void this.problems.push(`outcome ${r.outcome}`);
        if (this.groupCalls > 1) this.problems.push(`${this.groupCalls} grouping calls in one run`);
        const after = new Set((await this.store.list()).map((b) => b.sourceId));
        const expected: Record<string, number> = {};
        for (const [id, refs] of before) if (!after.has(id)) for (const ref of refs) { const c = this.classify(ref); if (c) expected[c] = (expected[c] ?? 0) + 1; }
        for (const reason of ["forgotten", "expired", "disputed"]) {
          if ((this.dropped[reason] ?? 0) !== (expected[reason] ?? 0)) this.problems.push(`drops for ${reason}: metric ${this.dropped[reason] ?? 0}, actual ${expected[reason] ?? 0}`);
          if ((expected[reason] ?? 0) > 0) live[reason as "forgotten"]++;
        }
        if (Object.keys(this.dropped).some((k) => !["forgotten", "expired", "disputed"].includes(k))) this.problems.push(`unexpected drop reason ${Object.keys(this.dropped).join(",")} on an org-only corpus`);
        if (Object.keys(expected).length > 0) live.drops++;
        for (const b of await this.store.list()) {
          const raw = parseBelief(b.sourceId, b.visibility, this.store.beliefs.get(b.sourceId)!.content);
          if (raw.evidenceRefs.length === 0) this.problems.push(`belief ${b.sourceId} has no evidence`);
          for (const ref of raw.evidenceRefs) if (this.classify(ref) !== null) this.problems.push(`belief ${b.sourceId} still cites ${ref} (${this.classify(ref)})`);
        }
        // LL-H: nothing changed since a clean run, so the repeat is quiet.
        const [writes, ups, dels] = [this.writeCalls, this.store.upserts, this.store.deletes];
        this.dropped = {};
        this.groupCalls = 0;
        await this.job().execute({ tenantId: TENANT });
        if (this.writeCalls !== writes || this.store.upserts !== ups || this.store.deletes !== dels || Object.keys(this.dropped).length > 0) this.problems.push("a repeat run with no change wrote, deleted or counted a drop");
        if (this.groupCalls > 1) this.problems.push(`repeat run made ${this.groupCalls} grouping calls`);
        live.quietRepeat++;
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new LifecycleCountsLaw());

afterAll(() => {
  if (Object.values(live).some((v) => v > 0)) for (const [arm, n] of Object.entries(live)) expect(n, `arm ${arm} never ran`).toBeGreaterThan(0);
});
