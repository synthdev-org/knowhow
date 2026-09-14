// accounts/app's R7 use case — the login page's email-first "which method"
// lookup. Historically a single indexed lookup
// (`OidcConfigRepository.findByAllowedDomain`, R7's own acceptance
// criterion) composed with `StartOidcLogin` (R8) in the SAME round trip
// (spec-sso.md's own UX description: "client calls
// GET /api/accounts/login-method?email=... -> if {method:'sso', startUrl}").
//
// Phase 2 of plan-knowhow-phase-3.md ("Introduce the SsoProvider port with
// zero behavior change") — this use case no longer depends on
// `OidcConfigRepository`/`StartOidcLogin` directly; it delegates the WHOLE
// R7 round trip (domain extraction, config lookup, active-status check, and
// the StartOidcLogin-equivalent authorize-URL composition) one level
// further out to an injected `SsoProvider` (today backed by
// `InRepoSsoProvider`, wired at the composition root — this use case only
// declares the dependency, it never constructs it, architecture rule 5).
// `ResolveSsoLoginMethodResult` (spec-tier1-sso-extraction-port.md) mirrors
// this use case's own `ResolveLoginMethodResult` field-for-field on
// purpose, so external callers (the login HTTP handler) see the identical
// `{method:'password'}` / `{method:'sso', startUrl}` contract as before this
// refactor — only the collaborator behind the delegation moved. This is an
// unauthenticated, pre-login lookup (no session/role yet), so — unlike the
// admin-facing OIDC use cases — there is no CASL `assertCan` check here to
// preserve; `SsoProvider` carries no authorization of its own regardless
// (spec-tier1-sso-extraction-port.md Design principle 3).
//
// FIXED GAP (plan-knowhow-phase-3.md Phase 4, ADR 0009 Gate 2 "managed" /
// PL5) — this use case's `execute` receives only an email, and used to have
// no `tenantId` to run the managed-mode per-tenant license gate
// (sso-provider-license-gate.ts's `isSsoLicenseGateOpen`, wired into every
// other SsoProvider-backed use case, including `Login`'s own `isSsoEnforced`
// call) against before answering `{method:'sso'}`. Closed via a port-contract
// change (spec-tier1-sso-extraction-port.md, Amended 2026-09-09):
// `ResolveSsoLoginMethodResult`'s `sso` branch now carries `tenantId` back
// (mirroring `CompleteSsoLoginResult`'s own shape), giving `execute` below a
// tenant to gate on AFTER delegating to the real provider but BEFORE
// returning an `sso` answer to the caller — the same "deny before minting
// anything the caller could act on" shape every other gated call site uses,
// just applied post-delegation here since there's no tenant available
// pre-delegation. `tenantId` is stripped back out of the public
// `ResolveLoginMethodResult` below; the login page's own `{method:
// 'password'}` / `{method:'sso', startUrl}` contract is unchanged.

import type { ResolveSsoLoginMethodResult, SsoProvider } from "@knowhow/tier1-ports";
import { withTimeout } from "@knowhow/timeouts";

import { isSsoLicenseGateOpen, type SsoLicenseGateDeps } from "./sso-provider-license-gate.js";
import { DEFAULT_SSO_PROVIDER_TIMEOUT_MS } from "./sso-provider-timeout.js";
import { warnSsoProviderFailure } from "./sso-provider-call-warn.js";

export interface ResolveLoginMethodDeps extends SsoLicenseGateDeps {
  ssoProvider: Pick<SsoProvider, "resolveLoginMethod">;
}

export interface ResolveLoginMethodInput {
  email: string;
}

export type ResolveLoginMethodResult = { method: "password" } | { method: "sso"; startUrl: string };

const PASSWORD: ResolveLoginMethodResult = { method: "password" };

export class ResolveLoginMethod {
  constructor(private readonly deps: ResolveLoginMethodDeps) {}

  /**
   * `SsoProvider.resolveLoginMethod` is documented to never throw (Design
   * principle 5/6, spec-tier1-sso-extraction-port.md) and must resolve to
   * `{method:'password'}` on its own absence/breakage — but this use case's
   * own call site still races it against a bounded timeout rather than
   * trusting a separately versioned plugin's promise to always settle
   * (architecture rule 12, NFR "Reliability": a timeout must degrade to the
   * SAME fail-closed `{method:'password'}` answer, since this sits on every
   * login attempt's critical path, not just SSO tenants').
   *
   * ADR 0009 Gate 2 "managed" / PL5 — once the real provider answers
   * `{method:'sso', tenantId, ...}`, the resolved `tenantId` is run through
   * the SAME managed-mode per-tenant license gate every other SsoProvider
   * call site uses BEFORE this use case hands an `sso` answer back to the
   * caller; a denied gate degrades to the identical `{method:'password'}`
   * answer a lapsed license produces everywhere else, closing the
   * dead-end-SSO-redirect gap this file used to document as open.
   */
  async execute(input: ResolveLoginMethodInput): Promise<ResolveLoginMethodResult> {
    const result = await this.callSsoProviderResolveLoginMethod(input.email);
    if (result.method === "password") {
      return PASSWORD;
    }
    const gateOpen = await isSsoLicenseGateOpen(this.deps, result.tenantId, "resolveLoginMethod");
    if (!gateOpen) {
      return PASSWORD;
    }
    // Explicit object literal, not `result` itself — `tenantId` never
    // crosses back out of this use case (see this file's header comment).
    return { method: "sso", startUrl: result.startUrl };
  }

  private async callSsoProviderResolveLoginMethod(email: string): Promise<ResolveSsoLoginMethodResult> {
    try {
      return await withTimeout(this.deps.ssoProvider.resolveLoginMethod({ email }), DEFAULT_SSO_PROVIDER_TIMEOUT_MS, "SsoProvider.resolveLoginMethod");
    } catch (err) {
      warnSsoProviderFailure("resolveLoginMethod", undefined, err);
      return { method: "password" };
    }
  }
}
