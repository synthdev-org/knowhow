// Shared per-tenant Tier 1 license gate for all eight SsoProvider-backed use
// cases (configure/update/disable/getConfig/completeLogin/linkProvisionedUser,
// `Login`'s own `isSsoEnforced` call, and `ResolveLoginMethod`'s own
// `resolveLoginMethod` call — plan-knowhow-phase-3.md Phase 4, ADR 0009 Gate 2
// "managed"). `isSsoEnforced` and `resolveLoginMethod` were both, at
// different points, excluded here on the same mistaken premise: "fails
// closed when the port itself is absent/broken" already covers "fails closed
// when THIS tenant's managed license has lapsed while the port is present
// and healthy" — it doesn't, since in managed mode the real provider is
// always wired process-wide (ADR 0009 "Gate 2 managed"), so an ungated call
// would answer truthfully from a lapsed-license tenant's own `oidc_config`
// row, exactly the gap ADR 0009's "the seven OIDC use cases" text and PL5's
// Acceptance criterion both require closed for every call site. Both are now
// corrected: `Login` calls this gate using `outcome.user.tenantId` (see
// login.ts's own header comment); `ResolveLoginMethod` calls it using the
// `tenantId` `ResolveSsoLoginMethodResult`'s `sso` branch now carries back
// (spec-tier1-sso-extraction-port.md, Amended 2026-09-09 — a port-contract
// change was required here since the raw email-first input carries no
// tenant; see resolve-login-method.ts's own header comment).
//
// Extracted (rather than duplicated five times across configure-oidc.ts/
// update-oidc-config.ts/disable-oidc.ts/get-oidc-config.ts/
// complete-oidc-login.ts) after this exact `getStatus` -> decideLicenseGateOutcome
// -> disabled/error-denies shape was about to be hand-copied into every one
// of them — the same "one shared source of truth for the STATE branch"
// reasoning `decideLicenseGateOutcome` itself was extracted for
// (packages/licensing/src/domain/decide-license-gate.ts's own header
// comment), one level up. Mirrors `accounts/adapters/http/
// llm-usage-handlers.ts`'s `checkLicenseGate` (the Tier 2 gate ADR 0009's own
// "Decision" section names as the pattern to reuse) as closely as this
// layer's shape allows — the meaningful difference is this helper returns a
// plain boolean rather than writing an HTTP response, since these call sites
// sit several layers below any transport and each already has its own typed
// "unavailable"-equivalent failure to map a `false` onto.

import { decideLicenseGateOutcome, type LicenseStatusProvider } from "@knowhow/licensing";

export interface SsoLicenseGateDeps {
  /** Present ONLY in managed mode (main.ts's own Gate 2 "managed" branch —
   *  see that file's header comment). `undefined`:
   *  - in self-hosted mode, where Gate 2 already decided activation ONCE at
   *    boot (ADR 0009 "Gate 2" — self-hosted's license is deployment-wide,
   *    not per-tenant, so a second per-call check here would be redundant,
   *    not wrong, but main.ts only ever wires this field in the one case
   *    it's load-bearing);
   *  - whenever `NoOpSsoProvider` is wired instead of the real adapter
   *    (`TIER1_PLUGIN_ENABLED=false`, the module absent, or a self-hosted
   *    boot-time decline) — `NoOpSsoProvider`'s own methods already fail
   *    closed unconditionally, so gating in front of it would only ever
   *    reach the identical "unavailable" answer by a longer path. */
  licenseStatusProvider?: Pick<LicenseStatusProvider, "getStatus">;
  /** `tier1_sso_license_gate_denied_total` (no `tenant_id` label —
   *  cardinality; ADR 0009 Observability) — incremented on every denial this
   *  helper produces. Optional so call sites/tests that don't care about
   *  metrics stay terse, the same convention every other optional metrics
   *  field in this package already follows (e.g. `CompleteOidcLoginDeps.metrics`). */
  licenseGateDeniedCounter?: { add: (value: number) => void };
}

/**
 * `true` — delegate to the real `SsoProvider` as normal (or, when
 * `deps.licenseStatusProvider` is `undefined`, this is a no-op gate: always
 * `true`, self-hosted mode's own architecture per Gate 2 above). `false` —
 * deny; the caller must map this onto its own typed "unavailable"-equivalent
 * result WITHOUT ever calling the real `ssoProvider` method it was about to.
 * Never throws — a caught `getStatus` failure is folded into
 * `decideLicenseGateOutcome`'s own `{ok:false}` branch, exactly as
 * `checkLicenseGate` in llm-usage-handlers.ts already does for the Tier 2
 * gate this mirrors (architecture rule 12 — port calls handled like remote
 * calls).
 */
export async function isSsoLicenseGateOpen(deps: SsoLicenseGateDeps, tenantId: string, method: string): Promise<boolean> {
  if (!deps.licenseStatusProvider) {
    return true;
  }

  let outcome;
  try {
    const status = await deps.licenseStatusProvider.getStatus(tenantId);
    outcome = decideLicenseGateOutcome({ ok: true, status });
  } catch (error) {
    // eslint-disable-next-line no-console -- structured, operator-actionable signal, same
    // pattern accounts/adapters/http/llm-usage-handlers.ts's checkLicenseGate already uses.
    console.warn("accounts: licenseStatusProvider.getStatus threw; denying SsoProvider call", { tenantId, method, error });
    outcome = decideLicenseGateOutcome({ ok: false });
  }

  if (outcome.kind === "disabled" || outcome.kind === "error") {
    deps.licenseGateDeniedCounter?.add(1);
    return false;
  }
  return true;
}
