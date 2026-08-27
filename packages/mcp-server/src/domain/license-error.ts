// The LICENSING axis (spec-mcp-server.md "Licensing"; spec-licensing.md §8.3) —
// modeled directly on domain/auth-error.ts's `McpAuthError`: a typed error carrying
// the transport status this failure maps to, thrown before any `search/app` call.
// A DIFFERENT axis from both `McpAuthError` (identity) and `errors.ts`'s
// `McpToolError` (per-tool NOT_FOUND/AMBIGUOUS_REFERENCE/INVALID_ARGUMENT) — this
// is a request-edge product-entitlement gate, checked once per request, never
// per-tool-call.
import type { NotValidReason } from "@knowhow/licensing";

/** The two refusal-shaped decisions `fromDecision` accepts — declared locally
 * (mirrors `auth-error.ts`'s own reason union) rather than imported from
 * `../adapters/http/license-gate.js`, which would invert architecture rule 2
 * ("infrastructure depends on domain, never the reverse"). Structurally
 * compatible with `LicenseGateDecision`'s same two variants, so the adapter
 * can pass its own decision value here without either file importing the
 * other's types. */
type LicenseRefusalDecision = { kind: "refuse_license_invalid"; reason: NotValidReason } | { kind: "refuse_error" };

export class McpLicenseError extends Error {
  constructor(
    readonly reason: NotValidReason | "license_check_failed",
  ) {
    super(`mcp-server license gate refused request: ${reason}`);
    this.name = "McpLicenseError";
  }

  /**
   * `refuse_license_invalid` (a confirmed `disabled` status) maps to 402 Payment
   * Required — the closest standard status for "the request is otherwise valid but
   * the account's entitlement has lapsed" (JUDGMENT CALL — spec-mcp-server.md names
   * the `LICENSE_INVALID` error_code but not an HTTP status; see this stage's final
   * report). `refuse_error` (the `LicenseStatusProvider` call itself threw — a
   * licensing-backend failure, not a confirmed entitlement state) maps to 503
   * Service Unavailable instead, so a transient licensing outage is distinguishable
   * from a confirmed disabled license by callers watching status codes.
   */
  get httpStatus(): 402 | 503 {
    return this.reason === "license_check_failed" ? 503 : 402;
  }

  static fromDecision(decision: LicenseRefusalDecision): McpLicenseError {
    return new McpLicenseError(decision.kind === "refuse_error" ? "license_check_failed" : decision.reason);
  }
}
