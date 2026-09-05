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
    // Read happens before validation out of necessity (this file's header
    // comment: the "leave unchanged" branch needs the CURRENT row's status),
    // but the ConfluenceExportConfigNotFoundError this read can produce is
    // deliberately NOT thrown until after field validation runs, below — a
    // request with both an invalid field and a not-yet-configured tenant
    // must still surface the same 400 validation_failed a create/no-lookup
    // call would give; 404 only wins once the input itself is otherwise
    // well-formed (mirrors UpdateWebhookContainer's identical ordering).
    const current = await this.deps.confluenceExportConfigStore.findByTenantId(input.tenantId);

    const clearing = input.clearApiToken === true;
    const rotating = !clearing && input.apiToken !== undefined;

    // Clearing wins over everything else (see this file's header comment) —
    // a caller that contradictorily also supplies `apiToken` alongside
    // `clearApiToken: true` has it fully discarded below regardless of
    // validity, so it must not be length-validated as if it were going to
    // survive onto the resulting row (mirrors UpdateWebhookContainer's
    // identical treatment of `clearSigningSecret` + `signingSecret`).
    validateConfluenceExportConfigFields(clearing ? { ...input, apiToken: undefined } : input);

    if (current === null) {
      throw new ConfluenceExportConfigNotFoundError(input.tenantId);
    }

    // 400 (validation) and 404 (not-found) both win over the 409 lease
    // check below — this class's OWN "Sequencing note" header comment,
    // point 1, mirrors the same "well-formed/existing-row wins first"
    // ordering the rest of this method already establishes.
    const destinationChanging = isDestinationChanging(current, input);
    if (destinationChanging) {
      const clock = this.deps.clock ?? DEFAULT_CLOCK;
      const leaseDurationMs = this.deps.leaseDurationMs ?? DEFAULT_EXPORT_LEASE_DURATION_MS;
      const leaseActive = await this.deps.confluenceExportConfigStore.hasActiveLease(input.tenantId, clock.now().toISOString(), leaseDurationMs);
      if (leaseActive) {
        throw new ExportInProgressError(input.tenantId);
      }
    }

    let status: ConfluenceExportConfigStatus;
    if (clearing) {
      status = "disabled";
    } else if (rotating) {
      status = "active";
    } else {
      status = current.status;
    }

    let apiTokenCiphertext: Buffer | undefined;
    if (rotating) {
      // Encrypt the TRIMMED value, matching what `validateConfluenceExportConfigFields`
      // actually length-checked — see create-confluence-export-config.ts's identical fix
      // for the full reasoning (a copy-paste artifact with surrounding whitespace must
      // not pass validation but get stored verbatim).
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- `rotating` is only true when `input.apiToken !== undefined`.
      apiTokenCiphertext = this.deps.confluenceExportCredentialCipher.encrypt(input.apiToken!.trim());
    } else {
      apiTokenCiphertext = undefined; // "leave unchanged" (clearing or neither) — the store COALESCEs.
    }

    const updated = await this.deps.confluenceExportConfigStore.update({
      tenantId: input.tenantId,
      baseUrl: input.baseUrl,
      spaceKey: input.spaceKey,
      rootPageId: input.rootPageId,
      status,
      apiTokenCiphertext,
    });

    if (destinationChanging) {
      // This file's own "Sequencing note" header comment, point 2. Runs
      // AFTER the update succeeds — never clears the map on a rejected
      // (validation/not-found/lease-conflict) write.
      await this.deps.confluenceExportPageMapStore.deleteAllForTenant(input.tenantId);
    }

    return updated;
  }
}
