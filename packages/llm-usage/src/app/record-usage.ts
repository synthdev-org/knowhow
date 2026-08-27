// App use case (docs/plans/plan-phase-1.md "2. llm-usage/" — "RecordUsage").
//
// Required `tenantID` (never inferred/defaulted, same convention every other
// tenant-scoped use case in this system follows), resolved through
// `TenantResolver` BEFORE ever calling the write port — this rejects a
// suspended/offboarding/unknown tenant without ever reaching the adapter.
//
// JUDGMENT CALL on cost computation: spec-llm-observability.md's prose says
// cost is "computed at write time, inside RecordUsage" (its "Data model"
// section) and plan-phase-1.md's paraphrase repeats "computes cost via
// PricingLookup". Taken completely literally that would put a Postgres
// query (llm_pricing) inside this app-layer class — which architecture rule
// 2 ("domain logic must not import infrastructure") forbids: RecordUsage may
// only depend on ports (TenantResolver, UsageRecorder), never on `pg`/a pool
// directly, and rule 5 ("wire dependencies at the edge") means this class
// must not construct or reach into any DB connection itself. The frozen
// `UsageRecorder.record(entry: UsageEntry)` signature also carries no
// `costUsd` field for RecordUsage to fill in and pass down. Resolution:
// pricing lookup + cost computation is implemented in the Postgres adapter
// (`adapters/postgres/pg-usage-recorder.ts`), which already holds the only
// DB access to `llm_pricing`, reusing the pure `domain/pricing.ts` functions
// for the actual selection/computation logic (kept unit-testable without a
// DB). RecordUsage itself only orchestrates tenant validation + delegation.
// This keeps the frozen port shape intact and respects the hexagonal
// boundary, which per this plan's own precedence chain wins over a literal
// reading of the spec's prose.
//
// A RecordUsage/record failure itself must NOT be swallowed here — it
// throws normally. `llm-provider/`'s InstrumentedChatModel (next stage) is
// what catches and logs it, per spec-llm-observability.md's failure-handling
// contract; this module must not get that backwards.

import type { TenantResolver } from "@knowhow/tenancy";

import type { UsageEntry, UsageRecorder } from "../domain/usage-recorder.js";
import { assertTenantUsable } from "./tenant-usability.js";

/** Everything `UsageEntry` needs except `tenantId`, which this use case
 * injects itself from the required, separately-validated `tenantID`
 * parameter — callers never set it directly (mirrors how `LlmCallContext`
 * is threaded elsewhere: tenant identity is a use-case parameter, not a
 * field the caller fills in on the DTO). */
export type RecordUsageInput = Omit<UsageEntry, "tenantId">;

export class RecordUsage {
  constructor(
    private readonly tenantResolver: TenantResolver,
    private readonly usageRecorder: UsageRecorder,
  ) {}

  async execute(tenantID: string, input: RecordUsageInput): Promise<void> {
    await assertTenantUsable(this.tenantResolver, tenantID, "record llm usage");

    await this.usageRecorder.record({ ...input, tenantId: tenantID });
  }
}
