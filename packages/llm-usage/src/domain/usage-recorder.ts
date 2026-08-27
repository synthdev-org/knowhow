// Freeze-#1 contract (docs/plans/plan-phase-1.md "2. llm-usage/"; canonical
// register: docs/plans/plan-seams.md). Owned here per architecture rule 3 —
// `llm-provider/`'s `InstrumentedChatModel` (the sole consumer, freeze
// schedule) depends on this interface, never on `llm-usage/`'s adapter or
// tables directly (architecture rule 7).

import type { CallSite } from "./call-site.js";
import type { TokenUsage } from "./token-usage.js";

/**
 * Driven port: `llm-usage/`'s adapters implement it, `llm-provider/`'s
 * `InstrumentedChatModel` (built in the next stage) is the only consumer.
 * A failure here must never propagate up and fail the generation call —
 * that is `InstrumentedChatModel`'s responsibility to catch, not this
 * module's (spec-llm-observability.md "Failure handling"). This interface
 * itself throws normally on failure; it does not swallow errors.
 */
export interface UsageRecorder {
  record(entry: UsageEntry): Promise<void>;
}

/**
 * Plain DTO (architecture rule 10). `tenantId` (lowercase `d`) — RESOLVED
 * spec erratum (plan-seams.md seam 6 / plan-phase-1.md seam-issue 6):
 * earlier drafts had capital-ID `tenantID` on this DTO field; now corrected
 * to match the tenantId-on-named-DTOs convention used everywhere else
 * (`LlmCallContext.tenantId`, `Principal.tenantId`, `queryContext.tenantId`).
 */
export interface UsageEntry {
  tenantId: string;
  provider: string;
  model: string;
  host: string;
  callSite: CallSite;
  /** Omitted fields default to zero, never null, at the recording adapter. */
  usage: TokenUsage;
  latencyMs: number;
  status: "success" | "error";
  errorType?: "timeout" | "rate_limited" | "malformed_json" | "provider_error";
}
