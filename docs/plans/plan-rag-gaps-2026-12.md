# Plan: RAG gaps (December 2026): project scoping, evidence signal, injection defense, cheaper graph indexing

**Status (2026-12-25): Proposed. Nothing built. Review passes 1-3 complete, no blocking findings (see "Plan review log").**
Branch `feat/rag-gaps-2026-12`. Sequences the three gaps chosen in
`docs/research/research-rag-gaps-2026-12.md` (retrieval-poisoning and injection defense, an
insufficient-evidence signal, cheaper graph indexing) plus the MCP project-scoping fix the owner asked
for on 2026-12-25 (per-hit `scope_match` and `in_scope_count`, opt-in strict `scope_mode`, a
`knowhow://projects` resource, a credential-default project through `Principal.scopes`) into nine
phases (0-8). A plan decides nothing: every behaviour below is decided by an existing spec or rule, or is
an **open question with a recommended default** (see "Open questions"). Phase 0 turns the accepted
defaults into spec amendments, and no source is written before they land. Built against
`docs/rules/architecture.md` (rules 3, 5, 7, 9-14: ports owned by the domain, wiring at the composition
root, one data owner per table, plain DTOs across ports, no deep imports) and `docs/rules/rule-testing.md`
(pyramid: unit majority, few integration on the isolated test DB, fewest E2E; rule 10: the test DB is never
the dev DB). Format follows `docs/plans/plan-agent-notes.md`.

Two requirements come from the owner and shape every phase:

1. **Invariants are written, not implied.** The "Invariants register" names each invariant with an ID. Every
   phase lists the invariants it pins and the test that pins each one. An invariant with no test is a defect.
2. **`/code-review high` runs against the generated code** (Phase 8), with findings triaged, fixed with
   tests, and re-reviewed.

## Assumptions (verified by reading code on 2026-12-25 by four read-only Explore passes, a critic and seven plan-review agents; file:line from them)

| # | Fact | Consequence for this plan |
|---|---|---|
| A1 | `scopeWeight` is module-private and built from **inline** `.startsWith("project:"\|"group:"\|"note:")` filters plus a private `isNote`; there are no reusable tag helpers. Notes are handled first and never fall through to project tiers. **`group` is given for any `group:` tag with no caller-overlap test** (`search/src/domain/ranking-policy.ts:150-199`, verified) | Phase 1 adds one small shared classifier (`classifyScopes`) that `scopeMatch` uses; `scopeWeight` may adopt it but no weight changes (INV-S2). `scope_match` has a `note` value mirroring the same-repo-note semantics |
| A2 | Scopes are ranking-only by design. `SearchCandidatesRequest` has no scopes field; hard filters run inside SQL before `LIMIT` (`indexing/src/domain/dtos.ts:553-571`, `pg-index-query.ts:109-116`) | Strict mode needs one optional request field and an overlap predicate **before `LIMIT`** on every candidate path (A3) |
| A3 | `hasMore = remaining.length > limit` over a fixed overfetch pool (`search.ts:344-366, 479`, verified). Candidate paths include dense, the hybrid lexical arm, multi-query fusion, and a `NULL::text[] AS scopes` branch (`pg-index-query.ts:482`) | A post-filter under-fills with `has_more=false`; rejected (Q1). The predicate must be applied in **each** path and treat NULL or empty scopes as untagged (qualifying) |
| A4 | The cursor `filterHash` deliberately excludes scopes (`query-context.ts:57-64`, `cursor.ts:235-251`, verified). The cursor is checksummed but unauthenticated (`spec-fact-context.md`), and its hash is compared with the one recomputed from the request | Strict mode enters `HardFilterContext` and `computeFilterHash`, serialized only when strict, so default cursors stay byte-identical (INV-S6). A client editing a cursor can only cause a mismatch, never widen scope (the hash is recomputed from the request) |
| A5 | `Principal.scopes` is declared reserved ("never present, do not add logic that assumes it") and no resolver populates it; no credential table or issuer has a scope field (`identity/src/domain/principal.ts:26-31`, `api-key-resolver.ts:48-52`, migration `0001` lines 19-28). The only reader is `mcp-server/src/domain/query-context.ts:134`; wiki and accounts do not read it | Populating it changes **ranking order** for keys that get a default (scopes drive `scopeWeight`), not only annotations. Phase 7 states this and updates the doc comment |
| A6 | `mcp-server` may import only `search` and `identity` (`tools/module-graph.json:22`, verified) | `knowhow://projects` needs a narrow port in `mcp-server/app/ports.ts` (pattern: `SearchQueryPort`) with an adapter at the composition root over `ProjectAdmin.list` (`projects/src/domain/project-admin.ts:49-61`). `ProjectAdmin` is a management-plane port: the adapter maps to a narrow DTO and never passes secret-presence or credential fields |
| A7 | `knowhow://documents` and `knowhow://stats` are registered stubs throwing `NotImplementedUntilPhase6Error` (`tool-registrations.ts:565-607`) | The new resource follows the `registerResource` pattern; the stubs are untouched |
| A8 | **Project names never become scope tags.** Scopes are operator-supplied per source (`projects/src/app/validation.ts:86-96`, `projects-instance-source.ts:72`, `connectors.config.ts:169`). `scopes` is also a field on the project type (`project-admin.ts:8,37`) | The resource returns each project's **scope tags**. Phase 3 first confirms whether the project-level field is the authoritative list or only the union of source scopes, and the description states the rule. "Enabled for project X" means "an enabled source of X carries tag T" |
| A9 | Mirrors of an additive wire field: zod `wireQueryContextShape` (`tool-registrations.ts:53-79, 405-416`), `WireQueryContext`, `buildQueryContext` (`query-context.ts:47-63, 134`), `WireSearchOutput`/item map (`search-tool.ts:52-89, 159-189`), and the knowhow-axi renderer, which **drops unknown keys** (`knowhow-axi/src/app/search-command.ts:57-115`). TOON is generic (`tool-registrations.ts:205-222`) | Every new wire field needs a renderer edit in knowhow-axi and a key-pin test. TOON needs none |
| A10 | The injection tripwire (`injectionLike`, `foldForInjection`, 9 closed pattern ids: `override-instructions`, `system-prompt`, `role-reassignment`, `chat-template-marker`, `role-prefix`, `concealment`, `exfiltration`, `download-and-run`, `encoded-payload`; an existing 20,000-char cap) and the invisible-character strip exist only in `conventions/` (`rules/injection.ts:15-46`, `normalise.ts:8,16`). `injectionLike` returns a boolean. `search/` cannot import `conventions/` (rules 7, 14) | Extract to a shared non-module leaf like `secret-shapes/`; add a `matchedIds()` variant; reuse the existing ids as `kinds`. A leaf is **not** in `module-graph.json` (that lists modules); wiring follows what `secret-shapes` needed (workspace, tsconfig, lint allowlist, image build) |
| A11 | Nothing on the read path inspects returned content for instruction-like text; `truncateContent` is a length cap only. Defences are tool-description wording, only for agent notes and the conventions profile (`search-tool.ts:162-171`, `tool-registrations.ts:386-390, 470`) | Read-time annotation is new. Descriptions stay advisory |
| A12 | The unverified-source marking is the pattern to copy: per-page lookup after rerank, never a `RankingPolicy` input, optional keys emitted only when set, one retry then degrade (`source-marking.ts:19-70`, `search.ts:216-221, 493`, `fetch-tool.ts:34-41`). Synthesis copies the mark into its sources (`synthesize-answer.ts:77, 156-165`). `related` edges have **no content field** (`spec-mcp-server.md`) | New annotations follow it, including the synthesis carry-through. The injection flag rides on `search` and `fetch` only (related has no content to scan) |
| A13 | No evidence/abstention field exists; the wire has only `results`, `next_cursor`, `has_more`; `score` is the final post-policy value (`search/src/app/dtos.ts:178`, `search-tool.ts:81-89`) | New additive field (Phase 4) |
| A14 | Dense `baseScore = 1 - cosine_distance` is monotone, not calibrated, and shifts with the embedder; under `INDEXING_HYBRID_RETRIEVAL` it is rank-based RRF in (0,1]; multi-query max-fusion is cosine-only (`index-query-filters.ts:223`, `reciprocal-rank-fusion.ts:56`, `candidate-fusion.ts:18-39`, `search.config.ts:85-139`). Reranker logits are used raw with fixed constants (`rerank-blend.ts:30-77`) | The classifier reads the **pre-policy dense cosine, dense mode only**, and reports `unknown` under hybrid or multi-query (INV-E3). `baseScore` is not on `ScoredResult`; Phase 4 carries it through (flagged) |
| A15 | `epistemicWeight` has one exact zero (question facts on a non-question query); out-of-window facts keep full weight (`ranking-policy.ts:213-268`) | Evidence must not read `final_score` and must check window membership against `asOf` (INV-E4) |
| A16 | **Two abstention thresholds already exist:** `SynthesizeAnswer` (`DEFAULT_MIN_ANSWER_SOURCES=2`, `DEFAULT_MIN_ANSWER_SCORE=0.3` on final score, wiki Ask only, `synthesize-answer.ts:45-53`) and `SEARCH_LOW_SCORE_FLOOR` (final score, logs and a counter only, unset by default, `main.ts:3080-3110`, `search.config.ts:85-97`) | The evidence signal is a third, on a different scale (pre-policy cosine). Phase 0 documents all three side by side and Q11 asks whether to align them later. This plan leaves the other two untouched |
| A17 | The golden set has 117 queries in six categories and **no query with an empty relevant set** (`tools/fixtures/golden-set-queries.json`). Metrics are precision/recall/MRR/nDCG (`retrieval-metrics.ts:59-114`). `tools/golden-set-search-eval.ts` still keeps local copies of `precisionAt10` and `reciprocalRank`; `tools/eval-support.ts` holds shared harness helpers | Phase 4a adds an unanswerable slice, imports metrics from `@knowhow/search`, reads `eval-support.ts` first, and **excludes the new category from every existing metric and CI gate** (INV-E1) |
| A18 | Layer 4 entity extraction is one serial LLM call per chunk, for every non-code source by default (`ingest-pipeline.ts:464-520`, `spec-indexing.md` ~1382-1430). Code in a supported language already skips the LLM through a hard-coded branch, `buildStaticEntityExtractionWrite` (`ingest-pipeline.ts:~576`, not exported), which already uses `derivePropositionFactContext` | The deterministic path for code exists as a branch, not a port |
| A19 | The graph is `indexing → enrichment` and `indexing → code-analysis` (`tools/module-graph.json`). An `enrichment → indexing` or `code-analysis → indexing` edge would be a cycle, and `topologicallySortModules` throws on cycles | **Every `EntityExtractor` adapter lives in `indexing/adapters`** (or the composition root). No new graph edge (INV-G6) |
| A20 | The only cost figures (about 52.3k Layer 4 calls, 8.7M tokens on 2026-09-05) are in a deleted plan (`git show a8de954^:docs/plans/plan-improve-code-indexing.md`). `llm_usage_log` groups by `call_site` (`llm-usage/src/domain/call-site.ts:38,57`) | Phase 6a re-measures; the old figures are not used (INV-G1) |
| A21 | Known-entity reads exist: `IndexQuery.listEntities` (`indexing/src/domain/ports.ts:704`, paged, unranked). No name/alias matcher or cache exists | The deterministic extractor needs an indexing-owned `KnownEntityLookup` and a per-tenant bulk-loaded matcher with invalidation, measured before it ships (a per-chunk lookup would be an N+1) |
| A22 | **Re-ingest and delete never retract entities or links**; `links` has no `document_id`; `entity_documents` is additive per (entity, document) (`reindex-document.ts:127-133`, `age-graph-store.ts:205,388`, migrations `0009`, `0024`) | A pre-existing defect. **Out of this plan** (review pass 1: not asked for, destructive, needs a backfill design). Tracked as a follow-up plan with the review's requirements (Out of scope) |
| A23 | Confluence page metadata has only `spaceKey` and `versionNumber`: no parent id, ancestors or links (`confluence/src/domain/map-page.ts:57-60`) | A Confluence structure graph is blocked on a connector change (Out of scope) |
| A24 | Flag forms: opt-in `=== "true"`, default-on `enabledUnlessLiterallyFalse`, numbers `parseOptionalNumber` (`search.config.ts:155-184`, `parse-boolean.ts:19`). Metrics go through an injected interface wired in `apps/server` (`NotesMetrics`, `projects-runtime-metrics.ts:11-25`). `projects` exists only behind `PROJECTS_ENABLED` | New flags and counters follow these forms. Metrics are never created inside `search/` or `indexing/` |
| A25 | No alerting convention was found in the repo for existing counters (recon and the observability review) | Phases add counters and logs only; no alert rules. The spec amendment states this explicitly |

Flagged sequencing calls (the implementer may revisit, none changes architecture):

- S1. **Phases 1-5 edit the same files** (`search/src/app/search.ts` near line 493, `search/src/app/dtos.ts`,
  `mcp-server/src/app/search-tool.ts`, `tool-registrations.ts`, `knowhow-axi/src/app/search-command.ts`,
  `spec-mcp-server.md`). They run **strictly in order, never in parallel**. Annotators are **independent
  functions called in order** from `executeUnobserved`, each with its own flag and injected dependency, not a
  shared facade that accumulates methods (rule 14 red flag).
- S2. Wire fields are additive and appear **only when their feature applies** (scope fields only when
  `query_context.scopes` was sent; evidence only when exposed; the injection flag only when set). Output for a
  caller who uses none of it is byte-identical, following the unverified-marking precedent.
- S3. Every phase merges to `main` safely: new behaviour is opt-in per request or behind a flag.
- S4. Migration indices are **not fixed here**. The implementer reads the current highest index in `identity/`
  at build time (only Phase 7 migrates).
