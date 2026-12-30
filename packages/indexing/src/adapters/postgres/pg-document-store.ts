// Postgres-backed `DocumentStore` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `DocumentStore`, this adapter package provides `PgDocumentStore`).
//
// Accepts the tenant pool map + `TenantResolver` as constructor dependencies
// (architecture rule 5) — this class never constructs its own DB
// connections, mirroring llm-usage/'s `PgUsageRecorder` convention exactly.
//
// `writeDocument` runs the plan's fixed compute-then-persist sequence
// (plan-phase-2.md "Compute-then-persist ordering" step 3) as ONE Postgres
// transaction containing only indexing's own SQL (architecture rule 9): all
// enrich/embed cross-module calls already completed before this method was
// even invoked — this method only ever runs SQL. `VectorStore.upsert`'s
// underlying INSERT is reused here via `insertEmbeddingRow` (see
// embedding-row.ts's doc comment for why this is a shared function rather
// than a call to `PgVectorStore.upsert` itself — that public port method
// resolves its own separate connection, which would nest a second
// transaction inside this one instead of sharing it).

import type { TenantResolver } from "@knowhow/tenancy";

import type {
  CodeContainerFile,
  CodeContainerRef,
  ChunkWrite,
  CodeLanguageDistributionEntry,
  DocumentRef,
  DocumentSourceSummary,
  DocumentWrite,
  FactContextWrite,
  IndexDocumentResult,
  StoredDocument,
  DedupIncoming,
  DedupState,
} from "../../domain/dtos.js";
import { clampDedupTimeoutMs } from "../../domain/dedup.js";
import type { DocumentStore, IngestDedupStore } from "../../domain/ports.js";
import { REINDEX_DEFAULTS_METADATA_KEY, type ReindexDefaults } from "../../domain/reindex-defaults.js";
import { insertEmbeddingRow } from "./embedding-row.js";
import type { PgConnection, TenantPoolMap } from "./pg-pool.js";
import { resolveAndInsertSupersession } from "./supersession-write.js";
import { withTenantScopedConnection } from "./tenant-scoped.js";

// container_key is btrim'd here, the ONE choke point (review pass 2 #3), so ' foo ' is stored as 'foo'
// and matches a 'foo' policy in the guard below, resolve() and the stamp SQL; '' becomes NULL (key-less).
const UPSERT_DOCUMENT_SQL = `
  INSERT INTO documents (tenant_id, source, source_id, source_url, title, content, metadata, ingest_fingerprint, container_key, llm_enrichment, visibility, owner_subject, shared_by, shared_at, expires_at, group_id)
  -- Monotonic toward off (insert AND update): an in-flight ingest that resolved the policy before a
  -- concurrent set(llmEnrichment=false) / tenant-default flip must not stamp the row true. Authority is
  -- the container policy row, else the tenant default, else true.
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULLIF(btrim($9::text), ''), $10 AND COALESCE(
    (SELECT p.llm_enrichment FROM container_indexing_policy p WHERE p.tenant_id = $1 AND p.source = $2 AND p.container_key = NULLIF(btrim($9::text), '')),
    (SELECT t.llm_enrichment_default FROM tenant_indexing_default t WHERE t.tenant_id = $1),
    true
  ), $12, $13, $14, $15::timestamptz, $16::timestamptz, $17::uuid)
  ON CONFLICT (tenant_id, source, source_id)
  DO UPDATE SET
    source_url = EXCLUDED.source_url,
    title = EXCLUDED.title,
    content = EXCLUDED.content,
    metadata = EXCLUDED.metadata,
    ingest_fingerprint = EXCLUDED.ingest_fingerprint,
    -- A key-less write never erases the stored key. Against a row that HAS a stored key it is monotone toward
    -- off (we cannot know that container's policy without the key); against a genuinely key-less row there is no
    -- container policy, so EXCLUDED (already ANDed with the tenant default above) is authoritative and can recover
    -- a row first stamped off by a transient fail-closed ingest.
    container_key = COALESCE(EXCLUDED.container_key, documents.container_key),
    llm_enrichment = CASE WHEN $11::boolean THEN documents.llm_enrichment WHEN EXCLUDED.container_key IS NULL AND documents.container_key IS NOT NULL THEN documents.llm_enrichment AND EXCLUDED.llm_enrichment ELSE EXCLUDED.llm_enrichment END,
    visibility = EXCLUDED.visibility,
    owner_subject = EXCLUDED.owner_subject,
    group_id = EXCLUDED.group_id,
    -- A content rewrite of an already-org row sends no stamp: keep the first one (a private-to-org move still stamps; anything else clears).
    shared_by = CASE WHEN EXCLUDED.visibility = 'org' AND documents.visibility = 'org' AND EXCLUDED.shared_by IS NULL THEN documents.shared_by ELSE EXCLUDED.shared_by END,
    shared_at = CASE WHEN EXCLUDED.visibility = 'org' AND documents.visibility = 'org' AND EXCLUDED.shared_at IS NULL THEN documents.shared_at ELSE EXCLUDED.shared_at END,
    expires_at = COALESCE(EXCLUDED.expires_at, documents.expires_at),
    updated_at = now()
  RETURNING id, xmin::text AS row_version
`;

