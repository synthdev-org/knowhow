// lexlegis law (high level, time): the host's periodic call into the audit plugin (docs/tenant-guides/audit-export.md: "about every 15 seconds,
// never overlapping, with a 25 second timeout; the plugin owns no timers": a call that outlives the timeout is counted `timeout` but keeps the slot until it settles,
// or until the 250 second hard ceiling, when the host stops waiting for it: counted `reclaimed`, one warn line, the slot freed for the next boundary).
// The REAL startAuditTick runs on a fake clock. The plugin's tick answers at once, after a delay, throws synchronously, rejects, or never settles; the mode is
// chosen by an action and read when the tick starts. Other actions move the clock (also to a hair before and after each boundary), stop the scheduler, and
// start a second scheduler with no audit facet.
// Properties:
//  - a tick starts at every 15 s boundary after start where the previous call has SETTLED, and never at any other time: never two calls at once, however long one hangs;
//  - every boundary that finds a call outstanding is counted `skipped` (no log line), and one warn line is written per 60 s of that, naming the seconds outstanding;
//  - each started call is counted exactly once, as ok, failed or timeout, at the moment it settles or its 25 s are up, whichever is first, and a late settle is not counted again;
//  - a call still unsettled 250 s after it started is counted `reclaimed` once (on top of its `timeout`) with one warn line, and the next boundary starts a new call; a call that settles
//    before the 250 s is never reclaimed, and the late settle of a reclaimed call neither frees the slot of the call that replaced it nor is counted;
//  - every call that settles (however late, even after the timeout or the reclaim) records its real duration once on the duration histogram, and a call that never settles records none;
//  - a failing tick is logged at most once per 60 s (`outcome`, `elapsedMs`, and `suppressed`, the lines held back since the last one), never more lines than failures, and the first failure is always logged;
//  - the plugin is called with no arguments;
//  - after stop no new call starts, the timers of the scheduler are gone, and stop twice is harmless;
//  - with no audit facet nothing is scheduled at all and stopping it is harmless;
//  - a planted error message never reaches the log (error name only), and nothing thrown by the plugin escapes.
import { vi } from "vitest";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

import { AUDIT_TICK_HARD_CEILING_MS, AUDIT_TICK_INTERVAL_MS, AUDIT_TICK_TIMEOUT_MS, AUDIT_TICK_WARN_WINDOW_MS, startAuditTick } from "../apps/server/src/bootstrap/audit-tick.ts";

const RECLAIM_WARN = "audit: plugin tick abandoned after the hard ceiling";
type Mode = "ok" | "rejectLate" | "throwSync" | "rejectNow";
const MODES: Mode[] = ["ok", "ok", "rejectLate", "throwSync", "rejectNow"];
// Never a multiple of 15 s (except 0) and never exactly the 25 s timeout, so no settle ever ties with a boundary or the timeout.
// 260_001 settles after the 250 s ceiling: the late settle of an abandoned call.
const DURATIONS = [0, 1, 14_999, 24_999, 25_001, 40_001, 260_001, Infinity];
const ADVANCES = [1, 999, 5000, 14_999, 15_000, 15_001, 24_999, 25_001, 40_000, 60_000, 249_999, 250_001];

interface Call { start: number; settleAt: number; outcome: "ok" | "failed" }

class AuditTickLaw extends Law {
  mode: Mode = "ok";
  duration = 0;
  now = 0;
  stopped: number | undefined;
  stop: (() => void) | undefined;
  calls: Call[] = [];
  nextBoundary = AUDIT_TICK_INTERVAL_MS;
  slotFreeAt = -Infinity;
  lastWarnAt = -Infinity;
  skipped = 0;
  expectedWarns: number[] = [];
  warned: unknown[][] = [];
  actualCalls: Array<{ at: number; args: number }> = [];
  counted: string[] = [];
  seeded: string[] = [];
  logged: unknown[][] = [];
  loggedAt: number[] = [];
  durations: number[] = [];
  violations: string[] = [];
  restore: Array<() => void> = [];

  override runs() { return 80; }
  override maxActions() { return 14; }

