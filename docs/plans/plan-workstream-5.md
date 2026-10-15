# Plan: Vector index and dense-arm efficiency (Workstream 5)

**Status: Implemented (2026-10-15) as an opt-in capability, defaults unchanged. Phases 1-4 and 6 done; Phase 5 (quantization) skipped per the O3 no-go; O2 no-go, so no default flip (needs explicit owner approval). Open: real-embedding recall at a large tenant.** Sequences `docs/roadmap.md`'s 2026-10-11 entry, Workstream 5 only
("Vector index + embedding efficiency", plus the 2026-10-12 lead recorded under it), into 6 phases.
Requirements source: that roadmap entry. There is no PRD, and this plan decides nothing the roadmap,
`docs/specs/spec-indexing.md`, `docs/specs/spec-search.md` or `docs/rules/architecture.md` has not;
three real decisions it surfaces are listed as **Open decisions** and gate the phases that depend on
them. Built against `docs/rules/architecture.md` (rules 5, 11, 13, 14 matter most) and
`docs/rules/rule-testing.md` (pyramid; rule 7 real Postgres for adapter tests; rule 10 dedicated test
DB), in the format of `plan-workstream-3.md` / `plan-workstream-4.md`. Every "current state" claim
below was checked against the tree on 2026-10-15.

**Why now:** Workstreams 2-4 are landed, so the eval spine (`tools/golden-set-search-eval.ts`) can
judge a retrieval-plan change before it defaults on. Workstream 3's scale check measured the dense
arm alone at 2.2-2.5 s at 500,000 chunks on synthetic data and saw a hash-join plan instead of an HNSW
scan: if real, it dominates `ef_search` tuning, which is why this plan **measures first**.

## Grounding and corrections (verified against the code)

- **The HNSW index is the pgvector default build and `ef_search` is never set.**
  `0003_create_embeddings.sql:25-26`: `USING hnsw (embedding vector_cosine_ops) WITH (m = 16,
  ef_construction = 64)`, one index over every tenant and every `source_type`. No `hnsw.ef_search`,
  `hnsw.iterative_scan` or `SET` of either appears anywhere in `packages/`, `apps/` or `tools/`
  (grep, 2026-10-15). `spec-indexing.md:1579` calls the build parameters "conservative defaults".
- **The production dense statement is probably not index-driven, and nothing tests that.**
  `SEARCH_CANDIDATES_SQL` (`pg-index-query.ts:368-~455`) is three `UNION ALL` arms, each a join of
  `embeddings` x `chunks`/`propositions`/`summaries` x `fact_context` (+ a conflict `LATERAL`), with
  `ORDER BY base_score DESC, ref_type, ref_id LIMIT $5` over the outer union, where
  `base_score = 1 - (e.embedding <=> $1)`. An index scan can only serve an `ORDER BY` on the bare
  distance operator against the indexed table. The only index test,
  `postgres-adapters.integration.test.ts:307-335`, plans a *bare*
  `SELECT id FROM embeddings ORDER BY embedding <=> $1 LIMIT 5` with `enable_seqscan = off`, so it
  proves the index is usable for that shape, not for the shipped statement.
- **If the index is ever used, the default `ef_search = 40` is below the overfetch floor.**
  `SEARCH_OVERFETCH_FLOOR = 50`, `FACTOR = 5`, `CAP = 500` (`search/src/app/overfetch.ts`). An HNSW
  scan returns at most `ef_search` rows (pgvector < iterative scan), so `LIMIT 50` would silently
  return <= 40, and every tenant/sensitivity/temporal/supersession filter is applied *after* the ANN
  step. This is the standard pgvector filtered-search failure and is the actual risk of "just make it
  use the index".
