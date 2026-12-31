// lexlegis law (high level): the host's audit emitter keeps the request path safe whatever the plugin sink does (docs/tenant-guides/audit-export.md).
// The REAL PluginAuditEmitter (budget 8 ms, 4 slots) runs over a model sink whose calls are controlled one by one: they settle at once, throw, answer ok:false,
// or stay pending until the law settles them. Events are ordinary, or poisoned (reading the event throws). Observers (counter, warn) may be broken.
// Properties:
//  - emit never throws, whatever the sink, the event or the observers do;
//  - an event offered while 4 calls hold a slot is dropped (no sink call), never queued;
//  - a slot is released when the plugin call settles, not before: while a call is pending (even past its budget) the slot stays taken, and once
//    every call has settled a fresh event is sent, so no slot leaks;
//  - the one exception is the hard ceiling (10 budgets): a call still pending after it gives its slot back, is counted once on its own `reclaimed` counter (it was already counted
//    `timeout`, its one outcome) and warned about under the limiter; settling it afterwards frees nothing a second time and counts nothing;
//  - every offered event is counted exactly once, as one of sent | failed | timeout | dropped, with a closed label set (only `outcome`; the outcomes sum to the events
//    offered, and the leaked call is on the separate `reclaimed` counter); a late settle after a timeout is not counted a second time and is not warned about as `failed`;
//  - an event that cannot be read is counted failed and takes no slot and calls no sink;
//  - the plugin only receives the event's own tenant and exactly that one event;
//  - an error message planted in a thrown error or a rejection reaches neither a counter label nor a warn line (error name only), and warn lines are rate
//    limited to one per outcome per 60 s window on a clock an action moves (a model of the limiter predicts every `failed` and `dropped` line and the exact count
//    of lines it held back; a timeout or reclaimed line is only held to the window, because when a timer fires is real time).
// The model reads real ages: actions that depend on whether a timer has fired wait until the call is clearly before or clearly after the line (a few ms).
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditEvent } from "@knowhow/tier1-ports";

import { AUDIT_WARN_WINDOW_MS, PluginAuditEmitter } from "../packages/accounts/src/app/plugin-audit-emitter.ts";

const MAX = 4;
const BUDGET = 8;
type Mode = "ok" | "throw" | "notOk" | "reject" | "pending";
const MODES: Mode[] = ["ok", "throw", "notOk", "reject", "pending"];
const OUTCOMES = ["sent", "failed", "timeout", "dropped"];
const RECLAIM = 10 * BUDGET;
// Margins around a timer's due time inside which the model does not guess whether it has fired.
const BEFORE = 3;
const AFTER = 10;

interface Pending { settle: (how: "ok" | "notOk" | "reject") => void; born: number }

class AuditEmitterBoundsLaw extends Law {
  emitter!: PluginAuditEmitter;
  mode: Mode = "ok";
  broken = false;
  pending: Pending[] = [];
  calls: Array<{ tenantId: string; events: AuditEvent[] }> = [];
  inFlight = 0;
  counts: Array<Record<string, string> | undefined> = [];
  warns: Array<Record<string, unknown>> = [];
  violations: string[] = [];
  offered = 0;
  expectedDropped = 0;
  expectedUnreadable = 0;
  expectedReclaimed = 0;
  reclaimedAdds: Array<[number, Record<string, string> | undefined]> = [];
  n = 0;
  startedAt = 0;
  offset = 0;
  realNow = Date.now;
  model: Record<string, { at: number; held: number }> = {};
  expectedLines: Array<{ outcome: string; suppressed: number }> = [];
  warnAt: number[] = [];
  restore: Array<() => void> = [];

  override runs() { return 40; }
  override maxActions() { return 25; }