  given() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    this.mode = "ok"; this.duration = 0; this.now = Date.now(); this.stopped = undefined; this.calls = []; this.actualCalls = []; this.counted = []; this.seeded = [];
    this.logged = []; this.loggedAt = []; this.durations = []; this.violations = []; this.skipped = 0; this.lastWarnAt = -Infinity; this.expectedWarns = []; this.warned = [];
    this.nextBoundary = this.now + AUDIT_TICK_INTERVAL_MS;
    this.slotFreeAt = -Infinity;
    const orig = console.error;
    console.error = (...a: unknown[]) => void (this.logged.push(a), this.loggedAt.push(Date.now()));
    const origWarn = console.warn;
    console.warn = (...a: unknown[]) => void this.warned.push(a);
    this.restore.push(() => { console.error = orig; console.warn = origWarn; });
    const meter = { createCounter: () => ({ add: (v: number, a?: Record<string, string>) => void (v > 0 ? this.counted : this.seeded).push(String(a?.outcome)) }), createHistogram: () => ({ record: (v: number) => void this.durations.push(v) }) };
    const self = this;
    // A plain function, so a call with arguments is visible.
    const tick = function (this: unknown, ...args: unknown[]): Promise<void> {
      const mode = self.mode;
      const d = self.duration;
      self.actualCalls.push({ at: Date.now(), args: args.length });
      const done = () => undefined;
      if (mode === "throwSync") { done(); throw new Error("PLANTED-SYNC"); }
      if (mode === "rejectNow") { done(); return Promise.reject(new Error("PLANTED-REJECT")); }
      if (d === Infinity) return new Promise<void>(() => undefined);
      if (d === 0) { done(); return mode === "rejectLate" ? Promise.reject(new Error("PLANTED-LATE")) : Promise.resolve(); }
      return new Promise<void>((resolve, reject) => setTimeout(() => { done(); if (mode === "rejectLate") reject(new Error("PLANTED-LATE")); else resolve(); }, d));
    };
    this.stop = startAuditTick(tick as never, meter as never);
  }
  afterRun() {
    this.stop?.();
    vi.clearAllTimers();
    vi.useRealTimers();
    for (const r of this.restore.splice(0)) r();
  }

  /** Runs the model forward to `target`: starts the calls the real scheduler must start. */
  private model(target: number) {
    while (this.nextBoundary <= target) {
      const b = this.nextBoundary;
      this.nextBoundary += AUDIT_TICK_INTERVAL_MS;
      if (this.stopped !== undefined && b > this.stopped) continue;
      if (b < this.slotFreeAt) {
        this.skipped += 1;
        if (b - this.lastWarnAt >= AUDIT_TICK_WARN_WINDOW_MS) {
          this.lastWarnAt = b;
          this.expectedWarns.push(Math.round((b - this.calls.at(-1)!.start) / 1000));
        }
        continue;
      }
      const settleAt = this.mode === "throwSync" || this.mode === "rejectNow" ? b : b + this.duration;
      this.calls.push({ start: b, settleAt, outcome: this.mode === "ok" ? "ok" : "failed" });
      // The host stops waiting after the hard ceiling: a call that has not settled by then gives the slot up.
      this.slotFreeAt = Math.min(settleAt, b + AUDIT_TICK_HARD_CEILING_MS);
    }
    this.now = target;
  }

  private expectedCounts(at: number): string[] {
    const out: string[] = [];
    for (const c of this.calls) {
      const timeoutAt = c.start + AUDIT_TICK_TIMEOUT_MS;
      if (c.settleAt <= at && c.settleAt < timeoutAt) out.push(c.outcome);
      else if (timeoutAt <= at) out.push("timeout");
      if (c.settleAt > c.start + AUDIT_TICK_HARD_CEILING_MS && c.start + AUDIT_TICK_HARD_CEILING_MS <= at) out.push("reclaimed");
    }
    for (let i = 0; i < this.skipped; i++) out.push("skipped");
    return out.sort();
  }

  actions() {
    // Two names for the same move, so the clock moves in about half of the actions.
    const advance = action("advance", { ms: Gen.choice(ADVANCES) }, async ({ ms }) => this.moveClock(ms));
    const advanceAgain = action("advance again", { ms: Gen.choice(ADVANCES) }, async ({ ms }) => this.moveClock(ms));
    const plugin = action("plugin", { mode: Gen.choice(MODES), duration: Gen.choice(DURATIONS) }, ({ mode, duration }) => { this.mode = mode; this.duration = duration; });
    // A plugin that wedges (never settles, or settles after the ceiling), then the clock runs through the 250 s ceiling and the boundary after it.
    const wedge = action("wedge", { duration: Gen.choice([Infinity, 260_001]) }, async ({ duration }) => {
      this.mode = "ok";
      this.duration = duration;
      await this.moveClock(AUDIT_TICK_INTERVAL_MS);
      await this.moveClock(AUDIT_TICK_HARD_CEILING_MS + 1);
      await this.moveClock(AUDIT_TICK_INTERVAL_MS);
    });
    const stop = action("stop", {}, () => {
      if (this.stopped === undefined) this.stopped = this.now;
      this.stop?.();
      this.stop?.();
    });
    // A scheduler with no audit facet creates no timer and its stop is harmless.
    const absent = action("absent", {}, () => {
      const timers = vi.getTimerCount();
      const stopAbsent = startAuditTick(undefined, { createCounter: () => { throw new Error("no counter without a facet"); } } as never);
      if (vi.getTimerCount() !== timers) this.violations.push("a scheduler with no facet created a timer");
      stopAbsent();
      stopAbsent();
    });
    return [advance, advanceAgain, plugin, wedge, stop, absent];
  }

  private async moveClock(ms: number) {
    this.model(this.now + ms);
    await vi.advanceTimersByTimeAsync(ms);
    this.compare(`after advancing ${ms} ms to ${this.now}`);
  }

  private compare(label: string) {
    const want = this.expectedCounts(this.now);
    const have = [...this.counted].sort();
    if (JSON.stringify(want) !== JSON.stringify(have)) this.violations.push(`${label}: counted ${JSON.stringify(have)}, model says ${JSON.stringify(want)}`);
    const warns = this.warned.filter((w) => w[0] === "audit: plugin tick still outstanding").map((w) => (w[1] as { outstandingSeconds: number }).outstandingSeconds);
    const reclaimWarns = this.warned.filter((w) => w[0] === RECLAIM_WARN).length;
    const reclaimed = this.counted.filter((o) => o === "reclaimed").length;
    if (reclaimWarns !== reclaimed) this.violations.push(`${label}: ${reclaimWarns} reclaim warn lines for ${reclaimed} reclaimed calls`);
    if (JSON.stringify(warns) !== JSON.stringify(this.expectedWarns)) this.violations.push(`${label}: warned ${JSON.stringify(warns)}, model says ${JSON.stringify(this.expectedWarns)}`);
    const wantDurations = this.calls.filter((k) => k.settleAt <= this.now).map((k) => (k.settleAt - k.start) / 1000).sort((a, b) => a - b);
    const haveDurations = [...this.durations].sort((a, b) => a - b);
    if (JSON.stringify(wantDurations) !== JSON.stringify(haveDurations)) this.violations.push(`${label}: durations ${JSON.stringify(haveDurations)}, model says ${JSON.stringify(wantDurations)}`);
    if (this.actualCalls.length !== this.calls.length) this.violations.push(`${label}: ${this.actualCalls.length} plugin calls, model says ${this.calls.length}`);
    else this.actualCalls.forEach((c, i) => { if (c.at !== this.calls[i]!.start) this.violations.push(`${label}: call ${i} started at ${c.at}, model says ${this.calls[i]!.start}`); });
  }

  check(c: C) {
    if (this.seeded.length > 0 && JSON.stringify(this.seeded) !== JSON.stringify(["ok", "failed", "timeout", "skipped", "reclaimed"])) this.violations.push(`counter seeded as ${JSON.stringify(this.seeded)}`);
    for (const call of this.actualCalls) if (call.args !== 0) this.violations.push(`the plugin was called with ${call.args} argument(s)`);
    for (const o of this.counted) if (!["ok", "failed", "timeout", "skipped", "reclaimed"].includes(o)) this.violations.push(`outcome ${o}`);
    const text = JSON.stringify(this.logged);
    if (text.includes("PLANTED")) this.violations.push("an error message reached the log");
    for (const line of this.logged) if (line[0] !== "audit: tick failed") this.violations.push(`unexpected log line ${String(line[0])}`);
    for (const line of this.warned) if ((line[0] !== "audit: plugin tick still outstanding" && line[0] !== RECLAIM_WARN) || JSON.stringify(line).includes("PLANTED")) this.violations.push(`unexpected warn line ${String(line[0])}`);
    const failures = this.counted.filter((o) => o === "failed" || o === "timeout").length;
    const fields = this.logged.map((l) => l[1] as { outcome?: string; elapsedMs?: number; suppressed?: number });
    const held = fields.reduce((n, f) => n + (f.suppressed ?? 0), 0);
    if (fields.length + held > failures) this.violations.push(`${fields.length} log lines holding back ${held} for ${failures} failed or timed-out ticks`);
    if (failures > 0 && fields.length === 0) this.violations.push("failures were counted but none was logged");
    if (fields.length > 0 && fields[0]!.suppressed !== 0) this.violations.push("the first failure line held lines back");
    for (const f of fields) if ((f.outcome !== "failed" && f.outcome !== "timeout") || typeof f.elapsedMs !== "number" || typeof f.suppressed !== "number") this.violations.push(`a failure line lacks outcome, elapsedMs or suppressed: ${JSON.stringify(f)}`);
    for (let i = 1; i < this.loggedAt.length; i++) if (this.loggedAt[i]! - this.loggedAt[i - 1]! < AUDIT_TICK_WARN_WINDOW_MS) this.violations.push("two failure lines less than the warn window apart");
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditTickLaw());