- **One global index, many tenants.** The `tenant_id` predicate and the RLS policy
  (`tenant_id = current_setting('app.tenant_id')::uuid`, `FORCE ROW LEVEL SECURITY`) filter after ANN
  candidate generation, so a small tenant sharing an index with a large one can be starved of
  candidates. `db_target` routing (`withTenantScopedConnection`, `tenant-scoped.ts:44`) already gives a
  per-tenant dedicated-instance escape hatch (`spec-tenancy.md`).
- **The tenant-scoped transaction is the right place for per-query settings.**
  `withTenantScopedConnection` runs `BEGIN` + `SET LOCAL app.tenant_id` (`tenant-scoped.ts:54-55`) on
  one checked-out connection, so a transaction-local `hnsw.ef_search` cannot leak across pooled
  connections. `PgIndexQuery` already takes a trailing `PgIndexQueryOptions` object
  (`pg-index-query.ts:1051-1061`: `hybridRetrieval`, `onLexicalArmOutcome`) fed from
  `indexing.config.ts` (`hybridRetrievalEnabled`, `:282`): the precedent for a new knob and a
  composition-root-owned outcome callback.
- **Embeddings are 384-dim `vector(384)` and the dimension is hard-wired in four places**:
  migration 0003, `xenova-embedder.ts:28`, `main.ts:2002` and `wiki-admin-cli.ts:508` (both assert
  `embedder.dimensions`), and `search/src/domain/cursor.ts:38` (`CURSOR_VECTOR_DIMENSIONS`). Index-level
  compression (halfvec / binary) leaves the column and these untouched; Matryoshka truncation changes
  the dimension and does not.
- **The embedder is still `Xenova/all-MiniLM-L6-v2`**, which is not Matryoshka-trained. Workstream 1
  part (b), the embedder comparison, is not done (roadmap WS1 deferred follow-ups). So Matryoshka is
  not evaluable here until a Matryoshka-capable model is chosen.
- **pgvector version is unpinned.** `docker/postgres.Dockerfile` builds `FROM pgvector/pgvector:pg16`
  (floating tag, Postgres 16.14 noted in its header). Iterative index scans need pgvector >= 0.8.0 and
  `halfvec`/`binary_quantize` need >= 0.7.0. The shipped version is **not known from the repo** and is
  Phase 1's first measurement.
- **Other `embeddings` readers must keep working under any index change**: `pg-raptor-store.ts:22,30`
  (reads chunk/summary vectors for clustering), `pg-reconciliation-source.ts:153,161`, deletes at
  `pg-document-store.ts:65`, `pg-community-store.ts:60`, `pg-raptor-store.ts:46`. None orders by
  distance; all key on `(tenant_id, source_type, source_id)`. Keeping the `embedding` column
  full-precision `vector(384)` (compress only in an index expression) leaves all of them unchanged.
- **Migrations run through the server's migration runner at boot** and `0019` documents that "there is
  no CONCURRENTLY form inside a transaction" (`0019_add_chunk_proposition_fts.sql:48`): an index build
  blocks writes to `embeddings` for its duration.
- **The W3 scale check was ad hoc and its harness was not committed** (scratch DB
  `knowhow_p6_scale`, raw reports deleted). Phase 1 therefore needs a reproducible harness; seeding
  with raw `INSERT`s into another module's tables would breach architecture rule 11 and is not covered
  by the documented exceptions (those are one-time least-privilege scripts against real data).
- **Search-side consumers of `baseScore` are scale-insensitive to this change.** The dense arm's
  `baseScore` stays `1 - cosine distance` under every option below (an ANN restructure or an expression
  index changes *which* rows are returned and, for quantized distance, possibly their order before an
  exact re-score, not the score scale). RRF/hybrid (`INDEXING_HYBRID_RETRIEVAL`, default off) is
  unaffected.

## Scope

**In scope**
- Reproducible dense-arm measurement at realistic scale: plan shape, latency, ANN-vs-exact recall,
  small-tenant-in-large-index case (Phase 1).
