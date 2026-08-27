// The driven port with two implementations (spec-licensing.md Decision 4):
// `SelfHostedTokenSource` (adapters, in-process — composes RefreshLicenseState's
// cache) and `ManagedTenantSource` (adapters, in-process — composes
// TenantLicenseStore). `resolve` never throws for "no entitlement recorded" —
// see each implementation's own asymmetric-default handling; it MAY throw for
// a genuine failure (ManagedTenantSource's RLS-mismatch hard error, or a
// Postgres outage past the staleness bound — Decision 4's 2026-08-04
// amendment), which query-time gates (mcp-server/, wiki/adapters/http) must
// handle explicitly (architecture rule 12).

import type { NotValidReason } from "./license-status.js";

export interface RawEntitlement {
  notValidSince: Date | null;
  notValidReason: NotValidReason | null;
  /**
   * The self-hosted anti-rollback watermark (Decision 1's 2026-08-04
   * amendment, `domain/effective-now.ts`) carried across the `LicenseSource`
   * port so `LicenseStatusProviderImpl` can derive status against it instead
   * of the raw system clock. `undefined`/absent for managed mode, which has
   * no watermark concept — its clock is trusted vendor-side infrastructure,
   * not a customer-controlled host clock.
   */
  highestObservedAt?: Date;
}

export interface LicenseSource {
  /**
   * `SelfHostedTokenSource` ignores `tenantId` (Decision 4's interface-
   * uniformity property, unit-tested directly — see Testing implications).
   * `ManagedTenantSource` requires and uses it.
   */
  resolve(tenantId: string): Promise<RawEntitlement>;
}
