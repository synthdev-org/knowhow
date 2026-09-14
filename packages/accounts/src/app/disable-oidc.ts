// accounts/app's thin authorize-then-delegate wrapper for disabling a
// tenant's OIDC configuration (spec-sso.md R6, R13). Same authorize-then-
// delegate SHAPE as disable-webhook-container.ts, but now delegates one
// level further out than before: to the injected SsoProvider port
// (`@knowhow/tier1-ports`) rather than directly to `OidcConfigRepository`
// (plan-knowhow-phase-3.md Phase 2 — "Introduce the SsoProvider port with
// zero behavior change"). This phase's real backing implementation is still
// `InRepoSsoProvider` (accounts/adapters/in-repo-sso-provider.ts), wired in
// by main.ts — this use case only declares the dependency, it never
// constructs it (architecture rule 5). External callers of `execute` see
// the identical `Promise<void>` contract and the identical
// `ForbiddenError`/`OidcConfigNotFoundError` throws as before this refactor.

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { OidcConfigNotFoundError } from "../domain/errors.js";
import type { Role } from "../domain/role.js";
import { isSsoLicenseGateOpen, type SsoLicenseGateDeps } from "./sso-provider-license-gate.js";

import type { SsoDisableResult, SsoProvider } from "@knowhow/tier1-ports";
import { withTimeout } from "@knowhow/timeouts";

import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS } from "./sso-provider-timeout.js";
import { warnSsoProviderFailure } from "./sso-provider-call-warn.js";

export interface DisableOidcDeps extends SsoLicenseGateDeps {
  ssoProvider: Pick<SsoProvider, "disable">;
}

export interface DisableOidcInput {
  actingRole: Role;
  tenantId: string;
}

// Thrown when `SsoProvider.disable` resolves to its typed `"unavailable"` reason — including
// when the call itself times out (spec-tier1-sso-extraction-port.md Design principle 5: "every
// SsoProvider method resolves to a typed outcome — none of them throw"; architecture rule 12:
// "port calls must be handled like remote calls"). A `TimeoutError` from `@knowhow/timeouts` is
// caught and mapped to this error rather than ever propagating past this use case's boundary as
// an unhandled rejection. Shared across every SsoProvider-backed use case in this package — see
// sso-provider-unavailable-error.ts, re-exported here for this file's own test import.
import { SsoProviderUnavailableError } from "./sso-provider-unavailable-error.js";
export { SsoProviderUnavailableError };

export class DisableOidc {
  constructor(private readonly deps: DisableOidcDeps) {}

  async execute(input: DisableOidcInput): Promise<void> {
    // CASL check first, unchanged — SsoProvider carries no authorization of
    // its own (spec-tier1-sso-extraction-port.md Design principle 3).
    assertCan(defineAbilityFor(input.actingRole), "manage", "OidcConfig");

    // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — see
    // configure-oidc.ts's identical gate for the full rationale.
    if (!(await isSsoLicenseGateOpen(this.deps, input.tenantId, "disable"))) {
      throw new SsoProviderUnavailableError(input.tenantId);
    }

    const result = await this.callSsoProviderDisable(input.tenantId);

    if (result.ok) {
      return;
    }
    if (result.reason === "not_found") {
      throw new OidcConfigNotFoundError(input.tenantId);
    }
    throw new SsoProviderUnavailableError(input.tenantId, undefined, result.detail);
  }

  /**
   * Races `ssoProvider.disable` against `DEFAULT_SSO_PROVIDER_TIMEOUT_MS`
   * and normalizes every failure mode — a rejected/throwing call as much as
   * an actual timeout — onto the port's own typed `"unavailable"` shape, so
   * `execute` above never has to distinguish "the plugin timed out" from
   * "the plugin misbehaved". A real timeout additionally emits the
   * structured warn log this phase's own observability bullet requires,
   * independent of any later phase's metrics.
   */
  private async callSsoProviderDisable(tenantId: string): Promise<SsoDisableResult> {
    try {
      return await withTimeout(this.deps.ssoProvider.disable(tenantId), DEFAULT_SSO_PROVIDER_TIMEOUT_MS, "SsoProvider.disable");
    } catch (err) {
      warnSsoProviderFailure("disable", tenantId, err);
      return { ok: false, reason: "unavailable", detail: err instanceof Error ? err.message : String(err) };
    }
  }
}
