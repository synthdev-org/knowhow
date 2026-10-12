# Plan: Hybrid lexical + vector retrieval (Workstream 3)

**Status: Phases 1-6 landed; Phase 7 documentation closure done, default flip NOT taken (Phase 6 verdict NO-GO against A7; `INDEXING_HYBRID_RETRIEVAL` stays default-off in code, flip awaits owner approval).** Sequences `docs/roadmap.md`'s 2026-10-11 entry, Workstream 3 only, into 7
phases. Built against this repo's plan-format convention (`plan-workstream-2.md` /
`plan-workstream-d.md`: Scope → Assumptions → numbered Phases each with Why first / deliverables /
Tests / Observability & rollback / Acceptance → Security review → Compatibility & rollout), against
`docs/rules/architecture.md` (rules 3, 5, 11, 13, 14 matter most here) and
`docs/rules/rule-testing.md` (pyramid; rule 7 real Postgres for adapter tests; rule 10 dedicated
test DB). Every "current state" claim below was checked against the tree, not copied from the
roadmap.

**Why now:** Workstream 2's spine has landed (121 labeled queries incl. a 30-query symbol-like
stratum, recall@10/NDCG@10, non-gating CI `retrieval-eval` job), so this is the first retrieval
change that can be judged with a before/after signal. It is also the change `spec-search.md`'s
graduation criterion for gating CI is written against ("after Workstream 3 … lands").

## Grounding and corrections (verified against the code)

- **Retrieval is dense-only, and the dense SQL is one `UNION ALL` of three arms.**
  `SEARCH_CANDIDATES_SQL` (`packages/indexing/src/adapters/postgres/pg-index-query.ts:322-426`)
  scores `1 - (e.embedding <=> $1::vector)` in the chunk (`:333`), proposition (`:364`) and
  summary (`:395`) arms; `queryText` is accepted and ignored (header comment `:21-34`). Params run
  `$1…$11`; the file's convention (`:317-319`) is that new params are appended last so nothing
  renumbers.
- **`chunks`/`propositions` have no tsvector column; `documents.fts` exists and is never
  queried.** `0002_create_chunks.sql` / `0005_create_propositions.sql` carry only `content` (+
  `chunks.metadata` JSONB). `documents.fts` is `to_tsvector('english', title || ' ' || content)`
  (`0001`), which is document-granularity and cannot serve chunk-level fusion. Repo-wide grep finds
  no `to_tsquery` / `@@` anywhere.
- **`queryText` already carries the right text.** `search.ts:211-221` passes `queryText: query`
  — the user's raw query — not the HyDE hypothetical. The lexical arm must keep using it (a
  hypothetical answer is a poor keyword query). `SearchCandidatesRequest.queryText` is documented
  "for the lexical arm, if indexing fuses one" (`packages/indexing/src/domain/dtos.ts:441`).
  **No port change is needed.**
- **The roadmap and specs disagree about where fusion lives; this plan resolves it.**
  Roadmap gap row 3 says "RRF lives in `search/`'s ranking"; Workstream 3's own body, the adapter
  header, `spec-search.md` decision 15 ("fusing FTS … is indexing's internal call") and its
  "Lexical fusion availability" resolution all say adapter-internal; `spec-indexing.md`'s
  "Contextual BM25" Alternatives entry says search fuses. Three normative/near-normative sources
  versus one, plus the port shape (search receives *one* scored list), make adapter-internal the
  consistent reading. Phase 1 corrects the two stale statements rather than leaving them to
  mislead the next reader.
- **Score consumers — what a changed `baseScore` scale touches.** `RankingPolicy` multiplies
  `baseScore` (`ranking-policy.ts:340`, scale-invariant); `rerank-blend.ts` demotes via
  multiply/divide and tolerates negative scores (`:51-68`, scale-invariant); but
  `SEARCH_LOW_SCORE_FLOOR` (`apps/server/src/config/search.config.ts:134`, applied
  `main.ts:3088-3090`) compares the *final* score against an absolute floor, so it is
  scale-sensitive. It is default-off and per-deployment by W2's own design, so the consequence is
  "recalibrate if set", not a blocker.
- **Migrations run each file inside one transaction at boot, on an untimed pool**
  (`apps/server/src/bootstrap/migrate.ts:141-191`; `main.ts:1655-1680`). Consequences:
  `CREATE INDEX CONCURRENTLY` is unavailable, and `ADD COLUMN … GENERATED ALWAYS AS … STORED`
  rewrites the table under `ACCESS EXCLUSIVE`. Acceptable because migrations finish before the
  single deployable serves traffic (`docs/ops/hosting.md`: one host per environment) — but the
  boot-time cost scales with table size and is measured in Phase 3, not assumed.
- **Generated columns need no backfill and no write-path change.** Postgres recomputes a stored
  generated column on insert and on any update of its inputs, so ingest/re-index code
  (`pg-document-store.ts` replace-on-reindex) is untouched. This also dissolves the roadmap's
  "coordinate one re-embedding backfill" note (Sequencing): the lexical column is derived from
  existing text, never from embeddings, so a future embedder swap and this migration are
  independent.