const SELECT_CHUNK_IDS_FOR_DOCUMENT_SQL = `SELECT id FROM chunks WHERE document_id = $1`;

// Layer 2 (additive): a chunk's propositions are captured ALONGSIDE its own
// id for the same polymorphic (no-FK) embeddings/fact_context cleanup below
// (spec-indexing.md "Cleanup caveat": "Capture the document's current
// chunk/proposition ids"). `propositions` itself DOES cascade automatically
// off `chunks` (a real FK) once DELETE_STALE_CHUNKS_SQL runs — this query
// only exists to find the propositions' own polymorphic embeddings/
// fact_context rows before that cascade fires.
const SELECT_PROPOSITION_IDS_FOR_CHUNKS_SQL = `SELECT id FROM propositions WHERE chunk_id = ANY($1::uuid[])`;

const DELETE_STALE_EMBEDDINGS_SQL = `
  DELETE FROM embeddings WHERE source_type IN ('chunk', 'proposition') AND source_id = ANY($1::uuid[])
`;
const DELETE_STALE_FACT_CONTEXT_SQL = `
  DELETE FROM fact_context WHERE subject_type IN ('chunk', 'proposition') AND subject_id = ANY($1::uuid[])
`;
const DELETE_STALE_CHUNKS_SQL = `DELETE FROM chunks WHERE document_id = $1`;

const INSERT_CHUNK_SQL = `
  INSERT INTO chunks (id, tenant_id, document_id, content, chunk_index, token_count, metadata)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
`;

// Shared by chunk-level AND proposition-level fact_context inserts
// (subject_type parameterized) — Layer 2 widened FactContextWrite to also
// carry effective_from/until/environment/region, which chunk-level rows
// simply leave undefined (bound as null). RETURNING id: chunk inserts ignore
// it; proposition inserts need it as fact_supersessions.superseding_id.
//
// Decision D1 (2026-08-09): `recurrence` bound alongside effective_from/
// until (undefined -> NULL on every chunk-level row, same as those two
// columns). `extra` (Decision D1's `extra.recurrence_hint` fallback) is
// bound here for the FIRST time — no prior INSERT ever wrote it, so it
// always defaulted to '{}' before this change; `factContext.recurrenceHint`
// (a narrow, purpose-built FactContextWrite field, not a generic passthrough
// — see that field's own doc comment) is mapped into the JSONB shape at
// this adapter boundary, never carried as a raw object across the port.
//
// Decision D2 (2026-08-09, docs/plans/plan-context-intelligence.md;
// spec-fact-context.md axis 11): `components` bound directly (never `?? null`
// — `FactContextWrite.components` is NOT-optional, unlike every other
// extraction-only field above, so it always carries a real array, matching
// the column's own `NOT NULL DEFAULT '{}'`).
const INSERT_FACT_CONTEXT_SQL = `
  INSERT INTO fact_context (
    tenant_id, subject_type, subject_id, scopes, scope_source,
    asserted_at, effective_from, effective_until, recurrence, trust_tier, sensitivity, epistemic_status,
    environment, region, extra, components
  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
  RETURNING id
`;

const INSERT_PROPOSITION_SQL = `
  INSERT INTO propositions (id, tenant_id, chunk_id, document_id, content)
  VALUES ($1, $2, $3, $4, $5)
`;

// Layer 2 in-text supersession resolution now lives in the shared
// `resolveAndInsertSupersession` helper (supersession-write.ts), reused by
// Layer 4's `adapters/age/age-graph-store.ts` for a relationship's own
// `supersedesRef` — see that file's header comment for the full reasoning.

const SELECT_CHUNK_IDS_FOR_ABSENT_DOCUMENT_SQL = `
  SELECT c.id
  FROM chunks c
  JOIN documents d ON d.id = c.document_id
  WHERE d.tenant_id = $1 AND d.source = $2 AND d.source_id = $3
`;

