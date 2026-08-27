// Typed domain errors (architecture rule 12 — port/use-case failures are
// handled explicitly, never as raw/opaque errors). Mirrors
// packages/accounts/src/domain/errors.ts's `ValidationError` shape exactly —
// NOT imported from there (accounts/ is not a dependency of connectors/webhook
// per tools/module-graph.json; this is its own copy of the same convention,
// same as every other module's hand-rolled tenant-scoped helper).
//
// spec-webhook-connector.md "Management-call error taxonomy": Phase 3's
// accounts/app wrappers (not built here) map a thrown `ValidationError` to
// `{status: 400, body: {error: "validation_failed", field: error.field}}` and
// a thrown `WebhookContainerNotFoundError` to `{status: 404, body: {error:
// "not_found"}}` — this module only needs to carry the right shape (an
// optional `field`) for that later mapping; it must never import
// `accounts/domain` itself (architecture rule 7 — no reaching into another
// module's internals) and it performs no HTTP-status mapping of its own
// (rule 4 — domain/app code must not know about transport status codes).

/**
 * A container-admin write (`CreateWebhookContainer`/`UpdateWebhookContainer`)
 * whose input fails write-time validation (spec-webhook-connector.md
 * "Container config" — "Validation moves from boot time to write time"):
 * a syntactically invalid `fieldMapping` path, a missing required mapping,
 * empty `scopes`, or an out-of-range `trustTier`/`sensitivity`/`format`.
 * Carries the offending field name so a later transport layer can map it to
 * a form error — same contract as `accounts/domain/errors.ts`'s own
 * `ValidationError`.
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
 * `UpdateWebhookContainer`/`DisableWebhookContainer` when the referenced
 * `(tenantId, id)` pair has no row — the management-call error taxonomy's
 * `404` row, "Referenced container_id ... doesn't exist for this tenant".
 */
export class WebhookContainerNotFoundError extends Error {
  constructor(readonly containerId: string) {
    super(`Webhook container "${containerId}" not found`);
    this.name = "WebhookContainerNotFoundError";
  }
}
