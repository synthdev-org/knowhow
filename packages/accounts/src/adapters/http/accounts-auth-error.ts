// The AUTHENTICATION axis for accounts/adapters/http (§3.4 "Session
// handshake" / §3.6 "Error -> status mapping" of
// docs/plans/plan-management-plane.md), mirroring
// packages/wiki/src/adapters/http/wiki-auth-error.ts's `WikiAuthError`
// exactly — same shape, same "throw, catch once at the edge, map to a
// status" discipline.
//
// Unlike `WikiAuthError`'s three-reason union, this one deliberately
// collapses to two: "missing" (no session cookie presented at all) vs.
// "unauthenticated" (a cookie was presented but `ResolveSession` returned
// `{ok:false}` — covers expired, revoked, and never-existed alike). Both map
// to the SAME `401` — the plan's §3.6 note is explicit that
// `ResolveSession`'s public contract already collapses expired/revoked/
// missing-session to one outcome, and the transport must not bypass the use
// case to distinguish them for the caller. The two-value split exists only
// so a `console.error`/log call site can note which case fired, never so the
// HTTP response can differ.
export class AccountsAuthError extends Error {
  constructor(readonly reason: "missing" | "unauthenticated") {
    super(`accounts/adapters/http auth failed: ${reason}`);
    this.name = "AccountsAuthError";
  }

  /** Both reasons map to `401` — see this file's header comment for why the
   * distinction is logging-only, never response-shape. */
  get httpStatus(): 401 {
    return 401;
  }
}