- A recorded decision on how the dense arm reaches the HNSW index, with the spec amendments it needs
  (Phase 2).
- `PgIndexQuery`-internal changes behind a default-no-op switch: transaction-local `hnsw.ef_search`
  (and `hnsw.iterative_scan` if the shipped pgvector supports it), a restructured dense statement if
  Phase 2 selects one, a dense-arm outcome callback, and the regression test the current index test
  fails to be (Phase 3).
- A measured `ef_search` default against the eval spine and the exact-kNN baseline (Phase 4).
- *Conditional*: int8 (`halfvec`) / binary quantization as an index expression with exact re-score
  (Phase 5), only on a Phase 1/4 finding that index size or latency warrants it.
- Doc closure: roadmap, `spec-indexing.md`, `spec-search.md`, `docs/ops/hosting.md`,
  `documentation_index.md` (Phase 6).

**Out of scope** (with where each is tracked)
- **Matryoshka truncation / any embedding-dimension change**: blocked on Workstream 1 part (b)
  (embedder comparison + swap PRD); a dimension change is a migration + backfill that PRD owns
  (roadmap WS1). Re-evaluate in that PRD, using this plan's harness.
- **Changing the embedder model**: Workstream 1.
- **Query routing, multi-query expansion**: Workstream 6. **Ingest dedup**: Workstream 7.
- **Changing the lexical arm** (cap pre-rank match set / `ts_rank`): Workstream 3's recorded
  follow-up; only revisited if hybrid is re-enabled.
- **Reranker latency** (~0.6 s, dominates at golden scale): `plan-cross-encoder-reranking.md`
  territory, not this plan.
- **The gating flip of the retrieval eval** (`--gate` + baseline): Workstream 2's recorded future
  decision. This plan *uses* the eval, it does not change its CI posture.
- **Per-tenant physical partitioning / partial indexes** are only a Phase 2 *candidate*; building
  them is out of scope unless the owner selects them (Open decision O1), in which case they get their
  own spec amendment and plan.

## Open decisions (these are the owner's; each blocks the phase noted)

- **O1: how the dense arm reaches the index. Blocks Phase 3. Decided in Phase 2 *from Phase 1's
  numbers*.** Candidates, none adopted yet:
  (a) *Iterative index scan* (`hnsw.iterative_scan = relaxed_order|strict_order`, pgvector >= 0.8):
  smallest change, keeps the current filter-after-ANN semantics but keeps scanning until `LIMIT` rows
  survive the filters or `hnsw.max_scan_tuples` is hit; `strict_order` preserves exact distance order.
  (b) *ANN-first restructure*: each arm becomes `SELECT ... FROM embeddings ... ORDER BY embedding
  <=> $1 LIMIT n*k` as an inner CTE, then joins `chunks`/`fact_context` and applies every hard filter
  to those rows. Works on any pgvector version; **every filter still applies to every returned row**
  (security-neutral) but the candidate set becomes approximate and may be short.
  (c) *Per-tenant or partitioned index* (partial index per large tenant, or `embeddings` partitioned by
  `tenant_id`): exact tenant isolation in the index, a schema/data-shape change with operational cost
  (index per tenant, DDL on tenant create).
  (d) *Leave the plan alone* if Phase 1 refutes the lead or the cost is acceptable at expected tenant
  sizes (`spec-indexing.md:1575-1576` headroom claim: 50M+ vectors, sub-100 ms): ship only `ef_search`
  plumbing.
  **Recommendation (not a decision): (a) if the pinned pgvector is >= 0.8 and Phase 1 shows the
  restructure-free path works; otherwise (b).** (c) only if (a)/(b) fail the small-tenant case.
