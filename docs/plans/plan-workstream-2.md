# Plan: Build the retrieval evaluation spine (Workstream 2)

**Status: Proposed.** Sequences `docs/roadmap.md`'s 2026-10-11 entry ("Closing the RAG
capability gap vs. modern RAG systems"), Workstream 2 only, into 6 phases. Built against this
repo's existing plan-format convention (`plan-code-ast-analysis.md` / `plan-workstream-d.md`:
Scope → Assumptions → numbered Phases, each with Why first/next, deliverables, Tests,
Observability & rollout, Acceptance → Security review → Compatibility & rollout) and grounded in
code verified against the current tree (every "current state" claim below was checked, not
assumed from the roadmap's own text).

**Why this workstream gates everything after it:** per the roadmap's own sequencing rule
(`docs/roadmap.md` "Sequencing": "Workstream 2 must land before 3–7 start landing changes"),
every retrieval change from here on — hybrid lexical fusion (W3), RAPTOR/community wiring (W4),
`ef_search`/quantization (W5), routing (W6), dedup (W7) — needs a trustworthy before/after
signal that does not exist today: a 10-query fixture over 18 hand-seeded ~186-char documents,
two metrics (precision@10, MRR), no recall, no NDCG, no CI wiring, no live-query quality signal,
no query-level latency telemetry.

## Corrections and grounding versus the roadmap entry (verified against the code)

Facts checked directly against the tree before drafting — several sharpen (or correct) what the
roadmap's Gap 2 row asserts, and one of them changes this plan's phase order:

- **The harness is *contractually* manual today — a spec amendment must precede the CI work,
  not follow it.** `tools/golden-set-search-eval.ts:1-7` records the harness's own framing:
  "An EVALUATION ARTIFACT run manually and recorded in PRs, per spec-search.md's own framing —
  NOT a CI test (mirrors WP2's own Tests subsection)". And `spec-search.md`'s Success metrics
  section does frame it that way ("a small golden query set … run against it before and after
  any change to those defaults"), while the same section's coverage-signal bullet says "Not a v1
  requirement — no consumer exists yet … but the log is cheap to start capturing now". The
  roadmap's header rule ("each gap below still needs its own PRD / spec amendment before
  implementation") therefore bites hardest here: Phase 1 below is the spec amendment that makes
  recall@k/NDCG, the 100+ query set, the CI posture (non-gating → gating), the coverage-signal
  log, and the retrieval instruments *normative mechanism* rather than a manual artifact's
  conventions. Implementation phases follow it.
- **"No retrieval OTel metrics" is imprecise — the *pattern* exists; the *query-level*
  instruments don't.** Three search-outcome counters already ship:
  `search_rerank_total{outcome}` (`apps/server/src/main.ts:3017-3023`), wired via
  `SearchDeps.onRerankOutcome` (`packages/search/src/app/search.ts:107`, wired at
  `main.ts:3046`); `search_answer_synthesis_total{outcome}` via `SynthesizeAnswer.onOutcome`;
  and `mcp_full_context_requests_total` threaded through mcp-server's ports
  (`packages/mcp-server/src/app/ports.ts:66-90`). What genuinely does not exist anywhere: a
  query *latency* histogram, a zero-result/low-score counter, and a HyDE-fallback counter
  (`hydeFallback` is carried on `SearchResult.plan` — `packages/search/src/app/dtos.ts:95-102`
  — but nothing aggregates it; only rerank and answer-synthesis outcomes are counted). This is
  good news for the plan: Phase 5 extends an established composition-root convention (counter
  built in `main.ts` from `metrics.getMeter("@knowhow/search")`, threaded down as an explicit
  optional callback) rather than introducing an instrumentation style new to the repo.
- **Fixtures confirmed tiny:** `tools/fixtures/golden-set.json` holds 18 corpus documents
  (average content length 186 characters) and 10 queries
  (`q1-pricing-current` … `q10-history-promo`). Relevance judgment works by a
  `[[DOC:<sourceID>]]` marker matched out of returned chunk content
  (`tools/golden-set-search-eval.ts:158`, `:391-393`) — the marker mechanism itself is sound
  and is kept; only its content (and the marker-injection point, see Phase 3) changes.
- **Exit-code semantics already match "non-gating":** the harness "Exits non-zero only on a
  genuine execution failure … the precision@10/MRR numbers themselves are never a pass/fail
  gate" (`tools/golden-set-search-eval.ts:103-106`). CI can therefore adopt the run *as-is*
  (report-only) with no `continue-on-error` hack — see Phase 4's reasoning.
- **The ONNX model cache lives inside `node_modules`**, verified at
  `node_modules/.pnpm/@xenova+transformers@2.17.2/node_modules/@xenova/transformers/.cache/`
  (contains `Xenova/all-MiniLM-L6-v2` and `Xenova/ms-marco-MiniLM-L-6-v2` for the embedder and
  reranker respectively). Neither `XenovaEmbedder`'s constructor
  (`packages/embedding/src/adapters/xenova-embedder.ts:85-92`) nor the reranker exposes a
  cache-dir override, so CI caching must target the pnpm-virtual-store path with a wildcard —
  `actions/setup-node`'s `cache: "pnpm"` does NOT cover this directory (it caches the pnpm
  store, which `pnpm install` recreates without the runtime-downloaded `.cache/` contents).
- **The CI gate chain is order-frozen and single-job** (`.github/workflows/ci.yml:1-37`:
  "Order is fixed by plan-high-level.md/plan-phase-0.md §D9 and must not be reshuffled"; all
  gates share one running compose Postgres deliberately). A multi-minute, non-gating eval
  therefore becomes its own workflow *job*, never an inserted "Gate 9" — see Phase 4.
- **Fresh-tenant-per-run is already the harness's isolation model**
  (`golden-set-search-eval.ts:470-476`, one `ProvisionTenant` use-case call per run with a
  random 8-char suffix), so repeated CI runs cannot collide with each other or with real data;
  the CI database is the throwaway compose `knowhow_ci` database whose credentials are already
  workflow-level env (`.github/workflows/ci.yml:44-55`).

## Scope

**In scope:**

- Recall@k and NDCG@10 implemented, unit-tested, and reported alongside precision@10/MRR.
- A 100+ labeled query fixture over a real-content corpus (the repo's own docs and source,
  really ingested through the real pipeline), with category coverage the roadmap names:
  symbol-like, temporal, plus the existing narrow/broad/question/components classes.
- Machine-readable harness output (JSON artifact) and a baseline + `--gate` comparison mode
  with per-metric tolerances — the mechanism that later graduates CI from non-gating to gating
  with zero workflow restructure.
- A dedicated non-gating CI job running the expanded golden set against real Postgres, uploading
  the report as an artifact.
- The zero-result / low-score live-query coverage-signal log `spec-search.md`'s Success metrics
  section describes (query text, score, timestamp; configurable floor), emitted through a new
  optional `SearchDeps` outcome callback.
- Retrieval OTel instruments next to the existing LLM-call telemetry: query latency (split by
  HyDE/raw path), query outcome (ok / zero_results / low_score), HyDE-fallback rate.
- The `spec-search.md` amendment authorizing all of the above, plus doc closure on the roadmap.

**Out of scope** (named, not silently dropped):

- **Gating CI.** This plan builds the graduation *mechanism* (`--gate` + checked-in baseline)
  and runs non-gating only; flipping the gate on is a deliberate later decision whose criterion
  Phase 1 writes down ("once ranking weights stabilize") — not something this plan sneaks in.
- **The embedder swap or any Workstream 1 follow-ups.** W1's swap PRD will *consume* this spine
  (its before/after instrument is exactly the 100+ query set), but nothing here chooses or
  re-embeds for a new model. Deferred W1 items (Layer-1 prefix capping, 256-vs-512 quality
  window) stay in W1's orbit — though the truncation-overflow warnings and this plan's corpus
  will finally quantify them (see Sequencing notes).
- **Admin-plane search-quality inspection UI.** Listed in Gap 2's current-state column but not
  in Workstream 2's mandate sentence; a real feature with its own consumer story, not an
  observability primitive. Whoever plans it will stand on this spine's JSON artifact and
  metrics.
- **`tools/golden-set-mcp-payload-eval.ts`** (payload-size regression harness) — separate
  harness, separate concern, untouched.
- **Any change to ranking defaults, weights, overfetch, or the reranker.** This plan builds
  measurement only; the first thing it must NOT do is move the thing being measured. The
  baseline is recorded against today's shipped defaults.
- **Live-LLM golden-set runs in CI.** CI runs the retrieval-only baseline (no
  `GOLDEN_SET_LLM_PROVIDER`), exactly as the harness's header already frames the default run
  ("a *retrieval-only* (embedding + ranking) baseline, not a full-pipeline one — recorded here
  rather than glossed over"). Live-LLM before/after runs remain manual, opt-in artifact runs.

**Disclosure — one out-of-scope working-tree change, carried and verified.** The working tree
this plan landed in also modifies
`packages/code-analysis/src/domain/resolve-container-name-collision.ts`:
`resolveContainerNameCollision`'s parameter widened to
`readonly ContainerNameCollisionCandidate[]` (plus the matching doc-comment update). No phase
of this plan touches `packages/code-analysis` — the change exists because the tree failed
`pnpm run typecheck` (`tsc -b`) independently of this workstream: Workstream D's own
`resolveCrossContainerWinner` (`packages/code-analysis/src/adapters/cross-file-resolver-shared.ts:241`)
passes its `readonly CrossContainerCandidate[]` slice into this function's then-mutable
parameter (TS2345). The widening is behavior-neutral — the function never mutated its argument
(its own doc comment already promised "Never mutates `candidates`"), and a `readonly` parameter
accepts every argument the mutable one did — and is verified by the package's own tests
(`resolve-container-name-collision.test.ts` + `__tests__/cross-file-resolver-shared.test.ts`,
10/10 passing) plus the full typecheck. It belongs to Workstream D's code, not this plan's
scope, and should land as its own commit rather than riding inside a Workstream 2 commit.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls a competent implementer would make without needing sign-off:

- **Ranking-metric functions live in `packages/search/src/domain/retrieval-metrics.ts`**, not
  in `tools/`. They are pure functions over (ranked labels, relevance judgments) — domain logic
  by this repo's own rule-testing taxonomy — and placing them in `search/` gets them inside
  root `vitest.config.ts`'s `packages/**/*.test.ts` glob (a `tools/`-local module would need a
  config widening to be tested at all) *and* makes them importable as `@knowhow/search` exports
  by workstreams 3–7, which each need the identical metric definitions for their own
  before/after comparisons. The alternative (tools-local copy) is rejected for the same reason
  the harness itself mirrors production wiring: two copies of "what recall@10 means" is how a
  before/after signal silently rots.
- **The corpus generator is deterministic and its output is checked in.** Real content is read
  from the working tree at generation time and snapshotted into
  `tools/fixtures/golden-set-corpus.json`; regenerating on an unchanged tree must be a no-op
  (checked by comparing content hashes in Phase 3's tests). CI never reads the working tree's
  docs at eval time — only the checked-in fixture — so a docs edit can never change CI's
  retrieval inputs without an explicit, reviewable regeneration commit.
- **`[[DOC:…]]` markers are appended at seed time by the harness**, not embedded in the
  checked-in corpus fixture. The generator emits real file content verbatim; `seedCorpus`
  (extended) appends `\n\n[[DOC:<sourceID>]]` before handing content to `DocumentIngest`. This
  keeps the fixture byte-faithful to its real sources (diffable against the tree) while
  preserving the existing marker-judgment mechanism unchanged
  (`golden-set-search-eval.ts:158`, `:391-393`). The marker rides in the document's final
  chunk, so any hit on the document surfaces it — same as every query today.
- **New OTel instruments reuse the existing composition-root callback convention** (counter
  built in `main.ts`, threaded as an explicit optional callback) rather than constructing any
  meter inside `packages/search` — `search/` stays importable with zero OTel dependencies it
  doesn't already have, and architecture rule 5 / rule 13 keep holding.
- **Latency is measured inside `Search.execute` and carried on the callback struct** (as
  `durationMs`), rather than by wrapping the `Search` instance in `main.ts`. The instance is
  handed to multiple consumers (mcp-server deps, wiki, `SynthesizeAnswer`); a wrapper would
  either duplicate type surface or miss a consumer, while `execute` is the single choke point
  every path already funnels through.

## Open questions requiring a decision before execution

1. **(Phase 3) Corpus source mix.** Default recommendation: ~70–90 documents from `docs/`
   (specs, ADRs, ops guides — real prose, real headings, realistic length distribution) plus
   ~10–20 source files from `packages/` (selected `.ts` files with stable public symbols), so
   symbol-like queries retrieve real code the way the roadmap's Gap 3 rationale demands
   ("exact identifiers … that 384-dim embeddings blur"). Decision needed: whether source files
   belong in v1 of the corpus or wait for W3's fusion work to make them diagnostic. This plan
   recommends including them now precisely so W3's before/after has a symbol-heavy stratum to
   move.
2. **(Phase 2) Metric k set.** v1 reports recall@10 and NDCG@10 (k pinned to the harness's
   existing `SEARCH_LIMIT = 10`, `golden-set-search-eval.ts:157`), matching precision@10 and
   the wire default limit (`DEFAULT_SEARCH_LIMIT`, `search.ts:51`). Adding recall@5/NDCG@5 is
   one constant away if the W5/W6 work wants a tighter window; deciding *not* to render five
   columns nobody reads yet is the flagged call.
3. **(Phase 5) Low-score logging default posture.** Recommendation: zero-result logging ships
   default-on (it needs no threshold and is the spec's explicit "cheap to start capturing now"
   ask); low-score logging activates only when `SEARCH_LOW_SCORE_FLOOR` is set (a score floor
   is a per-deployment judgment — embedding score scales shift with the model, and W1's swap
   would silently invalidate any default we picked). Alternative: default floor (e.g. 0.05)
   from day one. Phase 1's spec amendment records whichever is chosen.
4. **(Phase 4) Baseline storage.** Recommendation: checked-in
   `tools/fixtures/golden-set-baseline.json`, regenerated by a maintainer run on `main` and
   reviewed in PRs — gating against "latest main run" artifacts makes regressions depend on
   artifact retention and makes the expected-quality bar unreviewable. The alternative
   (download the last main-branch workflow artifact) is more automatic but worse to audit.

## Phase 1 — Amend `spec-search.md`'s Success metrics into the normative mechanism

**Why first:** the roadmap's own header rule — "each gap below still needs its own PRD / spec
amendment before implementation" — and the harness's own header contract ("NOT a CI test … per
spec-search.md's own framing", `golden-set-search-eval.ts:1-7`). Writing the code first would
put the harness and the spec in direct, documented contradiction on the same day.

**Deliverables:**

- Rewrite `spec-search.md`'s "Success metrics" section (currently draft-framed at
  `spec-search.md:665-703`) to state as *mechanism, not draft*: the golden set's target scale
  (≥100 labeled queries over a real-content corpus of ≥60 documents, category strata including
  symbol-like and temporal), the metric set (precision@10, MRR, recall@10, NDCG@10; graded
  labels optional), the CI posture (a non-gating report job that graduates to gating once
  ranking weights stabilize — with the graduation criterion written down: recommend "after
  Workstream 3 lands and the default weights pass through two consecutive ranking-affecting
  changes without retuning"), and where the metric functions live (`search/domain`'s
  retrieval-metrics, exported).
- Convert the "Demand-driven coverage signal" bullet (`spec-search.md:692-703`) from "Not a v1
  requirement" to shipped mechanism: the emission point (`SearchDeps` outcome callback —
  mirroring `onRerankOutcome`), the log's field set (query text, result count, top score,
  zero-result/low-score classification, timestamp, tenant — the spec already blesses query
  text: "no new PII surface, this is the same query text already flowing through `Search`"),
  the floor config knob name (`SEARCH_LOW_SCORE_FLOOR`), and the retrieval OTel instrument
  names from Phase 5.
