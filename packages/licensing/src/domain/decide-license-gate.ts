// The shared valid/warning/disabled/error branch (spec-licensing.md §8.3's
// four-branch design). Both mcp-server/adapters/http/license-gate.ts and
// wiki/adapters/http/license-gate.ts used to hand-roll this identical switch
// independently — real duplication, since both already depend on this
// package's barrel. This function is the one shared source of truth for the
// STATE branch; each transport still maps the resulting `LicenseGateOutcome`
// onto its own decision/HTTP-status vocabulary (LICENSE_INVALID vs
// refuse_static_page, its own status codes for the `error` case, etc.) —
// those mappings are deliberately transport-specific (mcp-server wants API
// callers to distinguish a transient outage from a confirmed-disabled
// license; wiki deliberately fails closed with the same static page/status
// as `disabled`) and stay un-shared.

import type { LicenseStatus, NotValidReason } from "./license-status.js";

export type LicenseGateOutcome =
  | { kind: "valid" }
  | { kind: "warning"; reason: NotValidReason; disablesAt: Date }
  | { kind: "disabled"; reason: NotValidReason }
  | { kind: "error" };

/**
 * `result.ok: false` represents the `LicenseStatusProvider.getStatus` call
 * itself having thrown (a caught port failure) — treated as its own `error`
 * kind, distinct from a confirmed `disabled` status, so each caller can
 * decide how to log/map it (architecture rule 12).
 */
export function decideLicenseGateOutcome(result: { ok: true; status: LicenseStatus } | { ok: false }): LicenseGateOutcome {
  if (!result.ok) {
    return { kind: "error" };
  }

  const { status } = result;
  switch (status.state) {
    case "valid":
      return { kind: "valid" };
    case "warning":
      return { kind: "warning", reason: status.reason, disablesAt: status.disablesAt };
    case "disabled":
      return { kind: "disabled", reason: status.reason };
    default: {
      const exhaustive: never = status;
      throw new Error(`decideLicenseGateOutcome: unreachable license status state ${JSON.stringify(exhaustive)}`);
    }
  }
}
