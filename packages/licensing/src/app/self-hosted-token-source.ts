// One of `LicenseSource`'s two implementations (spec-licensing.md Decision
// 4). Purely a thin composition over `RefreshLicenseState`'s in-memory
// cache — no I/O of its own, since `RefreshLicenseState` already did all the
// I/O on its own schedule.

import type { LicenseSource, RawEntitlement } from "../domain/raw-entitlement.js";
import type { RefreshLicenseState } from "./refresh-license-state.js";

export class SelfHostedTokenSource implements LicenseSource {
  constructor(private readonly refreshLicenseState: Pick<RefreshLicenseState, "getCachedRawEntitlement">) {}

  /**
   * Ignores `tenantId` — self-hosted licensing is deployment-wide, not
   * per-tenant (Decision 4's interface-uniformity property, unit-tested
   * directly below).
   */
  async resolve(_tenantId: string): Promise<RawEntitlement> {
    return this.refreshLicenseState.getCachedRawEntitlement();
  }
}
