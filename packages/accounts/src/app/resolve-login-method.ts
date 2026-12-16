// accounts/app's R7 use case — the login page's email-first "which method"
// lookup. A single indexed lookup (`OidcConfigRepository.findByAllowedDomain`,
// R7's own acceptance criterion) that, on a domain match against an active
// config, composes `StartOidcLogin` (R8) to produce the `startUrl` in the
// SAME round trip — matching spec-sso.md's own UX description ("client calls
// GET /api/accounts/login-method?email=... -> if {method:'sso', startUrl}")
// rather than a second client round trip.

import { extractEmailDomain, isPublicMailDomain } from "../domain/email-domain.js";
import { OidcDiscoveryError } from "../domain/errors.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { StartOidcLogin, StartOidcLoginResult } from "./start-oidc-login.js";

export interface ResolveLoginMethodDeps {
  oidcConfigRepository: Pick<OidcConfigRepository, "findByAllowedDomain">;
  startOidcLogin: Pick<StartOidcLogin, "execute">;
}

export interface ResolveLoginMethodInput {
  email: string;
}

export type ResolveLoginMethodResult = { method: "password"; idpUnavailable?: true } | ({ method: "sso"; passwordAllowed: boolean } & StartOidcLoginResult);

const PASSWORD: ResolveLoginMethodResult = { method: "password" };

export class ResolveLoginMethod {
  constructor(private readonly deps: ResolveLoginMethodDeps) {}

  async execute(input: ResolveLoginMethodInput): Promise<ResolveLoginMethodResult> {
    const domain = extractEmailDomain(input.email);
    // A public-domain row saved before claims were refused is ignored.
    if (domain === null || isPublicMailDomain(domain)) {
      return PASSWORD;
    }

    const config = await this.deps.oidcConfigRepository.findByAllowedDomain(domain);
    // "Active, non-disabled" per R7 — a disabled config (R13) must stop
    // routing here immediately, same live-read discipline `Login`'s own
    // ssoEnforced check (R12) uses; no cached/stale answer.
    if (!config || config.status !== "active") {
      return PASSWORD;
    }

    try {
      const started = await this.deps.startOidcLogin.execute({
        tenantId: config.tenantId,
        issuer: config.issuer,
        clientId: config.clientId,
      });
      return { method: "sso", passwordAllowed: !config.ssoEnforced, ...started };
    } catch (error) {
      // P10: an IdP outage only blocks tenants that enforce SSO.
      if (error instanceof OidcDiscoveryError && !config.ssoEnforced) {
        return { method: "password", idpUnavailable: true };
      }
      throw error;
    }
  }
}
