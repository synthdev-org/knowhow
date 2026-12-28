// lexlegis laws (plan-agent-memory.md Phase 4, low level LL4 + LL5), pure: real BudgetGuard / GuardedRunner over fakes.
//  LL4 period window: spend at or after the UTC period start counts, before it does not; compare is >=, a limit of 0 refuses.
//  LL5 concurrency: GuardedRunner(n) never has more than n calls in flight, a throwing call frees its slot (no deadlock),
//      the stop is sticky, and overshoot past the limit stays below n calls' cost (admitted calls all started under the limit).
import { BudgetGuard, GuardedRunner, type UsageSummaryRow } from "../packages/llm-usage/src/index.ts";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const MICRO = 1_000_000;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-27T10:30:00Z");

class WindowLaw extends Law {
  problems: string[] = [];
  given() {
    this.problems = [];
  }
  actions() {
    return [
      action("check", { daily: Gen.bool(), shift: Gen.int(0, 24 * 40), limit: Gen.int(0, 6), h1: Gen.int(0, 24 * 70), c1: Gen.int(0, 3), h2: Gen.int(0, 24 * 70), c2: Gen.int(0, 3), h3: Gen.int(0, 24 * 70), c3: Gen.int(0, 3) }, async (a) => {
        const now = NOW - a.shift * HOUR;
        const rows = [[a.h1, a.c1], [a.h2, a.c2], [a.h3, a.c3]].map(([h, c]) => ({ ts: now - h! * HOUR, usd: c! }));
        // Independent oracle for the UTC window start.
        const d = new Date(now);
        const start = a.daily ? Math.floor(now / 86_400_000) * 86_400_000 : Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
        const want = rows.filter((r) => r.ts >= start).reduce((s, r) => s + r.usd, 0);
        const usage = {
          summarize: async (_t: string, o: { from: string; to: string }): Promise<UsageSummaryRow[]> => {
            const inWin = rows.filter((r) => r.ts >= Date.parse(o.from) && r.ts <= Date.parse(o.to));
            return [{ groupKey: "observations_grouping", inputTokens: 0, outputTokens: 0, costUsd: inWin.reduce((s, r) => s + r.usd, 0), callCount: 1, errorCount: 0 }];
          },
        };
        const dec = await new BudgetGuard(usage, () => new Date(now)).checkBeforeCall({ tenantId: "t", limitMicroUsd: a.limit * MICRO, period: a.daily ? "daily" : "monthly", perRunTokenCap: null, runTokensSoFar: 0 });
        const expectStop = want * MICRO >= a.limit * MICRO; // limit 0 => always stop
        if ((dec.kind === "stop") !== expectStop) this.problems.push(`spend ${want} limit ${a.limit} ${a.daily ? "daily" : "monthly"}: got ${dec.kind}`);
      }),
    ];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

class ConcurrencyLaw extends Law {
  size = 1;
  spend = 0;
  inFlight = 0;
  maxInFlight = 0;
  limit = 5;
  maxCost = 0;
  stopped = false;
  startedAfterStop = 0;
  problems: string[] = [];
  runner = new GuardedRunner(1);
  guard = new BudgetGuard({ summarize: async () => [{ groupKey: "observations_belief", inputTokens: 0, outputTokens: 0, costUsd: this.spend, callCount: 1, errorCount: 0 }] }, () => new Date(NOW));

  given() {
    this.size = 1;
    this.spend = 0;
    this.inFlight = 0;
    this.maxInFlight = 0;
    this.limit = 5;
    this.maxCost = 0;
    this.stopped = false;
    this.startedAfterStop = 0;
    this.problems = [];
    this.runner = new GuardedRunner(1);
  }
  actions() {
    return [
      action("reset_runner", { n: Gen.int(1, 4), limit: Gen.int(0, 8) }, async ({ n, limit }) => {
        this.size = n;
        this.limit = limit;
        this.spend = 0;
        this.maxCost = 0;
        this.maxInFlight = 0;
        this.stopped = false;
        this.runner = new GuardedRunner(n);
      }),
      action("burst", { k: Gen.int(1, 8), c: Gen.int(1, 3), t0: Gen.bool(), t1: Gen.bool() }, async ({ k, c, t0, t1 }) => {
        this.maxCost = Math.max(this.maxCost, c);
        const calls = Array.from({ length: k }, (_, i) =>
          this.runner.run(
            () => this.guard.checkBeforeCall({ tenantId: "t", limitMicroUsd: this.limit * MICRO, period: "daily", perRunTokenCap: null, runTokensSoFar: 0 }),
            async () => {
              if (this.runner.stopReason) this.startedAfterStop++;
              this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight);
              try {
                for (let y = 0; y < 3; y++) await Promise.resolve();
                if ((i === 0 && t0) || (i === 1 && t1)) throw new Error("model failed");
                this.spend += c; // the ledger row lands when the call finishes
              } finally {
                this.inFlight--;
              }
            },
          ).catch(() => ({ ran: false as const, reason: "threw" as const })),
        );
        const results = await Promise.all(calls); // a leaked slot would hang here until the law times out
        const refused = results.find((r) => !r.ran && r.reason !== "threw");
        if (refused && !this.runner.stopReason) this.problems.push("a refusal did not make the stop sticky");
        if (this.runner.stopReason) this.stopped = true;
      }),
    ];
  }
  check(c: C) {
    c.verify(this.maxInFlight <= this.size, `in flight ${this.maxInFlight} exceeded the cap ${this.size}`);
    c.verify(this.startedAfterStop === 0, "a call started after the stop");
    c.verify(this.spend < this.limit + this.size * this.maxCost || this.maxCost === 0 || this.limit === 0 && this.spend === 0, `overshoot: spend ${this.spend} limit ${this.limit} n ${this.size}`);
    c.verify(this.problems.length === 0, this.problems.join(" | "));
  }
}

lawTest(() => new WindowLaw());
lawTest(() => new ConcurrencyLaw());
