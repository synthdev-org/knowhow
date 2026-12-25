# Insufficient-evidence signal: Phase 4a eval run (2026-12-25)

**Reference note, not normative.** The recorded run `plan-rag-gaps-2026-12.md` Phase 4a asks for. It measures how a floor on the
top PRE-policy dense cosine separates answerable from unanswerable golden queries. It does **not** set a floor: `SEARCH_EVIDENCE_FLOOR`
stays unset by default and `SEARCH_EVIDENCE_MODE` stays `off`. Choosing a floor and moving the dogfood instance to `observe`
then `expose` is the owner's call (plan "Rollout order").

## Setup

- Command: `doppler run --project knowhow --config dev -- env POSTGRES_DB=knowhow_test pnpm run eval:golden-set --corpus tools/fixtures/golden-set-corpus.json --queries tools/fixtures/golden-set-queries.json --json ...` (the isolated test database; `knowhow_test` was migrated first with `pnpm run migrate:apply` because its schema had been reset).
- Corpus: the checked-in `golden-set-corpus.json` (158 documents, the repo's own docs; it is stale against current docs, which does not matter for this measurement). Queries: 117 answerable plus the new 24-query `unanswerable` slice (`unans-01`..`unans-24`, topics with zero corpus matches such as Salesforce, Kubernetes, SAML).
- Embedder `Xenova/all-MiniLM-L6-v2` (384 dimensions). **No live LLM**: no HyDE, no multi-query, no enrichment; each query embeds raw. Dense retrieval, `INDEXING_HYBRID_RETRIEVAL` off. Reranker applied on 5 queries and fell back on 112 (cold ONNX load; it does not touch `baseScore`).
- Artifact: `docs/research/evidence-eval-run-2026-12-25.json` (per-query unanswerable scores under `abstention`).
- Ranking aggregates over the 117 answerable queries (unchanged by the new slice, INV-E1): precision@10 0.1077, MRR 0.5991, recall@10 0.7550, NDCG@10 0.6107.

## Result

"Answerable-recall" is the share of answerable queries whose top score is at or above the floor (they do not abstain). "Abstain-rate" is the share of unanswerable queries below it.

| floor | answerable-recall | abstain-rate |
|---|---|---|
| 0.20 | 1.0000 | 0.0000 |
| 0.30 | 0.9658 | 0.2917 |
| 0.35 | 0.9402 | 0.5417 |
| 0.40 | 0.8718 | 0.7500 |
| 0.45 | 0.7521 | 0.9167 |
| 0.50 | 0.5812 | 0.9167 |
| 0.55 | 0.3419 | 1.0000 |
| 0.60 | 0.1880 | 1.0000 |

Unanswerable top scores range 0.230 to 0.522 (median about 0.34; two are above 0.50: 0.506 and 0.522). Answerable top scores are as in the Phase 0 baselines (min 0.228, median 0.512).

## What this says and does not say

- The two groups overlap, as the Phase 0 baselines predicted. There is no floor that keeps answerable-recall near 1 and abstains on most unanswerable queries: 0.40 loses 13 percent of answerable queries to abstain on 75 percent of unanswerable ones; 0.45 loses 25 percent for 92 percent. The knee is between 0.35 and 0.45. That is a product trade, which is why the signal is advisory and `weak`/`none` tell the agent to say so rather than hide results.
- Valid only for this embedder, raw dense queries and this corpus. Production uses HyDE and rewrites for most queries; HyDE embeds a hypothetical answer, so its cosine scale will differ, and **the floor must be re-measured on the deployed configuration before `expose`**. Under hybrid retrieval or multi-query the level is `unknown` by design (INV-E3).
- 24 queries is a small sample (one query is 4.2 points of abstain-rate). The negatives were written to sit in the domain's vocabulary (a stricter test than random off-topic text), not drawn from real traffic.
- **Not done:** a live calibration on the dogfood instance with HyDE on and real traffic; a chosen floor; the soak in `observe`.
