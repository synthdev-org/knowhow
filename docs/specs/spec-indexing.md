# Indexing — Technical PRD

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `docs/roadmap.md` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

## Overview

This spec defines the **indexing subsystem** of knowhow: the pipeline that turns ingested
documents (from whatever connectors feed it — Confluence, Slack, GitHub, code ASTs, etc.,
each specified separately) into the layered set of searchable artifacts that make retrieval
good, not just present.

It does not cover connectors, the query/search API, or the MCP server surface — those are
separate specs that consume what this one produces. This spec owns: chunking, embedding,
enrichment, the multi-layer index build, and the Postgres/pgvector/Apache AGE schema that
stores all of it.

**Prior art:** this design is a direct descendant of the knowledge-base indexing system in
`justos` (`docs/specs/spec-knowledge.md`, `packages/ingestion/src/knowledge/`). Where this
spec references a concrete technique, that codebase is the reference implementation — read it
before implementing if a section here is ambiguous.

**Fact context:** every fact-shaped artifact this pipeline produces (chunks as a fallback,
propositions, entity relationships) carries a context row — organizational scope, temporal
validity, epistemic status, trust tier, sensitivity, environment, region — so retrieval can
filter and rank on applicability instead of overclaiming. The model, its semantics, and the
retrieval requirements it imposes on the search spec are owned by `spec-fact-context.md`;
this spec owns the implementation (schema below, extraction output contracts, ingest-time
population). If the two disagree, `spec-fact-context.md` wins and this spec is out of date.

**Amended 2026-08-09** (Decisions D1/D2, `docs/plans/plan-context-intelligence.md`): `fact_context`
gains `recurrence`/`components` columns and their `CHECK`s (Data model, "Fact context"), the
Enricher port's `ExtractedContext`/`FactContextWrite` widen to carry them, three new
provider-contract fixtures join the Layer 2 suite, and a new `INDEXING_RECURRING_WINDOWS` kill
switch is documented — see "Fact context"'s "Annual recurring windows and `components`"
subsection below for the full amendment.

**Amended 2026-10-12** (`plan-workstream-3` Phase 1, hybrid lexical + vector
retrieval): "Data model" gains chunk- and proposition-level `fts` tsvector columns (expression
decided by that plan's Phase 2 and landed in migration 0019, Phase 3), and "Alternatives
considered"'s "Contextual BM25" entry is corrected: lexical fusion is adapter-internal to
`indexing/`'s read port (behind `INDEXING_HYBRID_RETRIEVAL`), not a `search/` ranking-policy
decision, matching `spec-search.md` decision 15.

**Amended 2026-10-15** (`plan-workstream-5` Phase 2, vector index + dense-arm
efficiency; O1/O2 decided per the plan's recommendations at the owner's instruction to proceed):
"Scale expectations" replaces the "sub-100ms at 50M" headroom claim with measured figures, and
adds the HNSW query-time parameters (`hnsw.ef_search`, `hnsw.iterative_scan`) and how they
interplay with the dense arm's filters. Code lands in that plan's Phase 3, opt-in; no default
changes and no schema change.

**Amended 2026-10-16** (`plan-workstream-7` Phase 2, ingest dedup / unchanged-skip):
`documents` gains a nullable `ingest_fingerprint` column (migration `0020`), a new "Ingest dedup"
section (after "Apache AGE graph") defines the same-key exact-content skip, `IngestDedupStore`
joins "Ports", and `INDEXING_SKIP_UNCHANGED` / `INDEXING_DEDUP_SALT` are documented. **Status:
shadow built, enforce unbuilt.** Only `INDEXING_SKIP_UNCHANGED=shadow` exists today (decision, stamp
and counters; never an early return). The enforce branch is Phase 4b, built only after a recorded go
verdict from shadow counters; nothing is enabled yet.

**Amended 2026-12-16** (`docs/plans/plan-skip-unchanged-ingest.md`, supersedes the status above):
enforce mode is built (`INDEXING_SKIP_UNCHANGED=true`) for every format including `code`, by owner
decision instead of the D12 go/no-go gate. The image build id left the fingerprint, a document
needing a graph write is stamped after that write succeeds, and a skip still advances `updated_at`.
"Ingest dedup" below describes the result. The switch stays off by default.

**Amended 2026-12-23** (`spec-agent-notes.md`, `docs/plans/plan-agent-notes.md` Phase 0): a new
`DocumentCatalog` read port (below, after `ListDocumentRefs`) serves the new `agent-notes/` module's
caps and listings; `agent-notes` joins `LLM_FORBIDDEN_SOURCES` ("Container indexing policy",
"Hard override for derived sources"); migration `0026_*` adds two indexes for the catalog; the
per-source lists that must stay in sync are decided (A17, below); notes have no supersession.

## Problem statement

Naive RAG embeds raw chunk text and raw query text, then does cosine similarity. This fails
in two specific, well-understood ways:

1. **Vocabulary gap.** The way something is written is not the way someone searches for it. A
   Confluence page about payment timeouts may never say "latency"; an engineer asking about
   latency should still find it. A raw-text embedding of the chunk has no way to represent
   "this chunk is also relevant to the concept of latency."
2. **Wrong altitude.** A flat store of same-sized chunks retrieves well for narrow lookups
   ("what does `Calculate()` return?") and poorly for broad ones ("how does pricing work
   overall?"), because no single chunk contains the answer to the broad question — it's
   spread across many chunks, and their individual embeddings dilute rather than answer it.

Every layer in this spec exists to close one of these two gaps. None of it is enrichment for
its own sake — if a layer doesn't demonstrably improve retrieval for a class of query, it
doesn't belong here.

## Goals

- Retrieve well at multiple altitudes: single fact → passage → topic → corpus-wide theme.
- Retrieve well across vocabulary mismatch, at both index time and query time.
- Make each layer independently switchable — a layer with no data yet degrades to "not
  contributing results," never to an error.
- Keep the index incrementally maintainable: re-ingesting a changed document updates its
  artifacts without a full rebuild, and re-running a batch layer (RAPTOR, communities) is safe
  to do repeatedly.
- **Swap the LLM provider backing enrichment via configuration alone, no code changes.** This
  is a key requirement, not a nice-to-have: development runs against LM Studio (local, no
  cloud dependency, no cost); production runs against AWS Bedrock or GCP Vertex. The same
  prompts, parsing, and business logic must run unmodified against all three.

## Non-goals

- Connector implementations (source-specific fetch/delta logic) and the shared connector
  runtime (scheduling, cursor persistence, retry/backoff, deletion sweeps) — `spec-connectors.md`.
- The query API / MCP tool surface — separate specs: `spec-mcp-server.md` (proposed) fixes the
  MCP tool/resource surface; `spec-search.md` (proposed) fixes the underlying `search/` query
  API, including the concrete `IndexQuery` read-port contract this module implements. Both
  consume the tables this spec defines.
- Answer generation / synthesis — indexing and search return context, never a generated
  answer, matching the `knowledge_ask` pattern in justos.
- Access control / multi-tenancy **mechanism design** — resolved by `spec-tenancy.md`; this
  spec only carries the resulting schema change (`tenant_id` + RLS on every table below). The
  caller-identity/authentication system that resolves `tenant_id` and `access_level` at the
  request boundary remains out of scope, per `spec-tenancy.md`'s Open questions.

## Architecture position

Per `docs/rules/architecture.md`, indexing is its own bounded module. It depends on nothing
above the domain/port line except infrastructure it owns.

**Per `spec-modules.md` (normative for module boundaries): `Embedder`, `Enricher`, and
`ChatModel` are not indexing's own ports.** They are owned by three separate shared modules —
`embedding/`, `enrichment/`, `llm-provider/` — that both `indexing/` and `search/` depend on
(`embedding/`'s `Embedder` identically; `enrichment/` through per-consumer arms — `Enricher`
here at ingest, `QueryRewriter` in `search/` at query time, per `spec-modules.md`'s 2026-07-23
amendment); indexing consumes them across a module boundary and does not implement or house
their adapters. The tree below reflects that split (supersedes an earlier version of this
section that nested `embedding/`/`llm/` under `indexing/adapters/` — see `spec-modules.md`'s
Problem statement for why that was wrong).

```
indexing/
  domain/       Chunk, Proposition, Summary, Community, Entity, EnrichedChunk, FactContext
                value objects;
                port interfaces owned here: Chunker, Tokenizer, GraphStore, VectorStore,
                DocumentStore (Tokenizer + DocumentStore are indexing-internal ports;
                Embedder, Enricher, ChatModel are owned by embedding/, enrichment/,
                llm-provider/ respectively — see note above)
  app/          use cases: IndexDocument, DeleteDocument, ListDocumentRefs, BuildRaptorTree,
                DetectCommunities, ReindexDocument
                (call into embedding/'s Embedder and enrichment/'s Enricher as dependencies
                injected at the composition root — never construct or import their adapters)
  adapters/
    postgres/   VectorStore + DocumentStore relational persistence (documents/chunks/fact_context/...)
                (Tokenizer's adapter also lives under adapters/, loading the pinned embedding tokenizer)
    age/        GraphStore — Apache AGE cypher adapter

embedding/      (spec-modules.md) Embedder port + local embedding model adapter —
                TypeScript, `@xenova/transformers` (transformers.js/ONNX), resolved in
                "Open decisions" below
enrichment/     (spec-modules.md) two per-consumer ports — Enricher (ingest arm, consumed
                here) and QueryRewriter (query arm, consumed by search/) — with one
                implementation, in terms of llm-provider's ChatModel:
                  enricher.ts     single implementation class of both ports — prompts +
                                  response parsing, provider-independent (see "LLM
                                  provider abstraction" below)
llm-provider/   (spec-modules.md) ChatModel port + provider adapters:
                  chat-model/
                    lm-studio.ts    RawChatModel adapter — OpenAI-compatible local server (dev default)
                    bedrock.ts      RawChatModel adapter — AWS Bedrock Converse API (prod)
                    vertex.ts       RawChatModel adapter — GCP Vertex AI (prod)
                    instrumented.ts InstrumentedChatModel — the sole implementer of the public
                                    ChatModel port below; wraps one RawChatModel adapter plus
                                    llm-usage/'s UsageRecorder and an OTel Tracer/Meter, so every
                                    call is tracked structurally (spec-llm-observability.md,
                                    which owns this file's full contract — reproduced here only
                                    where it affects this spec's Enricher/ChatModel ports)
```

Domain code (chunking rules, what a "proposition" is, when a chunk is stale) must not import
`pg`, an HTTP client, or a vendor SDK directly — those live in `adapters/` behind the ports
above. A connector (via `connectors/runtime/`, per `spec-connectors.md` — never a connector
plugin directly) or a search module calls into `indexing/app` use cases; it never writes
`chunks`/`embeddings` rows directly.

**Tenancy (per `spec-tenancy.md`):** every `indexing/app` use case (`IndexDocument`,
`DeleteDocument`, `ListDocumentRefs`, `BuildRaptorTree`, `DetectCommunities`,
`ReindexDocument`) takes a required `tenantID`, threaded
from whichever connector or request triggered it — never inferred or defaulted. Before issuing
any query, `adapters/postgres/` resolves that `tenantID` through `tenancy/`'s `TenantResolver`
port to pick a connection pool (the default shared pool, or a tenant's dedicated one), then
issues `SET LOCAL app.tenant_id` on that connection before any tenant-scoped statement — the
resolve-then-acquire sequence `spec-tenancy.md`'s "Composition root wiring" section defines.
Every row in every table below carries `tenant_id` (see Data model).

### Ports

Ownership follows `spec-modules.md`, not proximity in this document: `Chunker`, `Tokenizer`,
`VectorStore`, `GraphStore`, and `DocumentStore` are owned by `indexing/domain`; `Embedder`,
`Enricher`, and `ChatModel` are owned by `embedding/`, `enrichment/`, and `llm-provider/`
respectively, and reproduced here in full only because indexing's use cases and this spec's five
layers reference them constantly. `Tokenizer` and `DocumentStore` are **indexing-internal ports**
— consumed only by indexing's own domain/use cases, never crossing a module boundary — so unlike
the ports above they are not entries in `plan-seams.md`'s cross-module contract register.

```typescript
// Owned by indexing/domain
interface Chunker {
  chunk(doc: Document): Chunk[]
}

// Owned by indexing/domain — indexing-INTERNAL (not a cross-module contract). Injected into the
// Chunker so token budgeting stays pure domain: the Chunker enforces the embedding context window
// and populates chunks.token_count without importing the embedding tokenizer library (rules 2/4).
// The implementation lives in indexing/adapters and loads the tokenizer for the pinned embedding
// model id (the shared model-id config, same checkpoint the Embedder uses) directly — it does NOT
// route through the embedding/ module, so no new cross-module dependency edge is introduced. Pure,
// deterministic, no I/O in the port itself (the I/O of loading the tokenizer lives in the adapter).
interface Tokenizer {
  countTokens(text: string): number
}

// Owned by embedding/domain (spec-modules.md) — indexing depends on this port, does not implement it
interface Embedder {
  embed(text: string): Promise<number[]>          // returns a fixed-dimension vector
  readonly dimensions: number
  readonly model: string
}

// Owned by enrichment/domain (spec-modules.md) — indexing depends on this port, does not implement it.
// Every method takes a required tenantID (added per spec-llm-observability.md — never inferred,
// same convention every other tenant-scoped call in this system follows) purely for LLM usage
// attribution: Enricher's implementation constructs the richer LlmCallContext { tenantId,
// callSite } internally when it calls down into ChatModel — callers here only ever thread the
// plain tenant id, exactly as indexing/app's use cases already do everywhere else.
interface Enricher {
  enrichChunk(content: string, tenantID: string): Promise<ChunkEnrichment>       // Layer 1
  extractPropositions(content: string, tenantID: string): Promise<ExtractedProposition[]>  // Layer 2
  summarizeCluster(chunks: string[], tenantID: string): Promise<string>          // Layer 3
  extractEntities(content: string, tenantID: string): Promise<EntityExtraction>  // Layer 4
  summarizeCommunity(memberSummaries: string[], tenantID: string): Promise<string>  // Layer 4 (community summary)
}

// Also owned by enrichment/domain — the query-time arm, consumed by search/ and never by
// indexing (spec-modules.md's per-consumer port split, 2026-07-23 amendment; architecture
// rule 14). Implemented by the same single implementation class as Enricher; reproduced here
// only because Layer 5 below documents the technique.
interface QueryRewriter {
  hypotheticalAnswer(question: string, tenantID: string): Promise<string>        // Layer 5 (query-time)
}

// Amended 2026-09-07 (docs/plans/plan-code-ast-analysis.md's Phase 1, sequencing
// spec-code-ast-analysis.md). Owned by code-analysis/domain (spec-modules.md) — indexing
// depends on these ports, does not implement them, same convention as Embedder/Enricher/
// ChatModel above. PROPOSED shape (see spec-code-ast-analysis.md's "Ports" section for the
// full, not-yet-frozen type detail — reproduced here only at the level "Chunking" and "Layer
// 4" below reference).
interface CodeParser {
  supports(language: string): boolean          // true for Tier 1 AND Tier 2 languages
  // One parse call per code document produces everything both the Chunker adapter (AST-based
  // chunk units) and Layer 4's static extraction step (declared symbols + intra-file calls +
  // unresolved imports) need — deliberately one tree walk, not two. Returns null on parse
  // failure (malformed syntax, unsupported construct, or the file exceeds this port's own
  // size/complexity guard) — never throws for a parse-quality reason, see "Failure handling".
  parseFile(content: string, language: string, path: string): CodeFileAnalysis | null
}

// Consumed only by indexing/app's periodic cross-file resolution job (see "Layer 4" below) —
// Tier 1 languages only (TypeScript/JavaScript, PHP, Go, Python); `supports` returns false for
// every Tier 2 language. `repoFiles` is one container's (one repository+branch's) current file
// listing — this port never reaches across containers.
interface CrossFileResolver {
  supports(language: string): boolean
  resolve(
    imports: UnresolvedImport[],
    repoFiles: { path: string; language: string }[],
  ): ResolvedImportEdge[]
}

// Layer 2/4 emit fact context alongside the fact itself — context is only reliably
// inferable at extraction time, with the surrounding text in view (spec-fact-context.md).
// EntityExtraction likewise carries one ExtractedContext per relationship (not per entity —
// an entity is a referent, not a claim).
interface ExtractedProposition {
  content: string
  context: ExtractedContext
}

interface ExtractedContext {
  scopes?: string[]           // explicit in-text override only; omitted = inherit chunk default
  epistemicStatus: 'stated' | 'decided' | 'proposed' | 'opinion' | 'question'
  effectiveFrom?: string      // ISO timestamp
  effectiveUntil?: string
  recurrence?: 'annual'       // Decision D1 (2026-08-09, docs/plans/plan-context-intelligence.md):
                              // requires effectiveFrom AND effectiveUntil both present, span
                              // strictly under 1 year — parsing drops recurrence (not the whole
                              // fact) when either bound is missing, the span is >=1 year, or the
                              // value isn't exactly 'annual' (closed enum). When recurring
                              // phrasing is detected but no usable anchor is extracted, parsing
                              // writes extra.recurrence_hint on the resulting FactContextWrite
                              // instead (spec-fact-context.md axis 2 — new required behavior,
                              // not previously implemented by any code in this repo)
  environment?: string
  region?: string
  components?: string[]       // Decision D2 (2026-08-09): free-form, extraction's own vocabulary
                              // (no registry) — normalized (lowercase/trim/dedupe/printable
                              // allowlist, cap 8x64 chars) and silently dropped when
                              // non-conforming (untrusted LLM output degrades, never errors —
                              // spec-fact-context.md axis 11, Assumption A3)
  sensitivity?: 'public' | 'internal' | 'restricted' | 'confidential'
                              // may only narrow the source default, never widen — enforced
                              // in code as max-restrictiveness, not trusted from the prompt
  supersedesRef?: string      // in-text supersession reference ("replaces the Dec 2025
                              // policy"), resolved to a fact id in a separate lookup step
}

// Enricher is implemented ONCE, in terms of ChatModel. Prompts and response
// parsing live in the Enricher implementation and never vary by provider —
// only ChatModel varies. This is what makes provider swap config-only: see
// "LLM provider abstraction" below.
// Owned by llm-provider/domain (spec-modules.md) — enrichment/'s one Enricher implementation
// is written in terms of this port; indexing never references it directly. The sole
// implementer is InstrumentedChatModel (spec-llm-observability.md), never a raw provider
// adapter directly — that's what makes usage/cost tracking structural rather than
// convention-based. `context` is new (spec-llm-observability.md's required amendment): a plain
// DTO carrying tenantId + which of enrichment's six methods (Enricher's five ingest methods
// or QueryRewriter.hypotheticalAnswer) is calling, used only for usage
// attribution — it never changes generation behavior.
interface ChatModel {
  readonly provider: string                     // 'lm-studio' | 'bedrock' | 'vertex'
  readonly model: string                         // resolved model id/ARN for this provider
  generateJSON<T>(prompt: string, context: LlmCallContext, opts?: { maxTokens?: number }): Promise<T>
}

// Owned by indexing/domain
interface VectorStore {
  upsert(rows: EmbeddingRow[]): Promise<void>
  search(vector: number[], opts: { sourceTypes: SourceType[]; limit: number }): Promise<ScoredRef[]>
}

// Owned by indexing/domain — indexing-INTERNAL relational-persistence port (used by the ingest use
// cases; NOT a cross-module contract, so it is not in plan-seams' cross-module register).
// Implemented by indexing/adapters/postgres. Plain DTOs only (rule 10). Distinct from VectorStore:
// DocumentStore owns the documents/chunks/fact_context relational rows and the single write
// transaction; VectorStore.upsert runs inside that same adapter's transaction to land the embedding
// rows — both are indexing's own SQL, so no cross-module DB transaction is involved (rule 9). All
// cross-module enrich/embed calls complete before writeDocument, outside its transaction.
interface DocumentStore {
  // Single write txn: upsert the documents row on (tenant_id, source, source_id) → run the ordered
  // re-ingestion cleanup → insert the freshly-computed chunks, their embeddings
  // (source_type='chunk', source_id=chunk.id), and one fact_context row per chunk
  // (subject_type='chunk', subject_id=chunk.id). Idempotent: redelivery is harmless.
  writeDocument(tenantID: string, doc: DocumentWrite): Promise<IndexDocumentResult>

  // Real DELETE on the documents row (chunks ON DELETE CASCADE fires); the polymorphic embeddings +
  // fact_context rows are deleted explicitly in the same txn first. Idempotent no-op on absent.
  deleteDocument(tenantID: string, source: string, sourceID: string): Promise<void>

  // Narrow read for the sweep-diff backstop; reads documents only (no join, no context fields).
  listDocumentRefs(tenantID: string, source: string): Promise<DocumentRef[]>

  // Fetch the already-stored content for ReindexDocument; null when absent (→ DocumentNotFound).
  getStoredDocument(tenantID: string, source: string, sourceID: string): Promise<StoredDocument | null>
}

**Amended 2026-09-25** (`docs/plans/plan-extend-graph.md` Phase 6, "Build minimal queryable
per-tenant, per-language code-corpus telemetry"): `DocumentStore` gains a new required method,
`getCodeLanguageDistribution(tenantID: string): Promise<{ language: string; documentCount: number
}[]>` — a `GROUP BY metadata->>'language'` aggregate over `source='code'` documents, tenant-scoped,
following the exact narrow-read discipline of `listDocumentRefs`/`getSummariesByIds`/
`listCodeContainerFiles` (added by earlier phases and not yet reflected in the sketch above). Backs
`tools/get-code-language-telemetry.ts`'s per-tenant, per-language document-count report — the
evidence Workstream B's language-admission bar and Workstream C's usage-ranking read both need. A
tenant with no code documents returns `[]`, never an error.

interface DocumentWrite {                // plain DTO; chunk ids are pre-generated app-side
  source: string
  sourceID: string
  sourceUrl: string | null
  title: string | null
  content: string
  metadata: Record<string, unknown>      // carries `format` so ReindexDocument can reselect the Chunker strategy
  chunks: ChunkWrite[]
}

interface ChunkWrite {
  id: string                             // app-generated; reused verbatim as embeddings.source_id & fact_context.subject_id
  content: string                        // raw, unmodified original — never the prefixed string
  chunkIndex: number
  tokenCount: number
  metadata: Record<string, unknown>      // Layer 1 keys summary/intent/questions when enriched; empty on degrade
  embedding: number[]                    // vector(384) of the prefix-fused string (or raw content, on degrade)
  embeddingModel: string                 // embedder.model, recorded on the embeddings row
  factContext: FactContextWrite          // exactly one per chunk
}

interface FactContextWrite {             // spec-fact-context.md axes 1/4/6; inherited defaults only at MVP.
                                          // Widened (additive, indexing-internal) so the SAME shape also
                                          // carries a Layer 2/4 fact's row once extraction populates the
                                          // optional fields below — chunk-level rows leave them unset/empty.
  scopes: string[]
  scopeSource: 'inherited' | 'explicit'
  assertedAt: string                     // ISO already validated → TIMESTAMPTZ at the boundary
  effectiveFrom?: string                 // ISO; unset on every chunk-level row (no enrichment populates it before Layer 2)
  effectiveUntil?: string
  recurrence?: 'annual'                  // Decision D1 (2026-08-09); unset on every chunk-level row — LLM-extraction-only,
                                          // same treatment as effectiveFrom/effectiveUntil (spec-fact-context.md axis 2)
  trustTier: 1 | 2 | 3
  sensitivity: 'public' | 'internal' | 'restricted' | 'confidential'
  epistemicStatus: 'stated' | 'decided' | 'proposed' | 'opinion' | 'question'
  environment?: string
  region?: string
  components: string[]                   // Decision D2 (2026-08-09); '{}' on every chunk-level row — LLM-extraction-only,
                                          // NOT-optional/defaulted (unlike environment/region) since the column itself
                                          // defaults to '{}' rather than allowing NULL (spec-fact-context.md axis 11)
}

interface StoredDocument { content: string; title: string | null; sourceUrl: string | null; metadata: Record<string, unknown> }
interface DocumentRef { sourceID: string }

// Owned by indexing/domain
interface GraphStore {
  upsertEntities(entities: EntityExtraction, documentId: string): Promise<void>
  detectCommunities(): Promise<CommunityAssignment[]>
  // entityID matches entities.id — never a bare name: entities is unique on
  // (tenant_id, type, name), not name alone, so two different-typed entities can share a
  // name, and a name-only match could silently resolve to the wrong one. spec-mcp-server.md's
  // GetRelated resolves an entity:<uuid> or a bare name (disambiguated by entity_type, or
  // rejected as AMBIGUOUS_REFERENCE if it can't be) to a single entities.id before calling
  // traverse for depth > 1 — the id, not the name, is what crosses this port.
  // relFilter restricts which links.rel values the traversal follows; undefined/empty means no
  // restriction. GetRelated applies the same rel_filter at depth: 1 directly via SQL against
  // `links`, so filtering behaves identically at every depth.
  // accessLevel (added 2026-09-05, fixing a real gap: depth > 1 previously applied NO
  // sensitivity check at all, unlike depth 1's `passesHardFilters`) — a path is walkable only
  // if EVERY hop's mirrored sensitivity is within accessLevel, same "same ... semantics at
  // every depth" guarantee relFilter already had. Enforced via a `sensitivity_rank` property
  // mirrored onto each kb_graph RELATES edge at upsertEntities time and read back per-hop in
  // JS (age-graph-store.ts — the same per-hop-in-JS mechanism relFilter already uses, since
  // AGE 1.6.0-rc0 has no working per-hop predicate syntax).
  // asOf/includeExpired/recurringWindowsEnabled (added, closing this port's own prior
  // "temporal/supersession hard-filtering at depth > 1 remains a known, separate,
  // NOT-yet-closed gap" note): a relationship's effectiveFrom/effectiveUntil/recurrence are
  // now mirrored onto its edge the same way sensitivity_rank is, and enforced per-hop via the
  // same isWithinTemporalWindow predicate depth 1's passesHardFilters already applies — same
  // "every hop must pass" shape as relFilter/accessLevel above. All three are optional,
  // defaulting to "no temporal filtering" (the pre-fix behavior) when asOf is omitted; the one
  // real caller (search/'s neighbors, via IndexQuery) always supplies all three. Supersession
  // is NOT part of this fix and remains permanently out of scope for this port: a links row's
  // fact_context can never actually become a fact_supersessions target (the in-text resolver's
  // candidate pool is proposition-only, and ReconciliationSource only ever enumerates
  // chunk/proposition facts), so depth 1's own passesHardFilters call for links already always
  // passes a hard-coded isSuperseded = false — there is no real supersession state for depth > 1
  // to mirror either.
  traverse(
    entityID: string,
    depth: number,
    relFilter: string[] | undefined,
    accessLevel: Sensitivity,
    asOf?: string,
    includeExpired?: boolean,
    recurringWindowsEnabled?: boolean,
  ): Promise<GraphNode[]>
}

// Owned by indexing/domain. Consumed only by reconciliation/app (spec-reconciliation.md,
// decided/implemented) — architecture rule 14, a distinct consumer relationship from
// IndexQuery (spec-search.md's read port) and from ConflictAdmin below.
interface ReconciliationSource {
  // Seed enumeration for the sweep — a paginated walk of this tenant's fact_context ids,
  // most-recently-asserted first, so a bounded per-run page naturally prioritizes fresher
  // facts. Implementation-necessity addition (not in spec-reconciliation.md's original port
  // sketch, which named only the two reads below) — without an enumeration method the sweep
  // has no way to seed findConflictCandidates at all; added here as the third
  // ReconciliationSource read, same "Bound the work" goal as decision 2's pre-filter.
  listFactIds(req: {
    tenantId: string, limit: number, cursor?: string
  }): Promise<{ items: string[], nextCursor?: string }>

  // Candidate generation — vector-similarity lookup against a fact's own embedding; the
  // adapter handles the embedding comparison internally, reconciliation/ never sees a raw
  // vector. fanIn is entity/link reference count to the same subject (GraphRAG Layer 4).
  findConflictCandidates(req: {
    tenantId: string
    factId: string
    limit: number
  }): Promise<{ factId: string, similarity: number, fanIn: number }[]>

  getFactWithContent(req: { tenantId: string, factId: string }): Promise<FactWithContent | null>

  // Disposition: supersede. Reuses fact_supersessions with detected_by = 'reconciliation';
  // also logs a fact_conflicts row (disposition = 'supersede', status = 'active') in the same
  // transaction, so ConflictAdmin.revertResolution below has a record to act on.
  recordSupersession(req: {
    tenantId: string, supersedingId: string, supersededId: string, reasoning: string
  }): Promise<void>

  // Disposition: split_scope. Narrow-only — rejects newScopes not a subset of the fact's
  // current scopes (mirrors spec-fact-context.md axis 6's sensitivity narrow-only rule).
  // Snapshots the fact's pre-narrowing scopes into the logging fact_conflicts row
  // (previous_scopes) in the same transaction, for revert. `peerFactId` — implementation-
  // necessity addition (2026-08-06 final verification pass), same category as `listFactIds`
  // above: the logging fact_conflicts row needs a genuine pair (fact_a_id/fact_b_id, both
  // NOT NULL), which a single-fact-id signature can never legally supply; the caller
  // (reconciliation/app) always has both facts of the judged pair in hand already, so
  // supplying the other one costs nothing.
  narrowFactScope(req: {
    tenantId: string, factId: string, peerFactId: string, newScopes: string[], reasoning: string
  }): Promise<void>

  // Disposition: unresolved. Idempotent on (factAId, factBId) — a re-run that rediscovers the
  // same unresolved pair does not create a duplicate active row.
  flagConflict(req: {
    tenantId: string, factAId: string, factBId: string, reasoning: string
  }): Promise<void>
}

// Owned by indexing/domain. Consumed only by accounts/'s management-plane wrappers
// (spec-reconciliation.md decision 7) — separate from ReconciliationSource per rule 14, even
// though both read/write fact_conflicts, because a background job and a human admin action are
// different consumer relationships with different failure semantics.
interface ConflictAdmin {
  // Every disposition by default — an admin needs to see automated resolutions to decide
  // whether to revert them, not only pending unresolved flags.
  listConflicts(req: {
    tenantId: string
    disposition?: 'supersede' | 'split_scope' | 'unresolved'
    status?: 'active' | 'dismissed' | 'reverted'
    limit: number, cursor?: string
  }): Promise<{ items: ConflictSummary[], nextCursor?: string }>

  // disposition = 'unresolved', status = 'active' only; rejects otherwise.
  dismissConflict(req: { tenantId: string, conflictId: string, note: string }): Promise<void>

  // disposition = 'supersede' | 'split_scope', status = 'active' only; rejects otherwise.
  // Deletes the fact_supersessions edge, or restores previous_scopes, per disposition.
  revertResolution(req: { tenantId: string, conflictId: string, note: string }): Promise<void>
}

interface FactWithContent { id: string, content: string, context: FactContext }

interface ConflictSummary {
  id: string
  factA: { ref: { type: string, id: string }, excerpt: string }
  factB: { ref: { type: string, id: string }, excerpt: string }
  disposition: 'supersede' | 'split_scope' | 'unresolved'
  reasoning: string
  detectedAt: string
  status: 'active' | 'dismissed' | 'reverted'
  resolvedAt: string | null
}
```

```ts
// Ingest-dedup lookup (see "Ingest dedup"). One narrow port, plain DTOs. PgDocumentStore implements
// it in addition to DocumentStore; IndexDocument takes it as an optional dep (absent = dedup off).
interface IngestDedupStore {
  // null when no row exists for the key. Throws on timeout/infrastructure failure: callers fail
  // open (index normally). timeoutMs is a server-side statement_timeout bound (clamped 1..10000 ms).
  getDedupState(
    tenantID: string, source: string, sourceID: string,
    incoming: { contentSha256: string, title: string | null, sourceUrl: string | null,
                metadata: Record<string, unknown> },
    timeoutMs: number,
  ): Promise<{ documentId: string, ingestFingerprint: string | null,
               rowMatches: boolean, chunkCount: number } | null>

  // Stamps a document written unstamped, after its graph write succeeded. false (no-op) when the
  // row is no longer the version writeDocument returned, so a stamp never describes another write.
  confirmIngest(tenantID: string, documentId: string, rowVersion: string, fingerprint: string,
                timeoutMs: number): Promise<boolean>

  // Bumps updated_at of a skipped document, only while it still carries fingerprint. false: the row
  // changed or is gone since the lookup, so the caller must write.
  touchUnchanged(tenantID: string, documentId: string, fingerprint: string,
                 timeoutMs: number): Promise<boolean>
}
```

`DocumentWrite` gains an optional `ingestFingerprint?: string`; `writeDocument` writes it (or NULL
when absent, which clears a stale stamp) in the same upsert on every write (the one exception is
`keepStoredStamp`, set by a fail-closed policy ingest). `writeDocument` also returns `rowVersion`,
an opaque token for the row as written that only `confirmIngest` consumes; the public
`IndexDocumentResult` and `DocumentStore`'s method set are unchanged.

Adapters implement these; nothing in `domain/` or `app/` references `pg`, AGE cypher syntax,
or a specific embedding library. `embedding/`'s and `enrichment/`'s adapters live in their own
modules' `adapters/` directories, not indexing's (see "Architecture position" above).

## Data model

Postgres 16 (Apache AGE has known incompatibilities with 17+ — pin to 16), extensions
`vector` and `age`.

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS age;
LOAD 'age';
SET search_path = ag_catalog, "$user", public;
SELECT create_graph('kb_graph');
```

### Core tables

```sql
CREATE TABLE documents (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,           -- server-injected, never caller-supplied (spec-tenancy.md)
  source      TEXT NOT NULL,
  source_id   TEXT NOT NULL,           -- OPAQUE to indexing; may be instance-qualified (see note below)
  source_url  TEXT,
  title       TEXT,
  content     TEXT NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ingest_fingerprint TEXT NULL,        -- migration 0020; ingest-dedup stamp, NULL = never stamped (see "Ingest dedup")
  UNIQUE (tenant_id, source, source_id)  -- the upsert key; collision-free across instances (note below)
);

-- Note (normative): `source_id` is an OPAQUE `TEXT` value — indexing never parses or interprets
-- it, only matches on it. For sources that can have multiple instances (two Confluence sites, two
-- Slack workspaces) the connector qualifies it as `{connector_instance}:{sourceId}` so the
-- `(tenant_id, source, source_id)` upsert key stays collision-free across instances (two instances
-- can otherwise emit the same bare `sourceId` for different documents). The qualification is the
-- connector runtime's key composition, invisible to indexing; the key and every port signature
-- above are unchanged — indexing treats `source_id` as an opaque string throughout. This aligns
-- with `plan-phase-3.md`'s instance-scoped-identity decision (`spec-connectors.md`'s runtime).

-- Tenant isolation (spec-tenancy.md decision 1). FORCE is required, not optional — Postgres
-- exempts the table owner from RLS by default, and the application's DB role typically owns
-- its own tables. The same three statements apply verbatim to every table in this schema —
-- shown once here, not repeated per table below.
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON documents
  USING (tenant_id = current_setting('app.tenant_id')::uuid);

ALTER TABLE documents
  ADD COLUMN fts tsvector
  GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, '') || ' ' || content)) STORED;