- Add the retrieval instruments to the observability prose with their attribute cardinalities,
  cross-referencing `spec-llm-observability.md`'s warning that OTel attributes are not
  tenant-isolated (`spec-llm-observability.md:388-395`) — which is why query text never
  crosses into metric attributes, only into the server log.
- Record in the amendment that the manual-artifact convention is *widened*, not abolished: PRs
  touching ranking defaults still paste the harness output; CI adds a continuous floor under
  the same numbers.

**Tests:** spec-only change; no tests. The plan's own review confirms every named mechanism
exists in a later phase of this document.

**Acceptance:** the section no longer contains "Not a v1 requirement" for the coverage signal,
states recall@10/NDCG@10 as scored metrics, and names the graduation criterion for CI gating.

## Phase 2 — Metric functions + harness upgrade (recall@k, NDCG, JSON output, gate mode)

**Why this next:** pure measurement code, no data dependency, immediately useful for the
corpus-labeling loop in Phase 3 (labelers need per-query recall/NDCG feedback, not just
precision/MRR, to spot "found the needle but buried nine hay bales" labeling mistakes).

**Deliverables:**

- `packages/search/src/domain/retrieval-metrics.ts`: `precisionAtK`, `recallAtK`,
  `reciprocalRank`, `ndcgAtK` (graded-capable: gains from an optional per-doc grade map
  defaulting to binary 1; ideal-DCG computed over the full judged set). Exported from
  `@knowhow/search`'s barrel. `golden-set-search-eval.ts`'s local
  `precisionAt10`/`reciprocalRank` (`:288-297`) are deleted in favor of the imports — one
  definition of each metric, not two.
