// lexlegis law (high level): the host's audit emitter keeps the request path safe whatever the plugin sink does (docs/tenant-guides/audit-export.md).
// The REAL PluginAuditEmitter (budget 8 ms, 4 slots) runs over a model sink whose calls are controlled one by one: they settle at once, throw, answer ok:false,
// or stay pending until the law settles them. Events are ordinary, or poisoned (reading the event throws). Observers (counter, warn) may be broken.
// Properties:
//  - emit never throws, whatever the sink, the event or the observers do;
//  - at most 4 sink calls are ever in flight, and an event offered while 4 are pending is dropped (no sink call), never queued;
//  - a slot is released when the plugin call settles, not before: while a call is pending (even past its budget) the slot stays taken, and once
//    every call has settled a fresh event is sent, so no slot leaks;
//  - every offered event is counted exactly once, as one of sent | failed | timeout | dropped, with a closed label set (only `outcome`);
//    a late settle after a timeout is not counted a second time;
//  - an event that cannot be read is counted failed and takes no slot and calls no sink;
//  - the plugin only receives the event's own tenant and exactly that one event;
//  - an error message planted in a thrown error or a rejection reaches neither a counter label nor a warn line (error name only), and warn lines are rate
//    limited to one per outcome per window.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditEvent } from "@knowhow/tier1-ports";

import { AUDIT_WARN_WINDOW_MS, PluginAuditEmitter } from "../packages/accounts/src/app/plugin-audit-emitter.ts";

const MAX = 4;
const BUDGET = 8;
type Mode = "ok" | "throw" | "notOk" | "reject" | "pending";
const MODES: Mode[] = ["ok", "throw", "notOk", "reject", "pending"];
const OUTCOMES = ["sent", "failed", "timeout", "dropped"];

interface Pending { settle: (how: "ok" | "notOk" | "reject") => void }

class AuditEmitterBoundsLaw extends Law {
  emitter!: PluginAuditEmitter;
  mode: Mode = "ok";
  broken = false;
  pending: Pending[] = [];
  calls: Array<{ tenantId: string; events: AuditEvent[] }> = [];
  inFlight = 0;
  maxInFlight = 0;
  counts: Array<Record<string, string> | undefined> = [];
  warns: Array<Record<string, unknown>> = [];
  violations: string[] = [];
  offered = 0;
  expectedDropped = 0;
  expectedUnreadable = 0;
  n = 0;
  startedAt = 0;

  override runs() { return 40; }
  override maxActions() { return 25; }

