// Driven port composed by `ManagedTenantSource` only, managed mode
// (spec-licensing.md Ports, Schema). `PostgresTenantLicenseStore`
// (adapters/postgres/) is the sole implementation, backing
// `licensing.tenant_state`.

export interface PersistedTenantState {
  notValidSince: Date | null;
  notValidReason: "subscription_lapsed" | "suspended" | "trial_expired" | null;
}

export interface TenantLicenseStore {
  /**
   * `null` return means "no row for this tenant" (Decision 4's "no row =
   * valid" asymmetric default vs. self-hosted's `not_installed`) — NOT the
   * same as a missing tenant-context session variable, which the
   * implementation must instead throw for (2026-08-04 amendment, Decision 4:
   * "a missing tenant-context session variable is now a hard error").
   */
  read(tenantId: string): Promise<PersistedTenantState | null>;
  write(tenantId: string, state: PersistedTenantState): Promise<void>;
}
