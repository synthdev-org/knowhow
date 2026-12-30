// Maps across the DocumentIngest port boundary (architecture rule 10 — only
// plain DTOs cross a port; indexing/domain's `Document` is the internal
// value object connectors' `IndexDocumentInput`/`StoredDocument` map to).
//
// JUDGMENT CALL — reindex's missing ContextDefaults/assertedAt (see final
// report): `reindexDocument(tenantID, source, sourceID)` (frozen, freeze #2)
// takes no `contextDefaults`/`assertedAt` parameter, and `StoredDocument`
// (`{ content, title, sourceUrl, metadata }`) carries neither either — yet
// ReindexDocument must re-derive each chunk's `FactContextWrite` from exactly
// those two inputs (plan-phase-2.md "Fact-context container-default
// population"). Neither port's shape is mine to change (DocumentStore/
// DocumentIngest were declared by the parallel domain-stage agent and are
// being built against concurrently by the sibling Postgres-adapter agent).
// Resolution: persist both, alongside `format` — which plan-phase-2.md
// already specifies belongs in `documents.metadata` for exactly this reason
// ("carries `format` so ReindexDocument can reselect the Chunker strategy")
// — under a single reserved, collision-avoiding key in the same JSONB
// `metadata` blob at IndexDocument-time, and read them back out at
// ReindexDocument-time. This is a metadata *content* convention, invisible to
// both frozen port signatures — not a port change.
//
// `REINDEX_DEFAULTS_METADATA_KEY`/`ReindexDefaults` — promoted to
// domain/reindex-defaults.ts (docs/plans/plan-code-ast-analysis.md Phase 4):
// `PgDocumentStore.listCodeContainerFiles` needs this exact same convention
// to parse `contextDefaults`/`assertedAt` back out of `documents.metadata`
// for a `code`-source file, so the reserved key/shape now live in domain/
// (depended on inward by both this file and the adapter) rather than being
// private to this file — see that file's own header comment.

import { normalizeContainerKey } from "../domain/container-indexing-policy.js";
import type { ContextDefaults, Document, DocumentFormat, IndexDocumentInput, StoredDocument } from "../domain/dtos.js";
import { REINDEX_DEFAULTS_METADATA_KEY, type ReindexDefaults } from "../domain/reindex-defaults.js";

/** Builds the `documents.metadata` blob persisted on `IndexDocument`/
 * `ReindexDocument`: the connector's own metadata, plus `format` (top-level,
 * per plan-phase-2.md) plus the reserved reindex-defaults key. */
function buildStoredMetadata(
  inputMetadata: Record<string, unknown>,
  format: DocumentFormat,
  contextDefaults: ContextDefaults,
  assertedAt: string,
): Record<string, unknown> {
  const reindexDefaults: ReindexDefaults = { contextDefaults, assertedAt };
  return {
    ...inputMetadata,
    format,
    [REINDEX_DEFAULTS_METADATA_KEY]: reindexDefaults,
  };
}

/** Maps a connector-facing `IndexDocumentInput` (already `assertedAt`-validated
 * by the caller) to indexing/domain's `Document` value object. */
export function mapInputToDocument(input: IndexDocumentInput, validatedAssertedAt: string): Document {
  const containerKey = normalizeContainerKey(input.containerKey);
  return {
    tenantId: input.tenantId,
    source: input.source,
    sourceID: input.sourceID,
    sourceUrl: input.sourceUrl,
    title: input.title,
    content: input.content,
    format: input.format,
    assertedAt: validatedAssertedAt,
    metadata: buildStoredMetadata(input.metadata, input.format, input.contextDefaults, validatedAssertedAt),
    // A10: matching is on the trimmed key, so store it trimmed (blank = no container).
    ...(containerKey !== undefined ? { containerKey } : {}),
    ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
    ...(input.ownerSubject !== undefined ? { ownerSubject: input.ownerSubject } : {}),
    ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
    ...(input.sharedBy !== undefined ? { sharedBy: input.sharedBy } : {}),
    ...(input.sharedAt !== undefined ? { sharedAt: input.sharedAt } : {}),
    ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
  };
}

/** Thrown when a stored document's metadata predates this convention (or was
 * corrupted) and is missing the fields ReindexDocument needs to recompute. */
export class MissingReindexMetadataError extends Error {
  constructor(tenantID: string, source: string, sourceID: string) {
    super(
      `cannot reindex document: stored metadata is missing required reindex fields ` +
        `for tenant=${tenantID} source=${source} sourceID=${sourceID}`,
    );
    this.name = "MissingReindexMetadataError";
  }
}

/** Maps an already-stored document back to indexing/domain's `Document` value
 * object plus the `ContextDefaults` it was originally ingested with, so
 * `ReindexDocument` can re-run the same chunk -> enrich -> embed ->
 * fact-context sequence over already-stored content with no connector
 * fetch. */
export function mapStoredDocumentToDomain(
  tenantID: string,
  source: string,
  sourceID: string,
  stored: StoredDocument,
): { document: Document; contextDefaults: ContextDefaults } {
  const format = stored.metadata.format as DocumentFormat | undefined;
  const reindexDefaults = stored.metadata[REINDEX_DEFAULTS_METADATA_KEY] as ReindexDefaults | undefined;

  if (!format || !reindexDefaults) {
    throw new MissingReindexMetadataError(tenantID, source, sourceID);
  }

  const document: Document = {
    tenantId: tenantID,
    source,
    sourceID,
    sourceUrl: stored.sourceUrl,
    title: stored.title,
    content: stored.content,
    format,
    assertedAt: reindexDefaults.assertedAt,
    metadata: stored.metadata,
    // The documents.container_key column is the single source of truth (no copy in metadata).
    ...(stored.containerKey ? { containerKey: stored.containerKey } : {}),
    // Reindex preserves the stored visibility/owner (a private note must never be re-written as org).
    ...(stored.visibility !== undefined ? { visibility: stored.visibility } : {}),
    ...(stored.ownerSubject !== undefined ? { ownerSubject: stored.ownerSubject } : {}),
    ...(stored.groupId !== undefined ? { groupId: stored.groupId } : {}),
    ...(stored.sharedBy !== undefined ? { sharedBy: stored.sharedBy } : {}),
    ...(stored.sharedAt !== undefined ? { sharedAt: stored.sharedAt } : {}),
  };

  return { document, contextDefaults: reindexDefaults.contextDefaults };
}