CREATE INDEX idx_documents_fts     ON documents USING GIN (fts);
CREATE INDEX idx_documents_source  ON documents (tenant_id, source, source_id);
CREATE INDEX idx_documents_updated ON documents (tenant_id, updated_at DESC);

CREATE TABLE chunks (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,         -- +RLS, same pattern as `documents` above
  document_id   UUID NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  content       TEXT NOT NULL,           -- original chunk text, pre-enrichment
  chunk_index   INT  NOT NULL,
  token_count   INT,
  metadata      JSONB NOT NULL DEFAULT '{}',  -- Layer 1's prefix fields, parsed (summary/intent/
                                               -- questions) — see "Layer 1"; metadata.summary is
                                               -- surfaced on search results, not debug-only
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Chunk-level lexical column for the hybrid-retrieval lexical arm (amended 2026-10-12,
-- plan-workstream-3; migration 0019). Config and text source were decided by that
-- plan's Phase 2 measurement: `english` config (stemming/stopwords keep question-shaped queries
-- intact; `simple` regressed aggregate MRR/NDCG), text = content + Layer 1 `summary` +
-- `questions` (`intent` measured, adds nothing). Empty metadata (degraded Layer 1) falls back to
-- content only via coalesce.
ALTER TABLE chunks ADD COLUMN fts tsvector GENERATED ALWAYS AS (
  to_tsvector('english'::regconfig,
    content || ' ' || coalesce(metadata->>'summary', '') || ' ' || coalesce(metadata->>'questions', ''))
) STORED;
CREATE INDEX idx_chunks_fts ON chunks USING GIN (fts);
-- Generated, so no write-path change and no backfill; unlike `documents.fts` (document-granular,
-- never queried) this one is chunk-granular so it can feed candidate-level fusion. Query side:
-- `fts @@ websearch_to_tsquery('english'::regconfig, $queryText)`, ordered by `ts_rank_cd(fts, q)`
-- (adapter-internal to `PgIndexQuery`; Phase 5).

CREATE INDEX idx_chunks_document ON chunks (document_id);
CREATE INDEX idx_chunks_tenant   ON chunks (tenant_id);

-- One table for every embeddable artifact type (chunk, proposition, summary, community).
-- A single HNSW index then covers all layers in one scan.
CREATE TABLE embeddings (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,             -- +RLS, same pattern as `documents` above
  source_type TEXT NOT NULL,             -- 'chunk' | 'proposition' | 'summary' | 'community'
  source_id   UUID NOT NULL,             -- FK into chunks/propositions/summaries/communities
  embedding   vector(384) NOT NULL,
  model       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_embeddings_hnsw
  ON embeddings USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX idx_embeddings_type   ON embeddings (source_type);
CREATE INDEX idx_embeddings_tenant ON embeddings (tenant_id);

CREATE TABLE propositions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,             -- +RLS, same pattern as `documents` above
  chunk_id    UUID NOT NULL REFERENCES chunks (id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  content     TEXT NOT NULL,             -- atomic, coreference-resolved factual statement
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Lexical column (migration 0019, plan-workstream-3). No Layer 1 metadata on this
-- table, so content only; same `english` config as `chunks.fts`. The propositions arm was not
-- measured in Phase 2 (no propositions existed in the spike corpus) — chosen by analogy.
ALTER TABLE propositions
  ADD COLUMN fts tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, content)) STORED;
CREATE INDEX idx_propositions_fts ON propositions USING GIN (fts);

