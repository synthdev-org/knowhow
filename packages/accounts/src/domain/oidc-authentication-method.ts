// docs/specs/spec-sso.md R9/R10 — the `oidc` `AuthenticationMethod`
// implementation. R9: exchange the code, verify the ID token's signature
// against the issuer's JWKS, and ONLY THEN read its claims — a failed exchange
// or signature check is never partially trusted (every `TokenExchangeResult`
// failure collapses to the single `idp_unavailable` `AuthOutcome`, though the
// finer reason reaches `knowhow.accounts.sso.login.failures{reason}`). The
// existing-identity lookup (issuer + subject) runs FIRST and applies no gate.
// Only when it finds nothing does `decideOidcSignIn` (oidc-linking.ts) choose
// between linking an existing user, JIT-provisioning one (user and identity in
// ONE transaction) and refusing.

import type { ClientSecretCipher } from "./client-secret-cipher.js";
import type { AuthCredential, AuthenticationMethod, AuthOutcome, MetricCounter } from "./authentication-method.js";
import type { OidcClient, VerifiedIdToken } from "./oidc-client.js";
import type { OidcConfig } from "./oidc-config.js";
import type { OidcConfigRepository } from "./oidc-config-repository.js";
import type { OidcIdentity } from "./oidc-identity.js";
import type { OidcIdentityRepository } from "./oidc-identity-repository.js";
import { decideOidcSignIn } from "./oidc-linking.js";
import { emailDomainMatches } from "./email-domain.js";
import { EmailAlreadyInUseError } from "./errors.js";
import type { UserRepository } from "./user-repository.js";

export interface OidcAuthenticationMethodDeps {
  /** Only the two OidcConfig lookups this method needs — `findByTenantId`
   *  for the connection details, `findClientSecretCiphertext` for the ONE
   *  place outside `ConfigureOidc`/`UpdateOidcConfig` that ever touches the
   *  secret (never via the secretless `OidcConfig` read DTO — R5). */
  oidcConfigRepository: Pick<OidcConfigRepository, "findByTenantId" | "findClientSecretCiphertext">;
  clientSecretCipher: Pick<ClientSecretCipher, "decrypt">;
  oidcClient: Pick<OidcClient, "exchangeCode">;
  oidcIdentityRepository: Pick<OidcIdentityRepository, "findBySubject" | "provisionUser" | "linkUser">;
  userRepository: Pick<UserRepository, "findById" | "findByEmail">;
  metrics?: {
    /** `knowhow.accounts.sso.login.failures{reason}` — labeled with the
     *  FINER reason (`idp_unavailable`/`invalid_grant`/`invalid_signature`/`nonce_mismatch`/
     *  `domain_not_allowed`/`hd_mismatch`/`email_not_verified`/
     *  `user_not_eligible`/`second_subject`/`invalid_client`/
     *  `secret_unreadable`), not the coarser
     *  `AuthOutcome` union (which collapses the first three into
     *  `idp_unavailable`). `Login.execute` increments the same counter with
     *  `reason: "sso_required"` — this class never sees that branch. */
    loginFailures?: MetricCounter;
    /** `knowhow.accounts.sso.jit_provisioned` — incremented exactly once per
     *  NEW user created via this method's provisioning branch. */
    jitProvisioned?: MetricCounter;
    /** `knowhow.accounts.sso.linked` — once per identity linked to an existing user. */
    linked?: MetricCounter;
  };
}

const UNAUTHENTICATED: AuthOutcome = { ok: false, reason: "unauthenticated" };

export class OidcAuthenticationMethod implements AuthenticationMethod<"oidc"> {
  readonly kind = "oidc" as const;

  constructor(private readonly deps: OidcAuthenticationMethodDeps) {}

