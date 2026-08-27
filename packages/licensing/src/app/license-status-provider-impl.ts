// The ONE `LicenseStatusProvider` implementation (spec-licensing.md Decision
// 4), reused verbatim by both self-hosted (with `SelfHostedTokenSource`) and
// managed mode (with `ManagedTenantSource`) — mode-agnostic by construction,
// since it only ever talks to the `LicenseSource` port.

import type { Clock } from "../domain/clock.js";
import { deriveLicenseStatus } from "../domain/derive-license-status.js";
import { effectiveNow } from "../domain/effective-now.js";
import type { LicenseSource } from "../domain/raw-entitlement.js";
import type { LicenseStatus } from "../domain/license-status.js";
import type { LicenseStatusProvider } from "../domain/license-status-provider.js";

export interface LicenseStatusProviderImplDeps {
  licenseSource: LicenseSource;
  clock: Clock;
}

export class LicenseStatusProviderImpl implements LicenseStatusProvider {
  constructor(private readonly deps: LicenseStatusProviderImplDeps) {}

  async getStatus(tenantId: string): Promise<LicenseStatus> {
    const raw = await this.deps.licenseSource.resolve(tenantId);
    const systemNow = this.deps.clock.now();
    // Self-hosted's anti-rollback watermark (Decision 1) must be honored on
    // THIS read path too, not just RefreshLicenseState's own writes — a
    // rolled-back host clock must not silently resurrect an expired/disabled
    // license. Managed mode carries no highestObservedAt, so this degrades
    // to systemNow unchanged there.
    const now = effectiveNow(systemNow, raw.highestObservedAt ?? systemNow);
    return deriveLicenseStatus(raw, now);
  }
}
