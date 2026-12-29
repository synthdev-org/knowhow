// accounts/app's thin authorize-then-delegate wrapper around llm-usage/app's
// ListUsageEntries (docs/specs/spec-llm-usage-dashboard.md Decision 2).
// Mirrors get-llm-usage-summary.ts's exact shape
// (docs/plans/plan-llm-usage-dashboard.md WP2). No naming collision with
// llm-usage/'s own barrel (its own class is named `ListUsageEntries`), so
// this keeps the PRD's literal name (Assumption A3). The `limit > 50`
// rejection (Assumption A9) already lives in llm-usage/app's
// `ListUsageEntries` itself (`UsageEntriesLimitExceededError`) — this
// wrapper does not re-implement or duplicate that check, only propagates
// whatever the port throws.

import type { ListUsageEntriesOpts, ListUsageEntries, UsageEntryPage } from "@knowhow/llm-usage";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { Role } from "../domain/role.js";

export interface ListLlmUsageEntriesDeps {
  listUsageEntries: Pick<ListUsageEntries, "execute">;
}

export interface ListLlmUsageEntriesInput extends ListUsageEntriesOpts {
  actingRole: Role;
  tenantId: string;
}

export class ListLlmUsageEntries {
  constructor(private readonly deps: ListLlmUsageEntriesDeps) {}

  async execute(input: ListLlmUsageEntriesInput): Promise<UsageEntryPage> {
    assertCan(defineAbilityFor(input.actingRole), "read", "LlmUsage");
    return await this.deps.listUsageEntries.execute(input.tenantId, {
      from: input.from,
      to: input.to,
      filters: input.filters,
      cursor: input.cursor,
      limit: input.limit,
    });
  }
}
