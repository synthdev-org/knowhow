// accounts/app's authorize -> validate-via-discovery -> delegate use case for
// creating a tenant's OIDC configuration (spec-sso.md R3/R4/R6), refactored
// per plan-knowhow-phase-3.md Phase 2 ("Introduce the SsoProvider port with
// zero behavior change") onto the `SsoProvider` port
// (docs/specs/spec-tier1-sso-extraction-port.md) instead of calling
// `OidcConfigRepository`/`OidcClient`/`ClientSecretCipher` directly. Same
// authorize-then-delegate shape this use case's tests already exercised
// before this refactor — CASL's `assertCan` check runs first, unchanged
// (SsoProvider carries no authorization of its own, Design principle 3 of
// that spec) — just delegating one level further out, to the injected
// `SsoProvider`'s `configure()` method. R4's discovery-validation call, and
// the client-secret encryption this file used to perform itself via
// `ClientSecretCipher`, now both live inside whatever implementation backs
// `SsoProvider` (today, `InRepoSsoProvider`, performing the identical
// discover-then-insert sequence — spec-tier1-sso-extraction-port.md's own
// "clientSecret crosses as plaintext, encrypted by the callee before
// storage" contract); this use case only maps the port's typed `Result`
// union back onto the exact same externally-observable contract (return
// value / thrown error shape) its callers saw before this refactor, per
// that plan phase's "zero behavior change" bar.

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import { OidcConfigAlreadyExistsError, OidcDiscoveryError, isOidcDiscoveryFailureReason } from "../domain/errors.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { Role } from "../domain/role.js";
import { isSsoLicenseGateOpen, type SsoLicenseGateDeps } from "./sso-provider-license-gate.js";

import type { ConfigureSsoOidcInput, SsoConfigResult, SsoOidcConfig, SsoProvider } from "@knowhow/tier1-ports";
import { withTimeout } from "@knowhow/timeouts";
import { warnSsoProviderFailure } from "./sso-provider-call-warn.js";

// Re-exported for this file's own test import — see sso-provider-timeout.ts
// for the shared budget every SsoProvider call site in this package uses.
import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS } from "./sso-provider-timeout.js";
export { DEFAULT_SSO_PROVIDER_TIMEOUT_MS };

// Thrown when `SsoProvider.configure()` resolves to a failure this use case has no more
// specific pre-existing typed error for: a genuine `"unavailable"` result (the port's own
// fail-closed default — Design principle 6 of spec-tier1-sso-extraction-port.md), a
// bounded-timeout wrapper firing (see `DEFAULT_SSO_PROVIDER_TIMEOUT_MS` above — collapsed to
// the same shape a caller cannot distinguish a slow plugin from an absent one), or any other
// reason `configure()` should never legitimately return (e.g. `"not_found"`/
// `"enforcement_not_allowed"`, which are `UpdateOidcConfig`'s failure modes, not this one's).
// Shared across every SsoProvider-backed use case in this package — see
// sso-provider-unavailable-error.ts, re-exported here for this file's own test import.
import { SsoProviderUnavailableError } from "./sso-provider-unavailable-error.js";
export { SsoProviderUnavailableError };

/** `SsoOidcConfig` (the port DTO) and `OidcConfig` (this module's own domain
 *  type) are deliberately separate, structurally-identical declarations
 *  (spec-tier1-sso-extraction-port.md Design principle 2) — this use case is
 *  the boundary that maps between them, so `accounts/`'s own external
 *  contract never leaks the port's shape directly. */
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

export interface ConfigureOidcDeps extends SsoLicenseGateDeps {
  ssoProvider: Pick<SsoProvider, "configure">;
}

/** Mirrors spec-sso.md's own `NewOidcConfig` shape at the app-layer boundary
 *  (plaintext `clientSecret` in) — see `domain/oidc-config.ts`'s header
 *  comment for why the REPOSITORY-level type differs. Structurally identical
 *  to `ConfigureSsoOidcInput` (the port DTO), minus `actingRole` (Design
 *  principle 3 of spec-tier1-sso-extraction-port.md — no authorization
 *  parameter crosses the port). */
