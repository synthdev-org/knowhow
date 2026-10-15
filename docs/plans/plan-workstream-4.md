# Plan: Multi-altitude retrieval: summaries and communities as search candidates (Workstream 4)

**Status: Proposed (revised after /plan-review iteration 4, 2026-10-14; iteration 4 returned no blocking findings).** Sequences
`docs/specs/spec-multi-altitude-retrieval.md` (Draft, 2026-10-14) into 6 phases, **Phase 3c blocked on
the O1 follow-up spec**. That spec is the requirements source; this plan decides nothing the spec or
`docs/rules/architecture.md` has not. Built against `docs/rules/architecture.md` (rules 3, 5, 7, 11,
13, 14 matter most) and `docs/rules/rule-testing.md` (pyramid; rule 7 real Postgres for adapter tests;
rule 10 dedicated test DB), in the format of `plan-workstream-3.md`. Every "current state" claim was
checked against the tree on 2026-10-14.

**Why now:** Workstreams 2 and 3 are landed, so the eval spine can judge this change before it
defaults on. The batch jobs already run on the dogfood tenant (`dev`/`dev_personal` Doppler configs)
producing output nothing queries.

## Grounding and corrections (verified against the code)

- **Default `sourceTypes` is `["chunk","proposition"]`** (`packages/search/src/app/search.ts:73`).
  `SearchDeps.sourceTypes` already exists (`:83`, used at `:215`) and **no composition root sets it**:
  `main.ts:3057` and `wiki-admin-cli.ts:605` both construct `Search` without it.
- **Only three SQL arms exist** (chunk, proposition, summary; `SEARCH_CANDIDATES_SQL`,
  `pg-index-query.ts` ~`:360-430`). `community` is in `SUPPORTED_SOURCE_TYPES` (`:193`) with **no arm**.
  The summary arm applies a sensitivity filter from `s.metadata->>'sensitivity'` and **no** temporal or
  supersession filter (no fact_context row), by design (`spec-indexing.md` "Retrieval interplay").
- **`renderRef` throws on any type but document/chunk/proposition**
  (`packages/mcp-server/src/domain/refs.ts:13-31`; asserted in `refs.test.ts:15`). Turning on the summary
  arm today turns a search that hits one into a server error.
- **`GetRef` / `parseDetailRef` / `getDetail` are closed over three types**
  (`search/src/app/ref-codec.ts:31`, `get-ref.ts:33-36`, `ports.ts:589`, `dtos.ts:458`);
  `knowhow_fetch` type-guards the same three (`fetch-tool.ts`, `detail-types.ts`).
- **The `isRelatableRef` guard already excludes aggregates from `include_related`**
  (`search.ts:142-144`): no change needed there.
- **Wiki treats `ref.type` as an opaque string** (`wiki/src/app/citations.ts:28`, `get-page.ts:143`),
  so aggregate refs flow through its citations without crashing, but it shares the same `Search`
  instance, so the switches also change wiki search results. Phase 3 verifies this explicitly.
- **`LIST_SUMMARIES_SQL`, `LIST_COMMUNITIES_SQL` and the summary arm each repeat the same
  sensitivity `CASE` literal** (`pg-index-query.ts`). Adding two more copies would make five.
- **`parseEntitySelector` does NOT reject non-entity prefixes**: it treats any string without
  `entity:` as a bare entity name (`ref-codec.ts:60-71`). `knowhow_related("summary:<uuid>")` would
  resolve a bare name, not return `INVALID_ARGUMENT`. Phase 2 adds an explicit guard.
- **Neither `parseDetailRef` nor `getDetail` validates UUID shape**; `getDetail` binds the raw id
  to a `uuid` column. A non-UUID id likely raises a Postgres cast error rather than `NOT_FOUND`.
  Phase 2 adds a codec-level guard and a test against the *existing* chunk path to learn whether the
  defect already exists.
- **Community sensitivity is derived only from link `fact_context`** (`detect-communities.ts:244-245`,
  `pg-community-store.ts:35-44` `SELECT_LINK_SENSITIVITIES_SQL`). The community text is synthesized
  from entity names/types and child-community text, which that value does not cover: an entity
  extracted from a `confidential` chunk whose links are marked `public` yields a `public` community
  containing confidential content. Pre-existing (the wiki already reads communities); making them
  searchable widens exposure. **Open decision O1.**
- **The cursor does not carry `sourceTypes`** (`cursor.ts:200-211` `computeFilterHash`): flipping a
  switch or a mixed-env rolling deploy changes page 2's candidate set silently. Phase 3 fixes it.
- **`docker-compose.yml` lists neither `SEARCH_RERANK_ENABLED` nor `INDEXING_HYBRID_RETRIEVAL`**
  (verified 2026-10-14): both are silently ignored in compose-run environments. Pre-existing and
  adjacent: surfaced to the owner, not fixed here (Out of scope).
- **`search/app` test fakes are `{...} as unknown as IndexQuery`** casts: a missing
  `getAggregateDetail` is not a compile error. Phase 2 compensates with routing tests.
- **Three `Search` construction sites**: `main.ts:~3057`, `apps/server/src/tooling/wiki-admin-cli.ts:~605`,
  `tools/golden-set-search-eval.ts:~1360` (the earlier `:1193` is the `PgIndexQuery` site). Re-grep.
- **`tools/` cannot import `apps/server`'s composition root** (`tools/ranking-weights-from-env.ts`,
  `tools/eval-support.ts` document this and mirror config logic with a parity test). So a helper
  living in `apps/server/src/config/` is unreachable for the harness, the one site that decides the
  verdict.
- **The summary arm is a branch of the single dense statement**, planned on every search today
  (gated only by `'summary' = ANY($7)`). A fault in it already fails every search; enabling the
  switch adds no new fault class, only the data-dependent one. Spec Reliability/T7 as written was
  never true for it. See A2b.
- **`SELECT_DOCUMENT_DETAIL_SQL` has no sensitivity filter** (`pg-index-query.ts:500-504`):
  `doc:<uuid>` returns full content regardless of caller level. Pre-existing and not caused by this
  plan; surfaced to the owner, out of scope.
- **Entities carry no guaranteed document link**: `entities` has only nullable `source`/`source_id`
  (`0008_create_entities.sql:30-31`); `communities.entity_ids` is a UUID array. A community hit
  therefore may not map to a labeled document. The spec's assumption A3 is unproven for communities
  (Phase 5 spike).
- **The golden-set harness seeds through `DocumentIngest` only**, with layers 2/4 off and no
  `BuildRaptorTree`/`DetectCommunities` (`tools/golden-set-search-eval.ts:~1190-1260`), and constructs
  `PgIndexQuery` itself, so a new constructor/`Search` option must be plumbed there explicitly.
