// ConfluenceExportConfigAdminService — the concrete `ConfluenceExportConfigAdmin`
// implementation `accounts/app`'s thin wrappers (this same phase) depend on
// (mirrors connectors/webhook/app/webhook-container-admin.ts's
// `WebhookContainerAdminService` — "freezes as the door accounts/app calls
// through"). Composes `CreateConfluenceExportConfig`/`UpdateConfluenceExportConfig`/
// `DisableConfluenceExportConfig` (architecture rule 8 — composition, not
// inheritance/merging) rather than folding their logic into one class; each
// still owns its own write-time validation exactly as documented in its own
// file. This class holds no logic of its own beyond delegating
// `create`/`update`/`disable` to the matching use case's `execute` method.

import { CreateConfluenceExportConfig } from "./create-confluence-export-config.js";
import { DisableConfluenceExportConfig } from "./disable-confluence-export-config.js";
import { UpdateConfluenceExportConfig } from "./update-confluence-export-config.js";
import type { Clock } from "../domain/confluence-export-config.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigAdmin,
  ConfluenceExportConfigStore,
  CreateConfluenceExportConfigInput,
  DisableConfluenceExportConfigInput,
  UpdateConfluenceExportConfigInput,
} from "../domain/confluence-export-config.js";
import type { ConfluenceExportPageMapStore } from "../domain/confluence-export-ports.js";

export interface ConfluenceExportConfigAdminServiceDeps {
  // "hasActiveLease" added this phase (docs/plans/plan-complete-wiki.md
  // Phase 5) — UpdateConfluenceExportConfig's own destination-change lease
  // check needs it; this class passes the whole `deps` object straight
  // through to `new UpdateConfluenceExportConfig(deps)` below (structural),
  // so it must be present here too.
  confluenceExportConfigStore: Pick<ConfluenceExportConfigStore, "insert" | "update" | "disable" | "findByTenantId" | "hasActiveLease">;
  /** Threaded straight through to both `CreateConfluenceExportConfig`/
   *  `UpdateConfluenceExportConfig`, the only two use cases in this module
   *  that ever call `.encrypt()`. */
  confluenceExportCredentialCipher: Pick<ConfluenceExportCredentialCipher, "encrypt">;
  /** New this phase — only `UpdateConfluenceExportConfig` uses it (its own
   *  destination-change page-map cleanup). */
  confluenceExportPageMapStore: Pick<ConfluenceExportPageMapStore, "deleteAllForTenant">;
  clock?: Clock;
  leaseDurationMs?: number;
}

export class ConfluenceExportConfigAdminService implements ConfluenceExportConfigAdmin {
  private readonly createUseCase: CreateConfluenceExportConfig;
  private readonly updateUseCase: UpdateConfluenceExportConfig;
  private readonly disableUseCase: DisableConfluenceExportConfig;

  constructor(deps: ConfluenceExportConfigAdminServiceDeps) {
    this.createUseCase = new CreateConfluenceExportConfig(deps);
    this.updateUseCase = new UpdateConfluenceExportConfig(deps);
    this.disableUseCase = new DisableConfluenceExportConfig(deps);
  }

  // All three use cases above are constructed from the SAME `deps` object
  // (structural — each only picks the narrow slice it declares in its own
  // `*Deps` interface, e.g. `Pick<ConfluenceExportConfigStore, "insert">`
  // for create), so `confluenceExportCredentialCipher` above is satisfied
  // once here rather than duplicated per use case.

  create(input: CreateConfluenceExportConfigInput): Promise<ConfluenceExportConfig> {
    return this.createUseCase.execute(input);
  }

  update(input: UpdateConfluenceExportConfigInput): Promise<ConfluenceExportConfig> {
    return this.updateUseCase.execute(input);
  }

  disable(input: DisableConfluenceExportConfigInput): Promise<void> {
    return this.disableUseCase.execute(input);
  }
}
