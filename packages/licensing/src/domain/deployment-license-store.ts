// Driven port, self-hosted mode only (spec-licensing.md Ports, Schema).
// `PostgresDeploymentLicenseStore` (adapters/postgres/) is the sole
// implementation, backing `licensing.deployment_state`'s singleton row.
//
// JUDGMENT CALL (function-signature detail deliberately left open by
// docs/plans/plan-deliver-licensing.md §5): the spec's own Ports block writes
// `read(): Promise<PersistedDeploymentState>`, but Decision 3's "insert a row
// where none existed at boot" `error`-severity log only makes sense if the
// store can represent "no row exists yet" (first-ever boot) distinctly from
// "a row exists." `read()` therefore returns `PersistedDeploymentState | null`
// here — `null` is exactly the signal `RefreshLicenseState` needs to know it
// must INSERT (and log at `error` severity) rather than UPDATE.

export interface PersistedDeploymentState {
  licenseToken: string | null;
  licenseId: string | null;
  notValidSince: Date | null;
  notValidReason: "not_installed" | "invalid_signature" | "expired" | "revoked" | null;
  lastPhoneHomeAt: Date | null;
  lastPhoneHomeResult: "active" | "revoked" | "unreachable" | null;
  /** Generated once at first boot, stable thereafter (2026-08-04 amendment, Decision 2). */
  instanceId: string;
  /** Monotonic watermark bounding effective "now" (2026-08-04 amendment, Decision 1). */
  highestObservedAt: Date;
  /** HMAC over (licenseId, notValidSince, notValidReason) — see ./integrity-tag.ts (2026-08-04 amendment, Decision 3). */
  stateIntegrityTag: string;
}

export interface DeploymentLicenseStore {
  read(): Promise<PersistedDeploymentState | null>;
  write(state: PersistedDeploymentState): Promise<void>;
}