- Harness report upgrades: per-query columns gain recall@10 and NDCG@10; aggregates gain the
  two means plus per-`category` aggregate rows (category is a new optional fixture-query field,
  additive — see Phase 3); per-query and p50/p95 latency recorded and printed (wall-clock
  around `searchUseCase.execute` — free signal for W5/W6, explicitly non-gating).
- JSON output: `--json <path>` (or `GOLDEN_SET_JSON_OUT`) writes the full per-query +
  aggregate + environment record (fixture name, ranking-weight overrides applied, reranker
  model, `SEARCH_INFER_CONTEXT`, tenant run id) as one artifact file. This is the contract the
  CI artifact upload and the future admin inspection surface both consume.
- Gate mode: `--gate` reads `tools/fixtures/golden-set-baseline.json` (aggregate metric →
  value + tolerance) and exits `2` when any aggregate regresses beyond tolerance, `0`
  otherwise; report text always says which metric(s) breached. Default remains today's
  semantics — non-zero only on execution failure (`golden-set-search-eval.ts:103-106`) — so
  CI adopts the run without `continue-on-error` masking real crashes.
- A `--fixture <path>` flag (default: the existing `tools/fixtures/golden-set.json`), so the
  10-query smoke fixture and the Phase 3 corpus share one harness. `pnpm run eval:golden-set`
  behavior on the default fixture is byte-comparable to today's apart from the new columns.