CREATE TABLE summaries (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,             -- +RLS, same pattern as `documents` above
  level       INT  NOT NULL,             -- 0 = direct chunk cluster, increasing = higher altitude
  content     TEXT NOT NULL,
  source      TEXT,                      -- optional source-type filter this summary covers
  chunk_ids   UUID[] NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}',  -- incl. max member sensitivity (see Retrieval interplay)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE entities (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,             -- +RLS, same pattern as `documents` above
  type        TEXT NOT NULL,             -- 'person' | 'service' | 'symbol' | 'concept' | 'file'
  name        TEXT NOT NULL,
  source      TEXT,
  source_id   TEXT,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, type, name)
);

CREATE TABLE communities (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,            -- +RLS, same pattern as `documents` above
  level        INT  NOT NULL,            -- 0 = leaf, increasing = parent communities
  community_id TEXT NOT NULL,            -- Leiden-assigned ID
  title        TEXT,
  content      TEXT NOT NULL,            -- LLM-generated community summary (via enrichment.summarizeCommunity)
  entity_ids   UUID[] NOT NULL,
  metadata     JSONB NOT NULL DEFAULT '{}',  -- incl. max member sensitivity (see Retrieval interplay)
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Generic cross-reference table — any node can link to any other node.
-- Surrogate id (rather than the natural composite key) so fact_context can reference a
-- link row: a relationship is a claim and carries context like any other fact.
CREATE TABLE links (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,             -- +RLS, same pattern as `documents` above
  from_type   TEXT NOT NULL,             -- 'document' | 'chunk' | 'entity'
  from_id     UUID NOT NULL,
  to_type     TEXT NOT NULL,
  to_id       UUID NOT NULL,
  rel         TEXT NOT NULL,             -- 'mentions' | 'references' | 'defined_in' | 'calls' | ...
  weight      FLOAT NOT NULL DEFAULT 1.0,
  metadata    JSONB NOT NULL DEFAULT '{}',
  UNIQUE (tenant_id, from_type, from_id, to_type, to_id, rel)
);

CREATE INDEX idx_links_from ON links (from_type, from_id);
CREATE INDEX idx_links_to   ON links (to_type,   to_id);
```

### Fact context

Schema for the fact-context model — semantics, decision rationale, and the retrieval
requirements are owned by `spec-fact-context.md`; the DDL is maintained here with the rest of
the schema (change both documents together).

```sql
CREATE TABLE fact_context (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,           -- +RLS, same pattern as `documents` above; denormalized
                                          -- from the subject row rather than joined (spec-tenancy.md)
  subject_type  TEXT NOT NULL CHECK (subject_type IN ('proposition', 'link', 'chunk')),
  subject_id    UUID NOT NULL,

  -- organizational scope (multi-valued; 'global' | 'group:<key>' | 'project:<key>')
  scopes        TEXT[] NOT NULL DEFAULT '{global}',
  scope_source  TEXT NOT NULL DEFAULT 'inherited'
                CHECK (scope_source IN ('inherited', 'explicit')),

  -- temporal validity (+ annual recurrence, Decision D1, 2026-08-09 — migration 0014,
  -- docs/plans/plan-context-intelligence.md; DDL-only, no backfill, per Assumption A2)
  asserted_at      TIMESTAMPTZ NOT NULL,   -- when the source stated it (not ingestion time)
  effective_from   TIMESTAMPTZ,            -- NULL = no known start bound; anchor start when recurrence set
  effective_until  TIMESTAMPTZ,            -- NULL = no known end bound; anchor end when recurrence set
  recurrence       TEXT CHECK (recurrence IN ('annual')),  -- v1: 'annual' only (Assumption A1)

  -- epistemic status
  epistemic_status TEXT NOT NULL DEFAULT 'stated'
                   CHECK (epistemic_status IN ('stated', 'decided', 'proposed', 'opinion', 'question')),

  -- source authority (1 = authoritative, 2 = standard, 3 = informal; from source config)
  trust_tier    SMALLINT NOT NULL DEFAULT 2 CHECK (trust_tier IN (1, 2, 3)),

  -- access/sensitivity (hard filter at query time, always)
  sensitivity   TEXT NOT NULL DEFAULT 'internal'
                CHECK (sensitivity IN ('public', 'internal', 'restricted', 'confidential')),

  -- environment + region (free-form; NULL = applies to all)
  environment   TEXT,
  region        TEXT,

  -- components (multi-valued, free-form, extraction-populated, ranking-only; Decision D2,
  -- 2026-08-09 — migration 0015, DDL-only, no backfill, per Assumption A2). NO INDEX: unlike
  -- `scopes` above, no SQL predicate ever touches this column — the overlap test runs in JS,
  -- in search/domain's RankingPolicy, over already hard-filtered, pre-LIMIT candidates
  -- (spec-fact-context.md axis 11; spec-search.md "Ranking model", W_components)
  components    TEXT[] NOT NULL DEFAULT '{}',

  -- deferred-axis hints only (e.g. recurrence_hint, written when recurring phrasing is detected
  -- but no usable anchor is extracted — spec-fact-context.md axis 2) — nothing here is filtered
  -- or ranked on
  extra         JSONB NOT NULL DEFAULT '{}',

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (subject_type, subject_id),

  -- Decision D1: recurrence requires a full, sub-1-year anchor window — forecloses a degenerate
  -- "annual" window spanning a year or more (always-in-window) at write time.
  CHECK (
    recurrence IS NULL
    OR (
      effective_from IS NOT NULL
      AND effective_until IS NOT NULL
      AND effective_until > effective_from
      AND effective_until < effective_from + INTERVAL '1 year'
    )
  )
);

CREATE INDEX idx_fact_context_scopes    ON fact_context USING GIN (scopes);
CREATE INDEX idx_fact_context_effective ON fact_context (effective_from, effective_until);
CREATE INDEX idx_fact_context_asserted  ON fact_context (asserted_at DESC);
CREATE INDEX idx_fact_context_tenant    ON fact_context (tenant_id);

-- Supersession: many-to-many, whole-fact. Written by extraction (in-text explicit only)
-- and by the reconciliation job (spec-reconciliation.md, decided/implemented).
CREATE TABLE fact_supersessions (
  tenant_id      UUID NOT NULL,          -- +RLS, same pattern as `documents` above;
                                          -- denormalized from `superseding_id`'s fact_context row
  superseding_id UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  superseded_id  UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  detected_by    TEXT NOT NULL CHECK (detected_by IN ('in_text', 'reconciliation')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (superseding_id, superseded_id)
);

CREATE INDEX idx_fact_supersessions_superseded ON fact_supersessions (superseded_id);
CREATE INDEX idx_fact_supersessions_tenant      ON fact_supersessions (tenant_id);
```

**Conflict audit log (spec-reconciliation.md, decided/implemented):** an audit log of every
`ConflictJudge` resolution `reconciliation/`'s sweep produces — not only unresolved flags, every
disposition — so `accounts/`'s admin revert use case (`ConflictAdmin`, below) has one table to
act on. Written only via `indexing/app`'s `ReconciliationSource.flagConflict`/`recordSupersession`/
`narrowFactScope` (`reconciliation/` is the caller) and `ConflictAdmin.dismissConflict`/
`revertResolution` (`accounts/` is the caller) — `fact_conflicts` itself is owned by `indexing/`,
same as `fact_supersessions` above.

```sql
CREATE TABLE fact_conflicts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,          -- +RLS, same pattern as fact_supersessions
  fact_a_id       UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  fact_b_id       UUID NOT NULL REFERENCES fact_context (id) ON DELETE CASCADE,
  disposition     TEXT NOT NULL
                  CHECK (disposition IN ('supersede', 'split_scope', 'unresolved')),
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'dismissed', 'reverted')),
  reasoning       TEXT NOT NULL,          -- ConflictJudge's audit-trail output, verbatim
  previous_scopes JSONB,                  -- disposition = 'split_scope' only: snapshot of the
                                           -- narrowed fact's scopes before narrowing, for revert
  narrowed_fact_id UUID REFERENCES fact_context (id) ON DELETE CASCADE,
                                           -- disposition = 'split_scope' only: WHICH of
                                           -- fact_a_id/fact_b_id previous_scopes belongs to.
                                           -- Implementation-necessity addition (2026-08-06 final
                                           -- verification pass) — without it, RevertResolution's
                                           -- split_scope branch has no reliable way to know which
                                           -- fact to restore (a "pick whichever fact's current
                                           -- scopes differ from previous_scopes" heuristic is
                                           -- wrong whenever the untouched peer's own scopes also
                                           -- happen to differ, the common case).
  admin_note      TEXT,                   -- admin-supplied, set on dismiss or revert
  detected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at     TIMESTAMPTZ,            -- set when status leaves 'active'
  -- 'unresolved' rows may move active -> dismissed; 'supersede'/'split_scope' rows may move
  -- active -> reverted; the cross combination is invalid and rejected in code by
  -- DismissConflict/RevertResolution, not by a CHECK.
  CHECK (fact_a_id < fact_b_id),          -- canonical ordering; one row per unordered pair
  CHECK (narrowed_fact_id IS NULL OR narrowed_fact_id = fact_a_id OR narrowed_fact_id = fact_b_id)
);

CREATE INDEX idx_fact_conflicts_tenant  ON fact_conflicts (tenant_id);
CREATE INDEX idx_fact_conflicts_fact_a  ON fact_conflicts (fact_a_id);
CREATE INDEX idx_fact_conflicts_fact_b  ON fact_conflicts (fact_b_id);
CREATE INDEX idx_fact_conflicts_active_unresolved ON fact_conflicts (status)
  WHERE status = 'active' AND disposition = 'unresolved';
```

**Population at ingest (MVP, no LLM):** `IndexDocument` creates one chunk-level
`fact_context` row per chunk from connector-supplied context defaults and document metadata
alone — inherited `scopes`, `trust_tier`, `sensitivity`, and `asserted_at` (the document/
message timestamp, never ingestion time). This makes scope, trust, sensitivity, and staleness
live retrieval signals before any enrichment layer ships. `IndexDocument`'s input carries
these as an explicit context-defaults DTO (`{ scopes, trustTier, sensitivity }`) alongside the
document payload — resolved by the caller from per-container configuration and passed in;
`indexing/app` never looks these up itself. `spec-connectors.md` is the connector spec this
requirement previously described hypothetically: it fixes, per source, the container concept,
delta mechanism, and how `asserted_at` is derived, and requires every container's config to
declare `scopes`, `trust_tier`, and `sensitivity`.

**Ingest result shape — `IndexDocumentResult { documentId: string; chunksIndexed: number }`.**
Both `IndexDocument` and `ReindexDocument` return this DTO — the normative (freeze #2) success
shape. It deliberately carries **no** "enrichment degraded" field: enrichment degradation is
recorded in the `llm-usage` ledger (`spec-llm-observability.md`), so the ingest contract stays
decoupled from enrichment observability. A connector needs only success/failure plus the
document id and chunk count; adding a field to this DTO later is a breaking change to the frozen
port, per `docs/rules/architecture.md`'s "Designing for extraction".

**Connector-driven deletion — `DeleteDocument(tenantID, source, sourceID)`:** idempotent —
deleting an already-absent document is a no-op, not an error, per architecture rule 12's
requirement that mutating port calls be safe to retry. Unlike the upsert path above, this
issues a real `DELETE` against the `documents` row, so `chunks.document_id`'s
`ON DELETE CASCADE` — and every other cascade rooted at `documents` — actually fires here,
removing `chunks`/`propositions` automatically. `embeddings` and `fact_context` rows are
polymorphic (no FK, same as the re-ingestion cleanup above) and are deleted explicitly in the
same transaction before the `documents` row is removed. `spec-connectors.md`'s runtime calls
this both for explicit delta-deletion events and for its sweep-diffing deletion backstop.

**`ListDocumentRefs(tenantID, source) → { sourceID }[]`:** a narrow, purpose-built read use
case (architecture rule 14 — not a widening of the search read port) returning every
currently-indexed `source_id` for a tenant+source. Exists solely to support
`spec-connectors.md`'s sweep-diffing deletion backstop: the runtime diffs this set against a
full source enumeration and issues `DeleteDocument` for whatever's missing. Reads `documents`
only — no join, no ranking, no context fields.

**`DocumentCatalog` (amended 2026-12-23, `spec-agent-notes.md` D7, new read port):** a second narrow,
**indexing-owned** read port for the one new consumer `agent-notes/` (architecture rule 14: a new
consumer gets its own port; `ListDocumentRefs` stays the sweep-diff's). Methods:
`count(tenantId, source, authorPrefix?)`, `exists(tenantId, source, sourceId)` and
`list(tenantId, source, {authorPrefix?, order, limit, cursor})` returning `{sourceId, title, updatedAt}`
(`order` newest-first or oldest; `list` also takes a `disputes` filter for R26). Each is one SQL
statement (`COUNT(*)`, a point lookup, a keyset page through `packages/cursor-codec`); no list of all
refs is ever materialised. The Postgres adapter sits next to `pg-document-store.ts`. **Migration
`0026_*` is unconditional** and adds an index `(tenant_id, source, updated_at DESC)` for newest-first
listing and one on `source_id` with `text_pattern_ops` for the per-author prefix count; the integration
test asserts both plans with `EXPLAIN`. Reads `documents` only, no join, no ranking, no context fields.
Forget reuses `DeleteDocument` unchanged. **Notes have no supersession:** an `agent-notes` document is
replaced by re-pushing the same key, or removed with `forget`; no `supersedesRef` or reconciliation
path applies to the source.

**Population at enrichment (Layers 2/4):** each proposition/link context row is initialized
from its chunk's row, then the `ExtractedContext` fields are overlaid — an explicit in-text
scope *replaces* the inherited default (recorded via `scope_source = 'explicit'`);
sensitivity may only be narrowed. `supersedesRef` values are resolved to existing fact ids in
a separate lookup step and written to `fact_supersessions` with `detected_by = 'in_text'`.
`recurrence` and `components` (Decisions D1/D2, below) are overlaid the same way `effectiveFrom`/
`effectiveUntil`/`environment`/`region` already are: LLM-extraction-only, absent/empty on every
chunk-level row.

**Annual recurring windows and `components` (Decisions D1/D2, 2026-08-09,
`docs/plans/plan-context-intelligence.md`) — amendment applied 2026-08-09:**

- **Migrations `0014_add_fact_context_recurrence.sql` / `0015_add_fact_context_components.sql`**
  — DDL only (Assumption A2): `fact_context` is `FORCE ROW LEVEL SECURITY`'d, so a row-level
  `UPDATE`/backfill inside a migration would be this repo's first and would silently assume a
  superuser migration runner. There is nothing deterministic to backfill regardless — zero
  existing rows carry a recurrence hint or component tags (ground truth, verified against the
  filesystem 2026-08-09). Both columns populate only as documents re-ingest through normal
  sweeps/upserts; until then they are neutral-by-construction on old rows (`recurrence IS NULL`
  ⇒ existing window behavior; `components = '{}'` ⇒ `W_components` neutral, `spec-search.md`).
- **Extraction (Layer 2/4 prompt + parsing):** the prompt is widened to request `recurrence`
  (only when the source states recurring applicability, with its anchor window — never
  requested standalone) and `components` (the source's own subsystem/component terms — no
  registry, free-form) alongside the existing context fields. Parsing is defensive per the
  normal Enricher rule (untrusted LLM output degrades, never errors): `recurrence` is dropped
  (not the whole fact) when either anchor bound is missing, the span is `>= 1` year, or the
  value isn't exactly `'annual'` (closed enum); when recurring phrasing is detected but no
  usable anchor is extracted, parsing now **writes** `extra.recurrence_hint` — new required
  behavior (`spec-fact-context.md` axis 2 corrects its own prose here: this was previously
  described as already happening and was not). `components` values are normalized
  (lowercase/trim/dedupe, printable-character allowlist, cap 8 × 64 chars) and silently dropped
  when non-conforming, per `spec-fact-context.md` axis 11 / Assumption A3.
- **Required provider-contract fixtures (Testing plan, below) — new, required by this
  amendment:** the Layer 2 contract suite (`layer2-propositions.test.ts`'s pattern) gains three
  fixtures exercising this widened contract across every configured provider: a
  seasonal/recurring chunk (asserts `recurrence`/anchor extraction), a component-heavy chunk
  (asserts `components` extraction and normalization), and an invalid-recurrence-value chunk
  (asserts the closed-enum drop behavior — an LLM emitting e.g. `'monthly'` is dropped, never
  stored). These fixtures ship in the same change as the prompt widening, per this repo's
  existing convention (extraction prompt changes and their contract fixtures land together).
- **Config — `INDEXING_RECURRING_WINDOWS` (Assumption A9):** indexing's own namespace (per
  architecture rule 13), on the `enabledUnlessLiterallyFalse` default-on convention
  (`RECONCILIATION_ENABLED`'s pattern, `apps/server/src/config/`) — the runtime kill switch for
  the recurring-window filter (`isWithinRecurringWindow`, both the JS and SQL paths). This is
  the plan's only new *exclusion-capable* behavior, so it gets a dedicated off-switch where the
  filter lives: off ⇒ `recurrence` is ignored and rows fall back to plain fixed-window semantics
  (pre-D1 behavior — out-of-season *and* out-of-year excluded), so a month-day bug that wrongly
  hides in-season facts is mitigable in config, not only by revert-and-redeploy.

**Cleanup caveat — no automatic cascade fires on re-ingestion.** `documents` is upserted in
place (`ON CONFLICT ... DO UPDATE`, below) — the row is never deleted, so `chunks.document_id`'s
`ON DELETE CASCADE` (and every other cascade rooted at `documents`) never triggers during
re-ingestion; it only fires when a document is actually deleted (e.g. connector-driven
removal). Re-ingestion cleanup is therefore an explicit, ordered sequence the Postgres adapter
runs itself, in one transaction, before inserting freshly-chunked content:

1. Capture the document's current `chunk`/`proposition` ids.
2. `DELETE FROM embeddings WHERE source_type IN ('chunk','proposition') AND source_id = ANY($ids)`
   and `DELETE FROM fact_context WHERE subject_type IN ('chunk','proposition') AND subject_id =
   ANY($ids)` — both `source_id`/`subject_id` are polymorphic (no FK), so nothing cascades here
   automatically. `fact_supersessions` rows pointing at the deleted `fact_context` rows *do* then
   cascade automatically, since that FK is real (`ON DELETE CASCADE`).
3. `DELETE FROM chunks WHERE document_id = $1` — this **does** cascade automatically to
   `propositions` (a real FK: `propositions.chunk_id REFERENCES chunks (id) ON DELETE CASCADE`).

**Duplicate/update handling:** `documents` enforces `UNIQUE (tenant_id, source, source_id)`.
Re-ingestion does `ON CONFLICT ... DO UPDATE SET source_url = EXCLUDED.source_url, title =
EXCLUDED.title, content = EXCLUDED.content, metadata = EXCLUDED.metadata, updated_at = now()`
on the `documents` row — refreshing every re-derivable column, not just `content`, so a renamed
source page/issue/channel doesn't leave a stale title or a dead "view source" link behind
forever — then runs the explicit cleanup sequence above before rebuilding
`chunks`/`embeddings`/`propositions`/`fact_context`/`fact_supersessions` from the new content. A
document's `updated_at` is the signal that everything downstream (chunks → embeddings →
propositions; and eventually its cluster/community membership) needs recomputation.

### Apache AGE graph

Entities of any `entities.type` (person/service/symbol/concept/file) and their relationships —
e.g. AST call graphs, if a code connector feeds this subsystem, but not limited to code — are
mirrored into the `kb_graph` property graph for multi-hop traversal that would be expensive as
recursive SQL. Nodes/edges use one generic label each, not a per-type label, so the graph doesn't
need a schema migration every time a new `entities.type` is introduced:

```sql
SELECT * FROM cypher('kb_graph', $$
  CREATE (:Entity { id: $id, type: $type, name: $name, source: $source })
$$) AS (v agtype);

