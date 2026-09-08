# Code AST Analysis — Technical PRD

**Status: Draft. Owner: Andy Beak. Last updated: 2026-09-07.** Specs a new leaf module,
`code-analysis/`, that replaces two heuristic/LLM stand-ins the code connector's indexing path
has carried since MVP with real static analysis: (1) `splitCodeUnits`'s regex function-boundary
guesser (`packages/indexing/src/domain/chunking/units.ts`), and (2) Layer 4's LLM-based
`Enricher.extractEntities` call for `source = 'code'` documents. Both were explicit, documented
placeholders — `units.ts`'s own header comment: "no real AST parser is used ... a connector-
specific real-AST chunker (if ever needed) would be a different Chunker strategy behind the same
port, not a change here"; `docs/plans/plan-improve-code-indexing.md`'s own words, deferring this
exact work five days ago: "a large, separate, multi-language engineering effort ... revisit as
its own PRD if opt-in usage turns out to be common and its quality matters enough to justify the
investment." This is that PRD, triggered by the repo owner naming AST support "a core part of
what I want from codebase connectors" (2026-09-07 interview).

## Problem statement

Two failure modes exist today, both traceable to the same root cause: nothing in the indexing
pipeline actually understands code structure.

1. **Chunk boundaries are wrong.** `splitCodeUnits` is a line-pattern regex covering common
   function/class/method declaration shapes across JS/TS, Python, and Go only — it has no
   understanding of nested scopes, multi-line signatures, decorators, or any language outside
   those three. A chunk can split a function mid-body, merge two unrelated functions into one
   chunk, or silently fall back to blank-line-paragraph splitting for every other language in the
   code connector's own 25-language table (`packages/connectors/code/src/domain/map-file.ts`).
   Every downstream consumer — Layer 1's prefix-fusion summary, embeddings, search relevance —
   inherits whatever the boundary happened to land on.
2. **The entity/relationship graph is either expensive-and-noisy or entirely absent.** Layer 4's
   `Enricher.extractEntities` is an LLM call per chunk. Live measurement against this
   deployment's real corpus (`plan-improve-code-indexing.md`, 2026-09-05) found it was the
   second-largest LLM-token consumer in the whole system, extracting junk from unfiltered
   non-source files (`file: node_modules`, `concept: .git`) — which is exactly why it now
   defaults **off** for `source = 'code'`. That fix was correct given the constraint (an LLM
   call is inherently expensive and non-deterministic), but its side effect is that most tenants
   now get **no** code entity graph at all, closing off the one query shape a graph is uniquely
   good at: "what calls this?", "what would break if I changed this?", corpus-wide code
   navigation that `spec-indexing.md`'s own Layer 4 section names as its purpose ("corpus-wide
   sensemaking queries ... because the answer needs relationship structure, not just topical
   proximity").

**Who this serves:** anyone using `knowhow_search`/`knowhow_related`/the wiki against an indexed
codebase — a human or an agent asking "how does X work," "what calls this function," or "what
would this change affect." Today they get search results chunked on arbitrary boundaries and,
for most tenants, zero relationship structure to navigate by. Both failure modes compound: a
badly-split chunk also produces a worse Layer 1 summary and a worse embedding, so the problem is
felt even by someone who never touches the graph directly.

**Why now, and why static analysis specifically:** the LLM-based version of failure mode 2 was
tried and reverted (default-off) for cost and quality reasons that are structural to using an
LLM for a fundamentally deterministic task — "does function A call function B" has one correct
answer, discoverable by parsing, not worth guessing at with a model and worth paying tokens for.
Static analysis fixes both failure modes at their root: it is exact (no hallucination), free (no
per-chunk LLM cost), and reusable (the same parse produces both correct chunk boundaries and a
correct entity graph from one pass, described in "Architecture & design" below).

## Goals

- Replace `splitCodeUnits`'s regex heuristic with real AST-derived chunk boundaries for every
  language with a usable parser, falling back to today's heuristic only where no parser exists
  or a parse fails.
- Replace Layer 4's LLM-based extraction for code with deterministic, static-analysis-derived
  entities and relationships, for every language with a usable parser — **zero LLM calls**,
  verified by a real test assertion, not just documentation.
- Resolve cross-file relationships (an import in one file resolved to the real declaration in
  another) for the four languages that dominate real code corpora and this deployment's own
  corpus: **TypeScript/JavaScript, PHP, Go, Python**.
- Extend both AST chunking and *intra-file* entity/relationship extraction (no cross-file
  resolution required) to every other language with an available, maintained parser grammar —
  "cheap to support" per the repo owner's own framing (2026-09-07 interview): a chunking/
  intra-file win doesn't require a bespoke per-language module-resolution engine, only the
  parser adapter and its query patterns.
- Flip `source = 'code'` Layer 4's *default* to **on** for every language this PRD gives a real
  parser to (this includes languages with intra-file-only coverage — see "Language tiers"),
  since the reasons it was turned off (LLM cost, junk entities) don't apply to static output.
  Every language without a parser stays **off** by default, unchanged from today — this PRD must
  never silently re-widen the LLM-based path's blast radius.
- Never fail an ingest. A parse failure, an unsupported syntax construct, or an oversized file
  degrades to today's regex-heuristic chunking and skips Layer 4 for that one file — the same
  "layers are additive, never blocking" contract `spec-indexing.md`'s "Failure handling" already
  establishes for every other enrichment call.

## Non-goals

- **Layer 2 (proposition extraction) for code.** Untouched by this PRD, stays LLM-based, stays
  default-off for `code` (`plan-improve-code-indexing.md`'s decision, unrelated to why it was
  low-signal — that was about *content*, propositions extracted from code being mostly string
  literals, not about the extraction mechanism being wrong the way Layer 4's was).
- **Cross-file resolution for Tier 2 languages** (see "Language tiers"). Explicitly deferred, not
  silently dropped: each language's module-resolution semantics (Ruby's `require`/load paths,
  Java's classpath, Rust's crate/module system, etc.) is real, separate, per-language engineering
  — the repo owner's own "if cheap, support them" framing (2026-09-07) drew the line at
  parsing/intra-file extraction being cheap and cross-file resolution not being. Revisit
  per-language as its own scoped addition once a language's real-world usage in this system's
  corpus justifies the resolver work.
