// lexlegis law (high level): the host's fail-closed wrapper around the plugin's audit management port (docs/tenant-guides/audit-export.md).
// The REAL guardAuditAdmin (budget 15 ms, 80 ms for testSiem) wraps a model port whose every method may answer, throw, reject, hang, answer slowly (35 ms), reject only after every budget is up (120 ms), or be gone altogether (a facet that lost a method after boot);
// the meter may be broken.
// Properties:
//  - a guarded call never throws and always settles: the plugin's own answer when it answers in budget, else exactly { ok: false, reason: "unavailable" };
//  - arguments reach the plugin unchanged and with the plugin as `this`;
//  - the slow answer (35 ms) is accepted by testSiem (longer budget) and refused by every other method;
//  - a failure is counted once with exactly { method, outcome } where method is the closed method name and outcome is failed | timeout (`timeout` only when the host's own budget ran out: a plugin that rejects Error("timeout") is `failed`); an answer is not counted;
//  - the warn line names the method, the tenant and the error name, never the error message (a planted secret in a message never leaves);
//  - the guarded object has every method of the port;
//  - a late rejection after the budget, a missing method and a meter that throws change nothing: still the same closed answer, counted once.
import { vi } from "vitest";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { AuditAdminPort } from "@knowhow/tier1-ports";

import { guardAuditAdmin } from "../packages/accounts/src/app/audit-admin-guard.ts";

