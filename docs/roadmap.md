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
| 4 | RAPTOR + GraphRAG outputs built but unreachable by default search | Default pipeline retrieves only `chunk` + `proposition` (`DEFAULT_SEARCH_SOURCE_TYPES`, `packages/search/src/app/search.ts:66,187`); the summary arm in the SQL is dead code for the default path; there is no community arm, no community map-reduce answering, and no server-side graph traversal affordance beyond `knowhow_related` | Either wire them in (summaries as corpus-level candidates; communities via map-reduce over `ListCommunities` or a graph-shaped tool) or gate the batch jobs off — stop paying ingest LLM cost for output nothing queries |
| 5 | Unconfigured vector index, uncompressed embeddings | HNSW built with pgvector defaults (`m=16, ef_construction=64`, migration 0003); `ef_search` never set anywhere; embeddings stored full float32 — no int8/binary quantization, no Matryoshka truncation | Deliberate `ef_search` (measured, per the eval spine); quantization/Matryoshka behind the existing `Embedder`/Postgres-adapter seam |
| 6 | No adaptive query routing, no multi-query expansion | Only a regex classifier choosing raw-vs-HyDE *embedding strategy* (`packages/search/src/domain/query-planner.ts:148-168`) — retrieve/rank/rerank is identical for every query; no complexity-based routing, no multi-query generation/fusion | Complexity-classified routing (cheap single-shot path for simple lookups, full pipeline for hard queries) and optional multi-query expansion fused at the ranking stage |
| 7 | No ingest dedup / near-duplicate handling | No content hash, checksum, or similarity-based dedup on documents, chunks, or propositions (grep-verified); only entity-level `(type,name)` dedup exists — the same content arriving via two connectors produces competing duplicates in one result list | Exact content-hash dedup plus an embedding-similarity near-duplicate policy at ingest, scoped per tenant |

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
part of this landing: the gating flip (`--gate` + a checked-in baseline) — a future decision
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

### Workstream 5 — Vector index + embedding efficiency

Set `ef_search` deliberately (measure recall/latency against the eval spine rather than
trusting pgvector's default 40), then evaluate int8/binary quantization and/or Matryoshka
truncation behind the existing adapter seam. Sequenced after 1 (the embedder decision changes
what there is to compress) and 2 (the measurement has to exist first).

**Lead recorded 2026-10-12 (Workstream 3 follow-up measurement, not yet verified).** At 500,000
synthetic chunks the production dense candidate query took 2.2–2.5 s regardless of the query,
and an EXPLAIN of the chunk arm showed a parallel hash-join scan rather than an HNSW index scan
— the arm applies tenant/sensitivity/temporal/supersession joins and filters before
`ORDER BY base_score DESC LIMIT`, which defeats an ANN index. If it holds against the production
SQL on realistic data, it matters more than `ef_search` tuning: the index may not be the thing
setting latency at scale. Verify first (EXPLAIN ANALYZE of `SEARCH_CANDIDATES_SQL` itself, a
tenant-partitioned or iterative-scan pgvector plan), then size the work.

### Workstream 6 — Adaptive query routing & multi-query expansion

Extend the existing `QueryPlanner` classification beyond choosing the embedding strategy:
route simple lookups through a cheap path (no HyDE, reduced overfetch) and hard/multi-hop
queries through the full pipeline; optionally generate multi-query rewrites fused at ranking.
Gated behind a kill switch per this repo's convention, validated on the eval spine.

### Workstream 7 — Ingest dedup / near-duplicate handling

Content-hash exact dedup at the `DocumentIngestService` boundary plus an embedding-similarity
near-duplicate policy (e.g. collapse above a cosine threshold within a tenant), scoped per
tenant and connector-aware enough to not break the replace-on-reindex semantics
(`pg-document-store.ts`'s stale-row deletion). Must interact correctly with
`fact_supersessions`/reconciliation — the PRD's real job is defining dedup vs. supersession
rather than double-mechanisms for the same phenomenon.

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

### Doc debt (running note)

- **Corrected 2026-10-11:** the previous entry in this file (2026-09-24, code-indexing gaps
  vs. `github.com/zzet/gortex`, removed intentionally that day) described knowhow's retrieval
  as "RRF-fused vector+lexical search" — false against code; retrieval is dense-only (gap 3).
  Do not re-cite that claim from anywhere that quoted it (it also appeared in this file's
  gortex comparison and nowhere else normative).
- `spec-mcp-server.md`'s "No change-impact/blast-radius tool" non-goal and
  `spec-code-ast-analysis.md`'s Draft status header were flagged stale by the removed entry
  and were **not** re-verified by this one — whoever picks up code-graph work should confirm
  them against the shipped code before acting on either.
- **Recorded 2026-10-11 (merge with `main`):** the removed entry's Workstream D
  (in-tenant cross-container resolution) landed on `main` 2026-09-29 via
  `docs/plans/plan-workstream-d.md` Phases 1-4 — code-complete and unit-tested for all four
  Tier 1 languages plus a cross-tenant-leakage audit/remediation toolchain, but **not yet
  production-enabled**: the dogfood Ansible rollout, a configured healthcheck ping URL, and
  the induced-failure drill are still outstanding, and the underlying design decision
  (Decision 16 in `spec-code-ast-analysis.md`) is `PROPOSED` pending repo-owner
  ratification. That workstream's live status is tracked in the plan file and the spec, not
  restated here.

- **Recorded 2026-10-14 (Workstream 4, `docs/plans/plan-workstream-4.md` Phase 1):**
  - **High, pre-existing, independent of Workstream 4, needs an owner and a ticket:** `doc:<uuid>`
    fetch applies no sensitivity filter (`SELECT_DOCUMENT_DETAIL_SQL`,
    `pg-index-query.ts:~500-504`), so a chunk's `documentRef` leads to full document content at any
    caller level.
  - Two sensitivity defaults for one column in one file, deliberately (A4): the summary search arm and
    `getAggregateDetail` default a keyless summary to `confidential`, while `LIST_SUMMARIES_SQL`,
    `LIST_COMMUNITIES_SQL` and the community CASE at `pg-index-query.ts:~766` (wiki-only readers) stay
    on `internal`. Reconcile when the community-sensitivity follow-up spec (O1) lands.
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
