// Driven port (architecture rule 3 — owned by domain, implemented by
// adapters/postgres in a later phase). accounts/app's use cases call out
// through this; sole owner of `accounts.user` reads/writes (architecture
// rule 11 — one data owner).

import type { EmailAlreadyInUseError, LastAdminError } from "./errors.js";
import type { NewUser, User } from "./user.js";
import type { Role } from "./role.js";

export interface UserRepository {
  /**
   * Throws {@link EmailAlreadyInUseError} on the email-uniqueness violation —
   * the ADAPTER detects the raw Postgres unique-violation
   * (`accounts.user.email` is `CITEXT NOT NULL UNIQUE`) and throws this typed
   * error; callers never see a raw pg error (architecture rule 12 — port
   * calls handled like remote calls).
   */
  insert(input: NewUser): Promise<User>;

  /**
   * Bootstrapping resolution path (spec-accounts.md "Invitations, login,
   * password reset, and the bootstrapping subtlety") — no tenant context
   * exists yet; looking this up is what YIELDS the tenant. Deliberately no
   * `tenantID` param.
   */
  findByEmail(email: string): Promise<User | null>;

  /**
   * Cross-tenant "is this email already registered anywhere?" check —
   * bootstrapping resolution path like `findByEmail` (no tenant context;
   * `accounts.user.email` is globally unique so the answer spans every
   * tenant), but returns only a boolean, never the user row. Used by
   * `RegisterAccount` to reject a duplicate email BEFORE provisioning a
   * tenant, so the companyKey isn't burned by a doomed registration.
   */
  emailInUse(email: string): Promise<boolean>;

  /**
   * True when ANY user row exists in any tenant (the install is "claimed",
   * plan-first-run.md). Bootstrapping path like {@link emailInUse}: no tenant
   * context, answered by a SECURITY DEFINER function.
   */
  anyUserExists(): Promise<boolean>;

  /**
   * The claim insert. Atomic with the "is anyone here yet?" check: in one
   * transaction, under a lock, it re-checks that no user exists and only then
   * inserts. Of two concurrent callers the loser waits on the lock, sees the
   * winner's row and gets `null` (the install was claimed). Throws
   * {@link EmailAlreadyInUseError} like {@link insert}.
   */
  insertFirstAdmin(input: NewUser): Promise<User | null>;

  findById(tenantID: string, id: string): Promise<User | null>;

  /** Active users for a tenant. Used by `ListMembers`. */
  findActiveByTenantId(tenantID: string): Promise<User[]>;

  /**
   * The "last admin" invariant (spec-accounts.md "The 'last admin'
   * invariant") is part of THIS method's contract: setting `role` to
   * `member` throws {@link LastAdminError} when the target is currently the
   * tenant's only active admin, and every implementation MUST make that
   * check atomic with the write (one DB transaction, admin rows locked). A
   * separate count-then-update across two port calls — each its own
   * committed transaction — is exactly the check-then-act race this contract
   * exists to close: two concurrent mutual demotions could both pass the
   * count and leave the tenant with zero admins and no recovery path.
   * Promoting to `admin` can never violate the invariant and is unguarded.
   *
   * Unless the user is an active admin both before and after the write, the
   * same transaction revokes the pending invitations they sent.
   */
  updateRole(tenantID: string, id: string, role: Role): Promise<void>;

  /**
   * Same contract as {@link updateRole}: suspending a user throws
   * {@link LastAdminError} when the target is currently the tenant's only
   * active admin, checked atomically with the write (suspending a non-admin
   * — or a target that doesn't exist, a silent no-op — is always allowed,
   * even in a tenant with no other admins). Reactivating (`"active"`) is
   * unguarded. Revokes sent invitations as {@link updateRole} does.
   */
  updateStatus(tenantID: string, id: string, status: "active" | "suspended"): Promise<void>;

  updatePasswordHash(tenantID: string, id: string, passwordHash: string): Promise<void>;
}
