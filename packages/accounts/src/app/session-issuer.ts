// The ONE path that ever mints an `accounts.session` row, shared by `Login`,
// `AcceptInvitation`, `JoinViaInviteLink` and `CompleteSsoLogin`.
//
// Deliberately an internal `app/` helper, NOT a use case and NOT exported
// from this module's barrel (`index.ts`).

import type { Clock } from "../domain/clock.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { SecureTokenGenerator } from "../domain/secure-token-generator.js";
import type { Session } from "../domain/session.js";
import type { SessionStore } from "../domain/session-store.js";
import type { User } from "../domain/user.js";

export interface MintSessionDeps {
  sessionStore: SessionStore;
  secureTokenGenerator: SecureTokenGenerator;
  clock: Clock;
  sessionTtlMs: number;
}

export interface MintSessionResult {
  /** Raw bearer token — returned to the caller once, never stored in this form. */
  token: string;
  session: Session;
}

/**
 * Generates a fresh opaque session token, hashes it at rest, and inserts the
 * `accounts.session` row for `user` — identical behavior to `Login`'s and
 * `AcceptInvitation`'s pre-Phase-1 inline blocks (same token generator, same
 * `hashOpaqueToken`, same `clock.now() + sessionTtlMs` expiry math).
 */
export async function mintSession(user: User, deps: MintSessionDeps): Promise<MintSessionResult> {
  const token = deps.secureTokenGenerator.next();
  const tokenHash = hashOpaqueToken(token);
  const expiresAt = new Date(deps.clock.now().getTime() + deps.sessionTtlMs).toISOString();

  const session = await deps.sessionStore.insert({
    userId: user.id,
    tenantId: user.tenantId,
    tokenHash,
    expiresAt,
  });

  return { token, session };
}