const METHODS = ["list", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"] as const;
type Name = (typeof METHODS)[number];
type Mode = "answer" | "throw" | "reject" | "rejectTimeoutText" | "hang" | "slow" | "lateReject" | "missing";
const MODES: Mode[] = ["answer", "throw", "reject", "rejectTimeoutText", "hang", "slow", "lateReject", "missing"];
const FIRST_ARG: Record<Name, unknown> = {
  list: { tenantId: "tenant-a", limit: 5 }, getSiem: "tenant-a", putSiem: { tenantId: "tenant-a", url: "https://x.test", hmacSecret: "PLANTED-HMAC-SECRET-0001", enabled: true },
  deleteSiem: "tenant-a", testSiem: "tenant-a", getRetention: "tenant-a", putRetention: { tenantId: "tenant-a", days: 90 }, status: "tenant-a",
};

class AuditAdminGuardLaw extends Law {
  mode: Mode = "answer";
  brokenMeter = false;
  seen: Array<{ name: string; args: unknown[]; self: unknown }> = [];
  counts: Array<{ v: number; a: Record<string, string> | undefined }> = [];
  warns: unknown[][] = [];
  violations: string[] = [];
  port!: AuditAdminPort;
  guarded!: AuditAdminPort;
  restore: Array<() => void> = [];

  override runs() { return 25; }
  override maxActions() { return 12; }

  given() {
    this.mode = "answer"; this.seen = []; this.counts = []; this.warns = []; this.violations = [];
    const self = this;
    const model: Record<string, unknown> = {};
    for (const name of METHODS) {
      model[name] = function (this: unknown, ...args: unknown[]) {
        self.seen.push({ name, args, self: this });
        switch (self.mode) {
          case "throw": throw new Error("PLANTED-MESSAGE-THROW");
          case "reject": return Promise.reject(new Error("PLANTED-MESSAGE-REJECT"));
          // The plugin itself fails with the word the host once used to recognise its own timeout: still `failed`, not `timeout`.
          case "rejectTimeoutText": return Promise.reject(new Error("timeout"));
          case "hang": return new Promise(() => undefined);
          case "slow": return new Promise((r) => setTimeout(() => r({ ok: true, from: name }), 35));
          // Rejects after every budget is up: the late rejection must be absorbed, not become an unhandled rejection.
          case "lateReject": return new Promise((_r, rej) => setTimeout(() => rej(new Error("PLANTED-LATE-REJECT")), 120));
          default: return Promise.resolve({ ok: true, from: name });
        }
      };
    }
    this.port = model as unknown as AuditAdminPort;
    this.guarded = guardAuditAdmin(this.port, { timeoutMs: 15, testTimeoutMs: 80, counter: { add: (v: number, a?: Record<string, string>) => { this.counts.push({ v, a }); if (this.brokenMeter) throw new Error("PLANTED-METER"); } } as never });
    // Fake timers: the slow (35 ms) and late (120 ms) plugin answers and the guard's budgets all run on the same fake clock, advanced by the action.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void this.warns.push(a);
    this.restore.push(() => { console.warn = orig; vi.clearAllTimers(); vi.useRealTimers(); });
  }
  afterRun() { for (const r of this.restore.splice(0)) r(); }

  actions() {
    return [
      action("call", { name: Gen.choice([...METHODS]), mode: Gen.choice(MODES), planted: Gen.int(0, 999), brokenMeter: Gen.bool() }, async ({ name, mode, planted, brokenMeter }) => {
        this.mode = mode;
        this.brokenMeter = brokenMeter;
        // A facet that lost a method after boot: the call fails closed like any other failure.
        const kept = (this.port as unknown as Record<string, unknown>)[name];
        if (mode === "missing") (this.port as unknown as Record<string, unknown>)[name] = undefined;
        const arg = FIRST_ARG[name];
        const countsBefore = this.counts.length;
        const warnsBefore = this.warns.length;
        const seenBefore = this.seen.length;
        let result: unknown;
        try {
          const pending = (this.guarded[name] as (...a: unknown[]) => Promise<unknown>)(arg, planted);
          await vi.advanceTimersByTimeAsync(200); // past every budget and the late rejection
          result = await pending;
        } catch (e) {
          this.violations.push(`${name}/${mode} threw ${String(e)}`);
          return;
        } finally {
          (this.port as unknown as Record<string, unknown>)[name] = kept;
        }
        const label = `${name}/${mode}`;
        const call = this.seen[seenBefore];
        if (mode === "missing") { if (this.seen.length !== seenBefore) this.violations.push(`${name}: a missing method was somehow called`); }
        else if (!call || call.name !== name || call.args[0] !== arg || call.args[1] !== planted || call.self !== this.port) this.violations.push(`${label}: arguments or this were altered`);
        const answers = mode === "answer" || (mode === "slow" && name === "testSiem");
        const added = this.counts.slice(countsBefore);
        if (answers) {
          if (JSON.stringify(result) !== JSON.stringify({ ok: true, from: name })) this.violations.push(`${label}: answer changed to ${JSON.stringify(result)}`);
          if (added.length !== 0 || this.warns.length !== warnsBefore) this.violations.push(`${label}: an answer was counted or warned`);
        } else {
          if (JSON.stringify(result) !== JSON.stringify({ ok: false, reason: "unavailable" })) this.violations.push(`${label}: not fail-closed: ${JSON.stringify(result)}`);
          const outcome = mode === "hang" || mode === "slow" || mode === "lateReject" ? "timeout" : "failed";
          if (added.length !== 1 || added[0]?.v !== 1 || JSON.stringify(added[0]?.a) !== JSON.stringify({ method: name, outcome })) this.violations.push(`${label}: counter ${JSON.stringify(added)}`);
          const line = this.warns[this.warns.length - 1];
          const fields = line?.[1] as Record<string, unknown> | undefined;
          if (this.warns.length !== warnsBefore + 1 || fields?.method !== name || fields?.tenantId !== "tenant-a" || fields?.outcome !== outcome) this.violations.push(`${label}: warn ${JSON.stringify(line)}`);
        }
      }),
    ];
  }

  check(c: C) {
    for (const name of METHODS) if (typeof this.guarded[name] !== "function") this.violations.push(`guard lacks ${name}`);
    const text = JSON.stringify([this.warns, this.counts]);
    if (text.includes("PLANTED")) this.violations.push("an error message or secret reached a log line or a metric");
    c.verify(this.violations.length === 0, this.violations.slice(0, 5).join("; "));
  }
}

lawTest(() => new AuditAdminGuardLaw());