- **Every `PgIndexQuery` construction site must receive any new option.** Known sites:
  `main.ts:2694` and `wiki-admin-cli.ts:398` (whose comment at `:394` is exactly the "same
  filter semantics as the server" parity concern) **and the eval harness**,
  `tools/golden-set-search-eval.ts:1193`, which today passes only three args (so it silently
  takes the constructor default) — without explicit plumbing there, Phases 2 and 6 would measure
  the wrong configuration. Phase 5 re-greps `new PgIndexQuery(` rather than trusting this list.
- **No gating baseline exists yet.** `tools/fixtures/` holds the corpus/queries fixtures but no
  `golden-set-baseline.json`; `--gate` against a missing baseline is a genuine execution failure
  by W2's design. This plan therefore records before/after numbers as reports, and does not flip
  CI gating (see Out of scope).

## Scope

**In scope:**

- A generated, GIN-indexed tsvector column on `chunks` and `propositions` (new migration `0019`).
- A lexical arm inside `PgIndexQuery.searchCandidates` for the `chunk` and `proposition` source
  types, carrying the *same* hard filters as the dense arms (tenant, sensitivity, temporal
  window, supersession), fused with the dense arms by reciprocal-rank fusion into one
  `CandidateHit[]` with a monotone `baseScore`.
- A pure, unit-tested fusion function in `indexing/domain`.
- A kill switch in `indexing/`'s own config namespace; hybrid ships **off**, is evaluated on the
  W2 golden set, and is flipped on only against recorded evidence (the reranking plan's
  "golden-set validation before default-on" pattern, which `roadmap.md` already cites).
- A measure-first spike that fixes the two decisions a generated column makes expensive to change
  later (text-search configuration; whether Layer-1 summary/questions text is indexed).
- Spec amendments (`spec-search.md`, `spec-indexing.md`) and doc closure (`roadmap.md`,
  `documentation_index.md`).

**Out of scope** (named, not silently dropped):

- **Lexical-only degraded mode when the embedder fails.** `spec-search.md`'s failure table makes
  this "a deliberate non-goal until the golden set can measure whether it helps or misleads".
  This plan produces that measurement (Phase 6 reports lexical-only vs hybrid vs dense-only) but
  does not change the failure behavior; whether to act on it is a follow-up spec decision.
- **Lexical arms for `summary` / `community` candidates.** Default search excludes them
  (`DEFAULT_SEARCH_SOURCE_TYPES`); wiring them is Workstream 4's decision. The summary dense arm
  keeps working inside the fused list (it simply has no lexical rank).
- **True BM25 / an external search engine / `pg_search`-style extension.** New infra dependency
  for a gain not yet measured; Postgres FTS (`ts_rank_cd`) is the shipped-capability rung of the
  ladder. Revisit only if Phase 6 shows lexical-arm quality, not fusion, is the ceiling.
- **Weighted/learned fusion, per-query-class arm weighting, multi-query expansion** — Workstream
  6's territory; the plan ships unweighted RRF.
- **Multilingual text-search configurations** — one config per deployment, decided in Phase 2.
- **Flipping CI to gating (`--gate` + checked-in baseline)** — `spec-search.md`'s graduation
  criterion also requires two *further* ranking-affecting changes without retuning; this landing
  starts that clock, it does not satisfy it.
- **Any change to `mcp-server` / `wiki` wire shapes** — they consume `search/app` unchanged.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls an implementer may override; none changes a port or a module boundary.

- **A1 — Fusion runs in JS over two SQL queries, not in one SQL statement.** The dense query is
  left byte-for-byte as it is; a second query returns the lexical arm; a pure domain function
  fuses. Reasons: (a) the dense path is untouched, so flag-off is *provably* today's behavior;
  (b) fusion logic becomes a unit-testable pure function (`rule-testing.md` rule 1) rather than
  SQL only an integration test can reach; (c) the repo already pairs a SQL predicate with a JS
  twin elsewhere. Cost: a second round trip (measured in Phase 6). The two queries run
  **sequentially on one tenant-scoped connection** — concurrent execution would hold two pooled
  connections per search and double pool pressure under load; concurrency is a Phase 6 option
  only if the measured latency delta justifies it. Alternative (single CTE statement) rejected
  for now — revisit only if the measured latency delta matters.
- **A2 — RRF with `k = 60`, unweighted, per-arm depth = the caller's overfetch `limit`.**
  Literature default; no corpus-specific number exists to justify another. `k` is a named
  constant, tunable by a code change after Phase 6 evidence, deliberately not an env knob (a knob
  nobody has evidence to turn is config for a value that never changes).
- **A3 — Fused `baseScore` is normalized into `(0, 1]`** (`Σ 1/(k+rank)` divided by the
  best-possible single-ref score `armCount/(k+1)`), so it stays comparable in magnitude to the
  old cosine score and well-behaved under `RankingPolicy`'s multipliers. Only monotonicity is
  contractual (decision 15); this just avoids surprising small numbers downstream.
- **A4 — Hybrid ships default-off** under `INDEXING_HYBRID_RETRIEVAL` (`=== "true"`, the repo's
  common default-off idiom), in `indexing/`'s own config namespace (architecture rule 13), and is
  threaded to `PgIndexQuery`'s constructor exactly like `INDEXING_RECURRING_WINDOWS`
  (`indexing.config.ts:151-163`). Phase 7 flips the default only against Phase 6's recorded
  evidence.
- **A5 — Query text goes through `websearch_to_tsquery($cfg, $text)`**, a bound parameter, never
  concatenated SQL. It accepts arbitrary user text without raising and cannot express operators
  that error. An empty/stopword-only tsquery makes the arm contribute nothing.
- **A6 — Lexical text source and config are decided by Phase 2, not here.** Candidates:
  config ∈ {`english`, `simple`}; text ∈ {`content`, `content` + Layer-1 `metadata.summary` /
  `questions`}. English stemming helps prose and can mangle identifiers; `simple` is exact but
  unstemmed. The default hypothesis for the spike is `simple` (this corpus's value claim is
  identifiers and rare terms) but nothing is written to a migration until the numbers exist.

## Phase 1 — Spec amendments (docs only, no code)

**Why first:** `roadmap.md`'s own header — "nothing here is decided until it gets its own PRD
and, once accepted, a delivery plan" — and Workstream 2's own precedent (its Phase 1 was the spec
amendment that made later phases mechanism, not convention). Also removes the contradictions
listed in Grounding before they get cited again.

- `spec-search.md`: (a) decision 15 / "Lexical fusion availability" gain a dated amendment note
  — hybrid fusion is now a *shipped* adapter-internal behavior behind `INDEXING_HYBRID_RETRIEVAL`,
  contract unchanged (monotone `baseScore`); (b) document that under fusion `baseScore` is an
  opaque normalized rank-fusion value, **not** a cosine similarity, and that
  `SEARCH_LOW_SCORE_FLOOR` must be recalibrated when hybrid is enabled; (c) "Degradation": state
  that a failed/empty lexical arm degrades to dense-only (never fails the query), while embedder
  failure remains `SearchUnavailable` (unchanged); (d) leave the graduation criterion's text
  intact.
- `spec-indexing.md`: "Data model" gains `chunks.fts` / `propositions.fts` (with Phase 2's
  decided config/text-source filled in once known — Phase 3 completes this edit); the
  "Contextual BM25" Alternatives entry's "ranking-policy decision owned by `spec-search.md`"
  sentence is corrected to the adapter-internal reading, with a dated note.
- `docs/documentation_index.md` gets this plan's entry.

**Tests:** N/A — docs-only. `pnpm` doc-link/markdown checks the repo already runs stay green.

**Observability & rollback:** N/A — revert the commit.