- **`docker-compose.yml` passes env vars through by explicit allowlist**
  (`:129-139`, with a comment that an unlisted var is silently ignored regardless of Doppler). Both new
  switches must be added there or they cannot be turned on in compose-run environments.
- **Migrations live in `packages/indexing/src/adapters/postgres/migrations/`** (latest `0019`). This
  plan expects no migration (Assumption A5 of the spec); Phase 3 verifies by `EXPLAIN`.

## Scope

**In scope**
- `getAggregateDetail` on `IndexQuery` plus `SummaryDetail`/`CommunityDetail` DTOs; `GetRef` routes
  `summary:` now (`community:` with 3c); `knowhow_fetch` renders it.
- A community arm in `SEARCH_CANDIDATES_SQL`, mirroring the summary arm (**stub, blocked on O1**).
- A `SEARCH_INCLUDE_SUMMARIES` kill switch (the communities switch arrives with 3c), default off,
  read by the composition roots and the eval harness.
- Per-source-type result-composition telemetry.
- Harness extension: seed Layer 3 (Layer 4 with 3c), aggregate-hit judgment, paired before/after run, recorded
  verdict.
- Spec amendments (`spec-search.md`, `spec-mcp-server.md`, `spec-indexing.md`) and doc closure.

**Out of scope** (named, with where each is tracked)
- Map-reduce/global answering over `ListCommunities` and a graph-shaped MCP tool: spec Out of scope,
  trigger recorded there.
- Incremental RAPTOR/community recompute: `spec-indexing.md` Post-MVP.
- Aggregate `fact_context` aggregation, lexical `fts` columns for aggregates, Leiden refinement:
  spec Out of scope.
- Enabling the batch jobs on `stg`/`prd`: an ops/cost decision, not this plan (see A6).
- Gating CI (`--gate` + baseline): unchanged from Workstream 3's Out of scope.
- Invalidating aggregates on document delete/reclassify: O2 settled as accept-and-record; not built here.
- Fixing how community sensitivity is derived: O1 settled as a separate follow-up spec; 3c waits on it.
- Fixing the dense arm's scale behavior at 500k chunks: Workstream 5's lead; this plan must not
  worsen it (Phase 3 measures).

## Decisions settled 2026-10-14 (owner delegated: "settle everything"; recommendations adopted)

- **O1: community sensitivity derivation. SETTLED: defer the community arm, ship summaries
  first.** The community arm (Phase 3c) stays in this plan's scope but is **blocked** until a
  separate spec fixes how a community's sensitivity is derived (from member entities' source
  chunks, which needs reliable provenance; today `entities.source`/`source_id` are nullable). No
  fail-closed floor is adopted. Trigger to unblock: that spec is accepted and existing communities
  are rebuilt under it. Until then no community switch or arm exists, so no known bypass ships. This narrows the earlier
  "both query-reachable" decision in *sequencing*, not in intent.
- **O2: staleness and deleted content. SETTLED: accept on dogfood; record before managed.**
  Aggregates may outlive a deleted or reclassified member until the next batch run (default 6 h,
  unbounded for a tenant whose job failed or is unconfigured). No invalidation is built here.
  **Condition:** enabling any aggregate switch on the managed instance requires a recorded decision
  on invalidation (delete/reclassify invalidating `summaries.chunk_ids` referents, or a live-member
  join) first. `stg`/`prd` have the batch jobs unset today, so no managed tenant is exposed.
- **A6: cost line. SETTLED: yes.** Phase 1 adds to the spec: no new per-query LLM calls; aggregate
  content bounded by the existing AXI preview truncation; Phase 5 records a token-per-response delta.
- **Compose passthroughs. SETTLED and DONE** (not deferred): `SEARCH_RERANK_ENABLED`,
  `INDEXING_HYBRID_RETRIEVAL` and `INDEXING_RECURRING_WINDOWS` were missing from
  `docker-compose.yml`'s allowlist and are now listed (found during this plan's review; the third
  was found while fixing the first two). Unset on the host leaves the code default in force. Doppler audited
  2026-10-14: all three are unset in `dev`, `dev_personal`, `dev_gamingpc`, `stg` and `prd`, so the
  change flips no live behavior.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls an implementer may override; none changes a module boundary.

- **A1: `getAggregateDetail` is a new narrow method on `IndexQuery`, not a widening of
  `getDetail`'s union** (`architecture.md` "Designing for extraction"), returning
  **`SummaryDetail | null` now**; `CommunityDetail` widens it in 3c. `SummaryDetail` lives beside
  `SummaryArtifactSummary` in `packages/indexing/src/domain/dtos.ts:591` (barrel-exported from
  `packages/indexing/src/index.ts`); `search` only imports it. The summary row→DTO mapping is an
  inline 4-field lambda in `listSummaries` (~`pg-index-query.ts:1393-1398`): a small new helper
  extracted from it, not a pre-existing reusable mapper.
- **A2: the community arm is a separate guarded query, designed after O1** (3c stub).
- **A2b: spec Reliability/T7 are amended honestly in Phase 1** to scope the degrade requirement to
  arms executed as separate guarded queries. The summary arm shares the dense statement's failure
  semantics, as it already does today. *Override option:* guard the summary arm too (a second round
  trip, moving shipped SQL).
- **A3: switches are env vars read at process start** (`=== "true"`, restart to apply; flip all
  replicas together). **Only `SEARCH_INCLUDE_SUMMARIES` lands now**; `SEARCH_INCLUDE_COMMUNITIES`
  arrives with 3c (no env var, compose entry or fingerprint path for an arm that cannot run).
  `buildSearchSourceTypes({includeSummaries})` lives in the **`search` package** beside
  `DEFAULT_SEARCH_SOURCE_TYPES` (`packages/search/src/app/search.ts:73`), exported from its barrel;
  each root, **including the harness**, reads the env var and calls it. No mirrored parser, no
  parity test.
