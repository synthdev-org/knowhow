// The second request-edge gate (spec-mcp-server.md "Licensing"; spec-licensing.md
// §8.3's four-branch design), checked immediately after `identity/` resolves the
// `Principal` and before any `search/app` call. Deliberately a pure function with
// no I/O/transport types of its own — the actual `getStatus` call (real I/O) is
// made once by the caller (mcp-http-server.ts) and its outcome (a resolved
// `LicenseStatus` or a caught throw) is handed in here as plain data, matching this
// module's existing pattern of keeping branch logic unit-testable in isolation from
// the transport (see tool-registrations.ts's `toToolResult`/`firstUriVariable`).
//
// The actual valid/warning/disabled/error branch is `@knowhow/licensing`'s shared
// `decideLicenseGateOutcome` (both this file and wiki/adapters/http/license-gate.ts
// used to hand-roll that switch independently) — this file only maps the shared
// outcome onto mcp-server's own decision vocabulary (`serve`/`LICENSE_INVALID`/...),
// which stays specific to this transport.
import { decideLicenseGateOutcome, type LicenseStatus, type NotValidReason } from "@knowhow/licensing";

export type LicenseGateDecision =
  | { kind: "serve" }
  | { kind: "serve_with_warning"; reason: NotValidReason; disablesAt: Date }
  | { kind: "refuse_license_invalid"; reason: NotValidReason }
  | { kind: "refuse_error" };

/**
 * `ok: false` represents `getStatus` having thrown (a caught port failure, e.g.
 * `ManagedTenantSource`'s RLS-mismatch hard error or a stale-bound rethrow —
 * spec-licensing.md §8.3's fourth branch), treated the same as `disabled`: refuse,
 * logged distinctly by the CALLER at error severity, never silently served.
 */
export function decideLicenseGate(outcome: { ok: true; status: LicenseStatus } | { ok: false }): LicenseGateDecision {
  const result = decideLicenseGateOutcome(outcome);
  switch (result.kind) {
    case "valid":
      return { kind: "serve" };
    case "warning":
      return { kind: "serve_with_warning", reason: result.reason, disablesAt: result.disablesAt };
    case "disabled":
      return { kind: "refuse_license_invalid", reason: result.reason };
    case "error":
      return { kind: "refuse_error" };
  }
}
