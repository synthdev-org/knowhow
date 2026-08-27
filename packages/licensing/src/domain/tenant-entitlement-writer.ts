// The managed-mode write surface (spec-licensing.md Decision 4/5) — three
// narrow methods, not one generic status setter (this repo's established
// "several narrow methods, not one god-call" convention). `accounts/`'s
// `RegisterAccount` is the first v1 caller (`grantTrial`, unconditional of
// `LICENSING_MODE` — Decision 5); `setLapsed`/`clear` have no v1 caller yet
// (Non-goals: the billing/control-plane integration is out of scope).
//
// SECURITY (spec-licensing.md Ports, 2026-08-04): never expose this port on
// any HTTP route reachable by an authenticated end user — its only
// legitimate callers are `RegisterAccount` (in-process) and the
// billing/control-plane integration (network-authenticated, not an
// end-user session). A caller-controlled `expiresAt`/`asOf` on this port
// would be a direct privilege escalation.

export interface TenantEntitlementWriter {
  /** Schedules a FUTURE `notValidSince` with reason `trial_expired` — idempotent via `ON CONFLICT (tenant_id) DO NOTHING` (Decision 5). */
  grantTrial(tenantId: string, expiresAt: Date): Promise<void>;
  setLapsed(tenantId: string, reason: "subscription_lapsed" | "suspended", asOf: Date): Promise<void>;
  /** Renewed/paid — valid again, indefinitely (sets `notValidSince` back to `NULL`). */
  clear(tenantId: string): Promise<void>;
}