  private recordFailure(
    reason:
      | "idp_unavailable"
      | "invalid_grant"
      | "invalid_signature"
      | "nonce_mismatch"
      | "domain_not_allowed"
      | "hd_mismatch"
      | "email_not_verified"
      | "user_not_eligible"
      | "second_subject"
      | "invalid_client"
      | "secret_unreadable",
  ): void {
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
    // A save between the two reads would send the new secret to the old provider,
    // and a disable (R13) must still stop the sign-in.
    const current = await this.deps.oidcConfigRepository.findByTenantId(credential.tenantId);
    if (current?.status !== "active" || current.issuer !== config.issuer || current.clientId !== config.clientId) {
      this.recordFailure("idp_unavailable");
      return { ok: false, reason: "idp_unavailable" };
    }
    let clientSecret: string;
    try {
      clientSecret = this.deps.clientSecretCipher.decrypt(secretCiphertext);
    } catch (error) {
      // A wrong or replaced encryption key breaks every SSO sign-in.
      this.recordFailure("secret_unreadable");
      throw error;
    }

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

    const outcome = await this.resolveUser(credential.tenantId, config, exchange.idToken);
    // A linked identity signs in whatever its address, so only an address in the
    // configured domain shows that this domain works and may mark it tested.
    const { email } = exchange.idToken;
    const provesDomain = email !== undefined && emailDomainMatches(email, config.allowedEmailDomain);
    return outcome.ok && provesDomain ? { ...outcome, exchangedWith: { issuer: config.issuer, clientId: config.clientId, allowedEmailDomain: config.allowedEmailDomain, clientSecretCiphertext: secretCiphertext } } : outcome;
  }

  private async resolveUser(tenantId: string, config: OidcConfig, idToken: VerifiedIdToken): Promise<AuthOutcome> {
    // A linked user authenticates on (issuer, subject) alone: re-applying the
    // gates would lock them out the moment the IdP asserts something else.
    const existingIdentity = await this.deps.oidcIdentityRepository.findBySubject(tenantId, config.issuer, idToken.subject);
    if (existingIdentity) {
      return this.signIn(existingIdentity);
    }

    const emailUser = idToken.email === undefined ? null : await this.deps.userRepository.findByEmail(idToken.email);
    const decision = decideOidcSignIn(idToken, config, emailUser);

    switch (decision.action) {
      case "refuse":
        this.recordFailure(decision.reason);
        if (decision.reason === "user_not_eligible") {
          return UNAUTHENTICATED;
        }
        return { ok: false, reason: decision.reason === "email_not_verified" ? "email_not_verified" : "domain_not_allowed" };

      case "link": {
        const linked = await this.deps.oidcIdentityRepository.linkUser(tenantId, decision.user.id, config.issuer, idToken.subject);
        if (linked) {
          this.deps.metrics?.linked?.add(1);
          return { ok: true, user: decision.user };
        }
        // Either a concurrent callback linked this subject first, or the user
        // already has another one (P6; recovery: delete the oidc_identity row).
        const concurrent = await this.deps.oidcIdentityRepository.findBySubject(tenantId, config.issuer, idToken.subject);
        if (concurrent) {
          return this.signIn(concurrent);
        }
        this.recordFailure("second_subject");
        // eslint-disable-next-line no-console
        console.warn("accounts: sso link refused, user already has another subject for this issuer", {
          userId: decision.user.id,
          tenantId: tenantId,
          issuer: config.issuer,
        });
        return UNAUTHENTICATED;
      }

      case "provision":
        try {
          const provisioned = await this.deps.oidcIdentityRepository.provisionUser(
            { tenantId: tenantId, email: decision.email, passwordHash: null, role: "member" },
            config.issuer,
            idToken.subject,
          );
          this.deps.metrics?.jitProvisioned?.add(1);
          return { ok: true, user: provisioned.user };
        } catch (error) {
          // A concurrent callback provisioned the same person first.
          if (error instanceof EmailAlreadyInUseError) {
            const concurrent = await this.deps.oidcIdentityRepository.findBySubject(tenantId, config.issuer, idToken.subject);
            if (concurrent) {
              return this.signIn(concurrent);
            }
          }
          throw error;
        }
    }
  }

  private async signIn(identity: OidcIdentity): Promise<AuthOutcome> {
    const user = await this.deps.userRepository.findById(identity.tenantId, identity.userId);
    // The link exists but the user is gone/suspended: an account-state
    // rejection, not an IdP-availability one.
    return user && user.status === "active" ? { ok: true, user } : UNAUTHENTICATED;
  }
}
