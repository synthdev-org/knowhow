// spec-accounts.md "Domain model" — plain data only (architecture rule 4).

import type { Role } from "./role.js";

/**
 * A pending (or resolved) invite for a not-yet-existing user. Mirrors
 * `accounts.invitation` 1:1. `AcceptInvitation` is what creates the actual
 * `User` row (spec-accounts.md Decision log #12) — no `accounts.user` row
 * exists until then.
 */
export interface Invitation {
  id: string;
  tenantId: string;
  email: string;
  /** The role the invitee will hold once accepted. */
  role: Role;
  invitedByUserId: string;
  /**
   * Opaque invite token, hashed at rest via `hashOpaqueToken` — same pattern
   * as `Session.tokenHash`/`PasswordReset.tokenHash` (design principle 4).
   */
  tokenHash: string;
  status: "pending" | "accepted" | "revoked" | "expired";
  expiresAt: string;
  createdAt: string;
}

/**
 * Plain DTO in for `InvitationRepository.insert` (architecture rule 10).
 * `tokenHash` is passed in already hashed (`hashOpaqueToken`) — the raw
 * token is minted by `SecureTokenGenerator` and never stored.
 */
export interface NewInvitation {
  tenantId: string;
  email: string;
  role: Role;
  invitedByUserId: string;
  tokenHash: Buffer;
  expiresAt: string;
}