SELECT * FROM cypher('kb_graph', $$
  MATCH (a:Entity { id: $from_id }), (b:Entity { id: $to_id })
  CREATE (a)-[:RELATES { rel: $rel, weight: $weight }]->(b)
$$) AS (e agtype);
```

`entities`/`links` in relational form are the fallback/portability copy — if AGE needs to be
swapped for a dedicated graph DB later, the relational tables are the migration source of
truth, not the graph.

## Ingest dedup

*(Decided in `plan-workstream-7`, amended by `plan-skip-unchanged-ingest.md`, 2026-12-16.
**Status: shadow and enforce built; off by default.**)*

With the switch off, nothing compares a document to any earlier version of itself: connectors deliver at-least-once
and every sweep re-feeds every live document, so every sweep re-enriches and re-embeds unchanged
content (LLM and embedding cost). This section defines the **same-key, exact-content-hash** skip that
removes that work for an unchanged re-delivery, and the shadow mode that measures how much it would
save without skipping anything.

### Dedup vs supersession vs reconciliation (D1)

| Relation | Mechanism | Writes |
|---|---|---|
| **Equivalent** (same content, same derived-row inputs) | this section: skip the redundant work | `documents.updated_at` only |
| **Replaced** (explicit in-text ref) | `fact_supersessions` at ingest | `fact_supersessions` |
| **Disagree** (no explicit ordering) | `reconciliation/` weekly sweep | `fact_conflicts` |

Rules: (1) anything differing in a fact-bearing token is never "equivalent"; (2) dedup never writes
or reads `fact_supersessions`/`fact_conflicts`, and a document whose write carries any in-text
`supersedesRef` is never skipped (D4(b)); (3) a same-key re-ingest with changed content is
replace-on-reindex, never a skip. Cross-referenced from `spec-fact-context.md` and
`spec-reconciliation.md`.

### Mechanism

- **Switch (D2): `INDEXING_SKIP_UNCHANGED`**, default off. `shadow`: the whole dedup block runs and
  counts `shadow_would_skip` where enforce would skip, but the document is **always written** and
  stamped as enforce would. `true` (enforce): an `unchanged` document is skipped. Anything else is
  off. No background job, loop or scheduler.
- **The skip (touch, not ignore; replaces D18).** In enforce mode an `unchanged` verdict calls
  `touchUnchanged` (`updated_at = now()`, conditional on the stamp still matching) and returns
  `{documentId, chunksIndexed}`: no chunking, enrichment, embedding, document write or graph write
  (policy resolution, and the AST parse for code, still run first). Because `updated_at` advances,
  `ResolveCrossFileEdges` still re-resolves a skipped file after its import target changes, and
  `updated_at` readers see no change. A touch that returns false (row changed or deleted meanwhile)
  or throws falls through to the full write, counted `write_touch_missed`.
- **The stamp.** `documents.ingest_fingerprint` is persisted by `writeDocument` in the same single
  `INSERT ... ON CONFLICT DO UPDATE` as the content columns (D17), so for any interleaving of
  concurrent writers (two deliveries of one changed document, or a fingerprinted writer and a
  fingerprint-less one such as `ReindexDocument` or an old binary) the committed row's stamp is
  always the stamp of the committed row's content, or NULL. `getDedupState` is a snapshot read that
  can only be stale in the safe direction. NULL always takes the full write: today's behaviour and
  the recovery path.
- **Fingerprint (A2, D5).** `sha256` over `JSON.stringify` of an array of strings (uniquely
  decodable; `node:crypto`, no new dependency): `contentSha256` of the **raw** content (no
  normalization; a whitespace-only change is a real change), `format`, `ContextDefaults`
  (`sensitivity`, sorted `scopes`, `trustTier`), `assertedAt`, `Embedder.model`, the effective
  indexing policy (see the per-container policy section), the chunker strategy id (which, as wired,
  includes the resolved chunker overrides), the salt and, when present, `containerKey`. Pure
  functions live in `indexing/domain/dedup.ts`.
- **A deploy does not re-process (replaces D16).** There is no build id. Re-processing happens when
  content, title/URL/metadata, context defaults, indexing policy, chunker settings, embedding model
  or `INDEXING_DEDUP_SALT` change. A change to the chat model, prompts, chunker code, a parser or a
  grammar is invisible to the fingerprint and needs a salt bump.
- **Salt (D6).** `INDEXING_DEDUP_SALT` is an operator-set string replacing the LLM model id in the
  fingerprint: trimmed, max 128 chars, else a startup error. Not a secret, no entropy requirement;
  the one permitted salt-derived log value is `first 8 hex of sha256(salt)` at startup. With enforce
  on, swapping the chat model does **not** re-enrich unchanged documents until the salt changes.
  Bumping it makes the next sweep re-enrich everything.
- **Decision (A2, D4(d), D11).** `decideDedup` returns `unchanged` iff the stamp is non-NULL, equals
  the incoming fingerprint, `rowMatches`, **and the stored `chunkCount > 0`**; otherwise a write with
  reason `no_state | fingerprint_null | fingerprint_changed | stored_row_mismatch | no_chunks`
  (checked in that precedence, so `stored_row_mismatch` means "same pipeline, row differs").
  `rowMatches` is computed **inside Postgres** (D11) so no stored content crosses the wire and no
  JS canonical-JSON exists: `sha256(convert_to(content,'UTF8')) = decode($hash,'hex')`, `title` and
  `source_url` `IS NOT DISTINCT FROM`, and `metadata = $metadata::jsonb` (key-order-insensitive;
  a numeric difference beyond double precision can only produce a mismatch, the safe direction). The
  compared `metadata` is the post-`mapInputToDocument` object (already containing `format` and the
  reindex-defaults blob), never raw connector metadata, i.e. exactly what `writeDocument` persists.
- **What is stamped (D4).** Only provably complete ingests, classified by `stampBlockReason`
  (precedence `policy_unresolved` > `degraded` > `supersession_pending` > `graph_pending`):
  (a) no enabled enrichment layer degraded (Layer 1, Layer 2, any Layer-4 chunk; degradation is
  invisible in the committed row so it must be known before the write). A code parse that hit the
  ingest timeout counts as degraded, so one slow parse cannot leave a file without entities or
  cross-file edges; permanent parse failures (size, node count, syntax error) are stamped.
  (b) no proposition or relationship write carries a `supersedesRef` (in-text supersession resolves
  at write time against rows that exist then, so a late target is only linked by a later
  re-delivery). (c) A document that needs a graph write (`graph_pending`) is written **unstamped**,
  then stamped by `confirmIngest` once `upsertEntities` succeeds (replaces D4(c)); a failed graph
  write leaves no stamp, and `confirmIngest` changes nothing if the row's `xmin` moved. (d) A skip
  additionally requires the stored `chunkCount > 0`, so a stamped row whose chunks were lost takes
  the full write and self-heals.
- **Not repaired by a skip (accepted).** Chunks partly lost or graph rows lost out of band (D20) are
  healed by a salt bump (or `ReindexDocument`, which has no runtime caller today). Unchanged
  documents no longer re-assert graph links they share with other documents, so another document's
  lower-sensitivity or expired assertion can stay on a shared link. `confirmIngest` guards only the
  `documents` row: two concurrent deliveries of one document can interleave their graph writes and
  leave the newer stamp with the older link context. Both need a salt bump to repair.
- **`ReindexDocument` is forced and never stamps (D7)**, writing NULL. For `N` documents reindexed
  with dedup on, the next sweep does `N` extra enrich+embed passes, after which they skip; never
  worse than today (switch off) across two sweeps. For a bulk migration (WS1 embedder change) leave
  the switch off through it and enable (shadow first) after.
- **`chunksIndexed` on a skip** is the **stored** chunk count, not work done (no connector consumes
  it, verified). A skip means "the committed row at the lookup snapshot equals this delivery", not
  "this is the newest content indexed" (D21); a skipped live document is still recorded as upserted
  so sweep-diff does not delete it.
- **Fail open (D3, rule 12).** The whole dedup block (fingerprint, `getDedupState` incl. pool
  acquisition and an unusable-tenant throw, decision) is one try/catch: any error indexes normally,
  logs `error.name` once, counts `error_open` (`error_class` `timeout | other`). The stamp step, the
  touch and the confirm each catch separately: a failed stamp or confirm leaves the stamp NULL and
  counts `stamp = error`; a failed touch writes the document.
- **Lookup bound (D14, D15).** `getDedupState`, `touchUnchanged` and `confirmIngest` each run `SELECT set_config('statement_timeout', $1, true)`
  (bound parameter) inside their own tenant-scoped transaction, so Postgres cancels a slow query and the
  connection is released. The module constant is `DEDUP_STATE_TIMEOUT_MS = 2000`, a safety bound not
  a tunable. Honest worst case per dedup call: pool acquisition (5 s) + tenant resolve + 2 s, about 7 s.
  Kill step: unset `INDEXING_SKIP_UNCHANGED` and restart; nothing reads the stamp afterwards.
- **Telemetry (A3, D12).** A composition-root `onDedupOutcome` callback emits exactly one
  `indexing_dedup_total{decision, stamp, source}` and one `indexing_dedup_content_bytes_total{decision,
  source}` per delivery reaching the block (in a `finally` after the stamp step, also when the write
  throws), plus `indexing_dedup_lookup_seconds`. `decision` is `write_no_state | write_fingerprint_null
  | write_fingerprint_changed | write_stored_row_mismatch | write_no_chunks | shadow_would_skip |
  unchanged_skip | write_touch_missed | error_open`; `stamp` is `stamped | policy_unresolved |
  degraded | supersession_pending | graph_pending | error | none` (`graph_pending` now means the
  graph write did not succeed; a skip is `none`). Content bytes of `unchanged_skip` are the avoided
  work. `source` is the closed set `confluence | github | slack | code | webhook | other`. Never
  tenant or document ids.

### Consequence of the switch

Enforce ends the incidental "every sweep re-enriches everything". A chat-model, prompt, chunker-code,
parser or grammar change needs an `INDEXING_DEDUP_SALT` bump; a deploy alone re-processes nothing.
Supersession-ref-carrying and degraded documents never skip, and neither do webhook documents whose
mapping has no `assertedAt` (the receipt time is in the fingerprint).

### Configuration

| Variable | Meaning |
|---|---|
| `INDEXING_SKIP_UNCHANGED` | Default off. `shadow`: decision, stamp and counters, always writes. `true`: enforce, skips unchanged documents. Any other value is off. Rollback: unset and restart, then every delivery writes again. |
| `INDEXING_DEDUP_SALT` | Optional string, default empty, trimmed, max 128 chars (startup error above). Folded into the fingerprint; bump to force a full re-enrich on the next sweep. |

Both are in the `docker-compose.yml` env allowlist. No schema change beyond migration `0020`.

### Deferred (D8, D10)

Deliberately out of scope here: cross-source alias rows, near-duplicate collapse, and
repair/backfill/release machinery (archived in `plan-workstream-7b-alias-dedup-draft`, not
executable); a metadata-only fast path (`row_only`, D10: metadata-only changes take the full write);
a `last_delivered_at` column (D19). Follow-up that needs its own reviewed plan: **C11**, a
per-process consecutive-error circuit breaker around the lookup, only if `error_open` shows sustained
DB degradation costs real latency.

## Chunking

Chunk size and split strategy are source-specific (a connector concern), but indexing owns the
constraint: **every chunk must fit comfortably under the embedding model's context window with
room left for the Layer 1 prefix**. As a starting default, mirror the source-type table from
the justos KB spec (paragraph/AST/function-boundary splitting at ~512 tokens with modest
overlap) and adjust per-source as connectors are added — this spec does not hardcode a table
of source types since per-source specifics live in `spec-connectors.md`, but any connector
must declare its chunking strategy against this constraint. `spec-connectors.md`'s
`SourceDocument.format` field (`markdown` | `plaintext` | `html` | `code` | `thread`) is the
handshake this Chunker selects a strategy from.

**Token counting — via the `Tokenizer` port (normative).** The Chunker must both enforce that
window and populate `chunks.token_count`, but it is pure domain and must not import the embedding
tokenizer library (rules 2/4). It therefore depends on the injected `Tokenizer` port
(`indexing/domain`, defined under "Ports") — a small `countTokens(text) → number` interface — and
never on `@xenova/transformers` or any other tokenizer package directly. The implementing adapter
(`indexing/adapters`) loads the tokenizer for the **pinned embedding model id** (the shared
model-id config — the same checkpoint the `Embedder` runs, so counts match what actually gets
embedded), wired at the composition root alongside the `Embedder`. This is deliberately kept
indexing-internal: the adapter loads the pinned tokenizer directly rather than routing through the
`embedding/` module, so no new cross-module dependency edge is introduced. The Chunker stays pure
and deterministic — its only dependency is the injected counting function, giving an exact token
count rather than a character-length approximation, and it remains unit-testable against a fake
`Tokenizer`; the tokenizer-loading I/O lives entirely in the adapter.

**Prefix reserve (normative).** Because the Layer 1 prefix length is not known at chunk time, the
usable window subtracts a **configurable prefix reserve (default ~96 tokens**, covering the
`Summary:`/`Intent:`/`Questions:` prefix lines) from the model context window before the ~512-token
chunk target — so a chunk that later gets prefix-fused still fits the window. The reserve is part of
`indexing/`'s own config namespace, tunable without touching domain code.

**Amended 2026-09-07** (`docs/plans/plan-code-ast-analysis.md`'s Phase 1, sequencing
`spec-code-ast-analysis.md`): `DefaultChunker` (`packages/indexing/src/domain/chunking/
default-chunker.ts`) gains an injected, optional `code-analysis/`-backed unit source for
`doc.format === 'code'`. When `CodeParser.supports(document.metadata.language)` is true and
`parseFile` succeeds, its `CodeFileAnalysis.units` — real AST-derived declaration boundaries —
replace `splitIntoUnits`'s `case "code":` output (today's regex-based `splitCodeUnits`
heuristic) before `packUnits` runs; the packing step itself (token-budgeting + overlap against
the constraint above) is untouched, since it already operates on whatever unit list it is
handed. **Fallback:** when the language is unsupported (`CodeParser.supports` returns false) or
`parseFile` returns `null` (a parse failure), `splitIntoUnits`'s existing `splitCodeUnits`
heuristic runs exactly as it does today — this is not new code, it is today's code, unchanged.
The `Chunker` port's own signature (`chunk(doc): Chunk[]`) stays frozen; the change is entirely
inside the one adapter that implements it.

**Amended 2026-10-11** (embedder-window truncation made explicit — former roadmap, 2026-10-11 gap 1):
the runtime window is now named. For the pinned model (`Xenova/all-MiniLM-L6-v2`) it is
**512 tokens** — the HF-verified `model_max_length` (two independent fetches 2026-10-11) —
resolved at runtime from the loaded tokenizer via `embedding/domain/embedding-input-window.ts`
(fallback 512 when a tokenizer does not report one), so it self-maintains across a future model
swap with no config knob. Window enforcement is explicit in the embedder: over-window inputs
are head-truncated by the tokenizer (the SDK pipeline hardcodes `truncation: true`) and
announced via a content-free structured warning (`XenovaEmbedderOptions.onEmbeddingInputTruncated`)
— never silently. The defaults above are exactly window-aligned with zero margin: 416 budget +
96 reserve = 512 = the window, so a Layer-1 prefix longer than its 96-token reserve surfaces as
embedder truncation warnings rather than silent loss. (The 256-token sentence-transformers
training `max_seq_length` is a quality/OOD boundary, unenforced at runtime; it belongs to the
embedder-swap PRD, not this spec's runtime constraint.)

## Embedding model

Local, not an external API call — no network dependency, no per-document cost, private by
default. Reference choice: a sentence-embedding model in the same class as
`all-MiniLM-L6-v2` (384 dimensions), run via a local inference runtime. The dimensionality is
schema-fixed (`vector(384)` above) — changing embedding models is a breaking schema change and
requires a full re-embed, not an in-place migration. Record the model name on every
`embeddings` row so a mixed-model transition period is at least detectable.

**Runtime (resolved — see "Open decisions"):** `@xenova/transformers` (transformers.js, ONNX
Runtime under the hood), TypeScript, running an all-MiniLM-L6-v2-class checkpoint at 384
dimensions — the exact match for the schema above, not an independent choice. Lives entirely
inside `embedding/adapters/`, behind the `Embedder` port; nothing outside that module imports
`@xenova/transformers`. Re-embed strategy on a future model swap is also resolved below (an
explicit operator-triggered command plus a passive `model`-mismatch scan).

## LLM provider abstraction

**Amended (`docs/adr/0008-indexing-scoped-llm-provider.md`):** `feihoa`, a queued inference
provider with no documented wait-time SLA, joins `lm-studio`/`bedrock`/`vertex` as a fourth
`LLM_PROVIDER` value. (Correction, 2026-08-31: Feihoa's docs do now give wait-time guidance —
allow at least 30 minutes overall, with a 30-second figure for chunk delivery — sparse and only
found after this amendment was first written; see ADR 0008's own 2026-08-31 amendment.) Because
Feihoa's queue delay is only tolerable for indexing's
scheduler-driven, degrade-on-failure enrichment calls — not for search's/wiki's live,
request-bound synthesis calls, which hold open an HTTP request with no upstream timeout —
indexing now selects its provider independently via its own `INDEXING_LLM_PROVIDER` env var,
owned by `indexing/`'s own config namespace (`apps/server/src/config/indexing.config.ts`) rather
than by this section's `LlmProviderConfig`, defaulting to whatever `LLM_PROVIDER` resolves to
when unset. search/, wiki/, and reconciliation/ are unaffected: they keep sharing the single
`LLM_PROVIDER` selector and `LlmEnricher` instance this section otherwise describes. See ADR
0008 for the full decision and its consequences.

Layers 1, 2, 3, 4, and 5 (below) all call an LLM for generation, not for embedding. Which
provider serves those calls **must differ by environment without any code change**:

| Environment | Provider | Why |
|---|---|---|
| Development | LM Studio (local, OpenAI-compatible endpoint) | No cloud dependency, no per-call cost, fast iteration, keeps corpus content local while building/testing prompts |
| Production | AWS Bedrock (default) or GCP Vertex — both supported, selected via `LLM_PROVIDER` (resolved in "Open decisions" below) | Managed availability/scaling; no dependency on a developer's laptop being on. Bedrock is the default because that's where the rest of the platform runs; Vertex stays a first-class second adapter, not a hypothetical, so a GCP workload is a wiring change away |

### Why a two-port split, not one `Enricher` per provider

The naive approach — an `Enricher` implementation per provider, each with its own prompts — is
what to avoid: it triples prompt-maintenance work and lets dev/prod behavior silently drift.
Instead, split the concern in two:

- **`Enricher`** (owned by `enrichment/domain`, per `spec-modules.md`) — the *business*
  capability: what prompt to send for proposition extraction, how to parse the response into
  `string[]`, what "enrichment" means for a chunk. Implemented exactly **once**, in
  `enrichment/adapters/llm/enricher.ts`, in terms of `ChatModel`. This code never imports an AWS
  SDK, a GCP SDK, or an LM Studio client.
- **`ChatModel`** (infrastructure port) — the *raw completion* capability: send a prompt, get
  text back, ask for JSON. Each provider gets its own thin adapter — no business logic lives
  here. Per `spec-llm-observability.md`, these per-provider adapters actually implement a
  narrower internal seam, `RawChatModel` (unparsed text + token usage), and a single
  `InstrumentedChatModel` wraps whichever one is configured to implement the public `ChatModel`
  port `Enricher` depends on — the extra layer exists solely so usage/cost tracking is
  structural (every call funnels through the one wrapper) without leaking that concern into
  `Enricher` or into each provider adapter individually.

Swapping dev→prod is then swapping which `ChatModel` gets wired into the single `Enricher` at
the composition root (per architecture rule 5, "wire dependencies at the edge") — a config
value, not a code path.

### Provider adapters

| Provider | Auth | Notes |
|---|---|---|
| LM Studio | none (local, unauthenticated) | `LLM_BASE_URL` (OpenAI-compatible `/v1` endpoint), `LLM_MODEL` (whatever's loaded locally) |
| AWS Bedrock (**production default**) | standard AWS credential chain (instance/task IAM role in deployed environments; never long-lived keys committed to config) | `BEDROCK_REGION`, `BEDROCK_MODEL_ID` (default: a Claude Sonnet-class model — resolved in "Open decisions" below, gated on the per-provider contract test) |
| GCP Vertex | Application Default Credentials (workload identity in deployed environments) | `VERTEX_PROJECT_ID`, `VERTEX_LOCATION`, `VERTEX_MODEL_ID` |

Each adapter surfaces `LLM_BASE_URL` / `BEDROCK_REGION` / `VERTEX_LOCATION` (respectively) as its
`RawChatModel.host` value — captured verbatim, never inferred after the fact — so
`spec-llm-observability.md`'s usage ledger and OTel spans can attribute a call to the actual
endpoint reached, not just the provider name.

A single `LLM_PROVIDER` env var (`'lm-studio' \| 'bedrock' \| 'vertex'`), read once at the
composition root, selects which adapter is wired to the one `Enricher` implementation per
architecture rule 5 ("wire dependencies at the edge") — never inferred from which credentials
happen to be present, and never a per-call decision. Development's `.env` sets
`LLM_PROVIDER=lm-studio`; production defaults to `LLM_PROVIDER=bedrock` and can be set to
`vertex` per-deployment without touching `enrichment/` or `indexing/` code.

### Portability constraints this places on the Enricher implementation

For the same prompt to work unmodified across all three providers:

- **JSON output must be requested in the prompt text itself and parsed defensively**, not via a
  provider-specific structured-output/function-calling feature — Bedrock, Vertex, and LM
  Studio's OpenAI-compat mode each shape "structured output" differently, and depending on any
  one of them would break portability. `generateJSON<T>` parses the model's text response as
  JSON (with retry-on-malformed-output at the `ChatModel` boundary, not in `Enricher`).
- **No provider-specific prompt tuning lives in `Enricher`.** If one provider needs different
  wording to reliably produce parseable JSON, that's a signal the abstraction is leaking —
  fix it in the adapter's request construction (e.g. a system-message wrapper), not by
  forking the prompt.
- **Model-per-role mapping, not a single hardcoded model string.** `BEDROCK_MODEL_ID` /
  `VERTEX_MODEL_ID` / `LLM_MODEL` are the only places a concrete model name appears — call
  sites in `Enricher` never reference a model name directly, so upgrading a model is also
  config-only.

### Failure handling

`ChatModel.generateJSON` throws on exhausted retries / provider error; `Enricher` catches at
each call site and degrades per layer (matches the existing "layers are additive, never
blocking" principle): a chunk with a failed Layer 1 enrichment still gets indexed on its raw
content, just without the prefix. No enrichment failure should ever fail the underlying
ingestion of a document. A failed call still gets recorded in `spec-llm-observability.md`'s
usage ledger (`status = 'error'`) before `InstrumentedChatModel` rethrows — usage tracking sits
below this failure boundary, not inside it, so `Enricher`'s degrade-per-layer logic above is
unaffected by whether tracking succeeded.

## Indexing layers

Beyond raw chunk storage, five layers are applied during or after ingestion. Each targets a
specific retrieval failure mode described above. They are additive and independently
shippable — ship in the order below.

```
Ingested document
  │
  ├─ Chunk-level fact context (config-derived)    ← ships first (index-time, no LLM cost)
  ├─ Layer 1: Prefix-fusion metadata embedding    ← ships first (index-time, per-chunk)
  ├─ Layer 5: HyDE query enhancement              ← ships first (query-time, no index cost)
  ├─ Layer 2: Proposition extraction (+ context)  ← ships second, ahead of RAPTOR
  ├─ Layer 3: RAPTOR hierarchical summaries       ← ships third
  └─ Layer 4: GraphRAG entity graph + communities ← ships fourth
