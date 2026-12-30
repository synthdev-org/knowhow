// UpdateConfluenceExportConfig — implements `ConfluenceExportConfigAdmin.update`.
// Same write-time validation as `CreateConfluenceExportConfig`, plus a
// `ConfluenceExportConfigNotFoundError` when the tenant has no row yet (the
// singleton-per-tenant "update never creates one" contract — mirrors
// `UpdateOidcConfig`/`UpdateWebhookContainer`'s equivalent 404 mapping).
//
// The three mutually exclusive intents for `apiToken`/`status` (see
// `UpdateConfluenceExportConfigInput`'s own doc comment in
// domain/confluence-export-config.ts for the full reasoning): explicit
// `clearApiToken: true` wins over everything else if a caller somehow sends
// both it and `apiToken`; otherwise a provided `apiToken` means "rotate,
// resulting status 'active'"; otherwise (both omitted) means "leave the
// credential AND status unchanged" — which is the one branch that needs the
// CURRENT row's `status` (there is nothing else to fall back to), hence the
// read-before-write below, same shape `UpdateWebhookContainer`'s own header
// comment documents for its analogous read.
//
// SEQUENCING NOTE (docs/plans/plan-complete-wiki.md Phase 4's own
// "Sequencing note," delivered here in Phase 5 once its two dependencies
// exist): a destination-changing update (`baseUrl`/`spaceKey`/`rootPageId`
// actually differ from the current row) does two more things a
// non-destination-changing update (`apiToken`/`status` only) does not:
//   1. Rejected outright with `ExportInProgressError` if the tenant's
//      export lease is currently held and unexpired (a `plan-review`
//      blocking finding, pass 3 — see that error class's own doc comment in
//      errors.ts for the full reasoning). Checked BEFORE the `update` write,
//      using the SAME `current` row this class already reads.
//   2. On a successful update, clears every mapped page for the tenant
//      (`ConfluenceExportPageMapStore.deleteAllForTenant`) — the OLD map's
//      `confluencePageId`s point at pages in the OLD destination (a
//      `plan-review` finding, pass 2): keeping them around would make the
//      next export run misinterpret unrelated pages in the NEW destination
//      as already-tracked.

import { validateConfluenceExportConfigFields } from "./create-confluence-export-config.js";
import { ConfluenceExportConfigNotFoundError, ExportInProgressError } from "./errors.js";
import { DEFAULT_CLOCK, DEFAULT_EXPORT_LEASE_DURATION_MS, type Clock } from "../domain/confluence-export-config.js";
import type { ConfluenceExportCredentialCipher } from "../domain/confluence-export-credential-cipher.js";
import type {
  ConfluenceExportConfig,
  ConfluenceExportConfigStatus,
  ConfluenceExportConfigStore,
  UpdateConfluenceExportConfigInput,
} from "../domain/confluence-export-config.js";
import type { ConfluenceExportPageMapStore } from "../domain/confluence-export-ports.js";

export interface UpdateConfluenceExportConfigDeps {
  confluenceExportConfigStore: Pick<ConfluenceExportConfigStore, "update" | "findByTenantId" | "hasActiveLease">;
  /** Same role as `CreateConfluenceExportConfigDeps.confluenceExportCredentialCipher`
   *  — only `.encrypt` is used on the update path (never `.decrypt`). */
  confluenceExportCredentialCipher: Pick<ConfluenceExportCredentialCipher, "encrypt">;
  /** Only `.deleteAllForTenant` — see this file's own "Sequencing note"
   *  header comment, point 2. */
  confluenceExportPageMapStore: Pick<ConfluenceExportPageMapStore, "deleteAllForTenant">;
  clock?: Clock;
  /** Defaults to `DEFAULT_EXPORT_LEASE_DURATION_MS` — MUST be wired to the
   *  SAME value `RunConfluenceExport` uses (a later phase's composition
   *  root), so this class's lease check agrees with the lease
   *  `RunConfluenceExport` itself claims/releases. */
  leaseDurationMs?: number;
}

function isDestinationChanging(current: ConfluenceExportConfig, input: UpdateConfluenceExportConfigInput): boolean {
  return current.baseUrl !== input.baseUrl || current.spaceKey !== input.spaceKey || current.rootPageId !== input.rootPageId;
}

export class UpdateConfluenceExportConfig {
  constructor(private readonly deps: UpdateConfluenceExportConfigDeps) {}

  async execute(input: UpdateConfluenceExportConfigInput): Promise<ConfluenceExportConfig> {
    // Read first (the "leave unchanged" branch needs the current status), but throw NotFound only after
    // field validation so an invalid field still yields 400 before 404 (mirrors UpdateWebhookContainer).
    const current = await this.deps.confluenceExportConfigStore.findByTenantId(input.tenantId);

    const clearing = input.clearApiToken === true;
    const rotating = !clearing && input.apiToken !== undefined;

    // Clearing wins: an `apiToken` supplied alongside `clearApiToken` is discarded, so not length-validated.
    validateConfluenceExportConfigFields(clearing ? { ...input, apiToken: undefined } : input);

    if (current === null) {
      throw new ConfluenceExportConfigNotFoundError(input.tenantId);
    }

    // 400 and 404 win over the 409 lease check (see the class's "Sequencing note", point 1).
    const destinationChanging = isDestinationChanging(current, input);
    if (destinationChanging) {
      await this.assertNoActiveLease(input.tenantId);
    }

    const status: ConfluenceExportConfigStatus = clearing ? "disabled" : rotating ? "active" : current.status;

    // Encrypt the trimmed value that was length-checked; undefined = leave unchanged (store COALESCEs).
    const apiTokenCiphertext =
      rotating && input.apiToken !== undefined
        ? this.deps.confluenceExportCredentialCipher.encrypt(input.apiToken.trim())
        : undefined;

    const updated = await this.deps.confluenceExportConfigStore.update({
      tenantId: input.tenantId,
      baseUrl: input.baseUrl,
      spaceKey: input.spaceKey,
      rootPageId: input.rootPageId,
      status,
      apiTokenCiphertext,
    });

    if (destinationChanging) {
      // Sequencing note point 2: only after a successful update.
      await this.deps.confluenceExportPageMapStore.deleteAllForTenant(input.tenantId);
    }

    return updated;
  }

  private async assertNoActiveLease(tenantId: string): Promise<void> {
    const clock = this.deps.clock ?? DEFAULT_CLOCK;
    const leaseDurationMs = this.deps.leaseDurationMs ?? DEFAULT_EXPORT_LEASE_DURATION_MS;
    const leaseActive = await this.deps.confluenceExportConfigStore.hasActiveLease(tenantId, clock.now().toISOString(), leaseDurationMs);
    if (leaseActive) {
      throw new ExportInProgressError(tenantId);
    }
  }
}
