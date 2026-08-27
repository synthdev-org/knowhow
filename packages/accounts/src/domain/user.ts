// spec-accounts.md "Domain model" — plain data only, no HTTP/framework/DB
// types anywhere in this file (architecture rule 4).

import type { Role } from "./role.js";

/**
 * A named human belonging to exactly one tenant (spec-accounts.md Decision
 * log #2 — one tenant per user in v1; `tenantId` is a plain FK, not a join
 * table). Mirrors `accounts.user` 1:1.
 */
export interface User {
  id: string;
  /** `tenancy.tenant.id` this user belongs to. */
  tenantId: string;
  /**
   * Globally unique across ALL tenants, not per-tenant — see
   * spec-accounts.md "Invitations, login, password reset, and the
   * bootstrapping subtlety" for why: `Login(email, password)` must resolve
   * the tenant from the email, so a per-tenant-unique email would need the
   * tenant already known to disambiguate.
   */
  email: string;
  /**
   * Never crosses accounts/'s own boundary in plaintext. `null` for a
   * JIT-provisioned SSO user (docs/plans/plan-sso-delivery.md Phase 4, R10)
   * — `PasswordAuthenticationMethod` treats `null` as an immediate
   * `unauthenticated` rejection (R14), never a crash, never a call to
   * `PasswordHasher.verify`.
   */
  passwordHash: string | null;
  role: Role;
  /**
   * No `'invited'` status (spec-accounts.md Decision log #12) — a user row
   * exists only once an invitation is accepted with a password
   * (`password_hash` is `NOT NULL`); pre-acceptance state lives entirely in
   * `Invitation`.
   */
  status: "active" | "suspended";
  createdAt: string;
  updatedAt: string;
}

/** Plain DTO in for `UserRepository.insert` (architecture rule 10).
 *  `passwordHash: null` for the JIT-provisioning path (R10) — the row's
 *  `password_hash` column is nullable as of Phase 4's migration. */
export interface NewUser {
  tenantId: string;
  email: string;
  passwordHash: string | null;
  role: Role;
}

/**
 * `User` with `passwordHash` stripped — the shape returned to callers of
 * `ListMembers` (spec-accounts.md guarantee 4: `passwordHash` never crosses
 * accounts/'s barrel in any DTO except the internal `User.passwordHash`
 * field used only by the postgres adapter and the password hasher).
 */
export interface MemberSummary {
  id: string;
  tenantId: string;
  email: string;
  role: Role;
  status: "active" | "suspended";
  createdAt: string;
  updatedAt: string;
}

/** Strips `passwordHash` off a `User` — see {@link MemberSummary}. */
export function toMemberSummary(user: User): MemberSummary {
  return {
    id: user.id,
    tenantId: user.tenantId,
    email: user.email,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}