export interface ConfigureOidcInput {
  actingRole: Role;
  tenantId: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  allowedEmailDomain: string;
}

export class ConfigureOidc {
  constructor(private readonly deps: ConfigureOidcDeps) {}

  async execute(input: ConfigureOidcInput): Promise<OidcConfig> {
    assertCan(defineAbilityFor(input.actingRole), "manage", "OidcConfig");

    // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — a no-op
    // in self-hosted mode (`this.deps.licenseStatusProvider` is `undefined`
    // there; Gate 2 already decided activation once at boot). In managed
    // mode, denies BEFORE the real `ssoProvider.configure()` is ever called,
    // mapped onto the exact same typed failure a genuine `"unavailable"`
    // port response already produces below — a lapsed-license tenant must
    // not keep managing SSO config indefinitely (ADR 0009 Requirement PL5).
    if (!(await isSsoLicenseGateOpen(this.deps, input.tenantId, "configure"))) {
      throw new SsoProviderUnavailableError(input.tenantId, "unavailable");
    }

    const providerInput: ConfigureSsoOidcInput = {
      tenantId: input.tenantId,
      issuer: input.issuer,
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      allowedEmailDomain: input.allowedEmailDomain,
    };

    const result = await this.callSsoProviderConfigure(providerInput, input.tenantId);

    if (!result.ok) {
      switch (result.reason) {
        case "already_exists":
          throw new OidcConfigAlreadyExistsError(input.tenantId);
        case "discovery_failed":
          // InRepoSsoProvider (this phase's real backing adapter) always
          // sets `detail` to the exact OidcDiscoveryFailureReason string
          // DiscoveryResult itself produced — safe to narrow back here so
          // this use case's own external contract (a typed
          // OidcDiscoveryError carrying that same reason) stays unchanged
          // (zero-behavior-change, spec-tier1-sso-extraction-port.md EP10).
          // Validated, not blindly cast (code-review finding, fixed 2026-09-10) — a future
          // SsoProvider implementation that sets `detail` to an unrecognized string degrades to
          // "unreachable" instead of producing a `.reason` no caller's switch matches.
          throw new OidcDiscoveryError(input.issuer, isOidcDiscoveryFailureReason(result.detail) ? result.detail : "unreachable");
        case "not_found":
        case "enforcement_not_allowed":
        case "unavailable":
        default:
          throw new SsoProviderUnavailableError(input.tenantId, result.reason, result.detail);
      }
    }

    return fromSsoOidcConfig(result.config);
  }

  /** Architecture rule 12 ("port calls must be handled like remote calls")
   *  applied literally: `SsoProvider` is a separately versioned, separately
   *  built plugin (spec-tier1-sso-extraction-port.md NFR "Reliability"), so
   *  its promise is never trusted to always settle. A timeout — or any other
   *  rejection from a misbehaving provider — is folded into the exact same
   *  typed `{ok: false, reason: "unavailable"}` shape the port's own
   *  contract already uses for "plugin absent or broken", so `execute`
   *  above has exactly one failure case to handle, not two. */
  private async callSsoProviderConfigure(input: ConfigureSsoOidcInput, tenantId: string): Promise<SsoConfigResult> {
    try {
      return await withTimeout(this.deps.ssoProvider.configure(input), DEFAULT_SSO_PROVIDER_TIMEOUT_MS, "SsoProvider.configure");
    } catch (err) {
      // A timeout gets the plan's own mandated structured warn (NFR
      // "Reliability" — "a timeout firing in production must not be
      // silent"); any other rejection from a misbehaving provider (throws
      // synchronously, rejects outright — EP6/EP7) still degrades to the
      // same typed "unavailable" outcome, logged distinctly so an operator
      // can tell a slow plugin from a broken one.
      warnSsoProviderFailure("configure", tenantId, err);
      return { ok: false, reason: "unavailable", detail: err instanceof Error ? err.message : String(err) };
    }
  }
}
