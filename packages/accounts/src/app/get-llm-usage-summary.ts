// accounts/app's thin authorize-then-delegate wrapper around llm-usage/app's
// GetUsageSummary (docs/specs/spec-llm-usage-dashboard.md Decision 2: "each
// assertCan(ability, 'read', 'LlmUsage') before delegating — no
// re-implementation of read logic in accounts/"). Mirrors
// get-connector-health.ts's exact shape
// (docs/plans/plan-llm-usage-dashboard.md WP2). No naming collision with
// llm-usage/'s own barrel (its own class is named `GetUsageSummary`), so
// this keeps the PRD's literal name (Assumption A3).

import type { GetUsageSummary, UsageSummaryOpts, UsageSummaryRow } from "@knowhow/llm-usage";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface GetLlmUsageSummaryDeps {
  getUsageSummary: Pick<GetUsageSummary, "execute">;
}

export interface GetLlmUsageSummaryInput extends UsageSummaryOpts {
  actingRole: Role;
  tenantId: string;
}

export class GetLlmUsageSummary {
  constructor(private readonly deps: GetLlmUsageSummaryDeps) {}

  async execute(input: GetLlmUsageSummaryInput): Promise<UsageSummaryRow[]> {
    assertCan(defineAbilityFor(input.actingRole), "read", "LlmUsage");
    return this.deps.getUsageSummary.execute(input.tenantId, { from: input.from, to: input.to, groupBy: input.groupBy });
  }
}