- **A4 (decision, owner-visible): the shipped summary search arm's missing-`sensitivity` default
  changes from `internal` to `confidential`** (search newly reaches it; a keyless summary must not be
  shown below the level the store would have written). Mechanics: `FALLBACK_SENSITIVITY` moves to
  `packages/indexing/src/domain/raptor-sensitivity.ts` (beside `maxSensitivity`; today a private
  duplicate at `pg-raptor-store.ts:74` and `domain/community-sensitivity.ts:37`), and **both**
  existing files import it (relative imports, no barrel export, rule 14 unaffected). It is a
  string-literal `as const`, with a unit assertion that it is one of the four tiers before it is
  interpolated into SQL. One hoisted fragment `SUMMARY_SENSITIVITY_EXPR_SQL` serves both occurrences
  in the arm (~`:415`, `:430`) and `getAggregateDetail`. `COALESCE` applies to a **missing key
  only**: an unknown or empty-string value reaches the rank `CASE`, yields `NULL`, and is hidden
  (tested for both). Update the stale header comment (~`:664`) and the doc comment at
  `community-sensitivity.ts:33-37` ("mirrors `pg-raptor-store.ts`'s own `FALLBACK_SENSITIVITY`").
  Reverting A4 after deploy re-exposes keyless summaries to `internal` callers (stated in the rollout
  note). The test at
  `pg-index-query.integration.test.ts:1728` is **rewritten**. `LIST_SUMMARIES_SQL`/
  `LIST_COMMUNITIES_SQL`/`:766` stay on `internal` (wiki-only readers): two defaults for one column
  in one file, deliberately, a **tracked** roadmap doc-debt line. *Override:* revert the arm and apply
  `confidential` to `getAggregateDetail` only.
- **A5: aggregate hits are judged via their members** (spec A3), extending `resolveDocumentId` /
  `rankedDocLabels` (`tools/golden-set-search-eval.ts:956,985`, exported for a unit test) and
  bypassing the `[[DOC:]]` marker fallback for aggregates. Community judgment deferred with 3c.
- **A6: the spec's Cost section is adopted** (settled above).
- **A7: member refs on `knowhow_fetch` are capped silently at 200**
  (`AGGREGATE_MEMBER_REF_CAP`, module-local, not exported) with the number stated in the tool
  description; **no truncation flag** (a flag adds a wire field and, computed pre-filter, an oracle
  for hidden members; the smaller form has neither). No new truncation code for search results (the
  AXI preview is verified to apply).
- **A8: member refs are filtered in one tenant-scoped batch query over `chunk_ids`** that
  **composes the existing fragments** `SENSITIVITY_FILTER_SQL` (`:339`), `SUPERSESSION_FILTER_SQL`
  (`:346`) and `SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL` (`:330`). They hard-code the `fc` alias and
  params `$2,$3,$4,$8,$9,$10,$11`. The member query is **not** forced to bind `$1..$11`: it builds its
  **own** param list, numbering the fragments' slots consistently (and building the temporal predicate
  through `temporalWindowPredicateSql("$3","$4","$11","$9","$10")` as the arms do) so no unreferenced
  untyped slot exists (a Postgres inference error); `$9` comes from the adapter's recurring-windows
  field. The `fact_context` join reuses the chunk arm's predicate verbatim
  (`fc.subject_type='chunk' AND fc.subject_id=c.id AND fc.tenant_id=…`, `:371`). Inner join to `chunks` (tenant-scoped, so
  deleted or stale ids are not emitted) and to the chunk's `fact_context` row (one row per chunk,
  asserted or `DISTINCT`ed; a chunk with no row is excluded, fail closed); stable `ORDER BY`;
  `LIMIT 200`. **The aggregate row and the member read share one
  `withTenantScopedConnection` transaction.** SQL is kept over the existing JS twin
  `PgIndexQuery.passesHardFilters` (private, `:~1207`) because `LIMIT` pushdown over tens of thousands
  of ids is the reason; the member-filter integration cases below pin the SQL's behavior, and a code
  comment points at the twin. No separate parity test (it would police a path not used).
  **Filter context pinned** to what `knowhow_fetch` uses for a chunk (`asOf` = now,
  `includeExpired = false`, `includeSuperseded = false`); it is strictly narrower than any search
  caller's, so it can only hide members (documented as intended). The member filter is **not a content
  boundary** (summary text still embeds hidden or deleted members, O2) and the tool description does
  not claim it is. `RELATED_ENTITIES_FOR_SQL` (~`:617`) is the existing `unnest` precedent.
- **A9: wiki and `SynthesizeAnswer` share the switch** (one `Search` instance); stated in the
  rollout note, not measured by a dedicated run.
- **A10: UUID validation is a private, anchored (`^…$`), case-normalized `isUuid` in `ref-codec.ts`
  for the NEW prefixes only**, an acknowledged third copy of the pattern at `pg-conflict-admin.ts:133`
  and `pg-usage-query.ts:108` (`search/app` cannot import adapters; a shared non-module leaf, like
  `crypto/`/`framing/`, is recorded debt). The validated, normalized id is the one bound to `$1::uuid`.
  Existing `doc:`/`chunk:`/`prop:`/`entity:` paths are not touched: if a **recorded manual check in the PR note** (not a committed test) confirms a cast
  error there, it is filed as its own finding, not fixed in this plan.
- **A11: scope/environment/region narrowing is relevance, not a boundary, for aggregates**;
  stated in the tool description.
- **A12 (revised): the `sourceTypes` guard folds into the existing cursor `filterHash`, with no new
  cursor field and no new assert.** `HardFilterContext` gains an optional `sourceTypes?:
  EmbeddableSourceType[]`; `computeFilterHash` (`packages/search/src/domain/cursor.ts:200`)
  serializes it **whenever it is present**, **sorted and de-duplicated**, appended **after**
  `includePastExpired` (`JSON.stringify` is key-order dependent, pinned by a golden-hash test).
  **Layering:** `search/domain` must not import `DEFAULT_SEARCH_SOURCE_TYPES` from `search/app`
  (outward dependency, rule 2), so the *caller* decides: `search.ts` leaves `sourceTypes`
  `undefined` when the effective set equals the default **as a set**, and sets it otherwise.
  **Ordering (a pagination-breaking trap):** it is set on **`baseHardFilterContext` at `search.ts:~173`**
  (before `resolvePageState`), **not** by copying the `includePastExpired` override at `:~199`: decode
  (`:411`, `decodeCursorForContext(opts.cursor, baseHardFilterContext)`) runs *before* that override
  while mint (`:~521`) runs after it, so an override at `:199` makes every non-default page-2 request
  fail. `decodeCursorForContext`'s `Omit<HardFilterContext,"includePastExpired">` already carries the
  optional field. Consequences: default-set cursors hash byte-identically; a cursor minted under a
  different set is rejected by the existing check; nothing about `sourceTypes` is carried in or read
  from the cursor payload (nothing to forge or bound). The comments that state the hashed field set are updated: `cursor.ts:~18`, the `computeFilterHash`
  doc block (`:~190`, which describes omit-when-false), `query-context.ts:~60`, and the `search.ts:~170`
  note that only `includePastExpired` is overridden; `decodeCursorForContext`'s mismatch message
  (`:~431`) gains "source types". **Recorded deviation from the rerank
  precedent** (`search.ts:~265-276`): a switch flip, including an incident rollback, hard-fails
  in-flight page-2 requests with `INVALID_ARGUMENT` once; clients that retry from page 1 recover, and a
  mixed-version fleet gives the same alternating error until all replicas converge.

