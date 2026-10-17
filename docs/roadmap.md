# Roadmap

**Tracking, not normative.** Nothing here is decided until it gets its own PRD and, once
accepted, a delivery plan — same spec → plan → implement workflow as everything else in this
repo (`docs/documentation_index.md`'s own description of this file). Two kinds of content live
here: (1) a dated backlog of concrete gaps, each scoped enough to turn into a PRD without
re-deriving the "why," and (2) a running note of doc debt discovered along the way.

## 2026-10-11 — Closing the RAG capability gap vs. modern RAG systems

**Context.** A code-verified capability evaluation of knowhow's query path, ingest path, and
evaluation tooling against the external 2026 RAG landscape (`docs/research/research-rag-2026.md`
is the survey of that landscape; this entry is the resulting gap list, with every "current
state" verified against the shipped code, not the specs). Headline: knowhow is ahead of
mainstream RAG stacks on governance and ergonomics — fact-context ranking, trust tiers,
conflict reconciliation, RLS multi-tenancy, webhook push ingestion, TOON/MCP ergonomics — but
behind on **retrieval fundamentals, measurement, and efficiency**, the three areas that
actually determine answer quality. Gap 1 is a live defect, not a capability gap. Each gap
below still needs its own PRD / spec amendment before implementation — this is the backlog,
not the spec.

### Gap summary

| # | Gap | Current state (verified) | Target state |
|---|---|---|---|
| 1 | Embedder-window truncation **defect** | Embedder is `Xenova/all-MiniLM-L6-v2`; its runtime-enforced truncation boundary is `model_max_length` = **512** (HF tokenizer_config.json + config.json `max_position_embeddings`, two independent fetches 2026-10-11 — the Xenova repo ships no sentence_bert_config.json; an earlier **256** figure recorded here was the sentence-transformers training `max_seq_length`, a quality/OOD boundary that is *not* enforced at runtime), while the chunker packs to a 416-token effective budget (512 − 96 prefix reserve, `packages/indexing/src/domain/chunking/default-chunker.ts:41-45`) and the embedder had no truncation handling (`xenova-embedder.ts:72-76` passes only pooling/normalize) — content past 512 tokens of a (prefixed) embedding input was silently absent from its own embedding, including original chunk text pushed out of the window by the Layer-1 prefix; 256–512-token inputs embedded degraded-quality without truncation, also silently | Explicit truncation policy (landed 2026-10-11 — see the Workstream 1 update below) + window-aligned chunk budget; evaluate a modern embedder (≥512-token window, Matryoshka-capable, similar CPU cost) against the golden set before and after |
| 2 | No retrieval-quality measurement spine | **Landed 2026-10-11 — see the Workstream 2 update below.** The shipped spine: 121 labeled queries over 79 real-content docs (the repo's own docs/ and packages/ source, really ingested — `tools/fixtures/golden-set-queries.json` + `tools/fixtures/golden-set-corpus.json`, incl. symbol-like and temporal strata), scored on precision@10 + MRR + recall@10 + NDCG@10 (`packages/search/src/domain/retrieval-metrics.ts`, exported from `@knowhow/search`); retrieval-only baseline by default (live-LLM runs remain manual, opt-in); CI's non-gating `retrieval-eval` report job (JSON report uploaded as an artifact, no `continue-on-error` anywhere); the zero-result/low-score coverage-signal log via `SearchDeps.onQueryOutcome` (low-score behind `SEARCH_LOW_SCORE_FLOOR`, default off); query-level instruments `search_query_duration_ms` + `search_query_outcome_total` — this cell's original "no retrieval OTel metrics" claim was imprecise (`search_rerank_total{outcome}`, `search_answer_synthesis_total{outcome}`, `mcp_full_context_requests_total` already existed; the *query-level* instruments were what was missing). Still open: the gating flip (`--gate` + checked-in baseline) per spec-search.md's graduation criterion, and the admin search-quality inspection UI | 100+ labeled queries over real ingested content (incl. symbol-like and temporal queries), recall@k + NDCG, wired into CI (non-gating first, gating once weights stabilize), zero-result/low-score logging, retrieval metrics alongside the existing LLM ones |
| 3 | No hybrid lexical + vector retrieval | **Landed 2026-10-12 as an opt-in capability, default off — see the Workstream 3 update below.** Original finding (pre-landing): all three arms of `SEARCH_CANDIDATES_SQL` score vector-only (`1 - (embedding <=> $1)`, `packages/indexing/src/adapters/postgres/pg-index-query.ts:333,364,395`); `queryText` is an accepted-but-unused no-op (`pg-index-query.ts:21-34`); `documents.fts` exists (migration 0001) but is never queried — and `chunks`/`propositions` have **no** tsvector column at all | An FTS/tsvector lexical arm fused with the dense arm via RRF (corrected 2026-10-12: RRF lives **inside `indexing/`'s `PgIndexQuery` adapter**, not in `search/`'s ranking — `search/` receives one scored list and the port is unchanged, per `spec-search.md` decision 15); chunk/proposition tsvector columns need a new migration. **Shipped:** migration `0019`, adapter-internal RRF behind `INDEXING_HYBRID_RETRIEVAL`, kept opt-in and default-off by owner decision 2026-10-12 (the evaluation was no-go on the repo's own golden set — see the update below) |
| 4 | RAPTOR + GraphRAG outputs built but unreachable by default search | **Summaries landed 2026-10-14 as an opt-in search candidate, default off — see the Workstream 4 update below; communities remain blocked on O1.** Original finding (pre-landing): default pipeline retrieves only `chunk` + `proposition` (`DEFAULT_SEARCH_SOURCE_TYPES`, `packages/search/src/app/search.ts:66,187`); the summary arm in the SQL is dead code for the default path; there is no community arm, no community map-reduce answering, and no server-side graph traversal affordance beyond `knowhow_related` | Either wire them in (summaries as corpus-level candidates; communities via map-reduce over `ListCommunities` or a graph-shaped tool) or gate the batch jobs off — stop paying ingest LLM cost for output nothing queries |
| 5 | Unconfigured vector index, uncompressed embeddings | **Measured and landed opt-in 2026-10-15, defaults unchanged; quantization NO-GO — see the Workstream 5 updates below.** Original finding: HNSW built with pgvector defaults (`m=16, ef_construction=64`, migration 0003); `ef_search` never set anywhere; embeddings stored full float32 — no int8/binary quantization, no Matryoshka truncation | Deliberate `ef_search` (measured, per the eval spine); quantization/Matryoshka behind the existing `Embedder`/Postgres-adapter seam |
| 6 | No adaptive query routing, no multi-query expansion | **Built opt-in 2026-10-15, both switches default off (`SEARCH_ADAPTIVE_ROUTING`, `SEARCH_MULTI_QUERY`); verdict measurements NOT RUN, awaiting D9 — see the Workstream 6 update below.** Original finding: Only a regex classifier choosing raw-vs-HyDE *embedding strategy* (`packages/search/src/domain/query-planner.ts:148-168`) — retrieve/rank/rerank is identical for every query; no complexity-based routing, no multi-query generation/fusion | Complexity-classified routing (cheap single-shot path for simple lookups, full pipeline for hard queries) and optional multi-query expansion fused at the ranking stage |
| 7 | No ingest dedup / near-duplicate handling | **Shadow mode built 2026-10-16 behind `INDEXING_SKIP_UNCHANGED=shadow` (default off, nothing enabled); enforce (Phase 4b) unbuilt pending a recorded go verdict, none yet; scope re-cut to same-key exact-hash skip — see the Workstream 7 update below.** Original finding: No content hash, checksum, or similarity-based dedup on documents, chunks, or propositions (grep-verified); only entity-level `(type,name)` dedup exists — the same content arriving via two connectors produces competing duplicates in one result list | Exact content-hash dedup plus an embedding-similarity near-duplicate policy at ingest, scoped per tenant |

**Farther out (deficiencies acknowledged, deliberately not sequenced):** Louvain → true Leiden
refinement in community detection (`packages/indexing/src/domain/clustering/louvain-community-
detection.ts:8-22` — a documented judgment call, low value until gap 4 makes communities
query-reachable); late chunking / long-context embedders (a plausible cheaper alternative to
Layer-1's per-chunk LLM calls — re-evaluate after gap 1's embedder decision); multimodal
ColPali-style page-image retrieval (a non-goal for a text-source system unless a connector
family demands it).

### Workstream 1 — Fix the embedder-window truncation defect (do first; it's a defect)

Two changes, both small: (a) make the truncation explicit — either align the effective chunk
budget to the model window or truncate deliberately and record it; (b) run an embedder
comparison (the current MiniLM vs. ≥512-window candidates at comparable CPU cost) against the
golden set. The embedder seam (`EMBEDDING_MODEL`, single shared instance) already supports the
swap; the real work is re-embedding the corpus and confirming 384-dim assumptions everywhere
(`EMBEDDING_DIMENSIONS`, migration 0003's `vector(384)`) if the winner changes dimensions —
that is a migration + backfill, so the PRD must decide whether to pin dimensions or make them
config-driven first.

**Update 2026-10-11 — part (a) landed (explicit truncation, log-only).** Window enforcement is
now explicit inside the embedder: `embedding/domain/embedding-input-window.ts` resolves the
window at runtime from the loaded tokenizer's own `model_max_length` (fallback 512 — the pinned
model's HF-verified value), and `XenovaEmbedder.embed()` counts every normalized input with the
pipeline's own tokenizer and announces an overflow through
`XenovaEmbedderOptions.onEmbeddingInputTruncated` (a content-free structured event defaulting
to `console.warn`) *before* delegating to the SDK's head-keep truncation — the chunk budget was
already window-aligned (416 + 96 = 512) and is untouched. Deferred follow-ups, recorded so
they don't get lost: (a) **Layer-1 prefix capping** (or assembly-time reserve verification) —
decide once the new truncation warnings quantify real-world overflow frequency; the prefix is
still unbounded, it is only observable now; (b) **the 256-vs-512 quality window** belongs to
the embedder-swap PRD — inputs of 256–512 tokens embed out-of-distribution with no truncation
and no warning; (c) **truncation observability is deliberately log-only** (no DB metadata
recording) because the `Embedder` port is contract-frozen — recording per-row would require an
additive sibling method and can ride along with the swap PRD if wanted. Recommendation
recorded for the swap PRD (from this change's planning, not yet a decision): dimensions stay
**per-adapter-pinned, not config-driven** — dimensionality is a property of the chosen
checkpoint AND of the schema-fixed `vector(N)` column, so it must change atomically with the
model swap and its migration; a config knob would let a deployment mismatch either one and
fail at insert time (or pass silently where no assert runs).

### Workstream 2 — Build the retrieval evaluation spine (enables 3–7)

Expand `tools/golden-set-search-eval.ts`'s fixture set (target 100+ labeled queries over real
ingested content, not 18 hand-seeded docs), add recall@k and NDCG alongside precision@10/MRR,
and wire the run into CI as a non-gating report that graduates to gating once ranking weights
stabilize. Add the zero-result / low-score live-query logging spec-search.md's "Success
metrics" section already describes, and emit retrieval OTel metrics (query latency, fallback
rates, zero-result rate) next to the existing LLM-call telemetry. **No further gap below
should land without this spine** — every change in 3–7 needs a trustworthy before/after
signal, and the 2026-08-13 reranking plan already proved the pattern (golden-set validation
before default-on).

**Update 2026-10-11 — landed (`docs/plans/plan-workstream-2.md` Phases 1–6).** The spine now
exists: `tools/fixtures/golden-set-queries.json` holds 121 labeled queries over the 79
real-content documents of `tools/fixtures/golden-set-corpus.json` (the repo's own docs/ and
packages/ source files, really ingested; strata: symbol-like 30, question 30, narrow 20,
broad 15, components 14, temporal 12; the count is 79, not the 87 the fixture first shipped
with, because this entry's own Phase 6 edit and the Phase 1 spec-search rewrite grew the
roadmap doc enough to push the large-spec tier — incl. all of
`spec-licensing-billing-integration.md` — out of the corpus generator's 350k-char budget;
the fixture was regenerated and its queries re-adjudicated the same day), scored on
precision@10/MRR/recall@10/NDCG@10 with one
shared definition of each metric in `packages/search/src/domain/retrieval-metrics.ts`
(exported from `@knowhow/search`). CI runs the set as the non-gating `retrieval-eval` report
job (`.github/workflows/ci.yml` — its own workflow job, never a gate in the frozen chain —
uploading the run's JSON report as an artifact; non-zero exit only on genuine execution
failure, never on metric values). Live queries now carry the demand-driven coverage signal
spec-search.md's amended Success metrics section ships: `SearchDeps.onQueryOutcome` emits the
structured coverage log (zero-result lines always on; low-score only when
`SEARCH_LOW_SCORE_FLOOR` is set — default off, a score floor is a per-deployment judgment)
alongside the two query-level OTel instruments `search_query_duration_ms` and
`search_query_outcome_total` next to the existing LLM-call telemetry. One correction to this
entry, recorded so the gap table stays trustworthy: Gap 2's original "no retrieval OTel
metrics" was imprecise — `search_rerank_total{outcome}`, `search_answer_synthesis_total{outcome}`
and `mcp_full_context_requests_total` already shipped; what was missing was the *query-level*
instruments (latency, first-page outcome), which are exactly what landed. Deliberately not
part of this landing: the gating flip (`--gate` + a checked-in baseline; **corrected 2026-10-16:**
the `--gate` flag exists in `tools/golden-set-search-eval.ts`, what is missing is
`tools/fixtures/golden-set-baseline.json` and passing `--gate` in the CI job) — a future decision
per spec-search.md's graduation criterion (after Workstream 3 lands and the default ranking
weights pass through two consecutive ranking-affecting changes without retuning); the admin
search-quality inspection UI also remains unstarted, as it was never in Workstream 2's
mandate.

### Workstream 3 — Hybrid lexical + vector retrieval (the biggest standard-pattern gap)

Add a tsvector column (+ GIN index) to `chunks` and `propositions` (new migration —
`documents.fts` alone can't serve chunk-granularity fusion), query it alongside the dense arm
inside `pg-index-query.ts`, and fuse the two arms with RRF before ranking. The
`SearchCandidatesRequest.queryText` seam already exists and the adapter's own judgment-call
comment (`pg-index-query.ts:21-34`) scopes this as purely internal to the adapter — no port
change, no `search/` change beyond accepting fused `baseScore`s. Keyword coverage matters most
for exactly this corpus: exact identifiers, error codes, rare proper nouns that 384-dim
embeddings blur.

**Update 2026-10-12 — landed as opt-in, default off (`docs/plans/plan-workstream-3.md` Phases 1-6;
Phase 7's default flip deliberately not taken).** What shipped: migration
`0019_add_chunk_proposition_fts.sql` (stored generated `fts` columns on `chunks` and
`propositions` with GIN indexes — derived from existing text, so no backfill and no write-path
change); a pure reciprocal-rank-fusion function (`packages/indexing/src/domain/reciprocal-rank-fusion.ts`,
`k = 60`, unweighted, fused `baseScore` normalized into `(0, 1]` — an opaque monotone value, not a
cosine); and a lexical arm inside `PgIndexQuery.searchCandidates` (`websearch_to_tsquery` on the
user's raw `queryText`, never the HyDE hypothetical) that degrades silently to the dense-only list
on error/timeout/empty tsquery. It is gated by `INDEXING_HYBRID_RETRIEVAL`, which is **default
off in code** (`indexing.config.ts`, unchanged). Wording corrections folded in: gap row 3 above
said "RRF lives in `search/`'s ranking" — fusion is adapter-internal in `indexing/` (no port
change, `search/` mandates nothing, `spec-search.md` decision 15); and the Sequencing note's
"one re-embedding backfill" coordination is moot (see Sequencing below).

*Recorded evaluation (plan Phase 6; 121-query golden set, 364 chunks all Layer-1-seeded,
cross-encoder rerank applied on 121/121, no HyDE; doc-level labels primary — as-shipped
last-chunk-marker labels give the same verdict).* Dense-only run twice and hybrid run twice were
each bit-identical (noise floor exactly 0).

| run | P@10 | MRR | R@10 | NDCG@10 | symbol R@10 | symbol NDCG |
|---|---|---|---|---|---|---|
| dense-only | .1504 | .8862 | .9676 | .8922 | 1.000 | .9631 |
| hybrid | .1504 | .8702 | .9676 | .8834 | 1.000 | .9508 |
| lexical-only | .0711 | .5854 | .5455 | .5358 | 1.000 | .9508 |

As shipped (last-chunk-marker labels): dense NDCG@10 .4800, symbol R@10 .5333; hybrid .4770 and
.5000. 17 of 121 queries change (7 better, 10 worse); exact-identifier queries such as
`parseAssertedAt` and `splitIntoUnits` drop from rank 1 to rank 2. The lexical arm contributed
on 79/121 queries but added only 8 results (0.7%) dense did not already return. Latency at golden
scale: p50/p95 dense 601/677 ms (second run 596/723), hybrid 591/628 ms (592/626) — no p95
regression, rerank (~0.6 s) dominates. Scale check (500,000 synthetic chunks, one tenant, scratch
DB, real `PgIndexQuery` lexical path, `limit` 50): rare identifier 2 ms, ~3% term 92 ms, ~100%
term 1,629 ms, two/five very common terms 2,374/3,781 ms — cost is O(matches); the common-term
rows are a deliberate worst case but are a 3-6x slowdown of a ~0.6 s search. If hybrid is
revisited, cap the pre-rank match set or use `ts_rank`.

**Go/no-go: NO-GO against the plan's A7 bar** (symbol recall@10 must improve; aggregate
NDCG@10/MRR must not regress beyond noise): symbol recall is already at the 1.000 ceiling under
dense + rerank, and aggregate MRR (-0.0160) and NDCG@10 (-0.0088) regress. **Owner decision
2026-10-12: keep it as an opt-in capability, default off** — the migration, fusion code and
`INDEXING_HYBRID_RETRIEVAL` kill switch stay in the tree; no default was flipped. The storage
and write-side cost of the `fts` columns is paid by every deployment regardless of the flag
(they are stored generated columns), which is the accepted price of keeping the option.

**Follow-up measurements (2026-10-12; the raw per-run JSON reports were local-only and have
since been deleted — the figures below are the record).** Four items the first evaluation left open, run with the harness's labeling bug
fixed (see below). All figures n=121, one corpus, no confidence intervals.

- **The "undiagnosed" baseline gap (.9052 vs .9631 symbol NDCG) is seeding variance, not a
  harness or label bug.** Two fresh Layer-1 seedings of the same corpus with the same code gave
  symbol NDCG .9175 and .9631 (ALL .8846 / .8969): 0/364 identical Layer-1 summaries, mean
  cosine between corresponding chunk embeddings .94 (min .67), three symbol queries flip by one
  rank. Layer-1 output is LLM-generated and nondeterministic. **Consequence: "noise floor exactly
  0" holds only for re-running queries against ONE seeded tenant.** Any before/after that
  reseeds needs a repeated-seed baseline or a paired design on one tenant; indicative seeding
  noise is SD ~.009 on ALL NDCG@10, ~.03 on symbol NDCG@10. Hybrid-minus-dense itself varies by
  seeding: +.0175 (the Phase 2 seeding), -.0001, -.0126, -.0088 ALL NDCG — the earlier "gain"
  and "loss" both sit inside that band. Hybrid's symbol NDCG was stable (.9631/.9631/.9508).
- **Propositions arm (seeded with Layers 1+2, 1,385 propositions).** Dense baseline is *lower*
  than on Layer-1-only corpora (ALL NDCG .8565 vs .88-.90, larger than seeding noise —
  propositions plausibly dilute dense ranking; propositions are 64% of top-10 refs). Hybrid is
  +.0136 ALL NDCG (+.064 question), the opposite sign to the Layer-1-only seedings, mostly by
  promoting chunks over propositions.
- **HyDE interaction.** On Layer-1-only corpora HyDE does not help dense (-.004 / -.014) and
  hybrid-on-HyDE is neutral. On the proposition corpus HyDE lowers dense to .8411 and hybrid
  under HyDE reaches .8776 (+.0365 over dense-under-HyDE; broad +.074, question +.056) —
  the lexical arm partly repairs HyDE's harm. One seeding, one HyDE sample: suggestive only.
- **500k-chunk latency (synthetic, one tenant, random vectors, `limit` 50).** Hybrid's lexical
  cost is O(matches): +6 ms rare identifier, +126 ms ~3% term, +744 ms ~30% term, +1.5 s
  ubiquitous term, +3.5 s five ubiquitous terms; a realistic five-term natural-language query
  was within noise. **Incidental finding, worth its own lead: the *dense* arm alone took
  2.2–2.5 s at 500k chunks**, and a hand-written EXPLAIN of the chunk arm showed a parallel hash
  join over `embeddings`/`chunks`/`fact_context`, not an HNSW index scan — the arm filters and
  joins before `ORDER BY ... LIMIT`. Not verified against the production SQL verbatim, on
  synthetic data; recorded as a lead for Workstream 5 below, not a conclusion.

**Harness fix (same day).** `tools/golden-set-search-eval.ts` previously judged a hit by the
document-id judgment marker in its own content, which is appended once at the end of a seeded document
and so lives in the document's *last chunk only*: a correct hit on any earlier chunk scored as
irrelevant. Hits are now judged at document granularity through the public `GetRef` use case and
de-duplicated to a document's best-ranked hit (so precision@10 counts distinct relevant
documents). The "As shipped (last-chunk-marker labels)" numbers above are therefore
superseded by the doc-level table; they are kept only so the earlier PR-recorded runs stay
interpretable. Every Workstream 2 baseline recorded before this fix inherited the understatement.

**Reopening evidence.** The strongest signal for revisiting the no-go is the proposition-seeded
corpus (+.0136 / +.0365 under HyDE) — but it is one seeding, expensive to repeat (~2 h of LLM
seeding), and Layer-1-only corpora point the other way. A second independently seeded Layers-1+2
corpus, or a larger / identifier-heavier tenant where dense recall degrades, would settle it.
If revisited for large tenants, cap the pre-rank match set or use `ts_rank` (the common-term
rows above).

### Workstream 4 — Wire RAPTOR summaries and GraphRAG communities into query paths — or stop paying for them

Decide, per output type: (a) RAPTOR summaries join `DEFAULT_SEARCH_SOURCE_TYPES` as
corpus-level candidates (the SQL arm already exists — it is default-excluded, not missing);
(b) communities become query-reachable either via map-reduce summarization over
`ListCommunities` or a dedicated graph-shaped MCP tool, preserving tenant/sensitivity
filtering at every hop. If the answer for either is "not yet," gate the corresponding batch
job off (`INDEXING_RAPTOR_TENANT_IDS` / `INDEXING_COMMUNITY_DETECTION_TENANT_IDS` make this
config-only) so ingest stops spending LLM tokens on output nothing retrieves. This decision
is exactly the kind `spec-search.md`/`spec-indexing.md` amendments exist for.

**Update 2026-10-14.** Decided and specified in `docs/specs/spec-multi-altitude-retrieval.md`
(Accepted), sequenced by `docs/plans/plan-workstream-4.md`: summaries become opt-in search
candidates (`SEARCH_INCLUDE_SUMMARIES`, default off) judged by a paired eval before any default
flip; the community arm is blocked on a follow-up spec fixing community sensitivity derivation (O1);
the batch jobs stay on for dogfood. Verdict will be recorded here before any default changes.

**Update 2026-10-15 — landed (`docs/plans/plan-workstream-4.md` Phases 1-4, PR #4; default flip not taken).**
What shipped: `SEARCH_INCLUDE_SUMMARIES` (default off, read at process start, restart to apply,
in the compose allowlist) adds RAPTOR summaries to `DEFAULT_SEARCH_SOURCE_TYPES` at query time;
a summary ref scheme with `GetRef`/`knowhow_fetch` support (max-member sensitivity enforced,
recorded at build time); page-2 cursors carry the resolved source types; RAPTOR job visibility
(`raptor-job:` log lines, error level on an emptied set) and
`search_result_source_type_total{source_type}`; the golden-set harness extension (Layers 1-3
seeding, aggregate-hit judgment, paired off/on run); `docs/ops/hosting.md` §8 operator note. The
community arm and its switch were **not** built — blocked on O1 (community sensitivity
derivation), unchanged. Open: **the Phase 5 paired-eval verdict against the spec's go bar is
not yet recorded here** — until it is (R-15), summaries stay opt-in and no default may change;
O2 (aggregate staleness) still needs an invalidation decision before any managed enablement.

### Workstream 5 — Vector index + embedding efficiency

Set `ef_search` deliberately (measure recall/latency against the eval spine rather than
trusting pgvector's default 40), then evaluate int8/binary quantization and/or Matryoshka
truncation behind the existing adapter seam. Sequenced after 1 (the embedder decision changes
what there is to compress) and 2 (the measurement has to exist first).

**Lead recorded 2026-10-12 (Workstream 3 follow-up measurement; CONFIRMED 2026-10-15 by the Phase 1 update below).** At 500,000
synthetic chunks the production dense candidate query took 2.2–2.5 s regardless of the query,
and an EXPLAIN of the chunk arm showed a parallel hash-join scan rather than an HNSW index scan
— the arm applies tenant/sensitivity/temporal/supersession joins and filters before
`ORDER BY base_score DESC LIMIT`, which defeats an ANN index. If it holds against the production
SQL on realistic data, it matters more than `ef_search` tuning: the index may not be the thing
setting latency at scale. Verify first (EXPLAIN ANALYZE of `SEARCH_CANDIDATES_SQL` itself, a
tenant-partitioned or iterative-scan pgvector plan), then size the work.

**Update 2026-10-15 — Phase 1 measurement (`docs/plans/plan-workstream-5.md`; lead CONFIRMED).**
Harness: `tools/dense-arm-scale-check.ts` (`pnpm run scale:dense-arm`), scratch DB, seeded through
`PgDocumentStore`, random unit vectors, 50 chunks/doc, pgvector **0.8.6** (iterative scan available,
so O1(a) is viable). Plan captured with `auto_explain` on the shipped statement: **`Seq Scan on
embeddings`** (no `idx_embeddings_hnsw`) feeding the hash joins. `searchCandidates` p50/p95 (warm,
limit 50 / 150 / 500, flat across limits):

| chunks | shipped p50 / p95 | brute-force exact p50 | recall vs exact | HNSW index size |
|---|---|---|---|---|
| 50,000 | 328 / 357 ms | 20 ms | 1.00 (it *is* exact) | 102 MB |
| 200,000 | 922 / 1066 ms | 46 ms | 1.00 | 410 MB |
| 500,000 | 2057 / 2079 ms | 86 ms | 1.00 | 1.02 GB |

Latency is linear in corpus size (the W3 2.2-2.5 s figure reproduces). The two-tenant shape (small
tenant in the 500k index) returns its full 50 rows at every limit, because today's plan is exact,
not ANN. Open: O1/O2 owner decision (Phase 2) gates the restructure; shipped inert so far is only
`INDEXING_HNSW_EF_SEARCH` plumbing, which has no effect while the plan is a seq scan.

**Update 2026-10-15 — Phase 2 decisions (`docs/plans/plan-workstream-5.md`; decided per the plan's
recommendations at the owner's instruction to proceed; no default flip approved).**

- **O1 = (a) iterative index scan** (`hnsw.iterative_scan`, pgvector 0.8.6 measured, so available);
  fall back to **(b) ANN-first restructure** if (a) fails the O2 bar in Phase 3/4 measurement.
  (c) per-tenant/partitioned index not selected (would need its own plan and a `spec-tenancy.md`
  amendment). Evidence: shipped statement is a seq scan (328 ms / 922 ms / 2057 ms p50 at 50k /
  200k / 500k chunks) vs 20 / 46 / 86 ms exact brute force, so the index is the lever.
- **O2 = accept approximate dense retrieval** with floor ANN recall@overfetch >= 0.95 vs exact and
  golden-set NDCG@10 / MRR regression < .01, enforced at Phase 4.
- **O3 = default no-go** on quantization: Phase 1 index sizes (102 MB / 410 MB / 1.02 GB at 50k /
  200k / 500k) show no size problem at measured scale; revisit only on an index-vs-RAM problem on
  the managed instance or an owner-stated latency target.
- Everything stays opt-in: no env default changes until Phase 4's go **and** explicit owner approval.
- `docker/postgres.Dockerfile` now pins `pgvector/pgvector:0.8.6-pg16` (the measured line; the
  floating `pg16` tag had moved to 0.8.7). Specs amended: `spec-indexing.md`, `spec-search.md`.

**Update 2026-10-15 — Phase 3 complete (`docs/plans/plan-workstream-5.md`; opt-in, no default flipped).**

- **Option used: (b), not (a).** On a 200k-chunk scratch DB (pgvector 0.8.6, default planner
  settings) the shipped statement stays `Seq Scan on embeddings` (~1.08 s) with
  `hnsw.iterative_scan` = relaxed_order or strict_order and `ef_search` set, and also with
  `enable_seqscan = off` (no `idx_embeddings_hnsw` in the plan): the `ORDER BY` is over the
  `UNION ALL` of joins on a computed `base_score`. Iterative scan only helps once the ordering is
  index-reachable.
- **Shape (b'):** `SEARCH_CANDIDATES_ANN_SQL` = the same three arms, same join + filter fragments
  (shared constants, shipped statement byte-identical, asserted), each arm additionally
  `ORDER BY e.embedding <=> $1::vector LIMIT $5` inside the arm; outer ORDER BY/LIMIT unchanged.
  Filters stay in each arm's WHERE/JOINs, so no returned row skips a hard filter; iterative scan
  keeps pulling until `LIMIT` rows survive. Selected only when
  `INDEXING_HNSW_ITERATIVE_SCAN` (since the final audit 2026-10-15 `INDEXING_HNSW_EF_SEARCH` alone no
  longer selects it: proven to return 0 rows for a small tenant behind a denser one) (`off|relaxed_order|strict_order`, default off, invalid fails
  startup) is set; startup probe drops an unsupported knob. A secondary `ref_id` sort key in the arm
  defeats the index (planner sorts the tenant), so ties at exactly equal distance straddling the
  per-arm cut are arbitrary.
- **EXPLAIN / latency, 200k chunks, default planner:** shipped 1082 / 1094 / 1100 ms at limit
  50 / 150 / 500 (Seq Scan, 200000 rows); ANN statement `Index Scan using idx_embeddings_hnsw`,
  8 / 8 / 37 ms (relaxed_order), 35 / 37 / 50 ms (strict_order), 10 / 18 / 44 ms (ef_search = limit).
- **O2 recall is NOT met on this synthetic data and is not claimed.** Random unit vectors (384-d,
  near-equidistant: HNSW worst case): recall@50 vs exact = 0.04 (ef 50), 0.06 relaxed_order,
  0.12 / 0.20 / 0.42 at ef 200 / 400 / 1000; recall@500 ~0.21. Returned row counts were full
  (50 / 500). Small tenant (50 rows) in the 200k index: 50 / 50 rows back and recall 1.0 under every
  setting (planner picks the tenant btree). Real-embedding recall and golden-set NDCG/MRR are
  Phase 4's job; the knobs stay opt-in and the go/no-go for any default is **no-go until Phase 4**.
- Tests: plan-shape (the previously skipped test, now real: ANN statement plans
  `idx_embeddings_hnsw`; the shipped statement fails the same assertion under the same planner
  switches, verified once), tenant-isolation / sensitivity / temporal / supersession regression
  under efSearch, relaxed_order and strict_order equal to the unset baseline, settings do not leak.

**Update 2026-10-15 — Phase 4 sweep, verdict and O3 inputs (`docs/plans/plan-workstream-5.md`;
no default flipped; flipping one needs explicit owner approval, which has NOT been given).**
Harness: `tools/dense-arm-scale-check.ts` gained `--ef-search a,b,...` / `--iterative-scan
relaxed_order,strict_order` (each value an extra arm through `PgIndexQuery`'s knobs-on statement;
per-arm p50/p95, recall vs exact, short-return rate, small-tenant rows). Scratch DB, pgvector 0.8.6,
random unit vectors (HNSW worst case), 10 queries x 10 reps, warm. p50 / p95 ms and mean
recall@limit vs exact (short-return rate was 0 in every cell):

| arm | 200k @50 | 200k @150 | 200k @500 | 500k @50 | 500k @150 | 500k @500 |
|---|---|---|---|---|---|---|
| shipped (seq scan) | 810/823, 1.00 | 814/822, 1.00 | 810/824, 1.00 | 1963/1993, 1.00 | 1953/2034, 1.00 | 1966/1973, 1.00 |
| ef 40 | 5/5, .056 | 9/17, .083 | 24/25, .209 | 5/5, .016 | 11/22, .042 | 27/28, .094 |
| ef 64 | 4/5, .062 | 9/9, .083 | 24/26, .209 | 5/6, .016 | 10/12, .042 | 27/29, .094 |
| ef 100 | 6/10, .082 | 9/9, .083 | 24/25, .209 | 7/8, .022 | 10/11, .042 | 27/30, .094 |
| ef 200 | 9/18, .124 | 11/12, .109 | 24/25, .209 | 12/16, .050 | 12/22, .048 | 27/30, .094 |
| ef 400 | 16/20, .196 | 17/18, .178 | 24/31, .209 | 19/20, .092 | 21/22, .089 | 28/30, .094 |
| relaxed_order | 6/10, .068 | 9/10, .085 | 25/26, .213 | 6/7, .016 | 10/12, .041 | 29/30, .096 |
| strict_order | 5/13, .042 | 26/27, .034 | 31/33, .027 | 9/26, .006 | 29/31, .011 | 35/36, .010 |

(ef is clamped up to the request limit, so every ef <= limit is identical at limit 150 / 500.)
Exact brute force p50: 31-38 ms at 200k, 86 ms at 500k. Two-tenant shape (50-row tenant inside the
500k index): all 50 rows returned at every limit under every arm (planner uses the tenant btree).

Golden-set eval, paired on ONE seeded tenant (`GOLDEN_SET_EF_ARMS`, new in the eval harness; the
tenant seeded into the same 500k-chunk scratch DB, 121 queries, no live LLM, retrieval-only; primary
arm = shipped statement, each ef arm re-runs the same tenant): baseline NDCG@10 0.6308, MRR 0.6430,
R@10 0.7686. Deltas vs baseline (NDCG@10 / MRR / R@10): ef 40 +.0046 / +.0096 / -.0041; ef 64 +.0036 /
+.0083 / -.0041; ef 100 +.0005 / +.0041 / -.0041; ef 200 -.0114 / -.0117 / -.0041; ef 400 -.0006 /
+.0028 / -.0041. Non-monotonic in ef and sub-.012, i.e. noise from the per-arm `LIMIT` and arbitrary
equal-distance ordering, not a recall trend. Caveat: this tenant (364 chunks) is tiny against the
index, so the planner drives it from the tenant btree, not HNSW; the eval therefore does NOT
exercise ANN approximation at all and cannot certify O2.

**Verdict vs O2: NO-GO, default stays opt-in.** (1) ANN recall@overfetch >= 0.95 is NOT met by any
`ef_search <= 400` or either iterative mode on this data (best 0.20 at 200k, 0.09 at 500k, limit 50);
the figure is for random vectors, which are near-equidistant and the worst case for HNSW, so it is a
pessimistic bound, not a prediction for real embeddings, but no real-embedding large-tenant recall
has been measured. (2) The golden-set gate is UNMEASURED for the case that matters (a large tenant);
the small-tenant pairing shows ef 200 breaching the .01 bar by noise (-.0114 NDCG, -.0117 MRR) and
the rest inside it. No smallest-passing `ef_search` can be named. Latency is not the constraint:
every knobs-on arm is <= 36 ms p95 at 500k versus ~2.0 s shipped. Revisit: needs a large tenant of
real embeddings (e.g. the dogfood corpus) to measure recall vs exact; only then a default, and only
with owner approval.

**O3 inputs and verdict: NO-GO; Phase 5 SKIPPED, schema untouched.** HNSW index 410 MB at 200k and
1.02 GB at 500k chunks (table 410 MB / 1.02 GB, total relation 831 MB / 2.07 GB) against 94 GB host
RAM (65 GB available), so the index fits memory with large headroom; p95 at the largest tenant is
~2.0 s shipped and <= 36 ms with the knobs. The problem measured is plan shape and recall, not index
size or latency of the ANN path, so quantization addresses nothing observed. Scratch DB
`knowhow_p6_scale` dropped.

**Update 2026-10-15 — Workstream 5 closed (`docs/plans/plan-workstream-5.md` Phases 1-4 and 6;
Phase 5 skipped).** Shipped, all opt-in and inert unless set: `INDEXING_HNSW_EF_SEARCH` (integer
1-1000, clamped up to the request limit) and `INDEXING_HNSW_ITERATIVE_SCAN`
(`off|relaxed_order|strict_order`, pgvector >= 0.8), a boot-time probe that drops an unsupported
knob and logs once, and `indexing_dense_arm_duration_ms` / `indexing_dense_arm_short_total`.
Setting either knob also selects a per-arm ANN-ordered dense statement
(`SEARCH_CANDIDATES_ANN_SQL`), because iterative scan alone did not get the shipped statement
onto `idx_embeddings_hnsw`; with both unset the shipped statement is byte-identical. Verdicts:
lead CONFIRMED (shipped SQL seq-scans `embeddings`, ~2.0 s at 500k); O1 = per-arm ANN-first
restructure; O2 NO-GO (recall floor 0.95 not met on random vectors, golden-set gate unmeasured for
a large tenant), so **no default flipped and none may be without explicit owner approval**;
O3 NO-GO (quantization / Matryoshka not pursued, schema untouched, `docker/postgres.Dockerfile`
pins pgvector 0.8.6 but the image has not been rebuilt). Open: recall vs exact on a large tenant of
real embeddings (e.g. the dogfood corpus) is the single measurement that could justify a default.
Operator note: `docs/ops/hosting.md` Decision 9.

Known limits of the opt-in knobs (audit 2026-10-15; why they stay opt-in): (1) the ANN statement
applies tenant/sensitivity/window/supersession as post-filters on the HNSW scan, so with only
`INDEXING_HNSW_EF_SEARCH` set a small tenant inside a large shared table is short-filled (scratch
DB, 7% tenant, limit 10: ef 40 -> 15 of 200 rows, ef 200 -> 101, relaxed_order 160, strict_order
160; none reached the 0.95 floor on random vectors); `indexing_dense_arm_short_total` is the only
signal and also fires for genuinely small tenants. The Phase 4 eval gate must therefore be
multi-tenant before any default flips (the golden corpus is single-tenant). (2) Under
`relaxed_order` the per-arm `LIMIT` cuts an only approximately ordered stream and pgvector's
re-sort wrapper is not used; equal-distance ties at the cut are arbitrary (final order stays
deterministic). The O2 recall floor covers this but no code enforces it. (3) `ef_search` is capped
at 1000, so a request limit above 1000 under-fills in ef-only mode. (4) A db_target pool on
pgvector < 0.8 is not covered by the boot probe (default pool only); the adapter wraps the
`hnsw.iterative_scan` `set_config` in a savepoint and degrades to the ef-only/shipped statement.
(5) `docker/postgres.Dockerfile` pins 0.8.6 but a host on the floating tag (0.8.7) is covered only
by the boot probe. (6) A transient DB error at boot disables a knob for the process lifetime
(logged once; restart re-probes).

### Workstream 6 — Adaptive query routing & multi-query expansion

Extend the existing `QueryPlanner` classification beyond choosing the embedding strategy:
route simple lookups through a cheap path (no HyDE, reduced overfetch) and hard/multi-hop
queries through the full pipeline; optionally generate multi-query rewrites fused at ranking.
Gated behind a kill switch per this repo's convention, validated on the eval spine.

**Update 2026-10-16 (plan: `docs/plans/plan-workstream-6.md`; verdicts mirror `spec-search.md`
"Workstream 6 verdicts").** Built behind `SEARCH_ADAPTIVE_ROUTING` and `SEARCH_MULTI_QUERY`, both
default off. No default was flipped; a flip needs a recorded GO plus explicit owner approval.

- **Phase 4 (routing verdict): NOT RUN, UNRESOLVED, awaiting D9.**
- **Phase 7a (multi-query quality and cost): NOT RUN, awaiting D9 and Phase 4.**
- **Phase 7b (scale cost, D10): NOT RUN, no scratch DB (1b scale tooling unbuilt until D9 option 1 or 2).**
  `T_max` is unmeasured.
- **Measured route mix** (`estimateRoute` over the 121-query golden set, re-run 2026-10-16): lookup 18,
  standard 76, complex 27; 13 of the 30 `symbol` queries route `lookup`. Both `lookup` and `complex` are
  under the 30-query floor (A6), so their bars are capped UNRESOLVED. Closed-form `n_required` at 80%
  power is about 784 queries at SD .1 and 3,136 at SD .2 (bar .01).
- **Per-route SD/MDE: not yet measured.** Command: `tsx tools/route-power.ts --pair <off>,<on> ...` on a
  seeded scratch DB.
- **`SEARCH_INFER_CONTEXT` compose allowlist: pending D11.** **D8:** two-series default
  (`search_route_query_duration_ms` is new, `search_query_duration_ms` unchanged).
- Manual/live checks (live-provider `layer5-expand`, cursor over MCP HTTP/`knowhow-axi`/proxy, paired
  "off is byte-identical" run, Postgres-backed integration suites, payload-eval re-run, pool headroom):
  NOT RUN (plan, "Manual and live checks").

| Follow-up | Status |
|---|---|
| Skip or shrink the reranker on lookup-route queries | Not started. Separate measurement; `plan-cross-encoder-reranking` territory. |

### Workstream 7 — Ingest dedup / near-duplicate handling

Content-hash exact dedup at the `DocumentIngestService` boundary plus an embedding-similarity
near-duplicate policy (e.g. collapse above a cosine threshold within a tenant), scoped per
tenant and connector-aware enough to not break the replace-on-reindex semantics
(`pg-document-store.ts`'s stale-row deletion). Must interact correctly with
`fact_supersessions`/reconciliation — the PRD's real job is defining dedup vs. supersession
rather than double-mechanisms for the same phenomenon.

**Update 2026-10-16 (plan: `docs/plans/plan-workstream-7.md`; a status record only, no scope or
decision is changed by this edit; the plan's owner-gated wording stands).** Re-scoped to same-key,
exact content-hash skip (non-`code` documents) with the row-equality check done inside Postgres; the
cross-source alias rows and embedding-similarity near-duplicate collapse described above are
deferred and archived (`plan-workstream-7b-alias-dedup-draft.md`, not executable).

- **Built (Phases 2-4):** spec amendments (`spec-indexing.md` "Ingest dedup", `spec-mcp-server.md`
  `updated_at` audit, `spec-fact-context.md`, `spec-reconciliation.md`, `spec-self-hosted.md`);
  migration `0020` (`documents.ingest_fingerprint`); `INDEXING_SKIP_UNCHANGED=shadow` and
  `INDEXING_DEDUP_SALT`; image-derived build id; counters `indexing_dedup_total`,
  `indexing_dedup_content_bytes_total{decision,source}`, `indexing_dedup_lookup_seconds`. Shadow
  always writes, so behavior and `updated_at` are unchanged.
- **Not built:** enforce (`true`, Phase 4b: the early return and the `updated_at` "last content
  change" meaning change), pending a recorded go verdict from shadow counters on dogfood.
- **State:** nothing enabled; no shadow readout and no go/no-go verdict recorded. Operator procedure:
  `docs/ops/hosting.md` Decision 11. Deferred: `code` documents (D18), post-commit stamp (C9),
  circuit breaker (C11), metadata-only fast path, cross-source and near-duplicate dedup.

### Sequencing

Workstreams 1 and 2 go first, in parallel: 1 is a defect fix verifiable against the existing
harness, and 2 is the enabling investment for everything else. Workstream 2 must land before
3–7 start landing changes. After that: 3 (hybrid retrieval — the largest standard-pattern
gap), then 4 (stop paying for unreachable enrichment; partly config-only), then 5, then 6 and
7. ~~Workstream 3's migration and 1's possible dimension change should be coordinated (one
re-embedding backfill, not two).~~ **Corrected 2026-10-12:** no coordination is needed.
Workstream 3's `fts` columns are stored generated columns derived from existing text, never
from embeddings, so migration `0019` needs no backfill and a future embedder/dimension change
(Workstream 1) neither requires nor is blocked by it.

### Audit against code, 2026-10-16: what is outstanding

**Status of the workstreams below.** A read-only audit of this file against the code (2026-10-16)
found the entries accurate except where corrected inline (marked "Corrected 2026-10-16"). Workstreams
1-7 are **built**; none of the opt-in capabilities is validated, enabled, or default-on, and no
go/no-go verdict exists for Workstreams 4 (summaries), 6, or 7. The `docs/plans/plan-workstream-*.md`
files cited below were removed in `82fb286`; their content is mirrored in the specs
(`spec-search.md` "Workstream 6 verdicts", `spec-indexing.md` "Ingest dedup",
`spec-multi-altitude-retrieval.md`, `docs/ops/hosting.md` Decisions 9 and 11), so the dead links
are history, not pointers to follow. Measurement tables in this file were not re-run by the audit.

**Outstanding, by kind.**

1. *Defects:* (a) `doc:<uuid>` sensitivity gap — **fixed 2026-10-16** (also gated `listDocuments`
   with the same predicate; unit-tested, Postgres integration tests written but not run). Known
   conservative edges: the gate takes the MAX over ALL of a document's chunks, including
   superseded/expired ones, and zero-chunk or mid-ingest documents read as confidential; denial
   timing vs. a missing id was not measured. (b) Inconsistent sensitivity defaults for summaries vs.
   communities — see Doc debt (blocked on O1).
2. *Verdicts / measurements not run:*
   - WS4: Phase 5 paired-eval verdict for summaries (R-15); O2 aggregate-staleness invalidation
     decision before any managed enablement.
   - WS5: recall vs. exact on a large tenant of real embeddings (the only measurement that could
     justify an HNSW default; the golden-set eval is single-tenant).
   - WS6: Phase 4 routing verdict, Phase 7a (multi-query quality/cost), Phase 7b (scale cost, D10,
     `T_max`) — all awaiting D9; per-route SD/MDE; the manual/live checks listed under Workstream 6.
   - WS7: enable shadow on dogfood and record a readout (14 days of counters or 10k eligible
     deliveries); confirm the metric names on a live scrape, not only in a unit test.
3. *Unbuilt:* WS7 enforce mode (Phase 4b; config rejects `true`) and its deferrals (`code`
   documents D18, post-commit stamp C9, circuit breaker C11, metadata-only fast path, cross-source
   and near-duplicate dedup); WS4 community arm and switch (blocked on O1, no follow-up spec yet);
   WS6 reranker skip on lookup-route queries; WS2 gating flip (needs
   `tools/fixtures/golden-set-baseline.json` and `--gate` in the CI job) and the admin
   search-quality UI; WS1 Layer-1 prefix capping, the embedder swap / 256-vs-512 evaluation and
   dimension-pinning decision; `RaptorScheduler.start()` immediate first tick
   (`packages/indexing/src/adapters/scheduler/raptor-scheduler.ts`; needs an owner decision: every
   boot would re-run LLM summarization, so decide every-boot vs. only-when-the-tenant's-summary-set-is-empty;
   `docs/ops/hosting.md` §8).
4. *Owner decisions pending:* D9, D10, D11 (`SEARCH_INFER_CONTEXT` is absent from the
   `docker-compose.yml` allowlist, so compose deployments ignore it); every default flip (none may
   happen without a recorded GO plus explicit owner approval); rebuilding the Postgres image on
   pgvector 0.8.6.
5. *Not roadmap workstreams but still open:* Workstream D production enablement (see Doc debt);
   no blast-radius tool (Workstream F); `spec-licensing-billing-integration.md` still Draft;
   "farther out" items (Leiden, late chunking, ColPali) have no code.

### Doc debt (running note)

- **Corrected 2026-10-11:** the previous entry in this file (2026-09-24, code-indexing gaps
  vs. `github.com/zzet/gortex`, removed intentionally that day) described knowhow's retrieval
  as "RRF-fused vector+lexical search" — false against code; retrieval is dense-only (gap 3).
  Do not re-cite that claim from anywhere that quoted it (it also appeared in this file's
  gortex comparison and nowhere else normative).
- **Re-verified 2026-10-16:** `spec-mcp-server.md`'s "No change-impact/blast-radius tool"
  non-goal is already struck through and annotated; the caller/callee-schema premise is resolved,
  but no blast-radius tool exists in `mcp-server/src` (a precomputed one is Workstream F,
  `plan-extend-graph.md`). `spec-code-ast-analysis.md` is no longer Draft ("Decided,
  implemented... Verified 2026-09-24").
- **Recorded 2026-10-11 (merge with `main`):** the removed entry's Workstream D
  (in-tenant cross-container resolution) landed on `main` 2026-09-29 via
  `docs/plans/plan-workstream-d.md` Phases 1-4 — code-complete and unit-tested for all four
  Tier 1 languages plus a cross-tenant-leakage audit/remediation toolchain, but **not yet
  production-enabled**: the dogfood Ansible rollout, a configured healthcheck ping URL, and
  the induced-failure drill are still outstanding, and the underlying design decision
  (Decision 16 in `spec-code-ast-analysis.md`) is `PROPOSED` pending repo-owner
  ratification. That workstream's live status is tracked in the spec, not restated here.
  **Corrected 2026-10-16:** Decision 16 was **RATIFIED 2026-10-16** by the repo owner
  (`spec-code-ast-analysis.md`). Still outstanding: the dogfood rollout (the
  `infra/ansible/roles/cross-tenant-audit/` role is wired into the dogfood play, but whether it
  has run is not verifiable from the repo), a configured healthcheck ping URL
  (`knowhow_cross_tenant_audit_healthcheck_ping_url` defaults to `""`), and the induced-failure
  drill. `plan-workstream-d.md` no longer exists.

- **Recorded 2026-10-14 (Workstream 4, `docs/plans/plan-workstream-4.md` Phase 1):**
  - **FIXED 2026-10-16 (was High):** `doc:<uuid>`
    fetch applies no sensitivity filter (`SELECT_DOCUMENT_DETAIL_SQL`,
    `pg-index-query.ts:589-593`; re-verified still open 2026-10-16 — `GetRef`,
    `get-ref.ts:53-58`, passes `accessLevel` but the document branch ignores it), so a chunk's
    `documentRef` led to full document content at any caller level. Now `SELECT_DOCUMENT_DETAIL_SQL` gates on the MAX sensitivity of the document's chunks (fail closed: missing fact_context/unknown/no chunks = confidential); denial returns null, identical to an absent ref. Integration test written, not run (no DB).
  - Two sensitivity defaults for one column in one file, deliberately (A4): the summary search arm and
    `getAggregateDetail` default a keyless summary to `confidential`, while `LIST_SUMMARIES_SQL`,
    `LIST_COMMUNITIES_SQL` (`pg-index-query.ts:~809` and `~825`, wiki-only readers; re-verified
    2026-10-16, the earlier `~766` reference was wrong) stay on `internal`. Reconcile when the community-sensitivity follow-up spec (O1) lands.
  - Workstream 4 narrowing: summaries first; community arm blocked on O1; aggregate staleness (O2)
    accepted on dogfood, with an invalidation decision required before any managed enablement.

### Out of scope for this entry

Pre-existing backlog items this file is also meant to track per
`docs/documentation_index.md`'s description (an OAuth/OIDC adapter for machine credentials —
now shipped per `spec-oidc-machine-credentials.md`, wiki export adapters and page synthesis —
shipped per `spec-wiki.md`'s 2026-08-12 amendment, licensing billing integration — still
Draft) are carried by their originating specs, not restated here. ColBERT v2/PLAID retrieval,
long deferred, is subsumed by Workstream 1's embedder evaluation and the "farther out" notes
above.