  given() {
    this.mode = "ok"; this.broken = false; this.pending = []; this.calls = []; this.inFlight = 0; this.maxInFlight = 0;
    this.counts = []; this.warns = []; this.violations = []; this.offered = 0; this.expectedDropped = 0; this.expectedUnreadable = 0; this.n = 0;
    this.startedAt = Date.now();
    this.emitter = new PluginAuditEmitter({
      budgetMs: BUDGET,
      maxInFlight: MAX,
      counter: { add: (_v: number, a?: Record<string, string>) => { this.counts.push(a); if (this.broken) throw new Error("meter exploded"); } } as never,
      warn: (_m, fields) => { this.warns.push(fields); if (this.broken) throw new Error("logger exploded"); },
      sink: {
        record: (input) => {
          this.calls.push(input);
          this.inFlight++;
          this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
          const done = () => { this.inFlight--; };
          switch (this.mode) {
            case "throw": done(); throw new Error("PLANTED-SYNC-THROW");
            case "ok": done(); return Promise.resolve({ ok: true as const });
            case "notOk": done(); return Promise.resolve({ ok: false as const, reason: "unavailable" as const });
            case "reject": done(); return Promise.reject(new Error("PLANTED-REJECT"));
            case "pending":
              return new Promise((resolve, reject) => {
                this.pending.push({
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

  private async flush() { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); }

  actions() {
    return [
      action("emit", { mode: Gen.choice(MODES), tenant: Gen.choice(["tenant-a", "tenant-b"]), poisoned: Gen.choice([false, false, false, true]), broken: Gen.choice([false, false, true]) }, async ({ mode, tenant, poisoned, broken }) => {
        this.mode = mode; this.broken = broken;
        const pendingBefore = this.pending.length;
        const callsBefore = this.calls.length;
        const e = this.event(tenant, poisoned);
        this.offered++;
        try { this.emitter.emit(e); } catch (err) { this.violations.push(`emit threw ${String(err)}`); }
        await this.flush();
        // Pending calls that already timed out still hold their slot: the model counts unsettled calls, not unexpired ones.
        const held = pendingBefore;
        if (held >= MAX) {
          this.expectedDropped++;
          if (this.calls.length !== callsBefore) this.violations.push(`an event was sent with ${held} calls pending`);
        } else if (poisoned) {
          this.expectedUnreadable++;
          if (this.calls.length !== callsBefore) this.violations.push("an unreadable event reached the sink");
          if (this.pending.length !== pendingBefore) this.violations.push("an unreadable event took a slot");
        } else {
          if (this.calls.length !== callsBefore + 1) this.violations.push(`readable event with ${held} pending made ${this.calls.length - callsBefore} sink calls`);
          const call = this.calls[this.calls.length - 1];
          if (call && (call.tenantId !== tenant || call.events.length !== 1 || call.events[0] !== e)) this.violations.push("the sink got a different tenant or event set");
        }
      }),
      // Reaches the slot cap: a run of events while the sink stays pending.
      action("fill", { count: Gen.int(MAX - 1, MAX + 3) }, async ({ count }) => {
        this.mode = "pending"; this.broken = false;
        for (let k = 0; k < count; k++) {
          const held = this.pending.length;
          const callsBefore = this.calls.length;
          this.offered++;
          try { this.emitter.emit(this.event("tenant-a", false)); } catch (err) { this.violations.push(`emit threw ${String(err)}`); }
          await this.flush();
          if (held >= MAX) {
            this.expectedDropped++;
            if (this.calls.length !== callsBefore) this.violations.push(`an event was sent with ${held} calls pending`);
          } else if (this.calls.length !== callsBefore + 1) this.violations.push(`a readable event with ${held} pending was not sent`);
        }
      }),
      action("settle", { which: Gen.int(0, 5), how: Gen.choice(["ok", "notOk", "reject"] as const) }, async ({ which, how }) => {
        const p = this.pending.splice(which % Math.max(1, this.pending.length), 1)[0];
        if (!p) return;
        p.settle(how);
        await this.flush();
      }),
      action("wait", {}, async () => { await new Promise((r) => setTimeout(r, BUDGET + 12)); }),
    ];
  }

  async check(c: C) {
    // Drain: settle everything still pending, let any timers fire, then a fresh event must be sent (no slot leaked).
    await new Promise((r) => setTimeout(r, BUDGET + 12));
    for (const p of this.pending.splice(0)) p.settle("ok");
    await this.flush();
    this.mode = "ok"; this.broken = false;
    const before = this.calls.length;
    this.offered++;
    this.emitter.emit(this.event("tenant-a", false));
    await this.flush();
    if (this.calls.length !== before + 1) this.violations.push("a slot leaked: a fresh event was not sent after every call settled");
    await new Promise((r) => setTimeout(r, BUDGET + 12));

    if (this.maxInFlight > MAX) this.violations.push(`${this.maxInFlight} sink calls in flight`);
    const tally: Record<string, number> = {};
    for (const a of this.counts) {
      const keys = Object.keys(a ?? {});
      if (keys.length !== 1 || keys[0] !== "outcome" || !OUTCOMES.includes(a?.outcome ?? "")) this.violations.push(`counter attributes ${JSON.stringify(a)}`);
      tally[a?.outcome ?? "?"] = (tally[a?.outcome ?? "?"] ?? 0) + 1;
    }
    const total = Object.values(tally).reduce((x, y) => x + y, 0);
    if (total !== this.offered) this.violations.push(`${this.offered} events offered but ${total} counted (${JSON.stringify(tally)})`);
    if ((tally.dropped ?? 0) !== this.expectedDropped) this.violations.push(`dropped counted ${tally.dropped ?? 0}, model says ${this.expectedDropped}`);
    if ((tally.failed ?? 0) < this.expectedUnreadable) this.violations.push(`unreadable events counted failed ${tally.failed ?? 0} < ${this.expectedUnreadable}`);
    if ((tally.sent ?? 0) + (tally.failed ?? 0) + (tally.timeout ?? 0) !== this.calls.length + this.expectedUnreadable) this.violations.push("sent+failed+timeout does not match sink calls plus unreadable events");

    const perOutcome: Record<string, number> = {};
    const windows = 1 + Math.floor((Date.now() - this.startedAt) / AUDIT_WARN_WINDOW_MS);
    for (const w of this.warns) {
      const o = String(w.outcome);
      perOutcome[o] = (perOutcome[o] ?? 0) + 1;
      if (JSON.stringify(w).includes("PLANTED")) this.violations.push(`a warn line carried an error message: ${JSON.stringify(w)}`);
      for (const k of Object.keys(w)) if (!["outcome", "tenantId", "suppressed", "error"].includes(k)) this.violations.push(`warn field ${k}`);
    }
    for (const [o, count] of Object.entries(perOutcome)) if (count > windows) this.violations.push(`${count} warn lines for ${o} in ${windows} window(s)`);
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditEmitterBoundsLaw());
