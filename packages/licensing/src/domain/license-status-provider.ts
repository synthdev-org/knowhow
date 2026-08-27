// The one driving port every consumer (mcp-server/, wiki/adapters/http,
// accounts/app) depends on (spec-licensing.md Ports) — none of them know or
// care which `LicenseSource` backs it (Decision 4, architecture rule 14).

import type { LicenseStatus } from "./license-status.js";

export interface LicenseStatusProvider {
  /**
   * Async — the valid/warning/disabled derivation runs at call time against
   * the current clock, never only when state was last refreshed (Ports).
   * `tenantId` is required, never null: every caller checks after tenant
   * resolution, so it always has one.
   */
  getStatus(tenantId: string): Promise<LicenseStatus>;
}
