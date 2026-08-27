// Narrow, purpose-built read use case (architecture rule 14), copying
// `get-usage-summary.ts`'s exact shape (docs/plans/plan-llm-usage-dashboard.md
// WP1: "following GetUsageSummary's exact shape"). Backs both the drill-down
// table and (via repeated cursor-following calls in accounts/app's
// `ExportLlmUsageCsv`, Decision 1) the CSV export — never a second port.
//
// The `limit > 50` rejection (Assumption A9) happens here, before the tenant
// is even resolved — a request that will be rejected regardless of tenant
// state shouldn't pay for a resolve, and this mirrors
// `accounts/domain/errors.ts#ValidationError`'s own "rejected before any
// port is touched" convention for pure input validation.

import type { TenantResolver } from "@knowhow/tenancy";

import {
  assertValidUsageRange,
  MAX_USAGE_ENTRIES_LIMIT,
  UsageEntriesLimitExceededError,
  type ListUsageEntriesOpts,
  type UsageEntryPage,
  type UsageQuery,
} from "../domain/usage-query.js";
import { assertTenantUsable } from "./tenant-usability.js";

export class ListUsageEntries {
  constructor(
    private readonly tenantResolver: TenantResolver,
    private readonly usageQuery: UsageQuery,
  ) {}

  async execute(tenantID: string, opts: ListUsageEntriesOpts): Promise<UsageEntryPage> {
    // `Number.isInteger` (code-review finding) — a finite-but-fractional
    // limit (e.g. 2.5) previously sailed through this guard and reached the
    // SQL `LIMIT` parameter uncaught, since Postgres's `LIMIT` clause
    // rejects a non-integer bound with a raw driver error `mapUseCaseError`
    // doesn't recognize, falling through to a generic 503 instead of the
    // intended 400.
    if (!Number.isInteger(opts.limit) || opts.limit > MAX_USAGE_ENTRIES_LIMIT || opts.limit < 1) {
      throw new UsageEntriesLimitExceededError(opts.limit);
    }
    assertValidUsageRange(opts);

    await assertTenantUsable(this.tenantResolver, tenantID, "list llm usage entries");

    return this.usageQuery.listEntries(tenantID, opts);
  }
}
