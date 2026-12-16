// accounts/app's R8 use case — builds the IdP authorize URL and persists the
// PKCE verifier/state pair server-side (short-lived, single-use), given an
// already-resolved `OidcConfig` (domain resolution itself is
// `ResolveLoginMethod`'s job, R7 — this use case never touches an email or
// looks up a tenant by domain, per plan-sso-delivery.md Phase 4's own
// bullet). PKCE `code_verifier`/`state` generation lives HERE, not in the
// `OidcClient` HTTP adapter (plan-sso-delivery.md Assumptions) — the same
// CSPRNG primitives this module already uses elsewhere
// (`SecureTokenGenerator.next()`'s `randomBytes(32).toString("base64url")`,
// 43 chars — within RFC 7636's 43-128 bound; `hash-token.ts`'s
// `createHash("sha256")` for the S256 `code_challenge`).

import { createHash } from "node:crypto";

import type { Clock } from "../domain/clock.js";
import { OidcDiscoveryError } from "../domain/errors.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { OidcClient } from "../domain/oidc-client.js";
import type { OidcLoginAttemptRepository } from "../domain/oidc-login-attempt-repository.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";

export interface StartOidcLoginDeps {
  oidcClient: Pick<OidcClient, "discover" | "buildAuthorizeUrl">;
  oidcLoginAttemptRepository: Pick<OidcLoginAttemptRepository, "insert">;
  secureTokenGenerator: Pick<SecureTokenGenerator, "next">;
  clock: Clock;
  /** ACCOUNTS_OIDC_LOGIN_ATTEMPT_TTL_MS equivalent — how long the persisted
   *  verifier/state pair stays valid before `CompleteOidcLogin` rejects it
   *  as expired. */
  loginAttemptTtlMs: number;
  /** `ACCOUNTS_OIDC_REDIRECT_BASE_URL` + the fixed callback path, resolved
   *  ONCE at the composition root (spec-sso.md NFR "Security" —
   *  "never caller-supplied, closing the open-redirect/IdP-mixup class of
   *  attack"). */
  redirectUri: string;
}

export interface StartOidcLoginInput {
  tenantId: string;
  issuer: string;
  clientId: string;
}

export interface StartOidcLoginResult {
  startUrl: string;
  /** For the transport to set as a cookie on the starting browser, never to
   *  put in a response body. `stateHash` (hex) names the cookie per attempt. */
  browserBinding: { stateHash: string; secret: string };
}

export class StartOidcLogin {
  constructor(private readonly deps: StartOidcLoginDeps) {}

  /** Throws {@link OidcDiscoveryError}, persisting nothing, when the IdP's
   *  discovery document can't be used. */
  async execute(input: StartOidcLoginInput): Promise<StartOidcLoginResult> {
    const discovery = await this.deps.oidcClient.discover(input.issuer);
    if (!discovery.ok) {
      throw new OidcDiscoveryError(input.issuer, discovery.reason);
    }

    // RFC 7636 S256: 32 random bytes -> 43 base64url chars, well within the
    // 43-128 char / unreserved-URL-safe-charset bound.
    const codeVerifier = this.deps.secureTokenGenerator.next();
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

    // CSPRNG, >=128 bits of entropy — the SAME 32-byte-base64url primitive
    // (256 bits), comfortably above the floor.
    const state = this.deps.secureTokenGenerator.next();

    const nonce = this.deps.secureTokenGenerator.next();
    const bindingSecret = this.deps.secureTokenGenerator.next();
    const stateHash = hashOpaqueToken(state);

    const expiresAt = new Date(this.deps.clock.now().getTime() + this.deps.loginAttemptTtlMs).toISOString();

    await this.deps.oidcLoginAttemptRepository.insert({
      tenantId: input.tenantId,
      stateHash,
      pkceVerifier: codeVerifier,
      nonce,
      browserBindingHash: hashOpaqueToken(bindingSecret),
      expiresAt,
    });

    const startUrl = this.deps.oidcClient.buildAuthorizeUrl({
      authorizationEndpoint: discovery.document.authorizationEndpoint,
      clientId: input.clientId,
      redirectUri: this.deps.redirectUri,
      state,
      nonce,
      pkceChallenge: codeChallenge,
    });

    return { startUrl, browserBinding: { stateHash: stateHash.toString("hex"), secret: bindingSecret } };
  }
}
