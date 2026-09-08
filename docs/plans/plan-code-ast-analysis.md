# Plan: Real AST-based chunking and static entity/relationship extraction for code

**Status: Proposed.** Sequences `docs/specs/spec-code-ast-analysis.md` (Draft, reviewed to
"ready to hand to a planning agent", 2026-09-07) into 7 phases. Built against this repo's
existing plan-format convention (`docs/plans/plan-improve-code-indexing.md`,
`docs/plans/plan-update-feihoa.md`: Scope → Assumptions → numbered Phases, each with Why
first/next, deliverables, Tests, Observability & rollback, Acceptance → Security review →
Compatibility & rollout).

## Scope

**In scope** — the full PRD, not a slice of it (the repo owner's own instruction, PRD interview
2026-09-07: "i want both, and i want to deliver both now"):
- A new leaf module `code-analysis/` (tree-sitter-backed `CodeParser`, no LLM dependency).
- AST-based chunking replacing `splitCodeUnits`'s regex heuristic, for every language with a
  parser (Tier 1 + Tier 2).
- Static (zero-LLM) intra-file entity/relationship extraction replacing Layer 4's LLM-based
  `Enricher.extractEntities` call, for every language with a parser.
- Cross-file import/call resolution (real module-resolution semantics) for Tier 1 languages:
  TypeScript/JavaScript, PHP, Go, Python.
- Tier 2 language expansion (intra-file only, no cross-file resolver): PRD's proposed list —
  Ruby, Java, Rust, C, C++, C#, Kotlin, Swift.
- `layer4Enabled`'s default flipped to **on** for `code` for every Tier 1/2 language; unaffected
  for every other source and for Tier 3 (unsupported) languages within `code`.
- Admin UX copy update on the existing `EnrichmentSettingsPanel` (no new screen).

**Out of scope** (per the PRD's own Non-goals — restated here so this plan doesn't silently
re-litigate them):
- Cross-file resolution for Tier 2 languages, cross-repository/cross-tenant call graphs,
  type-level/data-flow analysis, executing any indexed repository's code, a new admin
  observability UI for per-language coverage, and any `entities`/`links` schema migration (none
  needed — see PRD "Entity identity").
- Layer 2 (proposition extraction) for code — untouched, stays LLM-based, stays default-off.
- A backfill/purge action for already-written LLM-derived Layer 4 data — re-indexing is the only
  path to AST-derived data for an existing document (PRD "Rollout & release safety").

**Priority order under time pressure** (if this plan needs to be cut down mid-flight): Phase 3
(Tier 1 chunking + intra-file extraction) is the floor — it alone fixes both failure modes named
in the PRD's problem statement for the four languages the repo owner named directly. Phase 4
(cross-file resolution, starting with TS/JS) is next, since cross-file is the repo owner's own
stated priority ("it feels like cross-file is more useful... yes"). Phases 5-7 (remaining Tier 1
languages' resolvers, Tier 2 expansion, UX copy) are each independently cuttable/deferrable
without leaving the shipped slice broken — every phase boundary in this plan is a real, working,
shippable state.

## Assumptions this plan makes (flagged, not decided)

Carried forward from the PRD's own "Open questions" (none of these are architecturally
significant enough to block drafting — the PRD marks Tier 2's list and the size/timeout
thresholds as assumptions pending validation, not decisions; per this plan's own Step 1
discipline they stay flagged, not silently resolved):

- **Tier 2's exact language list** (Ruby, Java, Rust, C, C++, C#, Kotlin, Swift) — PRD's proposal,
  not user-confirmed. Phase 6 ships them one at a time; dropping or adding a language from this
  list changes nothing about Phase 6's structure.
- **Size/complexity parse guard** (~1MB / ~20k lines, plus a ~500k-node-count guard added after
  `plan-review`'s first pass) and **timeouts** (500ms ingest-time parse cap, 5s batch-job parse
  cap — split into two budgets after `plan-review`'s second pass, see Phase 3; 2h per-container
  resolution job cap) — PRD's proposed numbers (the ingest/batch split is this plan's own
  refinement), unmeasured against this deployment's real file-size distribution. Phase 2
  implements them as configurable constants (own config namespace, architecture rule 13), not
  hardcoded, so they're cheap to retune without a redeploy of logic.
- **No global kill switch (decided 2026-09-07: this system has never been deployed).**
  `code-analysis/`'s adapters are wired unconditionally at the composition root — no
  `INDEXING_AST_ENABLED`-style flag anywhere in this plan. Per-file/per-container fallback
  behavior (unsupported language, parse failure, timeout) is unaffected — those are correctness
  properties of the feature itself, not a deployment safety mechanism, and stay exactly as
  designed below.
- **Cross-file resolution reads each file's content fresh at resolution time (re-parsing for
  `ImportReference`s), rather than persisting `ImportReference`s to a new staging table at ingest
  time.** This is a genuine, small deviation from the PRD's own more vaguely-specified "written
  to a small, indexing-owned staging structure" language (PRD "Reusing one parse for two
  consumers") — flagged here as this plan's own implementation-level resolution of an
  underspecified PRD detail (the kind of call this skill's own "Step 1" explicitly allows a plan
  to make), not a silent contradiction. Rationale: tree-sitter parsing is cheap (Performance NFR:
  ≤200ms p95/file), the periodic resolution job already has to read every container file's
  content to build `CrossFileResolver.resolve`'s `repoFiles` argument, and re-parsing there
  avoids a new schema object (a staging table) whose only job would be caching data that's
  already trivially cheap to recompute. If real profiling later shows re-parsing at resolution
  time is actually expensive at scale, revisit with real numbers — don't pre-optimize against a
  guess. **Updated after `plan-review`:** the original draft paired this with an unbounded
  "re-parse every file in the container every run" loop, which `plan-review` correctly flagged as
  violating the PRD's own Performance NFR at this deployment's real scale — Phase 4 now adds a
  small persisted cursor (`code_resolution_cursor`, one row per container) so a run only
  re-parses files that changed since the last successful run, bounding this assumption's cost
  rather than leaving it unbounded.