- **O2: is approximate dense retrieval acceptable, and with what recall floor? Blocks Phase 3.**
  Today the dense arm is effectively exact kNN-then-filter at small scale (a seq/hash-join plan).
  Any index-driven plan makes the candidate set approximate. This is a product-level semantics change
  (`spec-search.md` pipeline stage 3). Recommendation: accept, with a *measured* floor of ANN
  recall@overfetch >= 0.95 against exact on the Phase 1 harness and a golden-set NDCG@10 /
  MRR regression bound of < .01 (the W4 go-bar convention), enforced at Phase 4.
- **O3: is quantization worth its rollout cost? Blocks Phase 5 only.** Decided from Phase 1/4's index
  size and latency at the largest tenant we actually run, not from first principles. Recommendation:
  default **no-go** unless the HNSW index no longer fits in `shared_buffers`/RAM headroom on the
  managed instance or latency misses a target the owner states.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls an implementer may override; none changes a module boundary.

- **A1: the new knobs are env vars read at process start** (`INDEXING_HNSW_EF_SEARCH` integer,
  parsed with the existing `parseOptionalPositiveInt`, `apps/server/src/config/parse-number.ts:30`;
  unset = pgvector default = no behavior change; `INDEXING_HNSW_ITERATIVE_SCAN` one of
  `off|relaxed_order|strict_order`, default `off`, **added only if Phase 2 selects O1(a)**), under `indexing.config.ts`, threaded through
  `PgIndexQuery`'s trailing options at every construction site (`main.ts`, `wiki-admin-cli.ts`,
  `tools/golden-set-search-eval.ts`; re-grep) per architecture rule 13. They are listed in
  `docker-compose.yml`'s explicit env allowlist (an unlisted var is silently ignored, as the W4 plan
  verified). *Override:* fold both into one `INDEXING_DENSE_ANN` mode flag.
- **A2: the setting is applied with `SELECT set_config('hnsw.ef_search', $1, true)`** (transaction-
  local, parameterized, value validated as an integer in `[1, 1000]` first) inside
  `searchCandidates`' existing tenant-scoped transaction, not `SET LOCAL ... = <string>`.
  `hnsw.ef_search` must also be clamped to `>= req.limit` when the chosen option needs it (pure
  function, unit-tested).
- **A3: measurement seeds through `@knowhow/indexing`'s exported `PgDocumentStore`/`PgVectorStore`**
  (barrel only, rule 14; ports, rule 11), not raw SQL, with synthetic documents and random unit
  vectors, into a dedicated scratch DB guarded by `tools/assert-safe-test-postgres.ts` (testing rule
  10). Plan capture uses Postgres `auto_explain` (`log_analyze`, `log_min_duration_statement = 0`,
  scoped to the scratch DB) so the *shipped* SQL text is planned without exporting it or widening any
  module surface.
- **A4: `SEARCH_CANDIDATES_SQL` is exported from `pg-index-query.ts` (the file, not the package
  barrel) for the Phase 3 regression test only.** Same-package test import; rule 14 governs the
  barrel and is untouched.
- **A5: `ef_search` is deliberately *not* added to the pagination `filterHash`.** It changes recall,
  not filter semantics, and the cursor already tolerates concurrent-ingest drift between pages
  (`search/src/domain/cursor.ts`). A restart that changes it mid-pagination can reorder a page-2
  candidate at the margin. Recorded in Compatibility. *Override:* add it, accepting the W4
  "one-time cursor invalidation" cost.
- **A6: a quantization migration, if built, lands as a new `0020_*.sql` that only adds an index
  expression**; no column is changed or dropped, so rollback is `DROP INDEX`.

## Phase 1: Measure the lead (no production code change)

**Why first:** the roadmap marks the lead "not yet verified, synthetic data, hand-written EXPLAIN".
Every later phase's shape depends on whether it is real, and a reproducible harness is the
precondition for "measured, not trusted" (roadmap WS5). Nothing in `packages/` or `apps/` changes.

