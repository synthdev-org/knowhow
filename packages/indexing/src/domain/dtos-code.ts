// Split out of dtos.ts (Codacy file-size limit); dtos.ts re-exports everything here, so import paths are unchanged.
import type { CodeFileAnalysis } from "@knowhow/code-analysis";
import type { EmbeddableSourceType, Sensitivity } from "./dtos-query.js";
import type { ContextDefaults } from "./dtos.js";

// Backing `DocumentStore.listCodeContainerFiles` (docs/plans/plan-code-ast-
// analysis.md Phase 4, "DocumentStore-widening prerequisite" — the read
// `resolve-cross-file-edges.ts`'s `CrossFileResolver` orchestration needs:
// every current `source='code'` file in one `(repo, branch)` container,
// tenant-scoped). `content`/`contextDefaults`/`assertedAt` are carried here
// (not just `path`/`language`) so a resolver can read a config file's own
// content (e.g. tsconfig.json) and so the calling file's own
// `contextDefaults`/`assertedAt` are available to `deriveFactContext` for a
// resolved cross-file edge's `factContext`, without a second document fetch.
export interface CodeContainerFile {
  sourceID: string;
  documentId: string;
  path: string;
  language: string;
  content: string;
  updatedAt: string;
  contextDefaults: ContextDefaults;
  assertedAt: string;
}

// Backing `DocumentStore.listCodeContainers` (docs/plans/plan-code-ast-
// analysis.md Phase 4, "Own scheduling loop at the composition root" —
// tenant-scoped CONTAINER DISCOVERY, distinct from `CodeContainerFile` above,
// which reads one already-known container's files).
/** One search hit's ref, as `CandidateHit.ref` carries it. */
export interface ContainerProfileHitRef {
  type: EmbeddableSourceType;
  id: string;
}

export interface ContainerProfileLookupRequest {
  tenantId: string;
  /** The caller's access level: a profile above it is never reported (the same rank check retrieval uses). */
  accessLevel: Sensitivity;
  /** One result page's refs (at most MAX_PROFILE_LOOKUP_REFS are examined). */
  refs: readonly ContainerProfileHitRef[];
}

/** A hit's container profile: `profileDocumentId` is `documents.id`, which survives the profile's upserts. */
export interface ContainerProfilePointer {
  ref: ContainerProfileHitRef;
  profileDocumentId: string;
}

export interface CodeContainerRef {
  repo: string;
  branch: string;
}

// ---------------------------------------------------------------------------
// CodeContainerReader / OffLoopCodeParser DTOs (docs/plans/plan-codebase-
// conventions.md Phase 1, step A) — plain data only (architecture rule 10).
// ---------------------------------------------------------------------------

/** Identifies one container plus the paths the reader must never return (R18). */
export interface CodeContainerScope {
  tenantId: string;
  repo: string;
  branch: string;
  /** POSIX regular expressions (Postgres `~`), matched against the file path; a matching file is
   * excluded in SQL, from every read and count except the sensitivity aggregate (which stays
   * conservative and covers the whole container). Populated by the composition root from the
   * connector's include/exclude config; at most 100 patterns of at most 512 characters. */
  excludePathRegexes: readonly string[];
}

export interface CodeContainerFileMetadata {
  sourceID: string;
  path: string;
  language: string;
  sizeBytes: number;
  /** `documents.ingest_fingerprint`, or the content's sha256 hex when the row has none. */
  contentHash: string;
}

export interface CodeContainerMetadata {
  /** Included (not excluded) files, ordered by path then sourceID, at most the requested cap. */
  files: CodeContainerFileMetadata[];
  /** Included files in the container, before the cap. */
  includedFileCount: number;
  /** True when `includedFileCount` exceeds `files.length` (the file cap cut the list). */
  truncated: boolean;
  /** Most restrictive sensitivity over ALL the container's documents (excluded ones too), the
   * union of their scopes (capped) and their least-trusted tier; `null` only when the container
   * has no documents. */
  contextDefaults: ContextDefaults | null;
}

export interface CodeContainerFileContent {
  sourceID: string;
  content: string;
}

export interface CodeContainerContentBatch {
  files: CodeContainerFileContent[];
  /** Requested ids not returned: absent, excluded, larger than the byte cap, or cut by it. */
  omittedSourceIDs: string[];
}

export interface OffLoopParsedFile {
  sourceID: string;
  analysis: CodeFileAnalysis;
}

export interface OffLoopParseFailure {
  sourceID: string;
  /** `crashed`: no result at all (the worker died on it, or it timed out). `unparsed`: the parser ran and reported failure. */
  reason: "crashed" | "unparsed";
}

export interface OffLoopParseResult {
  /** Ordered by sourceID so the result never depends on input order. */
  parsed: OffLoopParsedFile[];
  failed: OffLoopParseFailure[];
}

// Backing `DocumentStore.getCodeLanguageDistribution` (docs/plans/plan-
// extend-graph.md Phase 6, "Build minimal queryable per-tenant, per-language
// code-corpus telemetry") — a `GROUP BY metadata->>'language'` aggregate over
// `source='code'` documents, tenant-scoped, same narrow-read discipline as
// `listDocumentRefs`/`getSummariesByIds`/`listCodeContainerFiles` above.
export interface CodeLanguageDistributionEntry {
  language: string;
  documentCount: number;
}