```

**Amended 2026-09-05** (`docs/plans/plan-improve-code-indexing.md`): Layers 2 and 4 gain a
per-tenant, per-source-type `layer2Enabled`/`layer4Enabled` override (**amended 2026-11-24:** now
the *tenant* layer of the four-layer resolution order in "Container indexing policy" below, which
adds a per-container override above it and a master `llmEnrichment` switch), resolved against this
source-type default table:

| `source` | `layer2Enabled` default | `layer4Enabled` default |
|---|---|---|
| `code` | `false` | `false` |
| every other source (`confluence`, `slack`, `github`, `webhook`, ...) | `true` | `true` |

**Amended 2026-09-07** (`docs/plans/plan-code-ast-analysis.md`'s Phase 1, sequencing
`spec-code-ast-analysis.md`): `defaultEnrichmentLayerConfig` widens from a pure
`(source) → { layer2Enabled, layer4Enabled }` function to `(source, language) → {
layer2Enabled, layer4Enabled }`. `layer2Enabled`'s default is **unaffected** — still `false` for
every `code` document, any language (unchanged from the table above; the AST-based paths below
only ever concern chunking and Layer 4). `layer4Enabled`'s default for `source = 'code'` becomes
language-dependent, per the three-tier language table below:

| `source = 'code'`, `language` is... | `layer4Enabled` default |
|---|---|
| Tier 1 or Tier 2 (has a `CodeParser` adapter) | `true` |
| Tier 3 or unknown (no `CodeParser` adapter) | `false` (unchanged) |

Every non-`code` source's defaults are unaffected. An admin's explicit per-tenant override row,
when present, still applies uniformly to the whole `code` source regardless of language — the
override grain stays tenant + source-type, unchanged by this amendment; only the *unconfigured*
baseline gets smarter. `IndexDocument`/`ReindexDocument` already resolve
`document.metadata.language` before this call (populated by the code connector at fetch time —
`map-file.ts`'s `inferLanguage`), so `EnrichmentLayerConfigResolver.resolve` widens to
`resolve(tenantId, source, language)` — a narrow, additive widening of an existing port, not a
new cross-module contract.

**Language tiers** (verbatim from `spec-code-ast-analysis.md`'s "Language tiers"; normative for
which languages get `layer4Enabled: true` above and which `CodeParser`/`CrossFileResolver`
adapters `code-analysis/` ships):

| Tier | Coverage | Languages at launch | Layer 4 default |
|---|---|---|---|
| **1 — full** | AST chunking + intra-file entities/relationships + cross-file resolved call graph | TypeScript/JavaScript, PHP, Go, Python | **on** |
| **2 — intra-file only** | AST chunking + intra-file entities/relationships, no cross-file edges | Every other language with an available, maintained tree-sitter grammar and a real "code" semantic — proposed initial list: Ruby, Java, Rust, C, C++, C#, Kotlin, Swift (see `spec-code-ast-analysis.md`'s "Open questions" — this list is a judgment call, not user-confirmed) | **on** |
| **3 — unsupported** | Today's behavior, unchanged | Everything else in `map-file.ts`'s table without a usable grammar, or without a real call-graph semantic (YAML, JSON, CSS/SCSS, HTML, GraphQL, Terraform, Markdown-as-code) | **off** (unchanged) |

Live measurement against this deployment's corpus showed Layer 2 (proposition extraction) and
Layer 4 (LLM entity/relationship extraction) are the two largest LLM-token consumers in the
system, and that their output against `source = 'code'` documents is low-signal (propositions
mostly translation strings/message literals; entities mostly junk pulled from non-source files
the code connector has no path filter for yet) — hence `code` defaults both layers off, while
every other source keeps today's always-on behavior unchanged. `IndexDocument`/
`ReindexDocument` (see "Ports" and the use cases that consume them) resolve this configuration
**once per call**, immediately after the document is mapped to its domain shape (so
`document.source` is known) and before either layer's build step runs. When a layer resolves
disabled, its corresponding `Enricher` method — `extractPropositions` for Layer 2,
`extractEntities` for Layer 4 — is **not called at all**; the pipeline returns the same empty
shape it already returns on a degrade-on-failure path (`[]` propositions, no entities/links),
so no downstream caller distinguishes "disabled by config" from "extraction failed." This is a
skip, not a call-then-discard — the whole point is that the LLM call itself never fires, since
it is the cost this amendment exists to avoid.

The configuration is exposed through two new ports, mirroring `ReconciliationSource`/
`ConflictAdmin`'s existing split in `packages/indexing/src/domain/ports.ts` (different consumer
relationship, different port, even though both read/write the same table — architecture rule
14): `EnrichmentLayerConfigResolver`, a single `resolve(tenantId, source)` read consumed only by
`indexing/app`'s `IndexDocument`/`ReindexDocument`; and `EnrichmentLayerConfigAdmin`, a
`get`/`set` pair consumed only by `accounts/app`'s management-plane wrapper behind a new
`EnrichmentLayerConfig` CASL subject. A resolver failure degrades to the pure
source-type default table above rather than failing the ingest, consistent with this spec's
"layers are additive, never blocking" philosophy (see "Failure handling").

### Layer 1 — Prefix-fusion metadata embedding

**Closes:** the vocabulary gap, at index time.

Before embedding a chunk, the Enricher generates three fields, which are prepended as a
structured prefix. The prefix+content string — not the raw content alone — is what gets
embedded:

```
Summary: <one-sentence summary of this chunk>
Intent: <what a user trying to find this chunk would be looking for>
Questions: <2-3 questions this chunk answers>

<original chunk content>
```

This makes the embedding capture the chunk's *intent surface area*, not just its literal
tokens — a query like "how does pricing work?" can match a chunk containing
`func Calculate(...)` if its generated prefix includes "Questions: How does the pricing engine
calculate a rate?".

No schema change beyond what's already defined — `chunks.metadata` stores the prefix's three
fields (`summary`, `intent`, `questions`) parsed out individually, not just the raw blob;
`chunks.content` stays the unmodified original so re-prefixing (e.g. after changing the
enrichment prompt) doesn't need to touch source data, only regenerate the prefix and re-embed.
`metadata.summary` is deliberately not debug-only: it's the same one-sentence summary
`spec-search.md`'s `ScoredResult`/`ChunkDetail` surface for display, so a reader or agent
scanning results gets a summary at nearly no extra cost — computing a second, display-only
summary would just be re-doing work Layer 1 already did.

**Cost:** one LLM call per chunk, at ingestion time. Re-embedding is required if the prefix
generation prompt changes.

### Layer 5 — HyDE query enhancement (query-time only)

**Closes:** the vocabulary gap, at query time. No index-time cost — this is a search-path
concern that this spec documents because it's the counterpart to Layer 1 and shares
enrichment/'s implementation (exposed to search/ as the QueryRewriter port — `spec-modules.md`),
but the actual search flow belongs to the search/MCP spec.

Instead of embedding the raw question, generate a hypothetical answer — a short passage that
*looks like* a correct answer would look, regardless of whether it's factually correct — and
embed that instead. Comparing answer-shaped text to answer-shaped text (the hypothetical vs.
the real chunk) produces closer embeddings than comparing a short question to a long passage.

```typescript
async function hydeEmbed(question: string, tenantID: string): Promise<number[]> {
  const hypothetical = await queryRewriter.hypotheticalAnswer(question, tenantID)
  return embedder.embed(hypothetical)
}
```

**When to apply:** conversational/broad questions, not exact keyword lookups (a query for a
literal symbol name like `PricingEngine.Calculate` should embed as-is). **Known limitation:**
degrades with a weak local LLM or a highly niche domain question the model can't write a
plausible-looking answer for — the search layer should be able to fall back to raw-query
embedding when the hypothetical generation fails or is empty. **Route rule (built, opt-in, 2026-10-15,
`plan-workstream-6`):** `spec-search.md` "Query planning" defines the `lookup`/`standard`/
`complex` route that decides which non-symbol queries skip HyDE or get expansion; that section
owns the rule, so this one cannot drift from it.

### Layer 2 — Proposition extraction

**Closes:** retrieval precision for narrow, specific queries — a fact can straddle an
arbitrary chunk boundary; a chunk-level embedding dilutes a single fact among the rest of the
chunk's content.

The Enricher decomposes a chunk into atomic, self-contained statements — pronouns resolved,
necessary context inlined — each independently meaningful. Each proposition is embedded
separately (`embeddings.source_type = 'proposition'`) and stored in `propositions`, linked back
to its originating chunk and document.

The same call emits an `ExtractedContext` per proposition (see the Enricher port and
`spec-fact-context.md`) — epistemic status, temporal window, explicit scope override,
environment, region, sensitivity narrowing, in-text supersession references. These are
required output fields from the first shipped version of the prompt, never a retrofit,
because context is only reliably inferable with the surrounding text in view.

**Conditionality rule (normative):** the prompt must preserve conditional structure — "if the
reservation exceeds 24 hours, then X" stays one proposition; the consequence is never emitted
as an unconditional fact. Guarded by unit-test fixtures (see Testing plan).

Reference approach: prompt an LLM as a "Propositionizer" (the DenseX approach, arXiv
2312.06648). A fine-tuned small model can replace a general LLM call here as a later
optimization; MVP uses whatever Enricher is already configured.

**Ships ahead of RAPTOR within Phase 2:** context-bearing propositions improve retrieval
precision more than thematic summaries do, and RAPTOR has no dependency on this layer.

### Layer 3 — RAPTOR hierarchical summaries

**Closes:** wrong altitude — broad, thematic questions that no single chunk answers because
the answer is distributed across many chunks.

A background job (not part of the request-time ingestion path) clusters all chunk embeddings
via dimensionality reduction (UMAP) + soft clustering (Gaussian Mixture Model), then
recursively summarizes each cluster with an LLM, producing a multi-level tree. GMM's *soft*
membership is the key property: a chunk can belong to more than one cluster (e.g. a pricing
engine chunk can belong to both a "pricing" cluster and a "GoRules integration" cluster) —
hard clustering would force an arbitrary single bucket and lose that.

```
1. Load all chunk embeddings
2. UMAP reduce (global pass, large n_neighbors; then local pass, small n_neighbors)
3. Fit GMM → soft cluster-membership probabilities per chunk
4. Per cluster (membership > threshold, e.g. 0.1): summarize with LLM → summaries (level=0)
5. Embed each summary → embeddings (source_type='summary')
6. Repeat 2-5 over level-0 summary embeddings → level=1, then level=2
7. Stop when cluster count < 10 or 3 levels reached
```

Runs after bulk ingestion, and re-runs periodically (nightly or triggered by ingestion volume)
— it is not incremental per-document; it recomputes over the current corpus state.

### Layer 4 — GraphRAG entity graph + community detection

**Closes:** corpus-wide sensemaking queries ("what are the major subsystems in this codebase?")
that even a top-level RAPTOR summary can't answer well, because the answer needs relationship
structure, not just topical proximity.

Per chunk, the Enricher extracts named entities and relationships; these are written to both
the relational `entities`/`links` tables and as vertices/edges in the AGE `kb_graph`. Each
extracted *relationship* carries an `ExtractedContext` (a relationship is a claim — "service A
calls service B" — and gets a `fact_context` row against its `links.id`); entities themselves
do not (an entity is a referent, not a claim). A
background job then runs Leiden community detection over the entity graph, producing nested
communities (level 0 = leaf, increasing = broader). Each community gets an LLM-generated
summary, stored in `communities` and embedded (`source_type='community'`). The summary
generation is a distinct enrichment call from Layer 3's RAPTOR child-summary
(`summarizeCluster`) — different prompt (entity/relationship community summary, not a
hierarchical child-summary) and separately cost-attributed: the `DetectCommunities` use case
calls `enrichment.summarizeCommunity(memberSummaries, tenantID)` (never `ChatModel` directly),
so the community-summary LLM call is tracked under its own `layer4_community_summary` call site
like every other generation in the system.

**AGE caveat carried over from justos:** known incompatibility with Postgres 17+ — pin to 16.
If graph workload outgrows AGE, the relational `entities`/`links` copy is the migration
fallback to a dedicated graph DB (Neo4j or similar) — do not treat AGE as the sole source of
truth for entity/relationship data.

**Amended 2026-09-07** (`docs/plans/plan-code-ast-analysis.md`'s Phase 1, sequencing
`spec-code-ast-analysis.md`): for a document whose `document.metadata.language`
`CodeParser` supports, `packages/indexing/src/app/ingest-pipeline.ts`'s
`buildEntityExtractionWrite` takes a **static-analysis path** instead of the LLM path described
above — **`Enricher.extractEntities` is never called for that document.** This is a different
code path entirely, not a conditional inside the old one, the same "layers are additive, not
call-then-discard" shape this section's `layer2Enabled`/`layer4Enabled` amendment already
established. Entities/relationships are built directly from the `CodeFileAnalysis` the chunker
step already computed (`IndexDocument`/`ReindexDocument` call `CodeParser.parseFile` once per
code document, before chunking, feeding both the AST-chunking path above and this one — no
second parse):

- Every `DeclaredSymbol` becomes an `entities` row (`type: 'symbol'`, `name: qualifiedName` —
  file-path-qualified, e.g. `packages/pricing/calc.go#Calculate`, not the bare name, since
  `entities` is `UNIQUE (tenant_id, type, name)` and bare names like `main`/`New`/`Init` collide
  across files in a way that would merge unrelated code into one nonsensical graph node). No new
  `entities.type` value — `'symbol'` and the existing `'file'` (anchoring each source file) cover
  this.
