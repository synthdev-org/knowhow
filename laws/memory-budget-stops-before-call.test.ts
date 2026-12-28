// lexlegis law (plan-agent-memory.md Phase 4, high-level): a tenant spend limit, once reached, stops the job before the NEXT model call.
// Real BudgetGuard + GuardedRunner (concurrency 1, so the bound is exact: no overshoot from in-flight calls) over a fake spend
// reader (llm-usage's summarize) and a fake model. Oracle: no model call ever STARTS while ledger spend >= the limit in force at
// that moment; the limit may change between calls (a settings change applies to the next check); the first refusal records a
// reason and every later attempt in the run is refused too. The per-run token cap arm stops the same way.
import { BudgetGuard, GuardedRunner, type BudgetStopReason, type UsageSummaryRow } from "../packages/llm-usage/src/index.ts";
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";

const NOW = new Date("2026-12-27T10:00:00Z");
const MICRO = 1_000_000;

class BudgetStopsLaw extends Law {
  spend = 0; // micro-USD in the ledger
  limit: number | null = 0;
  cap: number | null = null;
  tokens = 0;
  callsAfterLimit = 0;
  callsAfterStop = 0;
  stop: BudgetStopReason | "already_stopped" | null = null;
  refusedWithoutReason = false;
  stops: BudgetStopReason[] = [];
  runner = new GuardedRunner(1);
  guard = new BudgetGuard({ summarize: async (): Promise<UsageSummaryRow[]> => [{ groupKey: "observations_grouping", inputTokens: 0, outputTokens: 0, costUsd: this.spend / MICRO, callCount: 1, errorCount: 0 }] }, () => NOW, { budgetStop: (_j, r) => void this.stops.push(r), budgetAlert: () => undefined, budgetCheck: () => undefined, budgetUnpricedOk: () => undefined, budgetCheckDuration: () => undefined });

  given() {
    this.spend = 0;
    this.limit = 5 * MICRO;
    this.cap = null;
    this.tokens = 0;
    this.callsAfterLimit = 0;
    this.callsAfterStop = 0;
    this.stop = null;
    this.refusedWithoutReason = false;
    this.stops = [];
    this.runner = new GuardedRunner(1);
  }

  actions() {
    return [
      // The panel changes the limit between calls (including to a lower value than current spend, or to none).
      action("set_limit", { v: Gen.int(0, 12) }, async ({ v }) => void (this.limit = v === 12 ? null : v * MICRO)),
      action("set_cap", { v: Gen.int(0, 6) }, async ({ v }) => void (this.cap = v === 0 ? null : v * 100)),
      action("call", { cost: Gen.int(0, 3), tok: Gen.int(1, 150) }, async ({ cost, tok }) => {
        const r = await this.runner.run(
          () => this.guard.checkBeforeCall({ tenantId: "t", limitMicroUsd: this.limit, period: "daily", perRunTokenCap: this.cap, runTokensSoFar: this.tokens }),
          async () => {
            if (this.stop !== null) this.callsAfterStop++;
            if (this.limit !== null && this.spend >= this.limit) this.callsAfterLimit++;
            if (this.cap !== null && this.tokens >= this.cap) this.callsAfterLimit++;
            this.spend += cost * MICRO;
            this.tokens += tok;
          },
        );
        if (!r.ran) {
          if (!r.reason) this.refusedWithoutReason = true;
          this.stop ??= r.reason;
        }
      }),
    ];
  }

  check(c: C) {
    c.verify(this.callsAfterLimit === 0, "a model call started after the limit or token cap was reached");
    c.verify(this.callsAfterStop === 0, "a model call started after the run was stopped");
    c.verify(!this.refusedWithoutReason, "a refusal carried no reason");
    c.verify(this.stop === null || this.stop === "already_stopped" || this.stops.includes(this.stop), "the stop reason was not recorded as a metric");
  }
}

lawTest(() => new BudgetStopsLaw());
