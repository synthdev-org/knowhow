// Driven port (architecture rule 3). Sole owner of
// `accounts.oidc_login_attempt` reads/writes (architecture rule 11).

import type { NewOidcLoginAttempt, OidcLoginAttempt } from "./oidc-login-attempt.js";

export interface OidcLoginAttemptRepository {
  /** R8 — the tenant is already known at `StartOidcLogin` time (resolved by
   *  the domain-match lookup that preceded it), so this is an ordinary
   *  RLS-scoped management-path write, not a bootstrapping one. */
  insert(input: NewOidcLoginAttempt): Promise<OidcLoginAttempt>;

  /**
   * R8's callback-time half — a bootstrapping resolution (no tenant context
   * yet; the raw `state` query param is all `CompleteOidcLogin` has —
   * `accounts.resolve_oidc_login_attempt_bound`). Deliberately no `tenantID` param.
   */
  findByStateHash(stateHash: Buffer): Promise<OidcLoginAttempt | null>;

  /** Single-use marker (R8) — sets `consumedAt`, mirrors `SessionStore.revoke`'s idempotent-write shape. */
  markConsumed(tenantId: string, id: string): Promise<boolean>;

  /**
   * The purge sweep's own delete (plan-sso-delivery.md Phase 4 Security
   * review — bounds `oidc_login_attempt`'s steady-state size against
   * unauthenticated `POST /sso/start` abuse). Deletes every row whose
   * `expires_at` is at or before `now` and returns the count deleted, for
   * the scheduler's own per-run logging.
   */
  deleteExpired(now: string): Promise<number>;
}
