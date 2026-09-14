// accounts/app's thin authorize-then-delegate read use case for a tenant's
// OIDC configuration (spec-sso.md R5, R6). `read OidcConfig` is granted to
// any active member (authorization.ts), not just admins — same visibility-
// tier split as `read TenantSettings`/`read ConnectorHealth`.
//
// R5 ("the client secret is never returned by any read path") holds here
// structurally, not by convention: `OidcConfig` (domain/oidc-config.ts) has
// no field capable of holding the secret in any form — see that file's
// header comment. `SsoOidcConfig` (the port DTO this use case now delegates
// through) mirrors it field-for-field for the same reason
// (spec-tier1-sso-extraction-port.md Design principle 2).
//
// Phase 2 of plan-knowhow-phase-3.md ("Introduce the SsoProvider port with
// zero behavior change") — this use case no longer depends on
// `OidcConfigRepository` directly; it delegates one level further out to an
// injected `SsoProvider` (today backed by `InRepoSsoProvider`, wired at the
// composition root). The CASL authorize-then-delegate shape, and this use
// case's own external contract (`Promise<OidcConfig | null>`), are
// unchanged — only the collaborator behind the delegation moved
// (spec-tier1-sso-extraction-port.md Design principle 3: the port itself
// carries no authorization).

import type { SsoGetConfigResult, SsoOidcConfig, SsoProvider } from "@knowhow/tier1-ports";
import { withTimeout } from "@knowhow/timeouts";

import { assertCan, defineAbilityFor } from "../domain/authorization.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { Role } from "../domain/role.js";
import { isSsoLicenseGateOpen, type SsoLicenseGateDeps } from "./sso-provider-license-gate.js";
import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS } from "./sso-provider-timeout.js";
import { warnSsoProviderFailure } from "./sso-provider-call-warn.js";

export interface GetOidcConfigDeps extends SsoLicenseGateDeps {
  ssoProvider: Pick<SsoProvider, "getConfig">;
}

export interface GetOidcConfigInput {
  actingRole: Role;
  tenantId: string;
}

/** `SsoOidcConfig` (the port DTO) and `OidcConfig` (this module's own domain
 *  type) are deliberately separate, structurally-identical declarations
 *  (spec-tier1-sso-extraction-port.md Design principle 2) — this use case is
 *  the boundary that maps between them, so `accounts/`'s own external
 *  contract never leaks the port's shape directly. */
function toOidcConfig(config: SsoOidcConfig): OidcConfig {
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

export class GetOidcConfig {
  constructor(private readonly deps: GetOidcConfigDeps) {}

  /** `null` when the tenant has never configured OIDC (spec-sso.md UX
   *  "Empty/first-use" — not an error) OR when the injected `SsoProvider`
   *  reports itself unavailable or fails to respond within the bounded
   *  timeout below — both collapse to the same "nothing configured" answer
   *  a read must fail closed to (spec-tier1-sso-extraction-port.md Design
   *  principle 6: absence or breakage degrades to less capability, never
   *  more, and never propagates an unhandled rejection past this
   *  boundary). */
  async execute(input: GetOidcConfigInput): Promise<OidcConfig | null> {
    assertCan(defineAbilityFor(input.actingRole), "read", "OidcConfig");

    // ADR 0009 Gate 2 "managed" / plan-knowhow-phase-3.md Phase 4 — same
    // no-op-in-self-hosted-mode gate as configure-oidc.ts; a read use case
    // already collapses "unavailable" to `null`, same as every other
    // degraded-read case above.
    if (!(await isSsoLicenseGateOpen(this.deps, input.tenantId, "getConfig"))) {
      return null;
    }

    const result = await this.callSsoProviderGetConfig(input.tenantId);
    if (!result.ok) {
      return null;
    }
    return result.config ? toOidcConfig(result.config) : null;
  }

  /** Architecture rule 12 ("port calls must be handled like remote calls")
   *  applied literally: `SsoProvider` is a separately versioned, separately
   *  built plugin (spec-tier1-sso-extraction-port.md NFR "Reliability"), so
   *  its promise is never trusted to always settle. A timeout — or any other
   *  rejection from a misbehaving provider — is folded into the exact same
   *  typed `{ok: false, reason: "unavailable"}` shape the port's own
   *  contract already uses for "plugin absent or broken", so `execute`
   *  above has exactly one failure case to handle, not two. */
  private async callSsoProviderGetConfig(tenantId: string): Promise<SsoGetConfigResult> {
    try {
      return await withTimeout(this.deps.ssoProvider.getConfig(tenantId), DEFAULT_SSO_PROVIDER_TIMEOUT_MS, "SsoProvider.getConfig");
    } catch (err) {
      // A timeout gets the plan's own mandated structured warn (NFR
      // "Reliability" — "a timeout firing in production must not be
      // silent"); any other rejection from a misbehaving provider (throws
      // synchronously, rejects outright — EP6/EP7) still degrades to the
      // same typed "unavailable" outcome, logged distinctly so an operator
      // can tell a slow plugin from a broken one.
      warnSsoProviderFailure("getConfig", tenantId, err);
      return { ok: false, reason: "unavailable" };
    }
  }
}
