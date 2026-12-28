// lexlegis law (plan-agent-memory.md Phase 5 laws HL3 and LL-D; spec-shared-memory.md P5-D3, P5-D7). The REAL ObservationsScheduler drives the
// REAL ObserveNotes for two tenants that hold identical note content (so identical evidence hashes), over per-tenant fakes at the ports:
//  - HL3: nothing one tenant does (notes put or forgotten, a model that throws, a budget stop) changes the other tenant's beliefs; each
//    run record carries the executing tenant's own note count; a healthy tenant's beliefs equal what a solo run over its notes makes,
//    whatever the other tenant did in the same tick;
//  - LL-D: ticks never run two tenants at once; a tenant that throws does not stop the next tenant; a tick that starts while another is
//    in flight runs nothing and gives no heartbeat; a failing tenant list runs nothing; with `minIntervalMinutes` a tenant whose
//    `lastRunAt` is inside the window makes no model call and writes no record, and one outside it runs.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { ObservationsScheduler, ObserveNotes, type BeliefModel, type BudgetGate, type NoteCorpus, type ObservationSettings } from "../packages/agent-notes/src/index.ts";
import { AUTHORS, BeliefStoreWorld, CorpusWorld, NotesWorld } from "./support/agent-notes-world.ts";

const NOW = new Date("2026-06-01T12:00:00Z");
const IDS = ["tenant-a", "tenant-b"] as const;
const KEYS = ["k0", "k1", "k2"];
const BASE: ObservationSettings = { enabled: true, clusterSizeCap: 20, minIntervalMinutes: 0, llmConcurrency: 2, lastRunAt: null, spendLimitMicroUsd: null, period: "daily", perRunTokenCap: null, alertPct: null };
const live = { isolated: 0, thrown: 0, budget: 0, overlap: 0, listFailed: 0, interval: 0 };
type Fault = "ok" | "throws" | "budget";

class TenantsSchedulerLaw extends Law {
  problems: string[] = [];
  notes = new Map<string, NotesWorld>();
  stores = new Map<string, BeliefStoreWorld>();
  rows: { tenant: string; notesProcessed: number }[] = [];
  modelCalls: Record<string, number> = {};
  fault: Record<string, Fault> = {};
  inFlight = 0;
  maxInFlight = 0;
  settings: Record<string, ObservationSettings> = {};

  given() {
    this.problems = [];
    this.notes = new Map(IDS.map((t) => [t, new NotesWorld()]));
    this.stores = new Map(IDS.map((t) => [t, new BeliefStoreWorld()]));
    this.rows = [];
    this.modelCalls = {};
    this.fault = { "tenant-a": "ok", "tenant-b": "ok" };
    this.settings = { "tenant-a": BASE, "tenant-b": BASE };
  }
  override runs() {
    return 200;
  }

  private observe(): { execute(i: { tenantId: string }): ReturnType<ObserveNotes["execute"]> } {
    const corpus: NoteCorpus = { list: (t, q) => new CorpusWorld(this.notes.get(t)!).list(t, q) };
    const beliefs = { list: (t: string) => this.stores.get(t)!.list(), upsert: (t: string, b: Parameters<BeliefStoreWorld["upsert"]>[1]) => this.stores.get(t)!.upsert(t, b), delete: (t: string, s: string) => this.stores.get(t)!.delete(t, s) };
    // The model is tenant-blind (as the real one is); the tenant a call belongs to is only known through the run in flight.
    let current = "";
    const model: BeliefModel = {
      group: async (i) => (this.modelCalls[current] = (this.modelCalls[current] ?? 0) + 1, { output: { clusters: [i.notes.map((n) => n.ref)] }, tokens: 1 }),
      write: async (i) => {
        this.modelCalls[current] = (this.modelCalls[current] ?? 0) + 1;
        if (this.fault[current] === "throws") throw new Error("model down");
        return { output: { title: "Belief", body: "summary", evidence: i.notes.map((n) => n.ref) }, tokens: 1 };
      },
    };
    const gate: BudgetGate = {
      begin: (t) => {
        let stop: string | null = null;
        return {
          get stopReason() { return stop; },
          run: async (fn) => {
            if (stop !== null || this.fault[t] === "budget") return { ran: false, reason: (stop = "period_limit") };
            return { ran: true, value: await fn() };
          },
        };
      },
    };
    return {
      execute: async ({ tenantId }) => {
        this.inFlight++;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        current = tenantId;
        try {
          const job = new ObserveNotes({ corpus, beliefs, model: { group: (i) => ((current = tenantId), model.group(i)), write: (i) => ((current = tenantId), model.write(i)) }, settings: { resolve: async (t) => this.settings[t]! }, gate, recorder: { recordRun: async (t, r) => void this.rows.push({ tenant: t, notesProcessed: r.notesProcessed }) }, now: () => NOW });
          return await job.execute({ tenantId });
        } finally {
          this.inFlight--;
        }
      },
    };
  }

