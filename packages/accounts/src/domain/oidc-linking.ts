// What to do on an SSO sign-in that matches no (issuer, subject) identity
// (spec-sso.md amendment P1, G4). P6, a second subject for one user, is not
// decided here: the identity table's unique constraint refuses it atomically.

import { emailDomainMatches, isPublicMailDomain } from "./email-domain.js";
import type { VerifiedIdToken } from "./oidc-client.js";
import type { OidcConfig } from "./oidc-config.js";
import type { User } from "./user.js";

export type OidcSignInDecision =
  | { action: "link"; user: User }
  | { action: "provision"; email: string }
  | { action: "refuse"; reason: "email_not_verified" | "domain_not_allowed" | "hd_mismatch" | "user_not_eligible" };

/** Only Google's `hd` claim proves an account belongs to the Workspace: an
 *  outside account can hold a verified address in the same domain. */
function isGoogleIssuer(issuer: string): boolean {
  return new URL(issuer).hostname.replace(/\.$/, "") === "accounts.google.com";
}

/** `user` is whoever already has the token's email, in any tenant. */
export function decideOidcSignIn(token: VerifiedIdToken, config: OidcConfig, user: User | null): OidcSignInDecision {
  if (!token.emailVerified || token.email === undefined) {
    return { action: "refuse", reason: "email_not_verified" };
  }
  if (isPublicMailDomain(config.allowedEmailDomain) || !emailDomainMatches(token.email, config.allowedEmailDomain)) {
    return { action: "refuse", reason: "domain_not_allowed" };
  }
  if (isGoogleIssuer(config.issuer) && token.hostedDomain?.toLowerCase() !== config.allowedEmailDomain.toLowerCase()) {
    return { action: "refuse", reason: "hd_mismatch" };
  }
  if (user === null) {
    return { action: "provision", email: token.email };
  }
  if (user.tenantId !== config.tenantId || user.status !== "active") {
    return { action: "refuse", reason: "user_not_eligible" };
  }
  return { action: "link", user };
}