// Propositions have their OWN document_id FK (Layer 2's migration), so this
// needs no join through chunks — a direct, narrower lookup.
const SELECT_PROPOSITION_IDS_FOR_ABSENT_DOCUMENT_SQL = `
  SELECT p.id
  FROM propositions p
  JOIN documents d ON d.id = p.document_id
  WHERE d.tenant_id = $1 AND d.source = $2 AND d.source_id = $3
`;

const DELETE_DOCUMENT_SQL = `
  DELETE FROM documents WHERE tenant_id = $1 AND source = $2 AND source_id = $3
`;

const SELECT_DOCUMENT_SOURCE_IDS_SQL = `
  SELECT source_id FROM documents WHERE tenant_id = $1 AND source = $2
`;

const SELECT_STORED_DOCUMENT_SQL = `
  SELECT content, title, source_url, metadata, container_key, llm_enrichment, visibility, owner_subject, group_id::text AS group_id, shared_by, shared_at
  FROM documents
  WHERE tenant_id = $1 AND source = $2 AND source_id = $3
`;

// Backing DocumentSummaryReader/GetDocumentSummaries (docs/plans/plan-
// manage-confluence-index.md WP3). A sourceId with no matching row is
// simply absent from the result set — never an error (see DocumentStore's
// own doc comment on getSummariesByIds).
const SELECT_DOCUMENT_SUMMARIES_BY_IDS_SQL = `
  SELECT source_id, source_url
  FROM documents
  WHERE tenant_id = $1 AND source = $2 AND source_id = ANY($3::text[])
`;

// Backs `listCodeContainerFiles` (docs/plans/plan-code-ast-analysis.md
// Phase 4). `source = 'code'` is a literal, not a bind parameter — this
// method is specifically the code-container read, not a generic
// per-source lookup (mirrors `UPSERT_DOCUMENT_SQL`'s use of literal SQL for
// fixed values elsewhere in this file). `metadata->>'repo'`/`'branch'` match
// the `repo:branch:path` metadata shape `connectors/code` writes
// (packages/connectors/code/src/domain/map-file.ts).
const SELECT_CODE_CONTAINER_FILES_SQL = `
  SELECT id, source_id, content, updated_at, metadata
  FROM documents
  WHERE tenant_id = $1 AND source = 'code' AND metadata->>'repo' = $2 AND metadata->>'branch' = $3
`;

// Backs `listCodeContainers` (docs/plans/plan-code-ast-analysis.md Phase 4,
// "Own scheduling loop at the composition root") — tenant-scoped CONTAINER
// DISCOVERY, distinct from `SELECT_CODE_CONTAINER_FILES_SQL` above (which
// reads one already-known container's files). `DISTINCT` over the same
// `metadata->>'repo'`/`'branch'` shape.
const SELECT_CODE_CONTAINERS_SQL = `
  SELECT DISTINCT metadata->>'repo' AS repo, metadata->>'branch' AS branch
  FROM documents
  WHERE tenant_id = $1 AND source = 'code'
`;

// Backs `getCodeLanguageDistribution` (docs/plans/plan-extend-graph.md Phase
// 6). `source = 'code'` is a literal, not a bind parameter — same convention
// as `SELECT_CODE_CONTAINER_FILES_SQL`/`SELECT_CODE_CONTAINERS_SQL` above.
// `GROUP BY` over `metadata->>'language'`, tenant-scoped.
const SELECT_CODE_LANGUAGE_DISTRIBUTION_SQL = `
  SELECT metadata->>'language' AS language, COUNT(*) AS document_count
  FROM documents
  WHERE tenant_id = $1 AND source = 'code'
  GROUP BY metadata->>'language'
`;

