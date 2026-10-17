# Code AST Analysis — Technical PRD

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `docs/roadmap.md` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

**Status: Decided, implemented (Units 1-6 shipped - see Changelog. Verified against code/tests
2026-09-24). Owner: Andy Beak. Last updated: 2026-09-07.** Specs a new leaf module,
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
  corpus justifies the resolver work. **AMENDED (Decision 15, `docs/plans/plan-extend-graph.md`
  Phase 9, 2026-09-25): Java and Kotlin are the first languages to graduate out of this Non-goal**
  — both now have real `CrossFileResolver` adapters (source-root-relative package resolution).
  The remaining six Tier 2 languages (Ruby, Rust, C, C++, C#, Swift) are unaffected; this
  Non-goal still applies to them as written.
- **Cross-tenant call graphs.** Permanently out of scope — architecture rules 9/11 make crossing
  a tenant boundary a non-goal by construction, not a capability gap to revisit later. **AMENDED
  (Decision 16, `plan-workstream-d`, 2026-09-26): narrowed from "Cross-repository /
  cross-tenant call graphs," and split below into two distinct outcomes now that Phases 1-3 have
  actually shipped, not merely designed:**
  - **In-tenant cross-container resolution — CLOSED as a code-level non-goal, code-complete and
    unit-tested; NOT YET production-enabled.** A call from one indexed repository into a
    *different* indexed repository, both belonging to the same tenant (e.g. a shared library
    repo), now resolves for all four Tier 1 languages (TypeScript/JavaScript, PHP, Go, Python) via a
    tenant-wide manifest-name candidate index — Phase 1 decided the design; Phase 2 shipped it for
    TypeScript/JavaScript plus the cross-tenant-leakage audit toolchain (`detect-cross-tenant-
    links.ts`/`delete-cross-tenant-links.ts`) required as a precondition; Phase 3 extended the same
    mechanism to PHP, Go, and Python. See "Performance"/"Scale" below and the
    `CrossFileResolver`/`CrossFileEdgeResolver` port amendments in "Ports" for the shipped shape.
    This is no longer a non-goal for those four languages — it remains one for every Tier 2
    language, exactly as the Tier 2 cross-file-resolution non-goal above already states.
    **Two things stated plainly rather than glossed over, per this row's own Decision 16 entry:**
    (1) Decision 16 was ratified by the repo owner on 2026-10-16 (see the
    Decision log below), so this "CLOSED" marker is now backed by a ratified decision. (2) Per Phase 2/3's own Acceptance, cross-container resolution must not
    be enabled in a production deployment until the dogfood Ansible rollout
    (`infra/ansible/roles/cross-tenant-audit/`) has run, a healthcheck URL is configured, and an
    induced-failure drill has been proven — none of which has happened as of this amendment. No
    live-corpus resolution-rate number exists either (no real tenant with more than one code
    container has been observed); the only stated, tested numbers are fixture-derived —
    `crossContainerResolutionRate`'s own unit tests (e.g. 3 resolved / 1 dropped → 75%) and the
    `m18`-`m21` e2e suite's 100% (1/1) per-language proof points — real and tested, but not a
    production measurement.
  - **Cross-*tenant* resolution — permanently out of scope, unaffected by the above.** Same
    limitation the original LLM-based version had for cross-repository calls, narrowed rather than
    removed by Decision 16: `CrossFileResolver.resolve()`'s own invariant is that it never reaches
    across tenants, only across in-tenant containers, and the standalone
    `detect-cross-tenant-links.ts`/`delete-cross-tenant-links.ts` toolchain exists specifically to
    detect and remediate an accidental cross-tenant edge, never to permit one.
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

### Adding a Tier 2 language — checklist (formalized `docs/plans/plan-extend-graph.md` Phase 4)

The 8 languages shipped in commit `a4ea7c5` (Ruby, Java, Rust, C, C++, C#, Kotlin, Swift) all
followed the identical sequence below — the same reused machinery, one grammar swapped in at a
time. Treat this as the worked precedent for the next Tier 2 addition, not just a description of
what happened once. Every step below lives in
`packages/code-analysis/src/adapters/tree-sitter-code-parser.ts` unless noted otherwise:

1. **Add the language to `SUPPORTED_LANGUAGE_FAMILIES`.** This is the compile-time-enforced list
   of grammar families the parser adapter knows about (one entry per family — `typescript` covers
   both TypeScript and JavaScript source strings; every Tier 2 language before it got its own
   entry, e.g. `"ruby"`, `"kotlin"`, `"swift"`).
2. **Add a `case` to `normalizeLanguage`'s switch,** mapping the language string(s) the rest of the
   system passes in (matching `map-file.ts`'s naming) to the new `SupportedFamily` value. This is
   the single place a caller-facing language string resolves to an internal grammar family.
3. **Add a private grammar-set field and a `loaders` record entry** for the new language, following
   the existing Tier 2 entries' shape exactly: `lazyAsync(async () => { await
   this.ensureRuntimeInitialized(); const language = await Language.load(require.resolve(...the
   grammar's .wasm...)); this.<lang>Grammar = buildGrammarSet(language, <LANG>_DECLARATIONS_QUERY,
   <LANG>_CALLS_QUERY, undefined, extract<Lang>Declarations, extractGenericCalls, undefined); })`.
   The `undefined` import-query/import-extractor arguments are deliberate — Tier 2 never resolves
   imports (see Non-goals); only Tier 1 languages pass a real imports query/extractor here.
4. **Add a `case` to `resolveGrammarSet`'s switch,** returning the new private field. This switch is
   exhaustiveness-checked (`never` fallthrough) — the compiler refuses to build until every
   `SupportedFamily` has a branch, which is what makes step 1 and this step impossible to do only
   half of.
5. **Add `packages/code-analysis/src/adapters/queries/<lang>.ts`,** following the existing
   per-language header-comment convention (state the language, tier, "intra-file extraction only,
   NO import-statement query" for Tier 2, and the shared capture-group naming convention — see
   `queries/ruby.ts` for the canonical worked example). This file exports only query strings and a
   `extract<Lang>Declarations` function — no parsing, no tree-walking beyond declaration-node
   extraction.
6. **Reuse `extractGenericCalls` for the calls query, and let `assembleAnalysis` do the rest.**
   Every Tier 2 language before it wrote its own `<lang>_CALLS_QUERY` string but reused the shared
   `extractGenericCalls` call-extractor rather than writing a bespoke one, and none of them touch
   `assembleAnalysis` at all — one shared assembly step downstream of declarations/calls/imports
   already handles every language uniformly. Only write a bespoke call extractor if the grammar's
   call-site node shape is genuinely incompatible with `extractGenericCalls`'s generic walk (none
   of the 8 shipped languages needed to).
7. **Add the language's `map-file.ts` string(s) to `AST_COVERED_LANGUAGES`**
   (`packages/indexing/src/domain/enrichment-layer-defaults.ts`) — the one-line addition that flips
   `layer4Enabled`'s default on for that language. This is the single source of truth
   `index-document.ts`/`reindex-document.ts`'s `codeParser.supports` guard and this default table
   both key off; forgetting it means the parser can parse the language but the pipeline never
   dispatches to it.
8. **Do not add a `CrossFileResolver` for the language.** Tier 2's intra-file-only boundary is
   enforced structurally by no `CrossFileResolver` adapter existing for it, not by a runtime flag —
   see `packages/code-analysis/src/adapters/__tests__/typescript-cross-file-resolver.test.ts`'s
   tier-boundary test and `queries/ruby.ts`'s own header comment.
9. **Add `adapters/queries/<lang>.test.ts`** covering the new query patterns against real source
   fixtures (unit-level, no I/O — see `rule-testing.md`'s pyramid), plus extend
   `enrichment-layer-defaults.test.ts`'s coverage table if it enumerates languages by name.

This checklist covers the mechanical admission steps only. Whether a *new* candidate language
should be admitted at all — as opposed to how to wire one in once admitted — is governed by
Decision 12's process entry below, not by this checklist.

### Evaluating a Tier 3 fallback: regex-signature extraction (decision memo, `docs/plans/plan-extend-graph.md` Phase 7)

Decision-memo only — this subsection evaluates whether a future phase *may* build a lower-fidelity,
regex-based extractor for languages that sit in Tier 3 today despite having a plausible
call-graph-like semantic, unlike the languages the Tier 3 row's own exclusion list already rules
out for having none at all (YAML, JSON, CSS/SCSS, HTML, GraphQL, Terraform, Markdown-as-code). It
does not admit any language into a new tier and does not authorize building anything (see
Decision 14 below).

**Candidates.** Checked against `packages/connectors/code/src/domain/map-file.ts`'s
`LANGUAGE_BY_EXTENSION` table (2026-09-25 read): four entries have a plausible call-graph-like
semantic and are not on the existing exclusion list — `sql`, `shell` (the `sh`/`bash` extensions),
`vue`, and `protobuf` (the `proto` extension).

| Candidate | Plausible semantic | Engineering cost | Precision/recall risk | Entity-identity collision risk (Decision 4) |
|---|---|---|---|---|
| `sql` | Stored-procedure/function `CALL` sites and view/table references form a caller→callee-like graph. | **High.** SQL syntax and call conventions vary by dialect (Postgres/MySQL/T-SQL/PLpgSQL); a single regex family covering more than one dialect is fragile, and dialect can't reliably be inferred from a bare `.sql` file. | **High.** String literals, comments, and quoted identifiers routinely contain text that matches a naive call-site pattern; dialect-specific quoting/escaping rules a regex can't fully track produce both false positives and false negatives. | **High.** SQL identifiers are case-insensitive and frequently short/generic (`update`, `get_by_id`, `id`) — exactly the bare-name collision Decision 4 already rejected for code symbols generally, and a regex extractor has no scope/qualification signal beyond the file path to disambiguate them. |
| `shell` | `source`/`.` script inclusion plus function-call sites within and across scripts form a real reference graph. | **Low.** `source`/`.` and function-call syntax is comparatively regular and well-bounded. | **Moderate.** Literal `source path.sh` sites are tractable; dynamically constructed paths (`source "$LIB_DIR/$name.sh"`) are unresolvable by construction and must be dropped, not guessed (consistent with this spec's "never invent a fact" rule), reducing recall but not correctness. | **Moderate.** Shell function names are often short/generic (`main`, `run`, `check`) — the same class of risk Decision 4 names for compiled languages, mitigated only as well as the regex can qualify a name by its script's file path. |
| `vue` | `<script>`-block imports plus template `<ComponentName>` tag usage form a real intra/cross-file reference graph. | **Moderate–High.** A Vue single-file component interleaves a script region (already parseable by the existing TypeScript/JavaScript grammar) with a template region that is not source code in the same sense; correlating a template tag back to the script's import binding needs two extraction passes reconciled against each other, not one regex pass over the whole file. | **Moderate.** A naive tag-name regex over the template can't distinguish a custom component from a native HTML element that happens to be capitalized by convention, nor resolve `<component :is="...">` dynamic binding. | **Low–Moderate.** Component names are typically PascalCase and more distinctive than SQL/shell identifiers, but generic names (`Modal`, `Button`, `Card`) reused across unrelated files still collide unless the regex can resolve the tag back to its actual import source, which the template-only pass alone cannot do reliably. |
| `protobuf` (`proto`) | `import` statements plus `rpc`/message-type references form a genuine cross-file service/message graph. | **Low.** Protobuf's grammar is small, declarative, and regular — the most regex-tractable of the four by a clear margin. | **Low–Moderate.** The syntax is simple enough that a regex extractor is plausible, but this also means a maintained tree-sitter grammar for protobuf is a realistic alternative to a hand-rolled regex at comparable cost, which weakens the case for a *regex-specific* Tier 3 fallback here rather than a normal Tier 2 grammar addition per the checklist above. | **Low.** Protobuf identifiers are conventionally namespaced by an explicit `package` declaration, giving a natural qualification a regex extractor can capture without inventing scope information the way SQL/shell/Vue would require. |

**Resource-exhaustion class this evaluation must name explicitly.** A hand-rolled regex run over
untrusted repository content for any of the four candidates above is vulnerable to catastrophic
backtracking (ReDoS) — a resource-exhaustion class distinct from, and not automatically covered by,
the node-count/progress-callback guards `TreeSitterCodeParser` already relies on (those guards are
native to tree-sitter's own incremental parser and have no equivalent inside a hand-rolled
`RegExp.exec` loop). Per this repo's own already-documented proof that a same-thread timeout cannot
preempt synchronous JavaScript execution — `packages/mcp-server/src/adapters/toon-encoding.ts`'s and
`packages/code-analysis/src/adapters/tree-sitter-code-parser.ts`'s header comments both state this
for the identical reason — **any future "go" implementation of a regex-signature extractor for one
of these candidates must reuse the same three-guard shape `docs/plans/plan-extend-graph.md` Phase
9/12 already specify for `build.gradle(.kts)`/`Package.swift` regex extraction**, not a same-thread
timeout wrapper:

1. a byte-length size cap checked *before* the regex ever runs against the content;
2. the extraction pattern itself written to be non-backtracking-safe (bounded/possessive
   quantifiers, no nested unbounded repetition over overlapping character classes), proven by a
   pathological-input test rather than assumed; and
3. dispatch through the worker-thread + main-thread wall-clock watchdog protocol
   `CodeAnalysisWorkerRunner` already uses to bound `CodeParser.parseFile` (genuine OS-thread-level
   `worker.terminate()`, the only mechanism in this repo actually proven to stop a hung synchronous
   call), not a second, parallel guard mechanism invented for this path alone.

**Recommendation: no-go for now.** None of the four candidates clears the bar to schedule
implementation today:

- `sql` and `vue` carry precision/recall and entity-identity collision risk high enough that a
  regex extractor risks polluting `entities`' `UNIQUE(tenant_id, type, name)` space with
  low-confidence, frequently-colliding rows — the opposite of Decision 4's own rationale for
  requiring qualified names in the first place — without a real design for how a regex pass would
  derive a qualification stronger than "file path plus a guessed short name."
- `protobuf`'s low cost and low collision risk make it the strongest individual case, but that same
  simplicity argues for evaluating it as an ordinary Tier 2 tree-sitter grammar addition (this
  spec's existing checklist) rather than as a regex-signature fallback — a different, already-paved
  path this memo is not the place to re-litigate.
- `shell` is the closest fit to the "cheap, bounded, real semantic" bar the roadmap sets, but no
  real usage data yet exists to justify prioritizing it over any other backlog item — Decision 13's
  own point stands here too: `docs/plans/plan-extend-graph.md` Phase 6/8's usage telemetry doesn't
  yet cover Tier 3 languages at all, so any priority ordering today would be another guess, not
  data.
- No candidate's estimated benefit currently outweighs the new ReDoS-class resource-exhaustion
  surface and the three-guard implementation cost required to close it safely.

A "go" recommendation for `shell` specifically (the narrowest, lowest-risk candidate) may be
revisited once Phase 6/8's usage telemetry is extended to cover Tier 3 languages and shows real
indexed volume — this memo does not commit any future phase to that reevaluation, it only names the
condition under which it would be worth reopening. Regardless of a future "go," no Tier 3 fallback
is implemented by this phase or authorized by this memo.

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
//
// AMENDED (docs/plans/plan-extend-graph.md Phase 9, 2026-09-25): `resolve()` widened from a
// synchronous return to `Promise<ResolvedImportEdge[]>` — every other cross-module port in this
// repo (Embedder.embed, Enricher's five methods, ChatModel.generateJSON) is already async; a
// synchronous CrossFileResolver was the one outlier, not a deliberate design choice worth
// preserving. Every real implementer (the four Tier 1 resolvers plus this phase's new
// Java/Kotlin pair) gained `async` in the same phase. `supports` also now returns TRUE for
// "java"/"kotlin" (Decision 15) — the "Tier 1 languages only" framing above is now "every
// language with a real CrossFileResolver adapter," which as of this phase is Tier 1 plus Java/
// Kotlin, not exclusively Tier 1.
//
// AMENDED (Decision 16, `plan-workstream-d` Phase 1, 2026-09-26): `resolve()`
// gains a third parameter, `crossContainerCandidates`, so a bare/external specifier can match
// another in-tenant container's declared package/module name before falling back to "external,
// drop." This is a NEW parameter alongside `repoFiles`, not a widening of `repoFiles` itself and
// not a new sibling port — `repoFiles` keeps its existing "one container's full file content"
// shape unchanged (every current implementer's relative-import/local-structure logic is
// untouched), while `crossContainerCandidates` carries ONLY manifest-derived package names for
// OTHER in-tenant containers, never file content. Every real implementer (the four Tier 1
// resolvers plus `JavaCrossFileResolver`/`KotlinCrossFileResolver`) gains this parameter in the
// same phase that ships the signature change; a resolver with nothing cross-container to check
// (e.g. Go, whose external-package check is module-path-relative, not name-registry-based) is
// still required to accept the parameter for signature uniformity and may ignore it.
interface CrossFileResolver {
  supports(language: string): boolean
  // `repoFiles` is the current file listing for ONE container (one repository+branch) — full
  // per-file content, used for this container's own relative-import/local-structure resolution.
  // This port never reaches across TENANTS (narrowed from the prior "never reaches across
  // containers" invariant — see the AMENDED note above; in-tenant cross-container reads are now
  // an explicit, narrower invariant, not the absence of one).
  resolve(
    imports: UnresolvedImport[],
    repoFiles: { path: string; language: string; content: string }[],
    crossContainerCandidates: CrossContainerCandidate[],
  ): Promise<ResolvedImportEdge[]>
}

// AMENDED (Decision 16, `plan-workstream-d` Phase 1, 2026-09-26): new type, the
// tenant-wide candidate index's per-entry shape. NEVER carries file content — only what a
// bare/external-specifier match needs: the declaring container's identity and its manifest's
// declared package name. `containerId` is a stable, cheaply-derivable identifier
// (`${repo}#${branch}`) used only for deterministic tie-breaking (see "Scale" below); it is not
// a new stored/generated ID and requires no schema change.
interface CrossContainerCandidate {
  containerId: string    // `${repo}#${branch}` — stable, derived, not persisted
  repo: string
  branch: string
  packageName: string    // extracted from the candidate container's own manifest during
                          // tenant-wide index build — name only, never manifest content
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
a language." One `CrossFileResolver` implementation per Tier 1 language, since this is
where the real per-language engineering lives (Node/TS `tsconfig.json` + `node_modules`
resolution; Composer PSR-4 autoloading via `composer.json`; Go module-path resolution via
`go.mod`; Python package/relative-import resolution) — **AMENDED (Decision 15,
`docs/plans/plan-extend-graph.md` Phase 9): plus Java and Kotlin**, resolving via
source-root-relative package-to-directory mapping (`src/main/java`/`src/main/kotlin`) rather
than a Maven/Gradle module-graph walk; the two share one package-resolution space so either can
resolve to a symbol declared in the other.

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
- **AMENDED (Decision 16, `plan-workstream-d` Phase 1, 2026-09-26): concrete target
  for the new tenant-wide candidate-index build step.** This step is bounded by a new
  `tenantIndexBuildTimeoutMs`, same `Promise.race`-against-a-deadline mechanism
  `resolution-scheduler.ts`'s existing `containerTimeoutMs` already uses, guarding the same
  strictly-sequential per-tenant tick loop the way `containerTimeoutMs` already guards the
  per-container loop within one tenant. **Default: 600,000ms (10 minutes).** Justification: the
  step only reads and size-caps each in-tenant container's manifest file(s) (`checkManifestSizeCap`
  already bounds any single manifest to a few MB at most, and real manifests — `package.json`/
  `composer.json`/`go.mod`/`pyproject.toml` — are KB-sized in practice) — an order of magnitude
  lighter per-container than a full parse-and-resolve run, so a much shorter ceiling than
  `containerTimeoutMs`'s 2 hours is appropriate; 10 minutes is still a deliberately generous
  ceiling (same "doesn't become the new bottleneck, not as fast as physically possible"
  philosophy as the 200ms/2-hour figures above), sized to tolerate an unmeasured, possibly large
  tenant container count (see "Scale" below) without indefinitely stalling every other tenant in
  the same tick. A timeout here degrades that one tenant to intra-container-only resolution for
  the tick (exactly how an `onContainerTimeout` today lets the loop continue to the next
  container) — it never aborts the tick or blocks other tenants.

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
- **AMENDED (Decision 16, `plan-workstream-d` Phase 1, 2026-09-26):** the new
  tenant-wide candidate-index build step is capped by `tenantIndexBuildTimeoutMs` (see
  "Performance" above) — a build exceeding it is aborted and that tenant's containers resolve for
  this tick with intra-container-only candidates (empty `crossContainerCandidates`), never a
  partial/inconsistent index and never a stall of other tenants' resolution.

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
- **AMENDED (Decision 16, `plan-workstream-d` Phase 1, 2026-09-26): in-tenant
  cross-container resolution's algorithm and Big-O bound.** Let **C** = a tenant's container
  (repository+branch) count and **F** = the sum, across that tenant's containers, of unresolved
  bare/external import specifiers considered per resolution run (the same
  `UnresolvedImport[]` already computed today, per-container, by `resolve-cross-file-edges.ts`
  Step 4 — this amendment adds no new per-file work, only a new lookup against it).
  - **Chosen: option (a), a shared per-tenant candidate index built from manifest-derived
    package/module NAMES only, never full file content.** Rejected alternatives: (b) naive
    pairwise container comparison — reintroduces an unbounded O(C²) full comparison, the exact
    class of unbounded-loop design this codebase's own plan-review process has already caught and
    corrected once for the per-container case, with no offsetting benefit over (a); (c) a hybrid
    that only builds the shared index for bare/external specifiers — rejected as a distinction
    without a difference, since bare/external specifiers are the *only* case cross-container
    resolution is for in the first place (a relative import, by construction, never resolves
    outside its own container) — (c) collapses to (a) once stated precisely, so this amendment
    names (a) alone rather than carrying a redundant third label.
  - **Big-O bound: O(C + F).** Index build reads and size-caps at most one manifest file per
    container (`checkManifestSizeCap`-gated, matching every sibling manifest read in this spec) —
    O(C) total I/O, each unit bounded by the existing size cap, never by container file count.
    Each container's own resolution pass then does one O(1)-average hash-map lookup per
    unresolved bare/external specifier against the built index — O(F) total across the tenant.
    Combined: **O(C + F)**, linear in both terms and independent of any per-container-pair cross
    product — never O(C²) (rejected option (b)) and never O(C·F_total) (a naive "compare every
    specifier against every container's manifest" approach this design also avoids by building
    the index once per tenant, not once per specifier).
  - **Memory bound:** the index holds, at most, one `{containerId, repo, branch, packageName}`
    entry (see `CrossContainerCandidate` in "Ports" above) per container per manifest — never a
    file's full content, and never more than one container's full `repoFiles` content resident at
    once (each container's own `repoFiles` is still read and discarded per-container exactly as
    today; only the tenant-wide index, which is names-only, persists across the whole tenant-wide
    step). This directly addresses the risk this codebase already tracks under "the main-thread
    memory footprint of `repoFiles`" — the index is deliberately never `repoFiles`-shaped
    (no `content` field) precisely so it can be tenant-wide without inheriting that risk.
  - **Corpus sanity-check (stated plainly, not fabricated):** no real per-tenant container-count
    sample exists in this deployment as of this amendment — fixtures top out at 1-2 containers
    per tenant (correctness-only, not scale, data) and no live corpus was reachable to query one.
    The only real, sourced datum available anywhere in this repo is per-container document/chunk
    scale (~8,737 documents in ONE container, cited above) — there is no evidence any tenant here
    has indexed more than one container yet. Reasoning qualitatively in the number's absence: the
    chosen O(C + F) bound's linearity in C means the *shape* of the risk (an unbounded blowup as C
    grows) is already ruled out regardless of C's real value — what remains genuinely unmeasured
    is only the *constant-factor* cost (I/O round-trips proportional to C), which this amendment
    explicitly flags, per "Scale"'s own existing convention above, as pending re-evaluation
    against real measurement once multi-container tenants exist, not assumed away.
  - **Tie-break rule (open question 3): lexicographically-smallest `containerId` wins**, when two
    same-tenant containers' manifests claim an identical package name. `containerId` is
    `${repo}#${branch}` (see `CrossContainerCandidate`, "Ports" above) — always available from the
    index entry itself, requiring no extra read. The rejected alternative, "earliest-created
    container wins," was ruled out on a concrete data-availability ground, not just a stylistic
    preference: `CodeContainerRef` (`packages/indexing/src/domain/dtos.ts:217-220`) carries only
    `{repo, branch}` — no creation timestamp — so honoring "earliest" would require a new read this
    design otherwise has no need for. Lexicographic ordering is deterministic, requires no
    additional query, and is stable across repeated runs; every collision (and its resolved
    outcome) is still logged via the `cross-container-name-collision` event named in Phase 2, so
    the tie-break's determinism is auditable, not silent.
  - **Port-shape decision for the tenant-wide read (architecture rule 6 applied):** the discovery
    half is unchanged — the tenant-wide index build composes the already-shipped
    `listCodeContainers(tenantID)` for container enumeration, reusing it exactly as-is, per rule
    6's "evaluate existing capability first." For the per-container manifest READ, reusing
    `listCodeContainerFiles(tenantID, repo, branch)` as-is was evaluated and rejected: that method
    returns every file's full content for a container (`CodeContainerFile[]`, `content` included),
    and calling it once per container across a whole tenant would materialize every file's content
    tenant-wide — precisely the `repoFiles`-shaped memory-footprint risk this amendment's own Big-O
    bound depends on avoiding. A narrow new `DocumentStore` method is therefore justified, not
    assumed: `listCodeContainerManifestFiles(tenantID: string, repo: string, branch: string,
    basenames: string[]): Promise<CodeContainerFile[]>` — a sibling of `listCodeContainerFiles`,
    filtered at the SQL layer (`WHERE` path-basename `IN (...)`) so only the (typically 0-1)
    manifest file(s) per container ever leave Postgres, never every file. This is additive, not a
    replacement — `listCodeContainerFiles` keeps its existing unfiltered contract for
    `resolve-cross-file-edges.ts`'s own per-container `repoFiles` read, untouched by this
    amendment. `CrossFileEdgeResolver.execute()`'s widening is a third, separate port-shape
    decision: `resolution-scheduler.ts` gains a new injected dependency (mirroring how
    `containerDiscovery` is already injected, never business logic embedded in the scheduler file
    itself, which states it "Contains NO resolution business logic of its own") —
    `tenantCandidateIndexBuilder: { build(tenantID: string): Promise<CrossContainerCandidate[]> }`
    — called once per tenant per tick (before that tenant's per-container loop, guarded by
    `tenantIndexBuildTimeoutMs`, see "Performance"/"Reliability" above), and
    `CrossFileEdgeResolver.execute(tenantID, repo, branch)` widens to
    `execute(tenantID, repo, branch, crossContainerCandidates: CrossContainerCandidate[])` so the
    once-per-tenant result reaches every container's `resolve()` call without rebuilding it
    per-container.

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
| 12 | Tier 2 language list (Ruby, Java, Rust, C, C++, C#, Kotlin, Swift) | SHIPPED IN FACT (commit `a4ea7c5`, 2026-09-24 verification) — the original proposal below was never separately re-confirmed by the repo owner, but all 8 languages are built, tested, and CI-gated; treat the Open questions bullet below as resolved by shipped code |
| 13 | Future Tier 2 language admissions follow the "Language tiers" checklist above (`docs/plans/plan-extend-graph.md` Phase 4), not an ad hoc PR | PROPOSED — the checklist covers *how* to wire a language in once admitted; it deliberately does not set a numeric "real usage in an indexed corpus" threshold for *whether* to admit one — `docs/plans/plan-extend-graph.md` Phase 6 builds the usage telemetry that threshold would need, and the number itself is left open until that data exists |
| 14 | Regex-signature Tier 3 fallback for `sql`/`shell`/`vue`/`protobuf`: no-go for now | PROPOSED (decision memo, `docs/plans/plan-extend-graph.md` Phase 7, 2026-09-25) — see "Evaluating a Tier 3 fallback" above; `shell` is the one candidate worth revisiting once Tier 3 usage telemetry exists, but no implementation is authorized by this entry |
| 15 | JVM cluster (Java/Kotlin) `CrossFileResolver`: source-root-relative package-to-directory resolution (the `src/main/java`/`src/main/kotlin` Maven/Gradle convention), NOT a Maven `<modules>`/Gradle `settings.gradle` multi-module dependency-graph walk; Java and Kotlin share ONE package/directory resolution space so either can resolve to a declared symbol in the other (real JVM interop) | **PROPOSED — pending repo-owner review, not yet ratified.** An implementer agent made this call and marked it "DECIDED" while executing `docs/plans/plan-extend-graph.md` Phase 9 on 2026-09-25, without the repo owner's sign-off this plan's own "Open questions requiring a decision before execution" section explicitly reserves for exactly this call (Phase 9's open question 1). The code (`JavaCrossFileResolver`/`KotlinCrossFileResolver`, `jvm-classpath-shared.ts`) is implemented and tested against this semantics, but no later phase or reviewer should treat this row as settled until the repo owner explicitly confirms or overrides it. Multi-module cross-module resolution (module A importing module B) is a documented, accepted limitation: no real per-tenant usage data yet justifies the added complexity (Phase 8 was blocked on real data — see that phase's own note). `pom.xml`/`build.gradle(.kts)` dependency-coordinate extraction is implemented and guard-tested (XXE rejection, size cap, ReDoS-safe regex) but does not yet change which imports resolve — see `packages/code-analysis/src/adapters/jvm-classpath-shared.ts`'s own header comment for the full scope-reduction rationale, including the decision to dispatch manifest parsing in-process rather than through Phase 9's own much larger widened-worker-thread-protocol design |
| 16 | In-tenant cross-container resolution: shared per-tenant candidate index of manifest-derived package NAMES only (never file content), O(C + F) build+lookup bound; lexicographically-smallest `containerId` tie-break; `CrossFileResolver.resolve()` gains a `crossContainerCandidates` parameter (narrows the port's invariant to "never reaches across tenants"); new narrow `DocumentStore.listCodeContainerManifestFiles` method (existing `listCodeContainers`/`listCodeContainerFiles` reused, not replaced, per architecture rule 6); `CrossFileEdgeResolver.execute()` widens to accept the tenant-wide index via a new injected `tenantCandidateIndexBuilder` dependency; new `tenantIndexBuildTimeoutMs` (default 600,000ms) | **RATIFIED 2026-10-16 by the repo owner.** Originally made by an implementer agent; design decision from `plan-workstream-d` Phase 1 (2026-09-26), made by an implementer agent per that plan's own "Open questions requiring a decision before execution" 1-3 and the two port-contract corrections it flags; no per-tenant multi-container corpus sample exists to validate the Big-O bound against real numbers (see "Scale" above) — treat the algorithm choice as sound by construction (linear, not quadratic) but the constant-factor cost as genuinely unmeasured until a real multi-container tenant exists. Phase 2/3 build against this row; no later phase should re-litigate the algorithm choice, only the constant-factor numbers once real data exists. |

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
- 2026-09-24: Verified Units 1-6 as shipped and status moved Draft -> Decided, implemented.
  Evidence: git commits `a8de954` (Add AST-based code analysis and open-core license gate
  narrowing) and `a4ea7c5` (Add Kotlin and Swift support to code-analysis AST parsing) for Units
  1-3/5; `packages/indexing/src/app/resolve-cross-file-edges.ts` and its companion test suite
  (`resolve-cross-file-edges.test.ts`, `resolve-cross-file-edges.integration.test.ts`, the
  per-language `-go`/`-php`/`-python.integration.test.ts` files, and
  `tier2-language-boundary.integration.test.ts`) plus `apps/server/src/__tests__/m14-code-ast-
  analysis.e2e.test.ts` for Unit 4; `packages/admin/src/screens/enrichment/
  EnrichmentSettingsPanel.tsx`'s GraphRAG hint copy, verified verbatim by
  `EnrichmentSettingsScreen.test.tsx`, for Unit 6.
- 2026-09-25: `docs/plans/plan-extend-graph.md` Phase 9 (Workstream C, JVM cluster) — added real
  `JavaCrossFileResolver`/`KotlinCrossFileResolver` adapters (Decision 15), an imports query for
  both languages (`queries/java.ts`/`queries/kotlin.ts`, previously intra-file-only per Decision
  12), and qualifier/instantiation capture in both languages' calls queries so a call through an
  imported name attributes back to its import (mirroring Go's own qualifier fix). Widened
  `CrossFileResolver.resolve()` from a synchronous return to `Promise<ResolvedImportEdge[]>` (see
  "Ports" section's own dated amendment below) — every existing Tier 1 resolver gained `async` on
  this same change. Added two new shared, independently-tested security primitives inside
  `code-analysis/`'s own package boundary: `manifest-size-guard.ts` (a byte-length cap applied
  before any untrusted manifest is parsed) and `safe-manifest-xml.ts` (a hand-rolled,
  dependency-free XML extractor with zero DTD/external-entity code path at all, rejecting any
  `<!DOCTYPE`/`<!ENTITY` up front — verified by a primitive-interception test proving no
  `node:fs`/`node:http`/`node:https` call ever occurs). Deliberately did NOT build this phase's own
  much larger `packages/worker-runner/` extraction, `CodeAnalysisWorkerRunner.extractManifest`
  port widening, or `preloadAllOrDegrade` composition-root fix — see
  `jvm-classpath-shared.ts`'s own header comment for the full, stated scope reduction and its
  justification.
- 2026-09-26: `plan-workstream-d` Phase 1 (design decision + spec amendment,
  in-tenant cross-container resolution) — narrowed the "Cross-repository / cross-tenant call
  graphs" Non-goal to permanently exclude only cross-*tenant* graphs while bringing in-tenant
  cross-container resolution into scope (Decision 16). Named the chosen algorithm (a shared
  per-tenant, names-only candidate index; O(C + F) build+lookup bound) and rejected naive O(C²)
  pairwise comparison; recorded the lexicographic-`containerId` tie-break rule for same-tenant
  package-name collisions; decided `CrossFileResolver.resolve()` gains a new
  `crossContainerCandidates` parameter (not a `repoFiles` widening, not a new sibling port) and
  narrowed its documented invariant to "never reaches across tenants"; decided a new narrow
  `DocumentStore.listCodeContainerManifestFiles` method (reusing, not replacing,
  `listCodeContainers`/`listCodeContainerFiles`, per architecture rule 6); decided
  `CrossFileEdgeResolver.execute()` widens via a new injected `tenantCandidateIndexBuilder`
  dependency, never scheduler-embedded business logic; and named `tenantIndexBuildTimeoutMs`
  (default 600,000ms/10 minutes) as the new step's timeout bound, mirroring
  `containerTimeoutMs`'s existing shape. No code changed in this phase — see "Performance",
  "Reliability", "Scale", and "Ports" above for the amended text, and Decision 16 for full
  status/provenance. Stated plainly (not fabricated): no real per-tenant multi-container corpus
  sample was available to validate the Big-O bound against; the bound is reasoned qualitatively
  from its linear shape instead (see "Scale" above).
