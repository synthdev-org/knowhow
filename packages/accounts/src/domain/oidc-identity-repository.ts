// Driven port (architecture rule 3). Sole owner of `accounts.oidc_identity`
// reads/writes (architecture rule 11), with ONE deliberate exception:
// `provisionUser` also writes `accounts.user` (and `accounts.invitation`) — see its own doc comment for
// why that is still "one data owner" in the sense architecture rule 11
// actually cares about (cross-MODULE ownership; both tables here are
// accounts/-owned, and rule 9's "no cross-module transactions" does not
// forbid intra-module atomicity).

import type { OidcIdentity } from "./oidc-identity.js";
import type { NewUser, User } from "./user.js";

export interface JitProvisionResult {
  user: User;
  identity: OidcIdentity;
}

export interface OidcIdentityRepository {
  /**
   * R10's "existing identity authenticates directly" branch — a
   * bootstrapping resolution scoped to a known `tenantId` (carried through
   * `state` from `StartOidcLogin`, R8). Matches issuer AND subject (G1).
   */
  findBySubject(tenantId: string, issuer: string, subject: string): Promise<OidcIdentity | null>;

  /**
   * R10 / NFR "Reliability" — creates `newUser` and its linking `OidcIdentity`
   * row in ONE Postgres transaction, so a partial provision (a user row with no
   * identity link) can never occur. If `newUser.tenantId` holds a pending,
   * unexpired invitation for `newUser.email` (case-insensitive), the user gets
   * the invitation's role instead of `newUser.role`, and the invitation is
   * marked accepted in the same transaction. The caller must already have
   * verified the email. Throws `EmailAlreadyInUseError` on a unique violation.
   */
  provisionUser(newUser: NewUser, issuer: string, subject: string): Promise<JitProvisionResult>;

  /** Links an existing user. `null` on a unique violation: the subject is
   *  already linked, or the user already has another subject for this issuer. */
  linkUser(tenantId: string, userId: string, issuer: string, subject: string): Promise<OidcIdentity | null>;
}