// Backs `listCodeContainerManifestFiles` (Decision 16,
// docs/plans/plan-workstream-d.md Phase 1/2, spec-code-ast-analysis.md
// "Scale" — "Port-shape decision for the tenant-wide read"). Same shape as
// `SELECT_CODE_CONTAINER_FILES_SQL` above, PLUS a basename filter so only the
// (typically 0-1) manifest file(s) per container ever leave Postgres, never
// every file in the container — this is the entire reason this is a new,
// separate query rather than a post-fetch filter over
// `SELECT_CODE_CONTAINER_FILES_SQL`'s own unfiltered result. `split_part(...,
// '/', -1)` (negative `n`, supported since Postgres 14 — this deployment runs
// 16, see infra/ansible/roles/backup/README.md's `postgres:16` reference)
// extracts the basename from `metadata->>'path'` without a second round trip
// or an application-side filter that would still have fetched every file's
// content over the wire first.
// CODE-REVIEW FIX (2026-09-28): the basename-only match above has no path-depth constraint, so a
// nested dependency manifest (e.g. `node_modules/lodash/package.json`, `vendor/acme/composer.json`)
// indexed as an ordinary `source='code'` document (connectors/code's default path filter does not
// exclude these directories — see path-filter.ts's own "never skip" default) would otherwise be
// picked up as if it were the container's OWN manifest, producing a bogus tenant-wide
// `CrossContainerCandidate` for a vendored/transitive package name that a genuinely external import
// elsewhere could then spuriously cross-container-match. Excluding any path with a `node_modules/`
// or `vendor/` directory segment keeps this query scoped to a container's own declared manifests.
//
// CODE-REVIEW FIX (2026-09-28, second pass): the exclusion above only named Node's/PHP's own
// vendored-dependency directory conventions, but `MANIFEST_BASENAMES`
// (tenant-candidate-index-builder.ts) also includes Python's `pyproject.toml`/`setup.py` — and a
// checked-in or connector-synced Python virtualenv (`.venv/`, `venv/`) commonly contains a
// `site-packages/<pkg>/setup.py` for every installed dependency, plus `.tox/`'s own per-environment
// copies. Without excluding these too, the exact same "vendored manifest mistaken for the
// container's own" bug this fix's first pass closed for Node/PHP remains wide open for Python —
// arguably more sensitive here, since this is also the one manifest kind whose extraction dispatches
// to `manifestExtractionRunner`'s worker-thread path (the "setup.py RCE surface" this whole
// workstream exists to harden).
//
// CODE-REVIEW FIX (2026-09-28, third pass): the second pass's own exclusion list included a bare
// `env` alternative alongside `venv`/`.venv`. Unlike `venv`/`.venv` (Python's own `venv` stdlib
// module's fixed, unambiguous default directory names), `env` is also a plausible real path
// segment with no special meaning — e.g. a genuine container-owned package at
// `packages/env/package.json` (an "env" config/environment-handling package, not a rare name) would
// be silently excluded from `listCodeContainerManifestFiles`, so `TenantCandidateIndexBuilder`
// would never register a `CrossContainerCandidate` for it — recreating, for a non-vendored
// manifest, the exact "genuinely resolvable cross-container import silently dropped as external
// with no signal" failure mode this whole exclusion mechanism exists to prevent. Removed the bare
// `env` alternative; `venv`/`.venv` alone already cover Python's own actual convention.
const SELECT_CODE_CONTAINER_MANIFEST_FILES_SQL = `
  SELECT id, source_id, content, updated_at, metadata
  FROM documents
  WHERE tenant_id = $1 AND source = 'code' AND metadata->>'repo' = $2 AND metadata->>'branch' = $3
    AND split_part(metadata->>'path', '/', -1) = ANY($4::text[])
    AND metadata->>'path' !~ '(^|/)(node_modules|vendor|\\.venv|venv|\\.tox|site-packages)/'
`;

// Ingest-dedup lookup (plan-workstream-7.md D11): the stored-row equality is computed by
// Postgres itself, so nothing large crosses the wire and no JS canonical-JSON exists. jsonb
// equality is key-order-insensitive; `$5` is bound as the same JSON text `writeDocument` binds.
// `sha256(convert_to(content,'UTF8'))` matches Node's sha256 over the UTF-8 string.
const SELECT_DEDUP_STATE_SQL = `
  SELECT d.id AS document_id,
         d.ingest_fingerprint,
         (sha256(convert_to(d.content, 'UTF8')) = decode($4, 'hex')
           AND d.title IS NOT DISTINCT FROM $5
           AND d.source_url IS NOT DISTINCT FROM $6
           AND d.metadata = $7::jsonb
           AND d.visibility = $8
           AND d.owner_subject IS NOT DISTINCT FROM $9
           AND d.group_id IS NOT DISTINCT FROM $10::uuid) AS row_matches,
         (SELECT count(*) FROM chunks c WHERE c.document_id = d.id)::int AS chunk_count
  FROM documents d
  WHERE d.tenant_id = $1 AND d.source = $2 AND d.source_id = $3
`;

const CONFIRM_INGEST_SQL = `
  UPDATE documents SET ingest_fingerprint = $4
  WHERE tenant_id = $1 AND id = $2 AND xmin::text = $3
  RETURNING id
`;

const TOUCH_UNCHANGED_SQL = `
  UPDATE documents SET updated_at = now(), expires_at = COALESCE($4::timestamptz, expires_at)
  WHERE tenant_id = $1 AND id = $2 AND ingest_fingerprint = $3
  RETURNING id
`;