  private soloJob(t: string, store: BeliefStoreWorld): ObserveNotes {
    const model: BeliefModel = { group: async (i) => ({ output: { clusters: [i.notes.map((n) => n.ref)] }, tokens: 1 }), write: async (i) => ({ output: { title: "Belief", body: "summary", evidence: i.notes.map((n) => n.ref) }, tokens: 1 }) };
    return new ObserveNotes({ corpus: new CorpusWorld(this.notes.get(t)!), beliefs: store, model, settings: { resolve: async () => BASE }, gate: { begin: () => ({ stopReason: null, run: async (fn) => ({ ran: true, value: await fn() }) }) }, recorder: { recordRun: async () => undefined }, now: () => NOW });
  }

  actions() {
    const t = Gen.int(0, 1);
    const k = Gen.int(0, KEYS.length - 1);
    return [
      action("put", { t, k, both: Gen.bool(), a: Gen.int(0, AUTHORS.length - 1) }, async (x) => {
        for (const ti of x.both ? [0, 1] : [x.t]) {
          const w = this.notes.get(IDS[ti]!)!;
          w.docs.set(`${AUTHORS[x.a]}/${KEYS[x.k]}`, { title: `t ${x.k}`, seq: ++w.seq, visibility: "org", content: `Agent note\nVisibility: org\n\n---\n\nbody ${x.k}\n` });
        }
      }),
      action("forget", { t, k, a: Gen.int(0, AUTHORS.length - 1) }, async (x) => void this.notes.get(IDS[x.t]!)!.docs.delete(`${AUTHORS[x.a]}/${KEYS[x.k]}`)),
      action("tick", { faultA: Gen.choice<Fault>(["ok", "ok", "throws", "budget"]), faultB: Gen.choice<Fault>(["ok", "ok", "ok", "budget"]), order: Gen.bool() }, async ({ faultA, faultB, order }) => {
        this.fault = { "tenant-a": faultA, "tenant-b": faultB };
        const prior = new Map(IDS.map((t) => { const c = new BeliefStoreWorld(); for (const [k, v] of this.stores.get(t)!.beliefs) c.beliefs.set(k, v); return [t, c] as const; }));
        this.rows = [];
        this.maxInFlight = 0;
        const beats: number[] = [];
        const observe = this.observe();
        const thrown: string[] = [];
        const ran: string[] = [];
        const sched = new ObservationsScheduler({
          intervalMs: 1000,
          listActiveTenantIds: async () => (order ? [...IDS] : [...IDS].reverse()),
          observe: { execute: async (i) => (ran.push(i.tenantId), observe.execute(i)) },
          metrics: { observationsTick() {}, observationsTickError: (w) => void thrown.push(w), observationsLastTick: (s) => void beats.push(s) },
          now: () => NOW,
        });
        await sched.tick();
        if (this.maxInFlight > 1) this.problems.push(`${this.maxInFlight} tenants ran at once`);
        if (ran.length !== 2 || beats.length !== 1) this.problems.push(`tick ran ${ran.length} tenants with ${beats.length} heartbeats`);
        for (const r of this.rows) if (r.notesProcessed !== this.notes.get(r.tenant)!.docs.size) this.problems.push(`record of ${r.tenant} counted ${r.notesProcessed} notes, it holds ${this.notes.get(r.tenant)!.docs.size}`);
        // A healthy tenant ends exactly where a solo run from the same prior state would put it, whatever the other tenant did.
        for (const [tid, f] of [["tenant-a", faultA], ["tenant-b", faultB]] as const) {
          if (f === "throws") live.thrown++;
          if (f === "budget") live.budget++;
          const other = tid === "tenant-a" ? "tenant-b" : "tenant-a";
          if (f !== "ok" && (tid === "tenant-a" ? faultB : faultA) === "ok") {
            const solo = prior.get(other)!;
            await this.soloJob(other, solo).execute({ tenantId: other });
            if (JSON.stringify([...solo.beliefs.keys()].sort()) !== JSON.stringify([...this.stores.get(other)!.beliefs.keys()].sort())) this.problems.push(`${other}'s beliefs differ from its solo result after ${tid} was ${f}`);
            live.isolated++;
          }
        }
      }),
      action("tickLifecycle", { listFails: Gen.bool(), overlap: Gen.bool(), throwA: Gen.bool() }, async ({ listFails, overlap, throwA }) => {
        const beats: number[] = [];
        const ticks: string[] = [];
        const ran: string[] = [];
        let release!: () => void;
        const gateOpen = new Promise<void>((r) => (release = r));
        let active = 0;
        let maxActive = 0;
        let markEntered!: () => void;
        const entered = new Promise<void>((r) => (markEntered = r));
        const sched = new ObservationsScheduler({
          intervalMs: 1000,
          listActiveTenantIds: async () => {
            if (listFails) throw new Error("db down");
            return [...IDS];
          },
          observe: {
            execute: async (i) => {
              ran.push(i.tenantId);
              markEntered();
              active++;
              maxActive = Math.max(maxActive, active);
              if (overlap) await gateOpen;
              active--;
              if (throwA && i.tenantId === "tenant-a") throw new Error("boom");
              return { outcome: "completed", notesProcessed: 0, written: 0, skippedUnchanged: 0, deleted: 0, rejected: 0, llmErrors: 0 };
            },
          },
          metrics: { observationsTick: (o) => void ticks.push(o), observationsTickError() {}, observationsLastTick: (s) => void beats.push(s) },
          now: () => NOW,
        });
        const first = sched.tick();
        if (overlap && !listFails) {
          await entered;
          const before = ran.length;
          const beatsBefore = beats.length;
          await sched.tick();
          if (ran.length !== before || beats.length !== beatsBefore || !ticks.includes("skipped_overlap")) this.problems.push("an overlapping tick ran tenants, beat, or was not reported as skipped_overlap");
          live.overlap++;
          release();
        }
        await first;
        if (listFails) {
          live.listFailed++;
          if (ran.length !== 0 || !ticks.includes("list_failed")) this.problems.push("a failed tenant list still ran tenants");
        } else if (ran.length !== 2) this.problems.push(`a throwing tenant stopped the others: ran ${ran.join(",")}`);
        if (maxActive > 1) this.problems.push("two tenants ran at once");
      }),
      action("interval", { minutes: Gen.int(0, 120), ago: Gen.int(0, 240) }, async ({ minutes, ago }) => {
        let calls = 0;
        const recorded: unknown[] = [];
        const w = new NotesWorld();
        for (const k of KEYS) w.docs.set(`${AUTHORS[0]}/${k}`, { title: k, seq: ++w.seq, visibility: "org", content: `Agent note\nVisibility: org\n\n---\n\nb ${k}\n` });
        const s: ObservationSettings = { ...BASE, minIntervalMinutes: minutes, lastRunAt: new Date(NOW.getTime() - ago * 60_000) };
        const job = new ObserveNotes({ corpus: new CorpusWorld(w), beliefs: new BeliefStoreWorld(), model: { group: async (i) => (calls++, { output: { clusters: [i.notes.map((n) => n.ref)] }, tokens: 1 }), write: async (i) => (calls++, { output: { title: "B", body: "s", evidence: i.notes.map((n) => n.ref) }, tokens: 1 }) }, settings: { resolve: async () => s }, gate: { begin: () => ({ stopReason: null, run: async (fn) => ({ ran: true, value: await fn() }) }) }, recorder: { recordRun: async (_t, r) => void recorded.push(r) }, now: () => NOW });
        const out = await job.execute({ tenantId: "t" });
        const due = ago >= minutes;
        if (due && (out.outcome !== "completed" || calls === 0)) this.problems.push(`a due tenant (${ago}m >= ${minutes}m) did not run: ${out.outcome}`);
        if (!due) {
          live.interval++;
          if (out.outcome !== "skipped_interval" || calls !== 0 || recorded.length !== 0) this.problems.push(`a tenant inside its interval (${ago}m < ${minutes}m) ran or recorded: ${out.outcome}, calls ${calls}`);
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new TenantsSchedulerLaw());

afterAll(() => {
  if (Object.values(live).some((v) => v > 0)) for (const [arm, n] of Object.entries(live)) expect(n, `arm ${arm} never ran`).toBeGreaterThan(0);
});