- S5. The new leaf is named `injection-shapes` (the implementer's call; the carve-out note is required either way).
- S6. Admin-set trust tier 1 on an untrusted webhook feed (the check is only "in {1,2,3}", `deliver-push-events.ts:280-322`) is out of scope here and
  not documented by this plan (review pass 1: unrelated to the asked work).
- S7. Phases 6 and 7 are independent of each other after Phase 5; the owner can cut or reorder them without
  affecting Phases 1-5.
- S8. Order of change across repos and clients: **server first**, then the knowhow-axi release, then the skill
  text, so a new client never meets a server without the feature (a `--project`-style failure is a clear error,
  never a silent unscoped search).

## Scope

**In scope**

- **Project scoping:** per-hit `scope_match` and top-level `in_scope_count` on `knowhow_search`; opt-in strict
  `scope_mode` on `knowhow_search` that fails closed; a `knowhow://projects` resource; tool-description guidance
  to pass a project scope and to read `in_scope_count`; a credential-default scope set on `api_key` credentials
  through `Principal.scopes` (Phase 7).
- **Evidence signal:** an `evidence` object on `knowhow_search` (level and reasons), behind one mode setting,
  preceded by an eval slice and observe-only operation.
- **Injection defense:** the shared detector leaf, a read-time boolean `injection_suspected` on `search` and
  `fetch` hits and on synthesis sources, and description wording that all returned content is data.
- **Graph indexing cost:** re-measurement and a labelled sample (go/no-go); only on a pass, an indexing-owned
  `EntityExtractor` port, a deterministic adapter, and per-container selection.
- **The invariants register** and a **`/code-review high` phase**.

**Out of scope** (named, with where it is tracked)

- **Making `project` a required wire parameter.** Rejected (Q2): breaks existing clients, removes the deliberate
  cross-project use case, and scope tags are not an access boundary. Phase 7 delivers the intent without it.
- **Strict scoping of `knowhow_fetch` and `knowhow_related`.** A `fetch` ref is an explicit citation and is never
  filtered; `related` is unfiltered, so strict mode is a **relevance aid, not an isolation boundary** (Q3, and
  the Security review says so).
- **The knowhow-axi `--project` flag, and an admin UI project picker for default scopes.** Not asked for; the
  server surface is complete without them. Tracked in `research-rag-gaps-2026-12.md`.
- **Graph retraction on re-ingest and delete** (a new `link_documents` table, destructive deletes). A separate
  plan must cover, per this review: a backfill or "legacy links are never retracted until re-ingested" rule,
  cross-tenant tests that filter by `tenant_id` inside the Cypher itself, a concurrency rule for delete racing
  re-ingest, a dry-run mode, an audit log of retracted refs, and a recorded recovery path (re-extract).
- **A persisted write-time injection flag on `documents`.** Cut: the read-time annotation covers every document,
  and a second source of truth adds a migration and a reconciliation rule for little gain. Revisit only if
  Phase 5's measured cost or false-positive data justify it.
- **Injection flags on `related` results** (edges have no content to scan), **per-kind wire fields** (kinds are
  logged, not returned), **cross-document consistency defenses (BiRD-style)** (no per-tenant baseline, cost
  unmeasured), and **dropping or demoting suspected content** (Q5).
- **Blocking trust tier 1 on webhook containers.** A product decision.
- **A Confluence page-tree or link graph** (A23), **late interaction, quantization, Matryoshka, multimodal
  embeddings, server-side agentic loops** (decided or deferred in `research-rag-gaps-2026-12.md`), and
  **consolidating the three abstention thresholds** (Q11).

## Requirements traceability

| ID | Requirement | Phase |
|---|---|---|
| R1 | With `query_context.scopes` sent, each search hit carries `scope_match` and the result carries `in_scope_count` | 1 |
| R2 | `scope_match` counts a `group:` tag only when the caller holds it; ranking weights are unchanged | 1 |
| R3 | Opt-in `scope_mode: "strict"` excludes non-matching hits before `LIMIT`, with correct `has_more` and cursors, and fails closed | 2 |
| R4 | `knowhow://projects` lists each project's name and scope tags, tenant-scoped and access-gated, with an explicit unavailable state | 3 |
| R5 | Tool descriptions direct callers to pass a project scope and to say "not indexed for this project" when `in_scope_count` is 0 | 3 |
| R6 | A credential can carry a default scope set that flows into `Principal.scopes` and the query context | 7 |
| R7 | `knowhow_search` returns `evidence {level, reasons}` when exposed, never thresholding `final_score` | 4 |
| R8 | An unanswerable eval slice and abstention metrics exist before `evidence` is wire-visible | 4 |
| R9 | The injection detector is a shared leaf; `conventions/` consumes it with unchanged behaviour | 5 |
| R10 | Search and fetch hits and synthesis sources carry `injection_suspected` when the detector fires, annotation only | 5 |
| R11 | Tool descriptions state that all returned content is untrusted data | 5 |
| R12 | Layer 4 cost is re-measured from `llm_usage_log` and a labelled entity/link sample exists, with a pre-registered gate | 6 |
| R13 | On a passing gate: an indexing-owned `EntityExtractor` port, the LLM adapter, a deterministic adapter, per-container selection | 6 |
| R14 | The invariants register is complete and each invariant is pinned by a named test | all |
| R16 | Every core behaviour (B1-B10) is guarded by a lexlegis law that was first shown failing against its Break, and the coverage matrix has no uncovered invariant without a stated reason | all |
| R15 | `/code-review high` is run on the generated code and its findings are resolved or recorded | 8 |

## Invariants register

Every invariant is a statement a test can falsify; property-style tests (generated inputs) are named where the
input space is large. The phase that pins each one owns the test. Each phase's build record lists the `file::test name` for every invariant it pins; the Phase 8 audit runs those named tests and fails if one is missing or red.

**Scoping**

- **INV-S1 (additive).** For a request with no `query_context.scopes`, the search wire output (JSON, TOON,
  knowhow-axi rows) is byte-identical to the pre-change output. *Pinned by:* golden-output unit tests over a fixed
  result set plus a renderer key-pin test. The golden files are **captured from the pre-change code before Phase 1 begins** (a golden generated after the change passes trivially).
- **INV-S2 (ranking untouched).** `RankingPolicy.score` and result order are identical before and after Phase 1.
  *Pinned by:* a snapshot of `RankingPolicy` output over fixed fixtures **captured before the refactor** (the old path no longer exists afterwards); `DEFAULT_RANKING_WEIGHTS` is unchanged.
- **INV-S3 (total and deterministic).** `scopeMatch` maps every `(hitScopes, callerScopes)` pair to exactly one of
  `project | group | global | note | other` with precedence note-handling first (as `scopeWeight` does), then
  project > group > global > other. A fact with empty tags is `global`; a hit with no fact context (summaries, communities) is
  `other` when the caller sent scopes (round 3). *Pinned by:* a property test over generated tag sets (summaries included in the
  oracle) and table tests for empty hit scopes, empty caller scopes, mixed tags and same-repo vs other-repo `note:` tags.
- **INV-S4 (group requires overlap).** A hit scoped only to `group:g` is `group` iff the caller holds `group:g`,
  otherwise `other`. *Pinned by:* a table test (the case `scopeWeight` gets wrong today, A1).
- **INV-S5 (strict is a pre-LIMIT hard filter on every path).** In strict mode no returned hit is `other`, and
  `has_more` is true iff more qualifying hits exist beyond the page, on the dense, hybrid, multi-query and
  NULL-scopes paths. *Pinned by:* a predicate-builder unit test per path and an integration test on the isolated
  test DB seeding more qualifying hits than the overfetch pool.
- **INV-S6 (cursor binds the filter).** A cursor minted under one `(scope_mode, scopes)` is rejected under
  another, including after the cursor payload is edited; a non-strict cursor is byte-identical to the pre-change
  cursor; the filter-hash input is size-bounded. *Pinned by:* unit tests on `computeFilterHash` and cursor decode.
- **INV-S7 (tenant, access and disclosure).** `tenant_id` and `access_level` are never read from the wire.
  `knowhow://projects` returns only the caller's tenant's projects, only at or above the configured access
  level, and exposes only name, enabled state and scope tags (no containers, credentials or secret-presence
  fields). *Pinned by:* hostile-payload unit tests, a field-allowlist test on the DTO, and a two-tenant
  integration test.
- **INV-S8 (explicit replaces default).** An explicit `query_context.scopes` replaces a credential default (the
  existing `??`, `query-context.ts:134`); defaults are never merged. *Pinned by:* `buildQueryContext` unit tests.
- **INV-S9 (defaults never affect authorization).** Two principals with the same `access_level` and different
  `Principal.scopes` get the **same candidate set** in non-strict mode (only order and annotations differ), and
  nothing outside `buildQueryContext` reads `Principal.scopes`. *Pinned by:* the candidate-set equivalence test (the
  behaviour is the pin; a source-grep test would pin the implementation, rule-testing rule 2).
- **INV-S10 (tags are never content-derived).** No ingest path (webhook push, agent notes, connectors) derives a
  document's scopes from document or payload content, and none can mint `global` for an untrusted source.
  *Pinned by:* one test per path (webhook push, agent notes, `connectors.config` manifest) asserting a hostile
  payload cannot set `global` or a foreign `project:` tag.
- **INV-S11 (strict fails closed).** A strict request that cannot be honoured (feature switch off, invalid scope
  set) returns `INVALID_ARGUMENT`, never an unscoped result. *Pinned by:* unit tests on the flag-off and
  invalid-input paths.

**Evidence**

- **INV-E1 (measured before exposed).** `evidence` is not wire-visible until the unanswerable slice and abstention
  metrics exist and a recorded run shows the floor's answerable-recall and abstain-rate; the new category is
  excluded from every existing metric and CI gate. *Pinned by:* a config-load test (mode `expose` with the floor unset logs an error and
  runs as `observe`, never failing startup), a check that the slice has at least 20 empty-relevant queries, and an eval-driver test that
  existing per-category averages ignore `unanswerable`.
- **INV-E2 (pure, no I/O).** The classifier is a pure function; equal inputs give equal outputs. *Pinned by:* unit
  tests plus a check that the file imports no adapter.
- **INV-E3 (no cross-scale thresholds).** The classifier returns `level: "unknown"` under hybrid retrieval or
  multi-query and never compares a threshold against a non-cosine score. *Pinned by:* tables over the four mode
  combinations and the startup log check.
- **INV-E4 (not on final score).** The classifier reads pre-policy dense similarity and window membership, never
  `final_score`. *Pinned by:* a test where a hit's final score is driven to 0 by epistemic status and the level is
  unchanged.
- **INV-E5 (first page only).** `evidence` is computed on page 1 and absent on continuation pages. *Pinned by:*
  unit tests with and without a cursor.
- **INV-E6 (never changes results).** Any evidence mode changes no `results`, order, `next_cursor` or `has_more`.
  *Pinned by:* a differential test across the three modes.

**Injection**

- **INV-I1 (annotate only).** `injection_suspected` is never an input to ranking, filtering, dedup or the cursor.
  *Pinned by:* a differential test (flag on/off, content with and without payloads) and an import check that
  `ranking-policy.ts` does not reference the detector.
- **INV-I2 (conventions unchanged).** After the extraction, `conventions/` rule harvest and the accounts DTO give
  identical output on the existing fixtures. *Pinned by:* the existing conventions tests run unmodified plus an
  old-vs-new fixture-equivalence test.
- **INV-I3 (bounded cost).** The detector is linear with a per-hit input cap (the existing 20,000 characters), so a
  request scans at most cap times the page limit; there is no separate request budget to exhaust, so a large benign
  hit cannot make later hits go unscanned. `fetch` scans in cap-sized windows up to a stated maximum of 100,000
  characters. *Pinned by:* a structural test that no pattern in `INJECTION_PATTERNS` has a nested unbounded
  quantifier, a test that scanned characters never exceed cap times the page limit on a full page of maximum-size
  hits and on a hostile 10 MB string, a `fetch` test beyond the scan maximum, and a completion test with no
  wall-clock threshold (rule-testing rule 6).
- **INV-I4 (marks survive, fencing is not relaxed).** A flagged hit stays flagged through TOON, `structuredContent`,
  knowhow-axi rendering, `fetch` and synthesis sources, and synthesis fences unflagged hits exactly as before.
  *Pinned by:* one test per surface plus a synthesis test that unflagged content is fenced identically.
- **INV-I5 (absent when clean).** A hit with no detection has no `injection_suspected` key (not `false`).
  *Pinned by:* the INV-S1-style golden-output test.
- **INV-I6 (no safety claim).** No field, description or log says unflagged content is safe; descriptions say the
  flag is advisory. *Pinned by:* a snapshot test on the three tool descriptions (the claim is scoped to descriptions; fields cannot be string-matched).

**Graph**

- **INV-G1 (measure first).** No default changes until Phase 6a's recorded re-measurement and gate result exist.
  *Pinned by:* the checked-in gate artifact (a process control, reviewed in the PR) and, as the only automated pin, a test that
  the default policy table is unchanged.
- **INV-G2 (labelled comparison).** Both extractors are scored on the same labelled sample by the same scorer.
  *Pinned by:* a scorer unit test on a tiny fixture and a fixture-hash check.
- **INV-G3 (deterministic).** The deterministic adapter returns identical output, in stable order, for identical
  input and an identical known-entity set. *Pinned by:* property tests: repeated runs are equal; a permuted dictionary load order gives equal output; adding unrelated chunks leaves each chunk's output unchanged.
- **INV-G4 (idempotent write).** Applying the same `EntityExtractionWrite` twice leaves the graph unchanged.
  *Pinned by:* an integration test on the real store.
- **INV-G5 (default behaviour unchanged).** With the new flag off, `shouldExtractEntities` and the code static path
  (left as a hard-coded branch, not moved) behave as today. *Pinned by:* the existing ingest-pipeline tests, whose
  expectations are unchanged (call sites are updated for the new port argument).
- **INV-G6 (port ownership, no cycle).** `EntityExtractor` is declared in `indexing/domain`; every adapter lives in
  `indexing/adapters` (or the composition root); no edge is added to `tools/module-graph.json`. *Pinned by:* the
  boundary lint and a topological-sort test over the unchanged graph.
- **INV-G7 (links inherit the source's trust).** Every link the deterministic adapter writes carries the source
  document's trust tier and sensitivity, never the named entity's. *Pinned by:* a negative unit test (a hostile
  document naming a high-trust or restricted known entity) and the port conformance suite, which defines the trust-inheritance case for every adapter.
- **INV-G8 (a hostile dictionary is bounded).** Entity names containing regex metacharacters match literally, and
  work is bounded by caps on dictionary size, a minimum name length and links per chunk. *Pinned by:* a unit test
  with metacharacter names and a counted-operations test with a maximum-size dictionary (no wall clock).

**Cross-cutting**

- **INV-O1 (degrade, never fail, never silently).** A dependency failure inside an annotator (projects store,
  detector, evidence inputs) leaves the search successful with that annotation absent **and** increments
  `search_annotation_degraded_total{annotation}` plus one warn log per annotator per request. *Pinned by:* one test per annotator
  that a thrown error yields a successful search, the counter, and no annotation.
- **INV-X1 (boundaries).** No deep import; `mcp-server` still imports only `search` and `identity`. *Pinned by:*
  `tools/boundary-lint-rules.cjs` in CI.
- **INV-X2 (bounded labels).** Every new metric label has a closed value set, listed in the spec amendment.
  *Pinned by:* a unit test per label source.
- **INV-X3 (kill switches).** Each flag off restores pre-change behaviour exactly for all future requests (a
  fail-closed strict request excepted, INV-S11). *Pinned by:* the differential tests above run with each flag off.

## Laws (lexlegis guardrails)

[lexlegis](../../laws/) laws are stateful property tests (`laws/*.test.ts`, DB-backed ones in `laws/db/`, run by
`just test-laws` on the dedicated `knowhow_test` database). Each law generates random action
sequences against the **real** use cases with fakes only at ports (rule-testing rule 4) and checks an invariant after
every step. They bound the behaviours below: **where an implementation and a law disagree, the implementation is
wrong, and changing or dropping a law is a change to the spec** (the `spec-notion-connector.md` precedent). Laws add to
the unit tests and do not replace them; they sit beside the pyramid and are not counted as E2E. Three rules from the
library and the repo apply to every law here:

- **A pass is not proof.** Each law is first written and **shown failing against its named Break** (a deliberately
  broken implementation, the `spec-notion-connector.md` practice), then made to pass. A law that tests nothing fails
  by itself in lexlegis; a law that cannot fail its Break is not accepted.
- **A person approves each law change** (lexlegis `law-protection`). Extending an existing law (LX1) is a law change.
- **Reports can show inputs.** Laws use test data only, never real tenant data.

Each law file opens with a header comment listing the spec sections it guards and an `Invariants:` line, as the
existing laws do, so the Phase 8 audit can map invariants to laws.

### Core behaviours

| # | Core behaviour | What must always hold (in one line) |
|---|---|---|
| B1 | Scope annotation | Each hit says how it relates to the caller's scope, and the annotation never changes what is returned or in what order |
| B2 | Strict scoping | When asked, only in-scope hits come back; paging stays correct; a request that cannot be honoured fails closed |
| B3 | Project catalog | Callers learn which projects and tags exist without crossing tenants or access levels, and never mistake "unavailable" or "truncated" for "empty" |
| B4 | Credential default scope | A key's default applies only when the request names none, and never changes what a caller may see |
| B5 | Evidence signal | A level from pre-policy relevance only, first page only, never changing results, `unknown` where the scales are not comparable |
| B6 | Injection annotation | Instruction-like content is marked, never altered, ranked or hidden, at bounded cost, on every surface it reaches |
| B7 | Annotation degradation | A failing annotation disappears and is counted; the search and every other annotation are unaffected |
| B8 | Deterministic graph extraction | Grounded in the text, deterministic, inherits the source's trust, bounded against hostile dictionaries, idempotent, off by default |
| B9 | Scope integrity at write | No untrusted ingest path can choose or widen a document's scopes from content |
| B10 | Wire and switch equivalence | JSON, TOON and knowhow-axi carry the same fields, and every switch off equals the pre-change pipeline |

### The laws

New laws (13, LS6 added by the 2026-12-25 audit) and one extension. "Model" names what is real; everything not named is a fake at a port.

| Law | File | Model | Actions | Checks | Break (must fail it) | Phase |
|---|---|---|---|---|---|---|
| **LS1 scope annotation** (B1) | `laws/scope-annotation.test.ts` | Real `Search`, `RankingPolicy`, the scope annotator; fake `IndexQuery`, `Embedder` | Set caller scopes (random `project:`, `group:`, `global`, `note:` mixes, or none); seed a hit with random tags (including none); search; follow the cursor; clear scopes | `scope_match` equals an independent oracle (S3, S4); `in_scope_count` equals the non-`other` hits on the page; no scope field when no scopes were sent (S1); results, order and cursor equal the annotator-less pipeline (S2) | `group` matches any `group:` tag (today's `scopeWeight` behaviour) | 1 |
| **LS2 strict scope** (B2) | `laws/db/strict-scope.test.ts` | Real `Search` and real `PgIndexQuery` on the test DB inside the lexlegis pg transaction; fake `Embedder`, `Reranker` | Ingest documents (random tags: project, group, global, note, untagged; one of two tenants); set caller scopes and `limit`; pick the path (dense, hybrid, multi-query where compatible); search strict; follow cursors to the end; change scopes or mode between pages; edit a cursor; flip the feature switch | No `other` hit and no other-tenant hit (S5, S7); paging to the end returns exactly the qualifying set, each once, with `has_more` correct beyond the overfetch pool (S5); a cursor under changed scopes or mode, or an edited cursor, is rejected (S6); strict with empty scopes or the switch off is `INVALID_ARGUMENT`, never an unscoped result (S11) | Apply the predicate after `LIMIT` | 2 |
| **LS3 project catalog** (B3) | `laws/db/projects-catalog.test.ts` | Real projects store, `ProjectAdmin`, the catalog adapter and the resource handler; fake clock | Create, rename, disable and delete projects (random tags, sources with seeded fake credentials) in two tenants; exceed the cap; toggle `PROJECTS_ENABLED`; inject a store error and a hang; read as random principals (tenant, access level) | Own tenant only, below the minimum level denied (S7); every field is in the allowlist and no seeded credential or secret-presence value appears; disabled or failing gives `unavailable`, never an empty `ok`; over the cap sets `truncated`; the tag set follows the A8 rule | Return source containers and `sourceIdsWithSecret` | 3 |
| **LS4 credential default** (B4) | `laws/db/credential-default-scopes.test.ts` | Real identity issuer and api-key resolver, `buildQueryContext`, the accounts issue use case with CASL roles; fake `IndexQuery` that records each request | Issue a key (admin or member issuer, with or without a default); toggle the resolver switch; search with explicit scopes, `[]`, none, or strict; edit project tags | Effective scopes are explicit, else the default, never merged (S8); switch off behaves as no default (X3); two keys differing only in default send the same candidate request apart from ranking scopes in non-strict mode (S9); a member cannot set a default; strict with empty effective scopes is rejected (S11) | Merge the default into explicit scopes | 7 |
| **LS5 untrusted scope minting** (B9) | `laws/untrusted-scope-minting.test.ts` | Real webhook push ingest, agent-notes ingest and the manifest loader through `laws/support/push-inbox-harness.ts` and `agent-notes-world.ts`; fake document store | Push events and notes with hostile payloads (scopes in the body or metadata, `global`, `project:other`, `group:*`); vary container config; deliver | Stored scopes are within the container's configured scopes (or the single `note:` scope for notes); never `global` or a foreign `project:` from content (S10) | Honour a `scopes` field in the payload | 2 |
| **LS6 scope_mode confinement** (B2) | `laws/db/scope-mode-fetch-related.test.ts` | Real `buildQueryContext` and the `knowhow_search`, `knowhow_fetch` and `knowhow_related` handlers; fake ports that record the `QueryContext` they receive | Call each tool with random `query_context` (valid and invalid `scope_mode`, scopes, none) | `scope_mode` reaches only the search port (S11, `forSearch`); fetch and related never receive it and never fail on it; their results do not change with it | Validate or carry `scope_mode` in `forSearch = false` | 2 |
| **LE1 evidence signal** (B5) | `laws/evidence-signal.test.ts` | Real `Search`, the classifier, `RankingPolicy`; fake `IndexQuery`, `Embedder` | Set mode (`off`, `observe`, `expose`) and floor; set the retrieval mode (dense, hybrid, multi-query); build a corpus with random base scores and fact contexts (epistemic status, windows, scopes); page by cursor; change scopes | `unknown` under hybrid or multi-query (E3); level unchanged when only fact contexts change, so it never reads `final_score` (E4); absent on page 2 and later (E5); results, order, cursor and `has_more` identical across modes (E6); absent unless `expose` (E1); raising the top base score never lowers the level; no results gives `none`; equal inputs give equal output (E2) | Threshold on `final_score` | 4 |
| **LI1 injection annotation** (B6) | `laws/injection-annotation.test.ts` | Real `handleSearchTool`, `handleFetchTool`, `SynthesizeAnswer`, the TOON encoder and the knowhow-axi renderer; fake ports | Seed content from the pattern fixtures (each closed id), invisible-character and homoglyph mutations, benign look-alikes, payloads placed before and after 20,000 and 100,000 characters; search, fetch and synthesize; toggle the annotation switch | Flagged iff the detector oracle says so on the content actually returned; results, order and cursor identical on and off (I1); the flag survives JSON, decoded TOON, axi and synthesis, and unflagged hits are fenced identically (I4); the key is absent when clean (I5); scanned characters never exceed cap times the page limit (I3) | Let the flag change rank, or scan only the first 100 characters | 5 |
| **LI2 detector totality** (B6) | `laws/injection-detector.test.ts` | The real `injection-shapes` leaf; no fakes | Build strings from random fragments (payloads, zero-width and bidi characters, lone surrogates, 10 MB padding, nested-quantifier bait), repeat normalisation, detect | Never throws, always terminates, scans at most the cap (I3); deterministic; inserting invisible characters inside a payload does not clear the flag | A pattern with a nested unbounded quantifier | 5 |
| **LO1 annotator degradation** (B7) | `laws/annotator-degradation.test.ts` | Real `Search` with every annotator; fake counters; ports that throw on a schedule | Choose per call which annotator dependency fails (scope, evidence input, detector); search and page | The search succeeds with results, order and cursor equal to a no-failure run (O1); the failed annotation is absent and the others present; `search_annotation_degraded_total` rises exactly once per failed annotator per request and never otherwise | Let an annotator's throw propagate | 1, extended in 4 and 5 |
| **LG1 deterministic extraction** (B8) | `laws/deterministic-extraction.test.ts` | The real deterministic adapter; fake `KnownEntityLookup` | Add documents (markdown with headings, links, mentions, regex-metacharacter names, stoplist names); add known entities including hostile ones; permute dictionary order; change a document's sensitivity and trust | Stable output under dictionary permutation (G3); every link carries the document's trust and sensitivity, never the entity's (G7); counted operations stay under the bound and metacharacter names match literally (G8); every emitted entity or link is grounded in the text; only closed relationship types | Copy the entity's sensitivity, or build a regex from names | 6 |
| **LG2 graph write** (B8) | `laws/db/graph-write.test.ts` | Real ingest pipeline and real `GraphStore` on the test DB; fake `Enricher`; both adapters | Ingest and re-ingest random documents under random container policies; toggle `INDEXING_DETERMINISTIC_ENTITIES_ENABLED`; fail `KnownEntityLookup` | Applying the same write twice leaves the graph unchanged (G4); switch off gives the LLM or static path and a graph equal to the pre-change pipeline (G5); a lookup failure still indexes the document, structure only; entity and link counts never fall (documents today's merge-only behaviour, which the retraction follow-up plan amends) | Delete graph rows on re-ingest | 6 |
| **LX1 wire equivalence** (B10) | extends `laws/mcp-wire-equivalence.test.ts`, with `laws/agent-notes-marking-wire-equivalence.test.ts` | As the existing law | Add `scope_match`, `in_scope_count`, `evidence` and `injection_suspected` to its item generator | TOON decodes to the JSON data and the axi row keeps every new key (S1, I4); `has_more` unchanged | Drop a key in the axi renderer | each wire phase |
| **LX2 switches off** (B10) | `laws/annotation-flags-off.test.ts` | Real `Search`; every switch off versus the annotator-less pipeline | Random queries, pages and scope sets | Byte-identical output and interchangeable cursors (S1, X3) | Leave `scope_match` on when the switch is off | 1, extended in 4 and 5 |

**Existing-law change needing owner approval.** The Phase 1 build changed fixture values in `laws/mcp-wire-equivalence.test.ts`
(`trustTier` `'reviewed'` to `2`, `epistemicStatus` `'asserted'` to `'stated'`) because the axi renderer rejects the old values. Per
`law-protection` a person approves each law change; this one is **pending the owner's approval** and is listed in the PR description.

### Existing laws that must stay green

`ranking-monotonicity` (S2, and E4's premise that ranking multipliers are unchanged), `search-keyset-pagination`
(default cursors byte-identical, S6), `mcp-wire-equivalence` and `agent-notes-marking-wire-equivalence` (extended by
LX1), `access-level-filtering` and `tenant-isolation-read-surface` (strict mode and the resource must not widen
access), `reingest-idempotence` and `delete-propagation` (graph writes), `identity-credential-revocation`,
`laws/db/api-key-isolation` and `laws/db/machine-credentials` (Phase 7), the `agent-notes-*` laws (S10's inputs) and
`conventions-rules-harvest` (the injection extraction, I2). The Phase 8 verification run executes all of them.

### Coverage matrix

Every invariant has a law, or a stated reason why a law is the wrong tool. An invariant with neither is a defect.

| Invariant | Law(s) | If no law, why |
|---|---|---|
| S1 | LS1, LX1, LX2 | |
| S2 | LS1 (and existing `ranking-monotonicity`) | |
| S3, S4 | LS1 | |
| S5 | LS2 | |
| S6 | LS2 (and existing `search-keyset-pagination`) | The filter-hash size bound (20 x 100) is **unit-only** (`strict-scope.test.ts`): a bound on input size, no state to explore |
| S7 | LS2, LS3 | |
| S8, S9 | LS4 | |
| S10 | LS5 | |
| S11 | LS2, LS4, LS6 (`scope_mode` never narrows fetch or related) | |
| E1 | LE1 (wire absence) | The config downgrade and the slice size are a config unit test and a CI check |
| E2 | LE1 | |
| E3, E4, E5, E6 | LE1 | |
| I1 | LI1 | |
| I2 | existing `conventions-rules-harvest` | **Unit-only** (no new law). Equivalence with the pre-extraction code is a fixture comparison, not a sequence |
| I3 | LI1, LI2 | |
| I4, I5 | LI1, LX1 | |
| I6 | none | **Unit-only.** A snapshot of three description strings; no state to explore (`tool-registrations.test.ts`) |
| G1 | none | A process control (the checked-in gate artifact) |
| G2 | none | A scorer on a fixed fixture; unit test |
| G3, G7, G8 | LG1 (dormant: built only if the 6a gate passes; 6a NOT RUN) | |
| G4, G5 | LG2 (dormant: built only if the 6a gate passes; 6a NOT RUN) | |
| G6 | none | The boundary lint and a topological-sort test over a static graph |
| O1 | LO1 | |
| X1 | none | The boundary lint |
| X2 | none | **Unit-only.** A closed-set check per label source; unit test (`apps/server/src/search-observability.test.ts`, with a wiring guard on `main.ts`) |
| X3 | LX2, LS4, LG2 | |

LG1 and LG2 are **dormant**: they are written and run only if the Phase 6a gate passes (6a NOT RUN as of 2026-12-25), so G3-G8 have no law yet by design, not by omission.

Requirements map as: R1-R2 to LS1; R3 to LS2; R4 to LS3; R6 to LS4; R7 to LE1; R10 to LI1 and LI2; R13 to LG1 and
LG2; R5, R8, R9, R11 and R12 to unit tests, the eval run or process records (descriptions, eval slice, extraction
equivalence, wording, the 6a gate). The matrix is checked in Phase 8 (step 7).


## Phase 0 - Decisions, amendments and baselines (docs and read-only measurement; no source)

**Why first:** Q1-Q11 are open and the spec forbids building ahead of its amendments. The scoped fix and the graph
gate both need numbers that do not exist yet.

- Owner answers Q1-Q11 (or accepts the recommended defaults, as for `plan-agent-notes.md`). Record the answers in
  "Open questions" with a date.
- Amend **only what a phase changes**, each with a dated "Amended 2026-12-xx (plan-rag-gaps-2026-12.md)" note:
  `spec-search.md` (scope annotation, strict mode, the cursor-hash change and the "scopes are ranking-only"
  statement narrowed to "unless `scope_mode` is strict", evidence, the three abstention thresholds side by side
  per A16, the read-time injection annotation, the Pagination section's cursor binding and that turning the
  feature switch off invalidates outstanding strict cursors); `spec-fact-context.md` (decision-log entry:
  `scope_match` is a derived annotation, the group-overlap predicate, the `note` value);
  `spec-mcp-server.md` ("Shared shapes": `scope_mode`, `scope_match`, `in_scope_count`, `evidence`,
  `injection_suspected`, the `knowhow://projects` resource with its unavailable state and field allowlist,
  description wording, metric label sets, "no alerting convention", A25); `spec-axi.md` (renderer rows);
  `spec-identity.md` (`Principal.scopes` population and its doc comment, Phase 7); `spec-indexing.md` (the `EntityExtractor` port,
  **only if** the Phase 6a gate passes; otherwise a decision-log entry recording the no-go).
- Add the `injection-shapes` carve-out to `CLAUDE.md`'s package list and `spec-modules.md`, where the other non-module leaves are listed (`architecture.md`'s exceptions cover only rule 11; S5).
- **Baselines (read-only):** (a) the `layer4_entity_extraction` cost from `llm_usage_log` grouped by `call_site`,
  saved under `docs/research/`; (b) the live dense top-1 cosine distribution for answerable golden queries, after
  reading `tools/golden-set-search-eval.ts` and `tools/eval-support.ts` fully (the recon only grepped them);
  (c) the next free `identity/` migration index (S4); (d) the exact consumers of `golden-set-queries.json`
  (eval driver, baseline tolerance file, any CI gate) for INV-E1.
- Update `docs/documentation_index.md` for this plan.

**Tests:** none (docs and measurement). Doc consistency: every amended section above carries its dated note,
verified by grep.

**Observability & rollback:** none; docs revert with git.

**Invariants pinned:** none. Phase 0 writes the INV text into the specs as normative requirements.

**Acceptance:** Q1-Q11 have recorded answers; every amendment above is merged; the four baselines are saved; no
file under `packages/` or `apps/` changed.

**Build record (2026-12-25, Phase 0, working tree, not committed).**
- Built: Q1-Q11 recorded (Open questions). Dated amendment sections "Amended 2026-12-25 (`plan-rag-gaps-2026-12.md`...)" added to
  `spec-search.md` (plus decision-log row 20), `spec-fact-context.md`, `spec-mcp-server.md`, `spec-axi.md`, `spec-identity.md`,
  and `spec-indexing.md` (a status note only: the `EntityExtractor` port is adopted only if the 6a gate passes; no no-go
  entry yet because the gate has not run). `injection-shapes` carve-out added to `CLAUDE.md` and `spec-modules.md`.
  `docs/documentation_index.md` updated. Baselines in `docs/research/research-rag-gaps-baselines-2026-12-25.md`.
- Invariants pinned: none (docs). The amendment text is the normative statement of INV-S/E/I/O/X.
- Checked: grep shows one dated amendment in each of the six specs; `git status` shows no path under `packages/` or `apps/`.
- Baselines (a) and (b) were measured (read-only, dogfood DB), with limits: (a) the Layer 4 log ends 2026-09-05 and no
  non-code source is indexed now, so **Phase 6a calibration is still blocked on a corpus and a controlled ingest run**; (b)
  covers the answerable half on one harness tenant, so **the Phase 4a floor calibration still needs the unanswerable slice**.
  (c) next identity migration is `0006`; (d) consumers listed in the baselines doc.
- Deviations: A17 is partly false (the eval driver already imports its metrics from `@knowhow/search`; the remaining work is
  excluding `unanswerable` from `aggregateMetrics`, which averages every outcome), and `golden-set-baseline.json` does not
  exist so no `--gate` runs today. The plan's text is otherwise unchanged; Phase 4a should follow the baselines doc.

## Phase 1 - Scope annotation (`scope_match`, `in_scope_count`)

**Why first:** it fixes the original complaint ("not for this project but yes for other projects") with an
additive change, and introduces the independent-annotator call pattern later phases follow (S1).

- **First task:** capture the INV-S1 golden outputs and the INV-S2 ranking snapshot from the unchanged code and commit them before any other edit.
- `search/src/domain/scope-match.ts` (new, pure): `classifyScopes(scopes)` (the tag classifier A1 says does not
  exist, shared) and `scopeMatch(hitScopes, callerScopes)` with INV-S3/S4 semantics, including `note`. `scopeWeight`
  is **not** changed to use it (a separate cleanup); no weight changes (INV-S2).
- `search/src/app/annotate-scope.ts` (new): one **independent function** called after rerank in
  `executeUnobserved` (near `lookupSourceMarks`, ~493), setting `scopeMatch` per hit and `inScopeCount` over the
  **returned page** (Q4), only when `queryContext.scopes` is non-empty (S2). Wrapped so a throw degrades (INV-O1).
- `search/src/app/dtos.ts`: optional `scopeMatch` on the hit and optional `inScopeCount` on `SearchResult`.
- `mcp-server`: `search-tool.ts` maps `scope_match` / `in_scope_count` with the conditional-spread pattern used
  for `unverified` (`search-tool.ts:184`); wire types updated.
- `knowhow-axi/src/app/search-command.ts`: `renderSearchResult` and `renderSearchOutput` carry both fields;
  key-pin tests updated.
- Config: **one** switch, `SEARCH_SCOPE_FEATURES_ENABLED` (default on, `enabledUnlessLiterallyFalse`), covering the
  annotation here and strict mode in Phase 2.
- Counters through an injected interface wired in `apps/server`: `search_scope_annotation_total{outcome="all_in_scope|mixed|none_in_scope"}`
  and `search_annotation_degraded_total{annotation="scope|evidence|injection"}` (the second is shared by Phases 4
  and 5, with one warn log per annotator per request; no new rate-limit mechanism, the counter is the primary signal).

**Tests (pyramid):** unit-heavy: `classifyScopes` and `scopeMatch` tables and a property test, `annotate-scope`
with a fake `RankingContext`, a thrown-error degrade test (INV-O1), `search-tool` mapping, renderer tests,
golden-output tests for INV-S1 in JSON and TOON. One integration test: `Search` on the test DB over a seeded
two-project corpus, proving only the corpus wiring and the scope-column read (annotation values are unit-covered). No E2E (Phase 8).

**Observability & rollback:** counters above; `logger.info` on `none_in_scope` without query text. Rollback:
switch off; the fields vanish and output is byte-identical.

**Invariants pinned:** INV-S1, S2, S3, S4, O1, X2, X3.

**Acceptance:** scopes sent for project A against a corpus containing only project B documents return
`in_scope_count: 0` and every hit `scope_match: "other"`; with no scopes the output is byte-identical; the
differential ranking test passes.

**Build record (2026-12-25, Phase 1, working tree, not committed).**
- Built: `search/src/domain/scope-match.ts` (`classifyScopes`, `scopeMatch`), `search/src/app/annotate-scope.ts` (pure annotator),
  `Search.annotateScopes` called after the source-marking step with its own switch (`SearchDeps.scopeFeaturesEnabled`, hooks
  `onScopeAnnotation`, `onAnnotationDegraded`), `ScoredResult.scopeMatch`, `SearchResult.inScopeCount`; `mcp-server` `search-tool.ts`
  (`scope_match`, `in_scope_count`, conditional spread); knowhow-axi `search-command.ts` row and output keys;
  `SEARCH_SCOPE_FEATURES_ENABLED` (default on) in `apps/server` config and `buildSearchTuning` (so `wiki-admin-cli` gets it);
  counters `search_scope_annotation_total{outcome}` and `search_annotation_degraded_total{annotation}` in `main.ts`.
  `scopeWeight` and every weight are untouched.
- Choices: an untagged fact (a fact context with empty scopes) is `global` (never `other`, so it matches strict mode's qualifying set); a hit with **no fact context** (a summary or community) is `other` whenever scopes were sent, because strict mode excludes it and it must not count in `in_scope_count` or mask `none_in_scope` / weak evidence (round 3);
  an empty page emits `in_scope_count: 0` but no `search_scope_annotation_total` sample.
- INV-to-test map:
  - S1: `packages/mcp-server/src/app/search-scope-golden.test.ts::JSON` and `::TOON` (fixtures captured from the pre-change code in
    `packages/mcp-server/test-fixtures/search-no-scopes.{json,toon}`); `packages/mcp-server/src/app/search-scope-fields.test.ts::emits neither key when the result carries none...`; `packages/knowhow-axi/src/app/search-scope-keys.test.ts::emits neither key when the server sent none`; `packages/search/src/app/annotate-scope.test.ts::adds no key and no count when no scopes were sent (INV-S1)`; laws LS1, LX1, LX2.
  - S2: `packages/search/src/domain/ranking-scope-snapshot.test.ts::matches the pre-change snapshot...` and `::keeps DEFAULT_RANKING_WEIGHTS.scope` (snapshot in `packages/search/test-fixtures/`); `annotate-scope.test.ts::changes neither order nor scores nor cursor versus the switch off`; law LS1.
  - S3: `packages/search/src/domain/scope-match.test.ts::scopeMatch property (INV-S3)` (exhaustive subset pairs against an independent oracle) and the table; law LS1.
  - S4: `scope-match.test.ts::group NOT held (INV-S4)`; law LS1.
  - S8 (guard only, Phase 2 owns it): `packages/mcp-server/src/app/search-scope-fields.test.ts::buildQueryContext scopes (INV-S8)`.
  - O1: `annotate-scope.test.ts::succeeds with the annotation absent, counts it once and warns once` and `::does not count or fail when the metrics callback itself throws`; law LO1.
  - X2: the label values are closed TypeScript unions (`ScopeAnnotationOutcome`, `"scope"|"evidence"|"injection"`); `annotate-scope.test.ts::reports all_in_scope, none_in_scope...`.
  - X3: `apps/server/src/__tests__/search.config.test.ts::SEARCH_SCOPE_FEATURES_ENABLED is on by default...`, `annotate-scope.test.ts` switch-off case; law LX2.
  - Integration (one suite): `apps/server/src/__tests__/search-scope-annotation.integration.test.ts` on the isolated test DB.
- Laws (each first shown failing against its Break, then reverted and passing; replay seeds are for the Break run):
  LS1 `laws/scope-annotation.test.ts`, Break: `group` matches any `group:` tag, seed `176423830610155765`;
  LO1 `laws/annotator-degradation.test.ts`, Break: let the annotator's throw propagate, seed `6084610155243326171`;
  LX2 `laws/annotation-flags-off.test.ts`, Break: leave the annotation on when the switch is off, seed `6825693654188004421`;
  LX1 (extension of `laws/mcp-wire-equivalence.test.ts`), Break: drop `scope_match` in the axi renderer, seed `8410119094089968037`.
  Shared world: `laws/support/scope-search-world.ts`.
- Checked: `tsc -b` clean; `npm run lint:boundary` clean; root unit run 11707 passed, 1 failed (see deviation 3); full `lexlegis` run with
  `POSTGRES_DB=knowhow_test`: 78 laws passed, 0 failed; integration test passed.
- Deviations: (1) `laws/agent-notes-marking-wire-equivalence.test.ts` was not extended; the extended `mcp-wire-equivalence` law already
  covers both formats and the axi row for the scope keys. (2) The existing `mcp-wire-equivalence` fixture used `trustTier: "reviewed"` and
  `epistemicStatus: "asserted"`, which the axi renderer rejects; they were changed to `2` and `"stated"` (real enum values) so the law can
  feed the renderer. (3) `tools/build-golden-corpus.test.mjs` ("regeneration is a no-op") fails: the checked-in
  `tools/fixtures/golden-set-corpus.json` is stale against the Phase 0 spec amendments (regeneration would also DROP `spec-indexing.md`
  and others over the 430000-char budget) and now also against `ranking-policy.ts`. Not regenerated here: that choice changes the golden
  corpus and needs the owner (or Phase 4a, which reads the eval harness anyway). (4) Plan text under Phase 2 lists "Laws: LS1, LO1, LX1, LX2"; they
  were built here as Phase 1 says.

## Phase 2 - Opt-in strict `scope_mode`

**Why second:** depends on Phase 1's match semantics and carries the only SQL and cursor change in the scoping work.

- `indexing/src/domain/dtos.ts`: optional `scopes?: string[]` and `scopeMode?: 'strict'` on
  `SearchCandidatesRequest` (the only port change). `pg-index-query.ts`: an overlap predicate (`&&` with a typed
  `text[]` parameter, bound, never concatenated) on `fact_context.scopes` applied with the other hard filters
  **before `LIMIT` in every candidate path** (dense, hybrid lexical arm, multi-query fusion, the `NULL::text[]`
  branch, A3). First read: the column type and GIN index (`spec-fact-context.md` axis 1).
- Strict semantics (Q3): a hit qualifies if its scopes overlap the caller's, or it carries `global`, or it is
  untagged (NULL or empty), or it is a `note:` hit whose `note:` tag the caller holds. This equals "not `other`"
  under INV-S3, expressed as SQL.
- `search/src/domain/query-context.ts` and `cursor.ts`: `scopeMode` and the caller scope set enter
  `HardFilterContext` and `computeFilterHash`, serialized only when strict (INV-S6) and size-bounded; amend the
  comment at `query-context.ts:57-60`.
- `mcp-server`: `scope_mode?: 'strict'` in the zod `wireQueryContextShape`, `WireQueryContext`,
  `buildQueryContext`. `scopes` entries are capped at **at most 20 entries, 100 characters each (the existing `projects` limits `MAX_SCOPES` and
  `MAX_SCOPE_LENGTH`, `projects/src/app/validation.ts:30-31`), the projects tag charset, no control characters**, so
  a caller cannot send tags no project can hold; unknown `scope_mode` values are `INVALID_ARGUMENT`, and `scope_mode: "strict"` with empty or absent `scopes` is also `INVALID_ARGUMENT` (strict with nothing to match has no defined meaning). The check runs on the **effective** scopes (the wire's `scopes`, else the credential default; INV-S8), so strict with no wire scopes uses a key's default and an explicit `scopes: []` is `INVALID_ARGUMENT`; the cursor filter hash is computed from the same effective scopes.
- **Fail closed (INV-S11):** if `SEARCH_SCOPE_FEATURES_ENABLED` is off, a request with `scope_mode: "strict"` returns
  `INVALID_ARGUMENT` with a message naming the switch. There is no "ignored" notice field.
- **INV-S10 audit (first task):** enumerate every place a document's scopes can be set (webhook push and container
  config, agent notes `agentNotesScopesAllowed`, `connectors.config.ts` manifests) and add a test per path. Add a guard
  **only where the audit finds a path that can mint `global` or a foreign `project:` tag from payload content**,
  applied to new writes only (existing stored rows are logged, never rejected, so loading and ingest never break).
  Other hardening is tracked separately.
- Counters: `search_strict_scope_total{outcome="applied|rejected_flag_off"}` and `search_strict_scope_empty_total`.

**Laws (lexlegis):** LS1, LO1, LX1 (scope keys), LX2. Each is written with the code it guards and shown failing against its Break first.

**Laws (lexlegis):** LS2, LS5. Each is written with the code it guards and shown failing against its Break first.

**Tests:** unit: predicate builder per path, `computeFilterHash` and cursor round trips including an edited
cursor, `buildQueryContext`, wire validation with hostile payloads and the explicit caps, the fail-closed path,
the INV-S10 tests per ingest path, boundary values for the caps (20 vs 21 entries, 100 vs 101 characters, each rejected character class), strict-with-key-default and strict-with-explicit-empty-scopes cases, and a **port-conformance test that every `IndexQuery` implementation (including fakes and in-memory adapters) either honours strict mode or rejects it**. Integration (one suite sharing a seeded fixture, real DB): strict recall beyond the overfetch pool on the
dense **and** hybrid **and** multi-query paths (INV-S5), hostile scope strings (quotes, `%`, backslashes, very long) against the real predicate, and a two-tenant check. No E2E.

**Observability & rollback:** counters above. Rollback: switch off, after which strict requests fail loudly and
outstanding strict cursors are rejected as mismatched (stated in the spec amendment). A new index is added only
if the integration test shows the existing one does not serve the predicate (concurrent, expand-only).

**Invariants pinned:** INV-S5, S6, S10, S11, X1, X2, X3.

**Acceptance:** strict mode never returns an `other` hit and paginates correctly across the overfetch boundary;
default cursors are byte-identical; a strict request with the switch off fails with `INVALID_ARGUMENT`.

**Build record (2026-12-25, Phase 2, working tree, not committed).**
- Built: `SearchCandidatesRequest.scopes?/scopeMode?` (the only port change) and `qualifiesForStrictScope` (JS twin and oracle) in
  `indexing`; `STRICT_SCOPE_FILTER_SQL` (`$12::text[]` bound, NULL when not strict) applied before `LIMIT` in the dense chunk and
  proposition arms (default and ANN statements) and both lexical arms; the summary arm has no fact_context so it always qualifies;
  `PgIndexQuery` throws on strict with no scopes. `search`: `QueryContext.scopeMode`, `HardFilterContext.strictScopes`
  (serialized last and only when strict, bounded 20 x 100, `RangeError` beyond), `Search.resolveStrictScopes` (fail closed:
  `StrictScopeError` reasons `flag_off|empty|invalid`, thrown before any retrieval, not counted as a failed query), counters
  `search_strict_scope_total{outcome=applied|rejected_flag_off}` and `search_strict_scope_empty_total` wired in `main.ts`.
  `mcp-server`: `scope_mode` in the zod shape (`z.unknown()`), `WireQueryContext`, `buildQueryContext` (enum, and for strict only:
  max 20 entries, 1-100 chars, non-blank, no control characters, applied to the EFFECTIVE scopes), `StrictScopeError` ->
  INVALID_ARGUMENT in `handleSearchTool`. `fetch` and `related` accept and ignore `scope_mode` (Q3). One switch,
  `SEARCH_SCOPE_FEATURES_ENABLED`, unchanged from Phase 1.
- INV-S10 audit result: webhook push (payload never reaches scopes: `IngestPushEvent` takes none, scopes come from container
  config at delivery), agent notes (`agentNotesScopesAllowed`: exactly one `note:` tag, checked at ingest and at delivery) and the
  connector manifest (documents carry no scopes) were already structurally safe. **One real path found:** the Layer 2/4 extraction
  overlay (`derivePropositionFactContext`) let an LLM reading document content REPLACE a fact's scopes with any tag, including
  `global`, a foreign `project:` or another `note:`. Guard added (`guardExtractedScopes`, new writes only): drops `global` and
  `note:`, `project:` and `group:` tags the chunk does not carry exactly (round 1 dropped `group:`; round 2 also removed the
  "narrow a global chunk to a project" allowance); an overlay left empty inherits. Other tags still pass.
- INV-to-test map:
  - S5: `packages/indexing/src/domain/index-query-filters.test.ts::qualifiesForStrictScope`; `packages/indexing/src/adapters/postgres/pg-index-query.test.ts::PgIndexQuery.searchCandidates — strict scope mode` (predicate per path: dense default, ANN, hybrid lexical; bound `text[]`, NULL when not strict); `packages/search/src/app/strict-scope.test.ts::returns no other hit and pages to exactly the qualifying set...`; `apps/server/src/__tests__/search-strict-scope.integration.test.ts` (dense, hybrid, multi-query beyond a pool of 4); law LS2.
  - S6: `strict-scope.test.ts::computeFilterHash with strictScopes` (non-strict byte-identical, bounds 20/21 and 100/101) and `::cursor binding` (other scopes, non-strict, edited, switch off); law LS2.
  - S7 (strict leg): integration `never returns another tenant's document`; `search-scope-mode.test.ts::never reads tenant_id or access_level from the wire`; law LS2. The `knowhow://projects` leg is Phase 3.
  - S8: `packages/mcp-server/src/app/search-scope-mode.test.ts::strict uses the credential default...`.
  - S10: `packages/connectors/runtime/src/app/scope-integrity.test.ts` (webhook push, sourced push, manifest) and `packages/indexing/src/domain/proposition-context.test.ts::guardExtractedScopes`; law LS5.
  - S11: `strict-scope.test.ts::fails closed with the switch off`, `::an undefined switch is off`, `::fails closed on empty, absent or oversized scopes`; `search-scope-mode.test.ts` (`scope_mode` enum, caps, `StrictScopeError` mapping, bad value never reaches search); `tool-registrations.test.ts::forwards knowhow_search's query_context.scope_mode...`; law LS2.
  - X1: `npm run lint:boundary` clean. X2: the label values are closed unions (`"applied"|"rejected_flag_off"`, no label on the empty counter). X3: `strict-scope.test.ts` switch-off cases; existing `annotate-scope.test.ts` and law LX2 (Phase 1) still pass.
  - IndexQuery conformance: `strict-scope.test.ts::IndexQuery strict-scope conformance` (the reference adapter and a rejecting adapter conform; an adapter that ignores the mode or filters after the limit does not). The laws' fake `IndexQuery` (`laws/support/scope-search-world.ts`) now honours strict. The other hand-rolled search test fakes never receive `scopeMode`.
- Laws (each first shown failing against its Break, then reverted and passing; seeds are for the Break run):
  LS2 `laws/db/strict-scope.test.ts` (lexlegis name `pg_strict_scope`), Break: apply the predicate after the limit (bind NULL, filter rows in JS after `LIMIT`, dense and lexical), seed `7637717315231288965`;
  LS5 `laws/untrusted-scope-minting.test.ts`, Break: honour the payload's scopes (use the overlay's raw `scopes` in `derivePropositionFactContext`), seed `8893191352828838252`.
  A first LS2 version passed the post-LIMIT Break (too few other-scope hits to starve the pool), so an `ingest` flood of 10 other-project documents (pool is 8) was added before the Break was accepted.
- Deviations: (1) the Phase 2 text lists "Laws: LS1, LO1, LX1, LX2" twice over; those were built in Phase 1 and only re-run here. (2) The
  strict caps (20 x 100, non-blank, no control characters) apply only to a strict request; non-strict `scopes` are unchanged so
  existing clients cannot break (the plan's wording reads as if they apply to all). (3) The empty-scopes check and its counter live in
  `Search` (so the counter can fire), and `handleSearchTool` maps the error; `buildQueryContext` validates shape and caps only. (4) LS5
  uses the runtime's own port fakes (`test-support.ts`) and the real `agentNotesScopesAllowed`, not `push-inbox-harness.ts`, because
  the harness fake does not capture `contextDefaults`. (5) No new index: the integration test did not need one (the predicate runs
  on already-filtered fact_context rows). (6) `pnpm`-level lint is only the boundary lint (the repo has no eslint config).
  (7) The existing HNSW plan-shape integration test binds the statement's parameters by hand; it got a 12th `null` (not strict) and still plans `idx_embeddings_hnsw` with the predicate in each arm. (8) `tools/build-golden-corpus.test.mjs` still fails as recorded in Phase 1 deviation 3 (stale golden corpus), unrelated.

## Phase 3 - `knowhow://projects` resource and caller guidance

**Why third:** it answers "is knowhow enabled for this project?" from project data and gives callers the tag to
pass. It needs only the port pattern, but shares `tool-registrations.ts` (S1).

- `mcp-server/src/app/ports.ts`: `ProjectCatalogPort { listProjects(ctx): Promise<ProjectCatalogResult> }` where
  `ProjectCatalogResult` is `{ status: 'ok', projects: { name, enabled, scopes: string[] }[], truncated: boolean } | { status: 'unavailable', reason: 'projects_disabled' | 'store_error' }`. **No containers, no source
  identifiers, no secret-presence fields** (INV-S7). Plain DTOs (rules 3, 10).
- `apps/server`: an adapter over `ProjectAdmin.list` (A6), wired at the composition root. It **never calls
  `get`**, applies a response cap (at most 200 projects; tags per project use the existing `MAX_SCOPES` of 20) and pagination itself (`ProjectAdmin.list` is not shown to be bounded), setting `truncated: true` whenever a cap cuts data (a silent cut would read as "not enabled"), wraps the call in `@knowhow/timeouts` with no retry, and
  first confirms whether the project-level `scopes` field is authoritative or the union of enabled source scopes
  (A8), stating the rule in the resource description. When `PROJECTS_ENABLED` is off it returns
  `unavailable/projects_disabled`; on a store error `unavailable/store_error`. **An empty list is never used to
  mean "disabled" or "failed"**, because an empty list reads as "not enabled for this project" (the original
  complaint).
- Access gate: the resource requires the principal's `access_level` to meet a configured minimum (Q7,
  recommended `internal`). Existence of project names is disclosed to every principal at or above that level;
  this is stated in the spec amendment. An info log records the principal subject and result count (an audit
  trail).
- `mcp-server/src/app/resources.ts` and `tool-registrations.ts`: register the resource per `registerResource`;
  the two stubs are untouched.
- Tool descriptions for `knowhow_search` (R5): pass the project's scope tag from the resource; read
  `in_scope_count`; say "not indexed for this project" when it is 0 rather than presenting other-project hits as
  an answer; an example invocation per the AXI convention; state that `scope_mode: "strict"` is a relevance aid
  and `knowhow_fetch`/`knowhow_related` are not filtered by it. The wording for `~/.claude/skills/knowhow/SKILL.md`
  is put in the PR description for the owner to apply (outside the repo, S8).

**Laws (lexlegis):** LS3. Each is written with the code it guards and shown failing against its Break first.

**Tests:** unit: adapter mapping and allowlist, access gate, the unavailable states, a
snapshot test that the description's example parses against the zod schema; the response cap with its `truncated` marker, pagination and timeout; and the access gate at the transport boundary (a principal below the minimum level gets `denied`). Integration: the adapter over a real
`projects` store with two tenants. E2E (one): MCP `resources/read` for `knowhow://projects`, then a scoped search,
public entry points only.

**Observability & rollback:** `mcp_projects_resource_read_total{outcome="ok|denied|unavailable"}` and the audit log.
Rollback: remove the registration (the port is inert).

**Invariants pinned:** INV-S7, I6 (descriptions), O1 (through the `unavailable` state, since the resource is not an annotator), X1, X2. INV-X3 does not apply to this resource: it has no runtime switch, rollback is a code revert, and `PROJECTS_ENABLED` gating plus the `unavailable` state are the operational controls (accepted).

**Acceptance:** an agent can list projects and tags through MCP, pass one tag, and get `in_scope_count`; the resource
returns nothing across tenants and reports `unavailable` rather than an empty list when projects are off.

**Build record (2026-12-25, Phase 3, working tree, not committed).**
- Built: `mcp-server/src/app/ports.ts` (`ProjectCatalogPort`, `ProjectCatalogResult`, `ProjectsResourceOutcome`, optional deps
  `projectCatalog`, `projectsResourceMinAccessLevel`, `onProjectsResourceRead`, `auditLog`); `resources.ts::handleProjectsResource`
  (access gate, three states `ok|unavailable|denied`, field-by-field allowlist, outcome counter and audit hook that can never fail the
  read); `tool-registrations.ts` (resource `projects` at `knowhow://projects`, `PROJECTS_RESOURCE_DESCRIPTION`, `PROJECTS_INSTRUCTION`
  appended to `knowhow_search`'s description); `ResolvedIdentityForQuery.subject?` (audit only). `apps/server`:
  `projects-runtime/project-catalog.ts` (adapter: 200 project cap, 20 tag cap, `truncated`, `withTimeout` 5 s, no retry, never `get`),
  `MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL` (default `internal`, an unknown value throws at startup), counter
  `mcp_projects_resource_read_total{outcome}` and an info audit line in `main.ts`; `@knowhow/timeouts` added to `apps/server`
  (package.json, tsconfig reference, lockfile). A8 resolved: `ProjectWithSources` has **no project-level `scopes`**, so a project's tags
  are the sorted union of its **active** sources' scopes (none while the project is disabled); the description states it.
  The stubs `knowhow://documents` and `knowhow://stats` are untouched. No `knowhow_search` wire change.
- INV-to-test map:
  - S7: `packages/mcp-server/src/app/resources.test.ts::handleProjectsResource` (`returns the caller's tenant projects, with tenant_id taken from the principal only`, `emits only name, enabled and scopes even when the catalog returns more (INV-S7 allowlist)`, `denies a principal below the minimum level...`, `honours a stricter configured minimum`); `packages/mcp-server/src/adapters/http/tool-registrations.test.ts::knowhow://projects resource (plan-rag-gaps Phase 3)::returns denied at the transport boundary...`; `apps/server/src/projects-runtime/project-catalog.test.ts::maps to name, enabled and the union of active sources' tags, with nothing else (INV-S7)`; `apps/server/src/__tests__/m31-projects-resource.e2e.test.ts` (second tenant's project absent); law LS3 (`laws/db/projects-catalog.test.ts`, lexlegis name `pg_projects_catalog`).
  - I6 (descriptions): `tool-registrations.test.ts::...::the description's example invocation parses against knowhow_search's input schema` (also asserts `in_scope_count is 0` and `not an isolation boundary`) and `::is registered with its name, title and the tag-rule description`.
  - O1 (unavailable, not annotator): `resources.test.ts::reports unavailable/projects_disabled with no catalog, never an empty ok`, `::reports unavailable/store_error when the catalog throws or says unavailable`; `project-catalog.test.ts::is unavailable/projects_disabled when PROJECTS_ENABLED is off, without reading the store` and `::is unavailable/store_error on a store error and on a hang, never an empty ok`; law LS3.
  - Truncated cap: `project-catalog.test.ts::sets truncated when the project cap or the tag cap cuts data...` (boundary 2/3 and 2/3 tags); `resources.test.ts::passes truncated through`; law LS3.
  - Audit and counter: `resources.test.ts::counts each outcome once and audit-logs subject and count without names`, `::does not fail the read when the metrics or audit hook throws`.
  - X1: `npm run lint:boundary` clean (the adapter lives at the composition root; `mcp-server` still imports only `search` and `identity`). X2: `ProjectsResourceOutcome` is a closed union `ok|denied|unavailable`. INV-X3 does not apply (stated in the phase).
  - Config: `apps/server/src/__tests__/mcp-server.config.test.ts::MCP_PROJECTS_RESOURCE_MIN_ACCESS_LEVEL (plan-rag-gaps Phase 3, Q7)`.
  - E2E (the one): `apps/server/src/__tests__/m31-projects-resource.e2e.test.ts` (real MCP HTTP: `resources/read`, then scoped `knowhow_search` with `in_scope_count` greater than 0 for the tag and 0 for an unindexed one).
- Laws: LS3 `laws/db/projects-catalog.test.ts`, Break: return source containers (adapter) and pass the catalog entry through unfiltered (handler `{ ...p }`), failed with `project keys name,enabled,scopes,containers`, seed `1516711186314824618`; reverted and passing.
- Deviations: (1) the adapter is built over `Pick<ProjectAdmin, "list">` but `main.ts` hands it `{ list: (t) => projectsRuntime.store.listProjects(t) }`, because `ProjectAdminService` is constructed only inside `composeProjectsManagement` (and only when `PROJECTS_ENABLED`); `ProjectAdminService.list` is exactly `store.listProjects`, so the data is the same. (2) The plan's integration test (adapter over a real projects store, two tenants) is covered by law LS3 (real `PgProjectStore`, two tenants) and the E2E, not a separate integration file. (3) Disabled projects are listed with `enabled: false` and no tags. (4) `denied` is a structured resource body, not a thrown MCP error.

## Phase 4 - Insufficient-evidence signal

**Why fourth:** it consumes Phase 1's `in_scope_count` as one reason and must not ship without its own eval.

- **4a (no behaviour change): eval first.** Add an `unanswerable` category of 20-30 queries with empty relevant
  sets to `tools/fixtures/golden-set-queries.json`, and `abstention-metrics.ts` beside `retrieval-metrics.ts`
  (answerable-recall at a floor, unanswerable abstain-rate). Extend `tools/golden-set-search-eval.ts` to record
  per-query top pre-policy cosine and report both metrics; **import `precisionAtK` etc. from `@knowhow/search`**
  rather than adding local copies, reuse `tools/eval-support.ts`, and **exclude `unanswerable` from every existing
  per-category average and CI gate** (the consumers named in Phase 0). Record a run under `docs/research/`.
- **4b: classifier.** `search/src/domain/evidence.ts` (pure, INV-E2) returning `{ level: 'sufficient'|'weak'|'none'|'unknown', reasons: string[] }`
  from: top pre-policy dense cosine, the rank-1 to rank-2 gap, the number of in-window hits against `asOf` (A15),
  `in_scope_count` when scopes were sent, and the retrieval mode (hybrid or multi-query give `unknown`, INV-E3).
  `baseScore` is carried through `ScoredResult` (A14, flagged; nothing ranks on it). `reasons` is a closed code set.
- **4c: wire.** `SearchResult.evidence`, the MCP output, the knowhow-axi row; computed only on page 1 (INV-E5), as
  another independent annotator beside Phase 1's. A degrade is counted (INV-O1).
- Config: **one** setting, `SEARCH_EVIDENCE_MODE` = `off` (default) | `observe` (level logged and counted only) |
  `expose` (on the wire), plus `SEARCH_EVIDENCE_FLOOR` (number, **unset by default**). `expose` with the floor unset
  logs an error and runs as `observe`, never a startup failure (INV-E1). `baseScore` carry-through is a no-op in
  every mode (covered by INV-E6's differential). A startup warning `evidence_unknown_mode` fires once when the mode is not `off` and
  hybrid or multi-query is active. The relation to `SEARCH_LOW_SCORE_FLOOR` and `SynthesizeAnswer`'s 0.3 is as in
  A16: untouched, documented side by side.

**Laws (lexlegis):** LE1; extends LO1, LX1, LX2. Each is written with the code it guards and shown failing against its Break first.

**Tests:** unit: classifier tables over the mode matrix, windowed hits, the question-status zero (INV-E4), cursor
vs no cursor (INV-E5), differential across modes (INV-E6), abstention metrics on a tiny fixture, the eval-driver
exclusion test. Integration: one run of the eval driver over the test corpus with the new slice. No E2E beyond
Phase 8.

**Observability & rollback:** `search_evidence_total{level="sufficient|weak|none|unknown"}`; the 4a record is the
calibration artifact. Rollback: mode `off`.

**Additional tests:** an INV-S1-style golden-output test that `evidence` is absent in `off` and `observe`; classifier boundaries at exactly the floor, NaN or missing `baseScore`, and empty results; a thrown evidence input yields a successful search, the counter and no field (INV-O1). The CI integration run asserts structure only (at least 20 unanswerable queries; both metrics computable); the calibrated ranges are asserted in the recorded eval against the embedder named in 4a, not in CI (the test embedder differs, rule 5). Reason-code tests: no `in_scope_count` reason when no scopes were sent, and `in_scope_count` 0 combined with `unknown`.

**Invariants pinned:** INV-E1 through E6, O1, X2, X3.

**Acceptance:** the recorded eval shows the floor's answerable-recall and unanswerable abstain-rate; the field is
absent unless `expose`; results and cursors are identical in every mode.

**Build record (2026-12-25, Phase 4, working tree, not committed).**
- Built: **4a** 24 `unanswerable` queries (`unans-01..24`, empty `relevant`, `unanswerable` note) in `tools/fixtures/golden-set-queries.json`
  (`queriesInspected` 141); `packages/search/src/domain/abstention-metrics.ts` (`abstentionAtFloor`, `abstentionSweep`, exported);
  `tools/golden-set-search-eval.ts` excludes the slice from `aggregateMetrics`, `aggregateByCategory`, the `--json` `queries`/
  `aggregates`, `sourceTypeReport` and the printed means (so any `--gate` is unaffected), records each query's top pre-policy score
  through an observe-only `onEvidence` probe and reports an abstention floor sweep (`abstention` in the JSON extras). **4b**
  `search/src/domain/evidence.ts` (pure classifier, closed reason set, `resolveEvidenceMode`). **4c** `search/src/app/annotate-evidence.ts`,
  `Search.annotateEvidence` (first page only, own mode, degrade counted), `SearchResult.evidence`, `mcp-server` `evidence` output and
  tool-description sentence, knowhow-axi `evidence` key, `SEARCH_EVIDENCE_MODE`/`SEARCH_EVIDENCE_FLOOR` (+ `evidenceStartupMessages`:
  expose-without-floor error log and the `evidence_unknown_mode` warning), `search_evidence_total{level}` and an info log (level and
  reasons only), `hybridRetrieval` passed to `Search` in `main.ts` and `wiki-admin-cli`. Floor stays **unset**, mode **off**.
- Live run (recorded, not CI): `docs/research/research-evidence-calibration-2026-12-25.md` and `evidence-eval-run-2026-12-25.json`
  (isolated `knowhow_test`, local embedder, no LLM). Trade: floor 0.40 gives answerable-recall 0.872 and abstain-rate 0.750; 0.45 gives
  0.752 and 0.917. **Not done:** calibration on the dogfood instance with HyDE on and real traffic; no floor chosen; no `observe` soak.
- INV-to-test map:
  - E1: `apps/server/src/__tests__/search.config.test.ts::runs expose without a floor as observe, logs an error message and never fails startup (INV-E1)`;
    `packages/search/src/domain/evidence.test.ts::downgrades expose to observe when the floor is unset or not finite (INV-E1)`;
    `packages/search/src/app/annotate-evidence.test.ts::leaves the field absent in off and observe, but observes in observe (INV-E1)` and `::runs expose as observe when the floor is unset...`;
    `tools/golden-set-fixture.test.mjs::has at least 20 unanswerable queries...`; `tools/golden-set-search-eval.test.ts::leaves every existing aggregate unchanged by the new slice`; laws LE1, LX2.
  - E2: `evidence.test.ts::is pure: equal inputs give equal outputs...` and `::imports nothing, so it can reach no adapter or port (INV-E2)`; law LE1.
  - E3: `evidence.test.ts::is unknown under hybrid retrieval and multi-query...`; `annotate-evidence.test.ts::is unknown under hybrid retrieval (INV-E3)` and `::is unknown when more than one query arm ran...`; `search.config.test.ts::warns evidence_unknown_mode...`; law LE1.
  - E4: `evidence.test.ts::ignores a finite score hiding behind an out-of-window hit...`; `annotate-evidence.test.ts::does not read final_score: a question-status fact driven to score 0 leaves the level unchanged (INV-E4)` and `::does not count an out-of-window hit as evidence (A15)`; law LE1.
  - E5: `annotate-evidence.test.ts::is computed on page 1 only (INV-E5)`; laws LE1, LX2.
  - E6: `annotate-evidence.test.ts::changes no result, order, cursor or has_more across the three modes (INV-E6, X3)`; laws LE1, LX2.
  - O1: `annotate-evidence.test.ts::succeeds with the field absent, counts once and warns once when the evidence input throws (INV-O1)` and `::does not fail when the evidence callback itself throws`; law LO1 (extended).
  - X2: `evidence.test.ts::only ever emits reasons from the closed set`; levels and reasons are closed TypeScript unions and the counter label is `level` only.
  - X3: `annotate-evidence.test.ts` mode-off cases and law LX2 (extended).
  - Wire: `packages/mcp-server/src/app/search-evidence-fields.test.ts` (JSON, TOON, absent when none), `packages/knowhow-axi/src/app/search-scope-keys.test.ts::search command evidence key`, `tool-registrations.test.ts` description assertions; law LX1 (extended).
- Laws (each first shown failing against its Break, then reverted and passing; replay seeds are for the Break run):
  LE1 `laws/evidence-signal.test.ts`, Break: threshold on `final_score`, seed `3735068848077443745`;
  LO1 `laws/annotator-degradation.test.ts` (extended with the evidence annotator and a fault mask), Break: let the evidence annotator's throw propagate, seed `5479427040701694112`;
  LX2 `laws/annotation-flags-off.test.ts` (extended), Break: expose evidence with the mode off, seed `7349476959918403417`;
  LX1 `laws/mcp-wire-equivalence.test.ts` (extended with `evidence`), Break: drop `evidence` in the axi renderer, seed `3461478240911929328`.
- Checked: `tsc -b` clean; `npm run lint:boundary` clean (no ESLint config exists in the repo); `npm run test:unit` 11859 passed, 1 failed (the pre-existing
  `tools/build-golden-corpus.test.mjs` regeneration check, Phase 1 deviation 3); full `lexlegis` run with `POSTGRES_DB=knowhow_test`: 82 laws passed, 0 failed;
  live eval run above. `packages/knowhow-axi` `dist/cli.integration.test.js` fails identically with and without this phase (stale `dist`); its `src` tests pass.
- Deviations: (1) `baseScore` is **not** carried through `ScoredResult`: the annotator reads the pre-policy candidate pool directly, which
  needs no result-shape change and makes INV-E6's carry-through clause vacuous (spec-search.md amended to say so). (2) The Phase 4 "integration: one eval-driver run" is the recorded
  live run plus the fixture and driver unit tests; no new CI integration test spawns the driver (CI `retrieval-eval` is report-only and
  already runs it). (3) `weak` means "at or above the floor but no returned hit matches the sent scopes"; the rank-1/rank-2 gap yields only the informational
  `narrow_margin` reason (0.01, measured p10) and never changes the level, because no calibrated gap threshold exists. (4) A recurring fact counts as in-window
  (the SQL already applied the seasonal rule); marked `shortcut:` in `annotate-evidence.ts`. (5) HyDE vectors change the cosine scale; the evidence signal does not
  special-case them, so the floor must be calibrated on the deployed configuration (stated in the research note). (6) `knowhow_test` was migrated with `migrate:apply` to run the eval; nothing was dropped.

## Phase 5 - Shared injection leaf and read-time annotation

**Why fifth:** the extraction is a behaviour-preserving refactor that must land before any use; the annotation
reuses Phase 1's annotator pattern.

- **5a: extract.** New leaf `packages/injection-shapes` exporting `foldForInjection`, `INJECTION_PATTERNS`,
  `injectionLike`, a new `matchedIds()` variant (no copied loop), and the invisible-character strip, from
  `conventions/src/domain/rules/injection.ts` and `normalise.ts`. `conventions/` imports it; its tests run
  unmodified (INV-I2). Wiring follows what `secret-shapes` needed: the workspace entry, the root `tsconfig.json`
  and each consumer's `package.json`/`tsconfig.json`, mirroring `secret-shapes` (a leaf has no boundary-lint or
  module-graph entry; the self-hosted image build is checked in Phase 8). It is **not** added to `module-graph.json` (A10).
- **5b: detector.** `detectInjection(text) -> { suspected, kinds }` where `kinds` are the **existing closed pattern
  ids**; a new kind is added only if the Phase 5 measurement shows a gap, with a golden fixture. The existing
  20,000-char cap applies **per hit**, so the request maximum is cap times the page limit, stated in the spec
  (INV-I3). `search` scans the `truncateContent` string it returns; `fetch` returns full content, so it scans in
  cap-sized windows up to a hard maximum of 100,000 characters, and the spec and descriptions state the blind spot
  beyond it.
- **Counting seam:** the detector takes an injectable counter of scanned characters (and the 6c matcher one of operations), so the INV-I3 and INV-G8 tests assert counts, never time.
- **5c: annotate.** Another independent annotator after rerank: set `injectionSuspected` on a hit only when it
  fires (INV-I5), with **kinds written to the log only**. The same boolean rides on `fetch` results and through
  `synthesize-answer.ts:77,156-165` (INV-I4). No extra lookup (the content is in hand). Never an input to ranking,
  dedup or the cursor (INV-I1). Failure degrades and is counted (INV-O1).
- **5d: wire and wording.** `injection_suspected` (boolean, present only when true) on search and fetch items and
  the knowhow-axi row. Tool descriptions say that **all** returned content is untrusted data and that the flag is
  advisory and its absence proves nothing (INV-I6).
- Config: `SEARCH_INJECTION_ANNOTATION_ENABLED` (`=== "true"`, **default off** until the false-positive rate is
  measured; Q5). Counter `search_injection_suspected_total{source}` where `source` is the closed document-source
  enum (no container or tenant-defined values; INV-X2). The annotator reuses the per-hit source map
  `lookupSourceMarks` already returns, so there is no second lookup.
- **Measure:** run the detector read-only over a sample of the indexed corpus; record the flagged fraction by
  source in `docs/research/`; this is the input to the default-on decision.

**Laws (lexlegis):** LI1, LI2; extends LO1, LX1, LX2. Each is written with the code it guards and shown failing against its Break first.

**Tests:** unit-heavy: leaf tests moved with the code; detector fixtures per kind including NFKD, homoglyph,
zero-width and bidi; the INV-I3 structural and completion tests (a hostile string; a full page of maximum-size hits asserting scanned characters never exceed cap times the page limit; a `fetch` document beyond the scan maximum); annotator tests; wire,
TOON, axi, fetch and synthesis carry tests plus the unflagged-fencing test (INV-I4); the differential ranking test
(INV-I1); the description snapshot (INV-I6). One integration test: ingest an agent note and a webhook document with
payloads, and assert only that content read from the DB reaches the detector (flag and order assertions are unit-covered). No E2E.

**Observability & rollback:** the counters, and one info log per request, `search.injection_suspected`, with the count and kinds of flagged refs, never
content. Rollback: flag off. The extraction reverts through git if INV-I2 fails.

**Additional tests:** a detector that throws yields a successful search, the counter and no flag (INV-O1).

**Invariants pinned:** INV-I1 through I6, O1, X1, X2, X3.

**Acceptance:** conventions behaviour is unchanged; a document with a known payload returns flagged on search and
fetch and in synthesis sources; a clean document's output is byte-identical; the measured flagged fraction is
recorded.

**Build record (2026-12-25, Phase 5, working tree, not committed).**
- Built: **5a** `packages/injection-shapes` (workspace, root `tsconfig.json` reference, `search` and `conventions` `package.json`/`tsconfig.json`, lock entry; not in
  `module-graph.json`): `foldForInjection`, `INJECTION_PATTERNS` (typed closed `InjectionKind`), `injectionLike`, `matchedIds`, `stripInvisible`,
  `invisibleCharCount`; `conventions/` `injection.ts` is now a re-export shim and `normalise.ts` uses the leaf's invisible-character strip. **5b**
  `detectInjection` (first 20,000 characters), `detectInjectionWindows` (overlapping cap-sized windows, 100,000 maximum), the `onScanned` counting seam.
  **5c** `search/src/app/annotate-injection.ts` + `Search.annotateInjections` (own switch, degrade counted), `GetRef` windowed scan on document, chunk,
  proposition and summary details, `AnswerCitation.injectionSuspected`. **5d** `injection_suspected` on `knowhow_search` items and every `knowhow_fetch` detail,
  knowhow-axi row key, `INJECTION_INSTRUCTION` on search and fetch, "untrusted" sentence on related. `SEARCH_INJECTION_ANNOTATION_ENABLED` (default off),
  `search_injection_suspected_total{source}` (the `search_results_returned_total` closed set), one `search.injection_suspected` info log (count, refs, kinds).
  **Pre-enable gate (code review round 2):** the `injection-shapes` encoded-payload and compact-form patterns also flag ordinary hashes and base64-like text; the compact-form patterns are unchanged. **Round 3 (fixed):** the `injection-shapes` leaf has a per-consumer scan profile; `conventions/` keeps the original list byte-identical (INV-I2) and search, fetch and synthesis annotation use the `annotation` profile, which drops the bare 64+ character run from `encoded-payload` and keeps only the decode-verb forms (`base64 -d`, `atob(`). Base64 segments are not decoded and re-scanned (not built). **Still required:** before `SEARCH_INJECTION_ANNOTATION_ENABLED` is turned on anywhere, re-measure the flag rate with the annotation profile on a code and webhook corpus (real, non-repo-doc content) per Q5; the earlier measurement used the old pattern.
  Measurement tool `tools/injection-flag-rate.ts` and `docs/research/research-injection-flag-rate-2026-12-25.md` (469 chunks, 0 flagged; corpus is repo docs only).
- INV-to-test map:
  - I1: `packages/search/src/app/annotate-injection.test.ts::changes neither order, scores, content nor cursor versus the switch off (INV-I1, X3)`; `packages/search/src/domain/injection-isolation.test.ts` (ranking, cursor, fusion sources do not import the detector); law LI1.
  - I2: existing conventions rule tests, unmodified (354 passing); `packages/conventions/src/domain/rules/injection.equivalence.test.ts::agrees with the pre-extraction algorithm on the evasion rows and the repository's normative documents`; existing law `conventions-rules-harvest`.
  - I3: `packages/injection-shapes/src/index.test.ts::scan bounds` (cap, 10 MB string, windows, `no pattern has a nested unbounded quantifier`); `annotate-injection.test.ts::scans at most cap characters per hit...` and `::scans at most cap times the page limit on a full page of maximum-size hits (INV-I3)`; `packages/search/src/app/injection-carry.test.ts::sees a payload deep in a long document...` and `::bounds scanned characters for a hostile 10 MB document`; laws LI1, LI2.
  - I4: `packages/mcp-server/src/app/injection-fields.test.ts` (search JSON and TOON, fetch document, chunk, proposition, summary); `packages/knowhow-axi/src/app/search-scope-keys.test.ts::search command injection_suspected key`; `injection-carry.test.ts::marks only the flagged citation and sends the model the same sources as with the switch off`; laws LI1, LX1.
  - I5: `annotate-injection.test.ts::is undefined when nothing fired...`, `injection-fields.test.ts::has no key (not false) on a clean hit...`, `injection-carry.test.ts::leaves a clean document without the key`; the pre-change golden outputs (`search-scope-golden.test.ts`) still pass; laws LI1, LX1, LX2.
  - I6: `packages/mcp-server/src/adapters/http/tool-registrations.test.ts::tells agents on search, fetch and related that ALL content is untrusted data and the flag is advisory, never a safety claim (R11, INV-I6)`.
  - O1: `annotate-injection.test.ts::succeeds with the flag absent, counts it once and warns once when the detector throws` and `::keeps the flag when the counter callback itself throws`; `injection-carry.test.ts::returns the document unflagged, counts and warns once when the detector throws (INV-O1)`; law LO1 (extended).
  - X1: `npm run lint:boundary` (no violations). X2: the counter label is `bucketResultSource` (closed set, tested in `search-result-source-observability.test.ts`); `search_annotation_degraded_total` label union unchanged. X3: `apps/server/src/__tests__/search.config.test.ts::SEARCH_INJECTION_ANNOTATION_ENABLED is off by default and on only for the literal 'true'`, `annotate-injection.test.ts` switch-off cases, law LX2 (extended).
  - Integration (one suite): `apps/server/src/__tests__/search-injection-annotation.integration.test.ts` (agent-notes and webhook documents with payloads, content and source read from the isolated test DB).
- Laws (each first shown failing against its Break, then reverted and passing; seeds are for the Break run):
  LI1 `laws/injection-annotation.test.ts`, Breaks: scan only the first 100 characters, seed `7629438493590063187`; let the flag change rank, seed `1389618235714103275`;
  LI2 `laws/injection-detector.test.ts`, Break: a pattern with a nested unbounded quantifier: the law does not terminate (the synchronous regex cannot be interrupted, the run was killed at the 120 s tool limit, no seed), so the clean failing demonstration is the structural unit test `no pattern has a nested unbounded quantifier`; the law also failed first, with seed `6655694361756652418`, on a real defect (see deviation 3);
  LO1 `laws/annotator-degradation.test.ts` (extended with the injection annotator and fault bit 4), Break: let the injection annotator's throw propagate, seed `999125943536115665`;
  LX2 `laws/annotation-flags-off.test.ts` (extended), Break: annotate with the switch off, seed `2113979334064633647`;
  LX1 `laws/mcp-wire-equivalence.test.ts` (extended with `injection_suspected`), Break: drop the key in the axi renderer, seed `8252819425974035916`.
  Shared world: `laws/support/scope-search-world.ts` gained `Doc.content` and `stripInjectionFlag`.
- Checked: `npx tsc -b` clean; `npm run lint:boundary` clean; `npm run test:unit` 11920 passed, 1 failed (the pre-existing `tools/build-golden-corpus.test.mjs` regeneration check, Phase 1 deviation 3); search, conventions, mcp-server, knowhow-axi and injection-shapes package suites green; the integration test above; laws run with `doppler run ... env POSTGRES_DB=knowhow_test npx lexlegis` : 84 laws passed, 0 failed.
- Deviations: (1) `Search` scans the hit's **full content** (first 20,000 characters) and not the 500-character `truncateContent` preview the plan names, because synthesis reads the full content and `search/` has no access to the wire preview; a payload past the preview but inside the cap flags the hit (spec-search.md says so). (2) The flag rides on synthesis **citations** (`AnswerCitation`), not on `enrichment`'s `AnswerSynthesisSource`: the model prompt and its fencing are unchanged (INV-I4), and wiki's own citation DTO was not widened (not asked). (3) Law LI2 found a real detector evasion: the unfolded `download-and-run` pattern ran on text with invisible characters still in it, so zero-width padding cleared the flag. The leaf now strips invisible characters before that scan (a verdict change only for text with invisible characters inside that pattern; conventions tests and the equivalence test are unchanged). (4) The leaf's windows overlap by 256 characters so a phrase straddling a window edge is seen; the `role-prefix` pattern is start-anchored, so it can also fire at a window start inside a long fetch (a rare extra advisory flag). (5) The measurement covers only the repo-docs corpus in `knowhow_test`; the dogfood and a mixed-source run are not done, so the default stays off. (6) `pnpm install --offline` also touched unrelated lock entries; they were reverted by hand and only the leaf's entries remain.

## Phase 6 - Cheaper graph indexing: measure, gate, then port and deterministic adapter

**Why sixth:** independent of Phases 1-5 in code, and the only phase whose go/no-go is decided by data. It follows
the repo's pre-registered-gate practice (the conventions gates): a failing gate leaves everything off and records
the result.

- **6a (the whole phase if it fails): measure, label, gate.** Save Phase 0's cost baseline. Build a labelled sample
  of **20 documents per non-code source type present on the instance**, hand-labelled for entities and links, stored
  under `docs/research/` with a content hash (INV-G2); the scorer reuses `precisionAtK`/`recallAtK` over
  entity-key sets from `@knowhow/search`. **Pre-register the gate before running any candidate:** the deterministic
  adapter is releasable for a source only if entity recall is at least 70% of the LLM adapter's on the sample,
  precision is not lower, and LLM calls per document fall by at least 50% (Q8; changes only before the run).
  Layer 4 gets a decision-log entry in `spec-indexing.md` either way.
- **6b (only on a pass): port and adapters.** `EntityExtractor` is declared in `indexing/src/domain/ports.ts`
  (INV-G6) with plain DTOs matching `EntityExtractionWrite`. **All adapters live in `indexing/adapters`** (A19):
  `LlmEntityExtractor` wrapping the existing `Enricher.extractEntities` port (no behaviour change, INV-G5), and the
  existing static code path **stays a hard-coded branch** (not moved; review pass 2). `buildEntityExtractionWrite`
  takes the port for the non-code path, **its callers are listed and updated in this phase**, and `main.ts` wires it near the existing `LlmEnricher` construction (`main.ts:1621, 1804, 1891, 2652`).
- **6c (only on a pass): deterministic adapter.** Built in two steps, the second only if the 6a gate needs it.
  **(i) Structure:** markdown headings and links, no dictionary. **(ii) Known-entity mentions:** mentions of
  already-known tenant entities by name and alias (longest match, **literal matching with no regex built from
  entity names**, word boundaries, a minimum name length and a stoplist of common names, a cap on links per chunk and
  a cap on dictionary size and per-tenant matcher memory; the numbers are fixed in 6a and recorded, INV-G8). Both
  emit only relationship types already in `ExtractedContext`'s closed sets (imported, not redefined) with
  `epistemicStatus = stated`, reusing `derivePropositionFactContext` so a link's sensitivity and trust come from the
  **source document**, not the entity named (INV-G7). Known entities come from an indexing-owned
  `KnownEntityLookup` over `IndexQuery.listEntities` (A21), bulk-loaded per tenant with invalidation;
  `IndexQuery.resolveEntity` (`ports.ts:686`) is a per-mention lookup and is rejected for ingest because it is an
  N+1. **First read for (ii):** confirm that entity records (description, community summary) are returned to a
  caller only per the caller's access, independent of any link, so a low-access document naming an entity that
  exists only because of restricted documents exposes nothing; if not, (ii) is blocked and the finding is
  recorded. Anything it cannot justify, it omits.
- **6d (only on a pass): policy.** Per-container extractor choice through the existing `resolveIndexingPolicy`
  layer, default unchanged (INV-G5); the deterministic adapter is selectable only for sources that passed 6a.
- Config: `INDEXING_DETERMINISTIC_ENTITIES_ENABLED` (`=== "true"`, default off). It is the global kill switch and
  **overrides the policy**: with it off, every container uses the LLM or static path.

**Laws (lexlegis):** LG1, LG2 (only if the 6a gate passes). Each is written with the code it guards and shown failing against its Break first.

**Tests:** unit: the scorer; adapter property tests (INV-G3), per-rule fixtures, the INV-G7 negative test and the INV-G8 hostile-dictionary tests; a **port conformance suite run
against both adapters**; policy resolution tables; the topological-sort test over the unchanged module graph
(INV-G6). Integration (real DB and AGE store, few): idempotent upsert (INV-G4) and the known-entity bulk load. No
E2E. The 6a result is a checked-in artifact, not a test.

**Observability & rollback:** `indexing_entity_extractor_total{adapter="llm|deterministic",outcome="ok|error|skipped"}`;
the existing `llm_usage_log` call site shows the realised saving. Rollback: flag off. This is **prospective only**:
entities and links the deterministic adapter already wrote persist (retraction is out of scope), and they are tagged
`extractor=deterministic` in provenance (6b adds an optional `extractor` field to the port DTO if `EntityExtractionWrite` has none), so the follow-up plan
can find them. A `KnownEntityLookup` failure skips dictionary matching for that chunk (structure only), counted as
`outcome=error`, and never fails or quarantines the document.

**Additional tests:** a flag-off differential: ingest output for every source is identical with `INDEXING_DETERMINISTIC_ENTITIES_ENABLED` off (INV-X3).

**Invariants pinned:** INV-G1 through G8, X1, X2, X3.

**Acceptance:** the 6a result is recorded (pass or fail). On a fail, nothing else in this phase is built. On a pass,
the deterministic adapter is selectable for the passing sources and measurably cuts LLM calls, with default
behaviour unchanged.

**Build record (Phase 6a, 2026-12-25):** built `tools/entity-gate-eval.ts` (pure scorer, pre-registered `GATE`, CLI) and
`tools/entity-gate-eval.test.ts`; wrote `docs/research/research-layer4-gate-2026-12-25.md` with the gate **NOT RUN** and a
decision-log entry in `spec-indexing.md`. 6b-6d, LG1, LG2 not built (no corpus, no labels, no judge). INV-G1 holds: no default
changed. INV-G2 (labelled sample with content hash) is not satisfiable until a sample exists; the label shape carries `sha256`.
Test map: pass/fail thresholds and missing-doc rejection in `tools/entity-gate-eval.test.ts::entity gate scorer`.
Deviation: none. Checked: vitest on that file (3 passed), `tsc --noEmit --strict` on the tool (clean).

## Phase 7 - Credential-default project (separable)

**Why here:** the only phase with an identity migration, so it goes last among the features and can be cut (S7). It
delivers the "agents forget to scope" fix without a required parameter (Q2).

- `identity/`: expand-only migration adding nullable `default_scopes text[]` to `api_key` (Q10, recommended
  `api_key` only; agent keys and OAuth principals get no default and the spec says so). `IssueApiKeyInput` gains
  optional `defaultScopes` (non-empty strings, the same 20/100 limits as Phase 2, with one boundary test here too); the api-key resolver
  populates `Principal.scopes` (`api-key-resolver.ts:48-52`); the `Principal.scopes` doc comment is updated.
- **Read-side kill switch:** `IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED` (default on). When off the resolver leaves
  `Principal.scopes` unset, so rollback restores prior behaviour even for keys already carrying a default
  (INV-X3). A once-at-startup log fires when the switch is off and keys with defaults exist.
- **Migration first:** the identity migration applies before the resolver code that selects `default_scopes`
  (confirm in `migration-order.ts`; if a rolling deploy cannot guarantee it, the resolver selects the column only
  when the switch is on), because the resolver is the API-key auth hot path.
- `accounts/`: `IssueApiKey` and its HTTP create route accept optional `default_scopes`, **admin-only** through the
  existing CASL rule; the member self-issue routes (agent keys, OAuth clients) do not accept the field. Revoking
  or editing a project does not touch key defaults, so a stale tag fails closed under strict mode and is a visible
  empty result otherwise (no cross-module tag lookup is added at issue time).
- **Behaviour change, stated:** a key with a default gets a different **result order** (scopes drive `scopeWeight`)
  and gets annotations, but never a different candidate set (INV-S9). Keys without a default are unchanged.
- `mcp-server`: no transport change (A5).

**Laws (lexlegis):** LS4. Each is written with the code it guards and shown failing against its Break first.

**Tests:** unit: resolver populates scopes; the kill switch; issuer validation; the accounts handler (admin-only,
member routes reject the field); the candidate-set equivalence test and the `.scopes` reader test (INV-S9);
`buildQueryContext` precedence (INV-S8); a golden-output test that a key without a default leaves search output byte-identical (INV-S1). Integration: migration on existing rows; resolver round trip on the real
DB. E2E (one): create a key with a default through the admin API, call `knowhow_search` with no `query_context`,
see annotations reflect the default.

**Observability & rollback:** `identity_credential_default_scopes_total{credential="api_key"}` at issue time, and `identity_credential_default_scopes_applied_total` when the resolver applies a default to a request (so the kill switch's effect is visible).
Rollback: the kill switch; the column is nullable and harmless.

**Invariants pinned:** INV-S1, S8, S9, X1, X2, X3.

**Acceptance:** a key issued with a default returns annotations with no wire scopes; an explicit
`query_context.scopes` replaces it; with the switch off a key with a default behaves as if it had none.

**Build record (2026-12-25, Phase 7, working tree, not committed).**
- Built: identity migration `0006_api_key_default_scopes.sql` (nullable `default_scopes text[]` with a 1-20 CHECK; `resolve_api_key`
  dropped and recreated to return it, EXECUTE re-granted to `identity_resolution` when the role exists), `normalizeDefaultScopes`
  (20/100 limits, control characters rejected), `IssueApiKeyInput.defaultScopes`, `PgApiKeyIssuer`/`PgApiKeyStore`, `ApiKeyResolver`
  populating `Principal.scopes` (options: `defaultScopesEnabled`, `defaultScopesApplied` counter), the `Principal.scopes` doc comment,
  `IssueAccountApiKey` + `POST /api-keys` `defaultScopes` (admin-only via the existing `manage ApiKey` rule), `IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED`
  (default on) with a startup warn when off, counters `identity_credential_default_scopes_total` and `..._applied_total` (label `credential=api_key`).
  The migration runs at startup before the resolver serves traffic (same process, `runMigrations` first), so no conditional column select was needed.
- INV-to-test: S8 `packages/mcp-server/src/app/search-scope-fields.test.ts::buildQueryContext scopes (INV-S8)` and `laws/db/credential-default-scopes.test.ts`;
  S9 `laws/db/credential-default-scopes.test.ts` (same candidate request and hits), `packages/identity/src/app/api-key-resolver.test.ts::never lets a default change tenant or access level (INV-S9)`,
  `apps/server/src/__tests__/m32-credential-default-scopes.e2e.test.ts`; S1 `api-key-resolver.test.ts::leaves scopes unset when the kill switch is off` (a key without a default adds no `scopes` key) plus the Phase 1 goldens;
  X3 `api-key-resolver.test.ts` kill-switch test and `apps/server/src/__tests__/identity.config.test.ts`; S11 law (strict with empty effective scopes rejected); X1 `pnpm run lint:boundary`; X2 closed label `credential=api_key`.
  Also: `domain/default-scopes.test.ts` (boundary 20/100), `pg-api-key-issuer.test.ts`, `pg-api-key-store.test.ts`, `identity-resolution.integration.test.ts` (migration on pre-existing rows, CHECK), accounts `issue-api-key.test.ts` (member refused), `contract.test.ts` (member agent-key schema drops the field), `api-key-handlers.test.ts`.
- Law LS4 `laws/db/credential-default-scopes.test.ts`: Break (merge the default into explicit scopes in `buildQueryContext`) failed it, replay `LEXLEGIS_SEED=408461545910414427 npx --no -- lexlegis --law=credential_default_scopes`; a second Break (resolver ignores the switch) failed at seed 7051275962464719255. Both reverted; the law passes.
- Deviations: the request field is camelCase `defaultScopes` (the accounts contract is camelCase, not `default_scopes`); member agent-key/OAuth routes strip an unknown `defaultScopes` (zod default) instead of rejecting it; the startup log fires whenever the switch is off, not only when keys with defaults exist (a cross-tenant count would bypass RLS); no key-list DTO change (defaults are not shown in the admin list; not asked for).

## Phase 8 - `/code-review high`, fixes and final verification

**Why last:** it reviews the whole generated diff and is a hard gate, not an optional step (R15).

1. **Scope the review.** Review `git diff main...feat/rag-gaps-2026-12`. If one pass is too large, split by workstream
   commit range (scoping Phases 1-3 and 7; evidence Phase 4; injection Phase 5; graph Phase 6) and run one review per
   range, then one on the cross-cutting files (`search.ts`, `dtos.ts`, `tool-registrations.ts`, `main.ts`).
2. **Run `/code-review high`** on each range. The CLAUDE.md graphify blast-radius step applies if graphify is
   available; the review notes once whether it was graph- or grep-based.
3. **Triage every finding** as fixed, disputed-with-reason, or deferred-with-tracking. A finding about a changed
   port or wire shape is checked against every caller (knowhow-axi, wiki, `conventions/`, tests).
4. **Fix with tests.** Each real behavioural finding gets a failing test first, then the fix; a fix touching a port
   re-checks the architecture rules.
5. **Re-run `/code-review high`** on the fixes. Repeat up to three rounds; if important findings remain after round
   three, stop and report them to the owner.
6. **Verification run:** `just test-laws` with the DB laws (`laws/db/*`) reported as **RUN, not skipped** (a skipped DB law is a failed step) and every seed recorded in the PR description (every law in the laws section, plus the existing laws it names, green; each new law's Break re-run once and confirmed failing, with its replay seed recorded), the full unit suite, the integration suite on the isolated test DB, the boundary lint
   (INV-X1), the golden-set eval (no regression on answerable queries, `unanswerable` excluded from existing
   gates), and a differential run with every new switch off (INV-X3). One E2E over the MCP surface covers
   `knowhow://projects`, a scoped search with `in_scope_count`, a strict search, and a flagged result.
7. **Invariant audit:** a table assembled from the phases' build records (kept in the PR description, not new tooling) maps each INV-* to its test
   file and name, and the laws coverage matrix is re-checked against it; an invariant with neither a test nor a stated reason, or a law without a recorded failing Break, blocks the merge.
8. Record the review rounds in "Plan review log", and update the spec Status lines and
   `docs/documentation_index.md`.

**Tests:** the review's fixes carry their own; no new level is added.

**Code review round 1 (2026-12-25, `/code-review high`).** Seven findings, all fixed with a failing test first:

| # | Finding | Disposition |
|---|---------|-------------|
| 1 | `guardExtractedScopes` let document-content `group:` tags through (INV-S10) | Fixed: `group:` dropped unless the chunk already carries that exact tag; unit test and law `tagOk` updated |
| 2 | Strict mode returned RAPTOR summaries (no scope tags, built from other projects) | Fixed: summary arm excluded when strict (`$12 IS NULL`); unit test; spec-search, spec-mcp-server and tool description reworded |
| 3 | `buildQueryContext` validated `scope_mode` for fetch/related, which ignore it | Fixed: validated and carried only for `knowhow_search` (`forSearch` flag); unit test |
| 4 | `^`-anchored role-prefix fired at every window start in `detectInjectionWindows` | Fixed: start-anchored patterns run on the first window only; boundary test |
| 5 | Per-search `server: search evidence` info log | Fixed: log removed, the counter carries the level |
| 6 | Migration `0006` lost EXECUTE grants to roles other than `identity_resolution` | Fixed: ACL captured before the drop and re-granted; integration test with a non-default grantee |
| 7 | `defaultScopes` missing from the list api-keys response | Fixed: added to `ApiKeySummary`, the lister, the DTO and the handler (additive); unit tests; spec notes |

**Code review round 2 (2026-12-25, `/code-review`).** Six findings; behavioural fixes had a failing test first:

| # | Finding | Disposition |
|---|---------|-------------|
| 1 | Evidence `isInWindow` ignored `include_expired`/inferred past-only, so history queries could read `none` | Fixed: `assessEvidence` takes `includeHistory = includeExpired \|\| includePastExpired` and treats every hit as in-window; unit tests (flag on/off, via `Search`); law LE1 gained a `history` action and oracle rule, re-shown failing against a Break that ignores the flag (seed `8341178267896514998`) |
| 2 | `guardExtractedScopes` let content "narrow" a global chunk to a `project:` tag (INV-S10) | Fixed: any `project:`/`group:` tag the chunk lacks exactly is dropped; unit tests, law LS5 `tagOk`, spec-fact-context and the INV-S10 audit text updated; law re-shown failing against a Break that allows narrowing (seed `2561791770041655106`) |
| 3 | `search_strict_scope_total{outcome="applied"}` emitted before cursor decode and retrieval | Fixed: emitted after the primary `searchCandidates` succeeds; test for invalid cursor and failing index |
| 4 | Strict `validateStrictScopes` accepted padded tags and passed them untrimmed | Fixed: `tag !== tag.trim()` rejected with INVALID_ARGUMENT; test |
| 5 | `weak/none_in_scope` is page-based, not pool-based | No behaviour change: stated in the tool description (pinned by `tool-registrations.test.ts`), spec-search and spec-mcp-server |
| 6 | Encoded-payload and compact-form injection patterns flag ordinary hashes/text | Not changed: recorded as a pre-enable gate in the Phase 5 build record (measure flag rate on real content per Q5 before enabling `SEARCH_INJECTION_ANNOTATION_ENABLED`) |

**Observability & rollback:** none new. Rollback of any phase is its switch (S3).

**Invariants pinned:** all, audited (step 7). **Laws:** all, re-run (step 6).

**Acceptance:** `/code-review high` has run on the final diff with no unresolved important finding; every INV-*
maps to a passing test; the verification run is green; the owner has the review record.

### Code review round 3 (final round; cap reached)

| Finding | Disposition |
|---|---|
| `encoded-payload` flags SHA-256 digests and long tokens (important) | **Fixed.** Per-consumer scan profile: `conventions/` unchanged (INV-I2), annotation drops the bare run (law LI1 benign set and LI2 extended; Break seeds `6811329597583534467`, `4901438602416746640`). Re-measure on a code/webhook corpus before enabling remains the Phase 5 pre-enable gate. Original note: the pattern is shared with `conventions/` (INV-I2: its behaviour must not change). Annotation is default off; tightening the pattern (mixed-structure base64 or a decode verb) and re-measuring on a code corpus is the pre-enable gate recorded in Phase 5 |
| Summaries with no fact context count as in scope in `in_scope_count` and evidence (nit) | **Fixed.** A hit with no fact context is `other` when scopes were sent (an untagged fact stays `global`); INV-S3 reworded; LS1 oracle covers summaries (fails against the old classification, seed `8283350734689618166`) |
| Strict filter can starve under HNSW iterative scan (nit) | **Fixed.** Strict never takes the ANN-ordered statement; unit test on the shape and a case in LS2 (`laws/db/strict-scope.test.ts`, Break seed `1408488441467212514`). Tradeoff recorded in `spec-search.md` |
| Projects resource fails open on an unknown access level; `localeCompare` truncation order (nit) | Fixed: `!(rank >= minRank)`, code-unit comparison |
| Misplaced comment in `query-context.ts` (nit) | Fixed |

### Law coverage audit (2026-12-25)

An audit of the laws against the core behaviours B1-B10 found these gaps, and the work that closed or recorded each:

- **INV-X2 / INV-O1 wiring untested.** The counters and hooks lived inline in `main()`. They are now `apps/server/src/search-observability.ts`
  (taking a meter), covered by `search-observability.test.ts`: every member of every closed union is fired against a fake meter, with exact
  instrument names, label keys and values, no free-text label (a hostile source buckets to `other`), and a guard that reads `main.ts` and
  fails if a hook is unwired. Shown failing against four mutants (typo'd instrument name, wrong label key, un-bucketed source, unwired hook).
- **LS6 added** (scope_mode never narrows fetch or related, S11 `forSearch`); the law file is `laws/db/scope-mode-fetch-related.test.ts`
  (owned by the laws work; the row and matrix entry are the spec of it).
- **Dormant laws named.** LG1 and LG2 (G3-G8) are built only if the 6a gate passes (6a NOT RUN); no law exists for them by design.
- **Unit-only invariants stated** for I2, I6, X2 and the S6 size bound, each with its reason in the matrix.
- **Unit tests added** for areas with no law: default-scopes validation (note:, control characters, 20 x 100, trim-then-cap), resolver (empty
  default, per-request copy, non-api_key, revoked), accounts handler (malformed set, additive omission), `guardExtractedScopes` table (13 cases
  incl. case sensitivity), tool-description clauses (summaries excluded, fetch/related unfiltered, page-based evidence, no safety claim), env
  defaults and junk (`rag-gaps-config-defaults.test.ts`), and the source-lookup gating test (`source-lookup-gating.test.ts`).
- **Phase 8 hardened:** DB laws must be reported as RUN, not skipped, with seeds recorded.
- **Existing-law change** to `laws/mcp-wire-equivalence.test.ts` fixture values is flagged as needing owner approval.
- **Resolved (2026-12-25):** a throwing `onInjectionScanned` is now swallowed best-effort (`bestEffort` in `annotate-injection.ts`, also on the fetch path), so it
  never drops flags; and with marking off, a source lookup that only feeds the counter's `source` label degrades that label (empty, bucket `other`, one counted
  `injection` degrade) instead of failing the search (`Search.lookupSources`). Marking configured still fails closed. Covered by unit tests and LO1 (`annotator_degradation`).

#### Mutation verification (real source)

Each mutant was applied to the real source, the named law run, then reverted (`git diff` shows none remain). Every row FAILED the law unless noted.

| Mutant (real source) | Law | Seed that failed it |
|---|---|---|
| (a) `onInjectionScanned` throw drops flags (old behaviour: remove `bestEffort`) | `annotator_degradation` | 897982564853182584 |
| (b) label-only source lookup failure fails the search (old behaviour) | `annotator_degradation` | 8364725499569017692 |
| `normalizeDefaultScopes` accepts over-cap list | `credential_default_scopes` | 6022494367376886657 |
| `normalizeDefaultScopes` skips trim | `credential_default_scopes` | 8461303568196054419 |
| `normalizeDefaultScopes` accepts over-long tag | `credential_default_scopes` | 4664194288654426908 |
| resolver ignores the kill switch | `credential_default_scopes` | 3674768616884534433 (survived 1 of 4 at 40 runs; law raised to 120 runs, 6 of 6 killed) |
| resolver resolves a revoked key | `credential_default_scopes` | 6783145081860248079 |
| delivery honours payload `metadata.contextDefaults` | `untrusted_scope_minting` | 4503288033740680926 |
| delivery honours payload `metadata.scopes` | `untrusted_scope_minting` | 7401982174015976641 |
| delivery stores `note:_` for every note | `untrusted_scope_minting` | 8354331278330203617 |
| `connectors.config` loader adds an extra scope to a container | `untrusted_scope_minting` | 7529522358644781730 |
| `noteScopesFor` always `note:_` (remember path) | `agent_notes_render_safety` (P6), NOT `untrusted_scope_minting` | 1956013557757756016 |
| `onEvidence` unguarded | `annotator_degradation` | 3419862215195484438 |
| `emitInjections` hooks unguarded | `annotator_degradation` | 5258396168813028677 |
| `emitScopeOutcome` hook unguarded | `annotator_degradation` | 874380732085502786 (survived until a throwing `onScopeAnnotation` was added to the law) |
| `onAnnotationDegraded` unguarded (evidence, injection) | `annotator_degradation` | 5839391414077502495, 6766139233320810694 |
| injection / evidence / scope annotator throw propagates | `annotator_degradation` | 1270648924872861847, 6951577720599217116, 2104280298461488979 |
| injection flag reorders results | `injection_annotation` | 410659454602704241 |
| injection flag drops a flagged hit | `injection_annotation` | 8401137555291234470 |
| hybrid / multi-query reason precedence swapped | `evidence_signal` | 614517230818844322 |
| cursor hash ignores the strict scope set | `pg_strict_scope` | 4694158815066469429 |
| cursor hash covers only the first strict scope | `pg_strict_scope` | 6599700249346521784 |
| reordered-equal strict set treated as different (remove the sort in BOTH `cursor.ts` and `resolveStrictScopes`) | `pg_strict_scope` | 4821309725257484305 |

Notes: removing only one of the two sorts survives by design (each backs the other up; equivalent mutant). A made-up loader field (`payload_scopes`) survives because
the loader reads no payload; the loader mutant that matters is the extra-scope one above.

## Test plan (rule-testing.md)

Unit tests are the majority in every phase and carry the edge cases (rule 9). Integration tests are one or two per
adapter on the **isolated test DB** (rule 10, `tools/assert-safe-test-postgres.ts`): strict-scope SQL on every path,
the projects adapter, the identity migration and resolver, the graph store and known-entity load. E2E tests are
three at most (Phases 3, 7, 8), using public entry points only (rule 8). The per-phase ratio is stated above and
re-checked in Phase 8; a phase whose integration and E2E tests outnumber its unit tests is fixed before merge.
Laws (lexlegis) sit beside the pyramid: they are stateful property tests over real use cases, run by `just test-laws`, and are not counted as E2E. No sleeps and no wall-clock thresholds (rule 6): the hostile-input cost tests bound scanned characters by cap times the page limit (INV-I3).

## Security review

- **Strict scope is not authorization.** Scope tags are operator-set strings. Tenant isolation (RLS) and
  `access_level` remain the only boundaries. `fetch` and `related` are unfiltered, so a caller cannot rely on
  strict mode to keep other-project content out of a traversal. Strict includes `global` and untagged documents by
  design. Every description and the spec amendment say so (INV-S7, S10).
- **Strict fails closed (INV-S11).** A caller asking for strict never silently gets an unscoped result.
- **`knowhow://projects` disclosure.** Project names and scope tags are tenant metadata, visible to any principal at
  or above the Q7 level, regardless of that principal's document access. This is stated, not hidden. No container
  names, credentials, repository URLs or secret-presence fields are returned (INV-S7). Access is audit-logged.
- **Wire input.** `scope_mode` is a closed enum; `scopes` has explicit caps (20 entries, 100 characters, the projects tag
  charset, no control characters); the SQL uses typed bound parameters only; the cursor filter hash is
  size-bounded and an edited cursor can only mismatch.
- **Tags are not attacker-controlled.** INV-S10 audits every ingest path so payload content cannot choose scopes or
  mint `global`.
- **Detector as an attack surface.** CPU: linear patterns, a per-hit cap, so the request maximum is cap times the page limit (INV-I3); `fetch` scans up to a 100,000-character maximum and the blind spot beyond it is stated.
  Evasion is expected: the flag is advisory and absence proves nothing (INV-I6), and synthesis does not relax its
  fencing for unflagged hits (INV-I4). **Accepted risk:** an attacker can plant benign text that triggers false
  positives and teach agents to ignore the flag; the cost is a flag, never availability, because nothing is dropped.
- **Credential defaults (Phase 7).** `default_scopes` is admin-only, size-capped, member routes cannot set it, and it
  can never widen `access_level` or change the candidate set (INV-S9); an explicit request replaces it (INV-S8).
- **Deterministic extractor.** A hostile document can name a high-value known entity to create links the document
  does not support. Links carry the **source document's** trust and sensitivity (Phase 6c), so no trust is
  gained (INV-G7); the exposure of entity names is the same as the LLM path's; entity records are access-filtered
  independently of links (the 6c first read); the dictionary, name length and links per chunk are capped (INV-G8).
- **Cross-tenant.** Every new read stays tenant-scoped via the existing `SET LOCAL app.tenant_id`; two-tenant
  integration tests are named in Phases 2 and 3.
- **Not covered here (tracked):** rate limiting for heavier strict queries (existing limiters apply; no new one is
  planned) and the graph-retraction risks listed under Out of scope.
- **Logs** carry refs, kinds and counts, never content or query text.

## Compatibility and rollout

- All wire additions are optional and appear only when their feature applies (S2); existing clients and
  knowhow-axi versions ignore unknown keys, and knowhow-axi gets its renderer change in the same phase as each
  field so the CLI and server never disagree. The wiki consumer sees only additive optional fields.
- The cursor changes only when strict mode is used (INV-S6); in-flight default cursors stay valid across the
  deploy. Outstanding strict cursors are rejected after a rollback, which is stated in the spec.
- Flipping `SEARCH_SCOPE_FEATURES_ENABLED` or `IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED` mid-pagination changes
  ranking between pages (scopes are not in the non-strict hash), which can skip or repeat a result without an error;
  this is accepted and stated in the spec. Old knowhow-axi versions silently drop every new field (`scope_match`, `in_scope_count`, `evidence`,
  `injection_suspected`; A9), so the R5 guidance works through the CLI only after the axi release (S8); that is accepted
  because the fields are additive and the evidence and injection fields are advisory and default off.
- The only migration is Phase 7's, expand-only and nullable. `identity` and `indexing` both depend only on
  `tenancy`, so their relative order does not matter. No `indexing` migration is added.
- `module-graph.json` is unchanged (INV-G6); the new leaf is wired like `secret-shapes` so the self-hosted image
  build does not break.
- Rollout order on the dogfood instance: Phases 1-3 on (default-on switch); evidence in `observe` for a soak, then
  `expose`; injection annotation after the measured false-positive rate is reviewed; the deterministic extractor
  only for sources that passed the 6a gate. Change order across repos is S8. The managed SaaS host was dropped
  (2026-09-10), so only dogfood and customer self-hosted instances apply.
- A dependency failure (projects store down, detector error, evidence inputs) degrades that annotation to absent,
  counted and logged, and never fails the search (INV-O1; `lookupSourceMarks` is the precedent). The projects
  resource reports `unavailable` instead.

## Open questions

Recommended defaults are listed. Phase 0 records the owner's answers; none of these is decided by this plan.

| # | Question | Recommended default | Changes if the answer differs |
|---|---|---|---|
| Q1 | Strict scope: SQL predicate before `LIMIT` or a post-filter? | SQL predicate before `LIMIT`, every path (A2, A3) | A post-filter under-fills and breaks `has_more`; Phase 2 shrinks and INV-S5 becomes recall-limited |
| Q2 | Make `project` a required wire parameter? | No. Optional, plus a credential default (Phase 7) and tool guidance (Phase 3) | Required: a breaking wire change, a deprecation window, a client migration, and the cross-project use case is lost |
| Q3 | Strict scope set and coverage? | `knowhow_search` only; qualifies = caller-overlap, `global`, untagged, or a `note:` the caller holds; `fetch` never filtered; `related` unfiltered | Wider coverage adds `related` filtering and a fetch rule, each a new phase |
| Q4 | `in_scope_count` over the returned page or the whole overfetch pool? | The returned page | Pool-wide is more informative but varies with overfetch size and across pages |
| Q5 | Injection: annotate only, read-time, default off until measured? | Yes | Dropping or demoting needs a false-positive budget and an availability decision |
| Q6 | (Resolved by cutting the persisted flag.) | n/a | Reopen only if Phase 5's data justify a persisted flag |
| Q7 | Minimum `access_level` for `knowhow://projects`? | `internal` | `public` shows project names to the lowest tier; `restricted` hides the resource from most agents |
| Q8 | Graph gate thresholds (recall at least 70% of the LLM adapter, precision not lower, at least 50% fewer LLM calls)? | As written, pre-registered before the run | Changing them after the run is not allowed; change before 6a |
| Q9 | (Resolved by moving retraction to its own plan.) | n/a | The follow-up plan owns provenance design and backfill |
| Q10 | Which credentials get `default_scopes`? | `api_key` only | Agent keys or OAuth add a resolver and a registration field each |
| Q11 | Align the three abstention thresholds (`SynthesizeAnswer` 0.3, `SEARCH_LOW_SCORE_FLOOR`, the new evidence floor) later? | Leave all three, document them side by side, consolidate in a separate change once evidence is calibrated | Consolidating now touches the wiki Ask path and its tests |

**Recorded 2026-12-25 (Phase 0):** the owner said to implement the plan, so Q1-Q11 are decided as the recommended defaults in
the table above (Q6 and Q9 stay resolved by the cuts). Q7 is `internal`, Q8's thresholds are pre-registered as written, Q10
is `api_key` only. The specs carry them as normative text (see the Phase 0 Build record).

## Plan review log

- **Pass 1 (2026-12-25), seven parallel dimension agents.** Blocking findings and dispositions:
  - Architecture / compatibility: `EntityExtractor` adapters in `enrichment/` and `code-analysis/` would create a
    module cycle. **Fixed:** adapters live in `indexing/adapters`; no graph edge (A19, INV-G6).
  - Security / compatibility / scope: graph retraction lacked tenant tests, concurrency, backfill and dry-run, and
    was not asked for. **Moved out of this plan** with its requirements recorded (Out of scope).
  - Scope / architecture: the persisted write-time injection flag duplicated the read-time path and added a second
    source of truth. **Cut.**
  - Security: the projects resource disclosed more than the caller could query. **Fixed:** DTO allowlist, the Q7
    gate stated as disclosure, an unavailable state, audit log (INV-S7).
  - Security: `default_scopes` could affect authorization and its issuers were unclear. **Fixed:** INV-S9, admin-only
    issuance, `api_key` only, a read-side kill switch.
  - Security: detector cost not bounded per request. **Fixed:** per-hit cap, so request cost is cap times the page limit (INV-I3; pass 2 dropped the separate request budget).
  - Observability: silent annotation degradation. **Fixed:** INV-O1 and `search_annotation_degraded_total`.
  - Minor findings folded in: fail-closed strict (INV-S11), `note:` handling, existing injection pattern ids, one
    switch per feature (less sprawl), independent annotators, cursor and cap details, eval exclusion, leaf wiring,
    reuse citations, deferred the CLI `--project` flag and the admin picker.
- **Testing dimension (no blocking findings):** applied: golden and ranking snapshots captured pre-change (INV-S1, S2); the
  detector cost invariant rebuilt on the cap-times-page-limit bound plus a structural no-nested-quantifier test (INV-I3);
  named properties for INV-G3; the process-control nature of INV-G1 stated; per-phase `file::test name` records for the
  audit; integration tests narrowed to wiring (Phases 1, 5); strict with empty scopes defined; boundary, hostile-string,
  transport-gate and degrade tests added (Phases 2-5); a flag-off differential for Phase 6.
- **Pass 2 (2026-12-25), seven parallel dimension agents.** One blocking finding (testing): the deterministic
  extractor's trust and sensitivity inheritance and its hostile-dictionary cost had no invariant or test. **Fixed:**
  INV-G7 and INV-G8, a caps list and a literal-matching rule in 6c, and an entity-access first read. Minor findings
  folded in: the static code path is no longer moved behind the port (scope; no pre-refactor snapshot needed); 6c is
  structure-first with the dictionary matcher only if the gate needs it; no new detector kinds and no separate request
  budget (cap times page limit, with a stated `fetch` maximum); caps aligned to the existing `projects` limits (20/100);
  strict-check ordering against credential defaults defined; port conformance for `IndexQuery` implementations;
  `expose` with no floor downgrades instead of failing startup; migration-first and kill-switch startup log for
  Phase 7; adapter timeout and numeric caps for the projects resource; retraction-gap rollback stated for Phase 6;
  mid-pagination flag flips and old-CLI behaviour accepted in Compatibility; leaf wiring reworded to mirror
  `secret-shapes`; INV-S9 grep test dropped in favour of the behavioural pin; CI integration asserts structure only,
  with calibrated ranges asserted in the recorded eval. **Declined:** dropping the `observe` evidence mode (INV-E1
  needs it for the soak), the Q7 access setting (an owner question), and the identity kill switch (rollback
  independence).
- **Pass 3 (2026-12-25), seven parallel dimension agents. No blocking findings; verdict: ready to execute.** Minor
  findings applied: stale status line; the "static" adapter label and R13 wording; a `truncated` marker and one source
  for the projects caps; a dangling "A-recon" reference; old-CLI caveat widened to every new field; INV-O1 scope for
  the resource; Phase 7 golden test and an applied-default counter; provenance field for deterministic writes; a
  golden test that `evidence` is absent when off or observing; conformance suite covers every adapter's trust case; an
  injectable counting seam for the INV-I3 and INV-G8 tests; the Phase 8 audit table built from build records.

## What this plan did not verify

- Whether every indexed document type carries a project scope tag (A8 says not guaranteed); Phase 1's annotation
  exposes the gap instead of hiding it.
- The live dense-cosine distribution, the deployed embedder's range, and the live Layer 4 cost. All are Phase 0 or
  Phase 6a measurements, and none is assumed.
- Whether `tools/golden-set-search-eval.ts` already records per-query scores (the recon only grepped it).
- The SQL operator and index for `fact_context.scopes` overlap on the hybrid and multi-query paths (first read in
  Phase 2), and whether the project-level `scopes` field is authoritative (first read in Phase 3).
- The wiki JSON contract and the knowhow-axi tests that pin exact output keys were not read.
- `docs/rules/architecture.md` and `docs/rules/rule-testing.md` were read in full in this session; the specs were
  read only in part by the recon and review agents.