/** Default and fallback bound for the lookup's server-side `statement_timeout` (D14/D15). */
export const DEFAULT_DEDUP_STATEMENT_TIMEOUT_MS = 2000;

/**
 * Sets a transaction-local `statement_timeout` via `set_config` (a bound parameter: `SET` cannot
 * take bind params, so no SQL text is interpolated). A non-integer or out-of-range value falls
 * back to the default. Exported so the real-DB timeout case can exercise the exact helper (D14).
 */
export async function applyStatementTimeout(client: PgConnection, timeoutMs: number): Promise<void> {
  await client.query("SELECT set_config('statement_timeout', $1, true)", [
    String(clampDedupTimeoutMs(timeoutMs, DEFAULT_DEDUP_STATEMENT_TIMEOUT_MS)),
  ]);
}

interface StoredDocumentRow {
  content: string;
  title: string | null;
  source_url: string | null;
  metadata: Record<string, unknown>;
  container_key: string | null;
  llm_enrichment: boolean;
  visibility: "org" | "private" | "group";
  owner_subject: string | null;
  group_id: string | null;
  shared_by: string | null;
  shared_at: Date | string | null;
}

interface CodeContainerFileRow {
  id: string;
  source_id: string;
  content: string;
  updated_at: string | Date;
  metadata: Record<string, unknown>;
}

