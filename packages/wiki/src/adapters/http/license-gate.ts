// wiki/adapters/http's own request-edge license gate (spec-wiki.md
// "Licensing", spec-licensing.md's four-branch design). The actual
// valid/warning/disabled/error branch is `@knowhow/licensing`'s shared
// `decideLicenseGateOutcome` — this file and mcp-server/'s equivalent used to
// hand-roll that switch independently, real duplication since both already
// depend on this package's barrel. This file only maps the shared outcome
// onto wiki's own decision vocabulary (`render`/`refuse_static_page`/...),
// which stays specific to this transport (e.g. wiki deliberately fails
// closed with the same static page for `refuse_error` as for a confirmed
// `disabled` status — see `refuse_error`'s own doc comment below).
//
// A pure decision function (rule-testing rule 1 — unit-tested in
// license-gate.test.ts) kept separate from the actual `getStatus()` I/O call
// and HTML rendering, both of which stay in wiki-http-server.ts — this file
// has zero framework/transport types, only `LicenseStatus`/`NotValidReason`.
import { decideLicenseGateOutcome, type LicenseStatus, type NotValidReason } from "@knowhow/licensing";

export type WikiLicenseGateDecision =
  | { kind: "render" }
  | { kind: "render_with_banner"; reason: NotValidReason; disablesAt: Date }
  | { kind: "refuse_static_page"; reason: NotValidReason }
  | { kind: "refuse_error" };

/**
 * `outcome.ok` mirrors whether the `LicenseStatusProvider.getStatus` call
 * itself succeeded (rule 12 — a cross-module port call must be handled like
 * a remote call: the caller catches the throw and passes `{ok: false}`
 * here, never lets it propagate as an unhandled 500 that looks the same as
 * every other internal error). A thrown `getStatus` gets the SAME
 * refusal-page treatment as `disabled`, per spec-licensing.md's own posture
 * that an unanswerable entitlement check is a worse outcome to serve
 * through than a temporarily-blocked read path — but is reported as its own
 * `refuse_error` kind so the caller can log it at error severity distinctly
 * from a genuine `disabled` state.
 */
export function decideWikiLicenseGate(outcome: { ok: true; status: LicenseStatus } | { ok: false }): WikiLicenseGateDecision {
  const result = decideLicenseGateOutcome(outcome);
  switch (result.kind) {
    case "valid":
      return { kind: "render" };
    case "warning":
      return { kind: "render_with_banner", reason: result.reason, disablesAt: result.disablesAt };
    case "disabled":
      return { kind: "refuse_static_page", reason: result.reason };
    case "error":
      return { kind: "refuse_error" };
  }
}