- `tools/dense-arm-scale-check.ts` + `.test.ts`: seeds one scratch DB at 50k / 200k / 500k chunks,
  plus a **two-tenant** shape (one large, one small) to exercise the global-index starvation case,
  through `PgDocumentStore`/`PgVectorStore` (A3). Reuses `assert-safe-test-postgres.ts`; mirrors the
  W3 scale-check parameters recorded in `plan-workstream-3.md` "Scale check" (10,000 docs x 50) so
  numbers are comparable.
- Captures, per size: `SELECT extversion FROM pg_extension WHERE extname = 'vector'`; the
  `auto_explain` plan of the production statement (does it contain `idx_embeddings_hnsw`?); p50/p95
  latency of `PgIndexQuery.searchCandidates` at `limit` 50 / 150 / 500 (the overfetch floor, a typical
  `limit 10 x 5` and the cap), warm; **exact baseline** by forcing `enable_indexscan = off` on a
  brute-force `ORDER BY embedding <=> $1`; ANN recall@limit vs that baseline for a fixed query set;
  index size (`pg_relation_size('idx_embeddings_hnsw')`) vs table size.
- Re-runs the W3 500k dense measurement on the shipped SQL, not a hand-written EXPLAIN, and records
  whether the 2.2-2.5 s figure reproduces.

**Tests:** the harness's own pure helpers (percentile, recall@k, config parsing) are unit-tested; the
run itself is a measurement artifact, not a gated test (stated, as W3 Phase 6 did). No integration
test is added in this phase.

**Observability & rollback:** none (tooling only; scratch DB). Rollback: delete the tool.

**Acceptance:** `docs/roadmap.md` records pgvector's version, the plan text (index vs hash join) for
the shipped SQL, latency and recall at each size, and a "confirmed / refuted / partially" verdict on
the lead. If **refuted and acceptable**, Phases 3's restructure and Phase 5 collapse to O1(d).

## Phase 2: Decision gate and spec amendments (docs only)

**Why next:** O1/O2 change a normative retrieval semantic (exact -> approximate, per
`spec-search.md` stage 3) and possibly a schema shape; the repo's convention is a spec amendment
before code (`plan-workstream-2.md` Phase 1, `plan-workstream-4.md` Phase 1).

- Owner decides O1 and O2 using Phase 1's table (O3 may wait until Phase 4).
- Amend `spec-indexing.md` (HNSW parameters, retrieval interplay; replace the "sub-100 ms at 50M"
  headroom claim with the measured figure) and `spec-search.md` (stage 3 retrieval is approximate
  under an index plan; the recall floor; the short-return case) and `spec-tenancy.md` only if O1(c).
- If O1 selects (c), stop and write a separate plan: it is a schema/ops change, not this plan's
  Phase 3.

**Tests:** doc consistency review only (plan-review of the amendments).

**Observability & rollback:** none. Rollback: revert the docs.

**Acceptance:** O1 and O2 are recorded with their evidence in the amended specs and the roadmap, and
Phase 3's deliverables below are updated to the chosen option.

**Status (2026-10-15): done.** Chosen: **O1 = (a)** iterative scan (pgvector 0.8.6 measured), with
**(b)** as the fallback if (a) fails O2's bar; **O2 = accept** with the 0.95 / .01 floor; **O3 =
no-go**. Pin: `docker/postgres.Dockerfile` -> `pgvector/pgvector:0.8.6-pg16`. Phase 3 therefore
means: settings only (`hnsw.ef_search` + `hnsw.iterative_scan`, so `INDEXING_HNSW_ITERATIVE_SCAN`
is added per A1), no SQL restructure unless (a) fails; the plan-shape integration test is
unskipped once the settings make the shipped statement index-plannable.

