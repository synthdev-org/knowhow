// Driven port (architecture rule 3). Sole owner of `accounts.oidc_identity`
// reads/writes (architecture rule 11), with ONE deliberate exception:
// `provisionUser` also writes `accounts.user` — see its own doc comment for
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
   * `state` from `StartOidcLogin`, R8; `accounts.resolve_oidc_identity_by_subject`).
   */
  findBySubject(tenantId: string, subject: string): Promise<OidcIdentity | null>;

  /**
   * R10 / NFR "Reliability" — creates `newUser` (role `'member'`,
   * `passwordHash: null`) and its linking `OidcIdentity` row (`subject`) in
   * ONE Postgres transaction, so a partial provision (a user row with no
   * identity link) can never occur.
   */
  provisionUser(newUser: NewUser, subject: string): Promise<JitProvisionResult>;
}