- Every `localCalls` entry becomes a `links` row (`rel: 'calls'`, existing enum value) once
  resolved to another declared symbol in the same file; an unresolved local call (e.g. a name
  from a `*` wildcard import this file can't statically pin down) is dropped, not guessed at.
  Every declared symbol also gets a `defined_in` edge (existing `links.rel` value) to its file's
  `entities` row.
- Cross-file edges (also `rel: 'calls'`) are added once `CrossFileResolver` resolves an
  `ImportReference` — a **periodic, per-container batch job**, mirroring this section's own
  RAPTOR/community-detection cadence, not a per-sync step — for Tier 1 languages only
  (TypeScript/JavaScript, PHP, Go, Python; see "Layer shipping plan" language table above).
  `imports` collected at parse time (still unresolved) are written to a small,
  indexing-owned staging structure for this job to consume.
- **Relationship context for a deterministic fact.** Every `links` row still carries a
  `FactContextWrite` (`fact_context` is populated for every subject, no exceptions —
  `spec-fact-context.md`). Since a static-analysis fact isn't an LLM-asserted claim, every
  AST-derived relationship's context is `{ epistemicStatus: 'stated', ...inherited chunk/file
  defaults for scope/trust/sensitivity }` — no `sensitivity`/`scopes`/temporal override, since
  none of those are things a call-graph edge can meaningfully assert about itself. Flagged in
  `spec-code-ast-analysis.md` as an assumption pending validation, not a settled LLM-prompt
  judgment call (there is no prompt on this path).

When `CodeParser` is unsupported or `parseFile` fails, this whole path is skipped and today's
LLM-based Layer 4 (gated by the language-aware `layer4Enabled` default above) runs exactly as it
does now.

### Public read ports for `conventions/` (amended 2026-12-18, `plan-codebase-conventions.md` Phases 1-2, ADR 0011)

`DocumentStore.listCodeContainerFiles` and `listCodeContainers` stay "not a cross-module contract". Two narrow,
plain-DTO public ports replace them for the one outside consumer, `conventions/`: `CodeContainerReader`
(`listContainers`; `readMetadata`, per-file path/size/language/content hash plus the container's most restrictive
sensitivity and context defaults; `readContentBatch`, content in bounded batches) with every file-count and byte cap
and the container's path exclusions enforced inside the SQL, never after materialising content, and `OffLoopCodeParser`
(`CodeAnalysisWorkerRunner.parseFiles` on the worker thread, crashed or absent files returned as data, no callback).
Their Postgres and worker implementations (`PgCodeContainerReader`, `ParseCodeFilesOffLoop`) are exported from
`indexing/`'s barrel. A missing or unknown sensitivity throws `ContainerSensitivityUnavailableError`, which the consumer
treats as "fail closed". `conventions/` publishes through the existing `DocumentIngest` (`source = 'conventions'`) and
adds no other write path; the hard `llm_enrichment = false` override for that source is under "Container indexing
policy" below.

### Container indexing policy

*(Amended 2026-11-24/25, `docs/plans/plan-container-indexing-policy.md` Phases 1-5. Phase 5, query-time
synthesis exclusion, is implemented; see "Query-time synthesis exclusion" and "Known gaps" below.)*

**Closes:** an admin must be able to keep one connector container's content (e.g. a private code repo
such as `chaptered`) away from every LLM call path that the code enumerates: indexing-time enrichment,
the batch jobs (RAPTOR, community summaries, reconciliation judging) and query-time synthesis (wiki
"Ask" and wiki page synthesis). The coverage claim is exactly what the code and the guard test
(`apps/server/src/llm-consumer-policy-guard.test.ts`, every method of the five LLM-calling ports
classified) enumerate. It is **not** an absolute guarantee: see "Known gaps" for what remains. The earlier per-tenant, per-source
`enrichment_layer_config` could not do this: it gated only Layers 2 and 4, left Layer 1
(`enrichChunk`) always on, and had no notion of a container. "Container" means one connector
container: a code repo, Confluence space, Slack channel, GitHub repo or webhook container.

**Resolution order.** For each of `llmEnrichment`, `layer2Enabled`, `layer4Enabled`, the effective
value is the first defined value, highest priority first (pure function
`resolveEffectivePolicy`, `domain/container-indexing-policy.ts`):

1. Container override: a `container_indexing_policy` row for `(tenant, source, containerKey)`. Each
   field is nullable; `NULL` inherits. Beats the tenant default in both directions (an admin may
   turn LLM on for one container when the tenant default is off).
2. Project policy: the policy of the `projects/` project that owns the container (*amended 2026-12-18,
   `spec-projects.md` "Phasing" Phase 4; see "Project policy tier" below). Absent when no
   project owns the container, in which case rows 1, 3 and 4 behave exactly as before.
3. Tenant default: `tenant_indexing_default.llm_enrichment_default` for `llmEnrichment` (absent row =
   `true`); for Layers 2/4 the existing `enrichment_layer_config(tenant, source)` row, read through
   the existing `EnrichmentLayerConfigResolver` (not re-implemented).
4. Source default: `defaultEnrichmentLayerConfig(source, language)`, with `llmEnrichment = true`.

**Project policy tier** *(amended 2026-12-18, `spec-projects.md` "Phasing" Phase 4)*.

- **Port.** `indexing/` owns `ProjectPolicyLookup` (`lookup(tenantId, source, containerKey)` returns the
  owning project's `{llmEnrichment, layer2Enabled?, layer4Enabled?}` or `null`; `llmOffContainers(tenantId)`
  lists the containers of LLM-off projects). `projects/` exposes a matching `ProjectPolicyReader`; the
  composition root maps one to the other (`apps/server/src/projects-runtime/project-policy-wiring.ts`), so
  there is no `indexing` to `projects` import. `ContainerIndexingPolicyResolver.resolve` gains an optional
  `project` layer (additive, like the 2026-09-07 `language` widening). `ProjectAwarePolicyResolver` is the
  decorator ingest resolves through: it looks the container up and passes the result down.
- **Narrow-only (D15).** When a project owns the container, the container row may only turn a field
  *off*. A container `true` is ignored and the value comes from project > tenant > source default, so a
  stale container row (Piece 1 use, or a previous project that owned the same key) can never re-enable
  what the project disabled. A container `false` under a project `true` wins. Containers no project owns
  keep the plain override semantics above.
- **Fail closed.** If the lookup throws for a project-capable source (today `code`) the resolver rethrows
  and `resolveIndexingPolicy` yields the all-LLM-off policy, exactly the "Fail closed" rule below; the
  tier never falls back to the (possibly LLM-on) tenant or source default. Sources no project can own, and
  key-less documents, are not looked up. Counter `projects_policy_lookup_failures_total`.
- **Always wired.** The lookup is read-only and wired unconditionally, independent of `PROJECTS_ENABLED`
  (the flag gates writes, UI and runtime composition only), so switching the flag off cannot drop the tier.
- **Re-stamping honours it.** `PgContainerIndexingPolicyStore.set`/`delete` compute the stamp target
  with the same rule, and `setTenantDefault(true)` excludes `llmOffContainers` from the flip-ON batch, so no
  admin action re-stamps `documents.llm_enrichment` true for a project-off container. A failing lookup aborts
  the admin call before any write.
- **Hard override for derived sources (amended 2026-12-18, `plan-codebase-conventions.md` Phase 2, PRD D16).**
  `sourcePolicyDefault('conventions')` is all-off, and `applySourceLlmOverride` is applied after layer
  resolution in `resolveIndexingPolicy` and `PgContainerIndexingPolicyStore.resolve`, so for `source = 'conventions'`
  no container, project or tenant layer (a tenant default of `true` included) can turn an LLM path on: generated
  profile text is never re-enriched, never enters RAPTOR and never drives a reconciliation supersede.
- **`agent-notes` joins the hard override (amended 2026-12-23, `spec-agent-notes.md`).** The in-file,
  non-exported `LLM_FORBIDDEN_SOURCES` set in `container-indexing-policy.ts` gains `agent-notes` (a one-line
  edit inside `indexing/`; only the list is exported), so `sourcePolicyDefault('agent-notes')` is all-off and
  `applySourceLlmOverride` keeps every LLM path off for notes regardless of any container, project or tenant
  layer: member-written text is never re-enriched, never enters RAPTOR and never drives a reconciliation
  supersede. A guard test pins the set. No policy row races the first push (the override is source-keyed
  and applies after layer resolution).
- **Source lists left in sync by decision (A17, amended 2026-12-23).** `DEDUP_KNOWN_SOURCES`
  (`indexing/dedup.ts`), `INDEXING_POLICY_SOURCES` (`accounts/app/indexing-policy.ts`), the admin
  `IndexingPolicyPanel` `SOURCES` and `DedupSourceLabel` (`dtos.ts`) deliberately do **not** list
  `agent-notes`: it falls in the dedup `other` bucket and the policy API rejects it, as wanted (its
  policy is not tenant-editable). A guard test pins this; the `search/` per-source counter's closed label
  set is a separate list (see `spec-search.md`).
- **A new project source clears its container row.** `projects/`'s use cases call a `ContainerPolicyClearer`
  (backed by `ContainerIndexingPolicyAdmin.delete`) for every source they create, after the commit.
- **Telemetry.** `indexing_llm_skipped_by_policy_total{tier}` (tier = container, project, tenant or source:
  the tier that switched the master switch off) next to `indexing_llm_skipped_total{layer,reason}`; fail-closed
  skips are not counted by tier.
- **Known gap.** Editing a project's own policy does not yet re-stamp documents it already indexed
  (D12: applies to future ingests); the Phase 5 update wrapper must stamp OFF through the admin port.

`containerKey` matching is exact, case-sensitive, whitespace-trimmed string equality. The key is
the connector config's container `key`; for webhook containers it is the `webhook_container.id`
UUID string. A key that matches nothing silently falls through to the tenant default.

**Derived gates.** Layer 1 runs iff `llmEnrichment`. Layer 2 runs iff `llmEnrichment && layer2Enabled`.
The Layer 4 LLM path runs iff `llmEnrichment && layer4Enabled`. The AST static entity path for
covered code languages makes zero LLM calls and is **independent of `llmEnrichment`** (it keys off
the raw `layer4Requested` value). A deliberate skip is not a degrade: no failure log, no degrade
signal, no dedup-stamp block. With the master switch off the chunk is embedded as raw content with
empty prefix metadata. RAPTOR, community summaries, reconciliation and query-time synthesis read the
persisted stamp described below, not the resolver.

**Fail closed.** `IndexDocument` and `ReindexDocument` resolve the policy once per call through
`ContainerIndexingPolicyResolver`, with a 5 s timeout. If resolution throws or times out, the call
uses `{llmEnrichment:false, layer2:false, layer4:false}`, stamps the document `llm_enrichment=false`,
is **never** dedup-stamped (`stampBlockReason` gains `policy_unresolved`, first in precedence;
`DedupStampOutcome` gains `policy_unresolved`), and logs `indexing: policy unresolved, failing
closed`. This replaces the old fail-open fallback to `defaultEnrichmentLayerConfig`. The next
ingest repairs the document. **Review pass 3:** fail-closed keeps `layer4Requested` at the *source
default*, so a code document still gets its zero-LLM AST static entities when the resolver blips
(only llmEnrichment/layer2/layer4-LLM go off); `resolve()` is **one SQL statement** on one scoped
connection (container row, tenant default and the tenant `enrichment_layer_config` row, falling back
to `defaultEnrichmentLayerConfig` as before) and is never cached (a cache would open a stale privacy
window). No kill switch exists for this behaviour by design: a switch that
disables a privacy control is itself a leak vector.

**Persisted stamp (`documents`, migration `0023`).** `container_key TEXT NULL` and
`llm_enrichment BOOLEAN NOT NULL DEFAULT true`, indexed on `(tenant_id, source, container_key)`.
`IndexDocumentInput` gains an optional `containerKey` (additive); `connectors/runtime` passes it on
every delivery (see `spec-connectors.md`). `ReindexDocument` reads the key back from
`documents.container_key`, re-resolves the **current** policy (never the stored stamp) and
re-stamps. Documents indexed before `0023` keep `container_key = NULL` and `llm_enrichment = true`;
there is no backfill because container identity cannot be derived from `source_id`.

**Policy writes stamp existing documents.** `ContainerIndexingPolicyAdmin.set`/`delete` commit the
policy row first, then update `documents.llm_enrichment` for the matching `(tenant, source,
containerKey)` in bounded batches (default 5 000, each its own short transaction, only rows not
already matching, so a re-run resumes). The loop runs **synchronously inside the admin request, not in the background**, under a
wall-clock budget (`DEFAULT_STAMP_BUDGET_MS` = 8 000 ms, injectable clock for tests; review pass 3):
a failed batch or an exhausted budget returns `stampsPending: true` instead of failing the write, and
re-saving the same policy resumes because each batch is idempotent. New ingests are protected
meanwhile by the ingest-time monotone write guards (below). **`set()` merges** (review pass 3):
`undefined` keeps the stored override, `null` clears it to inherit, a boolean sets it, in one atomic
upsert; a merge that leaves all three overrides NULL deletes the row (`policy: null`) and re-stamps to
the inherited value, and an all-null creation never counts against the cap. `countStampedForContainer`
gives the single-container match count without the grouped scan. `delete` re-stamps to the inherited value (project, else tenant default) unless `{restamp:false}`; `restamp` re-stamps a container to its effective policy without a row write (spec-projects.md, verification gap 3). `setTenantDefault` writes the default row first, then
re-stamps in the same bounded batches every document of the tenant with no policy row that sets
`llm_enrichment` for its `(source, container_key)` (a policy row whose `llm_enrichment` is NULL inherits, so
its documents are re-stamped too; `documents.llm_enrichment` itself is NOT NULL), returning `stampsPending` on a failed batch. A default flipped OFF skips the containers of projects whose LLM is ON, as a default flipped ON skips those of LLM-off projects: the project tier wins over the tenant default in both directions (via `ProjectPolicyLookup.llmOnContainers` / `llmOffContainers`). **Deviation from plan A4:**
legacy documents with `container_key IS NULL` are included — they can never match a policy, and
with the default off the safe direction is off. Documents of containers that have a policy row are
untouched. The fingerprint (below) also covers `containerKey`. **Review pass 2 (2026-11-24):** every
stamp UPDATE (set/delete/setTenantDefault) sets `ingest_fingerprint = NULL` on the rows whose stamp
flips, so the next ingest is not dedup-skipped and re-enriches them under the new stamp. **Review pass
3:** only on a flip to `true`; a flip to `false` keeps the fingerprint because nothing needs
re-ingesting. `indexing_llm_skipped_total` is emitted only once a document proceeds past the dedup
lookup. Reconciliation's `excludedByPolicy` count runs under a `SAVEPOINT` (rolled back on error) so a
failing count cannot leave the sweep's transaction aborted.

**Write guard (review pass 2).** `UPSERT_DOCUMENT_SQL` stamps `incoming AND COALESCE(container
policy row's llm_enrichment, tenant default, true)`, on insert and update: an in-flight ingest that
resolved the policy before a concurrent policy or tenant-default flip to off can never stamp the row
on (a container row whose `llm_enrichment` is NULL inherits the tenant default). A **key-less write**
(no `containerKey`) never erases the stored key and is **monotone toward off**: new stamp = stored AND
incoming, so it can turn a stamp off but never on (turning on happens only via `stampBatch`/policy
writes or a keyed re-ingest). This replaces an earlier "leave the stamp untouched" behaviour that
could not turn a fail-closed key-less write off. `container_key` is `btrim`med in this one SQL
statement (a blank key becomes NULL), so `' foo '` is stored as `'foo'` and matches a `'foo'` policy.

**Review pass 4 (2026-11-25).** The fingerprint hashes `llmEnrichment` only when it is `false` and
`containerKey` only when non-empty after the shared `normalizeContainerKey` trim, so every pre-policy stamp
stays valid. The effective policy also carries `layer2Requested`; `indexing_llm_skipped_total` counts a
layer only if it would have run with the master switch on. `resolve()` sets a transaction-local
`statement_timeout` (4 s) so Postgres cancels a slow read the 5 s race cannot. Reconciliation's
`excludedByPolicy` count starts from `llm_enrichment = false` documents. `0023`'s plain index builds block
writes to `documents` (the runner is transactional): run with connectors paused.

**Review pass 5.** The admin read path is bounded: `matchedDocumentCount` is counted only for the tenant's
policy `(source, container_key)` pairs (`idx_documents_container_policy`), the key-suggestion list is a
`GROUP BY ... LIMIT` over that index capped at 200 containers (`stampedContainersTruncated`; per-container
counts capped at 1000, so a lower bound), and unstamped counts use the partial index
`idx_documents_unstamped (tenant_id, source) WHERE container_key IS NULL` added to `0023`. `resolve()`
folds its `statement_timeout` into the tenant-scoping `set_config` round trip.

**Per-tenant policy cap.** `set()` enforces at most `MAX_POLICIES_PER_TENANT` (1000) policy rows
under `pg_advisory_xact_lock(hashtextextended(tenant_id, 0))` with a `COUNT(*)`, so concurrent
creations cannot race past it. Creating a new row beyond the cap throws the typed
`ContainerPolicyLimitError` (`code = "CONTAINER_POLICY_LIMIT"`), which `accounts/app` maps to its
`ValidationError`; updating an existing row is always allowed.

**Fingerprint inputs.** `computeIngestFingerprint`'s `layerConfig` input is now the effective
policy's three booleans (`llmEnrichment`, `layer2Enabled`, `layer4Enabled`; `resolvedFrom` is
deliberately excluded so provenance cannot invalidate a stamp). A policy flip therefore changes the
fingerprint. `dedup.ts` also hashes the document's `containerKey` (so keying a previously key-less document, or moving it to another container, re-ingests it).

**Batch jobs read the stamp** (all inside existing SQL, no new calls):

- RAPTOR: `SELECT_CHUNK_VECTORS_SQL` joins `documents` and requires `llm_enrichment = true`, so
  flagged chunks never enter clustering. Higher levels read `summaries`, which `clearSummaries`
  empties each run and which are built only from level-0 members, so level 0 filtering is
  transitively sufficient. `RaptorStore` gains `countPolicyExcludedChunks` for the
  `excludedByPolicy` log line.