**Tests:** unit tests for `retrieval-metrics.ts` in
`packages/search/src/domain/retrieval-metrics.test.ts` (inside the existing glob): hand-computed
recall/NDCG on small cases, binary vs graded NDCG divergence, perfect and zero-relevance
boundaries, determinism. Harness changes verified by running the existing fixture and checking
the printed numbers against a hand-computed subset (the WP2 convention: "the harness script
itself is exercised by running it" — `golden-set-search-eval.ts:6-7`).

**Observability & rollout:** none beyond the harness's own output; no production behavior
changes (the deleted local functions move, unchanged, into `search/domain`).

**Acceptance:** existing fixture run reports recall@10/NDCG@10 consistent with hand
computation; `--json` artifact exists and round-trips; `--gate` demonstrably exits `2` on a
sabotaged run (e.g. `SEARCH_RANKING_*` overrides flattened via the existing
`buildRankingWeightsFromEnv` seam, `golden-set-search-eval.ts:531`).

## Phase 3 — Real-content corpus + 100+ labeled queries

**Why now:** the labeling loop needs Phase 2's metrics, and CI (Phase 4) is trivial once the
data exists. This is the labor-heavy phase.

**Deliverables:**

- `tools/build-golden-corpus.mjs` (standalone generator, run manually, output checked in):
  reads the chosen real sources (per Open question 1), slugifies stable `sourceID`s
  (lowercase-hyphen — the marker regex only matches `[a-z0-9-]`, `golden-set-search-eval.ts:158`),
  assigns a deterministic `assertedAtDaysAgo` spread (real docs get synthetic-but-fixed
  assertion ages so temporal queries have something to filter on — the existing fixture's own
  run-relative convention, `:346`), truncates nothing (the chunker owns sizing), and writes
  `tools/fixtures/golden-set-corpus.json` in the existing `Fixture` shape plus the new optional
  per-entry fields.
- `tools/fixtures/golden-set-corpus.json`: ≥60 documents of real content, marker-free (markers
  appended at seed time — see Assumptions).
- `tools/fixtures/golden-set-queries.json`: ≥100 queries in the extended `FixtureQuery` shape
  (`category` required; optional `grades`; existing `asOf`/`includeExpired`/`components`
  overrides reused for the temporal/components strata). Strata targets: ≥15 symbol-like, ≥10
  temporal (seasonal/history), ≥10 components-scoped, remainder split across
  narrow/broad/question-shaped mirroring the existing `q1`–`q10` idioms. Optional small
  unanswerable stratum (queries with zero relevant docs) to measure false-positive behavior —
  include only if labeling time allows, never at the cost of the named strata.
- A labeling protocol, followed once and recorded: draft queries per stratum from corpus
  content → run the harness → inspect each query's top-20 ranked labels → adjudicate relevance
  (a document is relevant iff it genuinely answers/supports the query, not merely shares
  vocabulary) → record the adjudication pass (query count inspected, labels changed) in the
  JSON artifact's environment record. Labels are judgments about the corpus, not about today's
  ranking — a query whose labels happen to rank perfectly is fine; a label set reverse-
  engineered from current rankings is circular and worthless for detecting regressions.
- Harness seeding update: append markers at seed time; print corpus stats (docs, chunks,
  skipped) as today (`:516-520`).

**Tests:** generator determinism — regenerate on an unchanged tree and assert byte-identical
output (or explicit content-hash equality) before/after; a tiny assertion that every query's
`relevant` set resolves to corpus `sourceID`s (dangling labels are the classic silent
fixture rot — a typo'd id makes recall@10 read as 0 forever).

**Observability & rollout:** none — fixture data only.

**Acceptance:** ≥100 queries / ≥60 real-content documents; every stratum at target; every
label resolves; a full harness run on the corpus completes and its JSON artifact records the
labeling adjudication; corpus runtime budget measured and under Phase 4's CI ceiling.

## Phase 4 — CI: non-gating retrieval-eval job

**Why now:** data + harness from Phases 2–3 are exactly what the job runs; nothing else
unblocks.

**Deliverables:**

- New job `retrieval-eval` in `.github/workflows/ci.yml`, sibling of `ci` and
  `infra-ansible-check` (never a "Gate 9" inside `ci` — the D9 gate order is frozen and the
  gates deliberately share one job and one Postgres, `ci.yml:1-37`; a multi-minute eval inside
  that chain would tax every PR on the frozen path). Steps: same pinned pnpm/Node setup as
  `ci`; `pnpm install --frozen-lockfile`; `actions/cache` for the transformers.js model cache
  at `node_modules/.pnpm/@xenova+transformers@*/node_modules/@xenova/transformers/.cache`
  (key: hash of `pnpm-lock.yaml` + the two model ids; the wildcarded virtual-store path is
  required because no cache-dir override exists — verified, xenova-embedder.ts:85-92); start
  the compose Postgres (`docker compose up -d --wait postgres`, same as Gate 3);
  `pnpm run migrate:apply` (same as Gate 5 — the eval needs the real migrated schema); run
  the harness against the Phase 3 fixture with `--json` output; upload the JSON report via
  `actions/upload-artifact`; `docker compose down` with `if: always()`.
- **No `continue-on-error` anywhere.** Non-gating comes from the harness's own exit semantics
  (execution failure → non-zero → job red, which we *want* to see; metric values → exit 0 →
  report-only). `continue-on-error` would mask genuine breakage (DB unreachable, migration
  failed) as green — precisely the "silently wrong signal" this workstream exists to kill.
- Workflow-level `env` (`.github/workflows/ci.yml:44-55`) already carries the
  `POSTGRES_*` values the harness needs; the job adds no secrets.
- A short comment block on the job stating the graduation path: once Phase 1's criterion is
  met, add `--gate` + the checked-in baseline and the job becomes gating with zero structural
  change.

**Tests:** the workflow's own first runs are the test (green run with artifact present; a
deliberately broken run — e.g. eval against an unmigrated DB — fails the job, proving
execution failures are not masked).

**Observability & rollout:** the uploaded JSON artifact per run is the observable; rollback is
deleting or `if:`-gating the job — no product surface is touched.

**Acceptance:** one green PR run at < ~10 min warm-cache (measure; the corpus is ~60–100 docs
× a few chunks each through CPU ONNX embedding + 100+ queries through embed/pgvector/rerank —
if the measured budget exceeds CI tolerance, cut corpus breadth, never determinism); artifact
downloadable and parseable; cold-cache run verified once (models download, job still green).

## Phase 5 — Live-query coverage signal + retrieval OTel instruments

**Why last:** independent of Phases 2–4 (different seam, production code rather than eval
tooling), and by landing after the spine it can itself be validated the way the roadmap
demands of every retrieval change — its golden-set run must be numerically identical before
and after, since it adds zero ranking behavior.

**Deliverables:**

- `SearchDeps.onQueryOutcome?: (outcome: SearchQueryOutcome) => void` (optional, additive —
  the exact `onRerankOutcome` convention, `search.ts:107`): fires once per `execute` at
  return-time, carrying `{ query, tenantId, isFirstPage, resultCount, topScore, durationMs,
  hydeFallback, inferenceOutcome, rerankOutcome }`. `isFirstPage` distinguishes cursor
  continuations so zero-result rates count queries, not exhausted pages (a continuation that
  returns nothing is pagination ending, not a coverage gap). Emission is try/catch-wrapped —
  a broken callback must never fail the search (the `InstrumentedChatModel.safeEmit` posture,
  `packages/llm-provider/src/chat-model/instrumented.ts:214-285`).
- Composition-root wiring in `apps/server/src/main.ts` on the existing
  `metrics.getMeter("@knowhow/search")` instance (`main.ts:3016`):
  - `search_query_duration_ms` histogram, attributes `{ hyde: "raw" | "hyde_fallback",
    knowhow.tenant_id }` — the spec's "split by HyDE/raw path" latency signal
    (`spec-search.md:691`); tenant attribute for parity with the existing gen_ai metrics
    (cardinality bounded by tenant count, same as `knowhow.tenant_id` on
    `gen_ai.client.operation.duration`).
  - `search_query_outcome_total` counter, attributes `{ outcome: "ok" | "zero_results" |
    "low_score", knowhow.tenant_id }` — first-page queries only. Rerank fallback and HyDE
    fallback rates come from this callback's fields plus the already-shipped
    `search_rerank_total{outcome}` — no duplicate instruments.
  - Query text **never** enters metric attributes (the spec-llm-observability warning that
    metric attributes are operator-visible and not tenant-isolated,
    `spec-llm-observability.md:388-395`).
- `SEARCH_LOW_SCORE_FLOOR` parsed in `apps/server/src/config/search.config.ts` (the
  established per-module config home) and consumed only in `main.ts`'s callback — `search/`
  stays policy-free about what a "low" score is. Default posture per Open question 3.
- Coverage-signal structured log from the same callback (single emission point, both the
  mcp-server and wiki paths covered automatically because the hook lives on `Search` itself —
  wiki's thin delegation (`packages/wiki/src/app/search.ts:16-19`) and mcp-server's tool both
  funnel through the one instance wired in `main.ts:3022`):
  `console.info("server: search coverage signal", { tenantId, query, resultCount, topScore,
  zeroResult, lowScore })` — query text included per the spec's explicit blessing
  (`spec-search.md:697-698`), mirroring the D3 precedent's console-logging boundary
  (`packages/mcp-server/src/app/search-tool.ts:143-146`).
- Extend the existing `console.info` inference-outcome log in `search-tool.ts`? No — it stays
  as-is; the new callback is the single richer channel and duplicating fields across two logs
  invites drift.

**Tests:** `packages/search/src/app/search.test.ts` (faked-port style already used there):
callback fires exactly once per `execute`; `isFirstPage` correct for cursor continuations;
`resultCount`/`topScore` faithful (including the zero-result case); a throwing callback does
not propagate. `apps/server/src/config/search.config.test.ts` (convention exists —
`reconciliation.config.test.ts`): floor parsing incl. blank-string and invalid-value
fail-fast, mirroring `parse-number.ts`'s existing validators.

**Observability & rollout:** the instruments are the observability. Rollback is trivial and
additive-safe: unset floor disables low-score classification; reverting the `main.ts` wiring
removes metrics/log with zero behavioral impact; no SearchResult shape changes.

**Acceptance:** with `OTEL_EXPORTER_OTLP_ENDPOINT` pointed at a local collector, one search
produces one duration observation and one outcome increment with correct attributes; a
zero-result query produces the coverage-signal log line; golden-set run before/after this
phase is numerically identical (the regression-safety proof that measurement-only held).

## Phase 6 — Doc closure

- `docs/roadmap.md`: mark Workstream 2 landed in the 2026-10-11 entry; update Gap 2's row
  current-state to the shipped spine (and narrow its claims — the three pre-existing outcome
  counters noted above mean "no retrieval OTel metrics" should have read "no query-level
  retrieval metrics"; the closure edit states what now exists: query latency histogram,
  query-outcome counter, HyDE-fallback field, coverage log).
- This plan's Progress table (below) brought current; per `docs/documentation_index.md`'s plan
  retention rule, deleting this file later is the repo owner's manual call once the spec owns
  every decision.
- `tools/golden-set-search-eval.ts` header comment rewritten: the "NOT a CI test" framing
  becomes "a CI-run report (non-gating) and a manual PR artifact", pointing at the amended
  spec section — leaving the stale contradiction in place would teach the next reader to
  distrust both the header and the workflow.

## Security review

- **Query text surfaces:** the coverage log writes query text + tenant to the server log —
  explicitly sanctioned by `spec-search.md:697-698` ("no new PII surface, this is the same
  query text already flowing through `Search`"), and no wider than the HyDE prompt path the
  same text already traverses. Query text never enters OTel attributes (operator-visible,
  not tenant-isolated — `spec-llm-observability.md:388-395`), never enters the CI artifact
  beyond the fixture's own checked-in queries (which are repo content, not tenant data).
- **Tenant isolation:** the callback fires inside `Search.execute`, downstream of RLS-filtered
  retrieval; it carries only the caller's own tenantId and result metadata. No new read path,
  no cross-tenant surface. The eval's CI tenant is freshly provisioned per run
  (`golden-set-search-eval.ts:470-476`) in the throwaway compose database.
- **CI supply chain:** the eval job downloads two pinned ONNX models from the HF hub on cold
  cache — the same first-run behavior every fresh environment already exhibits (harness
  header, `:91-94`), now cache-keyed on the lockfile + model ids so a silent model change
  requires a lockfile or plan change to ride in on. No secrets are introduced; the
  `POSTGRES_*` values are the workflow's existing throwaway credentials.
- **Log-volume abuse:** a pathologically low floor floods the coverage log. Mitigated by the
  default-off posture for low-score (Open question 3's recommendation) and by zero-result
  logging being inherently low-rate on a healthy corpus. If a tenant ever needs silencing,
  that's a floor/config concern, not a code change.

## Compatibility & rollout

- **`SearchDeps` widening is additive-optional** — the same non-breaking shape `onRerankOutcome`
  itself took when it shipped; every existing constructor call site (main.ts, the harness,
  tests) compiles unchanged.
- **Fixture schema changes are additive-optional fields** (`category`, `grades`); the default
  fixture and `pnpm run eval:golden-set` stay behaviorally identical, so in-flight PRs pasting
  harness output into descriptions remain comparable.
- **CI:** one new job; the frozen D9 gate chain is untouched (explicitly required by
  `ci.yml`'s own header comment). Graduation to gating is a later, deliberate flip
  (`--gate` + baseline), criterion recorded in Phase 1's spec amendment.
- **Production:** no ranking, pagination, or wire behavior changes anywhere in this plan. The
  only production-visible additions are metrics, one log line family, and one config knob
  (default inert).
- **Coordination point for W1/W3:** Workstream 1's embedder-swap PRD consumes this spine as
  its before/after instrument, and its dimension migration should ride the same
  re-embedding-window coordination the roadmap already mandates with W3
  (`docs/roadmap.md` "Sequencing", last paragraph). This plan lands nothing that pins
  dimensions, weights, or model ids into the eval contract beyond recording them in the JSON
  artifact's environment block.

## Progress

| Phase | Status |
|---|---|
| 1 — spec-search.md Success metrics amendment | Landed 2026-10-11 (this workflow) |
| 2 — retrieval-metrics + harness (recall@k, NDCG, JSON, gate) | Landed 2026-10-11 (this workflow) |
| 3 — real-content corpus + 100+ labeled queries | Landed 2026-10-11 (this workflow) |
| 4 — CI retrieval-eval job (non-gating) | Landed 2026-10-11 (this workflow) |
| 5 — coverage signal + retrieval OTel instruments | Landed 2026-10-11 (this workflow) |
| 6 — doc closure | Landed 2026-10-11 (this workflow) |

**Conformance-review amendments (2026-10-11, same day).** An independent conformance review of
this landing found four medium/high issues, all fixed in this tree: (1) the checked-in corpus
fixture was stale — Phase 1's spec-search rewrite and Phase 6's roadmap edit landed after it
was generated — so it was regenerated on the shipped tree (87 → 79 documents: the growth
pushed the large-spec tier, including all of `spec-licensing-billing-integration.md`, out of
the generator's 350k-char budget) and its queries re-adjudicated against the new corpus: the
11 roadmap-labeling queries were re-verified against the changed roadmap text (all confirmed,
no label changes), and the 7 queries whose labels all pointed into the dropped
licensing-billing sections were replaced 1:1 by category with queries drafted from the two
newly budget-included docs (`spec-self-hosted`, `tenant-guides/webhook-connector`) —
adjudication record: 121 inspected / 19 labels changed; (2) the Phase 3
labeling-adjudication record is now implemented — the queries fixture carries an
`adjudication` record that the harness copies into the `--json` artifact's environment record
as `labelingAdjudication` (the plan's "its JSON artifact records the labeling adjudication"),
and Phase 3's "every label resolves" assertion now exists as
`tools/golden-set-fixture.test.mjs`; (3) the Phase 2 environment contract's "reranker model"
and "fixture name" fields are now always recorded (`rerankerModel` off the wired Reranker
port; `corpusPath`/`queriesPath` present even on no-flag runs, defaulting to
`tools/fixtures/golden-set.json`); (4) the out-of-scope, behavior-neutral typecheck fix in
`packages/code-analysis` is disclosed (see Scope). A full harness run on the regenerated
corpus completed and its JSON artifact records the adjudication (aggregates moved
p@10 0.0512→0.0554, MRR 0.3967→0.4415, recall@10 0.3636→0.4105, NDCG@10 0.3380→0.3842 versus
`reports/eval-golden-set-corpus-full.json` — the pre-regeneration run, a local-only artifact since
deleted).

The gating flip (`--gate` + the checked-in baseline) remains a deliberate future decision per
spec-search.md's Success metrics graduation criterion — the mechanism ships, the flip has not
happened.

## Sequencing notes

- Phases 2–3 are strictly ordered (labeling needs the metrics); Phase 5 is independent of
  2–4 and can proceed in parallel after Phase 1 if staffing allows — it touches production
  wiring, not eval tooling, and its own acceptance is a numerical no-op on the (old) fixture.
- Phase 4 must follow 3 (nothing to run otherwise); its cold-cache verification should happen
  before Phase 6 closes the workstream.
- The first consumer of the graduated spine is Workstream 3 (hybrid retrieval): its PRD's
  before/after evidence obligation should cite the JSON artifacts by run, per stratum —
  symbol-like recall@10 is the number W3 exists to move.