**Phase 3 outcome (2026-10-15): (a) alone does NOT make the shipped statement index-plannable
(measured at 200k chunks, with and without `enable_seqscan = off`), so fallback (b) was built** as
`SEARCH_CANDIDATES_ANN_SQL` (per-arm `ORDER BY` bare distance `LIMIT $5`, filters unchanged),
gated on either knob; `INDEXING_HNSW_ITERATIVE_SCAN` added; shipped statement unchanged. Evidence
and the not-met O2 recall on synthetic data are in `docs/roadmap.md`'s Phase 3 entry. Phase 4
(real-embedding recall + golden-set pairing) is the remaining gate before any default.

## Phase 3: Plan fix + `ef_search` plumbing (default no-op)

**Why next:** needs Phase 2's decision. Everything ships inert: with both knobs unset the statement
and behavior match today's.

- `packages/indexing/src/domain/ann-settings.ts` (new, pure): `resolveEfSearch(configured, limit)`
  and iterative-scan value validation. No I/O; unit-tested.
- `PgIndexQuery` (`pg-index-query.ts`): `PgIndexQueryOptions` gains `efSearch?`, `iterativeScan?`,
  `onDenseArmOutcome?` (same pattern as `onLexicalArmOutcome`, throwing callback swallowed). Inside
  the existing tenant-scoped transaction, `set_config` the settings per A2 before the dense
  statement. Apply Phase 2's option to `SEARCH_CANDIDATES_SQL`: for (a) settings only; for (b) the
  per-arm ANN-first CTE with **the existing `SENSITIVITY_FILTER_SQL`, `SEARCH_CANDIDATES_TEMPORAL_
  WINDOW_SQL`, `SUPERSESSION_FILTER_SQL` fragments reused unchanged** (never a copy: the same
  discipline W3 Phase 5 imposed on the lexical arm).
- `indexing.config.ts` + `main.ts`/`wiki-admin-cli.ts`/harness wiring; `docker-compose.yml` allowlist
  (A1).
- **Startup capability probe (reliability, not optional).** `set_config` on a GUC the installed
  pgvector does not define (`hnsw.iterative_scan` < 0.8) raises at *query* time, which would fail
  every search, not just misconfigure one. At boot, when either knob is set, run `SHOW
  hnsw.ef_search` / `SHOW hnsw.iterative_scan` once on the default pool; on error log
  `error.name` once at error level and **drop the unsupported knob (run as unset)** rather than
  throw per query. Unit-tested with a faked pool (probe ok / probe throws).