- **`Chunker.chunk(doc, precomputed?)` gains a second, optional parameter** rather than staying
  byte-for-byte unchanged. The PRD's Decision 5 says the port stays "frozen" — this plan treats
  a strictly-additive optional parameter (every existing caller passing only `doc` is
  unaffected) as compatible with that intent, the same widen-don't-break pattern this repo
  already uses elsewhere (`EnrichmentLayerConfigResolver.resolve` gaining a `language` param in
  Phase 3 below; `ChatModel`'s own `context` parameter addition per `spec-llm-observability.md`).
  Flagged as a deliberate, small correction to the PRD's phrasing, not a reversal of its actual
  intent (one parse, reused by both chunking and extraction, no port ceremony blocking it).

## Phase 1 — Spec amendments

**Why first:** every later phase implements a documented contract; landing the contract first
means Phase 2 onward cites an accurate spec, not one this plan is simultaneously contradicting —
same ordering rationale `plan-improve-code-indexing.md`'s own Phase 1 used, which is itself the
precedent for gating an admin toggle's default on a source-type table this plan now widens
further.

- `spec-modules.md`: add `code-analysis/` to the module list as a new leaf module (depends on
  nothing else — same shape as `reranking/`'s 2026-08-13 entry), and widen `indexing/`'s
  dependency edge to include it.
- `spec-indexing.md`:
  - "Ports" gains `code-analysis/`'s `CodeParser`/`CrossFileResolver` as cross-module contracts
    indexing depends on but does not implement (same convention as `Embedder`/`Enricher`/
    `ChatModel`).
  - "Chunking" documents the AST-based strategy (real declarations replace `splitCodeUnits`'s
    regex heuristic for a language `CodeParser.supports`) and its fallback (unsupported language
    or a parse failure — today's heuristic, unchanged).
  - "Layer 4" documents the static-analysis path: for a language `CodeParser.supports`,
    `Enricher.extractEntities` is never called for that document — a different code path, not a
    conditional inside the LLM one.
  - The `layer2Enabled`/`layer4Enabled` default table (added by `plan-improve-code-indexing.md`)
    gains the language dimension: `layer4Enabled`'s default for `source = 'code'` becomes `true`
    when `language` is Tier 1 or Tier 2, `false` otherwise (Tier 3/unknown) — `layer2Enabled`'s
    default is unaffected (still `false` for every `code` document, any language).
  - Document the three-tier language table (Tier 1 full / Tier 2 intra-file-only / Tier 3
    unsupported) verbatim from the PRD.
- `spec-connectors.md`: no content change required — `metadata.language` is already populated by
  the code connector (`map-file.ts`'s `inferLanguage`); add a one-line cross-reference note in
  its "code/" row pointing at `spec-indexing.md`'s new AST-chunking/Layer-4 sections, since this
  plan only changes how indexing *consumes* that existing field.
- `spec-llm-observability.md`: add a short note that `code-analysis/`'s static extraction path is
  deliberately outside its scope (zero `ChatModel` calls for an AST-covered document, so nothing
  to instrument) — stated explicitly so a future reader doesn't read the absence as a gap.
- `spec-fact-context.md`: add a one-line cross-reference note that an AST-derived relationship's
  context defaults to `epistemicStatus: 'stated'` with no other override (no new axis, no enum
  change — uses the existing value).

**Tests:** N/A — documentation only.

**Observability & rollback:** N/A — no runtime behavior changes in this phase.

**Acceptance:** all five specs carry dated amendment notes matching what Phases 2-7 actually
build; `spec-code-ast-analysis.md`'s own "Required amendments to other specs" section is marked
APPLIED once this phase lands.

## Phase 2 — `code-analysis/` module scaffold + `CodeParser` for Tier 1 languages

**Why second:** every later phase (chunking integration, intra-file extraction, cross-file
resolution) depends on this module existing; nothing in this phase touches `indexing/` or any
composition-root wiring yet, so it ships inert and is safely reviewable/testable in complete
isolation — same "build the adapter before composition-root wiring touches it" ordering
`plan-improve-code-indexing.md`'s own Phase 2 used for its config store.

- New package `packages/code-analysis/`, mirroring `reranking/`'s shape (**corrected after
  `plan-review`**: `reranking/` does scaffold an `src/app/` directory, containing only
  `.gitkeep` — not omitted entirely; this plan follows that exact same convention rather than
  dropping the folder, since a narrow port with no orchestration of its own still gets the
  standard three-way scaffold, empty is fine): a narrow port, no orchestration of its own, since
  `indexing/app` is the orchestrator for every consumer, same as `search/app` orchestrates
  `reranking/`'s `Reranker`. `package.json` with zero dependency on any other `@knowhow/*`
  package (a true leaf, same as `reranking/`) plus the new tree-sitter runtime dependencies
  (first appearance in this workspace's dependency graph — verified: no `tree-sitter*` package
  anywhere in `pnpm-lock.yaml` today, so this is genuinely new supply-chain surface, the same
  honest framing `plan-improve-code-indexing.md` gave `picomatch` rather than a false
  zero-cost-reuse claim): `web-tree-sitter` (WASM runtime) plus one grammar package per Tier 1
  language (`tree-sitter-typescript`, `tree-sitter-php`, `tree-sitter-go`, `tree-sitter-python`,
  each compiled to `.wasm` — exact package names/versions resolved at implementation time; this
  plan fixes the *shape*, not the *lockfile*). **Alternative considered and rejected (per
  `plan-review`'s code-reuse dimension):** this workspace's existing `typescript` devDependency
  exposes a real compiler API (`ts.createSourceFile`) that could parse TS/JS without a new
  grammar dependency for that one language — rejected in favor of a uniform tree-sitter interface
  across all Tier 1/2 languages (12+ eventually) rather than one special-cased parsing mechanism
  for TS/JS and a second, different one for everything else; the marginal dependency cost of one
  more grammar is smaller than the ongoing cost of maintaining two structurally different
  `CodeParser` implementations behind one port.
- `packages/code-analysis/src/domain/dtos.ts` — the plain data shapes (PRD "Ports", reproduced
  here as the frozen-for-this-phase contract; the PRD itself marks these PROPOSED not frozen —
  this phase is where they become real):
  ```typescript
  export interface CodeFileAnalysis {
    units: CodeUnit[];           // ordered; content feeds packUnits() exactly like
                                  // units.ts's splitIntoUnits(format, content) does today
    imports: ImportReference[];  // raw, UNRESOLVED
  }

  export interface CodeUnit {
    content: string;             // unchanged contract vs. today's string[] unit shape
    symbol?: DeclaredSymbol;     // absent for a unit with no top-level declaration
  }

  export type SymbolKind = 'function' | 'class' | 'method' | 'interface' | 'type';

  export interface DeclaredSymbol {
    kind: SymbolKind;            // display/metadata only — entities.type stays 'symbol'
    name: string;                // bare name as written, e.g. "calculate"
    qualifiedName: string;       // e.g. "acme/monorepo:main:packages/pricing/calc.go#Calculate"
                                  // — becomes entities.name (see Phase 3, "Entity identity" —
                                  // corrected after `plan-review`'s second pass to include
                                  // repo+branch, not just path; see that section for why a bare
                                  // path alone is NOT collision-safe)
    localCalls: string[];        // bare names called, resolved only within this file's own
                                  // declared symbols
  }

  export interface ImportReference {
    importedName: string;
    fromModule: string;          // raw module specifier as written, e.g. "./pricing-engine"
    usedBy: string[];            // qualifiedNames of symbols in THIS file that reference it
  }
  ```
- `packages/code-analysis/src/domain/ports.ts`:
  ```typescript
  export interface CodeParser {
    supports(language: string): boolean;
    // Synchronous — tree-sitter's parse() call is CPU-bound, not I/O, once
    // the grammar is loaded (loading itself is async, see below). Returning
    // a plain value rather than a Promise keeps every call site (Phase 3)
    // simple and matches DefaultChunker's own existing synchronous
    // Chunker.chunk(doc): Chunk[] port. `repo`/`branch` are new parameters
    // (corrected after `plan-review`'s second pass — see "Entity identity,
    // corrected" in Phase 3 for why `qualifiedName` needs them, not just
    // `path`, to be genuinely collision-safe). `timeoutMicros` is a new
    // required parameter (corrected after the final spot-check pass — the
    // dual ingest/batch timeout design was previously only asserted in
    // prose, with no actual place on the signature for a caller to supply
    // a different budget per call site; making it required, not defaulted
    // inside the adapter, forces every call site to make its own timeout
    // choice explicitly rather than silently inheriting one default).
    parseFile(input: { content: string; language: string; path: string; repo: string; branch: string; timeoutMicros: number }): CodeFileAnalysis | null;
    // null = parse failure (malformed syntax, unsupported construct, or the
    // file exceeds this port's own size/complexity guard). Never throws for
    // a parse-quality reason.
  }
  ```
- `packages/code-analysis/src/adapters/tree-sitter-code-parser.ts` — one `CodeParser`
  implementation covering all four Tier 1 languages (a single class, language-dispatched
  internally, not four separate adapter classes — there is exactly one consumer relationship
  here, so architecture rule 14's "separate port per consumer" doesn't apply; this is "separate
  query-pattern file per language" instead, see below):
  - Grammar loading via `packages/lazy-load/`'s existing "memoize an async factory, never cache a
    rejection" primitive — the same fix already extracted after `embedding/`'s and `reranking/`'s
    ONNX-pipeline lazy-loads independently drifted. One lazy factory per language, so a grammar
    loads once, on first file of that language, not eagerly for all four at boot.
  - One query-pattern file per language under `adapters/queries/` (e.g. `typescript.ts`,
    `php.ts`, `go.ts`, `python.ts`), each exporting tree-sitter query strings for: declarations
    (function/class/method/interface/type), call expressions, import statements — the
    "repeatable unit of cheap to add a language" the PRD names for Tier 2 (Phase 6).
  - `parseFile`: load content into the grammar's parser, walk the resulting tree via the
    language's query file, build `qualifiedName` as `${repo}:${branch}:${path}#${symbolPath}` —
    **corrected after `plan-review`'s second pass** (the original draft used bare `${path}`,
    which is NOT collision-safe: `entities` is `UNIQUE(tenant_id, type, name)`, tenant-wide, not
    container-scoped, so two different repositories/branches in the same tenant sharing a
    relative path — e.g. two repos both having `src/index.ts` — would silently collide onto one
    entity row, exactly the bug Decision 4 exists to prevent). This is the same `repo:branch:path`
    scheme the code connector already uses for `sourceId` (`map-file.ts`), so it's a reused
    convention, not a new one. A bare top-level function is `repo:branch:path#name`; a class
    method is `repo:branch:path#ClassName.methodName` — nesting depth beyond one level, e.g. a
    method inside a nested class, still concatenates with `.`. Collect `localCalls` by matching
    call-expression targets against the same file's own declared-symbol names only (a call to a
    name not declared in this file is dropped from `localCalls` and instead becomes a candidate
    `ImportReference.usedBy` entry if it matches an imported name, or silently dropped otherwise
    — no relationship is invented for an unresolvable call).
  - **Size/complexity guard (revised after `plan-review` — a byte/line count alone doesn't bound
    adversarial nesting):** two independent checks, both before/during parsing, either one alone
    insufficient — (a) a byte/line pre-check (~1MB / ~20k lines, configurable) rejects an
    oversized file before any parse attempt; (b) a **node-count guard during the tree walk**
    (proposed default: abort and treat as guard-triggered failure above ~500k AST nodes,
    configurable) — closes the DoS class a size-only check misses, where a small file's
    pathological nesting (e.g. thousands of nested brackets well under the byte threshold)
    produces a parser-stack or tree-construction blowup. `web-tree-sitter`'s own node-count
    while walking the produced tree is what this counts against, not a separate mechanism.
  - **Parse timeout guard, corrected mechanism (a real gap in the original draft — flagged by
    `plan-review`'s security dimension):** `parseFile` is synchronous and CPU-bound, so a
    `setTimeout`/`Promise.race` wrapper CANNOT preempt it — Node's single-threaded event loop
    never gets a chance to fire the timeout callback while a synchronous call is still running,
    so a hung/pathological parse would block the whole process, not just "that ingest call."
    The guard must use tree-sitter's own **native, in-parser** cancellation budget —
    `web-tree-sitter`'s `Parser.prototype.setTimeoutMicros(microseconds)`, which the C/WASM
    parsing loop itself checks periodically *during* parsing and aborts internally, returning a
    partial/null tree rather than relying on anything outside the call to interrupt it. Set once
    per parse call, from `parseFile`'s own required `timeoutMicros` input field (not a single
    hardcoded default baked into the adapter — **Phase 3's ingest-time call site passes a smaller
    500,000-microsecond/500ms budget than Phase 4's batch job's 5,000,000-microsecond/5s
    budget**, both sourced from `code-analysis.config.ts`'s own namespace and independently
    configurable, since the two call sites have different risk shapes — see Phase 3's
    "Ingest-time parse stays on the main thread" for why).
    A budget-exceeded result is treated as `null`, same as a syntax failure, but logged under a
    distinct reason code (see Phase 3's "Observability & rollback", revised below). **Known,
    accepted limitation (per `plan-review`'s second-pass security dimension):**
    `setTimeoutMicros` is a *cooperative* check inside tree-sitter's own parse loop, checked
    periodically, not true OS-level preemption — a single pathological parse step could in
    principle overrun the configured budget by some small, unquantified amount before the next
    internal check point. This is a real, named residual risk, not a claim of a hard real-time
    guarantee; it bounds the *common case* (and every case the node-count/size guards don't
    already reject outright) to close to the configured budget, not to it exactly.
    **Corrected at implementation time (plan-audit finding, 2026-09-08):** the pinned
    `web-tree-sitter@0.25.10` release's `Parser.prototype.setTimeoutMicros` throws a `TypeError`
    on every call and is marked `@deprecated` in the library's own `.d.ts` in favor of a
    `progressCallback` passed to `Parser.prototype.parse(content, previousTree, {progressCallback})`
    — checked cooperatively inside the same native parse loop, at the same points, for the same
    reason. The shipped adapter (`tree-sitter-code-parser.ts`) uses `progressCallback` instead,
    preserving every property this bullet describes (native, in-parser, cooperative-not-preemptive
    cancellation, same accepted-overshoot caveat) under the same `timeoutMicros` input field and
    the same Phase 3 500ms/5s ingest-vs-batch split — a verified substitution for a broken API in
    the pinned dependency version, not a design change.
- Barrel export (`packages/code-analysis/src/index.ts`) — architecture rule 14, the only door in.

**Tests:** Unit tests (majority) — per language, a fixture snippet with known
functions/classes/calls/imports → `parseFile` returns the exact expected `CodeFileAnalysis`. A
nested case (method inside class) → correct dotted `qualifiedName`. Two same-named symbols in
different fixture files → different `qualifiedName`s (Decision 4's collision-avoidance property,
directly tested — the reason `entities.name` uses the qualified form, not the bare one).
Oversized (byte/line) and malformed fixtures → `null`, never a throw. **Node-count guard:** a
small, deeply-nested pathological fixture (well under the byte/line threshold) → `null`, proving
the second guard closes what the first one misses. **Timeout guard, made deterministic (not
sleep-based, per `rule-testing.md` rule 6):** call `parseFile` with its `timeoutMicros` input set
to an artificially tiny budget (e.g. 1 microsecond) against a real, moderately-complex fixture —
this deterministically exercises the budget-exceeded path in milliseconds of real test time, not
by waiting out a real 5-second window; a *separate* test asserts the *default* 5,000,000-microsecond
budget is what production wiring actually passes (a config/constant assertion, not a timing
test). Integration test (real dependency, per `rule-testing.md` rule 7): real grammar load +
parse against a realistic, un-trimmed source file per Tier 1 language, proving the actual
`web-tree-sitter`/grammar package behaves as the unit tests' fakes assumed, including that the
adapter's actual cancellation mechanism (`progressCallback` — see this phase's own "Corrected at
implementation time" note above) genuinely cancels a real parse, not just assumed from docs.

**Observability & rollback:** N/A — nothing in `indexing/` or any composition root references
this package yet. Rollback is removing the package/dependency; nothing depends on it existing
until Phase 3.

**Acceptance:** every unit + integration test above passes for all four Tier 1 languages,
standalone, with zero import from `@knowhow/indexing` or any other module (verified by this
package's own dependency-cruiser/module-graph entry, same enforcement `reranking/` already has).

## Phase 3 — Wire `code-analysis/` into indexing's Tier 1 ingest pipeline

**Why third:** this is the phase that actually fixes both problem-statement failure modes for
Tier 1 languages — AST chunking and intra-file extraction share one parse call (Assumptions:
"one parse, two consumers"), so wiring them separately across two phases would either force a
second redundant parse or an awkward intermediate hand-off; one cohesive phase matches the PRD's
own Decision 7 design intent and `plan-improve-code-indexing.md` Phase 5's own precedent of one
big "wire everything to the pipeline" phase. Depends on Phase 2 (needs a real `CodeParser`).

- `packages/indexing/src/domain/ports.ts`: widen `Chunker` with a strictly-additive optional
  second parameter (Assumptions, above):
  ```typescript
  export interface Chunker {
    chunk(doc: Document, precomputed?: { codeUnits?: CodeUnit[] }): Chunk[];
  }
  ```
  and widen `EnrichmentLayerConfigResolver` with a **genuinely optional** `language` parameter
  (**corrected after `plan-review`** — the original draft made this required, which is a
  breaking signature change, not additive: every existing 2-arg caller would fail to compile.
  Making it optional keeps every current call site valid as-is, so this phase's own new call
  sites are the only ones that need to change, by choice, not by compiler force):
  ```typescript
  export interface EnrichmentLayerConfigResolver {
    resolve(tenantId: string, source: string, language?: string | null): Promise<EnrichmentLayerDefaults>;
  }
  ```
- `packages/indexing/src/domain/enrichment-layer-defaults.ts`: `defaultEnrichmentLayerConfig`
  widens from `(source) => EnrichmentLayerDefaults` to `(source, language?) =>
  EnrichmentLayerDefaults` — **also corrected to optional**, same reasoning:
  ```typescript
  const AST_COVERED_LANGUAGES = new Set([
    "typescript", "javascript", "php", "go", "python", // Tier 1
    // Tier 2 languages added here incrementally by Phase 6 — this set is the
    // single source of truth for "does this deployment consider `language`
    // AST-covered", consumed identically by chunking (Phase 3/6) and this
    // default table.
  ]);

  export function defaultEnrichmentLayerConfig(source: string, language?: string | null): EnrichmentLayerDefaults {
    if (source !== "code") {
      return { layer2Enabled: true, layer4Enabled: true };
    }
    return { layer2Enabled: false, layer4Enabled: !!language && AST_COVERED_LANGUAGES.has(language) };
  }
  ```
- **Real call-site inventory (corrected after `plan-review` — the original draft's "index-
  document.ts / document-ingest-service.ts, both use cases, symmetric change" framing was
  factually wrong: `document-ingest-service.ts` never calls `resolve`/`defaultEnrichmentLayerConfig`
  directly, and the real second caller, `reindex-document.ts`, was omitted entirely, which would
  have silently left `ReindexDocument` on old regex/LLM behavior forever even after this phase
  shipped).** Every real call site, updated together in this phase:
  - `packages/indexing/src/app/index-document.ts`: new optional dep `codeParser?: CodeParser`
    (`@knowhow/code-analysis`, parallel to how `enrichmentLayerConfigResolver` was added by
    `plan-improve-code-indexing.md` Phase 5). Right after `mapInputToDocument`, before
    `buildDocumentWrite`:
    **Corrected after the final spot-check pass:** `document.metadata` is typed
    `Record<string, unknown>` (`indexing/domain/dtos.ts`), not the connector's own typed
    `SourceDocument.metadata` shape — the original snippet read `.repo`/`.branch`/`.language`/
    `.path` off it directly, which would not type-check. This codebase's own existing convention
    for reading a known metadata key (`document-mapper.ts`'s `stored.metadata.format as
    DocumentFormat | undefined`) is an explicit cast plus a presence check; this call site
    follows the same pattern:
    ```typescript
    interface CodeDocumentMetadata { language: string; path: string; repo: string; branch: string }
    const codeMetadata = document.metadata as Partial<CodeDocumentMetadata>;
    const codeAnalysis =
      this.deps.codeParser &&
      document.format === "code" &&
      codeMetadata.language && codeMetadata.path && codeMetadata.repo && codeMetadata.branch &&
      this.deps.codeParser.supports(codeMetadata.language)
        ? this.deps.codeParser.parseFile({
            content: document.content,
            language: codeMetadata.language,
            path: codeMetadata.path,
            repo: codeMetadata.repo,
            branch: codeMetadata.branch,
            timeoutMicros: this.deps.codeAnalysisConfig.ingestTimeoutMicros, // 500,000 (500ms) — see Phase 2
          })
        : null;
    ```
    The `Partial<...>` cast plus presence check (rather than a bare cast) is deliberate: a `code`
    document whose connector-supplied metadata is somehow missing one of these fields degrades to
    the `null`/fallback path, the same "never fails the ingest" contract every other guard in this
    plan already follows, rather than a runtime crash on a missing field the type system can't
    see. `codeAnalysisConfig` (a new small dep, own config namespace per architecture rule 13) is
    where the ingest-vs-batch timeout split (below) actually lives, resolving the prose-only gap
    the spot-check found.
    The existing `enrichmentLayerConfigResolver.resolve(input.tenantId, document.source)` call
    (and its catch-block `defaultEnrichmentLayerConfig(document.source)` fallback) both gain
    `document.metadata.language ?? null` as a real third argument — passing it is a deliberate
    choice this phase makes, not something the compiler forces, which is exactly why this
    inventory has to be explicit rather than left implicit.
  - `packages/indexing/src/app/reindex-document.ts`: the **same** three edits as
    `index-document.ts` above — new `codeParser?: CodeParser` dep, the same `codeAnalysis`
    computation right after its own document-mapping step, and its own independent
    `resolve(...)`/`defaultEnrichmentLayerConfig(...)` calls (its own code comment already notes
    "this try/catch degrade logic is independently duplicated here, not shared" — this phase's
    edit has to be made twice for exactly that reason, not once). Without this, `ReindexDocument`
    — the tool an operator actually runs to bring an existing document onto AST-derived
    chunking/entities (Phase 7's "Compatibility & rollout" rollout path) — would silently never
    do so.
  - `packages/indexing/src/adapters/postgres/pg-enrichment-layer-config-store.ts`: **its own
    `resolve` method signature widens too** (spelled out explicitly, per `plan-review`'s second
    pass — the first draft implied this only through the port interface, not this adapter's own
    method): `resolve(tenantId: string, source: string, language?: string | null)`. Its
    no-override-row branch now calls the widened `defaultEnrichmentLayerConfig(source, language)`;
    the override-row branch is unchanged (an explicit admin row still applies uniformly regardless
    of language, PRD Decision 8). `get`/`set` (the `EnrichmentLayerConfigAdmin` half of this
    file, consumed by `accounts/`'s management-plane wrapper) are **unaffected** — confirmed out
    of scope, since an admin's override is still resolved per-source only, never per-language.
  - **Ingest-time parse stays on the main thread — a deliberate, bounded, documented tradeoff
    (per `plan-review`'s second-pass security dimension: this needed to be stated explicitly, not
    left implicit next to Phase 4's worker-thread fix, which could otherwise read as if the same
    problem were solved everywhere).** `codeParser.parseFile` here runs synchronously inline in
    `apps/server`'s single process — the same class of event-loop-blocking risk Phase 4's worker
    thread exists to close, but NOT moved off the main thread here, for a reason specific to this
    call site: it processes exactly **one file per `IndexDocument`/`ReindexDocument` call**,
    naturally rate-limited by the code connector's own `backfill_max_pages_per_hour`-style sync
    pacing — a categorically different risk shape from Phase 4's batch job, which loops over
    potentially thousands of files in one continuous run (the actual source of the original
    unbounded-blocking finding). To keep worst-case per-call blocking small regardless, this call
    site uses a **separate, smaller timeout budget** than Phase 4's batch job — proposed 500,000
    microseconds (500ms) here vs. 5,000,000 (5s) for the batch job, both configurable
    independently (own config namespace) — since a single ingest call's parse is one part of an
    otherwise-fast pipeline, not a bulk operation with looser latency expectations. Building
    full worker-thread dispatch for a single-file-per-call path was considered and rejected as
    disproportionate: it would require `CodeParser.parseFile`'s port to become asynchronous
    everywhere (a bigger port-shape reversal of Phase 2's deliberate synchronous design) for a
    risk this call site's own natural rate-limiting and shortened timeout already bound.
- `packages/indexing/src/domain/chunking/default-chunker.ts`: `DefaultChunker.chunk(doc,
  precomputed)` — when `precomputed?.codeUnits` is present, use it directly (skip
  `splitIntoUnits` entirely) before `packUnits`; otherwise dispatch exactly as today. No change
  to `packUnits`/token-budgeting — it already operates on whatever unit list it's handed.
- `packages/indexing/src/app/ingest-pipeline.ts`:
  - `buildDocumentWrite(document, contextDefaults, deps, layerConfig, codeAnalysis)` passes
    `codeAnalysis ? { codeUnits: codeAnalysis.units } : undefined` into `deps.chunker.chunk(...)`.
  - `buildEntityExtractionWrite(chunks, document, deps, codeAnalysis)`: when `codeAnalysis` is
    non-null, branches into a **new static path** that never references `deps.enricher` at all
    — builds `entities`/`relationships` directly from `codeAnalysis.units[].symbol` (one
    `entities` row per `DeclaredSymbol`, `type: 'symbol'`, `name: qualifiedName`) plus one
    `defined_in` edge per symbol to a `type: 'file'` entity for the document itself, plus one
    `calls` edge per `localCalls` entry resolved to another declared symbol in the same file (an
    unresolved local call is dropped, never guessed at). Every relationship's `factContext` is
    `{ epistemicStatus: 'stated', ...inherited chunk defaults }` (PRD Decision 6 — no LLM prompt
    exists to have inferred anything richer). `ImportReference`s are NOT persisted here (see
    Assumptions: re-parsed fresh by the resolution job in Phase 4, not staged). When
    `codeAnalysis` is null, the existing per-chunk `deps.enricher.extractEntities` loop runs
    exactly as it does today — this is the fallback path, unchanged code, not new code with a
    condition bolted on.
- **Entity sensitivity enforcement — new, closing a real gap `plan-review`'s security dimension
  found (see full discussion in this plan's "Security review" below; summarized here since the
  fix lands in this phase's own files). Design corrected again in `plan-review`'s SECOND pass —
  the first version of this fix claimed "no SQL/DTO changes needed," which was checked against
  the real code and found false: today's SQL/DTOs have no metadata plumbing for this at all. The
  fix below spells out the real, additional wiring, not just the intent.** `entities` rows get no
  `fact_context` row by design (`0008_create_entities.sql`'s own comment: "Entities themselves do
  not get context rows") — today that's a narrow, mostly-theoretical gap (Layer 4 for code
  defaults off, so almost no `code`-sourced entities exist). This plan is what makes it a live,
  default-on exposure: every AST-derived `entities.name` is a real repository path plus symbol,
  and `pg-index-query.ts`'s `resolveEntity` (`RESOLVE_ENTITY_BY_ID_SQL`/`RESOLVE_ENTITY_BY_NAME_SQL`)
  does a bare `WHERE tenant_id = $1 AND id = $2`/`name = $2` lookup with **no sensitivity filter
  and no join to any context table at all** — a direct entity-ref lookup can return a restricted
  file's exact path today, bypassing the sensitivity redaction the same file's chunk content
  would correctly get. This is a real, scoped enforcement gap to close, not a new policy decision
  — the sensitivity model itself already exists and already says what should happen; entity
  resolution just never enforced it. **Real fix, four real changes, all additive:**
  1. **Write side — `EntityExtractionEntityWrite`** (`packages/indexing/src/domain/dtos.ts`,
     currently `{type, name}` only) **gains an optional `metadata?: Record<string, unknown>`
     field.** When `buildEntityExtractionWrite`'s static path builds a `DeclaredSymbol`/anchoring
     `type: 'file'` entity, it sets `metadata: { sourceSensitivity: contextDefaults.sensitivity }`
     — the same sensitivity value already used to derive every chunk's `factContext.sensitivity`
     for this document.
  2. **`AgeGraphStore.upsertEntityRow`/`UPSERT_ENTITY_SQL`** (`age-graph-store.ts`) —
     **corrected after the final spot-check pass: the earlier version of this fix
     mischaracterized the SQL's starting state as "unconditional overwrite" and proposed
     replacement SQL that would have been a real regression.** The SQL already does
     `metadata = entities.metadata || EXCLUDED.metadata` — a genuine JSONB merge against the
     prior row, not an overwrite. **No SQL change is needed at all.** The only real gap is on the
     JS side: `upsertEntityRow` currently builds `EXCLUDED.metadata`'s JSON payload as the
     hardcoded literal `{ lastSeenDocumentId: documentId }`, with no path for a caller-supplied
     value to reach it — so it changes to `{ ...(entity.metadata ?? {}), lastSeenDocumentId:
     documentId }`, folding in whatever `EntityExtractionEntityWrite.metadata` #1 above supplies
     (e.g. `sourceSensitivity`) before the existing SQL merge runs. This is strictly additive to
     the SQL's own already-correct merge behavior — no prior write's other metadata keys are
     newly at risk of being dropped, since the merge expression itself is untouched.
  3. **Read side — `resolveEntity`'s SQL genuinely changes** (corrected: the first draft of this
     fix claimed "unchanged," which is false against the real query, `SELECT id, name, type FROM
     entities ...` with no `metadata` column at all): both `RESOLVE_ENTITY_BY_ID_SQL` and
     `RESOLVE_ENTITY_BY_NAME_SQL` add `metadata` to their `SELECT` list, and `ResolvedEntity`
     (`dtos.ts`, currently `{id, name, type}`) gains a `metadata: Record<string, unknown>` field
     to receive it.
  4. `ResolveEntityRequest` (`pg-index-query.ts`) gains an `accessLevel: Sensitivity` field —
     already threaded through every other read on this same class (`passesHardFilters`'s existing
     parameter), so this is reusing an already-available caller value, not inventing a new one.
     The filter happens in JS after the query returns, via the same `isSensitivityWithinAccess`
     helper `passesHardFilters` already uses elsewhere in this file — `metadata.sourceSensitivity`
     present and outside `accessLevel` → dropped from the result array. An entity with **no**
     `sourceSensitivity` (every entity written before this phase, or one from a non-AST source)
     is **never filtered** — backward compatible by construction, not by a special-cased branch.
  - Same treatment applies to `entities`/`links` reads via `GraphStore.traverse`'s existing
    per-hop `sensitivity_rank` mechanism (`spec-indexing.md` "Ports", `GraphStore.traverse`
    comment) for consistency, though that path was already correctly gated via edge sensitivity
    — this phase's fix specifically targets the depth-1/direct-lookup gap that mechanism doesn't
    cover.
  - **Collision safety (found in `plan-review`'s second pass, now closed by this phase's own
    `qualifiedName` fix above, not by a separate change here):** the earlier `${path}`-only
    `qualifiedName` scheme was tenant-wide-collision-prone across different repos/branches
    sharing a relative path — which, combined with #2's metadata merge, could have let a
    less-sensitive container's re-indexed file silently downgrade a *different*, already-indexed
    restricted file's `sourceSensitivity` by colliding onto the same `entities` row. Now that
    `qualifiedName` is `${repo}:${branch}:${path}#${symbolPath}` (collision-safe across
    containers by construction, matching the code connector's own `sourceId` scheme), this
    specific cross-container downgrade path cannot occur — two different containers' files never
    resolve to the same `entities.name` in the first place.
- Composition root (`apps/server/src/main.ts`): **no kill switch** (Assumptions, above — decided
  2026-09-07, this system has never been deployed). A real `TreeSitterCodeParser` is constructed
  and injected as `codeParser` unconditionally, the same way any other already-decided
  dependency is wired — no flag, no `undefined` branch to fall back from. Every `IndexDocument`/
  `ReindexDocument` call still logs which branch it took (`ast` | `fallback-unsupported-language`
  | `fallback-parse-failed`) with a distinct `failureReason` where relevant, closing the original
  draft's "invisible until someone reads code" gap (`plan-review` observability finding) — this
  logging is retained on its own merits (operational visibility into how often the fallback path
  fires), independent of the kill-switch decision. New config file `apps/server/src/config/
  code-analysis.config.ts` (own namespace, architecture rule 13) carries the Assumptions
  section's size/node-count/timeout constants.

**Tests:** Unit — `DefaultChunker.chunk` with/without `precomputed.codeUnits` (both branches);
`buildEntityExtractionWrite`'s static path building the exact expected `entities`/`links` shape
from a fixture `CodeFileAnalysis`, including the collision-avoidance case (two same-named
symbols in different documents produce different `entities.name` — this is where Phase 2's
`qualifiedName` property becomes load-bearing for real writes, not just parser output) **and the
`defined_in` symbol→file edge explicitly asserted as part of that expected shape** (not just
`calls` edges); `defaultEnrichmentLayerConfig`'s widened language branch (Tier 1/2 → true, Tier
3/null/omitted → false, non-code source unaffected) — a companion **fast unit test**
(`IndexDocument.execute` with every port faked, no real Postgres) also pins the same "codeParser
present + language supported → `enricher.extractEntities` never called" branch decision the
integration test below proves for real, so this load-bearing invariant has coverage at both
levels, not integration-only. `resolveEntity`'s new sensitivity filter, unit level: given a fake
`ResolvedEntity` array with `metadata.sourceSensitivity` values, the JS-side filter keeps/drops
correctly per `accessLevel` — this is the query-independent half of the fix. Integration (real
Postgres, `rule-testing.md` rule 7): **the real write→read round-trip for `sourceSensitivity`**
(new — proves the corrected SQL/DTO wiring itself, not just the filter logic): write an entity
via `upsertEntities` with `metadata: { sourceSensitivity: 'restricted' }`, then call the real
`resolveEntity` and assert the value survives the merge-based `UPSERT_ENTITY_SQL` and comes back
through the widened `SELECT`/`ResolvedEntity` shape intact; a second write to the *same* entity
(same `qualifiedName`) with different metadata content but the same `sourceSensitivity` proves
the merge doesn't silently drop it; a caller with `accessLevel: 'restricted'`/`'confidential'`
sees the entity, `'public'`/`'internal'` does not; an entity with no `sourceSensitivity` is
present for every access level (backward-compatibility case, directly tested against real
Postgres, not just claimed). **The zero-LLM-calls proof** — an `IndexDocument` call against a Tier 1-language document, with a
spy/mock `Enricher`, asserts `extractEntities`/`ChatModel` is never invoked for that document (a
real automated assertion, not just an architectural claim — directly answers the repo owner's
stated concern, "turn it on with the assumption that it will not increase LLM traffic"); a
malformed-syntax fixture still writes a document with today's regex chunk boundaries and no
Layer 4 entities (fallback proof, ingest never fails); `EnrichmentLayerConfigResolver`'s widened
resolution against real Postgres — no override row → language-tiered default; an override row
present → applies uniformly regardless of language (both branches); `ReindexDocument` against an
already-indexed Tier 1 document produces the same AST-derived chunks/entities `IndexDocument`
would have (proves the second call site actually works, not just compiles). E2E: none new in
this phase (the e2e that actually proves the whole thing end-to-end needs cross-file resolution,
Phase 4).

**Observability & rollback:** per-language parse success/failure counts, `console.info` with a
named event and counts, **now with a distinct `failureReason` field** (`guard-size` |
`guard-node-count` | `guard-timeout` | `syntax-error`) rather than one undifferentiated failure
bucket — an operator can tell a mistuned guard from a genuine parse failure without reading code
(`plan-review` observability finding). Per-call branch-outcome log, as described above. Same
structured-log convention Layer 2/4's existing extraction-quality counters use (not a new
OTel/metrics surface — this isn't LLM usage, no `llm_usage_log` involvement, per the Phase 1
`spec-llm-observability.md` amendment). Rollback: no kill switch exists (Assumptions) — reverting
this feature means reverting/redeploying the code, same as any other change; a document's next
ingest under the reverted code naturally returns to whatever behavior that code implements, with
no data loss, since re-ingestion is already idempotent (`spec-indexing.md` "Duplicate/update
handling"). Already-written AST-derived entities/relationships are not retroactively purged by a
code revert, mirroring the same non-retroactivity property documented for the admin's per-tenant
Layer 4 toggle (Phase 7 makes this explicit in the admin copy) — a different, still-real
mechanism, independent of the (now-removed) global switch.

**Acceptance:** AC #1 (PRD) — a TypeScript file with three functions indexed via this pipeline
produces chunk boundaries matching the three declarations exactly, not a regex approximation. AC
#3 — zero `Enricher`/`ChatModel` calls for any Tier 1-language document. AC #4 — a Python file's
Layer 4 runs by default (Tier 1, zero LLM cost); a Terraform file's Layer 4 does not run
(unaffected, Tier 3). AC #5 — a parse failure still succeeds with regex-heuristic chunking and no
Layer 4 entities. AC #6 — an explicit tenant-level Layer 4 override still wins over the
language-aware default.

## Phase 4 — `CrossFileResolver` + periodic resolution job, starting with TypeScript/JavaScript

**Why fourth, and why TS/JS first:** cross-file resolution is the repo owner's own stated
priority over intra-file-only coverage ("it feels like cross-file is more useful... yes" —
2026-09-07 interview) — this phase should not wait behind Phase 6's Tier 2 expansion or Phase 5's
remaining Tier 1 languages. TS/JS ships first as the walking skeleton: it proves the resolver
pattern (port shape, staging-free re-parse design, periodic job scheduling, `links` write path)
against one real module-resolution system before Phase 5 repeats the pattern for three more —
this is the highest-risk unit in the whole PRD ("a large, separate engineering effort" per the
original deferral), so proving it once, cheaply reviewable in isolation, is deliberate
risk-front-loading, not arbitrary sequencing. Depends on Phase 3 (needs real `qualifiedName`
entities already being written to resolve edges against).

**Design revised substantially after `plan-review`** (four blocking findings on the original
draft: no reuse of the existing `upsertEntities`/`EntityExtractionRelationshipWrite` write path,
no incremental cursor despite the PRD's own Performance NFR requiring one, `repoFiles` had no way
to carry the config-file content a resolver actually needs to read, and a synchronous CPU-bound
re-parse loop with no isolation from the live request-serving process). Each is addressed below,
in place, rather than patched around.

- `packages/code-analysis/src/domain/ports.ts` (new port, additive to the module from Phase 2):
  ```typescript
  export interface UnresolvedImport {
    documentSourceID: string;   // matches documents.source_id — the file this import came from
    path: string;
    language: string;
    importedName: string;
    fromModule: string;
    usedBy: string[];           // qualifiedNames
  }

  export interface ResolvedImportEdge {
    fromQualifiedName: string;  // the local symbol that referenced the import
    toQualifiedName: string | null; // the resolved target symbol's qualifiedName when
                                     // determinable, else null (see "target resolution" below)
    toPath: string;              // the resolved target file — always present when resolved
    toModule: string;            // raw module specifier, kept for traceability/debugging
  }

  export interface CrossFileResolver {
    supports(language: string): boolean;
    // repoFiles is the current file listing for ONE container (one repository+branch) — this
    // port never reaches across containers. `content` is included (corrected after
    // `plan-review` — the original signature had no way for a resolver to actually read a
    // config file like tsconfig.json/composer.json/go.mod, which every Tier 1 resolver needs;
    // `resolve-cross-file-edges.ts` already reads every file's content for re-parsing, so
    // passing it through here is free, not new I/O).
    resolve(
      imports: UnresolvedImport[],
      repoFiles: { path: string; language: string; content: string }[],
    ): ResolvedImportEdge[];
  }
  ```
  **Target resolution (new, needed to reuse `upsertEntities` below):** a resolver may know the
  exact target symbol's `qualifiedName` (when the imported name matches exactly one declared
  symbol already known for the target file — resolvable from `codeAnalysis.units[].symbol` data
  already computed for every file in `repoFiles`) or only the target *file* (e.g. `import * as
  foo`, or a target whose specific export can't be statically matched to one declaration).
  `toQualifiedName: null` is the second case — the caller (`resolve-cross-file-edges.ts`) falls
  back to the target file's own `type: 'file'` entity as the edge's `toEntity` in that case,
  never inventing a symbol that wasn't actually declared.
- `packages/code-analysis/src/adapters/typescript-cross-file-resolver.ts`: resolves a relative
  module specifier (`./foo`, `../bar/baz`) against `repoFiles` by extension-aware path matching
  (`.ts`/`.tsx`/`.js`/`.jsx`/`index.*` resolution rules); bare specifiers (`@acme/shared`,
  `lodash`) are treated as external and never resolved (PRD "Non-goals": no cross-repository
  resolution) — dropped, not guessed at. `tsconfig.json` path-alias resolution (`@/*` style) is
  read from the container's own `tsconfig.json` **content**, now a real field on `repoFiles`
  (see port fix above); absent `tsconfig.json` means alias resolution is simply unavailable for
  that container, not an error. **Reuse checked (per `plan-review`'s code-reuse dimension):**
  `tsconfig-paths` and `jsonc-parser` are both already resolved in this workspace's lockfile
  (transitively, via `dependency-cruiser`/`storybook`) — not direct dependencies today, so not
  free, but real, purpose-built libraries for exactly this problem (`jsonc-parser` specifically
  handles the comments/trailing-commas real `tsconfig.json` files often have, which plain
  `JSON.parse` breaks on). Promote both to direct runtime dependencies of `code-analysis/` rather
  than hand-rolling path-alias resolution or a comment-stripping JSON parser.
- **No `GraphStore` widening, no new write port — reuse `upsertEntities` (corrected after
  `plan-review`'s code-reuse and scope-discipline findings, both pointing at the same fix).**
  `AgeGraphStore.upsertEntities(entities, documentId)` already resolves each relationship's
  `fromEntity`/`toEntity` by **tenant-wide name lookup** (`resolveEntityId`, verified against
  `age-graph-store.ts` — it is not scoped to the passed-in `documentId`'s own entities), and
  `resolveDocumentTenant(documentId)` only uses `documentId` to look up which tenant owns the
  call, not to scope which entities are reachable. This means a cross-file edge is already
  writable through the **existing, unmodified** method: call
  `graphStore.upsertEntities({ entities: [], relationships: [...] }, callingFileDocumentId)` once
  per file that has resolved outbound edges, using that file's own `documentId` as the anchor and
  the **existing** `EntityExtractionRelationshipWrite` shape (`packages/indexing/src/domain/
  dtos.ts`) unchanged — `fromEntity: {type: 'symbol', name: fromQualifiedName}`, `toEntity:
  {type: 'symbol', name: toQualifiedName}` or `{type: 'file', name: <target file's entities.name>}`
  when `toQualifiedName` is null, `rel: 'calls'`, and a real `factContext: FactContextWrite`
  (below) — not a stripped-down sibling DTO. `AgeGraphStore` needs **zero changes** to support
  this; neither does any test-double `GraphStore` fake (both concerns the original draft's
  omission would have left broken).
  - **`factContext` for a resolved cross-file relationship:** derived the same way Decision 6
    already established for intra-file relationships — `{ epistemicStatus: 'stated',
    ...inherited defaults }` — computed via the existing `deriveFactContext(contextDefaults,
    assertedAt)` domain function, using the **calling file's own** `contextDefaults`/`assertedAt`
    (widened `listCodeContainerFiles` return shape, below, carries what's needed to call this
    without a second document fetch).
- **Entity sensitivity, extended from Phase 3's fix:** the resolved edge's `toEntity` may point
  at a symbol/file in a *different* file than the one whose `contextDefaults` supplied
  `factContext.sensitivity` above — that's fine and matches Phase 3's existing model exactly
  (a `links` row's own `factContext` gates the edge itself; the target `entities` row keeps its
  *own* `metadata.sourceSensitivity`, set when *that* file was ingested). No new enforcement
  needed here beyond what Phase 3 already added.
- **Incremental resolution cursor (new — closes the PRD's own Performance NFR gap `plan-review`
  found: the original draft re-parsed and re-resolved every file in the container on every run,
  unbounded, at this deployment's own real ~8,737-document scale).** New migration
  `packages/indexing/src/adapters/postgres/migrations/0017_create_code_resolution_cursor.sql`:
  ```sql
  -- indexing/ owns this table (architecture rule 11) — one row per container the
  -- resolution job has successfully completed at least once for. A run only
  -- re-parses files whose documents.updated_at is newer than resolved_as_of,
  -- plus any file that had an unresolved import last run (its target may now
  -- exist). Absence of a row means "never run for this container" — full pass.
  CREATE TABLE code_resolution_cursor (
    tenant_id       UUID NOT NULL,
    repo            TEXT NOT NULL,
    branch          TEXT NOT NULL,
    resolved_as_of  TIMESTAMPTZ NOT NULL,
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, repo, branch)
  );

  ALTER TABLE code_resolution_cursor ENABLE ROW LEVEL SECURITY;
  ALTER TABLE code_resolution_cursor FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON code_resolution_cursor
    USING (tenant_id = current_setting('app.tenant_id')::uuid);
  ```
  A small, justified schema addition — one timestamp per container, not the "staging table" this
  plan's Assumptions section deliberately avoided; storing a cursor is a fundamentally different,
  much smaller commitment than staging every file's full `ImportReference` data.
- `packages/indexing/src/app/resolve-cross-file-edges.ts` — new `indexing/app` use case (same
  module-ownership shape as `BuildRaptorTree`/`DetectCommunities`: indexing owns
  `entities`/`links`, so it owns this write, per architecture rule 11):
  1. **`documentStore.listCodeContainerFiles(tenantId, repo, branch)` — new narrow
     indexing-internal `DocumentStore` method (corrected after `plan-review`'s second pass: the
     original revision named this as a `DocumentStore` addition without naming its real,
     required consequences the same way the earlier `GraphStore` mistake had — this is now
     spelled out explicitly).** `DocumentStore` is an existing interface with two known
     `satisfies DocumentStore` test doubles (`index-document.test.ts`, `reindex-document.test.ts`)
     and one real implementer (`PgDocumentStore`, `pg-document-store.ts`) — **all three must be
     updated in this same phase**, not left implied: both test doubles gain a
     `listCodeContainerFiles` implementation (can legitimately be a minimal stub returning `[]`
     for tests that don't exercise it — TypeScript's structural typing just needs the method to
     exist), and `PgDocumentStore` gains the real query. Returns `{sourceID, documentId, path,
     language, content, updatedAt, contextDefaults, assertedAt}[]` for every current file in the
     container (`content`/`contextDefaults`/`assertedAt` added over the original draft — needed
     by the `CrossFileResolver` content fix and the `factContext` derivation above), grouped by
     `(tenant_id, source='code', metadata->>'repo', metadata->>'branch')`.
  2. Read this container's cursor (`code_resolution_cursor`, absent = full pass). Filter to files
     whose `updatedAt` is newer than `resolved_as_of`, plus any file whose prior run left an
     `UnresolvedImport` (a small per-container in-memory set from the prior run's own output —
     not a new persisted table; an import unresolved this run either resolves next run because
     its target now exists, or keeps being dropped, and either way costs nothing to recompute for
     just that file).
  3. **Single dedicated worker thread, not an inline loop, and not a configurable pool
     (simplified after `plan-review`'s scope-discipline finding: a multi-worker pool is more
     machinery than the actual finding requires — one worker already keeps `CodeParser.parseFile`
     off the main event loop; the nightly Performance NFR's own math, ~8,737 documents ×
     ≤200ms p95/file ≈ 29 minutes worst case, doesn't need parallelism to fit a nightly cycle
     either).** `CodeParser.parseFile` is synchronous and CPU-bound (Phase 2); running it inline,
     file after file, inside `apps/server`'s single Node process would block that process's event
     loop — the same process serving live MCP/search requests — for the loop's cumulative
     duration, unlike RAPTOR/community detection's I/O-bound `await`s (which yield the loop on
     every call) that this job otherwise mirrors. The filtered file set's re-parse work is
     dispatched, one file at a time, to a single long-lived Node `worker_threads` worker (core
     Node, no new dependency, consistent with ADR-0001's bias against native per-language
     toolchains), spawned once per resolution run and reused across every file in that run (not
     one worker per file) — the worker loads each language's grammar lazily on its own first file
     of that language, same `packages/lazy-load/` memoization Phase 2 already uses, just running
     inside the worker's own realm rather than the main process's; the main process only sends
     file content and receives back `ImportReference`s.
     **Worker failure handling (new — closes the observability gap `plan-review` found: an
     unhandled crash/hang would previously have silently dropped that file's results):** the
     worker's `error`/`exit` events are handled explicitly — a non-zero exit or an `error` event
     is caught, logged under a distinct event (`code-analysis-worker-crashed`, carrying the file
     path that was in flight), and a fresh worker is spawned to continue the remaining files in
     the filtered set, so one crashed file doesn't silently truncate the rest of the container's
     run. A worker that stops responding entirely (hang) is bounded by the same per-file 5s
     native in-parser cancellation budget already enforced *inside* `parseFile` (Phase 2, shipped
     as `progressCallback` — see Phase 2's "Corrected at implementation time" note) — the worker
     itself is expected to return within that budget or shortly after; the main process does not
     need a second, independent hang-detection timer layered on top.
  4. Aggregate all `UnresolvedImport`s for the container, call
     `crossFileResolver.resolve(imports, repoFiles)` — **per language present in the container,
     isolated (closes the per-language error-isolation finding):** each language's
     `CrossFileResolver.resolve` call is individually try/caught; one language's resolver
     throwing logs a warning — carrying the failing language, the container's `(repo, branch)`,
     and the error's `{name, message}` (fields specified explicitly, per `plan-review`'s
     observability dimension: the earlier draft said "log a warning" without naming what it
     contains) — and contributes zero edges for that language this run; it does not abort
     resolution for the other languages present in the same mixed-language container.
  5. Map each `ResolvedImportEdge` to an `EntityExtractionRelationshipWrite`, grouped by
     `fromQualifiedName`'s owning file, and call `graphStore.upsertEntities({entities: [],
     relationships}, thatFile.documentId)` once per file with resolved edges (step, above). **Per-
     file write isolation (new — closes a reliability gap `plan-review`'s second pass found:**
     `AgeGraphStore.resolveEntityId` throws `UnresolvableEntityReferenceError` when a resolved
     edge's target — e.g. the `type: 'file'` fallback for a `toQualifiedName: null` edge — points
     at a file that was never AST-processed (a non-code or Tier-3-language target). Without
     isolation, one such edge would fail this file's entire `upsertEntities` call every run,
     forever, with no forward progress. This call is individually try/caught per file: a failure
     logs a warning (file path, target reference, error) and that one file's edges are dropped
     for this run — **the file's own `sourceID` is added to the same "unresolved this run" carry-
     over set step 2 already tracks**, so it's retried next run regardless of whether it changed
     (bounded cost: a chronically-unresolvable target keeps failing cheaply and visibly, rather
     than being retried forever silently or blocking the rest of the container).
  6. On full success (or a run whose only failures were the per-language/per-file isolations
     above, which don't count as the run failing — they're logged, not swallowed), upsert
     `code_resolution_cursor` with `resolved_as_of = now()` for this container. A failure
     *outside* those isolated paths (e.g. the cursor read/write itself, or an unexpected
     exception step 1-4 didn't anticipate) leaves the cursor untouched — the next run retries
     from the same starting point, never silently advancing past unprocessed work.
- Own scheduling loop at the composition root (`apps/server/src/main.ts`), mirroring RAPTOR/
  community detection's existing "runs after bulk ingestion, re-runs periodically" cadence —
  nightly, per container, per tenant. **Container discovery is itself tenant-scoped** (per
  `plan-review`'s security dimension: this was unspecified in the original draft) — the tick
  iterates the same tenant-id list RAPTOR's own scheduler already enumerates, and for each tenant
  queries `(repo, branch)` pairs via a `tenant_id = $1`-parameterized, RLS-protected query against
  `documents` (`source = 'code'`, distinct `metadata->>'repo'`/`metadata->>'branch'`) — the same
  explicit-parameter-plus-RLS double-scoping convention every other tenant-scoped query in this
  package already follows, not a new pattern. **Per-container failure isolation (new — mirrors
  `detect-communities.ts`'s `onCommunityFailure`/`build-raptor-tree.ts`'s `onClusterFailure`
  pattern, both already established precedents this job otherwise claimed to follow but didn't
  actually copy):** one container's run throwing (resolver exception, `upsertEntities` DB
  failure, cap exceeded) is caught, logged, and the scheduler tick continues to the next
  container/tenant — it does not abort the remainder of that night's loop. Bounded per
  Reliability NFR: a container's run is capped at 2h wall-clock (Assumptions), aborted cleanly
  (not left to degrade the next scheduled run) if exceeded, with a **distinct logged event**
  (`resolution-job-timeout`) separate from a normal low-import-count completion (`plan-review`
  observability finding).

**Tests:** Unit — `TypeScriptCrossFileResolver.resolve` against a small in-memory file listing
(now including `content`): relative imports resolve to the right `repoFiles` entry; bare/external
specifiers are dropped, not guessed; a `tsconfig.json` path alias resolves when present, is
simply unavailable when absent (two distinct test cases, not one "works or doesn't" case); a
resolvable target file with a matching declared symbol produces `toQualifiedName`, an ambiguous/
wildcard target produces `toQualifiedName: null` with a real `toPath` (both target-resolution
branches, directly tested). **`resolve-cross-file-edges.ts`'s own orchestration logic, with every
port faked** (new — the original draft only unit-tested the adapter, never the use case's own
mapping/cursor/isolation logic, a gap `plan-review`'s testing dimension found): cursor-filtering
picks the right file subset given a fake `documentStore` returning a mix of stale/fresh
`updatedAt` values; a fake `crossFileResolver` throwing for one language still lets another
language's edges through (per-language isolation, directly tested, not just described);
`ResolvedImportEdge[]` maps to the correct grouped `upsertEntities` calls including the
`toQualifiedName: null` → file-entity fallback branch; **a fake `upsertEntities` throwing
`UnresolvableEntityReferenceError` for one file still lets other files' edges in the same
container write successfully, and the failed file's `sourceID` is added to the next run's
carry-over set** (per-file write isolation, directly tested — closes the reliability gap
`plan-review`'s second pass found). **The single worker's dispatch/aggregation/crash-handling
mechanics** (new — the original draft only tested `resolve-cross-file-edges.ts`'s pure
mapping/cursor logic, never the worker mechanism itself, a gap `plan-review`'s second pass
found): a fake worker that emits a normal result is aggregated correctly; a fake worker that
emits an `error`/non-zero `exit` event is caught, logged under the distinct
`code-analysis-worker-crashed` event, and a replacement worker continues the remaining files
(directly tested, not just described) — this can run against a real, minimal
`worker_threads.Worker` wrapping a trivial script rather than the full tree-sitter grammar, since
the property under test is the crash-handling/continuation logic, not parsing correctness (which
Phase 2's own tests already cover). Integration (real Postgres, `rule-testing.md` rule 7):
`resolve-cross-file-edges.ts` against a real small fixture repository (2-3 TS files with real
relative imports) — writes the expected `links` rows via the existing `upsertEntities` path (no
new write path to separately verify); a second run with no file changes re-reads the cursor and
re-parses nothing (the incremental property, directly tested, not just asserted) and produces no
duplicate rows either way (idempotent, same `UNIQUE` constraint `links` already enforces); **the
real write→read round-trip for a resolved cross-file edge's `factContext`** (new — proves the
`deriveFactContext` derivation described in this phase's design actually produces a valid,
persisted row, not just that the mapping compiles). **Tenant isolation of `listCodeContainerFiles`**
(new — the original draft's Security review claimed RLS coverage without a test proving the new
grouped-by-`(repo,branch)` query shape actually respects it): two tenants each with a same-named
`repo`/`branch` container, asserting one tenant's resolution run never reads the other's files.
**Per-container failure isolation and the 2h timeout abort** (new — `plan-review`'s second pass
found these had no test coverage despite being described as fixes): a fake container run that
throws mid-way is caught, logged, and the scheduler tick proceeds to the next container (not
aborted); a run exceeding the configured cap is aborted with the distinct
`resolution-job-timeout` event, distinguishable from a normal low-import-count completion. E2E
(fewest, public entry points only): index a small fixture repository end-to-end, run the
resolution job, then assert
`knowhow_related`/`GetRelated` returns the expected cross-file `calls` edge — proves the whole
pipeline, entry point to entry point, the same shape as the existing
`m12-llm-usage-dashboard.e2e.test.ts`/`m13-confluence-page-subtree-report.e2e.test.ts` convention
(lands as `m14-code-ast-analysis.e2e.test.ts` or similar, exact numbering TBD at merge time).

**Observability & rollback:** per-container resolution run outcomes (files considered, files
skipped-by-cursor, imports resolved vs. dropped-unresolved, per-language failure count, duration),
logged per run — the resolution-rate number is the single most useful signal for judging whether
this feature is working, even without new UI to show it (PRD Non-goals). Per-container failures
and per-language resolver failures are each logged individually (above), not folded into an
aggregate an operator would have to go digging through. Rollback: the scheduling loop's
registration at the composition root can be removed independently of Phase 3's already-shipped
chunking/intra-file extraction (no shared flag to coordinate, per Assumptions) — a failed or
disabled resolution run degrades to "edges stay at their last-resolved state,"
never partial/corrupt writes (each container's run is its own bounded unit of work, and the
cursor only advances on full success, so a crashed run's partial progress is simply redone, not
left inconsistent).

**Acceptance:** AC #2 (PRD) — a TypeScript file that calls a function imported from another file
in the same repository, once indexed and the resolution job next runs, surfaces as a
`calls`-related entity via `knowhow_related` on the calling function — proven end-to-end for
TypeScript/JavaScript specifically; a second resolution run with no file changes re-uses the
cursor and re-parses nothing (Performance NFR, directly proven, not just designed); Phase 5
repeats this same acceptance bar for the other three Tier 1 languages.

## Phase 5 — Extend cross-file resolution to PHP, Go, Python

**Why fifth:** Phase 4 proved the pattern (port shape, job scheduling, the reused `upsertEntities`
write path, the incremental cursor, worker-pool dispatch) against one real module-resolution
system; this phase repeats it for the remaining three Tier 1 languages, each requiring genuinely
distinct resolution logic (this is the bulk of the PRD's stated "large, separate engineering
effort" — three more real per-language systems, not boilerplate). Depends on Phase 4 (reuses
`resolve-cross-file-edges.ts`'s use case, the cursor table, and `GraphStore.upsertEntities`
entirely unchanged — only new `CrossFileResolver` adapters are added, registered by
`CrossFileResolver.supports` dispatch).

- `packages/code-analysis/src/adapters/php-cross-file-resolver.ts`: PSR-4 autoloading resolution
  via the container's own `composer.json` (`autoload.psr-4` namespace-to-directory mappings) —
  a `use Acme\Pricing\Calculator;` resolves by mapping the namespace prefix to its configured
  directory, then the remaining namespace segments to a file path. Absent `composer.json`, or a
  `use` statement that doesn't match any configured PSR-4 prefix, means that import stays
  unresolved (dropped), not guessed at.
- `packages/code-analysis/src/adapters/go-cross-file-resolver.ts`: Go module-path resolution via
  the container's own `go.mod` (`module` directive) — an import path is resolved by matching it
  against the module's own path plus a relative package directory when it shares that module's
  prefix; anything outside the module's own path (a third-party or stdlib import) is external,
  dropped. Go's package-level (not file-level) visibility means a resolved edge may point at any
  file in the target package directory that declares the referenced symbol — resolved to the
  specific file when the target symbol's `qualifiedName` is uniquely determinable from already-
  parsed data, otherwise to the package's directory-representative file (documented as a known,
  acceptable imprecision, not silently wrong).
- `packages/code-analysis/src/adapters/python-cross-file-resolver.ts`: package/relative-import
  resolution — an `from .pricing import Calculator`-style relative import resolves via directory
  walk from the importing file's own path; an absolute `from acme.pricing import Calculator`
  resolves by matching the dotted path against the container's own directory structure (treating
  each directory with an `__init__.py` as a package segment). A `sys.path`-manipulated or
  otherwise dynamically-resolved import is out of static analysis's reach by construction and
  stays unresolved.
- Each new resolver registered into the same composition-root wiring Phase 4 introduced —
  `CrossFileResolver.supports` dispatch means `resolve-cross-file-edges.ts` needs zero changes to
  pick up a new language's resolver, only its registration at the composition root.

**Tests:** Unit, per language (mirrors Phase 4's TS/JS test shape exactly) — a small in-memory
`repoFiles` listing plus that language's own config-file convention (`composer.json`/`go.mod`/
package directory structure), asserting correct resolution and correct external-import dropping.
Integration: one real small fixture repository per language (mirrors Phase 4's fixture-repo
test), through the real `resolve-cross-file-edges.ts` use case. E2E: one additional e2e per
language is *not* required — `rule-testing.md`'s own pyramid rule is "E2E tests are fewest ...
cover only critical user-facing paths end-to-end; never use E2E to compensate for missing unit
coverage." Phase 4's single e2e already proves the pipeline shape (index → resolve → surface via
`knowhow_related`) end-to-end for one language; each of PHP/Go/Python's own per-language
resolution logic is already fully exercised at the integration level above, so a second, third,
and fourth e2e run would be re-proving the same already-proven pipeline shape, not covering a new
critical path — integration-level proof per language is the right pyramid level here, not a
numeric unit-vs-e2e ratio argument.

**Observability & rollback:** unchanged from Phase 4 — same job, same logging shape, now
covering four languages instead of one. Rollback: identical to Phase 4 (remove the scheduling
loop's registration, or revert/redeploy for the whole feature — no flag involved, per
Assumptions).

**Acceptance:** AC #2 (PRD), proven for PHP, Go, and Python individually — a calling function in
each language surfaces its cross-file callee via `knowhow_related` once the resolution job has
run for a small real fixture repository in that language.

## Phase 6 — Tier 2 language expansion (parser + intra-file only)

**Why sixth:** intentionally last among the "real capability" phases — Tier 2 is explicitly the
"cheap to add" tier (repo owner: "if it is cheap to support them then support them"), lower value
per language than cross-file resolution, and this plan's own priority order (Scope, above) puts
it after Tier 1's full capability lands. Depends on Phase 2 (parser pattern) and Phase 3 (pipeline
wiring already exists and dispatches by `CodeParser.supports`/`AST_COVERED_LANGUAGES`, so a new
Tier 2 language needs no pipeline change, only a new parser adapter + query-pattern file +
registration).

- One `CodeParser`-covered language at a time, repeating Phase 2's per-language pattern exactly
  (grammar dependency, lazy-loaded via `packages/lazy-load/`, a query-pattern file for
  declarations/calls — no import-statement query needed, since Tier 2 never resolves imports):
  Ruby, Java, Rust, C, C++, C#, Kotlin, Swift (Assumptions: this exact list is a PRD proposal,
  not user-confirmed — ship in whatever order real corpus usage suggests once that's known, this
  plan does not fix an internal priority order among them).
- Each new language added to `AST_COVERED_LANGUAGES` (Phase 3's set) — this is the ONLY change
  needed to flip that language's Layer 4 default to on and route it through AST chunking; no
  other code changes, by design (this is what "the pipeline already dispatches by `supports`"
  buys).
- `TreeSitterCodeParser.supports` widens to include each new language as its adapter ships;
  `CrossFileResolver.supports` is NOT touched — stays `false` for every Tier 2 language,
  enforcing the intra-file-only boundary structurally (a Tier 2 language's `ImportReference`s are
  still produced by `parseFile`, but `resolve-cross-file-edges.ts`'s Phase 4/5 loop simply never
  calls a resolver for a language with no registered `CrossFileResolver` — the `imports` it
  parses for such a file are computed and then dropped, never an error).

**Tests:** Unit, per language — same fixture-snippet shape as Phase 2's Tier 1 tests
(declarations/local calls correctly extracted). **Tier boundary test (directly proves the
Tier 1/Tier 2 distinction, not just an absence of features):**
`CrossFileResolver.supports('ruby')` (or any Tier 2 language) asserted to return `false`
directly — so a future accidental Tier 2 resolver addition can't silently pass this check
without this plan being revisited; and an integration test proving a Tier 2 file with both an
intra-file call and a cross-file import produces the intra-file `calls` edge but zero
`ResolvedImportEdge`/cross-file edge after the resolution job runs (the import is never
attempted, not attempted-and-failed).

**Observability & rollback:** unchanged mechanism from Phase 2/3 — per-language parse
success/failure counts; no flag involved (Assumptions), same code path for every Tier 2 language,
dispatched by `supports`.

**Acceptance:** AC #7 (PRD) — for at least one shipped Tier 2 language: two functions in one file
where one calls the other produce both `entities` rows and a `calls` edge between them (intra-
file extraction works, same as Tier 1); the same file's cross-file import produces zero resolved
edge after the resolution job runs. Each subsequently-shipped Tier 2 language repeats this same
check before being considered done.

## Phase 7 — Admin UX copy update + final non-retroactivity verification

**Why last:** the copy this phase ships describes the *complete* picture (cross-file for Tier 1,
intra-file-only for Tier 2, unchanged for Tier 3) — shipping it before Phases 4-6 land would
describe capability that doesn't exist yet. Gates on every earlier phase being real, not just
Phase 3 (the PRD's own phasing note "should not go out before Unit 3" undersold this — the copy
specifically claims cross-file resolution for four named languages, which needs Phase 5 too).

- `packages/admin/src/screens/enrichment/EnrichmentSettingsPanel.tsx`: the Layer 4 switch's hint
  text (currently: "Uses an LLM to guess at symbols and relationships in each code chunk ... it
  is the second-largest driver of indexing LLM cost" — now false for every AST-covered language)
  replaced with the PRD's proposed copy plus its required non-retroactivity sentence:

  > "Builds a code entity/relationship graph using real static analysis (parsing, not an LLM) for
  > supported languages — free and deterministic. TypeScript/JavaScript, PHP, Go, and Python also
  > get cross-file call resolution; other supported languages get file-local analysis only.
  > Unsupported languages fall back to the older LLM-based extraction if you turn this on for
  > them. Applies the next time a file is re-indexed — it does not re-process files already in
  > the graph."

  No new component — reuses the existing `Field`/`FieldHint`/`Switch`/`Badge` structure verbatim
  (`EnrichmentLayerSwitch`'s existing props already carry `hint: string`; this phase only changes
  the string passed in, not the component).

**Tests:** Integration — **non-retroactivity (AC #8):** index a document, capture its
`entities`/`links` rows, flip the tenant's Layer 4 override, re-run nothing — assert the
captured rows are byte-for-byte unchanged; only a subsequent real `ReindexDocument` call changes
them (needs a real database to prove real rows are truly unchanged, so integration is the right
level). Component-level test for the panel: hint text renders the new copy string exactly,
existing loading/error/success states unchanged (verified against `EnrichmentSettingsPanel`'s
existing test suite, extended with the new copy string, not rewritten).

**Observability & rollback:** N/A beyond what Phases 3-6 already provide — this phase is a
copy-only change, no new runtime behavior of its own.

**Acceptance:** AC #8 passes; the admin panel's rendered hint text matches the copy above
exactly; every prior phase's own acceptance criteria still hold (a final regression pass, not new
criteria).

## Security review

One pass across every new input/trust boundary this plan as a whole introduces. **Revised
substantially after `plan-review`'s adversarial pass** — five findings below are corrections to
the original draft, not restatements of it; each names the concrete fix now specified in the
phase that owns it, not just a claim.

- **Untrusted input:** every `CodeParser`/`CrossFileResolver` adapter processes indexed
  repository content, which is untrusted relative to this system's own trust boundary (a tenant's
  connector-fetched code, not operator-authored config). Tree-sitter grammars are pure
  syntax-tree parsers with no code-execution surface by construction (this is the *actual* reason
  tree-sitter was chosen over any JS-runtime-based parsing approach for the JS/TS grammars
  specifically — Phase 2's rationale, not a convenience). No adapter in any phase ever calls
  `eval`/`vm`/a subprocess, or dynamically `require`/imports any indexed file as a real module —
  this is a hard architectural property, verified structurally by every phase's own adapter tests
  never exercising such a code path, not by a runtime toggle (this plan carries no kill switch —
  Assumptions).
- **Resource exhaustion — corrected across TWO review passes, was incomplete both times.** First
  pass: (a) a byte/line size cap alone doesn't bound adversarial nesting depth well under that
  size — Phase 2 now adds a **node-count guard** during the tree walk specifically for this; (b) a
  `setTimeout`-style wrapper *cannot* preempt `parseFile`'s synchronous, CPU-bound call — Phase 2
  now uses tree-sitter's own native, in-parser cancellation budget, checked *inside* the parse
  loop (shipped as a `progressCallback`, not the originally-named `setTimeoutMicros` — see Phase
  2's own "Corrected at implementation time" note for why; the property this bullet relies on —
  a cooperative check, not true preemption, same residual-overshoot caveat — is unchanged) —
  see Phase 2's own "known, accepted limitation" note for the residual-overshoot caveat this
  implies; (c) the periodic resolution job's per-file
  re-parse loop (Phase 4/5) runs the same synchronous parser potentially thousands of times per
  container — run inline in `apps/server`'s single process, this would have blocked the event
  loop serving live MCP/search requests for the loop's full cumulative duration. Phase 4 now
  dispatches that work to a single dedicated `worker_threads` worker (simplified from an earlier
  configurable-pool version — see Phase 4's own scope-discipline note) instead of an inline loop.
  **Second pass found this was still incomplete: Phase 3's ingest-time `parseFile` call was left
  on the main thread**, with the identical event-loop-blocking risk, arguably *more* reachable
  (near-real-time, per-document, on every ingest, not a nightly batch) than the job Phase 4 fixed.
  Closed by giving the two call sites genuinely different, risk-shaped treatments rather than one
  blanket fix: Phase 3's ingest path gets a **smaller** timeout budget (500ms vs. Phase 4's 5s)
  and relies on its own natural per-document rate-limiting (the code connector's sync pacing) to
  bound cumulative risk, since it's exactly one file per call, never a batch; Phase 4's batch path
  gets the worker-thread isolation, since *its* risk is the unbounded file-count-per-run shape,
  not the per-file cost alone. Making `parseFile` universally async (worker-dispatched
  everywhere) was considered and rejected as disproportionate to what either call site's actual
  risk shape needs — see Phase 3's own note. The worker itself also now has explicit crash/hang
  handling (`error`/`exit` events caught, logged, a fresh worker spawned to continue) — the
  original worker-thread fix didn't address what happens when the worker itself fails, which
  would have silently dropped that file's results with no visible signal. The 2h per-container
  cap still bounds worst-case total batch duration, on top of all of the above, not instead of
  them.
- **Main-thread memory footprint of `repoFiles`, flagged, not separately mitigated (new, second
  pass).** `crossFileResolver.resolve` runs on the main thread (only `parseFile` is
  worker-dispatched) and needs the full `repoFiles` array — including every current file's
  `content`, up to Phase 2's ~1MB guard each — resident in memory to do path/module matching for
  one container. For a large container this is a real, non-trivial allocation, though bounded by
  the same per-file size guard everything else in this plan already respects, and by this
  deployment's own real scale (a few thousand files per container, not millions) — named here as
  an accepted, bounded cost rather than a vector needing its own new guard, since capping it
  further would mean capping container size itself, a product-scope decision this plan doesn't
  make.
- **Cross-tenant exposure:** every new read this plan adds (`listCodeContainerFiles`, Phase 4) is
  tenant-scoped through the same RLS mechanism every other `indexing/` table already enforces —
  no new table is introduced that could bypass it (`code_resolution_cursor`, Phase 4, is RLS'd
  the same way; Phase 4/5 write through the existing, unmodified `upsertEntities` path into
  already-RLS'd `entities`/`links`). **Now backed by a real integration test** (Phase 4's Tests
  subsection: two same-named `repo`/`branch` containers under different tenants, asserting no
  cross-read) rather than asserted by claim alone, which the original draft did not have.
- **Sensitivity/access-level bypass via direct entity resolution — new finding from the first
  review pass, closed in Phase 3; the FIX ITSELF was found incomplete on the second pass and has
  since been corrected there too.** `entities` rows carry no `fact_context`/sensitivity data by
  design, and `pg-index-query.ts`'s `resolveEntity` does a bare tenant-scoped lookup with no
  sensitivity filter at all. Today that's a narrow, largely dormant gap (Layer 4 defaults off for
  code). This plan is what turns it into a live, default-on exposure: an AST-derived
  `entities.name` is a real repository path plus symbol, directly resolvable by a caller with any
  access level via a direct entity-ref lookup, bypassing the redaction the same file's chunk
  content would correctly get. Phase 3 closes this with `metadata.sourceSensitivity` written at
  entity-write time, filtered in `resolveEntity` via the existing `isSensitivityWithinAccess`
  helper, backward-compatible (unset `sourceSensitivity` is never filtered) — this remains the
  correct shape. **Two more corrections landed across two later passes.** Pass two found the
  first version of this fix claimed "no SQL/DTO changes needed," which didn't hold against the
  real code — `EntityExtractionEntityWrite` has no metadata field to carry `sourceSensitivity` in
  the first place, and `resolveEntity`'s SQL doesn't select a `metadata` column at all. The final
  spot-check pass then found pass two's own proposed fix to the *write* side was itself wrong in
  the other direction: it mischaracterized `AgeGraphStore`'s entity upsert as an unconditional
  overwrite (it already merges — `metadata = entities.metadata || EXCLUDED.metadata`) and
  proposed replacement SQL that would have silently regressed that existing merge. Corrected to
  the smaller, actually-correct fix: no SQL change at all, only the JS-side payload
  `upsertEntityRow` builds for `EXCLUDED.metadata` needs to fold in the caller-supplied
  `sourceSensitivity` before the existing, already-correct merge SQL runs. Phase 3 now reflects
  the real, additional wiring this requires (a `metadata?` field on the write DTO, `metadata`
  added to both `SELECT`s and to `ResolvedEntity`) — still additive, still no schema migration
  (the underlying `entities.metadata` JSONB column already exists), but genuinely wired this
  time, not just intended. The second pass also surfaced a related collision risk (two different
  containers sharing a relative path could have collided onto one `entities` row and silently
  cross-contaminated `sourceSensitivity` via the write-side merge) — closed as a side effect of
  Phase 2's separately-corrected `qualifiedName` fix (now `repo:branch:path#symbol`, collision-
  safe across containers), not by a second fix in this bullet's own area.
- **No new secrets or credentials.** `code-analysis/` has zero external network calls in any
  adapter across every phase — the first module in this system with zero I/O of any kind beyond
  reading in-memory strings and (Phase 4/5) reading already-fetched, already-stored document
  content through indexing's own existing read path. No new credential, API key, or outbound
  connection is introduced anywhere in this plan.
- **Injection classes:** no adapter in any phase constructs a SQL query, shell command, or file-
  system path from untrusted repository content without going through this repo's existing
  parameterized-query/path-handling conventions (`pg` parameterized queries throughout, same as
  every other `indexing/adapters/postgres` file) — flagged as a review checkpoint for each new
  adapter file at implementation time, not a new mechanism this plan invents.
- **Scheduler fairness — flagged, not fixed (accepted, pre-existing limitation, unchanged in
  kind by this plan).** The RAPTOR/community-detection scheduling precedent this plan's Phase 4
  mirrors has no per-tenant concurrency/fairness mechanism (a plain sequential loop, one in-flight
  tick, no queue) — a slow/adversarial container can delay other tenants' passes that cycle. This
  plan's own per-container budget (2h) is larger than RAPTOR's typical per-tick cost, so the
  amplitude of that pre-existing limitation is worse here, but fixing scheduler-wide fairness is
  out of scope for this plan (it would need to be fixed once, for every job using this pattern,
  not specially for this one) — named here so it isn't silently inherited without comment.

## Compatibility & rollout

- **No breaking API/schema contract change anywhere in this plan — corrected claim, was
  inaccurate in the original draft.** `entities`/`links` (already generic enough — Phase 1
  confirms no migration needed) and `enrichment_layer_config` (schema unchanged, only its
  resolver's *default computation* widens) are genuinely untouched. `GraphStore` is now also
  genuinely untouched — the original draft's claim of "additive" widening there was covering for
  a new required interface method (`upsertResolvedRelationships`) that would have broken
  `AgeGraphStore` and any test-double implementer until separately updated; Phase 4's revised
  design reuses the existing `upsertEntities` method entirely instead, so there is no widening to
  claim compatibility for in the first place. `Chunker.chunk(doc, precomputed?)` is genuinely
  additive (optional parameter, verified against its one real call site). `EnrichmentLayerConfigResolver.resolve`
  and `defaultEnrichmentLayerConfig` are now genuinely additive too — Phase 3 corrects both from
  the original draft's *required* third parameter (which would have broken every existing 2-arg
  call site: `index-document.ts`, `reindex-document.ts`, `pg-enrichment-layer-config-store.ts`)
  to an optional one. **One genuine required addition remains, named explicitly rather than
  glossed over (found on `plan-review`'s second pass — the same class of mistake as the
  original `GraphStore` bug, reintroduced fresh via a different port):** `DocumentStore` gains a
  new required method, `listCodeContainerFiles` (Phase 4). Unlike `Chunker`/
  `EnrichmentLayerConfigResolver`, this one genuinely can't be optional (a use case that calls it
  needs it to exist, not maybe-exist) — so Phase 4 explicitly assigns updating all three affected
  implementers in the same phase: `PgDocumentStore` (the real implementation) and both existing
  `satisfies DocumentStore` test doubles (`index-document.test.ts`, `reindex-document.test.ts`,
  which can stub it minimally since neither test exercises it).
- **Rollout is inherently gradual even with no kill switch (decided 2026-09-07: this system has
  never been deployed, so no flag is needed to protect live behavior).** A tenant sees new
  behavior only on a document's *next* ingest (re-indexing is already idempotent, per Phase 3's
  rollback note) — no backfill/purge ships with this plan (PRD Non-goals, restated in Scope
  above), so rollout is one natural re-ingest at a time regardless, never a single instant
  rewrite of the whole corpus. The periodic resolution job's scheduler registration (Phase 4) is
  independently removable from the composition root without touching Phase 3's chunking/
  extraction, so the two capabilities can still be rolled out or reverted independently if ever
  needed — just via code changes, not a runtime toggle.
- **Dependency-failure containment during rollout:** a `CodeParser`/`CrossFileResolver` failure
  degrades per-file (fallback to regex chunking / LLM-gated Layer 4, Phase 3), per-language
  within a container (Phase 4's per-language isolation in the resolve loop), or per-container
  (edges stay at last-resolved state, cursor untouched on failure, Phase 4) — never a
  whole-tenant or whole-system failure. This mirrors every existing enrichment layer's own
  "layers are additive, never blocking" contract (`spec-indexing.md` "Failure handling"),
  extended to cover this plan's new adapters rather than introducing a new failure-handling
  philosophy.
- **New runtime dependency surface** (Phase 2's tree-sitter grammars) is isolated inside
  `code-analysis/`'s own package boundary — no other module gains a transitive dependency on it
  except `indexing/` (the one consumer), so a problem with a specific grammar package can be
  addressed by pinning/patching one package, not a wider dependency-graph change.