- Community summaries: `CommunityStore.loadPolicyExcludedEntityIds` removes entities before
  summarisation (once per run, before level 0; an emptied assignment is dropped). **Deviation from
  the plan's A9 design:** the plan assumed `links` carry `document_id`. They do not, and
  `entities.metadata.lastSeenDocumentId` is last-writer-wins, so "any supporting document is
  flagged" was not computable. Migration `0024` adds `entity_documents(tenant_id, entity_id,
  document_id, llm_enrichment)` (RLS as `0016`), written by `AgeGraphStore.upsertEntities` in the
  same relational transaction for every entity it upserts or uses as a relationship endpoint
  (`ON CONFLICT ... DO UPDATE SET llm_enrichment = EXCLUDED.llm_enrichment`, so re-ingesting a
  document refreshes its copied flag, e.g. after the container is re-enabled). `llm_enrichment` is
  copied from the document at write time and there is no FK on `document_id`, so the flag copied from a
  document that has since been **deleted** or renamed remains: intentional fail-closed, because the
  entity content already exists in the graph. An entity is excluded if **any** `entity_documents` row
  points at a flagged live document, or at a deleted document whose copied flag is false; the legacy
  `lastSeenDocumentId` stamp is consulted **only for entities with no `entity_documents` rows**. The
  query is set-based: the tenant's flagged document ids first (partial index
  `idx_documents_llm_disabled ON documents (tenant_id, id) WHERE llm_enrichment = false`, added to
  migration `0023`), joined to `entity_documents`. A failure to
  compute the exclusion set aborts the run (fail closed) rather than summarising unfiltered.
- Reconciliation: `ReconciliationSource` excludes flagged facts (see `spec-reconciliation.md`).

**Query-time synthesis exclusion (plan Phase 5, 2026-11-25).** The `documents.llm_enrichment` stamp
is also read at query time. `PgIndexQuery` resolves it with one extra post-`LIMIT` statement
(`SELECT_LLM_STAMPS_SQL`, bounded by the result page; the dense/lexical candidate SQL is unchanged) and
returns it as an additive optional `llmEnrichment?: boolean` on `CandidateHit`, `ChunkDetail`,
`PropositionDetail`, `DocumentDetail` and `SummaryDetail`. A chunk or proposition carries its own
document's stamp; a RAPTOR summary is `true` only if it has at least one member chunk and every member
resolves to an unflagged document (one rule for every level, since `chunk_ids` is the union of
descendants); a ref the lookup did not return is `false`. **Absent means unknown and every consumer must
treat it as flagged.** Query-time HyDE, query-context inference and multi-query rewriting send only the
caller's query string, never retrieved text; the reranker is a local ONNX model with no `ChatModel`.
`search/` and `wiki/` consume it (`spec-search.md`, `spec-wiki.md`); `mcp-server/`
builds its wire objects field by field, so the field does not reach the MCP wire.

**Ports (both owned by `indexing/domain`, rule 14).** `ContainerIndexingPolicyResolver`
(`resolve({tenantId, source, containerKey?, language?}) -> EffectiveIndexingPolicy`), consumed only
by `IndexDocument`/`ReindexDocument`; and `ContainerIndexingPolicyAdmin`
(`get/list/set/delete`, `getTenantDefault/setTenantDefault`, `countUnstampedBySource` (one grouped query),
`countStampedByContainer`), consumed only by `accounts/app`. Both are implemented by one
`PgContainerIndexingPolicyStore` over `container_indexing_policy` (`0021`) and
`tenant_indexing_default` (`0022`), all with `tenant_id` + RLS, and share one instance at the
composition root. The existing `EnrichmentLayerConfigResolver`/`Admin` stay exported (the tenant
layer reads through them). `DocumentIngestService`'s dependency changed from
`enrichmentLayerConfigResolver` to `containerIndexingPolicyResolver`.

**Observability.** Per-document decision log carries `llmEnrichment`, `layer2Enabled`,
`layer4Enabled`, `containerKey` and `resolvedFrom` (the winning layer per field, or `fail_closed`).
Counter `indexing_llm_skipped_total{layer=enrich_chunk|propositions|entities, reason=policy|fail_closed}`
(`apps/server/src/indexing-policy-observability.ts`); **a sustained non-zero `reason=fail_closed` rate
means the policy store is unreadable and documents are being under-enriched**, and is an alert
condition. Each batch job logs an `excludedByPolicy` count (chunks / entities / facts) per run.

**Known gaps (stated, not hidden).**

- Documents indexed before `0023` are not matched to any policy (A4); set a policy, then run a full
  re-sync of the container.
- A policy written after a container's first sync does not purge already-derived artifacts
  (propositions, prefix metadata, entities, summaries). Flipping off stops future calls and excludes
  stored content from batch jobs; remediation of existing data is a re-sync or `ReindexDocument`.
  A "purge derived data" action is not built.
- Entities written before `0024` have no `entity_documents` rows. Only the last-writer stamp covers
  them, so a flagged repo's symbol re-seen by a normal document before `0024` can still reach
  community summarisation. Closed by re-sync of the flagged container.
- Ingest/policy race: a document being ingested at the instant its policy flips may be enriched
  with the old value. Closed in practice only by setting the policy before first sync.
- `link` facts hold no free text and are not excluded from reconciliation.
- Provider choice itself (`LLM_PROVIDER`/`INDEXING_LLM_PROVIDER`) is outside this policy.
- Policy resolution and the stamp-based exclusions fail closed, which means a document can be
  under-enriched (never over-exposed) while the policy store is unreadable; the next ingest repairs it.
- A legacy document with `container_key` NULL cannot be matched by a container policy (A4) and
  stays stamped `true` until a keyed re-sync; a tenant-default flip to off does stamp it. A stored
  document with a NULL key is never re-enabled by `ReindexDocument` (it fails closed).
- Wiki structure titles are not stamp-filtered: the `ObserveStructure`/`ListEntities`/`LIST_SUMMARIES`
  inventories can show entity names and summary prefixes derived from a flagged container as sidebar
  and page titles to readers who may already read that content. Those titles never reach a model
  (see "Query-time synthesis exclusion"). Filtering them would need provenance stamps on entities and
  summaries and a `wiki.page` schema change, which is not built.
- Content already exported to Confluence by the wiki export, and prose generated before a flip,
  stays where it is; re-export after the flip.
- A flip to off is one atomic transaction (policy row and every matching `documents` stamp commit
  together). On a very large container that transaction is long and the HTTP request can outlast the
  8 s budget that only governs flips to on; this was accepted for privacy and is not measured on a
  200k-document container.
- Rollback to code older than this change, or to a deployment where connectors were not paused,
  ignores the policy entirely (see "Rollout and rollback").

**Rollout and rollback.** Migrations `0021`-`0024` are additive and expand-only; deploy ahead of
code. *Mixed-version window:* between the first new pod starting and the last old pod stopping, an
old pod can still write documents (`container_key = NULL`, `llm_enrichment = true`) with no policy
check, so deploy with the affected connectors paused (`enabled: false`) and re-enable after the
rollout (on the single-host compose stack that is one restart). *Rollback hazard:* rolling the code
back to before this change makes every container LLM-eligible again regardless of policy rows (old
code ignores them); pause connectors before any rollback.

### Layer shipping plan

| Layer | Index cost | Query benefit | Ship |
|---|---|---|---|
| Chunk-level fact context | none (config + metadata) | scope/trust/sensitivity/staleness filtering & ranking | MVP |
| 1 — Prefix-fusion | 1 LLM call/chunk at ingest | vocabulary bridge, index-time | MVP |
| 5 — HyDE | 1 LLM call/query | vocabulary bridge, query-time | MVP |
| 2 — Propositions (+ fact context) | 1 LLM call/chunk + embed | fine-grained fact retrieval, per-fact context precision | Phase 2 — first |
| 3 — RAPTOR | batch job + LLM/cluster | broad thematic questions | Phase 2 — after Layer 2 |
| 4 — GraphRAG communities (+ per-relationship context) | batch job + LLM/community | corpus-wide sensemaking | Phase 3 |

### Alternatives considered

Evaluated against the five layers above during MVP design; not adopted for MVP. Recorded here so
the tradeoff isn't re-litigated from scratch later — revisit only if the specific trigger noted
per item actually materializes.

- **Contextual BM25 hybrid retrieval (Anthropic's "Contextual Retrieval").** Layer 1's
  prefix-fusion is functionally the same core mechanism — an LLM-generated context prepended
  before embedding. Anthropic's variant additionally feeds that same generated context into a
  sparse/BM25 index and fuses dense+sparse candidates before an optional rerank, reporting a 49%
  reduction in top-20 retrieval-failure rate over dense-only (67% with reranking added).
  **Not adopted as a new indexing layer for MVP:** fusing dense+sparse candidates is not a new
  layer and not a `search/` ranking-policy decision — it is internal to `indexing/`'s read port,
  which returns *one* scored candidate list (per "Retrieval interplay" below; `spec-search.md`
  decision 15 mandates only a monotone `baseScore`). If a chunk-level sparse index is added, it
  is a derived lexical column beside the chunk text, not a second `source_type`-shaped artifact
  and not a rewrite of this spec.
  **Amended 2026-10-12** (`plan-workstream-3`): the earlier wording here said
  search fuses; that contradicted `spec-search.md` decision 15 and the `IndexQuery` port shape and
  is corrected above. Chunk/proposition `fts` columns and an adapter-internal lexical arm
  (reciprocal-rank fusion, behind `INDEXING_HYBRID_RETRIEVAL`, default off) are now planned —
  see "Data model".
- **ColBERT v2 / PLAID late-interaction retrieval.** A per-token multi-vector alternative to
  cross-encoder reranking, now latency-viable at scale (PLAID's centroid-based pruning cuts
  search latency ~7x on GPU, reaching tens of milliseconds at >100M passages, per the
  ColBERTv2/PLAID papers). **Not adopted for MVP:** it requires a second, token-level index
  distinct from the single unified `embeddings` table this spec is built around, for a benefit
  (finer-grained mid-tier reranking) the existing Post-MVP "Re-ranking" item already targets with
  a cross-encoder. Revisit as *the* concrete implementation of that Post-MVP item only if
  cross-encoder reranking clears its own graduation trigger (Post-MVP, above) and then
  demonstrably underperforms against the golden query set — not as a parallel addition to it, and
  not ahead of cross-encoder reranking actually being tried. **Status (2026-08-13):** the "not
  ahead of cross-encoder reranking actually being tried" clause is now satisfied — cross-encoder
  reranking cleared its graduation trigger and shipped default-on
  (`docs/plans/plan-cross-encoder-reranking.md`). Its golden-set result was neutral, not the
  "demonstrably underperforms" half of this revisit condition, so ColBERT/PLAID remains not
  adopted.
- **LazyGraphRAG as Layer 4's build strategy.** Microsoft's variant defers all LLM calls to query
  time (NLP noun-phrase extraction + graph statistics at index time, no LLM entity/relationship
  extraction or community summarization), directly targeting the index-time cost/latency Layer 4
  is expected to carry. **Not adopted for MVP:** Layer 4 already ships last (Phase 3, lowest
  priority) and isn't currently blocking anything, and the specific cost-savings magnitudes
  claimed for LazyGraphRAG weren't independently verified against a primary source. Because
  `GraphStore` is a port (see "Ports" above), swapping Layer 4's build strategy later is a new
  adapter behind the same port, not a schema or use-case change — worth prototyping against real
  corpus cost data once Layer 4 is actually about to ship, not before.

## Retrieval interplay (for the search spec, documented here for context)

**Ownership note (per `spec-modules.md`):** everything described in this section happens
*inside* `indexing/`'s read port — the SQL below is issued by `indexing/`'s own Postgres
adapter, never by `search/` directly. `search/` calls indexing's read port with a vector plus
filters and gets back scored, context-annotated results; it never runs a `SELECT`/join against
`embeddings` or `fact_context` itself (architecture rule 11; `spec-modules.md`'s "Data
ownership" — "two modules reading/writing the same table directly" is a named red flag). The
concrete read-port signature is now fixed by `spec-search.md` (the `IndexQuery` port —
resolving `spec-modules.md`'s open decision); the *contract* — vector in, hard-filtered
candidates with fact-context fields out — is fixed here.

All four embeddable artifact types share one `embeddings` table, so a single HNSW scan can hit
chunks, propositions, summaries, and community summaries simultaneously —
`WHERE source_type = ANY($1)` restricts to a subset when the caller wants to. This is the
reason the schema unifies them behind `source_type`/`source_id` rather than one table per
layer: indexing's read port gets multi-altitude retrieval "for free" from a single query,
instead of fanning out to N separate vector searches and merging.

Indexing's read port additionally joins `fact_context` on each hit's `(source_type, source_id)`.
The split of responsibility over the fact-context signals is fixed by `spec-search.md`
(honoring `spec-fact-context.md`'s ownership — its Non-goals assign the scoring algorithm to
the search spec, and it wins over this document on conflict): **sensitivity, temporal
validity, and supersession are hard filters, applied here, inside the read port** — a
filtered-out row is indistinguishable from an absent one by the time results cross the port.
**Scope match, trust tier, epistemic status, staleness, and environment/region match are
ranking signals, applied by `search/`'s RankingPolicy, not here** — the port's job is to
*return* those context fields on every candidate (alongside a monotone base relevance score),
never to fold them into its own scoring (an environment/region mismatch demotes, never
excludes, since extraction of these tags won't be perfect — but the demoting itself is
`search/`'s). Every returned result carries its context fields so the consuming agent sees
applicability. The normative requirements — including the query-context object search calls
must accept and pass through to this port — live in `spec-fact-context.md`, "Retrieval
requirements."

Summaries and communities have no per-fact context rows (they aggregate many facts), but they
must not become a sensitivity bypass: the RAPTOR and community-summary build steps record the
**most restrictive sensitivity among their member chunks** (in `summaries`/`communities`
`metadata` for now — promote to a real column if it proves hot), and indexing's read port
applies the same hard sensitivity filter to them. **Corrected 2026-10-14
(`spec-multi-altitude-retrieval.md` risk R4): this holds for summaries only.** A community's recorded
sensitivity is the max over its member entities' *link* `fact_context`, which does not cover the
entity names/child text its summary is built from, so a community can be `public` while containing
confidential content; the community arm is therefore **planned, blocked on O1** (a follow-up spec),
not live. Also amended: a summary with no `sensitivity` metadata key is `confidential` for search and
fetch (formerly `internal` in the search arm), and the summary arm is reachable from `knowhow_search`
only behind `SEARCH_INCLUDE_SUMMARIES` (default off). Aggregates may outlive deleted or reclassified
members until the next batch run (O2, accepted on dogfood). `getAggregateDetail` (summaries) returns
the row plus member chunk refs, filtered in one tenant-scoped batch query through the same
sensitivity/supersession/temporal predicates as the chunk arm (`asOf` now, expired and superseded
excluded; a chunk with no `fact_context` row is excluded, fail closed) and silently capped at 200
with no truncation flag; absent and filtered are both `null`. The member filter narrows refs only,
it is not a content boundary: summary text still embeds hidden or deleted members until the next run. Other context axes (scope, temporal,
epistemic) are deliberately not aggregated onto summaries — they're meaningless over a mixed
cluster.

## Testing plan

Per `docs/rules/rule-testing.md`, the pyramid applies here specifically as:

- **Unit (majority):** chunking boundary logic, prefix-fusion prompt→embedding-input assembly,
  proposition/entity extraction parsing (given a fixed LLM response, does the domain logic
  produce the right rows), RRF/source_type filtering logic, staleness/cascade logic — all
  against faked `Embedder`/`Enricher`/`VectorStore`/`GraphStore` ports. Fact-context rules get
  dedicated units: the narrow-only sensitivity rule (extracted `public` on a `restricted`
  source stays `restricted`), scope precedence (explicit in-text override replaces the
  inherited default, `scope_source` recorded), proposition/link context initialization from
  the chunk row, and explicit cleanup of polymorphic `fact_context` rows on re-ingestion.
- **Integration (few, one per adapter):** Postgres adapter against a real Postgres+pgvector+AGE
  container (schema migrations apply, HNSW index used, `ON CONFLICT` upsert behaves, and
  `FORCE ROW LEVEL SECURITY` actually blocks a cross-tenant read — per `spec-tenancy.md`'s
  testing implications), the embedding adapter against the real local model (dimension check,
  determinism).
- **`RawChatModel` adapters — one contract test per provider, shared assertions.** Write a single
  contract test suite (send a fixed prompt, assert the adapter's response parses to the expected
  shape and reports usage) and run it against all three adapters — this is what actually proves
  swappability, not just that each adapter compiles against the interface. `InstrumentedChatModel`
  itself (the sole `ChatModel` implementer `Enricher` actually calls) has its own separate unit
  suite, owned by `spec-llm-observability.md`, covering the wrapping/recording/OTel-emission
  behavior — not duplicated here. The suite includes
  context-bearing fixtures: chunks with known epistemic statuses (a proposal vs. a decision),
  explicit temporal windows, and conditional statements (asserting the "if" survives
  propositionization), so a provider that extracts facts but mangles context fields fails the
  contract, not production. **Amended 2026-08-09 — "Annual recurring windows and `components`"
  (`spec-fact-context.md` axis 2 / axis 11, Assumption A3):** the suite gains three more fixtures,
  landing in the same change as the extraction-prompt widening described under "Fact context" →
  "Annual recurring windows and `components`", above — a seasonal/recurring chunk (asserts
  `recurrence`/anchor extraction), a component-heavy chunk (asserts `components` extraction and
  normalization — lowercase/trim/dedupe, printable-character allowlist, cap 8 × 64 chars), and an
  invalid-recurrence-value chunk (asserts the closed-enum drop behavior: an LLM emitting e.g.
  `'monthly'` is dropped, never stored). Run across every configured provider, same as the
  pre-existing fixtures in this paragraph. LM Studio's version
  runs routinely in CI (fast, free, local). Bedrock/Vertex versions require live cloud
  credentials — gate them behind a separate job (nightly or pre-release), not every CI run;
  a stubbed/recorded-response version of the same contract test can still run routinely to
  catch request/response-shape regressions without needing live credentials each time.
- **E2E (fewest):** one full pipeline test — ingest a document, assert it is retrievable via
  each layer that's implemented, run against real Postgres/AGE, no internals reached into.

No sleep-based waits for the background batch jobs (RAPTOR, community detection) in tests —
drive them synchronously in tests rather than waiting on a real scheduler.

## Scalability notes

Carried over from the reference implementation's measured/estimated headroom — revisit once
real corpus size is known for this project:

| Metric | Expected headroom |
|---|---|
| Documents | 10M+ rows, Postgres handles comfortably |
| Chunks | 50M+ rows with GIN + HNSW indexes |
| Vectors | 50M+ rows storable with HNSW; **dense-arm latency is not sub-100 ms** — see "Measured dense-arm latency" below |
| Concurrent writers | Postgres MVCC; serialize writes per source document to avoid races on the same `document_id` |

HNSW parameters (`m=16, ef_construction=64`) are conservative defaults — tune upward for
recall at the cost of build time/memory once real query patterns are known.

**Measured dense-arm latency (amended 2026-10-15).** The earlier "sub-100ms at 50M" claim was never
measured and is withdrawn. Phase 1 of `plan-workstream-5` (`tools/dense-arm-scale-check.ts`,
pgvector 0.8.6, random unit vectors, 50 chunks/doc) measured the *shipped* dense statement
(`SEARCH_CANDIDATES_SQL`): its plan is a `Seq Scan on embeddings` feeding hash joins, never
`idx_embeddings_hnsw`, because tenant/sensitivity/temporal/supersession joins and filters precede
`ORDER BY base_score DESC LIMIT`. p50 is 328 ms at 50k chunks, 922 ms at 200k and 2057 ms at 500k
(linear in corpus size, flat across `limit` 50/150/500); an exact brute-force `ORDER BY embedding
<=> $1` is 20 / 46 / 86 ms; the HNSW index is 102 MB / 410 MB / 1.02 GB. Recall is 1.00 today
because the plan is exact. Nothing above 500k chunks has been measured.

**HNSW query-time parameters and retrieval interplay (decided 2026-10-15).**

- The index is only reachable if the dense arm orders by the bare distance operator against
  `embeddings`. Option chosen (O1): (a) iterative index scan, `hnsw.iterative_scan =
  relaxed_order|strict_order` (pgvector >= 0.8), keeping filter-after-ANN semantics but scanning on
  until `LIMIT` rows survive the filters or `hnsw.max_scan_tuples` is hit; if the measured
  recall/latency of (a) fails the bar, fall back to (b) an ANN-first restructure (per-arm
  `ORDER BY embedding <=> $1 LIMIT n*k` CTE, then joins and every hard filter on those rows).
  (c) per-tenant/partitioned indexes is not selected; it needs its own plan and a `spec-tenancy.md`
  amendment.
- `hnsw.ef_search` is set transaction-locally (`set_config(..., true)`, parameterized, integer in
  [1, 1000]) inside the tenant-scoped transaction, via `INDEXING_HNSW_EF_SEARCH`; unset = pgvector's
  default 40 = today's behavior. Without iterative scan an HNSW scan returns at most `ef_search`
  rows, so it must be >= the requested `limit` (overfetch floor is 50).
- Every hard filter (tenant, sensitivity, temporal window, supersession) still applies to every
  returned row; the only change is that the candidate *set* becomes approximate and may be short.
  A short return degrades quality for that tenant, never confidentiality. It is observable via
  `indexing_dense_arm_short_total`.
- Quantization (halfvec/binary index expression, O3) is **default no-go**: revisit only if the
  index no longer fits in RAM headroom on the managed instance or a stated latency target is missed.
- Defaults stay inert: enabling any of the above needs the plan's Phase 4 verdict and explicit owner
  approval.

## Amended 2026-12-25 (`plan-rag-gaps-2026-12.md`, Phase 0): Layer 4 `EntityExtractor` port is gated, not yet adopted

Status note, not a decision to build. `plan-rag-gaps-2026-12.md` Phase 6 proposes an indexing-owned `EntityExtractor` port
(declared in `indexing/domain`, all adapters in `indexing/adapters`, no new module-graph edge) with the existing LLM path as
one adapter and a deterministic adapter as the second. **It is adopted into this spec only if the Phase 6a gate passes**
(pre-registered: entity recall at least 70% of the LLM adapter's on the labelled sample, precision not lower, LLM calls per
document down at least 50%; Q8). Otherwise Phase 6a records a decision-log entry here stating the no-go and nothing else
changes. Phase 0's cost baseline is in `docs/research/research-rag-gaps-baselines-2026-12-25.md`. The pre-existing defect
that re-ingest and delete never retract entities or links (A22) is out of that plan and tracked as a follow-up.

**Decision-log entry (2026-12-25, Phase 6a): gate NOT RUN, `EntityExtractor` port not adopted.** The scorer and the
pre-registered thresholds are built (`tools/entity-gate-eval.ts`); no labelled sample exists because no non-code source is
indexed on the instance and no hand labels or independent judge were available. Phases 6b-6d (port, `LlmEntityExtractor`,
deterministic adapter, `INDEXING_DETERMINISTIC_ENTITIES_ENABLED`, laws LG1/LG2) were not built. Layer 4 is unchanged. Record:
`docs/research/research-layer4-gate-2026-12-25.md`.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 0, P0-8): visibility columns and viewer-aware reads

Normative text for private memory (`spec-shared-memory.md`, "Phase 0 findings"). Not built.

- **Columns.** `documents` and `connector_push_inbox` gain `visibility TEXT NOT NULL` (`'org'` or `'private'`)
  and `owner_subject TEXT` (the member id, `user:<uuid>`; NULL for non-note sources). A row read with a
  missing visibility means `private`; a sourced upsert push with missing or invalid values is parked
  (`spec-shared-memory.md` finding 8), never defaulted to `org`. A visibility change is a new upsert of the
  same `source_id`.
- **Denormalisation (P1-01 decision, 2026-12-27).** The SQL predicate
  `(visibility = 'org' OR owner_subject = $viewer)` is the authoritative control; `visibility` and
  `owner_subject` ARE denormalised onto `chunks` and `embeddings` (measured: never slower than the join, finding 9;
  RLS itself unmeasured, so no RLS backstop ships unless an operator reruns with a non-superuser read role). Whichever is chosen, share,
  unshare and forget update every copy in the same transaction.
- **Migration `0027_*` (next free in `packages/indexing`), `documents` only.** `connector_push_inbox` belongs to `connectors/runtime`, whose own migration `0012_*` (after `0011_push_inbox_scopes.sql`) adds its `visibility`/`owner_subject` columns; indexing never alters that table. Adds the columns on `documents`, backfills every existing
  `agent-notes` document to `visibility = 'org'` with `owner_subject` taken from the `source_id` prefix
  (`<authorUuid>/` becomes `user:<authorUuid>`), and leaves other sources `org` with NULL owner. Rows whose
  prefix does not parse get `org` and a NULL owner (they stay shared, as they are today) and are counted in a
  structured migration log line (`notes_backfilled`, `owner_unparseable_count`, `duration_ms`; WARN when the unparseable count is above 0). Idempotent; the integration test asserts the backfill and the new index.
- **`DocumentCatalog`.** `count`, `exists`, `find` and `list` gain a required `viewer: string | null` and carry
  the predicate. The tenant-cap `count` used by `RememberNote` is a separate writer-side method that counts
  all notes (accepted exposure, finding 6). Writer-side ports (`DocumentStore.listDocumentRefs`,
  `getStoredDocument`, sweep-diff) stay viewer-less and are never exposed as a search path.
- **`HitSourceLookup`** reads only refs search already returned, after the predicate; it is an existence oracle
  on pre-filtered ids only.
- **`IndexQuery`.** Every method marked V in the inventory takes a required `viewer`; `getDetail` and
  `getAggregateDetail` of a private ref owned by someone else return `null`, identical to absent.
- **Derived layers.** Notes stay in `LLM_FORBIDDEN_SOURCES`, so no proposition, summary, entity, link,
  community or conflict row exists for a note; derived tables need no predicate while that holds. Visibility
  must never change a note's source name.

## Open decisions

- ~~**Embedding runtime/language.**~~ **Resolved:** TypeScript, single pnpm-workspace monorepo,
  one package per module (cross-cutting decision, this repo). The local embedding model runs via
  `@xenova/transformers` (transformers.js over ONNX Runtime), an all-MiniLM-L6-v2-class model,
  384-dim — matching the `vector(384)` schema fixed above, no coincidence: this *is* the pinned
  reference choice from "Embedding model" below, not a separate pick. It sits behind the
  `Embedder` port owned by `embedding/domain` (`spec-modules.md`), so indexing itself never
  imports `@xenova/transformers` directly — swapping the concrete model later (a different
  ONNX checkpoint, a different dimensionality) is a re-embed plus an adapter change inside
  `embedding/adapters/`, never a rewrite of `indexing/` or its callers. This is a deliberately
  separate axis from the `ChatModel`/`LLM_PROVIDER` swap below: one port varies the embedding
  backend, the other varies the enrichment LLM backend, and neither leaks into the other's
  adapter. Also resolves `spec-modules.md`'s "Repo shape" open decision, which was explicitly
  blocked on this pick (one pnpm-workspace monorepo, one package per module — see that spec for
  the amendment).
- ~~**Bedrock vs. Vertex in production.**~~ **Resolved:** support **both**, simultaneously, behind
  a single `LLM_PROVIDER` env var read once at the composition root (not per-call, not implicitly
  inferred from which credentials happen to be present) — exactly the switch this section
  previously flagged as needed if both were supported at once. **Production defaults to
  Bedrock** — "wherever the rest of the platform runs" (per the Provider table above) resolves to
  AWS for this platform today, and Bedrock is listed first in every table in this spec on that
  basis. Vertex remains a fully-supported second adapter behind the same `ChatModel` port, not a
  hypothetical: `vertex.ts` ships alongside `bedrock.ts`, exercised by the same per-provider
  contract test suite (Testing plan), so it's available the moment a workload needs to run on
  GCP instead — no `Enricher` change, no new port, just wiring `LLM_PROVIDER=vertex` at deploy
  time. Neither provider is hardcoded anywhere in `enrichment/` or `indexing/`; the `ChatModel`
  port is what makes a *third* provider (e.g. Azure OpenAI) addable later as one more adapter
  file plus one more `LLM_PROVIDER` value, never a fork of `Enricher`.
- ~~**Concrete models per provider.**~~ **Resolved (default, not final):** pin production Bedrock
  to a Claude Sonnet-class model via `BEDROCK_MODEL_ID` (a general-purpose model with strong
  instruction-following, not a Titan-class model — Sonnet-class is the safer default for the
  JSON-following reliability this pipeline depends on across five layers of extraction prompts).
  This is a *default*, not a final pick: the actual version pinned in `BEDROCK_MODEL_ID` (and,
  when `LLM_PROVIDER=vertex`, `VERTEX_MODEL_ID`) is gated on passing the per-provider contract
  test suite (Testing plan) — specifically its context-bearing fixtures (epistemic status,
  temporal windows, conditional-statement preservation) — not chosen by cost comparison alone. A
  model that fails that suite is not a valid default regardless of price. Because "Model-per-role
  mapping, not a single hardcoded model string" (LLM provider abstraction, above) already forces
  the model id into config, re-pinning to a newer Sonnet-class model on either provider as it
  becomes available is a config change gated on the same contract test, never a code change.
- ~~**Re-embed strategy on model change.**~~ **Resolved:** an explicit, operator-triggered
  reindex/re-embed command (a new `indexing/app` use case, `ReembedCorpus` or reuse the existing
  `ReindexDocument` use case looped over every document — implementation detail for the
  connector/ops tooling, not this spec) plus a passive **model-mismatch scan**: since every
  `embeddings` row already records its `model` (schema above), a scheduled or on-demand query
  (`SELECT DISTINCT model, count(*) FROM embeddings GROUP BY model`) reports drift — any row
  whose `model` isn't the currently-configured `Embedder.model` is stale and flags for re-embed.
  Deliberately **not** Postgres-trigger-based auto-embed (`pgai`/`pg_vectorize`-style) — that
  stays a distinct Post-MVP item below, since it couples the embedding call to a DB trigger
  rather than the application layer, and re-embedding an entire corpus is expensive enough
  (batch job, rate limits, cost even for a local model at scale) that it should always be an
  observable, operator-initiated action, never something a schema change silently kicks off.
  This keeps the migration decoupled (ops tooling, not core pipeline logic) and observable (the
  mismatch scan is the detection mechanism, independent of whichever command performs the fix).

## Post-MVP

Each item below carries a concrete, checkable trigger — a condition to test against real data,
not a vague "revisit later." An item graduates only when its trigger is actually observed and
stays parked otherwise, the same discipline `spec-fact-context.md`/`spec-search.md` already apply
to their own tunable defaults (recalibrate against evidence, don't guess ahead of it).

| Feature | Description | Graduation trigger |
|---|---|---|
| Re-ranking | Cross-encoder re-ranking of top-K hybrid results before returning | `spec-search.md`'s golden query set (precision@10/MRR) plateaus across ≥2 consecutive ranking-weight tuning passes — the two-stage retrieve + multiplicative-rank pipeline alone has hit its ceiling. **Met — shipped default-on 2026-08-13**, per `docs/plans/plan-cross-encoder-reranking.md`. |
| Webhook-driven ingestion | Push-based updates instead of polling, reduces staleness window | Measured p50 staleness (source change → indexed) for a real connector in production exceeds that source's own SLA/expectation under polling |
| Incremental RAPTOR/community updates | Avoid full recompute on every batch run as corpus grows | A full RAPTOR/community batch run no longer completes within its scheduled window (nightly/triggered cadence) as corpus size grows |
| Fine-grained access control | Row-level security in Postgres for per-team/per-source visibility rules beyond tenant isolation — tenant-level RLS itself is now MVP, per `spec-tenancy.md` | A concrete, blocking requirement from a real tenant for visibility narrower than sensitivity tiers + tenant RLS already provide — not an anticipatory ask |
| Auto-embed via triggers | `pgai`/`pg_vectorize`-style Postgres triggers, removing the embedder from the app layer — explicitly rejected for MVP re-embed (see "Open decisions" → "Re-embed strategy on model change"): re-embedding is expensive and operator-visible enough to stay an explicit application-layer action, not DB-trigger-implicit | The passive model-mismatch scan (above) shows re-embeds are being missed or delayed often enough in practice to justify removing the manual trigger step |

## Owner decisions (2026-10-17, delegated by the owner)

- **Layer-1 prefix cap:** the prefix is capped at its 96-token reserve (deterministic truncation, logged),
  replacing the earlier "decide once warnings quantify overflow". Own change under the architecture and
  testing rules.
- **Embedder (Workstream 1):** an embedder bake-off PRD is authorised (>= 512-token window,
  Matryoshka-capable, CPU-viable, evaluated on the golden set). Dimensions stay **per-adapter-pinned, not
  config-driven** (recommendation accepted): dimensionality changes atomically with the model swap and its
  migration.
- **RAPTOR scheduler:** `start()` runs an immediate first tick on boot only for tenants whose summary set is
  empty; otherwise it waits for the interval (avoids re-running LLM summarization on every restart).
- **Ingest dedup (Workstream 7):** superseded 2026-12-16: enforce is built for every format, `code`
  included, without the readout gate (`plan-skip-unchanged-ingest.md`). Cross-source and
  near-duplicate dedup stay deferred. Operator procedure: `docs/ops/hosting.md` Decision 11.
- **Quantization / Matryoshka storage:** NO-GO stands. **Farther out** (Leiden, late chunking, ColPali):
  unsequenced.

### Phase 1 decisions (P1-03, 2026-12-27; `spec-shared-memory.md` "Phase 1 decisions")

- `computeIngestFingerprint` includes `visibility` and, when `private`, `owner_subject`: a share/unshare of
  identical content is never skipped as unchanged, and two owners' identical private notes never collide.
  Landed before private notes were switched on (the `AGENT_NOTES_PRIVATE_ENABLED` flag was removed 2026-12-28).
- `private` documents are excluded from RAPTOR, entity and community extraction (law-enforced), on top of notes
  being in `LLM_FORBIDDEN_SOURCES`.
- Member-facing `DocumentCatalog.count` is viewer-scoped; the tenant-cap count and the note gauge stay writer-side, all notes.
- Migrations: indexing `0027_*` (`documents`, plus the `chunks`/`embeddings` denormalised columns); runtime `0012_*`.
- Metric: `indexing_enrichment_blocked_total{source}` (owning-module prefix); counted at callers of `applySourceLlmOverride`.

### Phase 2 decisions (P2-01, 2026-12-27; `spec-shared-memory.md` "Phase 2 decisions")

- `shared_by` / `shared_at` are stamped on a `private` to `org` transition from the push payload (runtime migration
  `0013_*` carries them through `connector_push_inbox`); cleared on `unshare`; a replay keeps the first stamp.
- `DocumentCatalog` gains an owner-scoped content read, `readOwned(tenant, owner, key)`, returning the stored body and
  visibility of the owner's own note only (another owner's or an absent key returns `null`). It lets `share` re-run the
  tripwire on the stored body and re-push it verbatim.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 3, P3-1; `spec-shared-memory.md` "Phase 3 decisions")

- `documents.expires_at TIMESTAMPTZ NULL` (migration `0028_*`, no backfill, partial index where not null) carries a
  per-note expiry (P3-D1); `updated_at` is not a TTL because re-pushes and `TOUCH_UNCHANGED` reset it. Ingest carries
  an optional `expiresAt` from the push event and writes it on every upsert; the unchanged-skip does not skip a
  change to it.
- **As built (P3-14):** `DocumentCatalog.listExpired(tenantId, source, {now, limit, cursor?})` (class `W`, registered
  in `read-surfaces.ts`, writer-side, no viewer) returns `{sourceId, visibility, expiresAt}` items, oldest expiry
  first, keyset-paged, never a body or title. The planned `listOwnedKeys` was not added: forget-all uses the existing
  owner-scoped `list`. `find` and `findContent` carry `expiresAt` when set. The connector runtime's inbox gains
  `deleteUpsertsForPrefix` (drops a caller's pending upserts so none lands after a bulk delete).
- **Not built:** the member-read predicate `expires_at IS NULL OR expires_at > now()` (P3-D2). An expired note stays
  readable until the sweep deletes it; see `spec-shared-memory.md` "Phase 3 as built".
- Delete removes the document, chunks, embeddings and `fact_context` in one transaction. The erasure guarantee is
  bounded by P3-D6: absent from every read path; bytes may persist until vacuum and backup rotation.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 4, P4-1; `spec-shared-memory.md` "Phase 4 decisions")

- New table `memory_costing_settings` (migration `0029_memory_costing_settings`, one row per tenant, tenant RLS,
  no backfill; absent row reads as defaults) owned by `indexing/`, following `EnrichmentLayerConfig` (P4-D1): a
  `MemoryCostingResolver` (`resolve(tenantId)`, for the Phase 5 job and the agent-notes TTL seam) and a
  `MemoryCostingAdmin` (`get`/`set`, consumed by `accounts/` only), split per architecture rule 14. Money is
  integer micro-USD, model tiers are the closed enum `general | indexing` (P4-D2, P4-D3). Last-run columns are
  written by Phase 5 only (P4-D5). Settings are never sent to a model.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 5, P5-1; `spec-shared-memory.md` "Phase 5 decisions")

- New source `agent-beliefs` (P5-D1/D2): added to `LLM_FORBIDDEN_SOURCES`, `index-document`'s `NOTE_SOURCE` handling asserts explicit
  `visibility` (a belief without one is rejected), `sourceId` `org/<hash>` or `<ownerUuid>/<hash>` (P5-D3). New read port
  `BeliefDocumentLookup` (tenant, source `agent-beliefs`: `sourceId` and stored content, for the evidence-hash skip, P5-D4), consumed by
  `agent-notes/` through its own `BeliefStore` port, split per architecture rule 14. No new table, no migration. Last-run columns of
  `memory_costing_settings` are now written by the job (P4-D5).

## Amendment 2026-12-29: memory groups (G0; proposed, nothing built)

Source: `docs/specs/spec-shared-memory.md` "Phase G decisions" and `docs/plans/plan-memory-groups.md`. `documents.group_id uuid NULL` (migration `0030_*`), `documents_visibility_check` widened to `('org','private','group')`, checks `group` iff `group_id`, partial index `(tenant_id, group_id) WHERE group_id IS NOT NULL`; no backfill. The viewer predicate gains `OR (d.visibility = 'group' AND d.group_id = ANY($14::uuid[]))` in the one function `viewer-filter.ts` (no `IS NULL`, `COALESCE`, `IS NOT DISTINCT FROM`); `viewerGroups: readonly string[]` is required on every V and D read-port request next to `viewer`. Measured within 1.30x p95 of the current predicate (spec-shared-memory.md "G0 verification record"). RAPTOR, entities and communities exclude `group` documents as they exclude `private`. Belief documents take the intersection audience (a `group` belief has `sourceId` `group:<groupId>/<hash>`); the dedup fingerprint includes `group_id`. The `connector_push_inbox` gains `group_id` (runtime migration `0015_*`) with a `group_invalid` park reason.

## Amendment 2026-12-29: memory groups, visibility core (plan-memory-groups.md G2; built, default off)

- Migration `0031_documents_group_visibility.sql`: `documents.group_id uuid NULL` (no FK; accounts owns groups), `visibility IN ('org','private','group')`, `group` requires a group id and only `group` carries one, `private` still requires an owner while a `group` row may be ownerless (a group belief, D6); partial index `(tenant_id, group_id) WHERE group_id IS NOT NULL`. No backfill. (`0030` is the capture kill switch; the plan's proposed number moved.)
- Predicate (`viewer-filter.ts`): `((d.visibility = 'org' OR d.owner_subject = $13::text OR (d.visibility = 'group' AND d.group_id = ANY($14::uuid[]))) AND (expires_at IS NULL OR expires_at > now()))`. `$14` is `viewerGroupsParam(viewer, groups)`: no viewer gives `[]`, malformed ids are dropped, lower-cased, deduplicated, sorted. `viewerGroups` is a REQUIRED field of every viewer-bearing read request and a positional argument of `DocumentCatalog.count/exists/find/findContent` and `HitSourceLookup.lookup`; `read-surfaces.ts` registers each method and `countByVisibility` (writer side, tenant-wide, feeds the cap and `agent_notes_note_count{visibility}`).
- Derived layers: `pg-community-store` excludes `visibility IN ('private','group')`; RAPTOR and AGE entity extraction already read `visibility = 'org'` only. The dedup fingerprint of a `group` row includes owner and `group_id` (other stamps unchanged). `index-document` rejects `group` without a group id and a group id on any other visibility.
- Derived beliefs take the intersection audience: group notes never enter an org or private belief (`ObserveNotes.snapshot` drops them); producing group beliefs is G3, so a stored group belief finds no live evidence and is deleted by the existing drop path.

## Amendment 2026-12-29: memory groups, hygiene read (plan-memory-groups.md G3; built)

`DocumentCatalog.listGroupNotes(tenantId, source, {limit, cursor?})` is a class-W (writer-side) method registered in `read-surfaces.ts`: it lists the `group` rows of one source and tenant as `{sourceId, groupId}`, keyset-paged by `(updated_at, id)` with the shared composite cursor, no viewer predicate and no body. Its only consumer is `agent-notes`'s `ReconcileGroupNotes`, which reverts the notes of a deleted group to `private`. `laws/viewer-filter-sql-scan.test.ts` carries the statement on its reviewed allowlist (tenant and source scoped, returns ids only); the law `laws/viewer-groups-param-scan.test.ts` pins that every read adapter binds the group set only through `viewerGroupsParam`. No migration.
