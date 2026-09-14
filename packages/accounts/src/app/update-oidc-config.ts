// accounts/app's authorize -> delegate use case for UPDATING a tenant's
// existing OIDC configuration (spec-sso.md R3/R4/R6/R11), refactored per
// plan-knowhow-phase-3.md Phase 2 ("Introduce the SsoProvider port with zero
// behavior change") onto the `SsoProvider` port
// (docs/specs/spec-tier1-sso-extraction-port.md) instead of calling
// `OidcConfigRepository`/`OidcClient`/`ClientSecretCipher` directly. Same
// authorize-then-delegate shape this use case's tests already exercised
// before this refactor — CASL's `assertCan` check runs first, unchanged
// (SsoProvider carries no authorization of its own, Design principle 3 of
// that spec) — just delegating one level further out, to the injected
// `SsoProvider`'s `update()` method. The R4 discovery-validation call and
// the R11 enforcement guard both now live inside whatever implementation
// backs `SsoProvider` (today, `InRepoSsoProvider`, performing the identical
// checks this file used to perform itself); this use case only maps the
// port's typed `Result` union back onto the exact same externally-observable
// contract (return value / thrown error shape) its callers saw before this
// refactor, per that plan phase's "zero behavior change" bar.
//
// Full-replacement update, same contract update-webhook-container.ts's own
// header comment documents for `WebhookContainerAdmin.update` ("this
// wrapper passes the caller's input straight through without merging
// against the current row"). `ssoEnforced` on the input stays OPTIONAL —
// omitted leaves the stored value unchanged.

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { OidcConfigNotFoundError, OidcDiscoveryError, SsoEnforcementNotAllowedError, isOidcDiscoveryFailureReason } from "../domain/errors.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { Role } from "../domain/role.js";
import { isSsoLicenseGateOpen, type SsoLicenseGateDeps } from "./sso-provider-license-gate.js";

import { withTimeout } from "@knowhow/timeouts";
import type { SsoConfigResult, SsoOidcConfig, SsoProvider, UpdateSsoOidcInput } from "@knowhow/tier1-ports";
import { warnSsoProviderFailure } from "./sso-provider-call-warn.js";

// Re-exported for this file's own test import — see sso-provider-timeout.ts
// for the shared budget every SsoProvider call site in this package uses.
import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS } from "./sso-provider-timeout.js";
export { DEFAULT_SSO_PROVIDER_TIMEOUT_MS };

// Thrown when `SsoProvider.update()` resolves to a failure this use case has no more specific
// pre-existing typed error for: a genuine `"unavailable"` result (the port's own fail-closed
// default — Design principle 6 of spec-tier1-sso-extraction-port.md), a bounded-timeout wrapper
// firing (see `DEFAULT_SSO_PROVIDER_TIMEOUT_MS` above — collapsed to the same shape a caller
// cannot distinguish a slow plugin from an absent one), or any other reason `update()` should
// never legitimately return (e.g. `"already_exists"`, which is `ConfigureOidc`'s failure mode,
// not this one's). Shared across every SsoProvider-backed use case in this package — see
// sso-provider-unavailable-error.ts, re-exported here for this file's own test import.
import { SsoProviderUnavailableError } from "./sso-provider-unavailable-error.js";
export { SsoProviderUnavailableError };

function fromSsoOidcConfig(config: SsoOidcConfig): OidcConfig {
  return {
    id: config.id,
    tenantId: config.tenantId,
    issuer: config.issuer,
    clientId: config.clientId,
    allowedEmailDomain: config.allowedEmailDomain,
    ssoEnforced: config.ssoEnforced,
    status: config.status,
    hasBeenUsedSuccessfully: config.hasBeenUsedSuccessfully,
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
  };
}

export interface UpdateOidcConfigDeps extends SsoLicenseGateDeps {
  ssoProvider: Pick<SsoProvider, "update">;
}

export interface UpdateOidcConfigInput {
  actingRole: Role;
  tenantId: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedEmailDomain: string;
  /** R11 — omit to leave the stored value unchanged; pass `true` to enable
   *  enforcement (rejected unless `hasBeenUsedSuccessfully` is already
   *  `true`) or `false` to disable it (always allowed). */
  ssoEnforced?: boolean;
}

export class UpdateOidcConfig {
  constructor(private readonly deps: UpdateOidcConfigDeps) {}

  async execute(input: UpdateOidcConfigInput): Promise<OidcConfig> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OidcConfig");

    // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — see
    // configure-oidc.ts's identical gate for the full rationale.
    if (!(await isSsoLicenseGateOpen(this.deps, input.tenantId, "update"))) {
      throw new SsoProviderUnavailableError(input.tenantId, "unavailable");
    }

    const providerInput: UpdateSsoOidcInput = {
      tenantId: input.tenantId,
      issuer: input.issuer,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      allowedEmailDomain: input.allowedEmailDomain,
      ssoEnforced: input.ssoEnforced,
    };

    let result: SsoConfigResult;
    try {
      result = await withTimeout(this.deps.ssoProvider.update(providerInput), DEFAULT_SSO_PROVIDER_TIMEOUT_MS, "SsoProvider.update");
    } catch (err) {
      // Design principle 5/6 (spec-tier1-sso-extraction-port.md): a plugin's
      // promise must never be trusted to always settle, and its failure
      // must never propagate as an unhandled rejection past this use case's
      // boundary — a timeout (or any other rejection a misbehaving plugin
      // produces) degrades to the identical typed "unavailable" shape the
      // port itself uses for its own fail-closed default.
      warnSsoProviderFailure("update", input.tenantId, err);
      result = { ok: false, reason: "unavailable", detail: err instanceof Error ? err.message : String(err) };
    }

    if (!result.ok) {
      switch (result.reason) {
        case "not_found":
          throw new OidcConfigNotFoundError(input.tenantId);
        case "discovery_failed":
          // Validated, not blindly cast (code-review finding, fixed 2026-09-10) — see
          // configure-oidc.ts's identical call site for the full rationale.
          throw new OidcDiscoveryError(input.issuer, isOidcDiscoveryFailureReason(result.detail) ? result.detail : "unreachable");
        case "enforcement_not_allowed":
          throw new SsoEnforcementNotAllowedError(input.tenantId);
        case "already_exists":
        case "unavailable":
        default:
          throw new SsoProviderUnavailableError(input.tenantId, result.reason, result.detail);
      }
    }

    return fromSsoOidcConfig(result.config);
  }
}