- `SEARCH_CANDIDATES_SQL` exported from its file (A4) for the regression test.
- Telemetry via `onDenseArmOutcome`: `indexing_dense_arm_short_total` (the dense statement returned
  fewer than `limit` rows; a cheap, query-free proxy for filter starvation, since a tenant that
  genuinely has fewer matching rows also trips it, so read it against corpus size, as
  `hosting.md`'s note will say) and a dense-arm duration histogram, wired at the composition root like
  `onLexicalArmOutcome` (`main.ts:~2750`), low-cardinality labels only (`outcome`).

**Tests (pyramid):**
- *Unit (many):* `resolveEfSearch` clamping and `>= limit` rule; config parsing (unset, valid,
  non-integer, out of range -> startup error, per the config convention); `PgIndexQuery` with a
  faked pool asserts the `set_config` call is made only when configured and never concatenated;
  callback-throws-is-swallowed.
- *Integration (few, real Postgres, rule 7/10):* (1) the production statement *with*
  `enable_seqscan = off` plans `idx_embeddings_hnsw` (the test the existing one is not); (2) results
  with the chosen option equal the exact baseline at small N; (3) a tenant-isolation and
  sensitivity regression: a `confidential` row more similar than any `public` row never appears for
  a `public` caller and a second tenant's nearer vector never appears, under the new plan; (4)
  settings do not leak: a second query on a pooled connection sees the default.
- *Eval (not gated):* paired golden-set run with the setting off and on; Phase 4 owns the figures.

**Observability & rollback:** rollback is unsetting the env vars + restart (inert). The new counter
makes starvation visible before any default flips. No schema change.

**Acceptance:** with knobs unset, existing integration suite and golden-set numbers are identical;
with knobs set, tests (1)-(4) pass; the regression test fails on the pre-change statement (verified by
running it against `main`'s SQL once, recorded in the PR note).

## Phase 4: `ef_search` sweep, verdict and default

**Why next:** needs Phase 3's knob and the Phase 1 harness; also resolves O3's inputs.

- Sweep `ef_search` in {40, 64, 100, 200, 400} (and `iterative_scan` modes if applicable): p50/p95
  latency, ANN recall@limit vs exact (Phase 1 harness), and golden-set NDCG@10 / MRR / R@10 paired on
  **one seeded tenant** (W3's recorded lesson: reseeding adds SD ~.009 ALL NDCG, so pair, do not
  reseed between arms).
- Choose the smallest `ef_search` meeting O2's floor and the latency target; record figures.
- Flip the default only on the recorded go **and explicit owner approval** (W4 Phase 6 convention);
  otherwise it stays opt-in.

**Tests:** config unit test for the new default if flipped (reusing the `enabledUnlessLiterallyFalse`
idiom where boolean); the sweep is the evaluation, report local-only, figures in the roadmap.

**Observability & rollback:** the Phase 3 counter + `search_query_duration_ms` before/after;
rollback = explicit env override + restart.

**Acceptance:** roadmap carries the table and a go/no-go against O2's bar, and O3's inputs
(index size vs RAM, p95 at the largest tenant).

## Phase 5 (conditional on O3): Index-level quantization

**Why here:** only if Phase 1/4 show index size or latency is a real problem. Skipped otherwise
(recorded as such).

- `0020_*.sql`: an expression index, `USING hnsw ((embedding::halfvec(384)) halfvec_cosine_ops)` or
  a `binary_quantize(embedding)::bit(384)` index with `bit_hamming_ops`, per measurement; the
  `embedding` column and its writers/readers are untouched (Grounding, "Other `embeddings` readers").
- Query side: the dense arm orders by the *same expression* (an index is only used on an exact
  expression match), takes `limit x k` candidates, and **re-scores them with the full-precision
  `embedding <=> $1`** so the returned `baseScore` is the true cosine (the score-scale finding
  above). The re-score pool size `k` is itself measured.
- Build the new index before dropping the old one; the build blocks `embeddings` writes (no
  `CONCURRENTLY` inside the migration transaction, `0019:48`), so the rollout note below applies.

**Tests:** unit: expression/param construction and re-score-pool arithmetic (pure). Integration:
index is used for the new expression; re-scored scores equal full-precision cosine; the Phase 3
isolation/sensitivity tests re-run unchanged. Eval: recall vs exact and golden-set bar as Phase 4.

**Observability & rollback:** index-size and latency before/after recorded; rollback is `DROP INDEX`
of the new index while the old one remains (A6).

**Acceptance:** recall and golden-set bars met with a recorded size/latency gain, or a recorded
no-go that leaves the schema untouched.

## Phase 6: Doc closure (done 2026-10-15)

- `docs/roadmap.md`: gap row 5 and Workstream 5 updated with verdicts; "Lead recorded" resolved.
- `spec-indexing.md`, `spec-search.md` (status lines of Phase 2's amendments), `docs/ops/hosting.md`
  (a new "Dense retrieval settings" operator note: how to read the counter, how to roll back),
  `documentation_index.md`, `CHANGELOG.md`.

**Tests:** doc consistency review. **Observability & rollback:** n/a.
**Acceptance:** shipped state, defaults and open items match the recorded verdict.

## Requirement -> test traceability

| Requirement | Test | Level | Phase |
|---|---|---|---|
| The lead is verified against the shipped SQL, not a hand-written one | Plan text recorded from `auto_explain` | Measurement | 1 |
| `ef_search` is bounded and `>= limit` where required | `resolveEfSearch` unit tests | Unit | 3 |
| Setting is transaction-local and never string-built | faked-pool + pooled-connection integration | Unit + Integration | 3 |
| Unsupported pgvector setting degrades, never fails queries | startup-probe faked-pool tests | Unit | 3 |
| Production statement uses the HNSW index | `EXPLAIN` on exported `SEARCH_CANDIDATES_SQL` | Integration | 3 |
| No cross-tenant / over-sensitivity row under ANN | isolation + sensitivity regression | Integration | 3 |
| Approximate results meet the recall floor | ANN-vs-exact recall, golden-set paired | Measurement | 4 |
| Re-scored score equals true cosine (quantization) | score-equality | Integration | 5 |

## Security review

New surfaces: a new session-level Postgres setting derived from config, a possibly restructured
retrieval statement (the one place every hard filter lives), and a possibly new index. No new
endpoint, credential or caller-controlled input.

- **Filter bypass under ANN-first (the primary risk).** Moving ordering ahead of the joins must not
  move any filter off any row it returns. The plan reuses the existing filter *fragments* verbatim
  and tests a `confidential` nearest-neighbour / other-tenant nearest-neighbour case on the shipped
  statement (Phase 3 test 3). RLS (`FORCE`) stays on and is not relied on alone.
- **Starvation as an availability/quality, not confidentiality, risk.** A short return means a small
  tenant gets fewer results, never someone else's. Surfaced by `indexing_dense_arm_short_total`.
- **Injection / config.** `set_config` is parameterized and the value integer-validated (A2);
  a malformed env value fails startup. Unlike the pre-existing literal `SET LOCAL app.tenant_id`,
  nothing config-derived is concatenated into SQL.
- **Resource exhaustion.** `hnsw.ef_search` <= 1000 and `hnsw.max_scan_tuples` bound scan work;
  the 30 s pool `statement_timeout` (`main.ts:552`) still applies. A raised `ef_search` is a latency
  cost multiplied by query rate, measured in Phase 4.
- **Existing exposure not worsened and not fixed here:** `doc:<uuid>` fetch has no sensitivity filter
  (roadmap Doc debt, 2026-10-14). Unchanged by this plan; still needs an owner and a ticket.

## Compatibility & rollout

- **Contracts changed:** `PgIndexQueryOptions` gains optional fields (additive); `IndexQuery` port
  and `search/` are unchanged; `knowhow_*` wire shape unchanged. No schema change unless Phase 5,
  which adds one index and no column.
- **Behavior change is gated:** every phase ships inert with the knobs unset; the one *semantic*
  change (exact -> approximate candidates, O2) only appears when an operator sets a knob or the
  owner flips a default after Phase 4's recorded go.
- **Pagination:** `ef_search` is not in the cursor `filterHash` (A5); a mid-pagination restart or a
  mixed-version rolling deploy can shift a page-2 candidate at the margin. Restart to apply; flip all
  replicas together (same instruction as `SEARCH_INCLUDE_SUMMARIES`, `hosting.md` §8).
- **Rollout order:** Phase 1-2 are docs/tooling; Phase 3 deploys inert; operator enables on dogfood
  first; managed only after Phase 4's verdict.
- **Index build (Phase 5 only):** blocks `embeddings` writes for its duration (`0019:48` precedent).
  Dogfood first; a managed rollout needs a maintenance window decision recorded before the migration
  ships. Build time and size are measured in Phase 1/5 on the scratch DB, not guessed.
- **Dependency risk:** pgvector version (O1(a) needs >= 0.8; quantization >= 0.7). If the floating
  `pgvector/pgvector:pg16` tag resolves older on a given host, an unsupported setting would raise on
  every query, so Phase 3's startup probe drops the knob and logs once (degrade to today's
  behavior, never a per-query error); the Dockerfile pin decision is part of Phase 2.
- **Cost:** no LLM calls added. Phase 4's seeding is local embedding only.
