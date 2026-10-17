# Multi-altitude retrieval: RAPTOR summaries and GraphRAG communities as search candidates

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `the former roadmap` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

Status: **Accepted 2026-10-14** (owner delegated "settle everything"; O1, O2, A6 recorded below) · Owner: Andy · Last updated: 2026-10-17 · Sequences: the former roadmap's 2026-10-11 entry, Workstream 4

**Narrowing (2026-10-14, `plan-workstream-4`):** summaries ship first; every community
requirement below is **blocked on R4/O1** (a follow-up spec fixing community sensitivity derivation) and
is marked *[community: blocked on O1]*. Only `SEARCH_INCLUDE_SUMMARIES` exists in the first delivery.
Where a requirement says "both switches" or "Layers 3 and 4" it describes the end state once O1 clears.

**Amends (accepted 2026-10-14; applied in the named docs):** `spec-search.md` (v1 `sourceTypes`, Phasing "Post-v1" row, "Candidates without
fact-context rows"), `spec-mcp-server.md` ("Identifier scheme"), `spec-indexing.md` ("Retrieval
interplay"). Where those documents and this one conflict on aggregate retrieval, this one wins.

## Problem & Goal

**Who is hurt.** The LLM agent calling `knowhow_search` (and the human behind it) asking broad,
thematic or corpus-wide questions ("what are the major subsystems of X?", "how does onboarding work
end to end?"). No single chunk answers these; the answer is distributed. RAPTOR summaries (Layer 3)
and GraphRAG community summaries (Layer 4) were built exactly to answer them
(`spec-indexing.md` "Layer 3"/"Layer 4": *Closes: wrong altitude*), but default search retrieves only
`chunk` + `proposition` (`search.ts:73`). The agent gets fragments and must assemble the answer itself
or give up.

**Why it is also a cost problem.** The batch jobs are enabled today on the dogfood tenant
(`INDEXING_RAPTOR_TENANT_IDS` and `INDEXING_COMMUNITY_DETECTION_TENANT_IDS` set in Doppler `dev` and
`dev_personal`, checked 2026-10-14; unset in `stg`/`prd`), paying ingest LLM tokens for output that no
search path reads. Only `wiki/`'s `ObserveStructure` (admin CLI) consumes `ListSummaries`/
`ListCommunities`.

**Goal.** Make summaries and community summaries retrievable, ranked, fetchable results of
`knowhow_search`, as additional altitudes of the one ranked list, and enable them by default only if
the retrieval evaluation spine shows the end user is better off.

**Success is measured, not assumed:** the default flip happens only on a recorded go (A-bar below);
a recorded no-go leaves the capability shipped, opt-in, default off (the Workstream 3 precedent).

## Scope

### In scope
1. A **community arm** in `indexing/`'s candidate query (does not exist today; see Grounding). *[community: blocked on O1; planned, not built in the first delivery]*
2. `summary` and `community` as ranked `knowhow_search` candidates, via `search/`'s existing pipeline. *[community: blocked on O1]*
3. Wire refs `summary:<uuid>` / `community:<uuid>` and `knowhow_fetch` support for both, so a returned
   ref is never dangling. *[community: blocked on O1; `summary:` ships first]*
4. Per-source-type kill switches on the `search/` side, default off in code. Now: `SEARCH_INCLUDE_SUMMARIES` only; `SEARCH_INCLUDE_COMMUNITIES` arrives with the community arm.
5. Evaluation-spine extension: seed Layer 3 (Layer 4 with the community arm) in the golden-set harness,
   define how an aggregate hit is judged, and run the before/after.
6. Observability: result composition by source type.

### Out of scope (each with its trigger)
- **Map-reduce / global answering over `ListCommunities`** or a graph-shaped MCP tool. Trigger:
  broad-stratum evaluation shows ranked community candidates insufficient for corpus-wide questions.
- **Incremental RAPTOR/community recompute** (`spec-indexing.md` Post-MVP; its own trigger applies).
- **Louvain to Leiden** refinement (former roadmap, "farther out").
- **Summary/community fact-context aggregation.** Decided against in `spec-indexing.md`
  ("deliberately not aggregated"); this spec does not reopen it (see risk R1).
- **A lexical (`fts`) column for summaries/communities.** They stay dense-only (Workstream 3 scope).
- **Any gating-off of the batch jobs.** Jobs remain per-tenant config (`*_TENANT_IDS`); that is
  unchanged. (The owner's "both query-reachable" intent is sequenced: summaries now, communities
  after O1.)

### Priority
Must: summary arm switch (community arm blocked on O1), ref scheme + fetch, kill switches, harness extension and recorded verdict.
Should: observability breakdown. Could: tool-description guidance on when to expect aggregates.
Cut first under pressure: observability breakdown (invisible to the end user); never the ref-scheme work
(without it the arms cannot be enabled safely).

## Grounding (verified against the tree, 2026-10-14)

- Default `sourceTypes` is `["chunk","proposition"]` (`packages/search/src/app/search.ts:73`); no
  composition-root override exists in `apps/server/src`.
- `SEARCH_CANDIDATES_SQL` has **three** arms: chunk, proposition, summary (`pg-index-query.ts`, summary
  arm ~`:400-428`). `SUPPORTED_SOURCE_TYPES` lists `community` (`:193`) but **no SQL arm backs it**: a
  request for `community` silently returns nothing.
- `renderRef` **throws** on a ref type other than `document`/`chunk`/`proposition`
  (`packages/mcp-server/src/domain/refs.ts:13-31`, asserted by `refs.test.ts`). Enabling the summary
  arm today would turn every search that hits one into a server error.
- *(Pre-change snapshot.)* `GetRef`/`getDetail` returned `DocumentDetail | ChunkDetail | PropositionDetail | null`
  (`ports.ts:589`); `getAggregateDetail` now serves `summary:`; `DetailRefType` is `"document" | "chunk" | "proposition"` (`dtos.ts:458`).
- `spec-mcp-server.md` "Identifier scheme" and `spec-search.md` "v1 sourceTypes" both defer
  summaries/communities with the revisit condition: "once those layers exist and a concrete need to
  fetch one directly shows up." This spec asserts that need (a returned ref must be fetchable).
- `spec-search.md`: summaries/communities carry no fact-context rows, all ranking multipliers neutral
  (1.0); sensitivity hard-filtered in `indexing/` via max-member-sensitivity recorded in `metadata`.
- *(Pre-Workstream-4 snapshot, 2026-10-14.)* The golden-set harness seeded through `DocumentIngest`
  only and did not run `BuildRaptorTree` or `DetectCommunities`, so the corpus had no
  summaries/communities. Plan Phase 4 now seeds Layer 3 (`--paired` or `SEARCH_INCLUDE_SUMMARIES`).

## Requirements

Each is one behavior, individually testable. "Aggregate" = a `summary` or `community` candidate.

**Retrieval**
- **R-1** *[community half: blocked on O1]* With the community arm enabled, `searchCandidates` returns `community` candidates for a
  tenant whose `communities` rows are embedded, scored on the same dense metric as other arms.
- **R-2** *[community half: blocked on O1; the summary half is live, see R-16]* A community candidate whose recorded max-member sensitivity exceeds the caller's access level
  is never returned, and is indistinguishable from an absent row.
- **R-3** Aggregate candidates are tenant-isolated: a caller never receives another tenant's summary or
  community.
- **R-4** With all switches off (now: the summaries switch), `knowhow_search` results are bit-identical to today's for the same
  corpus and query.
- **R-5** Each source type has its own kill switch (`SEARCH_INCLUDE_SUMMARIES` now;
  `SEARCH_INCLUDE_COMMUNITIES` *[blocked on O1]*), default **off** in code, read from environment at process start (a change takes effect on restart, like `INDEXING_HYBRID_RETRIEVAL`; no hot-reload).
- **R-6** Aggregates receive neutral ranking multipliers (1.0) and pass through the same rerank stage as
  other candidates.
- **R-7** With hybrid retrieval (`INDEXING_HYBRID_RETRIEVAL`) on, aggregate candidates remain present
  and are not dropped or scored 0 for lacking a lexical rank.

**Reference & fetch**
- **R-8** `knowhow_search` renders aggregate results with `summary:<uuid>` refs (`community:<uuid>` *[blocked on O1]*).
- **R-9** `knowhow_fetch` on a `summary:` ref (`community:` *[blocked on O1]*) returns its content, level, and member
  references (`chunk:`/`entity:`), subject to the same sensitivity hard filter as R-2; an absent or
  filtered ref returns `NOT_FOUND` identically. **Member refs (plan A7/A8):** filtered in one
  tenant-scoped batch query through the caller's hard filters (sensitivity, supersession, temporal
  window at `asOf` = now, no expired, no superseded), capped silently at 200 with no truncation flag
  (a flag would be an existence oracle for hidden members). The member filter is not a content
  boundary: the aggregate's text still embeds hidden or deleted members (R5).
- **R-10** A uuid-shaped `summary:`/`community:` ref passed to a tool that does not accept it returns
  `INVALID_ARGUMENT`, never an internal error.
- **R-11** `knowhow_search`'s and `knowhow_fetch`'s tool descriptions document the new ref prefixes and gives an example
  invocation, per `spec-mcp-server.md`'s tool-description requirement (AXI).

**Observability**
- **R-12** The query-outcome telemetry records, per query, how many results of each source type were
  returned in the first page (low-cardinality: four fixed values).

**Evaluation**
- **R-13** The harness can seed a corpus through Layer 3 (Layer 4 *[blocked on O1]*) and records which layers were seeded in
  its report.
- **R-14** An aggregate hit is judged relevant by a defined rule over its member documents (see
  Assumption A3), and per-source-type precision is reported alongside the existing metrics.
- **R-15** The recorded verdict (Phases below) is written to this spec's "Recorded verdict" section (end of file) before any default flip.

**Sensitivity default (added 2026-10-14, plan A4)**
- **R-16** A summary whose `metadata` lacks a `sensitivity` key is treated as `confidential` by the
  search arm and by fetch (fail closed, matching the write path's `FALLBACK_SENSITIVITY`); only a
  *missing key* defaults, an unknown or empty-string value is hidden. This changes the shipped arm's
  prior `internal` default; the wiki-only `LIST_*` readers keep `internal` (tracked doc debt,
  reconciled when the O1 follow-up spec lands).

## Non-Functional Requirements

### Performance
- Dense arm already scans every arm per query ("always scanning every arm", `pg-index-query.ts`
  header). The summary arm already exists in the dense statement; the future community arm adds one tenant+`source_type`-indexed scan *[blocked on O1]*. **Budget:** with the summaries switch on (both switches once the community arm exists), p95
  `knowhow_search` latency at golden scale must not exceed the switches-off p95 by more than 10%
  (Workstream 3 baseline: p95 ~680 ms, run-to-run spread under 100 ms). Rerank (~0.6 s) dominates.
- Known lead (former roadmap, Workstream 5): at 500k chunks the dense arm is ~2.2-2.5 s via hash join.
  This spec does not fix it and must not worsen it; the community arm joins on `communities` only.

### Security
- R-2/R-3 are the security requirements. Max-member sensitivity is recorded **at build time**
  (`summaries.metadata`/`communities.metadata`); see risk R2 for staleness.
- Aggregate content is LLM-generated text over member content: it is untrusted data returned to an
  agent exactly as chunk content is; no new instruction-bearing channel is introduced.

### Cost
- No new per-query LLM calls: embedding and cross-encoder rerank are local. The RAPTOR/community
  batch jobs' ingest spend is unchanged by this spec (already incurred on dogfood; unset on
  `stg`/`prd`).
- Aggregate content in `knowhow_search` results is bounded by the existing AXI preview truncation
  (verified by test, plan Phase 3a).
- The Phase 3 verdict records a token-per-response delta with aggregates on.
- One-off: seeding Layers 3/4 for the evaluation costs live LLM time (about 2 h at golden scale).

### Reliability
- An arm executed as its own guarded query (the lexical arm; the community arm when built *[blocked on O1]*) degrades
  to the remaining arms on error or timeout and never fails the request. The summary arm is a branch
  of the single dense statement and shares its failure semantics, as it already does in production;
  a summary-arm fault fails the search like a chunk-arm fault. (Amended 2026-10-14, plan A2b.)
- A tenant with no summaries/communities behaves identically to switches off.

### Privacy / Compliance
Aggregates are derived from tenant content already in the index; no new data category. Deleting or
re-indexing source documents must not leave an aggregate returnable beyond the next batch run
(risk R2); this is accepted and documented, not newly created (the wiki already reads them).

### Observability
R-12 plus the harness report (R-13/R-14). No new alerting. Zero-result coverage logging
(`onQueryOutcome`) is unchanged.

### Rollout & Release Safety
- **Order is load-bearing:** ref scheme and fetch (R-8..R-11) land and are tested **before** any
  kill switch can be turned on anywhere, because the summary arm already exists and `renderRef` throws.
- All switches default off in code; no behavior change on deploy. Rollback = unset the switch. *[Now: `SEARCH_INCLUDE_SUMMARIES` only; the communities switch arrives with the arm, blocked on O1.]*
- No migration expected for the community arm (reads existing `communities` + `embeddings`) *[blocked on O1]*. Any index
  need is decided in the plan by `EXPLAIN` on the real SQL.
- Backwards compatibility: clients that never see an aggregate see no change. Clients that do must
  tolerate new ref prefixes (`summary:` now, `community:` once O1 unblocks it); documented in the tool description (R-11).

## UX & Design

N/A as a visual UI: this is an agent-facing MCP surface (no `packages/admin`/`ui` change).
Agent ergonomics (AXI, `spec-axi.md`) apply instead: the new refs are prefixed and self-describing,
`suggested_next` may point an aggregate result at its member chunks via `knowhow_fetch`, and TOON
encoding must round-trip the new ref types. Compact-by-default `fact_context` is unaffected
(aggregates carry `fact_context: null`, as the DTO already allows).

## Risks and open assumptions

| # | Item | Kind |
|---|---|---|
| R1 | **Expired/superseded information via aggregates.** Summaries carry no temporal or supersession data, so a summary built from now-superseded or expired chunks can outrank the correct current fact (multiplier 1.0 vs. demoted fact). The temporal stratum (12 queries) is the detector. | Risk, needs evidence |
| R2 | **Stale sensitivity.** Max-member sensitivity is fixed at build time; if a member is later reclassified or deleted, the aggregate is stale until the next batch run (6 h default). | Risk, accepted pending review |
| R3 | **Duplicate evidence.** A summary and its own member chunks can both appear in one top-10, crowding out distinct evidence. Not deduped in this spec. | Risk, measured via P@10 |
| R4 | **Community sensitivity derivation (decided O1: defer the community arm).** A community's recorded sensitivity is the max over its member entities' link `fact_context` only (`detect-communities.ts:244-245`); its text is built from entity names and child-community text. A confidential entity with public links yields a `public` community containing confidential content. Pre-existing (wiki reads communities); search exposure makes it a blocker for the community arm. See plan open decision O1. | Risk, blocks community arm |
| R5 | **Staleness and deleted content (decided O2: accept on dogfood; invalidation decision required before any managed enablement).** Aggregates outlive deleted/reclassified members until the next batch run; unbounded for a tenant with a failed or unconfigured job. See plan open decision O2. | Risk, owner decision |
| A1 | Aggregates need `knowhow_fetch`; returning refs the caller cannot resolve is worse than the status quo. | Assumption pending review |
| A2 | Default-off-until-evidence is the right posture (mirrors Workstream 3). | Decided by precedent |
| A3 | An aggregate hit is relevant iff any member document is labeled relevant for the query; counted at the best-ranked relevant document, deduplicated with direct chunk hits. | Assumption pending validation |
| A4 | One seeded tenant, paired design (aggregates on vs off over the same seeded corpus) is the comparison; this sidesteps the seeding variance Workstream 3 recorded (SD ~.009 ALL NDCG@10, ~.03 symbol). | Decided (Workstream 3 learning) |
| A5 | Community arm needs no embedding or schema change. Summary arm: the `EXPLAIN (ANALYZE)` and ~50,000-chunk_ids measurements of plan Phase 3b were NOT run (deferred; the 250 ms scan-cap trigger is unevaluated). Entities carry no guaranteed document link, so A3 is also unproven for communities (Phase 4/5 spike). | Assumption pending code verification |

## Decisions settled 2026-10-14

- **Community arm sequencing (R4):** deferred behind a follow-up spec fixing community sensitivity
  derivation; summaries ship first. In scope, blocked, not dropped.
- **Staleness (R5):** accepted on dogfood; a recorded invalidation decision is required before any
  aggregate switch is enabled on the managed instance.
- **Cost line (A6):** adopted (see Cost above).
- **O1 (community sensitivity derivation):** no fail-closed floor adopted. Unblock trigger: the follow-up
  spec is accepted and existing communities are rebuilt under it. Until then no community switch or arm
  exists, so no known bypass ships.
- **O2 (staleness):** no invalidation built in this spec. Condition: enabling any aggregate switch on the
  managed instance requires a recorded invalidation decision first (`stg`/`prd` have the jobs unset).
- **Sensitivity default:** `internal` to `confidential` for a keyless summary (R-16, plan A4).

## Stakeholders & Sign-off / Acceptance Criteria

- Owner: Andy. Sign-off: repo owner for the default flip (as Workstream 3: "flip awaits owner
  approval"). No external legal/design sign-off; no new data category.
- Acceptance is per phase below (the spec itself was accepted 2026-10-14). Delivery is complete for
  summaries when plan Phases 2-5 are verified and this spec's "Recorded verdict" section carries the verdict;
  communities complete only after the O1 follow-up spec.

## Phases / Units

**Phase 1: Reference & fetch plumbing.** Depends on: nothing. Risk: low, additive but touches the
`getDetail`-shaped port (architecture rule 14: add a narrow method rather than casually widen the
shared union; the plan decides). *Acceptance:* R-8..R-11 pass; with switches off R-4 holds; a unit
test asserts `renderRef` no longer throws for the two new types and still throws for an unknown one.

**Phase 2: Switch + cursor safety (summaries); community arm *[blocked on O1]*.** Depends on: Phase 1. Risk: medium (new SQL; sensitivity filter
correctness is the critical path). *Acceptance:* R-1, R-2, R-3, R-5, R-6, R-7; integration test on real
Postgres proves sensitivity and tenant filters; degrade-on-arm-error test (community arm only, once built).

**Phase 3: Evaluation extension and verdict (summaries; communities recorded as not evaluated).** Depends on: Phase 2 for the verdict; the harness extension (R-13) depends on nothing and starts in parallel with Phase 1 to surface its risk early. Risk: **high, unvalidated
approach**: before Workstream 4 the harness had never seeded Layer 3 (Layer 4 waits on O1), LLM-seeded output is nondeterministic, and A3 is
unproven. *Acceptance:* R-13..R-15. **Go bar (as plan Phase 5 applies it, summaries only):** on the paired one-tenant run (queries-only variance; the
Workstream 3 seeding SD of ~.009 ALL NDCG@10 does not apply to a paired design, so the bar is set at
twice that): broad-stratum NDCG@10 improves by at least +.02; aggregate NDCG@10 and MRR each drop by
less than .01; temporal-stratum NDCG@10 drops by less than .01 (R1) and no temporal query's top-1
changes from a current to a superseded/expired fact; p95 within the 10% budget. Anything else is a recorded no-go
and the arms stay opt-in.

**Phase 4 (conditional): Default flip.** Depends on: a recorded go and owner approval. *Acceptance:*
defaults changed in config; recorded verdict and amended specs updated; CHANGELOG entry.

## Testing / Key Scenarios

Pyramid per `docs/rules/rule-testing.md`: unit-heavy, one integration test per adapter. **Amended 2026-10-14:** there is no E2E for aggregates (T10 is an `apps/server` integration test, plan Phase 3a).

| # | Scenario | Level | Unit |
|---|---|---|---|
| T1 | Given a `summary` ref type, when rendered, then wire ref is `summary:<uuid>`; unknown type still throws | Unit | P1 |
| T2 | Given an aggregate result, when `knowhow_search` responds (JSON and TOON), then refs round-trip | Unit | P1 |
| T3 | Given `knowhow_fetch("summary:<uuid>")` (`community:` blocked on O1) for a filtered row, then `NOT_FOUND` equals the absent-row response | Unit (fake port) | P1 |
| T4 | Given the summaries switch off (both switches once the community arm exists), when searching, then results equal the pre-change baseline | Unit | P2 |
| T5 | *[blocked on O1]* Given a community with sensitivity above the caller's level, when searching, then it is absent (summary equivalent: R-16 cases) | Integration (real PG) | P2 |
| T6 | Given two tenants, when tenant A searches, then no tenant B aggregate appears | Integration (real PG, RLS) | P2 |
| T7 | *[community arm only, blocked on O1; the summary arm shares the dense statement's failure semantics]* Given the community arm throws, when searching, then chunk/proposition results still return | Unit | P2 |
| T8 | Given hybrid on and aggregates on, when searching, then aggregates are present and finite-scored | Unit | P2 |
| T9 | Given a seeded paired corpus, when the harness runs, then the report states layers seeded and per-source-type precision | Unit (harness) | P3 |
| T10 | Given a broad question and summaries on, when searching through the composition root (`RaptorScheduler.tick()` to `Search` to `GetRef`), then a summary appears in the first page and its ref is fetchable | Integration (apps/server, real PG) | P2/P3 |
| T11 | Given a `summary:` ref passed to `knowhow_related`, then `INVALID_ARGUMENT`, not an internal error | Unit | P1 |
| T12 | Given the `knowhow_search` tool definition, then its description names `summary:`/`community:` and includes an example invocation | Unit | P1 |
| T13 | Given a first page with mixed source types, then the outcome event carries a count per source type from the fixed four-value set | Unit | P2 |
| T14 | Given a temporal-stratum query whose current fact has a superseded older summary, when aggregates are on, then top-1 is not the superseded content | Eval stratum | P3 |
| T15 | Given a member chunk reclassified to a higher sensitivity after the build, when searching below that level before the next batch, then behavior is the documented R2 window (test records, does not hide, the stale interval) | Integration (real PG) | P2 |
| T16 | Given a summary and its own member chunk both match, then the report counts the document once and flags the overlap rate | Unit (harness) | P3 |
| T17 | Given the verdict is recorded, then this spec's "Recorded verdict" section contains it before any default changes | Doc check in review | P3/P4 |

**Traceability (requirement → scenario):** R-1 T10 · R-2 T5 · R-3 T6 · R-4 T4 · R-5 T4 ·
R-6 T8 · R-7 T8 · R-8 T1, T2 · R-9 T3 · R-10 T11 · R-11 T12 · R-12 T13 · R-13 T9 ·
R-14 T9, T16 · R-15 T17 · R-16 T5 (summary cases). Risks: R1 T14 · R2 T15 · R3 T16.

## Owner decisions (2026-10-17, delegated by the owner)

- **O1 direction:** a community's sensitivity is the MAX member-chunk sensitivity recorded at build time,
  failing closed to `confidential` (the summaries' rule, R-16); this also reconciles the summary-vs-community
  default inconsistency. The community query arm is **not built now**: GraphRAG-style global search is
  expensive and no query need is evidenced; the follow-up spec is written when a use case exists.
  Community detection stays on for dogfood only.
- **O2:** before any managed enablement, a reindex or delete of a member document marks its aggregates stale
  and excludes them from search (fail closed) until rebuilt. Dogfood keeps accepting staleness.
- **R-15 flip:** a pre-approved default-on flip of `SEARCH_INCLUDE_SUMMARIES` for dogfood on a GO against
  this spec's bar; managed additionally requires O2.

## Recorded verdict

None yet. The Phase 5 paired-eval verdict (R-15) is the next measurement; record per-source-type shares and
the owner's go/no-go here.
