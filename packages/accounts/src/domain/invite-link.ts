// docs/plans/plan-first-run.md Phase 3 — plain data only (architecture rule 4).

/** The link's lifetime. Its own constant: `ACCOUNTS_INVITATION_TTL` stays for
 *  per-person invitations. */
export const INVITE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The one current invite link of a tenant. Never carries the token. Mirrors
 *  `accounts.invite_link` 1:1, minus the hash. */
export interface InviteLink {
  tenantId: string;
  /** Domain a password joiner's email must be in; `null` only on a legacy row (the column is nullable); such a link cannot be used. */
  allowedEmailDomain: string | null;
  createdByUserId: string;
  expiresAt: string;
  createdAt: string;
}

/** What the bootstrapping token lookup returns: the link plus whether its
 *  creator is still an active admin (a link outlives neither). */
export interface ResolvedInviteLink extends InviteLink {
  creatorActiveAdmin: boolean;
}

/** Plain DTO in for `InviteLinkRepository.upsert`; the hash is already hashed. */
export interface NewInviteLink {
  tenantId: string;
  allowedEmailDomain: string | null;
  createdByUserId: string;
  tokenHash: Buffer;
  expiresAt: string;
}

/** Plain DTO in for `InviteLinkRepository.join`. */
export interface InviteLinkJoin {
  tenantId: string;
  /** The hash of the token presented: compared again under the lock. */
  tokenHash: Buffer;
  email: string;
  passwordHash: string;
}
