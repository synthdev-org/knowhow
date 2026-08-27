// Narrow, purpose-built read use case (architecture rule 14). See
// get-usage-summary.ts's doc comment for the same-shape judgment call on
// tenant-usability validation applied here too.

import type { TenantResolver } from "@knowhow/tenancy";

import { assertValidUsageRange, type TotalCostResult, type UsageQuery, type UsageRangeOpts } from "../domain/usage-query.js";
import { assertTenantUsable } from "./tenant-usability.js";

export class GetTotalCost {
  constructor(
    private readonly tenantResolver: TenantResolver,
    private readonly usageQuery: UsageQuery,
  ) {}

  async execute(tenantID: string, opts: UsageRangeOpts): Promise<TotalCostResult> {
    assertValidUsageRange(opts);

    await assertTenantUsable(this.tenantResolver, tenantID, "read llm total cost");

    return this.usageQuery.totalCost(tenantID, opts);
  }
}
