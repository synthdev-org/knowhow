// docs/specs/spec-sso.md R9/R10 (docs/plans/plan-sso-delivery.md Phase 4) —
// the `oidc` `AuthenticationMethod` implementation. R9: exchange the code,
// verify the ID token's signature against the issuer's JWKS, and ONLY THEN
// read its claims — a failed exchange or a failed signature check is never
// partially trusted (every `TokenExchangeResult` failure collapses to the
// single `idp_unavailable` `AuthOutcome`, though the finer-grained reason
// still reaches the `knowhow.accounts.sso.login.failures{reason}` counter for
// operator alerting). R10 (JIT provisioning): the existing-identity lookup
// (by `sub`) runs FIRST — a `sub` that already has a matching `OidcIdentity`
// authenticates the existing user directly and never re-provisions, and
// NEITHER JIT gate below is re-applied to it. Only when no matching
// `OidcIdentity` exists do the two JIT gates apply, in order: `emailVerified`,
// then the exact-equality domain-match gate (`email-domain.ts` — never a
// suffix check), then create-user-and-identity in ONE Postgres transaction
// (`OidcIdentityRepository.provisionUser`).

import { emailDomainMatches, isPublicMailDomain } from "./email-domain.js";
import type { ClientSecretCipher } from "./client-secret-cipher.js";
import type { AuthCredential, AuthenticationMethod, AuthOutcome, MetricCounter } from "./authentication-method.js";
import type { OidcClient } from "./oidc-client.js";
import type { OidcConfigRepository } from "./oidc-config-repository.js";
import type { OidcIdentityRepository } from "./oidc-identity-repository.js";
import type { UserRepository } from "./user-repository.js";

export interface OidcAuthenticationMethodDeps {
  /** Only the two OidcConfig lookups this method needs — `findByTenantId`
   *  for the connection details, `findClientSecretCiphertext` for the ONE
   *  place outside `ConfigureOidc`/`UpdateOidcConfig` that ever touches the
   *  secret (never via the secretless `OidcConfig` read DTO — R5). */
  oidcConfigRepository: Pick<OidcConfigRepository, "findByTenantId" | "findClientSecretCiphertext">;
  clientSecretCipher: Pick<ClientSecretCipher, "decrypt">;
  oidcClient: Pick<OidcClient, "exchangeCode">;
  oidcIdentityRepository: Pick<OidcIdentityRepository, "findBySubject" | "provisionUser">;
  userRepository: Pick<UserRepository, "findById">;
  metrics?: {
    /** `knowhow.accounts.sso.login.failures{reason}` — labeled with the
     *  FINER reason (`idp_unavailable`/`invalid_grant`/`invalid_signature`/`nonce_mismatch`/
     *  `domain_not_allowed`/`email_not_verified`), not the coarser
     *  `AuthOutcome` union (which collapses the first three into
     *  `idp_unavailable`). `Login.execute` increments the same counter with
     *  `reason: "sso_required"` — this class never sees that branch. */
    loginFailures?: MetricCounter;
    /** `knowhow.accounts.sso.jit_provisioned` — incremented exactly once per
     *  NEW user created via this method's provisioning branch. */
    jitProvisioned?: MetricCounter;
  };
}

const UNAUTHENTICATED: AuthOutcome = { ok: false, reason: "unauthenticated" };

export class OidcAuthenticationMethod implements AuthenticationMethod<"oidc"> {
  readonly kind = "oidc" as const;

  constructor(private readonly deps: OidcAuthenticationMethodDeps) {}

  private recordFailure(reason: "idp_unavailable" | "invalid_grant" | "invalid_signature" | "nonce_mismatch" | "domain_not_allowed" | "email_not_verified"): void {
    this.deps.metrics?.loginFailures?.add(1, { reason });
  }

  async authenticate(credential: Extract<AuthCredential, { kind: "oidc" }>): Promise<AuthOutcome> {
    const config = await this.deps.oidcConfigRepository.findByTenantId(credential.tenantId);
    if (!config || config.status !== "active") {
      this.recordFailure("idp_unavailable");
      return { ok: false, reason: "idp_unavailable" };
    }

    const secretCiphertext = await this.deps.oidcConfigRepository.findClientSecretCiphertext(credential.tenantId);
    if (!secretCiphertext) {
      // Defensive only — the secret column is NOT NULL whenever a config row
      // exists at all, so this should be unreachable in practice.
      this.recordFailure("idp_unavailable");
      return { ok: false, reason: "idp_unavailable" };
    }
    const clientSecret = this.deps.clientSecretCipher.decrypt(secretCiphertext);

    // R9 — verify-then-read-claims. `exchangeCode` never throws (architecture
    // rule 12); every failure is a typed result.
    const exchange = await this.deps.oidcClient.exchangeCode({
      issuer: config.issuer,
      clientId: config.clientId,
      clientSecret,
      authorizationCode: credential.authorizationCode,
      redirectUri: credential.redirectUri,
      pkceVerifier: credential.pkceVerifier,
      expectedNonce: credential.nonce,
    });

    if (!exchange.ok) {
      this.recordFailure(exchange.reason);
      return { ok: false, reason: "idp_unavailable" };
    }

    const { idToken } = exchange;

    // R10 scopes BOTH JIT gates (email_verified, domain match) to "a valid ID
    // token whose sub has no matching OidcIdentity" — an already-provisioned
    // returning SSO user authenticates purely on `sub` match, with neither
    // gate re-applied. So the existing-identity lookup must run BEFORE either
    // gate, not after: re-checking emailVerified here would lock out a
    // returning user the moment an IdP happens to assert email_verified:false
    // on a later login, even though they were already successfully
    // JIT-provisioned.
    const existingIdentity = await this.deps.oidcIdentityRepository.findBySubject(credential.tenantId, idToken.subject);
    if (existingIdentity) {
      const user = await this.deps.userRepository.findById(credential.tenantId, existingIdentity.userId);
      if (!user || user.status !== "active") {
        // The identity link exists but the user is gone/suspended — an
        // account-state rejection, not an IdP-availability one.
        return UNAUTHENTICATED;
      }
      return { ok: true, user };
    }

    // R10, first JIT gate: the IdP's OWN email_verified claim must be true.
    if (!idToken.emailVerified) {
      this.recordFailure("email_not_verified");
      return { ok: false, reason: "email_not_verified" };
    }

    // R10, second JIT gate: exact, case-insensitive domain match — never a
    // suffix/substring check (email-domain.ts's own header comment explains
    // why that would be exploitable).
    if (isPublicMailDomain(config.allowedEmailDomain) || !emailDomainMatches(idToken.email, config.allowedEmailDomain)) {
      this.recordFailure("domain_not_allowed");
      return { ok: false, reason: "domain_not_allowed" };
    }

    const provisioned = await this.deps.oidcIdentityRepository.provisionUser(
      { tenantId: credential.tenantId, email: idToken.email, passwordHash: null, role: "member" },
      idToken.subject,
    );
    this.deps.metrics?.jitProvisioned?.add(1);
    return { ok: true, user: provisioned.user };
  }
}