## Phase 1: Spec amendments and reconciliation (docs only, no code)

**Why first:** the spec is Draft and this plan's code phases rely on three of its statements being
true; two are not (see A2, and the spec's Reliability/T7 wording).

- Move `spec-multi-altitude-retrieval.md` Draft → Accepted on owner sign-off, recording the
  O1 and O2 decisions and, on a yes, the A6 cost line. Amend Reliability/T7 per A2b (degrade requirement scoped to separately guarded arms; the summary
  arm shares the dense statement). This is an explicit, owner-visible amendment, not a silent one. Add the spec's risk R4 (community sensitivity derivation) and the A8
  member-ref filtering to its requirements.
- Apply the spec's "Amends" list: `spec-search.md` (v1 `sourceTypes` + Phasing row + "Candidates
  without fact-context rows"), `spec-mcp-server.md` ("Identifier scheme": add `summary:`/`community:`,
  `GetRef` support), `spec-indexing.md` ("Retrieval interplay": community arm now exists).
- **Reconcile the spec with the plan's narrowing, explicitly (enumerated, not "wherever"):** spec In
  scope items 1 (community arm), 4 (per-source-type switches) and 5 (seed Layers 3 and 4) and the
  Priority "Must: community arm"; R-4 and R-5 ("both switches"); R-8..R-11 (`community:` prefixes and
  description); R-13 ("Layers 3 and 4"); the Performance budget ("both switches on", "community arm
  adds one scan"); the Phase 1/2/3 acceptance wording and the "accepted when Phases 1-3 verified"
  sign-off; T2/T3/T5/T7/T8/T12/T13 community or aggregate wording. Also correct the normative
  sentence at `spec-indexing.md:~1500-1506` ("communities record the most restrictive sensitivity among
  their member chunks"), which O1 shows is false for communities, and word "community arm planned,
  blocked on O1" (not "now exists"). Name the further amendment targets: `spec-mcp-server.md`
  `:~98-105` (fetch ref prefixes), `:~149` (ref-prefix rule), `:~364` (fetch view list);
  `spec-search.md` `:~460-463` (GetRef closed over three types), `:~500-515` (cursor filterHash
  field set and payload); and add the A4 default change and the A7/A8 member cap and filter to
  `spec-search.md`/`spec-indexing.md`. Narrowing detail: the Reliability text is already
  amended (A2b), so only the **T7 row** is reconciled; amend **T10** and the Testing preamble
  ("one E2E") to the integration test; and mark the community requirement text as **blocked on
  O1** wherever it still reads as in scope (R-1/R-2 community half, R-5's communities switch,
  the Rollout "both switches" line, Phase 2 "Community arm + switches", Phase 3's go bar and
  acceptance, T5/T7). Phase 1's acceptance ("no statement contradicting the plan") cannot pass
  otherwise.
- Index the new spec in `docs/documentation_index.md` (the only index edit in this plan).
- Record two roadmap doc-debt lines: **`doc:<uuid>` fetch applies no sensitivity filter**
  (`pg-index-query.ts:500-504`; pre-existing, high, independent of this plan, needs an owner and a
  ticket) and the `LIST_*`/`:766` `internal` default inconsistency (A4).
- Commit the three-line `docker-compose.yml` passthrough change (already made) **with Phase 3a**, or
  the compose acceptance check silently fails against a clean checkout.

**Tests:** none (docs). Review by the owner.

**Observability & rollback:** n/a; `git revert`.

**Acceptance:** the three specs and the new spec contain no statement contradicting the plan; owner
has recorded O1, O2 and the A6 choice.

## Phase 2: Reference and fetch plumbing (no behavior change while switches are off)

**Why second:** the summary arm already exists and `renderRef` throws, so no switch may be turned on
anywhere before this lands (spec "Rollout": order is load-bearing).

- `indexing/domain`: `IndexQuery.getAggregateDetail(req): Promise<SummaryDetail | null>` (A1),
  exported from the barrel (rule 14). Community half waits for 3c.
- `PgIndexQuery.getAggregateDetail`: tenant-scoped via `withTenantScopedConnection`; A4's
  fragment; member refs per A7/A8; absent and filtered both `null`.
- `search/app` (`packages/search/src/app/ref-codec.ts`): `summary:` via a **separate** parse path
  (`parseDetailRef` keeps returning `DetailRefType`; update its error text, `:42`); `isUuid` (A10) →
  `InvalidRefError` → `INVALID_ARGUMENT`; `GetRef.execute` routes `summary:` to
  `getAggregateDetail`, same retry and `NotFound` mapping; return union and barrel exports widen.
  `mcp-server` stays off `@knowhow/indexing` (module-graph): the new type arrives through the
  `search` barrel and `detail-types.ts`'s `Extract<DetailResult, …>`.
- **R-10 on every ref-accepting surface**, enumerated from `tool-registrations.ts`: `knowhow_fetch`
  (`ref`, accepts `summary:`), `knowhow_related` (`entity_ref`) and the `knowhow://graph/{ref}`
  resource (which routes through related-tool, so one shared prefix table and one resource test, not
  three suites). The latter two reject a uuid-shaped `summary:`/`community:` as `INVALID_ARGUMENT`;
  bare names (including `summary report` and a non-uuid `summary:x`) still resolve. The guard is exact and
  case-sensitive; variants (`Summary:<uuid>`, a leading space, `summary%3A<uuid>` on the resource,
  guard run after URL decoding) fall to a bare-name lookup and yield `NOT_FOUND`/`INVALID_ARGUMENT`,
  never a 500 (one test each).
  `knowhow_search` takes no ref.
- `mcp-server`: `refs.ts` maps `summary`; `detail-types.ts` guard; `fetch-tool.ts` renders
  `WireSummaryDetail` (members capped at 200, no flag) and widens
  `WireFetchOutput`; `knowhow_search`/`knowhow_fetch` descriptions document the prefix with an
  example, A11, and the cap of 200; it also states that aggregates carry no trust-tier or
  `fact_context` signal and may fold text from lower-trust sources.
- `SearchQueryOutcome`'s new field (3a) is **optional** (fakes and the harness build it literally).
- `search/app` fakes are `as unknown as IndexQuery` casts: **one** aggregate-routing test plus
  `tsc -b` over `wiki`, `mcp-server`, `apps/server` and `tools/` after the union widens (not a case
  per GetRef-reaching test).

**Tests:** unit-heavy, per `rule-testing.md`. Unit: `renderRef` (summary renders; unknown still
throws) (T1); codec cases incl. `""`, `"../x"`, a 10 KB string, a trailing-newline UUID, a non-UUID,
upper/lower case (the guard stops these before the adapter, so unit-level); `fetch-tool` over the
widened union (no fallthrough to the "unrecognized shape" throw); R-10 negative case per surface
above with the bare-name regressions (T11); tool-description content (T12); TOON round trip incl. the
omitted flag (T2). Integration (one adapter, real Postgres, `insertSummary` at
`pg-index-query.integration.test.ts:282`): present/absent/filtered/cross-tenant, `null` for absent
and filtered alike with a `GetRef` unit test asserting identical `NOT_FOUND` for `null` (T3); A8: one
case each for a superseded, a temporally expired, a sensitivity-filtered, and a no-`fact_context`
member; an empty `chunk_ids`; exactly 200 and 201 visible members (the 201st is not returned); a cross-tenant and a
deleted-chunk id inside one summary's `chunk_ids` emit nothing; a **level-2** summary whose member
summary is more sensitive than its siblings is hidden from a lower-level caller; temporal cases use fixtures far in the past/future (no clock seam is assumed). `insertSummary` (`:282`) hard-codes `chunk_ids '{}'`, so it is extended with a
`chunkIds` option.

**Observability & rollback:** no new metric; existing `knowhow_fetch` error taxonomy. Rollback is a
revert; nothing calls the new method while the switch is off. The `knowhow_related` guard is the one
shipped-tool behavior change with the switch off (an entity literally named `summary:<uuid>`).

**Acceptance:** with the switch off the full existing suite is unchanged; `knowhow_fetch` on a
seeded `summary:` ref returns content; a filtered and an absent ref return identical `NOT_FOUND`.

## Phase 3: Switch, cursor safety, batch-job visibility

**Why third:** depends on Phase 2. Summaries are not held by O1. Note "deploys inert" is true for
search behavior only: the job-visibility wiring is new logging behavior on dogfood immediately
(log-and-swallow by design).

### 3a: Switch, composition, cursor (summaries)
- A3: `buildSearchSourceTypes` (search package); each root and the harness read
  `SEARCH_INCLUDE_SUMMARIES` (`=== "true"`) and pass `SearchDeps.sourceTypes`. Re-grep the three
  `Search` construction sites (`main.ts:~3057`, `apps/server/src/tooling/wiki-admin-cli.ts:~605`,
  `tools/golden-set-search-eval.ts:~1360`).
- A4: apply the `confidential` fragment to the summary arm (both occurrences); rewrite the `:1728`
  test.
- A12: set `sourceTypes` on `baseHardFilterContext` at `search.ts:~173` (see A12 for why not at
  `:199`), `undefined` when the set equals the default.
- **Batch-job visibility (required by O2).** `BuildRaptorTree.execute` clears the tenant's
  summaries first, swallows per-cluster failures (`onClusterFailure(level, error)`, no tenant, one
  shared instance) and returns `{levelsBuilt, summariesCreated}` normally, so neither `onTenantError`
  nor the result alone separates an empty corpus from a total failure. **Extract the wiring into
  `apps/server/src/jobs/raptor-job-visibility.ts`** (a precedent for the *directory* only:
  `tenant-entitlement-reconciliation.ts` lives there because it holds several modules' ports, while
  this factory holds none), a plain factory taking a logger and returning
  `{onClusterFailure, wrap, onTenantError}`; it imports only types from `@knowhow/*` (never
  `BuildRaptorTree`) and is a closure object, not a class; `main.ts:~2167-2183` only calls it
  (`main()` itself is not unit-testable). The factory holds closure state `{tenant, failures}`; `wrap`
  sets `tenant`, zeroes `failures`, runs `execute` in `try/finally` (state reset even when `execute`
  rejects after `clearSummaries`), then logs. **Valid because exactly one `RaptorScheduler` is
  constructed and its `tick()` is sequential and non-overlapping** (`tickInFlight`,
  `packages/indexing/src/adapters/scheduler/raptor-scheduler.ts:~119`). Per-run line: tenant,
  `levelsBuilt`, `summariesCreated`, `failures`, ISO timestamp; **info** when `failures === 0`
  (including an empty corpus), **warn** when `failures > 0 && summariesCreated > 0`, **error** when
  `failures > 0 && summariesCreated === 0` (the emptied-set case). **The result is read defensively**
  (`execute` is typed `Promise<unknown>`; a non-object or malformed result takes a defined branch,
  not a silent info). **`onTenantError` logs at error level with its own grep-able string, distinct
  from the run line** (the rejection path produces no run line). **Logging must not break the
  scheduler:** every log call and the `onTenantError` handler are wrapped log-and-swallow, because
  `onTenantError` is invoked inside `tick()`'s `catch` and a throw there escapes as an unhandled
  rejection and aborts the remaining tenants. **Log hygiene:** log `error.name`/status class and a
  truncated message only, never `error.cause`, response bodies or cluster text (provider errors can
  echo tenant content up to `confidential`); tenant id, counts and timestamps are fine.
  `onClusterFailure` is a `BuildRaptorTreeDeps` field (`build-raptor-tree.ts:58`), so the closure is
  declared before `new BuildRaptorTree`. No scheduler change, no new metric.
- **Emptied-set window, operated not hidden:** a failed run has already cleared the tenant's set, and
  `RaptorScheduler.start()` only calls `scheduleTick(…, intervalMs)` (`raptor-scheduler.ts:~84-92`):
  **it does not tick immediately**, so a restart does *not* rebuild the set and restarts the full wait.
  Search falls back to chunks and propositions meanwhile. The honest remedies are to **lower
  `INDEXING_RAPTOR_INTERVAL_MS` and restart** (the rebuild then runs at *restart + the new interval*,
  not at restart, and the interval must be restored afterwards because every tick clears and
  re-summarizes with LLM spend), or accept the wait (default 6 h). Note also that search sees a
  partial or empty set for the whole duration of a successful run (LLM-bound, minutes to hours on a
  large tenant); the run line's timestamp is its end time. An immediate first
  tick is a scheduler change and is out of scope; it is recorded as a follow-up in the operator note.
- **Startup line** (`console.info("server: …")`): effective `sourceTypes`, and an explicit
  **"summaries enabled but RAPTOR job not enabled"** warning (the wrapper exists only inside
  `if (indexingConfig.raptor.enabled)`, so with no tenants configured there is no staleness signal at
  all). Compose acceptance on the deployed host is that line plus `docker compose config` with the var
  exported; `SEARCH_INCLUDE_SUMMARIES` is added to the compose allowlist as an explicit checklist item.
- **Telemetry (cut first; must not gate rollout):** `SearchQueryOutcome.resultCountBySourceType`
  (optional); `search_result_source_type_total{source_type}` increments by **count** per first
  page, `"knowhow.tenant_id"` as `search_query_outcome_total`, `source_type` a closed four-value enum.
  Zero is ambiguous (switch off vs emptied set): read with the startup and job lines. No arm-level
  error metric for summaries (A2b).
- **Operator note:** `### 8. Retrieval switches` under "Decisions" in `docs/ops/hosting.md`
  (precedent `### 7. Rollback after a Phase 4 cutover`, `:219`) plus a Decision-log entry (`:344`),
  four bullets: restart to apply and flip all replicas together (page-2 cursors invalidate once;
  retry from page 1); the exact job-log strings to grep and the emptied-set remedy above; the
  wiki and Ask share the switch (A9); rollback is unset + restart (not instantaneous), existing
  summaries stay in the DB harmlessly, `INDEXING_RAPTOR_TENANT_IDS` must also be unset to stop the
  clearing job (`raptor.enabled` derives from it alone, verified; **3a also checks which other
  schedulers share that tenant list** (`main.ts:~2893` resolution) before this is documented as the
  lever, since unsetting it may stop more than RAPTOR), zero created with zero failures is either an
  empty corpus or zero clusters (check the chunk count), per-tenant staleness is visible only through
  the job line, and any future managed enablement must add the error-level job line to the managed
  alert set (hosting.md section 6).

**Tests (3a):**
- *Unit:* `buildSearchSourceTypes` (`off` deep-equals `DEFAULT_SEARCH_SOURCE_TYPES`, order
  included; **R-4 pure-function equality lives here**; invalid env values leave the default; the
  env read is a **pure function of an env record** exported from the `search` package (no
  `process.env` access there), so the roots and the harness share one tested parse);
  cursor: default-set hash unchanged from a golden value, a different set rejected, set-equality
  under reorder/duplicates, empty and unknown-type arrays, legacy cursor under the default set
  accepted; **a `Search`-level same-config mint-then-decode (page 1 → page 2) under a non-default set
  succeeds** (the ordering trap), and under a different set is `INVALID_ARGUMENT`; `toHardFilterContext`
  pinning test updated; `resultCountBySourceType` and the counter (closed enum, increments by count);
  the **extracted job factory** (zero created + zero failures logs info; zero created + failures logs
  error; partial logs warn; tenant correct across sequential tenants; state reset after a rejecting
  `execute`; a throwing logger/`onTenantError` does not escape and the next tenant still runs; error
  logging excludes `cause`/body); AXI preview truncation applies to aggregate results (A7);
  `Search` ranking with null-`fact_context` candidates: neutral multipliers, rerank pass-through, an
  aggregate (1.0) against a demoted current fact (R1 lower-level detector), finite score (R-6, T8).
- *Integration (real Postgres, `pg-index-query.integration.test.ts`; state only what is new,
  summary-arm sensitivity/isolation cases already exist at ~`:1657-1760`):* the **rewritten**
  keyless case (`internal` caller does not see it, `confidential` does), an unknown-tier and an
  empty-string `sensitivity` are hidden, and `public`/`internal` boundary cases; ranked output from
  the real statement with `sourceTypes` defaulted equals the output with the switch off (the statement
  text changes via A4, so this runs against the real statement; the empty-tenant case is folded into
  this one test); **hybrid on with a summary hit that has no lexical rank** stays present with a
  finite score (extend the hybrid describe, ~`:2600`); a reclassified-member case recording the R2
  window (T15).
- *Integration, replacing the E2E (T10), decided:* in
  `apps/server/src/__tests__/*.integration.test.ts` (search depends on indexing, so only the
  composition root may wire both; the suffix is what `vitest.integration.config.ts` and its rule-10
  guard pick up). Ingest through `DocumentIngest`; build the real `BuildRaptorTree` through the
  `@knowhow/indexing` barrel with a **locally inlined stub `ClusterEngine`** (one non-empty cluster; a
  one-liner, `makeClusterEngine` in `build-raptor-tree.test.ts:50` is not importable), a **hand-rolled
  stub `Enricher.summarizeCluster`** (m8/m14/m20 each hand-roll a throwing copy; nothing shared), and
  a **deterministic embedder** whose summary vector is near the query vector. Drive it through
  **`RaptorScheduler.tick()`** (public, "exposed directly") with the extracted job wrapper so the
  scheduler → wrapper → use-case path is exercised; then `Search` → `GetRef`. Three `it`s over one
  shared seed (rule 3): the aggregate is in page 1; it is fetchable; a more-sensitive member hides it
  from a lower-level caller and `getAggregateDetail` returns `null`. Assertions are wiring only. There
  is **no E2E for aggregates**, stated in the traceability table, and spec T10 is amended in Phase 1.

**Acceptance:** switch off: ranked output unchanged (automated, above); switch on against a seeded
tenant: aggregates appear and are fetchable; a run with failures and zero summaries logs at error; the
startup line shows the effective set and the not-enabled warning when applicable.

### 3b: Measurement
- `EXPLAIN (ANALYZE)` of the real statement with the summary arm requested, at golden scale, on the
  **dedicated test database (rule 10), never dogfood**, to confirm the no-migration assumption (spec
  A5); and one run of the A8 member query against a synthetic summary with ~50,000 `chunk_ids`, to
  bound the per-fetch cost (an unprivileged caller can repeat it); if it exceeds ~250 ms, a scan cap
  on the `chunk_ids` slice is a follow-up (members beyond it are not considered). The 500k-chunk dense-arm run is
  Workstream 5's lead and is **not** repeated here.

### 3c: Community arm (**blocked on the O1 follow-up spec; stub**)
Separate guarded query mirroring the summary arm; must never run with its switch off
(`SEARCH_INCLUDE_COMMUNITIES` arrives here); own tests (sensitivity incl. content outranking link
sensitivity, tenant isolation, a real-Postgres forced-error degrade, community fetch/judgment).
Design details (savepoint helper, statement timeout, merge inside `dense()`, outcome counter) are the
follow-up spec's job.

## Phase 4: Harness extension (can start in parallel with Phase 2)

**Why here:** the evaluation is the highest-risk unit (the harness has never seeded Layer 3); starting
early surfaces that without waiting on Phase 3.

- **Rule 10 first:** the harness has only a `POSTGRES_DB` presence check (~`:1137`), and
  `BuildRaptorTree.execute` begins with a destructive `clearSummaries`. Call the
  `tools/assert-safe-test-postgres.ts` guard (a synchronous `setup()` that throws only when
  `POSTGRES_DB === "knowhow"`) **before** seeding; the seeding entry in the script-shaped `main` is **extracted into a callable
  function** so a unit test can assert the guard runs before any seeding or `clearSummaries`.
  Stated plainly: it is a weak guard (any other DB name passes); a stricter allowlist in that file is
  a follow-up, not this plan.
- Spike (timeboxed): construct `BuildRaptorTree` with the adapters `main.ts` uses
  (`PgRaptorStore`, `UmapGmmClusterEngine`, the live-LLM `Enricher`), all confirmed exported from the
  `@knowhow/indexing` barrel (rule 14); run the job once after seeding; record seeded counts per layer
  (R-13). The wiring is copied and the drift risk recorded; Phase 3a's real-`BuildRaptorTree`
  integration test bounds that drift to the live-LLM and `UmapGmmClusterEngine` wiring.
- Aggregate-hit judgment (A5): a summary hit is relevant iff any member chunk's document is labeled
  relevant via `GetRef`, counted once at the best-ranked relevant document and deduplicated with
  direct chunk hits. Per-source-type precision and overlap rate (T16) in the report.
- Plumb `buildSearchSourceTypes` into the harness's `Search` construction; a unit test asserts the
  plumbing reaches `searchCandidates`. `PgIndexQuery` takes no source-type option (the set travels
  per request via `Search`), so nothing is plumbed there.
- Paired design (spec A4): one seeded tenant, aggregates off then on over the same data.

**Tests:** unit tests for the judgment function (incl. zero resolvable members, a member in an
unlabeled document, `GetRef` `NOT_FOUND` mid-judgment), the report shape (T9, T16), and the temporal
top-1 flip comparator (T14). The live seeding is exercised only by running the harness.

**Observability & rollback:** harness output only. Rollback: revert `tools/`.

**Acceptance:** the harness seeds Layers 1-3 on the golden corpus behind the rule-10 guard; the
report lists layers seeded and per-source-type metrics; the judgment rule's behavior on a fixture
with a known summary → document mapping is asserted.

## Phase 5: Evaluation and recorded verdict

**Why here:** needs Phase 3 (switchable arms) and Phase 4 (seeded corpus + judgment).

- Run paired aggregates-off/on on the seeded golden tenant (live LLM, as Workstream 3 Phase 6; ~2 h
  seeding cost, one-off). Record what the harness already emits plus the go-bar metrics: NDCG@10 and
  MRR overall, broad and temporal strata, p95 latency, a token-per-response delta (A6), aggregate
  share of top-10, overlap rate (R3).
- Apply the spec's go bar verbatim (broad NDCG@10 +.02 or more; aggregate NDCG@10 and MRR each drop <
  .01; temporal NDCG@10 drop < .01 and no temporal top-1 flips current → superseded/expired (R1/T14);
  p95 within 10%).
- Scenario T14 is executed here (a temporal-stratum query with a superseded older summary). T15's
  deterministic case already ran in Phase 3a.
- Write the verdict, figures and open issues into `docs/roadmap.md` (R-15/T17) before any default
  changes.

**Tests:** the evaluation is the test; the report is the artifact (raw JSON local-only, figures
recorded, per Workstream 3's convention).

**Observability & rollback:** none new.

**Acceptance:** roadmap carries a go or no-go against the bar with the numbers, for summaries.
Communities are recorded as not evaluated (blocked on O1).

## Phase 6 (conditional): Default flip and doc closure

**Why last:** only on a recorded go and explicit owner approval.

- Change the default for the aggregate(s) that cleared the bar in `search.config.ts`; keep the kill
  switch and its inverse (`=== "false"` opt-out, the `enabledUnlessLiterallyFalse` idiom used by
  `SEARCH_RERANK_ENABLED`).
- Update `docs/roadmap.md` gap row 4 and Workstream 4, `documentation_index.md`, and the Phase 1
  amendments' status lines; `CHANGELOG.md`.
- No-go path: no code change; the arms stay opt-in and the roadmap records the reopening evidence,
  matching Workstream 3's outcome.

**Tests:** config unit tests for the new default, the `=== "false"` opt-out, and an invalid value
(reusing the exported `enabledUnlessLiterallyFalse`, `apps/server/src/config/parse-boolean.ts:19`,
as `search.config.ts:31` does for `SEARCH_RERANK_ENABLED`); a manual golden-set re-run matching Phase 5's "on" run
(not a gated test; stated).

**Observability & rollback:** the Phase 3 counter; rollback is the explicit opt-out env var, which
needs a restart, invalidates page-2 cursors once, and must be in the compose allowlist.

**Acceptance:** defaults match the recorded verdict; docs list the shipped state.

## Requirement → test traceability

| Requirement | Test | Level | Phase |
|---|---|---|---|
| R-1 (summary arm returns) | new tenant-seeded integration (`tick()` → Search → GetRef) | Integration | 3a |
| R-2 (sensitivity) | rewritten keyless + boundary + unknown/empty + level-2 derivation | Integration | 2, 3a |
| R-3 (tenant isolation) | existing arm cases + cross-tenant `getAggregateDetail`/member ids | Integration | 2 |
| R-4 (switch off = unchanged) | `buildSearchSourceTypes(off)` equality; real-statement ranked-output equality | Unit + Integration | 3a |
| R-5 (switch, default off, restart) | env-reader unit tests; compose + startup line | Unit + ops check | 3a |
| R-6 (neutral multipliers, rerank) | `Search` ranking unit with null `fact_context` | Unit | 3a |
| R-7 (hybrid retention) | hybrid describe, unranked summary | Integration | 3a |
| R-8 (ref rendering) | `renderRef`, TOON round trip | Unit | 2 |
| R-9 (fetch, filtered = absent) | adapter `null` equality + `GetRef` unit + member filter/cap + SQL/JS parity | Integration + Unit | 2 |
| R-10 (reject on other surfaces) | per-surface negative cases + bare-name regressions | Unit | 2 |
| R-11 (tool description) | description content | Unit | 2 |
| R-12 (counts by type) | `resultCountBySourceType`, counter | Unit | 3a |
| R-13/R-14 (harness) | judgment, report shape, `layersSeeded`, rule-10 guard order | Unit | 4 |
| R-15 (verdict recorded) | doc check | Review | 5 |
| R1 (stale/superseded outranks) | ranking unit (aggregate vs demoted current fact) + temporal stratum + flip comparator | Unit + Eval | 3a, 5 |
| R2 (stale sensitivity) | reclassified-member case | Integration | 3a |
| R3 (duplicate evidence) | overlap rate in report | Unit + Eval | 4, 5 |
| T10 (E2E) | **demoted** to the apps/server integration test above | Integration | 3a |
| Community half of R-1/R-2/R-5, T5, T7 | blocked on O1 | n/a | 3c |

## Security review

New surfaces: a new fetchable ref type (`summary:`/`community:`), a new SQL arm, and new
returnable content that aggregates many facts.

- **Sensitivity bypass (the primary risk).** An aggregate must never expose content above the caller's
  access level. Two distinct problems, not one:
  1. *Derivation:* a community's recorded sensitivity covers link `fact_context` only, not the
     entity names/child text its summary is built from (verified). **Open decision O1; the community
     arm does not ship until decided.** Summaries' derivation (max over member chunks,
     `build-raptor-tree.ts:171`) is verified by a Phase 3a test where a member chunk is more
     sensitive than the summary's other members.
  2. *Staleness:* sensitivity and content are fixed at build time, so a reclassified or deleted
     member leaves a stale aggregate until the next batch run (6 h default; unbounded for a tenant
     whose job failed or is unconfigured). **Open decision O2.** Deterministic test (T15) records the
     window; it does not hide it.
  A **missing** `sensitivity` key: the store fails closed (`confidential`) but the search arm and
  `LIST_SUMMARIES_SQL` failed open (`internal`); A4 aligns the search arm and fetch to
  `confidential`. The only loser is a tenant with legacy keyless summaries, who lose them for
  `internal` callers (stated in the rollout note); no row is locked out in the normal write path
  (`saveSummary` always writes the key).
  Staleness concerns the aggregate's **content** as well as its member refs: a deleted or reclassified
  chunk's text stays inside `summary.content`, so A8's member-ref filtering does not close it, and an
  erasure or PII request is not honored until the next successful batch run (O2).
- **Temporal/supersession gap.** Aggregates carry no temporal or supersession data, so a summary
  built from superseded or retracted facts can rank at 1.0 as current. Not a security control; the
  mitigation is the eval gate (T14, the R1 ranking unit test) and documenting it in the tool
  description. Recorded as a known exposure for facts superseded because they were wrong.
- **Cross-tenant leakage.** Both tables are RLS-forced (`0010`) and every read goes through
  `withTenantScopedConnection`; the new SQL carries `tenant_id = $6` as the existing arms do. T6.
- **Existence oracle.** `getAggregateDetail` returns `null` for absent and filtered alike (spec R-9),
  mirrored by `GetRef`'s `NOT_FOUND` conflation; a unit test compares the two responses. Member refs
  are filtered through the caller's hard filters (A8) so a fetch of an allowed aggregate does not
  reveal the existence or count of members the caller may not read.
- **Adjacent pre-existing gap (not caused by, not fixed by, this plan):** `doc:<uuid>` fetch applies
  no sensitivity filter (`pg-index-query.ts:500-504`), so a chunk's `documentRef` leads to full
  document content at any caller level. Surfaced to the owner; the existence-oracle claim in this
  plan is only as strong as this.
- **Member-ref enumeration and cost.** A top-level summary can reference tens of thousands of
  chunks: filtering is one batch query with `LIMIT 200` (A7/A8), so neither the existence oracle nor a
  per-member lookup loop is a DoS lever.
- **Cursor forgery.** Nothing about `sourceTypes` is carried in the cursor (A12): it enters only the
  server-recomputed `filterHash`, alongside tenant and access level, so there is no field to forge,
  bound or tamper with, and it cannot widen a candidate set.
- **No truncation oracle.** There is no truncation flag (A7): the response is silently capped at 200
  post-filter, so nothing reveals how many members were hidden.
- **Process-wide enablement.** The switches are process-level, so enabling them on the managed
  multi-tenant instance exposes every tenant's aggregates to search at once, including aggregates
  built before any O1 derivation fix. Enabling there requires a rebuild after the fix (recorded in
  Compatibility & rollout).
- **Ref injection and error-class oracle.** Ids are bound parameters, never interpolated. Neither
  the codec nor `getDetail` validates UUID shape today, so a malformed id likely surfaces a Postgres
  cast error (a distinguishable error class and a cheap trigger for error metrics and retries).
  Phase 2 validates at the codec for the new prefixes and tests the existing prefixes to learn
  whether the defect pre-exists.
- **Prompt-injection surface.** Aggregates are LLM-generated over tenant content and returned to an
  agent exactly as chunks are; no new instruction-bearing channel, noted for completeness.
- **Resource exhaustion.** Aggregate content is longer than a chunk and a top-level summary covers a
  whole corpus; one unprivileged query could inflate an agent's context. The existing AXI content
  preview/truncation is verified to apply (A7, Phase 3a test); `SynthesizeAnswer`'s 8 s LLM call also
  receives aggregate content (A9; abstain rate measured in Phase 5). If the preview does not apply,
  that is a Phase 3a fix, not a follow-up.
- **Secrets.** None added. The two env vars are non-secret booleans.

## Compatibility & rollout

- **Contracts changed:** `IndexQuery` gains a method (additive; fakes are casts, covered by routing
  tests), the pagination `filterHash` gains an omit-when-default `sourceTypes` input (default-set cursors
  stay byte-identical; flipping the switch, including as an incident rollback, invalidates in-flight
  page-2 cursors once, a recorded deviation from the rerank precedent),
  `GetRef`'s return union widens (additive; consumers re-grepped), `knowhow_fetch` gains two response
  shapes and two accepted prefixes, `SearchQueryOutcome` gains a field (the callback is optional and
  composition-root-owned). No schema change, no migration, no wire change while switches are off.
- **Rollout order is load-bearing:** Phase 2 deploys with switches off and is inert; Phase 3 deploys
  inert; only then may an operator set a switch, per tenant-wide process (it is a process-level flag,
  not per-tenant, matching `SEARCH_RERANK_ENABLED`). The default flip (Phase 6) happens only after
  the recorded go.
- **"Switches off = no change" precisely:** results are unchanged for default cursors and when no
  summaries exist, but `SEARCH_CANDIDATES_SQL`'s *text* changes (A4's default token) and
  `knowhow_related` rejects a uuid-shaped `summary:`/`community:` ref; a statement-text snapshot, if
  any exists, would diff. The R-4 integration test runs against the real statement.
- **Client compatibility:** an agent that has never seen an aggregate sees nothing different. An agent
  that does must tolerate two new ref prefixes; documented in the tool description (R-11). A client
  that pins the old wire shape is unaffected until a switch is on.
- **Dependency failure during rollout:** the summary arm shares the dense statement's failure
  semantics, as it already does today (A2b). The community arm, when built, is a separate guarded
  query that must not execute with its switch off (3c constraints).
- **Enabling on the managed instance** is gated on O1 and O2 being recorded and, if O1 changes the
  derivation, a rebuild of existing aggregates first.
- **Cost:** no new per-query LLM calls (embedding and rerank are local). The batch jobs' ingest
  spend is unchanged by this plan and already incurred on dogfood. Phase 5's seeding is a one-off LLM
  cost. `stg`/`prd` have the jobs unset; enabling them is a separate ops decision (A6).