function toIso(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** Thrown when a `source='code'` document's metadata predates (or was
 * corrupted relative to) the `REINDEX_DEFAULTS_METADATA_KEY` convention
 * every `code` document written through `IndexDocument`/`ReindexDocument`
 * carries (app/document-mapper.ts's `buildStoredMetadata`) — a resolver run
 * must never silently derive a resolved edge's `factContext` from missing
 * defaults. */
export class MissingCodeContainerFileMetadataError extends Error {
  constructor(tenantID: string, repo: string, branch: string, sourceID: string) {
    super(
      `cannot list code container files: document metadata is missing required reindex ` +
        `fields for tenant=${tenantID} repo=${repo} branch=${branch} sourceID=${sourceID}`,
    );
    this.name = "MissingCodeContainerFileMetadataError";
  }
}

/**
 * Deletes every `embeddings`/`fact_context` row belonging to the given
 * (already-`chunk`-or-`proposition`-owned) ids. Shared by `writeDocument`'s
 * re-ingestion cleanup and `deleteDocument`'s explicit-before-cascade cleanup
 * (spec-indexing.md "Cleanup caveat"; "DeleteDocument" — both delete the same
 * two polymorphic tables in the same order for the same reason: no FK means
 * nothing cascades automatically). `ids` is expected to already combine both
 * chunk ids and proposition ids — a single UUID never collides across the
 * two, so one combined DELETE per table is enough.
 */
async function deletePolymorphicRows(client: PgConnection, ids: string[]): Promise<void> {
  await client.query(DELETE_STALE_EMBEDDINGS_SQL, [ids]);
  await client.query(DELETE_STALE_FACT_CONTEXT_SQL, [ids]);
}

/** Inserts one `fact_context` row (chunk- or proposition-owned) and returns its generated id. */
async function insertFactContextRow(
  client: PgConnection,
  tenantID: string,
  subjectType: "chunk" | "proposition",
  subjectId: string,
  factContext: FactContextWrite,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(INSERT_FACT_CONTEXT_SQL, [
    tenantID,
    subjectType,
    subjectId,
    factContext.scopes,
    factContext.scopeSource,
    factContext.assertedAt,
    orNull(factContext.effectiveFrom),
    orNull(factContext.effectiveUntil),
    orNull(factContext.recurrence),
    factContext.trustTier,
    factContext.sensitivity,
    factContext.epistemicStatus,
    orNull(factContext.environment),
    orNull(factContext.region),
    JSON.stringify(factContext.recurrenceHint ? { recurrence_hint: factContext.recurrenceHint } : {}),
    factContext.components,
  ]);
  return rows[0]!.id;
}

const orNull = <T>(v: T | undefined): T | null => v ?? null;

function documentParams(tenantID: string, doc: DocumentWrite): unknown[] {
  return [
    tenantID,
    doc.source,
    doc.sourceID,
    doc.sourceUrl,
    doc.title,
    doc.content,
    JSON.stringify(doc.metadata),
    orNull(doc.ingestFingerprint),
    orNull(doc.containerKey),
    doc.llmEnrichment ?? true,
    doc.keepStoredStamp ?? false,
    doc.visibility ?? "org",
    orNull(doc.ownerSubject),
    orNull(doc.sharedBy),
    orNull(doc.sharedAt),
    orNull(doc.expiresAt),
    orNull(doc.groupId),
  ];
}

async function upsertDocumentRow(client: PgConnection, tenantID: string, doc: DocumentWrite): Promise<{ documentId: string; rowVersion: string }> {
  const { rows } = await client.query<{ id: string; row_version: string }>(UPSERT_DOCUMENT_SQL, documentParams(tenantID, doc));
  const row = rows.at(0);
  if (row === undefined) throw new Error("document upsert returned no row");
  return { documentId: row.id, rowVersion: row.row_version };
}

/**
 * Re-ingestion cleanup: capture current chunk AND proposition ids -> delete polymorphic rows (both tables, both subject
 * types) -> delete the chunks themselves (cascades to propositions via a real FK). A brand-new document has no existing
 * chunks, so this is a harmless no-op on first ingestion.
 */
async function deleteStaleChunkRows(client: PgConnection, documentId: string): Promise<void> {
  const { rows: staleChunkRows } = await client.query<{ id: string }>(SELECT_CHUNK_IDS_FOR_DOCUMENT_SQL, [documentId]);
  const staleChunkIds = staleChunkRows.map((row) => row.id);

  let stalePropositionIds: string[] = [];
  if (staleChunkIds.length > 0) {
    const { rows: stalePropositionRows } = await client.query<{ id: string }>(SELECT_PROPOSITION_IDS_FOR_CHUNKS_SQL, [staleChunkIds]);
    stalePropositionIds = stalePropositionRows.map((row) => row.id);
  }

  await deletePolymorphicRows(client, [...staleChunkIds, ...stalePropositionIds]);
  await client.query(DELETE_STALE_CHUNKS_SQL, [documentId]);
}

/** One chunk's row, embedding and fact_context, then each of its propositions (Layer 2, additive). */
async function insertChunkRows(client: PgConnection, tenantID: string, documentId: string, chunk: ChunkWrite): Promise<void> {
  await client.query(INSERT_CHUNK_SQL, [
    chunk.id,
    tenantID,
    documentId,
    chunk.content,
    chunk.chunkIndex,
    chunk.tokenCount,
    JSON.stringify(chunk.metadata),
  ]);

  await insertEmbeddingRow(client, tenantID, "chunk", chunk.id, chunk.embedding, chunk.embeddingModel);
  await insertFactContextRow(client, tenantID, "chunk", chunk.id, chunk.factContext);

  for (const proposition of chunk.propositions) {
    await insertPropositionRows(client, tenantID, documentId, chunk.id, proposition);
  }
}

async function insertPropositionRows(
  client: PgConnection,
  tenantID: string,
  documentId: string,
  chunkId: string,
  proposition: ChunkWrite["propositions"][number],
): Promise<void> {
  await client.query(INSERT_PROPOSITION_SQL, [proposition.id, tenantID, chunkId, documentId, proposition.content]);
  await insertEmbeddingRow(client, tenantID, "proposition", proposition.id, proposition.embedding, proposition.embeddingModel);
  const factContextId = await insertFactContextRow(client, tenantID, "proposition", proposition.id, proposition.factContext);
  if (proposition.supersedesRef !== undefined) {
    await resolveAndInsertSupersession(client, tenantID, factContextId, proposition.supersedesRef);
  }
}


export class PgDocumentStore implements DocumentStore, IngestDedupStore {
  constructor(
    private readonly pools: TenantPoolMap,
    private readonly tenantResolver: TenantResolver,
  ) {}

  /** Snapshot read; can only be stale in the safe direction (D17). Never writes. */
  async getDedupState(
    tenantID: string,
    source: string,
    sourceID: string,
    incoming: DedupIncoming,
    timeoutMs: number,
  ): Promise<DedupState | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      await applyStatementTimeout(client, timeoutMs);
      const { rows } = await client.query<{
        document_id: string;
        ingest_fingerprint: string | null;
        row_matches: boolean;
        chunk_count: number;
      }>(SELECT_DEDUP_STATE_SQL, [
        tenantID,
        source,
        sourceID,
        incoming.contentSha256,
        incoming.title,
        incoming.sourceUrl,
        JSON.stringify(incoming.metadata),
        incoming.visibility ?? "org",
        incoming.ownerSubject ?? null,
        incoming.groupId ?? null,
      ]);
      const row = rows[0];
      if (row === undefined) {
        return null;
      }
      return {
        documentId: row.document_id,
        ingestFingerprint: row.ingest_fingerprint,
        rowMatches: row.row_matches,
        chunkCount: Number(row.chunk_count),
      };
    });
  }

  async confirmIngest(tenantID: string, documentId: string, rowVersion: string, fingerprint: string, timeoutMs: number): Promise<boolean> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      await applyStatementTimeout(client, timeoutMs);
      const { rows } = await client.query(CONFIRM_INGEST_SQL, [tenantID, documentId, rowVersion, fingerprint]);
      return rows.length > 0;
    });
  }

  async touchUnchanged(tenantID: string, documentId: string, fingerprint: string, timeoutMs: number, expiresAt?: string | null): Promise<boolean> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      await applyStatementTimeout(client, timeoutMs);
      const { rows } = await client.query(TOUCH_UNCHANGED_SQL, [tenantID, documentId, fingerprint, expiresAt ?? null]);
      return rows.length > 0;
    });
  }

  async writeDocument(tenantID: string, doc: DocumentWrite): Promise<IndexDocumentResult & { rowVersion: string }> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      // 1. Upsert the documents row on (tenant_id, source, source_id) — the
      // idempotency key (plan-phase-2.md "IndexDocument — upsert, idempotent").
      const { documentId, rowVersion } = await upsertDocumentRow(client, tenantID, doc);
      // 2. Ordered re-ingestion cleanup (spec-indexing.md "Cleanup caveat").
      await deleteStaleChunkRows(client, documentId);
      // 3. Insert the freshly-computed chunks and their derived rows. Every chunk id (and proposition id) was already
      // generated app-side before this transaction started (plan-phase-2.md "Compute-then-persist ordering" step 1), so
      // no row is ever inserted before the row it references.
      for (const chunk of doc.chunks) {
        await insertChunkRows(client, tenantID, documentId, chunk);
      }
      return { documentId, chunksIndexed: doc.chunks.length, rowVersion };
    });
  }

  async deleteDocument(tenantID: string, source: string, sourceID: string): Promise<void> {
    await withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      // Capture chunk AND proposition ids for the polymorphic (no-FK)
      // cleanup BEFORE the documents delete — the documents row's own
      // removal is what makes chunks.document_id's (and propositions'
      // document_id's) ON DELETE CASCADE fire, but embeddings/fact_context
      // never cascade automatically, so they must be deleted explicitly
      // first, in the same transaction (spec-indexing.md "DeleteDocument").
      // Absent document -> empty ids -> every cleanup delete affects zero
      // rows -> the delete below also affects zero rows -> idempotent no-op
      // success, not an error (architecture rule 12).
      const { rows: chunkRows } = await client.query<{ id: string }>(SELECT_CHUNK_IDS_FOR_ABSENT_DOCUMENT_SQL, [
        tenantID,
        source,
        sourceID,
      ]);
      const { rows: propositionRows } = await client.query<{ id: string }>(
        SELECT_PROPOSITION_IDS_FOR_ABSENT_DOCUMENT_SQL,
        [tenantID, source, sourceID],
      );
      const ids = [...chunkRows.map((row) => row.id), ...propositionRows.map((row) => row.id)];

      await deletePolymorphicRows(client, ids);
      await client.query(DELETE_DOCUMENT_SQL, [tenantID, source, sourceID]);
    });
  }

  async listDocumentRefs(tenantID: string, source: string): Promise<DocumentRef[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ source_id: string }>(SELECT_DOCUMENT_SOURCE_IDS_SQL, [
        tenantID,
        source,
      ]);
      return rows.map((row) => ({ sourceID: row.source_id }));
    });
  }

  async getStoredDocument(
    tenantID: string,
    source: string,
    sourceID: string,
  ): Promise<StoredDocument | null> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<StoredDocumentRow>(SELECT_STORED_DOCUMENT_SQL, [
        tenantID,
        source,
        sourceID,
      ]);

      if (rows.length === 0) {
        return null;
      }

      const row = rows[0]!;
      return {
        content: row.content,
        title: row.title,
        sourceUrl: row.source_url,
        metadata: row.metadata,
        containerKey: row.container_key,
        llmEnrichment: row.llm_enrichment,
        visibility: row.visibility,
        ownerSubject: row.owner_subject,
        groupId: row.group_id,
        sharedBy: row.shared_by,
        sharedAt: row.shared_at === null ? null : new Date(row.shared_at).toISOString(),
      };
    });
  }

  async getSummariesByIds(tenantID: string, source: string, sourceIDs: readonly string[]): Promise<DocumentSourceSummary[]> {
    if (sourceIDs.length === 0) {
      // No round trip needed, and `= ANY($3::text[])` against an empty
      // array is well-defined (returns zero rows) but not worth a query.
      return [];
    }
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ source_id: string; source_url: string | null }>(
        SELECT_DOCUMENT_SUMMARIES_BY_IDS_SQL,
        [tenantID, source, sourceIDs as string[]],
      );
      return rows.map((row) => ({ sourceId: row.source_id, sourceUrl: row.source_url }));
    });
  }

  async listCodeContainerFiles(tenantID: string, repo: string, branch: string): Promise<CodeContainerFile[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<CodeContainerFileRow>(SELECT_CODE_CONTAINER_FILES_SQL, [
        tenantID,
        repo,
        branch,
      ]);

      return rows.map((row) => this.toCodeContainerFile(tenantID, repo, branch, row));
    });
  }

  // CODE-REVIEW FIX (2026-09-28): `listCodeContainerFiles` and `listCodeContainerManifestFiles`
  // independently duplicated the identical row-mapping closure (the `reindexDefaults` guard +
  // `CodeContainerFile` DTO construction) verbatim. Hoisted into one shared private method so a
  // future change to the mapping contract (a new metadata field, a changed missing-metadata error)
  // only needs one edit instead of two kept in lockstep by hand.
  private toCodeContainerFile(tenantID: string, repo: string, branch: string, row: CodeContainerFileRow): CodeContainerFile {
    const reindexDefaults = row.metadata[REINDEX_DEFAULTS_METADATA_KEY] as ReindexDefaults | undefined;
    if (!reindexDefaults) {
      throw new MissingCodeContainerFileMetadataError(tenantID, repo, branch, row.source_id);
    }

    return {
      sourceID: row.source_id,
      documentId: row.id,
      path: typeof row.metadata.path === "string" ? row.metadata.path : "",
      language: typeof row.metadata.language === "string" ? row.metadata.language : "",
      content: row.content,
      updatedAt: toIso(row.updated_at),
      contextDefaults: reindexDefaults.contextDefaults,
      assertedAt: reindexDefaults.assertedAt,
    };
  }

  async listCodeContainers(tenantID: string): Promise<CodeContainerRef[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ repo: string | null; branch: string | null }>(
        SELECT_CODE_CONTAINERS_SQL,
        [tenantID],
      );
      // `repo`/`branch` are only ever `null` here if a `source='code'`
      // document was somehow written without either metadata key — should
      // not happen given every code write goes through IndexDocument's own
      // `CodeDocumentMetadata` guard, but skipped defensively rather than
      // surfaced as a malformed container (nothing a resolution run could
      // usefully do with an unnamed container anyway).
      return rows
        .filter((row): row is { repo: string; branch: string } => row.repo !== null && row.branch !== null)
        .map((row) => ({ repo: row.repo, branch: row.branch }));
    });
  }

  async getCodeLanguageDistribution(tenantID: string): Promise<CodeLanguageDistributionEntry[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      const { rows } = await client.query<{ language: string | null; document_count: string }>(
        SELECT_CODE_LANGUAGE_DISTRIBUTION_SQL,
        [tenantID],
      );
      // `language` is only ever `null` here if a `source='code'` document was
      // somehow written without the metadata key — should not happen given
      // every code write goes through IndexDocument's own `CodeDocumentMetadata`
      // guard, but reported as `"unknown"` rather than dropped (unlike
      // `listCodeContainers`' defensive filter above, a telemetry report must
      // never silently under-count a tenant's real document total).
      return rows.map((row) => ({
        language: row.language ?? "unknown",
        documentCount: Number(row.document_count),
      }));
    });
  }

  async listCodeContainerManifestFiles(
    tenantID: string,
    repo: string,
    branch: string,
    basenames: string[],
  ): Promise<CodeContainerFile[]> {
    return withTenantScopedConnection(this.pools, this.tenantResolver, tenantID, async (client) => {
      // Zero basenames -> zero possible matches; skip the round trip rather than issuing a query
      // whose `= ANY('{}')` would trivially return nothing anyway.
      if (basenames.length === 0) {
        return [];
      }

      const { rows } = await client.query<CodeContainerFileRow>(SELECT_CODE_CONTAINER_MANIFEST_FILES_SQL, [
        tenantID,
        repo,
        branch,
        basenames,
      ]);

      // Same row-mapping/`reindexDefaults` guard as `listCodeContainerFiles` above — a
      // `source='code'` document's metadata predating the `REINDEX_DEFAULTS_METADATA_KEY`
      // convention is exactly as much of a caller-facing invariant violation for a manifest read
      // as it is for a full container read (both return the same `CodeContainerFile` DTO).
      return rows.map((row) => this.toCodeContainerFile(tenantID, repo, branch, row));
    });
  }
}
