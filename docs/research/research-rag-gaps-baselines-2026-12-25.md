# RAG gaps: Phase 0 baselines (2026-12-25)

**Reference note, not normative.** The four baselines `plan-rag-gaps-2026-12.md` Phase 0 asks for. Read-only: SELECT
queries inside `BEGIN READ ONLY ... ROLLBACK` against the running dogfood database (`knowhow-postgres-1`, port 3670,
Doppler `knowhow/dev`), plus code reads. No file under `packages/` or `apps/` was changed. Raw per-query numbers were
produced by a throwaway script outside the repo and are summarised here; they are not checked in.

Status: (a) measured, with a stated limit; (b) measured on one tenant of the harness corpus, answerable half only;
(c) and (d) done by code read. Two of the findings below correct plan assumptions (see "Corrections").

## (a) Layer 4 (`layer4_entity_extraction`) cost from `llm_usage_log`

`llm_usage_log` on this instance, grouped by `call_site` (one tenant, all rows):

| call_site | calls | input tokens | output tokens | first | last |
|---|---|---|---|---|---|
| `layer1_prefix_fusion` | 344,454 | 146,893,291 | 25,093,146 | 2026-09-01 | 2026-12-04 |
| `layer2_propositions` | 1,731 | 1,792,727 | 991,353 | 2026-09-01 | 2026-09-05 |
| `layer4_entity_extraction` | 1,418 | 1,214,282 | 995,109 | 2026-09-01 | 2026-09-05 |
| `layer5_hyde` | 56 | 0 | 0 | 2026-10-17 | 2026-11-08 |

`layer4_entity_extraction` detail (one provider/model: `feihoa` / `Qwen3.8-27B-Uncensored`; `cost_usd` is NULL, local model):

- 986 successes (1,213,027 input and 994,071 output tokens) and 432 errors (1,255 and 1,038 tokens).
- Success latency: mean 94.0 s, median 67.8 s, p95 163.2 s. Error latency: mean 133.7 s, median 0.38 s (most are fast failures).
- Calls per day: 165 (09-01), 256 (09-02), 812 (09-03), 185 (09-05). Nothing recorded after 2026-09-05.
- Per success call: about 1,230 input and 1,008 output tokens.

**Limit, stated plainly.** This is not a current per-document cost. (1) The Layer 4 log stops on 2026-09-05; the live
corpus now is 666 `code` documents (static path, no LLM call) and the 158-document `golden-harness-corpus` (two tenants
of 79). No non-code production source is indexed on this instance, so there is nothing current to measure. (2) The
2026-09-05 figures in the deleted plan (about 52.3k calls, 8.7M tokens) are not reproduced here; this instance holds 1,418
calls, so that figure came from a different or larger run. Per INV-G1 the old figures are not used. (3) The log has no
document id, so calls per document cannot be derived from it; Phase 6a must get that from a controlled ingest run.
**This baseline is a blocker for Phase 6a calibration, not a finished input to it.** Phase 6a also needs a non-code
corpus (20 documents per non-code source type) that does not exist on this instance today; the owner must say which
source types to sample before 6a can run.

## (b) Dense top-1 cosine for answerable golden queries

Method: embed each of the 117 queries in `tools/fixtures/golden-set-queries.json` with the production embedder
(`XenovaEmbedder`, `Xenova/all-MiniLM-L6-v2`, 384 dimensions), then take the two nearest `source_type='chunk'` rows in
`embeddings` for one harness-corpus tenant (`c90dca94-...`, 79 documents, 364 chunks) with pgvector cosine distance.
Similarity = 1 - distance, which is `baseScore` on the dense path (A14). This is raw dense retrieval: no hybrid, no HyDE,
no multi-query, no rerank, no policy. The harness corpus is the repo's own docs, not customer data.

Top-1 cosine similarity, all 117 queries (every golden query is answerable; none has an empty relevant set):

| min | p10 | p25 | p50 | p75 | p90 | max | mean |
|---|---|---|---|---|---|---|---|
| 0.228 | 0.391 | 0.439 | 0.512 | 0.566 | 0.618 | 0.743 | 0.504 |

Split by whether the top-1 chunk belongs to a labelled-relevant document (95 of 117 do):

| top-1 | n | p10 | p50 | p90 | mean |
|---|---|---|---|---|---|
| relevant | 95 | 0.391 | 0.512 | 0.646 | 0.509 |
| not relevant | 22 | 0.381 | 0.490 | 0.594 | 0.485 |

By category (top-1 relevant / queries, median similarity): symbol 20/30 (0.446), temporal 7/10 (0.594), components 12/14
(0.577), narrow 17/19 (0.419), broad 12/14 (0.540), question 27/30 (0.531). Rank-1 to rank-2 distance gap: p10 0.009, median
0.031, p90 0.114.

