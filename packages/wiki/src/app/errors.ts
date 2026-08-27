// wiki/app-owned error types. None of these cross a port (architecture rule
// 10 is about port DTOs, not thrown errors) — they are this module's own
// typed failure vocabulary for conditions its use cases detect themselves,
// distinct from whatever a faked/real StructureStore or search/app
// dependency itself throws (architecture rule 12 — callers handle those
// explicitly, they don't originate here).

/** `GetPage`/`ApproveStructureChange`/`RejectStructureChange` — the caller
 * asked for a `wiki.page` row that doesn't exist for this tenant. */
export class PageNotFoundError extends Error {
  constructor(ref: string) {
    super(`wiki/: no page found for ref "${ref}"`);
    this.name = "PageNotFoundError";
  }
}

/** `ObserveStructure`/`ReconcileStructure`/`EvaluateGoLiveReadiness` all need
 * the tenant's `wiki.tenant_config` row (for `accessLevel`, and for
 * `EvaluateGoLiveReadiness`'s `status`) — a tenant with no config row at all
 * is a setup bug upstream (composition-root/admin onboarding), not a
 * degradable condition these use cases should paper over. */
export class TenantConfigNotFoundError extends Error {
  constructor(tenantId: string) {
    super(`wiki/: no wiki.tenant_config row for tenant "${tenantId}" — a tenant must be onboarded before its wiki runs`);
    this.name = "TenantConfigNotFoundError";
  }
}

/** `ApproveStructureChange`/`RejectStructureChange` — the caller referenced a
 * `wiki.structure_change_proposal` id that doesn't exist for this tenant. */
export class ProposalNotFoundError extends Error {
  constructor(proposalId: string) {
    super(`wiki/: no structure_change_proposal found for id "${proposalId}"`);
    this.name = "ProposalNotFoundError";
  }
}

/** `ApproveStructureChange` — a proposal that isn't `pending` can't be
 * (re-)approved or rejected; approval/rejection is a one-way transition
 * (spec-wiki.md "Structure review" step 5). */
export class ProposalNotPendingError extends Error {
  constructor(proposalId: string, status: string) {
    super(`wiki/: structure_change_proposal "${proposalId}" is "${status}", not "pending" — cannot act on it again`);
    this.name = "ProposalNotPendingError";
  }
}

/**
 * `GetPage` — degraded-condition guard (architecture rule 12: "wiki/'s
 * search/app and synthesis calls handle failure/timeout explicitly and
 * degrade... rather than crash"). Thrown internally and caught by `GetPage`
 * itself to produce a degraded `PageContent` (a retrieval-degraded notice
 * body) rather than propagate — exported so a test can assert the exact
 * degraded condition that was hit, without asserting on `GetPage`'s own
 * internal call sequence (rule-testing rule 2).
 */
export class NoSynthesizableContentError extends Error {
  constructor(pageRef: string) {
    super(`wiki/: no current KB content found to synthesize page "${pageRef}" from`);
    this.name = "NoSynthesizableContentError";
  }
}

/**
 * `CreateConfluenceExportConfig`/`UpdateConfluenceExportConfig` (docs/plans/
 * plan-complete-wiki.md Phase 4) — a config-admin write whose input fails
 * write-time validation. Carries the offending field name so a later
 * transport layer can map it to a form error — same contract as
 * `connectors/webhook/domain/errors.ts`'s own `ValidationError` (not
 * imported from there — wiki/ has no module-graph edge to connectors/webhook,
 * same "own copy of the same convention" reasoning that file's own header
 * comment gives for not importing accounts/domain's identical shape).
 */
export class ValidationError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(`Invalid ${field}: ${message}`);
    this.name = "ValidationError";
  }
}

/**
 * `CreateConfluenceExportConfig` when the tenant already has a Confluence
 * export config row (`wiki.confluence_export_config.tenant_id` is the
 * primary key — exactly one row per tenant) — "update the existing one
 * instead of creating a new one," mirrors `OidcConfigAlreadyExistsError`'s
 * identical singleton-per-tenant contract.
 */
export class ConfluenceExportConfigAlreadyExistsError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId} already has a Confluence export configuration — update the existing one instead of creating a new one`);
    this.name = "ConfluenceExportConfigAlreadyExistsError";
  }
}

/**
 * `UpdateConfluenceExportConfig`/`DisableConfluenceExportConfig` when the
 * tenant has no Confluence export config row yet — both operate on the
 * tenant's single existing row and never create one. Mirrors
 * `OidcConfigNotFoundError`'s identical contract for the identical
 * singleton-per-tenant shape.
 */
export class ConfluenceExportConfigNotFoundError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId} has no Confluence export configuration to update or disable`);
    this.name = "ConfluenceExportConfigNotFoundError";
  }
}

/**
 * `UpdateConfluenceExportConfig` — a destination-changing update (`baseUrl`/
 * `spaceKey`/`rootPageId`) rejected because the tenant's export lease is
 * currently held and unexpired (docs/plans/plan-complete-wiki.md Phase 5's
 * "Sequencing note" + a `plan-review` blocking finding, pass 3: changing the
 * destination mid-run could delete page-map rows an in-flight run is still
 * writing to, orphaning newly-created Confluence pages outside the tracked
 * set — the exact "only ever touches the tracked set" safety property
 * Security review relies on). Non-destination-changing fields (`apiToken`/
 * `status`) are unaffected by this check — they don't invalidate in-flight
 * page-map assumptions. Maps to a `409` at the HTTP edge
 * (`accounts/adapters/http/wiki-export-handlers.ts`).
 */
export class ExportInProgressError extends Error {
  constructor(readonly tenantId: string) {
    super(`Tenant ${tenantId}'s Confluence export destination cannot be changed while an export is in progress`);
    this.name = "ExportInProgressError";
  }
}
