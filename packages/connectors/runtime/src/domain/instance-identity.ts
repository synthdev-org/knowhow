// Instance-scoped document identity (docs/plans/plan-phase-3.md "Sweep-diff
// deletion" — "Instance-scoped document identity (multi-instance collision
// guard)"; spec-connectors.md "Deletion correctness"). Pure. A connector
// emits a BARE `sourceId` (unique only within its own connector instance —
// a Confluence page id is unique within one Atlassian site, not across two);
// the runtime is what qualifies it with the owning `connector_instance`
// before it becomes `indexing/`'s `(tenant, source, source_id)` upsert key,
// so two instances of the same source can never collide.

/**
 * `{connector_instance}:{sourceId}` — the qualified id the runtime hands to
 * `IndexDocument`/`DeleteDocument`/the sweep diff as `sourceID`. `sourceId`
 * remains an opaque `TEXT` on indexing's side (freeze #2 is unchanged); this
 * function is the entirety of the qualification (plan-seams.md's
 * Connector-SPI register row: "no SPI signature change - the qualification
 * is a value convention on the existing field").
 */
export function qualifySourceId(connectorInstance: string, sourceId: string): string {
  return `${connectorInstance}:${sourceId}`;
}

/**
 * The inverse-facing predicate `DeliverManifestReconciliations` (plan-
 * webhook-completion.md Phase 3) uses to filter a tenant's whole
 * `listDocumentRefs` result down to exactly one container's own prefix
 * before diffing — `qualifySourceId`'s own `"${connectorInstance}:"` prefix
 * format, checked rather than reconstructed. Safe against prefix-collision
 * between two different containers because `connectorInstance` is always a
 * canonical UUID (fixed-length, no UUID is a string-prefix of another) — a
 * qualified id `"abc123:..."` never matches `isQualifiedFor(id, "abc")`,
 * even though `"abc"` is a literal string-prefix of `"abc123"`, because this
 * function checks the FULL `"${connectorInstance}:"` delimiter, not a bare
 * substring match.
 */
export function isQualifiedFor(qualifiedId: string, connectorInstance: string): boolean {
  return qualifiedId.startsWith(`${connectorInstance}:`);
}
