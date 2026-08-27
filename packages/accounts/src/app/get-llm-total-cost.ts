// accounts/app's thin authorize-then-delegate wrapper around llm-usage/app's
// GetTotalCost (docs/specs/spec-llm-usage-dashboard.md Decision 2). Mirrors
// get-llm-usage-summary.ts's exact shape (docs/plans/plan-llm-usage-
// dashboard.md WP2). No naming collision with llm-usage/'s own barrel (its
// own class is named `GetTotalCost`), so this keeps the PRD's literal name
// (Assumption A3).

import type { GetTotalCost, TotalCostResult, UsageRangeOpts } from "@knowhow/llm-usage";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetLlmTotalCostDeps {
  getTotalCost: Pick<GetTotalCost, "execute">;
}

export interface GetLlmTotalCostInput extends UsageRangeOpts {
  actingRole: Role;
  tenantId: string;
}

export class GetLlmTotalCost {
  constructor(private readonly deps: GetLlmTotalCostDeps) {}

  async execute(input: GetLlmTotalCostInput): Promise<TotalCostResult> {
    assertCan(defineAbilityFor(input.actingRole), "read", "LlmUsage");
    return this.deps.getTotalCost.execute(input.tenantId, { from: input.from, to: input.to });
  }
}