Answerable queries that would pass a hypothetical floor on top-1 similarity: floor 0.3: 114/117; 0.4: 100/117; 0.5: 63/117;
0.6: 18/117; 0.7: 3/117.

**What this says and does not say.** The answerable distribution is wide (0.23 to 0.74) and the relevant and not-relevant
top-1 groups overlap almost entirely, so a single cosine floor separates answerable from unanswerable only to the extent
the unanswerable queries sit lower. **The unanswerable half does not exist yet** (Phase 4a creates it), so no abstain-rate
is measured and no floor is proposed here; the floor is calibrated in Phase 4a against this embedder and recorded then.
Single tenant, single run, one embedder, dense-only, symbol queries are short and score low by nature. `SEARCH_EVIDENCE_FLOOR`
stays unset. The measure is also not the eval driver's own output: `tools/golden-set-search-eval.ts` does not record
per-query cosine today (see (d)).

## (c) Next free `identity/` migration index

`packages/identity/src/adapters/postgres/migrations/` holds `0001_identity_schema.sql`, `0002_api_key_tenant_id_index.sql`,
`0003_webhook_token.sql`, `0004_oauth_client.sql`, `0005_agent_key.sql`. **Next free index: `0006`** (as of the working tree
on 2026-12-25; S4 says the implementer re-reads it at build time). `apps/server/src/__tests__/migrate.test.ts` pins the
discovered identity migration list by filename (around line 165), so Phase 7 must add the new file there too. Only Phase 7
migrates; the identity migration must apply before the resolver code that selects `default_scopes`.

## (d) Consumers of `tools/fixtures/golden-set-queries.json`

Found with a repo-wide search outside `node_modules` and `.git`:

| Consumer | How it uses the file | Consequence for INV-E1 |
|---|---|---|
| `tools/golden-set-search-eval.ts` | the eval driver; `--queries` loads it, composes with `--corpus`; `aggregateMetrics` averages **every** outcome; `categoryAggregates` makes one row per `category` | New `unanswerable` queries would enter the **overall** `aggregates` (precision, MRR, recall, NDCG) and drag them. Phase 4a must exclude them from `aggregateMetrics`, not only from category rows. The `relevant` set is empty for them, so per-query metrics are 0 or NaN-prone and need explicit handling |
| `tools/golden-set-fixture.test.mjs` | structure test: every label resolves to a corpus `sourceID`; **already allows** an empty `relevant` if the query `note` matches `/unanswerable/i`; also pins `adjudication.queriesInspected === queries.length` | The note convention already exists and the new queries must follow it; `queriesInspected` must be bumped (or the test updated) when queries are added |
| `tools/golden-set-search-eval.test.ts` | unit tests of the driver (does not read the queries file) | The natural home for the exclusion test |
| `tools/route-power.ts` | default `--queries` path; reads existing `--json` artifacts to compute power for routing go-bars; does not use `category` | Per-query counts feed its power numbers, so new queries change them only if they appear in its input artifacts; check in 4a |
| `.github/workflows/ci.yml` (`retrieval-eval`, line 255) | runs `pnpm run eval:golden-set --corpus ... --queries ...` on the full corpus, **report-only** (no `--gate`) and uploads `reports/eval-golden-set-corpus-full.json` | No CI gate reads the file today. The graduation path to `--gate` is documented in the workflow comment |
| `docs/specs/spec-search.md` | cites the fixture in Success metrics | Doc only |

`--gate` reads `tools/fixtures/golden-set-baseline.json`, which **does not exist** in the tree, so no baseline gate is active
today. `tools/golden-set-mcp-payload-eval.ts` does not read this file.

## Corrections to plan assumptions (found while measuring)

1. **A17 is partly wrong.** It says `golden-set-search-eval.ts` "still keeps local copies of `precisionAt10` and
   `reciprocalRank`". It does not: they were deleted and the driver already imports `precisionAtK`, `reciprocalRank` and
   the other metrics from `@knowhow/search` (the file header says so, and the imports are at lines ~250-263). Phase 4a's
   instruction "import from `@knowhow/search` rather than adding local copies" is already the status quo. The driver
   also already has per-category rows (`categoryAggregates`), so the exclusion work is in `aggregateMetrics`, as (d) shows.
2. **A17's "no query with an empty relevant set" is right, but the fixture test already provides for them** (the
   `/unanswerable/i` note rule above), so Phase 4a adds queries to an anticipated convention, not a new one.
3. The `--gate` baseline file the plan's INV-E1 consumer search would look for is absent, so "existing CI gate" in INV-E1
   means the report-only `retrieval-eval` job and the `--gate` code path, neither of which currently fails on a metric value.