- **Cross-repository / cross-tenant call graphs.** Resolution is scoped to one container (one
  repository+branch) at a time, matching how every other tenant-scoped background job in this
  system is already isolated. A call from one indexed repository into a *different* indexed
  repository (e.g., a shared library repo) is not resolved — same limitation the LLM-based
  version had, not a regression.
- **Type-level analysis, data-flow analysis, or anything beyond declarations/calls/imports.**
  This is a structural graph (what's declared, what calls what, what imports what), not a type
  checker or a security/taint analyzer. No type inference, no call-graph precision beyond
  syntactic call-site matching (a dynamically dispatched call that resolves differently at
  runtime than its syntactic target is out of scope, same limitation any purely static tool has).
- **Executing, `eval`-ing, or dynamically loading any indexed repository's code.** Every parser
  in this PRD is a pure grammar-based syntax-tree walker (tree-sitter — see "Parser technology"),
  never a language runtime. This is a hard security boundary, not an implementation detail —
  indexed repository content is untrusted input from the connector's point of view and must
  never be executed to analyze it.
- **A new admin UI for per-language coverage/resolution-rate visibility.** Genuinely useful
  (an admin knowing "82% of your imports resolved" would help them trust the graph), but it's a
  new UI surface with no existing pattern to reuse, and this PRD's admin-facing change is scoped
  to updating the existing Layer 4 toggle's copy (see "UX & design") rather than building new
  observability UI. Flagged here so it isn't silently dropped — a natural extension of
  `spec-connector-health.md`'s reporting pattern if it turns out to matter.
- **A schema migration to the `entities`/`links` tables.** Both are already generic enough
  (`entities.type` already includes `'symbol'`/`'file'`; `links.rel`'s example values already
  include `'calls'`/`'defined_in'`) to hold everything this PRD produces — see "Data model
  reuse." The only schema-adjacent change is the *default* baseline the existing
  `enrichment_layer_config` resolver computes from, not its shape (see "Config: language-aware
  defaults, unchanged override grain").

## Language tiers

Not every language gets the same coverage, and the differences are real engineering-cost
differences, not an arbitrary priority list:

| Tier | Coverage | Languages at launch | Layer 4 default |
|---|---|---|---|
| **1 — full** | AST chunking + intra-file entities/relationships + cross-file resolved call graph | TypeScript/JavaScript, PHP, Go, Python | **on** |
| **2 — intra-file only** | AST chunking + intra-file entities/relationships, no cross-file edges | Every other language with an available, maintained tree-sitter grammar and a real "code" semantic — proposed initial list: Ruby, Java, Rust, C, C++, C#, Kotlin, Swift (see "Open questions" — this list is a judgment call, not user-confirmed) | **on** |
| **3 — unsupported** | Today's behavior, unchanged | Everything else in `map-file.ts`'s table without a usable grammar, or without a real call-graph semantic (YAML, JSON, CSS/SCSS, HTML, GraphQL, Terraform, Markdown-as-code) | **off** (unchanged) |

Tier 1 is the set the repo owner named directly (2026-09-07 interview) and the set that
justifies the real per-language engineering cost of import/module resolution. Tier 2 exists
because, once the parser adapter and its query-pattern convention exist for one language, adding
another language with a grammar is materially cheaper than building a new resolver — the repo
owner's own "if it is cheap to support them then support them" (2026-09-07) is the acceptance
test for what belongs in Tier 2 versus Tier 3.

## Architecture & design

### 1. New leaf module `code-analysis/` — DECIDED

Per architecture rule 6 ("new capability = new module first ... prefer an extra small module
over growing a god-module"), this is a new leaf module — a bounded concept (parsing + structural
extraction + import resolution) with a real second backing technology per function (a grammar
per language), the same shape `reranking/` used when cross-encoder reranking was added
(`docs/plans/plan-cross-encoder-reranking.md`, `spec-modules.md`'s 2026-08-13 amendment). It is a
true leaf: depends on nothing else in `spec-modules.md`'s dependency graph, same as `reranking/`.
Deliberately **not** folded into `enrichment/` — `enrichment/` is architecturally scoped to
LLM-backed extraction (its whole reason for existing, per `spec-llm-observability.md`'s
structural guarantee that every generation call routes through `InstrumentedChatModel`); a module
that never calls `ChatModel` doesn't belong inside it, and keeping them separate makes "this path
makes zero LLM calls" a structural fact instead of a convention someone could accidentally break
by importing `ChatModel` into a `code-analysis/` file three years from now.

`packages/indexing/` gains a new dependency edge on `code-analysis/`, widening its dependency
graph the same way `search/`'s widened to include `reranking/`.

### 2. Ports — PROPOSED (not a frozen contract; see spec-reconciliation.md's own convention for why a PRD's port sketch is provisional until build)

```typescript
// Owned by code-analysis/domain. One parse call per file produces everything
// both consumers (the Chunker adapter and Layer 4's population step) need —
// deliberately NOT two separate parse passes, since AST-derived chunk units
// and AST-derived symbols are the same underlying tree walk.
interface CodeParser {
  supports(language: string): boolean          // true for both Tier 1 and Tier 2 languages
  parseFile(content: string, language: string, path: string): CodeFileAnalysis | null
  // null = parse failure (malformed syntax, unsupported construct, or the
  // file exceeds this port's own size/complexity guard — see "Failure &
  // fallback behavior"). Never throws for a parse-quality reason; only a
  // programming error (e.g. an unsupported `language` string despite
  // `supports` returning true) throws.
}

interface CodeFileAnalysis {
  units: CodeUnit[]              // ordered; content fields feed packUnits() exactly like
                                  // units.ts's splitIntoUnits(format, content) does today
  imports: ImportReference[]     // raw, UNRESOLVED — cross-file resolution is a separate port
}

interface CodeUnit {
  content: string                 // unchanged contract: DefaultChunker packs this into
                                   // token-budgeted chunks exactly as it does today
  symbol?: DeclaredSymbol         // absent for a unit with no top-level declaration (a leading
                                   // imports/package-declaration preamble, for example)
}

interface DeclaredSymbol {
  kind: 'function' | 'class' | 'method' | 'interface' | 'type'  // display/metadata only —
                                                                  // entities.type stays 'symbol'
                                                                  // (the existing closed enum)
  name: string                    // bare name as written, e.g. "calculate"
  qualifiedName: string           // e.g. "packages/pricing/calc.go#Calculate" — see "Entity
                                   // identity" for why this, not the bare name, is entities.name
  localCalls: string[]            // bare names this symbol calls, resolved only within this
                                   // file's own declared symbols — cross-file calls flow through
                                   // `imports` instead, resolved by CrossFileResolver below
}

interface ImportReference {
  importedName: string            // e.g. "PricingEngine"
  fromModule: string               // raw module specifier as written, e.g. "./pricing-engine"
  usedBy: string[]                 // qualifiedNames of symbols in THIS file that reference it —
                                    // candidate cross-file "calls" edges once resolved
}

// Owned by code-analysis/domain. Consumed only by indexing/app's periodic
// cross-file resolution job (see "Cross-file resolution cadence") — Tier 1
// languages only; `supports` returns false for Tier 2.
interface CrossFileResolver {
  supports(language: string): boolean
  // `repoFiles` is the current file listing for one container (one
  // repository+branch) — this port never reaches across containers.
  resolve(
    imports: UnresolvedImport[],
    repoFiles: { path: string; language: string }[],
  ): ResolvedImportEdge[]
}

interface UnresolvedImport {
  documentSourceID: string        // matches documents.source_id — the file this import came from
  path: string
  language: string
  importedName: string
  fromModule: string
  usedBy: string[]                // qualifiedNames
}

interface ResolvedImportEdge {
  fromQualifiedName: string       // the local symbol that referenced the import
  toPath: string                   // the resolved target file
  toModule: string                 // raw module specifier, kept for traceability/debugging
}
```

Adapters (`code-analysis/adapters`): one `CodeParser` implementation per Tier 1/2 language,
built on tree-sitter (see "Parser technology" below) plus a small per-language query-pattern
file (declarations, call expressions, import statements) — the repeatable unit of "cheap to add
a language." One `CrossFileResolver` implementation per Tier 1 language only, since this is
where the real per-language engineering lives (Node/TS `tsconfig.json` + `node_modules`
resolution; Composer PSR-4 autoloading via `composer.json`; Go module-path resolution via
`go.mod`; Python package/relative-import resolution).

### 3. Parser technology — DECIDED: tree-sitter, WASM grammars

One parsing library covering all Tier 1/2 languages through a uniform query interface, rather
than a bespoke parser per language (a TypeScript-compiler-API-only approach, for example, covers
one language and would need an entirely different integration per other language). WASM
grammars (no native per-OS binary compilation step) — consistent with `docs/adr/0001`'s own
TypeScript-over-Go reasoning ("the local-embeddings pathway is JS-only with no equivalent-
maturity Go ONNX binding") and this repo's existing precedent of running ONNX models via
`@xenova/transformers` entirely in-process rather than shelling out to a native toolchain. No
grammar package exists in this workspace's dependency graph today (verified: no `tree-sitter*`
package anywhere in `pnpm-lock.yaml`) — this is a genuinely new supply-chain surface, the same
honest framing `plan-improve-code-indexing.md` gave `picomatch` rather than claiming false
zero-cost reuse. Grammar loading follows the existing `packages/lazy-load/` "memoize an async
factory, never cache a rejection" primitive — the same fix already extracted after `embedding/`'s
and `reranking/`'s ONNX-pipeline lazy-loads drifted — so a per-language grammar loads once, lazily,
on first file of that language, not eagerly for all Tier 1/2 languages at boot.

### 4. Entity identity — DECIDED: qualified name, not bare name

`entities` is `UNIQUE (tenant_id, type, name)`. The existing LLM-based extraction accepts bare
names as entity identity because collapsing "the pricing engine" mentioned across several
Confluence pages into one graph node is *correct* — that's corpus-wide sensemaking working as
designed. The same bare-name identity is **wrong** for code symbols: `main`, `New`, `Init`,
`calculate` are common per-file/per-package idioms, and collapsing every file's `main` function
into one `entities` row would merge unrelated code into a nonsensical graph, with edges pointing
in from everywhere. `DeclaredSymbol.qualifiedName` (file-path-qualified, e.g.
`packages/pricing/calc.go#Calculate`, or scope-qualified for a method, e.g.
`src/pricingEngine.ts#PricingEngine.calculate`) becomes `entities.name` for every AST-derived
symbol — unique per real declaration, and still human-readable (no separate display-name field
needed; `DeclaredSymbol.name`/`.kind` are still available in `entities.metadata` for a UI that
wants the short form). `entities.type = 'file'` rows (already an existing enum value) anchor each
source file as its own node; every declared symbol gets a `defined_in` edge to its file (an
existing example `links.rel` value), and resolved cross-file edges use `'calls'` (also existing)
between two symbol entities, or between a symbol and the imported file when the specific target
symbol inside it can't be pinned down. No new `entities.type` or `links.rel` value is required.

### 5. AST-based chunking — DECIDED

`DefaultChunker` (`packages/indexing/src/domain/chunking/default-chunker.ts`) gains an injected,
optional `code-analysis/`-backed unit source for `doc.format === 'code'`. When
`CodeParser.supports(document.metadata.language)` is true and `parseFile` succeeds, its
`CodeFileAnalysis.units` — real AST-derived boundaries — replace `splitIntoUnits`'s
`case "code":` output before `packUnits` runs (the packing step itself, token-budgeting +
overlap, is untouched — it already operates on whatever unit list it's handed). When
unsupported or the parse fails, `splitIntoUnits`'s existing `splitCodeUnits` heuristic runs
exactly as it does today — the fallback path is not new code, it is today's code, unchanged.
This keeps the `Chunker` port's own signature frozen (`chunk(doc): Chunk[]`) — the change is
inside the one adapter that implements it, per the "different Chunker strategy behind the same
port" the `units.ts` header comment already anticipated.

### 6. Intra-file entity/relationship extraction — DECIDED

`packages/indexing/src/app/ingest-pipeline.ts`'s `buildEntityExtractionWrite` gains a
static-analysis path: for a document whose language `CodeParser.supports`, entities/relationships
are built directly from the same `CodeFileAnalysis` the chunker step already computed (see
"Reusing one parse for two consumers" below) — **`Enricher.extractEntities` is never called for
that document.** This is the mechanism that makes the "zero LLM calls" requirement structural,
not just a config default: the code path itself doesn't reference `Enricher`/`ChatModel` for an
AST-covered file, the same way a disabled layer today isn't "called then discarded" (per this
spec's own "layers are additive" precedent) — it's a different code path entirely, not a
conditional inside the old one.

Every `DeclaredSymbol` becomes an `entities` row (`type: 'symbol'`, `name: qualifiedName`); every
`localCalls` entry becomes a `links` row (`rel: 'calls'`) once resolved to another declared
symbol in the same file (an unresolved local call — e.g., a call to a name from a `*` wildcard
import this file can't statically pin down — is dropped, not guessed at, consistent with "never
invent a fact" being this system's standing rule everywhere else). Every declared symbol also
gets a `defined_in` edge to its file's `entities` row (see "Entity identity" above).

**Relationship context for a deterministic fact.** Every `links` row still carries a
`FactContextWrite` (the schema requires it — `fact_context` is populated for every subject, no
exceptions). Since a static-analysis fact isn't an LLM-asserted *claim*, there is nothing for a
prompt to have inferred: every AST-derived relationship's context is
`{ epistemicStatus: 'stated', ...inherited chunk/file defaults for scope/trust/sensitivity }` —
no `sensitivity`/`scopes`/temporal override, since none of those are things a call-graph edge can
meaningfully assert about itself. **This is an assumption pending validation**, not the LLM
prompt's own judgment call, since there is no prompt — see "Open questions."

### 7. Reusing one parse for two consumers

`IndexDocument`/`ReindexDocument`'s use cases (`packages/indexing/src/app/index-document.ts`,
`document-ingest-service.ts`) call `CodeParser.parseFile` **once** per code document, before
chunking, when the language is supported. Its `units` feed the AST-chunking path (Decision 5);
its already-derived `DeclaredSymbol`/`localCalls` feed the intra-file extraction path (Decision
6) directly — no second parse, no re-deriving symbols from already-chunked text the way today's
per-chunk `Enricher.extractEntities(content)` call has to. `imports` (still unresolved at this
point) are written to a small, indexing-owned staging structure (see "Cross-file resolution
cadence") for the periodic resolver to pick up later. When `CodeParser` is unsupported/fails, this
whole path is skipped and today's independent chunking (Decision 5's fallback) plus Layer 4's
disabled/LLM-gated path (Decision 8's language-aware default) run exactly as they do now.

### 8. Config: language-aware defaults, unchanged override grain — DECIDED

`enrichment_layer_config` (migration `0016_create_enrichment_layer_config.sql`) stays
`UNIQUE (tenant_id, source)` — **no schema change**. What changes is the *default* the resolver
falls back to when no override row exists: `defaultEnrichmentLayerConfig` (currently a pure
`(source) → { layer2Enabled, layer4Enabled }` function per `enrichment-layer-defaults.ts`) widens
to `(source, language) → { layer2Enabled, layer4Enabled }`. `layer2Enabled`'s default is
unaffected (still `false` for every `code` document, any language — Non-goals). `layer4Enabled`'s
default becomes: `true` when `language` is Tier 1 or Tier 2, `false` otherwise (Tier 3 or no
language known) — every non-`code` source's defaults are unaffected. An admin's explicit
per-tenant override row, when present, still applies uniformly to the whole `code` source
regardless of language — the repo's own existing "override granularity is tenant + source-type,
not per-repository" assumption (`plan-improve-code-indexing.md`) is preserved unchanged; this
PRD only makes the *unconfigured* baseline smarter, not the override mechanism finer-grained.
`IndexDocument`/`ReindexDocument` already resolve `document.metadata.language` before this call
(it's populated by the code connector at fetch time — `map-file.ts`'s `inferLanguage`), so
threading it through `EnrichmentLayerConfigResolver.resolve(tenantId, source, language)` is a
narrow, additive widening of an existing port, not a new cross-module contract.

### 9. Cross-file resolution cadence — DECIDED, mirrors existing precedent

Per-file parsing (Decisions 5-7) runs synchronously inside `IndexDocument`/`ReindexDocument`,
same as every other enrichment layer. Cross-file **resolution** — matching an `ImportReference`
to the real file it points at — runs as a **periodic, per-container batch job**, not per-sync,
mirroring `spec-indexing.md`'s existing Layer 3 (RAPTOR) and Layer 4 community-detection cadence
("runs after bulk ingestion, and re-runs periodically ... it is not incremental per-document; it
recomputes over the current corpus state"). Rationale: resolving one file's imports correctly
requires knowing about every other file in the same repository (to match a module specifier to
an actual path), which a single-document `IndexDocument` call doesn't have visibility into; and a
renamed/moved file invalidates *other* files' already-resolved edges, which a per-file
incremental write can't cheaply cascade. A new `indexing/app` use case, `ResolveCrossFileEdges`
(same module-ownership shape as `BuildRaptorTree`/`DetectCommunities` — indexing owns
`entities`/`links`, so it owns the write), calls `CrossFileResolver.resolve` per Tier-1-language
container and writes `ResolvedImportEdge`s as `'calls'` `links` rows. A file's own declared
symbols are queryable immediately after its own ingest; its resolved cross-file edges lag until
the next resolution pass — the same lag shape RAPTOR summaries and communities already have
relative to raw chunk availability, so this introduces no new class of staleness to reason about.

## Failure & fallback behavior — DECIDED

- **Parse failure** (malformed syntax, a construct the grammar can't handle, or the file exceeds
  a size/complexity guard — proposed defaults: skip AST parsing above ~1MB or ~20k lines, flagged
  as an assumption pending validation, not measured against this deployment's real file-size
  distribution): `CodeParser.parseFile` returns `null`. Chunking falls back to today's
  `splitCodeUnits` heuristic; Layer 4 for that one file falls back to whatever the language's
  *existing* `layer4Enabled` resolution already says (LLM-based if a tenant has explicitly opted
  a non-AST-covered language in, otherwise off) — never a hard ingest failure, consistent with
  "layers are additive, never blocking."
- **Unsupported language:** `CodeParser.supports` returns `false` before any parse is attempted —
  same fallback as a parse failure, with no wasted parse attempt.
- **Cross-file resolution failure for one import** (a module specifier that doesn't resolve to
  any file in the container — an external package, a typo, a dynamic `require`): that one
  `UnresolvedImport` is dropped from the resolver's output, never guessed at. The rest of the
  container's imports still resolve normally in the same run.
- **No execution, ever.** Every `CodeParser`/`CrossFileResolver` adapter is pure syntax-tree
  analysis (tree-sitter) or pure string/path matching (module-resolution logic) — no indexed
  repository's code is ever executed, imported as a real module, or passed to `eval`/`vm`/a
  subprocess, in any language's adapter. This is a security boundary (Non-goals), verified by
  test (see "Testing").

## Non-Functional Requirements

### Performance

- **Concrete target (assumption pending validation, not measured):** per-file parse ≤ 200ms p95
  for a file under the size guard (~1MB / ~20k lines, "Failure & fallback behavior"). This
  replaces an LLM round-trip (typically 1-10+ seconds through `Enricher.extractEntities`, plus
  its own provider queue-wait risk — `docs/adr/0008`) with a local, in-process syntax-tree walk,
  so 200ms is a deliberately generous ceiling, not an optimization target — the acceptance bar is
  "doesn't become the new bottleneck," not "as fast as physically possible." No new network
  dependency is introduced (tree-sitter WASM runs in-process, same execution model as
  `@xenova/transformers`).
- **Concrete target for the periodic cross-file resolution job:** must complete one full run for
  this deployment's current real scale — ~8,737 code documents in one container
  (`plan-improve-code-indexing.md`'s own corpus measurement, 2026-09-05) — within one nightly
  cycle (mirrors RAPTOR/community detection's own "nightly or triggered by ingestion volume"
  cadence, `spec-indexing.md` Layer 3). The job must not re-resolve an entire container's import
  graph on every run once a container exceeds that scale — proposed mechanism: track a
  per-container "resolved as of" cursor (mirroring the code connector's own
  `git diff cursor..HEAD` delta model) so a run only re-resolves files that changed since the
  last pass, plus any file that previously had an unresolved import pointing at one of those
  changed files. The nightly-cycle target is decided; the exact incremental-invalidation
  mechanism is flagged as an assumption pending validation (see "Open questions") — the target
  gives a planning agent something to build toward even before that mechanism is fully designed.

### Security

- Indexed repository content is untrusted input (Non-goals: never executed). Tree-sitter grammars
  are pure parsers with no code-execution surface by construction — this is the actual reason
  tree-sitter was chosen over e.g. a JS-runtime-based approach for the JS/TS grammars
  specifically, not just a convenience.
- No new secrets or credentials are introduced — this module has no external network calls at
  all (a genuine architectural property worth stating: `code-analysis/` is the first module in
  this system with zero I/O of any kind in its adapters beyond reading in-memory strings).

### Reliability

- **Concrete threshold:** a single file's parse is hard-capped at 5 seconds wall-clock (proposed,
  assumption pending validation) — a parse still running past that is treated identically to a
  parse failure (`parseFile` returns `null`, fallback engages, "Failure & fallback behavior"),
  never left to hang the surrounding `IndexDocument`/`ReindexDocument` call. Same "layers are
  additive, never blocking" contract as every existing enrichment layer.
- **Concrete threshold:** the cross-file resolution job's per-container run is capped at 2 hours
  wall-clock (proposed, assumption pending validation, sized against the Performance NFR's
  "completes within one nightly cycle" target with headroom) — a run exceeding that is aborted
  cleanly rather than left to degrade the next scheduled run's start. A failed or aborted run
  degrades to "edges stay at their last-resolved state," never partial/corrupt writes (each
  container's resolution run is its own bounded unit of work, not a single transaction spanning
  the whole tenant).

### Scale

- **Concrete target:** this deployment's own real scale is the baseline this PRD is sized
  against — ~8,737 code documents / 39,011 chunks in one container (`plan-improve-code-indexing.md`,
  2026-09-05). Both per-file parsing (bounded by the code connector's existing
  `backfill_max_pages_per_hour`-style sync-rate limiting, so this PRD introduces no new unbounded
  per-file work) and the periodic resolver (bounded by the Performance NFR's nightly-cycle target
  at this same scale) must hold at that real number, not an untested hypothetical. Scale beyond
  it (a container with tens of thousands of files, or many containers per tenant) is not sized
  here and should be re-evaluated against real measurement once this ships, not assumed to
  degrade linearly.

### Observability

- Per-language parse success/failure counts, logged the same structured-log convention Layer
  2/4's existing extraction-quality counters use (`console.info` with a named event and counts) —
  not a new OTel/metrics surface, since this isn't LLM usage (no `llm_usage_log` involvement at
  all — worth calling out explicitly as a "Required amendments" item below, since
  `spec-llm-observability.md` should note this path is deliberately outside its scope).
- Cross-file resolution run outcomes (files considered, imports resolved vs. dropped-unresolved,
  duration) logged per container per run — the resolution-rate number is the single most useful
  signal for judging whether this feature is working, even without new UI to show it (Non-goals).

### Rollout & release safety

- **No global kill switch (decided 2026-09-07: this system has never been deployed, so there is
  no live behavior a flag would need to protect).** `code-analysis/`'s adapters are wired
  unconditionally at the composition root alongside the rest of `indexing/`'s dependencies, the
  same way any other already-decided module is wired — not behind a feature flag. Rollback, if
  ever needed, is a normal code revert/redeploy, not a runtime toggle; re-ingestion is already
  idempotent (`spec-indexing.md`'s "Duplicate/update handling") so a reverted deployment's next
  ingest naturally returns to whatever behavior that deployment's code implements, with no data
  loss either way. Per-file/per-container fallback behavior (unsupported language, parse
  failure, timeout — "Failure & fallback behavior" above) is unaffected by this decision; those
  are correctness guarantees of the feature itself, not a deployment safety mechanism.
- No backfill/purge action ships with this PRD (mirrors `plan-improve-code-indexing.md`'s own
  explicit non-goal) — a document re-indexes with AST-derived chunks/entities the next time it's
  naturally re-ingested (content change) or an operator manually triggers `ReindexDocument`.
  Already-written LLM-derived Layer 4 entities/relationships for a `code` document are not
  retroactively cleaned up by this PRD.

## UX & Design

The only user-facing surface this PRD touches is the existing Layer 4 switch in
`packages/admin/src/screens/enrichment/EnrichmentSettingsPanel.tsx` (shipped 2026-09-05) — no new
screen, reusing the same `Field`/`FieldHint`/`Switch`/`Badge` components already in place.

- **Copy update (required):** the current hint text — "Uses an LLM to guess at symbols and
  relationships in each code chunk ... it is the second-largest driver of indexing LLM cost" — is
  now false for every AST-covered language and must change to describe real static analysis,
  zero LLM cost, and the per-language coverage difference (cross-file for Tier 1, intra-file only
  for Tier 2, unchanged LLM-gated behavior for Tier 3). Proposed copy: *"Builds a code entity/
  relationship graph using real static analysis (parsing, not an LLM) for supported languages —
  free and deterministic. TypeScript/JavaScript, PHP, Go, and Python also get cross-file call
  resolution; other supported languages get file-local analysis only. Unsupported languages fall
  back to the older LLM-based extraction if you turn this on for them."*
- **Toggle semantics, one honest gap flagged:** the switch is still a single boolean for the
  whole `code` source (Decision 8) even though real behavior now varies by file language. This
  PRD does not add per-language UI (Non-goals) — the toggle is documented as "master override:
  when off, no code entity extraction of any kind runs; when on (the default), behavior follows
  the per-file language table above" rather than a literal on/off switch for one uniform
  behavior. Flagged honestly rather than glossed over, since a tenant admin reading the old copy
  literally would now be told something inaccurate.
- Accessibility/loading/error states: unchanged — this PRD adds no new component, only edits text
  content inside the existing `EnrichmentLayerSwitch`.
- **Second honest gap flagged (added on review): the toggle does not retroactively affect
  already-indexed documents, and the copy must say so.** "Rollout & release safety" above already
  states this as a system behavior ("a document re-indexes with AST-derived chunks/entities the
  next time it's naturally re-ingested... Already-written LLM-derived Layer 4 entities/
  relationships for a `code` document are not retroactively cleaned up"), but an admin reading
  only the toggle and its hint text has no way to know that — flipping the switch to "Enabled"
  reads as an immediate action, the same way `WikiExportPauseSwitch`'s toggle is immediate for
  *future* exports. The proposed copy above must add a short trailing sentence making this
  explicit, e.g.: *"Applies the next time a file is re-indexed — it does not re-process files
  already in the graph."* This is a requirement on the copy, not just a system-behavior note
  buried in Non-goals/Rollout.

## Phasing / Build Units

Each unit's **Done when** line is its own per-unit acceptance criterion — either a direct pointer
to a numbered item in "Behavioral acceptance criteria" below, or (for a unit with no
user-observable behavior of its own yet, e.g. Unit 1's standalone parser module) a concrete,
directly-checkable condition stated inline.

1. **`code-analysis/` module scaffold + `CodeParser` for Tier 1 languages.** Grammar loading
   (lazy, per `packages/lazy-load/`), per-language query patterns for declarations/calls/imports,
   `CodeFileAnalysis` output. No indexing integration yet — unit-testable standalone against
   fixture files per language. *Risk: medium (new dependency, four language grammars at once) —
   the tree-sitter integration pattern itself is the same across languages once proven for one.*
   **Done when:** `CodeParser.parseFile` returns the exact expected `CodeFileAnalysis`
   (declarations, local calls, imports) for a real fixture file in each of the four Tier 1
   languages — the "Testing / Key Scenarios" unit-test row for this, passing standalone with no
   indexing integration required.
2. **AST-based chunking integration (Decision 5).** `DefaultChunker` wired to `CodeParser` for
   Tier 1 languages, with fallback verified. *Depends on Unit 1. Risk: low — additive to an
   existing, well-tested pure function; fallback path is unchanged code.*
   **Done when:** AC #1 (chunk boundaries match real declarations) and the chunking half of AC #5
   (parse failure falls back to the regex heuristic) both pass.
3. **Intra-file entity/relationship extraction (Decisions 6-7), Tier 1 languages.** Wires
   `buildEntityExtractionWrite`'s new static path, entity-identity qualification (Decision 4),
   config default widening (Decision 8). *Depends on Units 1-2 (reuses the same parse). Risk:
   medium — this is where the "zero LLM calls" guarantee must be proven by test, and where the
   `enrichment_layer_config` resolver's signature widens.*
   **Done when:** AC #3 (zero LLM calls), AC #4 (language-aware Layer 4 default), and AC #6
   (admin override still wins) all pass.
4. **`CrossFileResolver` + periodic resolution job, Tier 1 languages (Decision 9).** One resolver
   adapter per language (TS/JS, PHP, Go, Python module-resolution rules), the `ResolveCrossFileEdges`
   use case, its own scheduling loop. *Depends on Unit 3 (needs `ImportReference`/staging data).
   Risk: high — this is the "large, separate engineering effort" the original deferral named;
   four distinct module-resolution semantics is the bulk of this PRD's real cost.*
   **Done when:** AC #2 (cross-file `calls` edge surfaces via `knowhow_related`) passes for all
   four Tier 1 languages, and the Scale NFR's nightly-cycle target holds against this
   deployment's real corpus size.
5. **Tier 2 language expansion (parser + intra-file only).** Repeats Unit 1/3's pattern per
   additional language, no Unit 4 work. *Depends on Units 1 and 3 proving the pattern. Risk:
   low per language — this is the "cheap to add" tier by design; can ship incrementally,
   language by language, without blocking on the rest of this PRD.*
   **Done when:** AC #7 (below — intra-file-only coverage for a Tier 2 language) passes for at
   least one Tier 2 language before this unit is considered proven; each subsequent language
   repeats the same check.
6. **Admin UX copy update (Decision/UX section).** *Can ship alongside any earlier unit once
   Tier 1's default-flip (Unit 3) is real — should not go out before Unit 3, since the copy
   describes behavior Unit 3 delivers. Risk: low.*
   **Done when:** AC #8 (below — toggle does not retroactively affect already-indexed documents)
   passes, and the panel's copy includes both the static-analysis description ("UX & Design")
   and the non-retroactivity sentence.

Hard ordering: 1 → 2 → 3 → 4. Unit 5 can start after Unit 3 in parallel with Unit 4. Unit 6 gates
on Unit 3.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s pyramid (unit-majority, integration-few, e2e-fewest):

- **Unit (majority):**
  - Per Tier 1/2 language: a fixture snippet with known functions/classes/calls/imports →
    `parseFile` returns the exact expected `CodeFileAnalysis` (declarations, local calls,
    imports). *Lowest level that can verify parser correctness.*
  - Qualified-name generation for a nested case (a method inside a class inside a file) produces
    the expected `qualifiedName` string, and two same-named symbols in different files produce
    different `entities.name` values (Decision 4's collision-avoidance property, directly
    tested).
  - Fallback: an unsupported language, and a deliberately malformed snippet for a supported
    language, both produce `null` from `parseFile` and the chunker/Layer 4 fallback paths engage
    (asserted via `DefaultChunker`/`buildEntityExtractionWrite` unit tests with a fake
    `CodeParser`).
  - Cross-file resolver: a small in-memory file listing + a set of `UnresolvedImport`s, per Tier
    1 language, resolves the expected `ResolvedImportEdge`s and correctly drops an import that
    matches no file (Failure & fallback behavior).
  - **Tier boundary (AC #7, Unit 5):** `CrossFileResolver.supports('ruby')` (or any Tier 2
    language) returns `false` — asserted directly, not inferred from an absence of edges, so a
    future accidental Tier 2 resolver addition can't silently pass this check without the PRD
    being revisited.
- **Integration (few, per adapter, real dependency):**
  - Real tree-sitter grammar load + parse, per Tier 1/2 language, against a realistic (not
    hand-trimmed) source file — proves the actual grammar package behaves as the unit tests'
    fakes assumed.
  - **Zero-LLM-calls proof (directly answers the stated concern):** an `IndexDocument` call
    against a Tier 1/2-language document, with a spy/mock `Enricher`, asserts
    `extractEntities`/`ChatModel` is never invoked for that document — a real, automated
    assertion, not just an architectural claim.
  - `EnrichmentLayerConfigResolver`'s widened `(tenantId, source, language)` resolution against a
    real Postgres instance: no override row → language-tiered default; an override row present →
    applies uniformly regardless of language (Decision 8, both branches).
  - **Non-retroactivity (AC #8, Unit 6):** index a document, capture its `entities`/`links` rows,
    flip the tenant's Layer 4 override, re-run nothing — assert the captured rows are byte-for-
    byte unchanged; only a subsequent real `ReindexDocument` call changes them.
- **E2E (fewest, public entry points only):**
  - Index a small fixture repository (2-3 files, real cross-file imports) for one Tier 1
    language end-to-end, run the resolution job, then assert `knowhow_related`/`GetRelated`
    returns the expected cross-file `calls` edge — proves the whole pipeline, entry point to
    entry point, the same shape as the existing `m12-llm-usage-dashboard.e2e.test.ts`/
    `m13-confluence-page-subtree-report.e2e.test.ts` convention (would land as
    `m14-code-ast-analysis.e2e.test.ts` or similar, exact numbering TBD at build time).

## Behavioral acceptance criteria

Each item names the Phasing/Build Unit it discharges, so a planning agent can read "done" per
unit directly from this list rather than inferring the mapping.

1. **(Unit 2)** Given a TypeScript file with three functions, when it's indexed, then its chunk
   boundaries exactly match the three function declarations (not a regex-approximated boundary)
   — unit + integration.
2. **(Unit 4)** Given a Go file that calls a function imported from another file in the same
   repository, when the file is indexed and the resolution job next runs, then
   `knowhow_related` on the calling function returns the called function as a `calls`-related
   entity — e2e.
3. **(Unit 3)** Given any Tier 1/2-language code document is indexed, when `IndexDocument`
   completes, then zero calls were made to `Enricher.extractEntities`/`ChatModel` for that
   document — integration (the directly-stated "must not increase LLM traffic" requirement).
4. **(Unit 3)** Given a tenant has never set an enrichment-layer override, when a Python file is
   indexed, then Layer 4 runs (default on, Tier 1) with zero LLM cost; when a Terraform file is
   indexed, then Layer 4 does not run (default off, Tier 3, unchanged from today) — integration.
5. **(Unit 2, and Unit 3 for the entity half)** Given a file that fails to parse (malformed
   syntax), when it's indexed, then it still succeeds with today's regex-heuristic chunk
   boundaries and no Layer 4 entities — the ingest call itself never fails — unit + integration.
6. **(Unit 3)** Given an admin has explicitly turned Layer 4 off for `code` at the tenant level,
   when any code file of any language is indexed, then no entities/relationships are written for
   it, regardless of language tier — integration (Decision 8's override-wins rule).
7. **(Unit 5)** Given a Tier 2 language file (e.g. Ruby) with one function calling another
   function declared in the same file, when it's indexed, then both functions become `entities`
   rows with a `calls` edge between them (intra-file extraction works, same as Tier 1) — **and**
   given that same file also imports a name from a different file in the repository, when the
   periodic resolution job next runs, then no `ResolvedImportEdge`/cross-file `calls` edge is
   produced for it — `CrossFileResolver.supports` returns `false` for this language, so the
   import is never attempted, not attempted-and-failed — unit + integration (this is the
   Tier 1/Tier 2 boundary's own defining behavior, not just an absence of Tier 1 features).
8. **(Unit 6)** Given a tenant admin turns the Layer 4 switch from off to on (or it's on by
   default with no prior admin action), when a `code` document that was already indexed before
   that point has NOT since been re-ingested, then its existing entities/relationships (from
   whatever extraction ran at its last real ingest — LLM-based, static, or none) are unchanged —
   the graph only reflects the new behavior once that document is naturally re-ingested (a
   content change) or an operator manually triggers `ReindexDocument` — integration (the
   "Rollout & release safety"/UX non-retroactivity behavior, made testable rather than left as
   narrative).

## Required amendments to other specs — APPLIED (2026-09-07, Phase 1 of `docs/plans/plan-code-ast-analysis.md`)

All five amendments below have landed — `spec-modules.md`, `spec-indexing.md`,
`spec-connectors.md`, `spec-llm-observability.md`, and `spec-fact-context.md` each carry a dated
2026-09-07 amendment note matching the corresponding bullet. See `spec-modules.md`'s own
"Amendments (2026-09-07, following `spec-code-ast-analysis.md`)" section for the applied-changes
checklist.

- **`spec-modules.md`:** add `code-analysis/` to the module list as a new leaf, and widen
  `indexing/`'s dependency edge to include it — same amendment shape as `reranking/`'s
  2026-08-13 entry.
- **`spec-indexing.md`:** "Ports" gains `code-analysis/`'s `CodeParser`/`CrossFileResolver` as
  cross-module contracts (indexing depends on them, does not implement them — same convention as
  `Embedder`/`Enricher`/`ChatModel`); "Chunking" documents the AST-based strategy and its
  fallback; "Layer 4" documents the static-analysis path and that it bypasses `Enricher` entirely
  for covered languages; the `layer2Enabled`/`layer4Enabled` default table gains the language
  dimension (Decision 8).
- **`spec-connectors.md`:** no change required — `metadata.language` is already populated by the
  code connector today (`map-file.ts`'s `inferLanguage`), and this PRD only changes how indexing
  *consumes* that existing field.
- **`spec-llm-observability.md`:** add a short note that `code-analysis/`'s static extraction
  path is deliberately outside its scope (zero `ChatModel` calls, so nothing to instrument) —
  worth stating explicitly so a future reader doesn't assume a gap.
- **`spec-fact-context.md`:** no axis change required — Decision 6's `epistemicStatus: 'stated'`
  default for AST-derived relationships uses the existing enum value, not a new one; worth a
  cross-reference note only.

## Decision log

| # | Decision | Status |
|---|---|---|
| 1 | New leaf module `code-analysis/`, not folded into `enrichment/` | DECIDED (interview 2026-09-07) |
| 2 | Parser technology: tree-sitter, WASM grammars | DECIDED |
| 3 | Both chunking AND Layer 4 call-graph ship together, not phased | DECIDED (user, 2026-09-07) |
| 4 | Cross-file resolution in scope for v1, not deferred | DECIDED (user, 2026-09-07) |
| 5 | Launch languages for cross-file resolution: TS/JS, PHP, Go, Python | DECIDED (user, 2026-09-07) |
| 6 | 100% static analysis, zero LLM calls anywhere in this path | DECIDED (user, 2026-09-07) |
| 7 | `layer4Enabled` defaults ON for code once AST-based | DECIDED (user, 2026-09-07) |
| 8 | Three-tier language model (full / intra-file-only / unsupported) | DECIDED (user, 2026-09-07) |
| 9 | Entity identity uses qualified name, not bare name, for AST symbols | DECIDED (this PRD) |
| 10 | Cross-file resolution runs as a periodic batch job, not per-sync | DECIDED (this PRD, mirrors existing RAPTOR/community-detection precedent) |
| 11 | AST-derived relationship context defaults to `epistemicStatus: 'stated'`, no other overrides | PROPOSED — flagged as assumption pending validation |
| 12 | Tier 2 language list (Ruby, Java, Rust, C, C++, C#, Kotlin, Swift) | PROPOSED — not user-confirmed, see Open questions |

## Open questions

- **Tier 2's exact language list** (Decision 12) is this PRD's own proposal, not something the
  repo owner confirmed directly — validate before Unit 5 (Phasing) starts, and confirm the
  exclusion list (YAML/JSON/CSS/HTML/GraphQL/Terraform/Markdown-as-code) matches intent.
- **File-size/complexity parse guard thresholds** (proposed ~1MB / ~20k lines) are not measured
  against this deployment's real file-size distribution — worth a quick query against the
  existing corpus before locking a number.
- **Cross-file resolution's incremental-invalidation rule** (Performance NFR) needs real design
  at build time — "which files need re-resolution after a change" is sketched, not fully solved,
  here.
- **Whether a Tier 2 language should ever get its own `CrossFileResolver` later** is intentionally
  left open (Non-goals) rather than answered here — revisit per-language if usage data justifies
  it, per the same "revisit as its own PRD" discipline that produced this document in the first
  place.

## Prior art

`docs/plans/plan-improve-code-indexing.md` (2026-09-05) is this PRD's direct predecessor — it
named this exact work, deferred it, and is the source of the language/cost/junk-entity evidence
"Problem statement" cites. `spec-indexing.md`'s "Apache AGE graph" section anticipated the
end-state directly: "AST call graphs, if a code connector feeds this subsystem." `reranking/`
(`docs/plans/plan-cross-encoder-reranking.md`) is the structural precedent for "new leaf module
behind a narrow port, consumed by an existing use case" this PRD's module shape mirrors.
`packages/lazy-load/` is the precedent for this PRD's grammar-loading mechanism.

## Changelog

- 2026-09-07: Initial draft, from a live interview with the repo owner (this document's own
  Decision log records each turn).
- 2026-09-07: Revised after `prd-review` — added concrete NFR thresholds (Performance/Reliability/
  Scale, all flagged assumption-pending-validation), surfaced the toggle's non-retroactivity gap
  in "UX & Design" (not just buried in Non-goals/Rollout), added per-unit "Done when" acceptance
  pointers to every Phasing/Build Unit, and added three new behavioral acceptance
  criteria/scenarios (#7 Tier 2's intra-file-only boundary, #8 non-retroactivity, #9 the
  `INDEXING_AST_ENABLED` kill switch) that previously had no testable coverage.
- 2026-09-07: Removed the `INDEXING_AST_ENABLED` kill switch (repo owner: "we don't need a kill
  switch, we have never deployed our code") — `code-analysis/` is now wired unconditionally at
  the composition root; removed AC #9 and Unit 6's kill-switch scope with it. "Rollout & release
  safety" rewritten accordingly; every other decision from the prior revision stands.
