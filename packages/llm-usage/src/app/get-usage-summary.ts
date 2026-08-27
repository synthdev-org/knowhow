// Narrow, purpose-built read use case (architecture rule 14; same reasoning
// spec-indexing.md's ListDocumentRefs already applies). No consumer exists
// yet — exposed now so a future CLI/ops/wiki reader is addable without
// touching llm-usage/ (docs/plans/plan-phase-1.md "2. llm-usage/").
//
// JUDGMENT CALL: the plan/spec don't explicitly say this read path validates
// tenant usability the way `RecordUsage` does, but for defense-in-depth
// consistency with every other tenant-scoped use case in this system (and
// because a suspended/offboarding tenant should not be able to read reports
// either), this validates via `TenantResolver` before delegating to the
// `UsageQuery` port, exactly the same fail-fast shape as `RecordUsage`.

import type { TenantResolver } from "@knowhow/tenancy";

import { assertValidUsageRange, type UsageQuery, type UsageSummaryOpts, type UsageSummaryRow } from "../domain/usage-query.js";
import { assertTenantUsable } from "./tenant-usability.js";

export class GetUsageSummary {
  constructor(
    private readonly tenantResolver: TenantResolver,
    private readonly usageQuery: UsageQuery,
  ) {}

  async execute(tenantID: string, opts: UsageSummaryOpts): Promise<UsageSummaryRow[]> {
    assertValidUsageRange(opts);

    await assertTenantUsable(this.tenantResolver, tenantID, "read llm usage summary");

    return this.usageQuery.summarize(tenantID, opts);
  }
}