  given() {
    this.mode = "ok"; this.broken = false; this.pending = []; this.calls = []; this.inFlight = 0;
    this.counts = []; this.warns = []; this.violations = []; this.offered = 0; this.expectedDropped = 0; this.expectedUnreadable = 0; this.expectedReclaimed = 0; this.reclaimedAdds = []; this.n = 0;
    this.offset = 0; this.model = {}; this.expectedLines = []; this.warnAt = [];
    const real = Date.now;
    Date.now = () => real() + this.offset;
    this.restore.push(() => { Date.now = real; });
    this.startedAt = Date.now();
    this.emitter = new PluginAuditEmitter({
      budgetMs: BUDGET,
      reclaimMs: RECLAIM,
      maxInFlight: MAX,
      counter: { add: (v: number, a?: Record<string, string>) => { if (v > 0) this.counts.push(a); if (this.broken) throw new Error("meter exploded"); } } as never,
      reclaimedCounter: { add: (v: number, a?: Record<string, string>) => { if (v > 0) { this.reclaimedAdds.push([v, a]); } if (this.broken) throw new Error("meter exploded"); } } as never,
      warn: (_m, fields) => { this.warns.push(fields); this.warnAt.push(Date.now()); if (this.broken) throw new Error("logger exploded"); },
      sink: {
        record: (input) => {
          this.calls.push(input);
          this.inFlight++;
          const done = () => { this.inFlight--; };
          switch (this.mode) {
            case "throw": done(); throw new Error("PLANTED-SYNC-THROW");
            case "ok": done(); return Promise.resolve({ ok: true as const });
            case "notOk": done(); return Promise.resolve({ ok: false as const, reason: "unavailable" as const });
            case "reject": done(); return Promise.reject(new Error("PLANTED-REJECT"));
            case "pending":
              return new Promise((resolve, reject) => {
                this.pending.push({
                  born: performance.now(),
                  settle: (how) => {
                    done();
                    if (how === "ok") resolve({ ok: true });
                    else if (how === "notOk") resolve({ ok: false, reason: "unavailable" });
                    else reject(new Error("PLANTED-LATE-REJECT"));
                  },
                });
              });
          }
        },
      },
    });
  }

  private event(tenantId: string, poisoned: boolean): AuditEvent {
    const e: AuditEvent = { schemaVersion: 1, eventId: `e-${++this.n}`, occurredAt: "2026-01-01T00:00:00.000Z", tenantId, actor: { userId: "u", role: "admin" }, action: "POST /x", outcome: "success", status: 200, targetIds: [] };
    if (poisoned) Object.defineProperty(e, "tenantId", { get() { throw new Error("PLANTED-UNREADABLE"); } });
    return e;
  }

  /** The limiter's rule, written down: one line per outcome per window, carrying how many were held back since the last line. */
  private attempt(outcome: string) {
    const now = Date.now();
    const last = this.model[outcome];
    if (last !== undefined && now - last.at < AUDIT_WARN_WINDOW_MS) { last.held += 1; return; }
    this.expectedLines.push({ outcome, suppressed: last?.held ?? 0 });
    this.model[outcome] = { at: now, held: 0 };
  }

  afterRun() { for (const r of this.restore.splice(0)) r(); }

  /** Offers `count` events while the sink stays pending, checking each against the slots the model says are still held. */
  private async offerPending(count: number) {
    this.mode = "pending"; this.broken = false;
    for (let k = 0; k < count; k++) {
      await this.clearBands([RECLAIM]);
      const held = this.holding();
      const callsBefore = this.calls.length;
      this.offered++;
      try { this.emitter.emit(this.event("tenant-a", false)); } catch (err) { this.violations.push(`emit threw ${String(err)}`); }
      await this.flush();
      if (held >= MAX) {
        this.expectedDropped++;
        this.attempt("dropped");
        if (this.calls.length !== callsBefore) this.violations.push(`an event was sent with ${held} calls pending`);
      } else if (this.calls.length !== callsBefore + 1) this.violations.push(`a readable event with ${held} pending was not sent`);
    }
    }