**Acceptance:** the three contradictory statements (roadmap gap-row-3 wording, spec-indexing
Alternatives note, spec-search "No silent lexical…" row's relation to this plan) are each either
corrected or explicitly cross-referenced; a reader of `spec-search.md` alone learns that
`baseScore` is not cosine under hybrid.

## Phase 2 — Measure-first spike: pick the config and text source

**Why next:** the generated column's expression is baked into the table; changing it later is
another full rewrite migration. This is the one decision in the plan that is cheap now and
expensive after Phase 3, so it is made on evidence from W2's spine. Runs before any migration
ships.

- Capture the **dense-only baseline** on today's code: full golden-set run, JSON report, with
  per-stratum numbers (W2's report already carries strata). This is the "before" every later
  phase compares to.
- On a throwaway local branch / scratch database (never committed, never `pools.default`'s shared
  dev DB — `rule-testing.md` rule 10): add candidate `fts` expressions for the four
  (config × text-source) combinations, run the harness with a local hybrid patch, record
  per-stratum precision@10 / recall@10 / NDCG@10 / MRR.
- Record in this plan file (an appended "Phase 2 results" section): the table, the chosen
  variant, and the decision rule applied.

**Tests:** N/A — measurement. Reuses `tools/golden-set-search-eval.ts` as-is.

**Observability & rollback:** nothing ships; discard the scratch branch.

**Acceptance:** one variant selected with the four-way table recorded; if no variant beats
dense-only on the symbol-like stratum without regressing the aggregate, **stop and report** to the
owner rather than proceeding to Phase 3 (the plan's premise — lexical helps this corpus — would
be falsified, and that is a result worth having before a migration lands).

## Phase 3 — Migration `0019`: `fts` columns + GIN indexes

**Why here:** everything after reads these columns; additive and inert until the adapter queries
it.

- `packages/indexing/src/adapters/postgres/migrations/0019_add_chunk_proposition_fts.sql`:
  `ALTER TABLE chunks ADD COLUMN fts tsvector GENERATED ALWAYS AS (<Phase-2 expr>) STORED`, same
  for `propositions`; `CREATE INDEX idx_chunks_fts … USING GIN (fts)` (+ propositions). Header
  comment follows `0014`/`0015`'s style (DDL only, why no backfill, why the index exists, lock
  behavior under the transactional runner).
- Reuse: the `documents.fts` pattern in `0001`; the migration directory's existing numbering and
  the runner as-is (no runner change).
- Complete `spec-indexing.md`'s Data model edit with the decided expression.
- Measure on a copy of the dogfood data (or the full golden corpus scaled): boot-time migration
  duration and index size; record both in the migration header.

**Tests:** *Unit:* none new needed beyond what exists — `rls-ddl.test.ts` guards tables, and no
table is created, so it stays unchanged and green (stated so a reviewer does not look for an RLS
change). *Integration (one):* against real Postgres, insert a chunk and a proposition and assert
`fts` is populated; update the input column (and `metadata` if Phase 2 chose to include it) and
assert it recomputes — proves the "no write-path change" claim rather than asserting it.

**Observability & rollback:** the runner already logs per-migration progress. Rollback: leave the
columns in place — they are inert with the flag off; a drop-migration is only needed if the whole
workstream is abandoned. Failure mode to watch: boot blocked on the table rewrite — hence the
measurement above before this reaches the managed host.

**Acceptance:** migration applies cleanly on an empty DB and on a populated copy; both integration
assertions pass; measured boot cost recorded.

## Phase 4 — Pure fusion logic in `indexing/domain`

**Why before the adapter:** the adapter in Phase 5 is thin glue around this; building the logic
first, with no I/O, is what keeps rule 2 (domain imports no infrastructure) and makes the
behavior reviewable on its own.

- `packages/indexing/src/domain/reciprocal-rank-fusion.ts` (next to `index-query-filters.ts`,
  whose `baseScoreFromCosineDistance` is the sibling "how `baseScore` is made" function):
  `fuseRankedLists(lists: RankedRef[][], k): FusedRef[]` — keyed by `(refType, refId)`, ranks are
  list positions, missing from a list ⇒ no contribution, normalization per A3, total order =
  fused score desc then `(refType, refId)` asc (deterministic, same discipline as
  `RankingPolicy`'s tiebreak).
- Query-text guard (also pure): trim, reject empty / over a max length (named constant; the
  arm is skipped, not errored) before any SQL runs.
- Pure orchestrator `gatherHybridCandidates({ dense, lexical, k, limit })` taking the two arms as
  injected async thunks: runs dense then lexical, catches a lexical failure (returns the dense
  list and a `lexicalOutcome`), lets a dense failure propagate. This is where the "hybrid never
  fails a working query" rule lives, so it is unit-testable without any database — the adapter
  only supplies the two SQL-backed thunks.
- Exported from `packages/indexing/src/index.ts` only if a consumer needs it; otherwise stays
  internal (architecture rule 1/14 — a module's surface is its real consumers' needs).

**Tests (unit, the bulk of this plan's tests):** single list ≡ identity order; two lists with
overlap rank overlap-first; ref present in one list only still appears; ties break
deterministically; normalized score always in `(0, 1]` and strictly monotone in fused rank; empty
input; duplicate refs inside one list; `k` extremes; monotonicity as a property over generated
lists (mirrors `baseScoreFromCosineDistance`'s existing property test); guard boundary values;
orchestrator — lexical thunk rejects ⇒ dense list returned with outcome `error`, dense thunk
rejects ⇒ error propagates, lexical empty ⇒ dense order preserved, result truncated to `limit`.

**Observability & rollback:** pure code, nothing to observe or roll back.

**Acceptance:** unit suite green; coverage of every branch in the new file.

## Phase 5 — Adapter: lexical arm, fusion wiring, kill switch

**Why here:** needs Phases 3 (columns) and 4 (fusion).

- `pg-index-query.ts`: new `LEXICAL_CANDIDATES_SQL` for the chunk and proposition arms —
  `fts @@ websearch_to_tsquery($cfg, $text)`, ordered by `ts_rank_cd`, `LIMIT`. The hard-filter
  predicates (tenant, sensitivity CASE, temporal window, supersession `NOT EXISTS`) are reused
  from the **same constants** the dense SQL composes (`SEARCH_CANDIDATES_TEMPORAL_WINDOW_SQL`,
  `CONFLICT_LATERAL_JOIN`, and the sensitivity/supersession fragments factored into shared
  constants), not copied — a copy is how a lexical arm silently leaks a row the dense arm hides.
  Param numbering follows the append-last convention.
- `searchCandidates`: when the flag is on and the guard passes, run dense then lexical sequentially on one tenant-scoped connection,
  fuse, truncate to `limit`, rebuild `CandidateHit` from whichever arm carries the row (fact
  context is identical across arms). Flag off ⇒ the existing code path, unchanged.
- Failure handling (architecture rule 12): delegated to Phase 4's orchestrator — a lexical-arm
  error is caught, counted, and the dense result returned; a dense error still propagates exactly
  as today (`SearchUnavailable` upstream).
- Config: `INDEXING_HYBRID_RETRIEVAL` in `indexing.config.ts` beside `recurringWindowsEnabled`;
  threaded to every `new PgIndexQuery(` site (grep-enumerated in this phase, not assumed),
  **including `tools/golden-set-search-eval.ts:1193`**, which reads the same env var so the
  harness measures the configuration the operator actually runs. New constructor input is added
  as one trailing options object (`{ hybridRetrieval, onLexicalArmOutcome }`), not further
  positional booleans — two adjacent positional booleans next to `recurringWindowsEnabled` is a
  swap waiting to happen, and the trailing position keeps every existing caller compiling.
- Update the adapter's header "JUDGMENT CALL — no FTS/RRF" comment to describe what now exists.

**Tests:** *Unit (most):* config parsing (default off, only literal `"true"` enables — typo-safe);
adapter short-circuits that must not touch a connection (flag off ⇒ no lexical query attempted;
guard rejects ⇒ no lexical query), using the poisoned-pool style `pg-index-query.test.ts`
already uses (that style asserts "no I/O happens", so it fits exactly this; the
error-fallback behavior is covered one layer down by Phase 4's orchestrator tests rather than
by a row-returning pool fake that would couple the test to SQL strings).
*Integration (few, real Postgres, `pg-index-query.integration.test.ts`):* (1) an exact
identifier present only lexically is returned with hybrid on and absent with it off;
(2) the four hard filters each hold on the lexical arm — a `restricted` chunk is invisible to a
`public` caller, a superseded fact is excluded unless `includeSuperseded`, an expired fact is
excluded unless `includeExpired`, and another tenant's chunk matching the same term is never
returned; (3) flag-off results equal the pre-change results for a fixed fixture; (4) a
stopword-only query (empty tsquery) returns the dense-only result without error. **E2E: none
added** — the existing system E2E exercises the pipeline unchanged with the flag off.

**Observability & rollback:** one counter, built in `main.ts` and passed as an optional callback
(W2's established convention — `indexing/` imports no OTel):
`indexing_hybrid_lexical_arm_total{outcome="contributed"|"empty"|"error"}`, so "does the lexical
arm ever matter in production" and "is it failing quietly" are both answerable. Rollback: set
`INDEXING_HYBRID_RETRIEVAL` unset/false — restores the dense-only path with no redeploy of data
(the columns stay, inert).

**Acceptance:** all new tests pass; with the flag off the full existing indexing/search suites
pass untouched; with it on the golden-set harness runs to completion.

## Phase 6 — Evaluation against the spine

**Why here:** the plan's reason to exist. No default changes before this is recorded.

- Run the golden set three ways on the same corpus/queries: dense-only (flag off), hybrid, and —
  for the out-of-scope lexical-only question — lexical-only (a local run, not a shipped mode).
  Report per-stratum precision@10 / MRR / recall@10 / NDCG@10 and `search_query_duration_ms`
  deltas (W2's instruments), plus `indexing_hybrid_lexical_arm_total` shares.
- **Scale check** (the golden corpus is 79 docs; production tenants are not): `ts_rank_cd` ranks
  every matching row before `LIMIT`, so a very common term in a large tenant is O(matches).
  Seed one synthetic tenant at a realistic chunk count in the dedicated test DB, time the lexical
  query for a rare term and a very common term, and record both. If the common-term case is
  unacceptable, the fix (cheaper `ts_rank`, or capping the pre-rank candidate set) is decided
  from this number, not guessed now.
- Re-adjudicate nothing in the fixture to make numbers look better; label changes, if any are
  justified, are separate, reviewable commits (W2's discipline).
- Append "Phase 6 results" to this plan with the table and a go/no-go.

**Tests:** none new — this is measurement via the existing harness
(`pnpm run eval:golden-set -- --json …`).

**Observability & rollback:** reports saved as JSON artifacts; nothing deployed.

**Acceptance bar (flagged as an assumption, A7, for the owner to override):** symbol-like stratum
recall@10 improves, and aggregate NDCG@10 and MRR do not regress beyond run-to-run noise
(establish the noise floor by running the dense-only config twice). Latency delta recorded;
any single-query p95 regression larger than the HyDE/rerank budgets already in the spec is a
finding to report, not silently accepted.

## Phase 7 — Default-on flip and doc closure

**Why last:** a default change is a behavior change for every deployment; it follows evidence.

- Only if Phase 6 meets its bar: change `INDEXING_HYBRID_RETRIEVAL` to the repo's
  default-on-unless-literally-false idiom (`enabledUnlessLiterallyFalse`), keeping the kill
  switch; update `indexing.config.ts`'s doc comment and the ops/env documentation the repo keeps
  for `INDEXING_*` flags.
- `roadmap.md`: Gap 3 row marked landed with a dated "Update" under Workstream 3 (same shape as
  Workstreams 1 and 2's updates), including the corrected "lives in" wording and the recorded
  numbers; Workstream 1/Sequencing note on the backfill coordination corrected (no re-embed
  needed). `documentation_index.md` status updated.
- `spec-search.md` Success-metrics: note that Workstream 3 has landed so the graduation
  criterion's clock (two further ranking-affecting changes without retuning) is running.
- If Phase 6 does **not** meet the bar: leave the flag default-off, record why in the roadmap, and
  stop — the infrastructure stays as an opt-in capability.

**Tests:** config unit test updated for the new default; existing suites re-run with the new
default to prove nothing downstream assumed dense-only scores.

**Observability & rollback:** post-flip, watch `indexing_hybrid_lexical_arm_total{outcome="error"}`,
`search_query_duration_ms`, and `search_query_outcome_total{outcome="zero_results"}` against their
pre-flip rates for the first week. Rollback is one env var.

**Acceptance:** default recorded in config + docs; roadmap/spec/index consistent with the code.

## Security review

One pass across everything the plan adds:

- **Tenant isolation is the headline risk.** A second SQL path is a second chance to forget a
  predicate. Mitigations: shared predicate constants (not copies); explicit `tenant_id = $N` *and*
  RLS, as every query in this adapter carries (`pg-index-query.ts:111-117` rationale — the local
  role is a superuser, so the explicit predicate is what actually protects there); and Phase 5's
  integration test (2) asserts cross-tenant, sensitivity, supersession and temporal exclusion on
  the lexical arm specifically.
- **Query-text injection:** the text reaches Postgres only as a bound parameter to
  `websearch_to_tsquery`; no string interpolation of user input. Operators in the text are
  interpreted by the tsquery parser, which does not raise on malformed input.
- **Resource exhaustion:** very long or very common-term queries make a GIN scan expensive. Bounded
  by the guard's max query length, the per-arm `LIMIT`, and the pool's existing 30 s
  `statement_timeout`; the lexical arm's failure is non-fatal (degrades to dense).
- **Information exposure:** lexical matching cannot surface a row the caller's `accessLevel`
  would hide, because the sensitivity filter is applied pre-LIMIT inside the same query; ranking
  signals never see excluded rows.
- **PII/logging:** the new counter carries an outcome label only — no query text, no tenant id as
  a label (cardinality and PII). Query text logging remains W2's existing, already-reviewed
  coverage log.
- **Authn/authz:** no new endpoint or credential; this is an internal adapter change reached only
  through existing authenticated paths.

## Compatibility & rollout

- **Contracts:** `IndexQuery` port, `SearchCandidatesRequest`, `CandidateHit`, and every
  `mcp-server`/`wiki` wire shape are unchanged. The one semantic change is `baseScore`'s *scale*
  under hybrid (still monotone, per decision 15) — documented in Phase 1; the sole absolute-score
  consumer in the repo is `SEARCH_LOW_SCORE_FLOOR`.
- **Schema:** purely additive (two generated columns, two indexes). No data backfill, no dual
  write, no expand-contract needed; old binaries ignore the columns. A rollback binary against the
  migrated schema works unchanged.
- **Rollout order:** merge Phases 1–5 with the flag off (behavior-neutral for every deployment) →
  enable the flag on the dogfood host first (`docs/ops/hosting.md`'s dogfood stack, via Doppler) →
  Phase 6 evidence → Phase 7 default flip → managed SaaS picks it up on its next image. The
  migration runs on first boot of the Phase-3 image on each host; its measured duration (Phase 3)
  decides whether the managed host needs a maintenance note.
- **Pagination across the flip (verified in Phase 5, 2026-10-12, against `search/src/app/search.ts`
  and `domain/cursor.ts`):** a cursor carries `{vector, filterHash, after:{score, ref}, queryHash,
  rerankApplied, rerankTopN, components, includePastExpired}` and **no retrieval-mode marker**.
  Every continuation page re-runs `indexQuery.searchCandidates` with the cursor's vector and the
  same hard-filter context (so tenant/sensitivity/temporal/supersession are re-applied on every
  page; `filterHash` and `queryHash` reject a changed filter or query text), re-ranks, and
  keyset-walks to the first item that sorts after `after` by *final score* (`isAfterMarker`;
  `findIndex === -1` ends pagination with an empty page). Consequence of a flag flip (or a rolling
  deploy mixing flag values) between page N and N+1: `after.score` was minted in one `baseScore`
  scale (cosine vs. normalized RRF) and is compared against the other, so the walk can **skip or
  repeat results or end early** — but it never errors (no `InvalidCursor`: nothing pins the mode),
  never widens visibility, and never crosses tenants. The same transient class applies to a
  lexical-arm error on one page only (that page's list is the dense list re-scaled by rank). It is
  bounded to cursors minted before the flip, in-flight at most one cursor lifetime. Accepted as the
  same class as any ranking change; **not** mitigated in this plan because pinning it needs a
  `domain/cursor.ts` contract change (a retrieval-mode marker, absent-field-compatible like
  `rerankApplied`), which belongs to a follow-up if flip-time pagination ever matters. Operators
  should flip the flag with a restart, not mid-session, as they would any ranking-affecting config.
- **Dependency failure during rollout:** Postgres is the only dependency touched; a lexical-arm
  error is contained inside the adapter (degrade to dense), so a bad FTS plan or a missing index
  on one host cannot take search down.

## Phase 2 results (recorded 2026-10-12)

**Chosen config:** `english`; text source = `content` + Layer-1 metadata `summary` + `questions`.
Hybrid = dense arm + lexical arm (`ts_rank_cd` over `websearch_to_tsquery('english', queryText)`),
unweighted RRF `k = 60`. Metadata `intent` adds nothing (identical numbers with and without it).

**Expression (landed in migration `0019`, Phase 3):**

```sql
-- chunks
ALTER TABLE chunks ADD COLUMN fts tsvector GENERATED ALWAYS AS (
  to_tsvector('english'::regconfig,
    content || ' ' || coalesce(metadata->>'summary', '') || ' ' || coalesce(metadata->>'questions', ''))
) STORED;
-- propositions (no Layer-1 metadata on that table; same config, content only)
ALTER TABLE propositions ADD COLUMN fts tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, content)) STORED;
-- query side: websearch_to_tsquery('english'::regconfig, $queryText); `fts @@ q`; ORDER BY ts_rank_cd(fts, q)
```

Caveats: (a) `metadata->>'questions'` is JSON-array text; quotes/brackets are tokenizer separators,
so it is fine. (b) The propositions arm was **not** measured (the live seed ran Layer 1 only, so no
propositions existed); its expression is by analogy. (c) Generated-column immutability was not
verified by the spike (it computed `to_tsvector` on the fly) — confirmed in Phase 3 by applying the
migration to a real server.

**Setup.** Scratch Postgres (knowhow-postgres image, own container, never the dogfood DB). Corpus
`tools/fixtures/golden-set-corpus.json` (79 docs / 364 chunks), queries
`tools/fixtures/golden-set-queries.json` (121; strata: symbol 30, question 30, narrow 20, broad 15,
components 14, temporal 12). Real `XenovaEmbedder` + real `XenovaReranker`. The spike patched
`PgIndexQuery.searchCandidates` locally (second lexical query, same hard filters, JS RRF `k = 60`,
normalized per A3) and the harness locally (reuse a seeded tenant; optional doc-level labels); none
of it was committed. All headline numbers: rerank actually applied
(`SEARCH_RERANK_TIMEOUT_MS=30000`), **doc-level** labels (see Open issues 1).

### Table A — live-LLM Layer-1 seeded corpus (gemma-4-e4b via LM Studio, layers 2/4 off; 364/364 chunks have summary + intent + questions)

The only corpus on which the metadata variants differ from content-only. Query side deterministic
(no HyDE).

| variant | ALL P@10 | MRR | R@10 | NDCG@10 | SYMBOL P@10 | MRR | R@10 | NDCG@10 | question NDCG | narrow NDCG | broad NDCG | components NDCG | temporal NDCG |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dense-only | .1488 | .8705 | .9559 | .8765 | .0967 | .8833 | .9667 | .9052 | .8769 | .9364 | .8654 | .9064 | .6826 |
| simple + content | .1496 | .8567 | .9642 | .8735 | .1000 | .9500 | 1.000 | .9631 | .8592 | .8941 | .8537 | .9064 | .6374 |
| english + content | .1496 | .8733 | .9642 | .8836 | .1000 | .9500 | 1.000 | .9631 | .8800 | .8941 | .8691 | .9328 | .6374 |
| simple + content+meta | .1496 | .8636 | .9642 | .8762 | .1000 | .9500 | 1.000 | .9631 | .8636 | .8941 | .8667 | .9064 | .6374 |
| **english + content+meta (CHOSEN)** | .1504 | .8857 | .9725 | .8940 | .1000 | .9500 | 1.000 | .9631 | .8800 | .9075 | .8691 | .9328 | .7207 |

### Table B — stand-in corpus (no LLM, `metadata = {}`; meta variants byte-identical to content variants, run only as a check)

| variant | ALL P@10 | MRR | R@10 | NDCG@10 | SYMBOL P@10 | MRR | R@10 | NDCG@10 | question NDCG | narrow NDCG | broad NDCG | components NDCG | temporal NDCG |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dense-only | .1488 | .8708 | .9559 | .8804 | .0967 | .8944 | .9667 | .9131 | .8677 | .9229 | .8857 | .9328 | .6918 |
| simple + content (= +meta) | .1496 | .8550 | .9642 | .8734 | .1000 | .9333 | 1.000 | .9508 | .8606 | .8956 | .8622 | .9064 | .6502 |
| english + content (= +meta) | .1496 | .8715 | .9642 | .8831 | .1000 | .9333 | 1.000 | .9508 | .8814 | .8956 | .8747 | .9328 | .6502 |

### Table C — harness as shipped (label = `[[DOC:..]]` marker in the hit's own chunk text, i.e. only the LAST chunk of each doc), stand-in corpus, rerank applied

| variant | ALL P@10 | MRR | R@10 | NDCG | symbol NDCG | symbol MRR | symbol R@10 |
|---|---|---|---|---|---|---|---|
| dense-only | .0719 | .5682 | .4945 | .4932 | .5421 | .5333 | .5667 |
| simple + content | .0719 | .5744 | .4945 | .4960 | .5421 | .5333 | .5667 |
| english + content | .0711 | .5785 | .4924 | .4952 | .5421 | .5333 | .5667 |

Under as-shipped labels the symbol stratum is flat (the labeling flaw hides lexical hits). With
rerank **not** applied (harness default timeout, 120/121 queries fell back), as-shipped labels,
stand-in corpus: dense ALL NDCG .3542 / symbol .4941; simple + content ALL NDCG lower, question NDCG
.1301 (dense .3077), temporal .0391 (dense .1149); english + content question .1662, temporal
.0391. Lexical-fused-without-rerank regresses question/temporal badly.

### Decision rule (Phase 2 acceptance) and outcome

A variant must beat dense-only on the symbol stratum **without** regressing the aggregate. All four
variants beat dense on symbol (NDCG@10 +0.058 on Table A; driven by sym-23 `DefaultChunker`
0 → 1.0, sym-04 .63 → 1, sym-27 .63 → 1; no symbol query got worse on Table A). Only
**english + content+meta** also holds every aggregate metric (P@10 +.0016, MRR +.0152, R@10 +.0166,
NDCG@10 +.0175). simple + content and english + content regress aggregate MRR or NDCG vs dense on
one corpus or the other; `simple` regresses aggregate NDCG and MRR on both. Selected: **english +
content+meta**. The plan's premise (lexical helps this corpus) is **not** falsified.

The plan's `simple` default hypothesis (A6) is refuted for this corpus: with
`websearch_to_tsquery`'s AND semantics and no stopword removal, long natural-language questions
match nothing sensible; `english`'s stopword removal/stemming keeps question-shaped queries intact.

**Magnitude caveat.** The effect is small and n = 121 queries from one corpus: 21 queries change
NDCG between dense and the chosen variant (7 better by a wide margin, ~6 worse; net +0.0175
aggregate). Narrow NDCG regresses within stratum (.9364 → .9075); temporal gains +.038; no
variance/CI was computed. The robust, repeatable signal is the symbol stratum (pure-identifier
queries dense cannot surface); the aggregate win is within noise-sized per-query flips.

### Open issues raised by the spike (owner decisions)

1. **Measurement-validity bug in `tools/golden-set-search-eval.ts` as shipped.** The judgment marker
   `[[DOC:id]]` is appended at the end of each document, so only the document's last chunk carries
   it; a hit on any earlier chunk of a relevant document is unlabeled and counted as a miss
   (verified: sym-15 `recallAtK` matches two chunks of `search-domain-retrieval-metrics` by term,
   neither carrying the marker). Absolute numbers are ~half of doc-level ones (dense ALL NDCG .49 vs
   .88); W2's baseline numbers and any Phase 6 comparison inherit this. The spike measured with
   doc-level labels (label from ANY chunk of the hit's document, de-duplicated by doc) as a
   throwaway patch. This contradicts Phase 2's "Reuses `tools/golden-set-search-eval.ts` as-is":
   the owner must decide whether labeling is fixed (a W2 follow-up) before Phase 6.
2. **Rerank fallback.** At the harness default rerank timeout, 118–120 of 121 queries fell back, so
   a default harness run is effectively dense + `RankingPolicy`, not production's rerank-on
   pipeline; lexical fusion looks much worse without the reranker (question/temporal collapse) and
   neutral-to-slightly-positive with it. Phase 6 must pin `SEARCH_RERANK_TIMEOUT_MS` (the spike used
   30000 for all headline numbers).
3. **Not measured:** the propositions lexical arm, summary/community arms, query-time HyDE
   interaction (variants ran with the no-LLM query stand-in), and metadata quality from the
   production model (gemma-4-e4b, not qwen/bedrock). Layer 1+2+4 seeding was ~43 s/chunk on
   gemma-4-e4b (~4 h), so only Layer 1 was seeded.
4. **Phase 4/5 note:** `ts_rank_cd` on an AND-ed `websearch_to_tsquery` returns zero rows for long
   questions containing a term absent from the corpus — the intended "arm contributes nothing"
   degrade — but it means the lexical arm only helps identifier/keyword-shaped queries, as observed.

## Phase 3 results (recorded 2026-10-12)

Migration `0019_add_chunk_proposition_fts.sql` lands the Phase 2 expression verbatim, with GIN
indexes `idx_chunks_fts` / `idx_propositions_fts`. Generated-column immutability is confirmed (the
file applies on a real Postgres 16.15). Measured on a scaled golden corpus (200,000 chunks with
Layer-1 metadata + 200,000 propositions; scratch container): 20.7 s chunks column rewrite, 2.0 s
chunks GIN index (27 MB), 2.1 s propositions column, 0.3 s propositions GIN index (6 MB); ~25 s in
total, +232 MB chunks / +47 MB propositions table size. Recorded in the migration header.
`rls-ddl.test.ts` is unchanged and green (no table created). One integration test,
`pg-chunk-proposition-fts.integration.test.ts`, proves population on insert and recompute on update.

## Phase 6 results (recorded 2026-10-12)

**Verdict: NO-GO on A7's bar. Leave `INDEXING_HYBRID_RETRIEVAL` default-off; Phase 7 does not flip it.**
The infrastructure (migration `0019`, fusion, kill switch) stays as an opt-in capability, per Phase 7's
own "if Phase 6 does not meet the bar" branch.

### Setup

- Working tree: branch `roadmap-workstream-3` at `87d05e7` plus the uncommitted Phase 1-5 changes (fusion
  + lexical arm + flag). Nothing in `tools/fixtures/` or any label was altered; the committed harness
  `tools/golden-set-search-eval.ts` was not edited (see "Harness caveat").
- Scratch Postgres container (`knowhow-postgres` image, own container, db `knowhow_p6`; never the
  dogfood DB, `assert-safe-test-postgres.ts` rule honored: db name is not `knowhow`), all migrations
  through `0019` applied. Corpus `golden-set-corpus.json` (79 docs / 364 chunks), queries
  `golden-set-queries.json` (121; symbol 30, question 30, narrow 20, broad 15, components 14, temporal 12).
- One seeded tenant reused by every run (so all five runs hit byte-identical rows/embeddings): live
  Layer 1 enrichment via gemma-4-e4b / LM Studio, layers 2/4 off, **364/364 chunks carry
  summary + intent + questions** (the Phase 2 Table A regime, and the configuration `0019`'s expression
  was chosen for). Propositions: none exist (Layer 2 off), so only the chunk lexical arm is exercised.
- Real `XenovaEmbedder` + real `XenovaReranker`, `SEARCH_RERANK_TIMEOUT_MS=30000` pinned (Phase 2 open
  issue 2): **rerank applied on 121/121 queries in every run, 0 fallbacks.** Query side deterministic
  (no HyDE, no LLM at query time), same as Phase 2 Table A.
- Runs: dense-only x2 (flag off), hybrid x2 (`INDEXING_HYBRID_RETRIEVAL=true`), lexical-only x1 (hybrid
  with the dense arm's rows forced empty; a throwaway local patch of a *scratch copy* of the adapter,
  not shipped, not committed, deleted after the run).
- Raw reports (`dense1`, `dense2`, `hybrid1`, `hybrid2`, `lexonly`, each with a `.doc` doc-level
  variant) were local-only and have since been deleted; the tables in this section are the record.

### Harness caveat (Phase 2 open issue 1 is still open)

The shipped harness labels a hit only if the hit's own chunk text carries the `[[DOC:id]]` marker, which
sits at the end of each document, so only the last chunk of a document can score. Both labelings are
reported. **Doc-level** (a hit is labeled by its chunk's document, de-duplicated by document; computed
by a scratch copy of the harness reading `chunks.document_id -> documents.source_id`) is the primary
table because it is the one that measures retrieval rather than chunk position; **as-shipped** is the
table W2's numbers would be comparable to. The verdict is the same under both.

### Table 1 - doc-level labels (primary)

| run | stratum | P@10 | MRR | R@10 | NDCG@10 |
|---|---|---|---|---|---|
| dense-only | ALL | .1504 | .8862 | .9676 | .8922 |
| hybrid | ALL | .1504 | .8702 | .9676 | .8834 |
| lexical-only | ALL | .0711 | .5854 | .5455 | .5358 |
| dense-only | symbol | .1000 | .9500 | **1.000** | .9631 |
| hybrid | symbol | .1000 | .9333 | **1.000** | .9508 |
| lexical-only | symbol | .1000 | .9333 | 1.000 | .9508 |
| dense-only | question | .1600 | .8639 | .9667 | .8729 |
| hybrid | question | .1600 | .8806 | .9667 | .8814 |
| lexical-only | question | .0400 | .3444 | .2778 | .2792 |
| dense-only | narrow | .1300 | .8946 | 1.000 | .9203 |
| hybrid | narrow | .1300 | .8562 | 1.000 | .8899 |
| lexical-only | narrow | .1050 | .8250 | .8583 | .8167 |
| dense-only | broad | .2867 | .9333 | .9278 | .8929 |
| hybrid | broad | .2867 | .8889 | .9278 | .8861 |
| lexical-only | broad | .1200 | .7333 | .4111 | .4751 |
| dense-only | components | .1286 | .9286 | 1.000 | .9328 |
| hybrid | components | .1286 | .9286 | 1.000 | .9328 |
| lexical-only | components | .0214 | .2143 | .1667 | .1764 |
| dense-only | temporal | .1417 | .6597 | .8472 | .6679 |
| hybrid | temporal | .1417 | .6181 | .8472 | .6483 |
| lexical-only | temporal | .0167 | .1667 | .1667 | .1667 |

### Table 2 - harness as shipped (last-chunk-marker labels)

| run | ALL P@10 | MRR | R@10 | NDCG@10 | symbol R@10 | symbol NDCG@10 |
|---|---|---|---|---|---|---|
| dense-only | .0686 | .5599 | .4773 | .4800 | .5333 | .5087 |
| hybrid | .0678 | .5620 | .4690 | .4770 | .5000 | .4877 |
| lexical-only | .0215 | .2149 | .1742 | .1827 | .3667 | .3667 |

### Noise floor

Dense-only run twice, and hybrid run twice, on the same seeded tenant: **every per-query and aggregate
metric is bit-identical** (query side is deterministic: no HyDE, deterministic cross-encoder, ONNX
embedder). Noise floor = 0.0000 on every metric, so any aggregate delta in Table 1 is a real property of
this corpus and configuration, not run-to-run jitter. (It is *not* a statement about generalization:
n = 121 from one corpus; see paired breakdown.)

### Paired breakdown, hybrid vs dense-only (doc-level)

17 of 121 queries change; **7 better, 10 worse** (net aggregate NDCG@10 -0.0088, MRR -0.0160).
Worse: sym-21 `parseAssertedAt`, sym-26 `splitIntoUnits`, gen-04 `parseAssertedAt()`, gen-06
`splitIntoUnits()`, cmp-04 (all MRR 1.0 -> 0.5, i.e. the right document drops from rank 1 to rank 2),
tmp-06, gen-26, gen-21, gen-08, gen-18. Better: sym-04 `DEFAULT_EMBEDDING_MODEL`, cmp-09, gen-22,
gen-16 `TIER1_PLUGIN_ENABLED`, gen-56, gen-59, gen-34. Under as-shipped labels only 4 queries change
(sym-10 `RankingWeights` 1.0 -> 0, gen-08 worse; sym-04, gen-16 better).

### Latency

Wall-clock around `Search.execute` (the harness's `latencyMs`, per query; the OTel
`search_query_duration_ms` instrument is wired in `main.ts`, not in the harness, so it was not
observable here):

| run | p50 | p95 | mean | max |
|---|---|---|---|---|
| dense-only (run 1 / run 2) | 601 / 596 ms | 677 / 723 ms | 600 / 596 ms | 1073 / 838 ms |
| hybrid (run 1 / run 2) | 591 / 592 ms | 628 / 626 ms | 582 / 584 ms | 722 / 726 ms |
| lexical-only | 32 ms | 92 ms | 36 ms | 386 ms |

At 364 chunks the second round trip is below the noise of the cross-encoder rerank that dominates
(~0.6 s); no p95 regression. This says nothing about scale, see the scale check.

### Lexical-arm contribution (`indexing_hybrid_lexical_arm_total` equivalent, counted via the
`onLexicalArmOutcome` callback; identical in both hybrid runs)

| outcome | queries | share |
|---|---|---|
| contributed | 79 | 65.3% |
| empty (AND-ed tsquery matched nothing) | 42 | 34.7% |
| error | 0 | 0% |

Of the 1,210 results returned across the hybrid run, 200 (16.5%) were also in the lexical arm's list;
only **8 (0.7%) were not in the dense list at all** (the only rows lexical can add that dense could
not surface). 79 queries had at least one lexical-list result in their final top-10.

### Scale check (dedicated scratch DB `knowhow_p6_scale`, same container, separate from the eval DB)

One synthetic tenant, **500,000 chunks** (10,000 docs x 50), 100 tokens each drawn log-uniformly from a
5,000-term vocabulary (Zipf-like), a `fact_context` row per chunk, migration `0019` applied before the
load (generated column populated on insert). Table 1,147 MB total, `idx_chunks_fts` 144 MB. Timed
through the real `PgIndexQuery.searchCandidates` lexical path (all four hard filters, `limit = 50`, the
production overfetch floor, the production 30 s `statement_timeout` on the pool; dense arm
forced empty so only the lexical query runs), 6 repetitions, warm cache, local container:

| query | matching chunks | median | max |
|---|---|---|---|
| rare identifier (5 chunks) | 5 | 2 ms | 13 ms (cold) |
| mid-frequency term (~3% of chunks) | 14,362 | 92 ms | 114 ms |
| very common term (~100% of chunks) | 499,884 | 1,629 ms | 1,668 ms |
| two very common terms | 495,988 | 2,374 ms | 2,403 ms |
| five very common terms (natural-language shape) | 394,294 | 3,781 ms | 3,805 ms |

The rare/identifier case that motivates the feature is cheap; cost is O(matches) as predicted
(`ts_rank_cd` ranks every match before `LIMIT`). The very-common-term rows are a deliberate worst case
(a term in ~every chunk; real English stopwords are removed by the `english` config, so production terms
rarely sit there), and none approach the 30 s timeout, but 1.6-3.8 s added *sequentially* after the dense
arm is a 3-6x slowdown of a ~0.6 s search at that tenant size. If hybrid is ever revisited, the fix is
decided from these numbers: cap the pre-rank match set (e.g. rank only the first N GIN matches) or
switch to `ts_rank`. Not done here; the verdict is no-go on quality grounds regardless.

### Decision against A7

A7's bar: symbol-stratum recall@10 improves **and** aggregate NDCG@10 / MRR do not regress beyond noise.

- Symbol recall@10: **1.000 -> 1.000 (no improvement; dense already at the ceiling)** under doc-level
  labels; **.5333 -> .5000 (worse)** as shipped. **Fails.**
- Aggregate NDCG@10 -0.0088 and MRR -0.0160 (doc-level), NDCG@10 -0.0030 (as shipped), against a
  noise floor of exactly 0. **Fails.**
- Latency: no p95 regression at golden-set scale; scale check recorded above.

**Go/no-go: NO-GO.** Premise check: Phase 2 reported hybrid lifting symbol NDCG@10 .9052 -> .9631 on
Table A; here the *dense-only baseline itself* reaches symbol NDCG .9631 / recall 1.000 with the
cross-encoder applied, so the lexical arm has no recall to add on this fixture and its fusion only
perturbs dense's rank-1 on exact-identifier queries (`parseAssertedAt`, `splitIntoUnits`). The dense
baseline differs from Table A's (.9052) for reasons this phase did not diagnose (a fresh LLM Layer-1
seeding with different metadata text, and the tree now contains W1's embedder window fix are both
candidates; neither was isolated), so the Phase 2 number and this one are not directly comparable.

### Open issues for the owner

1. Phase 2 open issue 1 (harness labeling) remains unfixed in `tools/golden-set-search-eval.ts`; both
   labelings are reported above. It does not change the verdict, but any W2 baseline recorded as
   shipped inherits it.
2. The lexical arm's only unique contribution on this fixture is 8 results; the fixture's identifier
   queries are already solved by dense + rerank. A harder identifier stratum (identifiers absent from
   any chunk's neighborhood semantics, or a larger corpus where dense recall degrades) would be the
   evidence needed to reopen hybrid; that is a fixture/label decision and was not touched here.
3. Not measured: propositions arm (none seeded), HyDE interaction, Bedrock/qwen-generated metadata, a
   realistic-tenant dense-vs-hybrid latency at 500k (dense arm HNSW build was out of scope for the
   scale check).

## Follow-up results (2026-10-12)

Added after the owner decided to keep hybrid as an opt-in capability. Full write-up, with the
numbers, is the "Follow-up measurements" block under Workstream 3 in `docs/roadmap.md` (the raw
JSON reports were local-only and have been deleted). Summary of what changed in this plan's
open issues:

- **Harness labeling bug — fixed** in `tools/golden-set-search-eval.ts` (document-granularity
  judging via `GetRef`, de-duplicated per document). Every as-shipped number in the Phase 2/6
  sections above used last-chunk-marker labels and is superseded by the doc-level numbers.
- **Phase 2 vs Phase 6 baseline gap — explained:** Layer-1 seeding variance, not a harness bug.
  Re-running queries against one tenant is deterministic; reseeding is not (symbol NDCG
  .9175 vs .9631 from two seedings alone).
- **Propositions arm, HyDE interaction, 500k latency — measured.** Propositions + HyDE is the
  one configuration where hybrid is clearly positive (+.0365 NDCG over dense-under-HyDE),
  on a single seeding.
- **Decision:** keep as opt-in, default off (the flip in Phase 7 was not taken).
- **Review follow-ups applied:** lexical-arm temporal integration cases (past-expired,
  not-yet-effective, recurring window), the misleading flag-off test renamed, the Phase 5
  "concurrently" wording corrected to sequential, the cursor-across-flag-flip gap documented in
  `spec-search.md` and on the flag.
