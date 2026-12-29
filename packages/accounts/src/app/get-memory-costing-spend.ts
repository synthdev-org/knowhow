// Read-only spend readout for the observations job (plan-agent-memory.md Phase 4, P4-D5): this period's cost from the
// llm-usage ledger (observations call sites only, never a vendor price claim) plus the job's stored last-run fields.
import type { MemoryCostingAdmin } from "@knowhow/indexing";
import { periodStart as windowStart, REFLECT_CALL_SITES, summarizeObservationsSpend, type UsageSummaryOpts, type UsageSummaryRow } from "@knowhow/llm-usage";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface MemoryCostingSpend {
  period: "daily" | "monthly";
  periodStart: string;
  /** Sum of priced rows, USD. */
  spendUsd: number;
  /** true when any observations row has no price: spendUsd is then a lower bound, never shown as exact. */
  unpriced: boolean;
  inputTokens: number;
  outputTokens: number;
  callCount: number;
  lastRunAt: string | null;
  lastStopReason: string | null;
  lastRunNotesProcessed: number | null;
  /** Reflect's own spend (`memory_reflect` call site only), same period; separate from observations and wiki Ask. */
  reflect: { spendUsd: number; unpriced: boolean; inputTokens: number; outputTokens: number; callCount: number };
}

export interface GetMemoryCostingSpendInput {
  actingRole: Role;
  tenantId: string;
}

export class GetMemoryCostingSpend {
  constructor(
    private readonly deps: {
      memoryCostingAdmin: Pick<MemoryCostingAdmin, "get">;
      usageSummary: { execute(tenantId: string, opts: UsageSummaryOpts): Promise<UsageSummaryRow[]> };
      now?: () => Date;
      /** Called when a readout is a lower bound (a row has no price), so operators see limits that cannot be enforced in money. */
      onUnpriced?: () => void;
    },
  ) {}

  async execute(input: GetMemoryCostingSpendInput): Promise<MemoryCostingSpend> {
    assertCan(defineAbilityFor(input.actingRole), "read", "MemoryCosting");
    const view = await this.deps.memoryCostingAdmin.get(input.tenantId);
    const now = (this.deps.now ?? (() => new Date()))();
    const periodStart = windowStart(now, view.period).toISOString();
    const rows = await this.deps.usageSummary.execute(input.tenantId, { from: periodStart, to: now.toISOString(), groupBy: "call_site" });
    const obs = summarizeObservationsSpend(rows);
    const refl = summarizeObservationsSpend(rows, REFLECT_CALL_SITES);
    if (obs.unpriced || refl.unpriced) this.deps.onUnpriced?.();
    return {
      period: view.period,
      periodStart,
      spendUsd: obs.lowerBoundMicroUsd / 1_000_000,
      unpriced: obs.unpriced,
      inputTokens: obs.inputTokens,
      outputTokens: obs.outputTokens,
      callCount: obs.callCount,
      lastRunAt: view.lastRunAt,
      lastStopReason: view.lastStopReason,
      lastRunNotesProcessed: view.lastRunNotesProcessed,
      reflect: { spendUsd: refl.lowerBoundMicroUsd / 1_000_000, unpriced: refl.unpriced, inputTokens: refl.inputTokens, outputTokens: refl.outputTokens, callCount: refl.callCount },
    };
  }
}