  private async flush() { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); }

  /** Waits until no pending call is close to a timer's due time, so what the timers did is certain. */
  private async clearBands(due: number[]) {
    for (;;) {
      let wait = 0;
      for (const p of this.pending) {
        const age = performance.now() - p.born;
        for (const d of due) if (age > d - BEFORE && age < d + AFTER) wait = Math.max(wait, d + AFTER - age + 1);
      }
      if (wait === 0) return;
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  /** Calls that still hold a slot: pending and not yet past the ceiling. Call after `clearBands([RECLAIM])`. */
  private holding() { return this.pending.filter((p) => performance.now() - p.born < RECLAIM).length; }

  /** Settles one pending call and books what the host must do about it: nothing is counted or warned for a call that already timed out. */
  private async settleOne(p: Pending, how: "ok" | "notOk" | "reject") {
    await this.clearBands([BUDGET, RECLAIM]);
    const age = performance.now() - p.born;
    if (age >= RECLAIM) this.expectedReclaimed++;
    if (age < BUDGET && how !== "ok") this.attempt("failed");
    p.settle(how);
    await this.flush();
  }

  actions() {
    return [
      action("emit", { mode: Gen.choice(MODES), tenant: Gen.choice(["tenant-a", "tenant-b"]), poisoned: Gen.choice([false, false, false, true]), broken: Gen.choice([false, false, true]) }, async ({ mode, tenant, poisoned, broken }) => {
        this.mode = mode; this.broken = broken;
        await this.clearBands([RECLAIM]);
        const pendingBefore = this.pending.length;
        const heldBefore = this.holding();
        const callsBefore = this.calls.length;
        const e = this.event(tenant, poisoned);
        this.offered++;
        try { this.emitter.emit(e); } catch (err) { this.violations.push(`emit threw ${String(err)}`); }
        await this.flush();
        // Pending calls that already timed out still hold their slot: the model counts unsettled calls, not unexpired ones.
        const held = heldBefore;
        if (held >= MAX) {
          this.expectedDropped++;
          this.attempt("dropped");
          if (this.calls.length !== callsBefore) this.violations.push(`an event was sent with ${held} calls pending`);
        } else if (poisoned) {
          this.expectedUnreadable++;
          this.attempt("failed");
          if (this.calls.length !== callsBefore) this.violations.push("an unreadable event reached the sink");
          if (this.pending.length !== pendingBefore) this.violations.push("an unreadable event took a slot");
        } else {
          if (mode === "throw" || mode === "notOk" || mode === "reject") this.attempt("failed");
          if (this.calls.length !== callsBefore + 1) this.violations.push(`readable event with ${held} pending made ${this.calls.length - callsBefore} sink calls`);
          const call = this.calls[this.calls.length - 1];
          if (call && (call.tenantId !== tenant || call.events.length !== 1 || call.events[0] !== e)) this.violations.push("the sink got a different tenant or event set");
        }
      }),
      // Reaches the slot cap: a run of events while the sink stays pending.
      action("fill", { count: Gen.int(MAX - 1, MAX + 3) }, async ({ count }) => this.offerPending(count)),
      // The ceiling: slots are filled with hung calls, the clock runs past it, the hung calls may settle late, and the slots must have been given back exactly once.
      action("ceiling", { late: Gen.bool() }, async ({ late }) => {
        await this.offerPending(MAX + 1);
        await new Promise((r) => setTimeout(r, RECLAIM + AFTER + 2));
        if (late) for (const p of this.pending.splice(0)) await this.settleOne(p, "ok");
        await this.offerPending(MAX + 1);
      }),
      action("settle", { which: Gen.int(0, 5), how: Gen.choice(["ok", "notOk", "reject"] as const) }, async ({ which, how }) => {
        const p = this.pending.splice(which % Math.max(1, this.pending.length), 1)[0];
        if (!p) return;
        await this.settleOne(p, how);
      }),
      action("clock", { by: Gen.choice([0, 30_000, 58_000, 62_000, 125_000]) }, ({ by }) => { this.offset += by; }),
      action("wait", {}, async () => { await new Promise((r) => setTimeout(r, BUDGET + 12)); }),
    ];
  }

  async check(c: C) {
    // Drain: settle everything still pending, let any timers fire, then a fresh event must be sent (no slot leaked).
    await new Promise((r) => setTimeout(r, BUDGET + 12));
    for (const p of this.pending.splice(0)) await this.settleOne(p, "ok");
    await this.flush();
    this.mode = "ok"; this.broken = false;
    const before = this.calls.length;
    this.offered++;
    this.emitter.emit(this.event("tenant-a", false));
    await this.flush();
    if (this.calls.length !== before + 1) this.violations.push("a slot leaked: a fresh event was not sent after every call settled");
    await new Promise((r) => setTimeout(r, BUDGET + 12));

    const tally: Record<string, number> = {};
    for (const a of this.counts) {
      const keys = Object.keys(a ?? {});
      if (keys.length !== 1 || keys[0] !== "outcome" || !OUTCOMES.includes(a?.outcome ?? "")) this.violations.push(`counter attributes ${JSON.stringify(a)}`);
      tally[a?.outcome ?? "?"] = (tally[a?.outcome ?? "?"] ?? 0) + 1;
    }
    const total = Object.values(tally).reduce((x, y) => x + y, 0);
    // The reclaim has its own counter (no labels, one each), so the outcomes above sum to the events offered.
    if (this.reclaimedAdds.length !== this.expectedReclaimed || this.reclaimedAdds.some(([v, a]) => v !== 1 || a !== undefined)) this.violations.push(`reclaimed counted ${JSON.stringify(this.reclaimedAdds)}, model says ${this.expectedReclaimed} of 1 with no labels`);
    if (total !== this.offered) this.violations.push(`${this.offered} events offered but ${total} counted (${JSON.stringify(tally)})`);
    if ((tally.dropped ?? 0) !== this.expectedDropped) this.violations.push(`dropped counted ${tally.dropped ?? 0}, model says ${this.expectedDropped}`);
    if ((tally.failed ?? 0) < this.expectedUnreadable) this.violations.push(`unreadable events counted failed ${tally.failed ?? 0} < ${this.expectedUnreadable}`);
    if ((tally.sent ?? 0) + (tally.failed ?? 0) + (tally.timeout ?? 0) !== this.calls.length + this.expectedUnreadable) this.violations.push("sent+failed+timeout does not match sink calls plus unreadable events");

    const lines = this.warns.map((w) => ({ outcome: String(w.outcome), suppressed: Number(w.suppressed) }));
    for (const w of this.warns) {
      if (JSON.stringify(w).includes("PLANTED")) this.violations.push(`a warn line carried an error message: ${JSON.stringify(w)}`);
      for (const k of Object.keys(w)) if (!["outcome", "tenantId", "suppressed", "error"].includes(k)) this.violations.push(`warn field ${k}`);
    }
    for (const o of ["failed", "dropped"]) {
      const have = JSON.stringify(lines.filter((l) => l.outcome === o));
      const want = JSON.stringify(this.expectedLines.filter((l) => l.outcome === o));
      if (have !== want) this.violations.push(`${o} warn lines ${have}, the limiter model says ${want}`);
    }
    // Timers fire on real time, so only the window itself is held to: two lines of one timer outcome are never closer than a window.
    for (const o of ["timeout", "reclaimed"]) {
      const at = this.warns.map((w, i) => (String(w.outcome) === o ? this.warnAt[i]! : undefined)).filter((x): x is number => x !== undefined);
      for (let i = 1; i < at.length; i++) if (at[i]! - at[i - 1]! < AUDIT_WARN_WINDOW_MS) this.violations.push(`two ${o} lines inside one window`);
    }
    for (const l of lines) if (!["failed", "dropped", "timeout", "reclaimed"].includes(l.outcome)) this.violations.push(`warn outcome ${l.outcome}`);
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditEmitterBoundsLaw());
