# Search — Technical PRD

Note: citations of `plan-workstream-*` below name delivery plans that were removed from `docs/plans/` (commit 82fb286); their content is mirrored in this document and in the specs (the former `the former roadmap` was removed 2026-10-17; its last text is `git show 63216c2:knowhow/docs/roadmap.md`).

**Status: decided.** This spec defines `search/`, the query subsystem of knowhow: the module
that turns an agent's or human's query into scored, context-annotated, paginated results drawn
from the artifacts `indexing/` builds. It implements *within* boundaries other specs have
already fixed — it does not re-decide them:

- `spec-modules.md` fixes `search/`'s position and dependencies (on `embedding/`,
  `enrichment/`, and a read port `indexing/` exposes — never indexing's tables).
- `spec-mcp-server.md` fixes the three use-case signatures `search/app` must expose
  (`Search`/`GetRef`/`GetRelated`) and the `QueryContext` shape they accept.
- `spec-fact-context.md` fixes the retrieval requirements: which context axes are hard
  filters, which are ranking signals, and the rule that every result carries its context
  fields. Its Non-goals assign the scoring *algorithm* to this spec.
- `spec-tenancy.md` fixes that `tenant_id` is server-injected, carried opaquely through
  `query_context`, and enforced inside `indexing/` — `search/` never resolves a tenant to a
  connection and does **not** depend on `tenancy/`.
- `spec-wiki.md` (accepted) proposes five list-oriented inventory use cases whose concrete
  signatures it defers to this spec.

What this spec newly decides: the internal architecture pattern, the concrete signature of
indexing's read port (resolving `spec-modules.md`'s named open decision), the ranking model,
the query-planning/HyDE policy, cursor-based pagination, and the failure/degradation rules.

**Amended 2026-08-09** (Decisions D2/D3, `docs/plans/plan-context-intelligence.md`): "Ranking
model" gains a sixth multiplier, `W_components`; "Query planning" gains query-context inference
(components + a past-only `historical` temporal marker, folded into the existing planned-path
LLM call); "Pagination"'s cursor payload gains the resolved widening, cursor-carried; "Success
metrics" gains the inference-fallback/-widened watch signals. An erratum note also records that
the shipped `noDecayApplies` inverted this spec's own (unchanged) staleness rule — a code defect
fixed in WP2, not a spec revision.

**Amended 2026-12-23** (`spec-agent-notes.md`, `docs/plans/plan-agent-notes.md` (removed; see git history) Phase 0): "Ranking
model" gains a `note:` scope kind in `W_scope` with two optional weights (`noteSameRepo`,
`noteOther`); "Use-case contracts" gains the `unverified`/`origin` result fields for `agent-notes`
hits (`Search`, `GetRef`, related); the observability list gains
`search_results_returned_total{source}` (R28). Decision-log row 19.

**Amended 2026-08-17** (`docs/plans/plan-axi-mcp-adaptation.md` Phase 1, implementing `spec-axi.md`
R4.1): "Use-case contracts"' `Search` signature gains an additive `hasMore` field on its return
shape, sourced from the overfetch-margin comparison `Search.execute` already computes to decide
`nextCursor` — no new query, no new `indexing/` capability. See "Use-case contracts" below;
`spec-mcp-server.md` carries the corresponding wire-level `has_more` amendment.

**Amended 2026-10-12** (`plan-workstream-3` Phase 1, hybrid lexical + vector
retrieval): hybrid fusion is now specified as a *shipped*, adapter-internal behavior of
`indexing/`'s `IndexQuery` implementation, behind `INDEXING_HYBRID_RETRIEVAL` (default off) — the
port contract (monotone `baseScore`) is unchanged and `search/` gains no fusion logic. Under
fusion `baseScore` is an opaque normalized rank-fusion value, not a cosine similarity;
`SEARCH_LOW_SCORE_FLOOR` must be recalibrated when hybrid is enabled ("Success metrics"); and
"Degradation" gains a lexical-arm row. Decision 15 and "Lexical fusion availability" carry
matching dated notes.

**Amended 2026-10-15** (`plan-workstream-5` Phase 2, O2 decided per the plan's
recommendation): pipeline stage 3 is *approximate* when `indexing/` serves the dense arm from the
HNSW index (opt-in, `INDEXING_HNSW_EF_SEARCH` / iterative scan), with a recall floor, and may
return fewer than the requested overfetch. The `IndexQuery` port contract is unchanged; `search/`
gains no logic. See "The `Search` pipeline", stage 3.

**Amended 2026-10-15** (`plan-workstream-6` Phase 1, adaptive query routing and
multi-query expansion, **built and opt-in; both switches default off; the live Phase 4/7 measurement runs are not run, D9 decided 2026-10-17, runs pending**): "Query planning"
gains a deterministic route classification (`lookup`/`standard`/`complex`) behind
`SEARCH_ADAPTIVE_ROUTING`; stage 3 gains a reduced-overfetch lookup route and N-arm retrieval with
max-score fusion behind `SEARCH_MULTI_QUERY`; "Pagination" gains an optional trailing cursor
extension section; "Degradation", "Non-functional requirements" and the decision log carry matching
notes. The statistical protocol and power table that fix the go bars are in "Success metrics"
(see "Workstream 6 evaluation protocol" below the decision log).

## Problem

The system has a fixed consumer contract (three MCP-facing use cases, plus a draft wiki
surface) and a fixed producer schema (the layered artifacts of `spec-indexing.md`), but
nothing in between: no decision on how a query becomes a result list, where scoring lives,
what `search/` asks `indexing/` for, or how pagination stays consistent when the query
embedding itself is produced by a non-deterministic LLM step (HyDE). Left unspeced, the two
likely failure modes are (a) `search/` degenerating into a pass-through facade with the
ranking logic migrating into `indexing/`'s SQL — putting search's business rules in another
module's adapter, unownable and untestable by the module responsible for them — or (b)
`search/` reaching into indexing's tables for "just one join," the exact red flag
(`docs/rules/architecture.md`, rule 11) the module split exists to prevent.

## Architecture pattern selection

`docs/rules/architecture.md` mandates the hexagonal frame (domain → app → adapters, ports
owned by the domain). The open question is the pattern *inside* that frame. Candidates
considered, following the convention `spec-connectors.md` (microkernel) and `spec-wiki.md`
(ports-and-adapters + strategy) established:

| Pattern | Verdict | Why |
|---|---|---|
| **Two-stage retrieve-then-re-rank** (candidate generation → re-ranking) | **Chosen — the load-bearing structure** | The canonical IR architecture, and it maps exactly onto the ownership split the specs already require: `indexing/`'s read port generates candidates (vector/lexical similarity + hard filters — the part that must run next to the data), and `search/domain` re-ranks them with the fact-context signals (the part `spec-fact-context.md` says this spec owns). It also gives `spec-indexing.md`'s post-MVP cross-encoder re-ranking a slot to drop into later: one more re-rank stage, no restructuring. |
| **Pipes and filters** (query pipeline) | **Chosen — the internal shape** | `Search` is a linear flow of independently testable stages (plan → embed → retrieve → rank → paginate), several of which are optional or degradable (HyDE). Stages are composed functions over plain values, not a framework — no stage registry, no dynamic pipeline assembly; that would be ceremony `architecture.md` tells us to skip. |
| **Strategy** (query planning) | **Chosen — narrowly** | Exactly one genuine axis of variation exists at query time: how the query text becomes a vector (raw embedding vs. HyDE rewrite, with mandatory fallback from the second to the first). Two real strategies plus a selection rule is the minimum honest use of the pattern. Ranking is deliberately **not** a strategy in v1 — there is one ranking policy with configurable weights, and a pluggable-ranker abstraction with a single implementation is the "port/adapter pair for something with exactly one implementation" `architecture.md` warns against. |
| CQRS | Rejected as an internal pattern — already realized at system level. `indexing/` is the write side, `search/` is the read side; re-applying CQRS *inside* a module that has no commands at all adds vocabulary, not structure. |
| Facade | Rejected. `mcp-server/` is the facade (thin adapter, no logic). `search/` owns real business rules — the ranking policy, the HyDE decision, pagination semantics — and a facade framing invites exactly the logic-leaks-downward failure mode in the Problem statement. |
| Microkernel / plugin | Rejected. Right for `connectors/` (open-ended set of sources, each independently authored); wrong here — there is no plugin axis. Rankers, rewriters, and retrievers are not independently shipped extensions; they're stages of one pipeline. |
| Chain of responsibility | Rejected. The HyDE→raw fallback is a single guarded fallback, not a chain of handlers each deciding whether to pass along. A chain implies open-ended handler sets; there are two. |

**Summary:** a hexagonal module whose `Search` use case is a two-stage retrieve-then-re-rank
pipeline (pipes-and-filters internally), with Strategy applied only to query planning.

## Position and directory shape

```
search/
  domain/     Query, QueryPlan, CandidateHit, ScoredResult, Cursor value objects;
              RankingPolicy (pure scoring logic — the heart of the module);
              QueryPlanner (embed-strategy selection + fallback rule);
              no driven ports of its own — every dependency below is another
              module's public port, consumed across the module boundary
  app/        use cases implementing the two exposed ports:
                Query port:     Search, GetRef, GetRelated     (consumed by mcp-server/ and wiki/)
                Inventory port: ListDocuments, ListEntities,   (consumed by wiki/'s
                                ListSummaries, ListCommunities,  ReconcileStructure)
                                ListLinks
  adapters/   none — deliberately empty in v1 (see below)
```

`search/` owns **no infrastructure**: no tables, no schema, no HTTP surface, no vendor SDK.
Its dependencies, all injected at the composition root (`spec-modules.md`, "Composition
root"):

- `embedding/`'s `Embedder` — query embedding.
- `enrichment/`'s `QueryRewriter` — the query-side arm of enrichment's per-consumer port
  split (`spec-modules.md`, 2026-07-23 amendment): `hypotheticalAnswer` (Layer 5/HyDE), called
  with the request's already-resolved `queryContext.tenantId` (`spec-llm-observability.md`'s
  required amendment, for LLM usage attribution only). `search/` never sees the ingest-side
  `Enricher` arm, and never touches `llm-provider/` directly; the `ChatModel` dependency is
  `enrichment/`'s, not ours.
- `indexing/`'s **`IndexQuery` read port** — the only path to indexed data. Concrete
  contract fixed below.
- `reranking/`'s `Reranker` — the local cross-encoder used by stage 4.5 (Rerank), added
  2026-08-13 (`docs/plans/plan-cross-encoder-reranking.md`). A leaf module (no dependencies
  of its own, mirroring `embedding/`'s position); `search/` is its only consumer
  (`tools/module-graph.json`: `"reranking": []`, `"search": [..., "reranking"]`).

Per architecture rule 14, `search/` exposes two narrow ports, one per real consumer
relationship — `Query` (agent-shaped retrieval: `mcp-server/`, and `wiki/`'s search box and
page rendering) and `Inventory` (bulk enumeration: `wiki/`'s structure reconciliation) —
rather than one god-interface. `mcp-server/` depends only on `Query`; a future consumer
needing enumeration depends only on `Inventory`.

Configuration (architecture rule 13 — own namespace, e.g. `SEARCH_*`): ranking weights,
HyDE enablement + selection heuristic parameters, overfetch factor, per-stage timeouts.
Nothing here is shared with another module's config block.

## The `Search` pipeline

```
query text + QueryContext + opts
  │
  ├─ 1. Plan        QueryPlanner classifies the query (keyword-like vs. conversational,
  │                 question-shaped or not) and picks the embed strategy. Pure, no I/O.
  ├─ 2. Embed       chosen strategy runs:
  │                   raw:  Embedder.embed(query)
  │                   hyde: QueryRewriter.hypotheticalAnswer(query, queryContext.tenantId) →
  │                         Embedder.embed(hypothetical) — tenantId threaded through per
  │                         spec-llm-observability.md's required amendment, for LLM usage
  │                         attribution only (never changes retrieval behavior)
  │                         on failure/empty/timeout → fall back to raw (normative — see
  │                         Degradation). The resulting vector is recorded in the plan.
  ├─ 3. Retrieve    IndexQuery.searchCandidates(...) — hard filters applied inside
  │                 indexing/, base relevance scored there (vector similarity, optionally
  │                 fused with lexical FTS via RRF — indexing's internals, opaque to us).
  │                 Overfetch: ask for limit × overfetch_factor candidates (draft default
  │                 factor 5, floor 50, cap 500) so re-ranking has room to reorder.
  │                 **Approximate under an index plan (amended 2026-10-15):** today the dense
  │                 arm is a seq-scan plan and effectively exact. When indexing/ serves it
  │                 from HNSW (opt-in), the candidate set is approximate. Acceptance floor,
  │                 measured by Phase 4 of plan-workstream-5 before any default flips:
  │                 ANN recall@overfetch >= 0.95 vs exact, and golden-set NDCG@10 / MRR
  │                 regression < .01. Short return: indexing/ may return fewer than the
  │                 overfetch (filters apply after ANN); this is not an error. search/
  │                 ranks what it gets and never retries or widens; `has_more` and
  │                 pagination derive from the rows actually returned. Starvation is
  │                 surfaced by indexing's `indexing_dense_arm_short_total`, not by search.
  │                 **N-arm retrieval (built 2026-10-15, `SEARCH_MULTI_QUERY` > 0, page 1
  │                 only plans it):** one `searchCandidates` call per arm (original-or-HyDE vector
  │                 plus each rewrite's vector), every arm passing the ORIGINAL query text as
  │                 `queryText`, in waves of `ARM_CONCURRENCY` (2), each arm its own tenant-scoped
  │                 transaction (rule 9). `fuseCandidateArms` unions by `ref` keeping the highest
  │                 `baseScore`, sorts by `baseScore` desc with `ref` asc as tie-break and keeps
  │                 the top `overfetchLimit`, so the pool never exceeds the single-arm bound.
  │                 Max-score, not RRF: `baseScore` stays a cosine on the scale `RankingPolicy`,
  │                 the cursor's `after.score` and the rerank blend assume. Per-arm win counts
  │                 are carried as internal-only `plan.armWins` (ties on a ref's score go to the lower arm index; ties across refs fall to `ref asc` above) (a diagnostic: the primary HyDE
  │                 answer-vector and paraphrased questions are not identically distributed).
  │                 Determinism holds for the exact statement only; under the opt-in ANN
  │                 statement with `hnsw.iterative_scan = relaxed_order` ties are not stable
  │                 across executions, so page-2 pool equality is not assumed there.
  ├─ 4. Rank        RankingPolicy scores every candidate: final_score = base_score ×
  │                 context multipliers (below). Pure domain logic, no I/O. Total order:
  │                 final_score desc, ref asc as tiebreak — deterministic given a vector.
  ├─ 4.5 Rerank     one batched Reranker.scorePairs(query, texts) call over the top
  │                 SEARCH_RERANK_TOP_N ranked candidates, blending the cross-encoder
  │                 score onto final_score as a seventh, demote-only multiplier and
  │                 re-sorting the whole candidate array; runs on every page, default-on
  │                 via SEARCH_RERANK_ENABLED (any failure/timeout/cap-exceeded falls back
  │                 to the unreranked order — see Degradation).
  ├─ 5. Relate      only if include_related: one batched
  │                 IndexQuery.relatedEntitiesFor(topRefs) call (batched precisely because
  │                 port calls are remote-like — rule 12; never N per-hit calls).
  └─ 6. Assemble    top `limit` results with fact-context fields attached (required in all
                    cases — spec-fact-context.md), plus next_cursor if more remain.
```

Stages 1, 4, and 6 are pure functions — the majority of the module's logic and the majority
of its unit tests. Stages 2, 3, 4.5, 5 are the only port calls (stage 4.5's blending itself
is a pure function, `rerank-blend.ts`, applied to the `scorePairs` port call's result).

### Query planning (the Strategy)

- **HyDE applies to conversational/broad queries; never to exact-lookup queries.** MVP
  selection heuristic is deterministic and costs no LLM call: a query containing code-like
  tokens (identifier punctuation such as `::`, `()`, `.` between CamelCase/snake_case
  segments, path separators) embeds raw; otherwise HyDE is eligible. This heuristic is a
  draft — see Open decisions — but the *rule* (symbol-like ⇒ raw) is normative, from
  `spec-indexing.md` Layer 5's "When to apply."
- **Question-shaped classification** feeds the ranking policy's `question` rule (below).
  MVP: interrogative lead word or trailing `?`. Draft heuristic, same caveat.
- The plan (strategy chosen, fallback taken or not) is carried on the result metadata for
  observability, and the *vector* is carried in the cursor so pagination never re-plans.
- **The rule is normative; the mechanism is swappable.** `QueryPlanner` delegates both
  classifications to a `QueryClassifier` interface (`search/domain`-internal — not a
  cross-module port, since today it has exactly one real caller and one real implementation,
  but architecture.md's own extensibility test — "could this be swapped later without a
  rewrite?" — says yes, so the seam is drawn now rather than left as a hardcoded `if`). The
  shipped v1 implementation, `RuleBasedClassifier`, is the deterministic rules above, wired at
  the composition root. See Open decisions for what would justify a second implementation.

**Route classification — added 2026-10-15 (`plan-workstream-6` D2/D3, built, default off).**
`QueryClassification` gains an optional `route: "lookup" | "standard" | "complex"` (absent reads as
`standard`, so existing classifiers and test fakes are unchanged). Deterministic, no LLM call:
**lookup** = not symbol-like, not question-shaped, at most 4 whitespace tokens, no multi-hop marker;
**complex** = at least 12 tokens, or a multi-hop marker (`and`/`versus`/`vs`/`compared`/`between`/
`relationship`/`impact of`), or more than one `?`; everything else **standard**. Thresholds and the
marker list are exported named constants and are judgment, not normative. The normative rule is
unchanged and restated: **routing never chooses HyDE for a symbol-like query**, and a learned
classifier remains the documented future implementation of the same seam. `route` is consulted only
when `SEARCH_ADAPTIVE_ROUTING` is on (default off); `standard` and `complex` then take today's
pipeline unchanged.

- **Lookup route:** raw embed (no `hypotheticalAnswer` call; `hydeFallback` stays `false`), reduced
  overfetch per field `min(configured, constant)` (factor 2, floor 20, cap unchanged), reranking
  unchanged. **Limitation, accepted pending measurement:** reachable pagination depth shrinks to
  `max(20, 2 x limit)` candidates (about 2 pages at `limit` 10 instead of about 5).
- **Query-context inference is knowingly forgone on the lookup route.** The skipped planned-path
  call is the one that carries `inferredContext`, so with routing on a lookup query is forced
  `inferenceOutcome: "nothing"` whatever `SEARCH_INFER_CONTEXT` says (lookup queries are the least
  likely to carry components or temporal intent). The measurement phase tests this rather than
  assuming it.
- **Multi-query (`SEARCH_MULTI_QUERY`, integer 0-3 extra rewrites, default 0 = off):** the same
  planned-path call additionally returns up to N paraphrase rewrites (`opts.expand: N`, the
  `infer` precedent; no new port method; rewrites validated and silently dropped when malformed).
  The rewrite-expansion call rides the existing HyDE call; if that pushes HyDE past `HYDE_TIMEOUT_MS`, the documented fallback (not built) is a separate concurrent rewrite call issued only when N > 0. Applies only where a rewriter ran: never to symbol-like/raw queries; with routing off to every
  `hyde`-strategy query, with routing on to `route === "complex"` only. **Hybrid x multi-query is
  unsupported and fails startup** (`INDEXING_HYBRID_RETRIEVAL=true` with `SEARCH_MULTI_QUERY > 0`):
  hybrid `baseScore` is an opaque rank-fusion value that is not comparable across arms.

**Query-context inference — Decision D3, Assumption A6/A8 (added 2026-08-09,
`docs/plans/plan-context-intelligence.md`):** the existing planned-path LLM call (stage 2's HyDE
call, `QueryRewriter.hypotheticalAnswer`) is widened to also infer `components` and an optional
`historical` temporal-intent marker from the query text, in the *same* call and prompt — no
second LLM round-trip. This is a port widening, not a new port method (Assumption A4): the
planned-path result gains an optional `inferredContext { components?: string[], historical?:
true }` alongside the rewrite text. Rule-based fallback (raw-path, symbol-like queries; HyDE
failure/timeout/empty) means no inference, exactly as it already means no HyDE rewrite —
inference failure never fails the query, same posture as every other Degradation-table entry
below.

- **Consumption gate:** `SEARCH_INFER_CONTEXT` (Assumption A6), search's own config namespace,
  default-off on the `=== "true"` convention (`ENRICHMENT_ENABLED`'s pattern) until WP6's
  golden-set/E2E/both-provider check passes, then flipped to the `enabledUnlessLiterallyFalse`
  default-on convention (`RECONCILIATION_ENABLED`'s pattern). Off ⇒ `search/app` requests the
  plain (un-widened) rewrite from the port — no inference tokens spent; this is a `search/`-side
  consumption decision, not an `enrichment/`-side one (architecture rule 13 is not crossed:
  `enrichment/`'s adapter always *can* emit `inferredContext`, `search/` decides whether to ask
  for and use it).
- **Inferred `components` are ranking-context only** — merged into `RankingContext` exactly like
  caller-supplied `components`, used only when the caller supplied none of its own (explicit
  caller values always win).
- **`historical` and the pages-skip-planning interaction (Assumption A8), normative:** stage 1
  (the pure, deterministic symbol-like/question-shaped classification) runs on every request,
  cursor or not — it is cheap and carries no LLM cost. The widened LLM call this decision adds
  lives in stage 2 alongside HyDE, and **stage 2 runs only on cursor-less (page-1) requests** —
  continuation pages already skip stage 2 entirely to reuse the cursor-carried vector
  ("Pagination" below); inference therefore runs only on page 1, structurally, with no separate
  guard needed. `historical`'s effect on the temporal filter is the internal, past-only
  `includePastExpired` widening `spec-fact-context.md`'s "Retrieval requirements" fixes
  normatively (A8 rules 1–4): never sets the caller-facing `include_expired` (past-only — a
  not-yet-effective fact stays invisible to inference no matter what the query says); only
  applies when the caller omitted `include_expired` entirely (any explicit caller value, `true`
  or `false`, disables inference for that request); resolved to a definite boolean and recorded
  on the minted cursor at mint time, so continuation pages reuse the cursor-carried value instead
  of re-inferring — deterministic pagination, no per-page inference cost, and no
  `InvalidCursorError` from a value that would otherwise have to be re-derived identically on
  every page. See "Pagination" below for the cursor payload change this requires.

## Ranking model

`spec-fact-context.md`'s "Retrieval requirements" is the normative requirements list; this
section is the algorithm satisfying it. Division of labor with `indexing/` (resolving the
ambiguity in `spec-indexing.md`'s "Retrieval interplay" wording — `spec-fact-context.md`
wins by that spec's own precedence rule):

- **Inside `IndexQuery` (indexing's adapter, next to the data): hard filters + base
  relevance.** `tenant_id`, sensitivity vs. `access_level`, temporal window vs. `as_of`,
  and supersession are enforced there and only there — a filtered-out row is
  indistinguishable from a nonexistent one by the time results cross the port. Base
  relevance (`base_score`) is similarity/fusion scoring — mechanical, data-proximate, not
  business policy.
- **Inside `search/domain` (RankingPolicy): every ranking signal.** Scope match, trust
  tier, epistemic status, staleness decay, environment/region — the business policy of
  "what should an agent see first," owned and unit-tested here.

**Normative shape** — multiplicative composition over the port's base score:

```
final_score = base_score × W_scope × W_trust × W_epistemic × W_staleness × W_env_region × W_components
```

Multiplicative because the requirements are expressed as boosts/demotions relative to
relevance, and because it makes the demote-never-exclude property structural: every
multiplier below is > 0, with exactly one deliberate exception (the question rule). Default
weights below are **drafts** — tunable via `search/`'s config, revisit against a golden
query set (see Success metrics); the *orderings* within each signal are normative, the
numbers are not.

| Signal | Normative ordering (spec-fact-context.md) | Draft defaults |
|---|---|---|
| `W_scope`, caller passed `scopes` | exact project match > group match > `global` > scoped to a *different* project (strong demotion, never exclusion) | 1.0 / 0.95 / 0.85 / 0.25 |
| `W_scope`, no `scopes` passed | no filter; `global` and group-scoped rank above narrowly project-scoped | 1.0 / 0.95 / 0.8 |
| `W_scope`, `note:` kind *(added 2026-12-23, `spec-agent-notes.md` D3)* | a note scope equal to one of the caller's `note:` scopes > any other note scope (including `note:_`, and any note when the caller passed no `note:` scope); both stay below the `global` and exact-project weights, so notes never outrank project documents on scope alone | `noteSameRepo` / `noteOther`, optional config weights with defaults (numbers are a build-time tuning call on the golden set) |
| `W_trust` | tier 1 > tier 2 > tier 3 | 1.0 / 0.9 / 0.75 |
| `W_epistemic` | `stated`/`decided` full weight > `proposed` > `opinion`; `question` never ranked as an answer-bearing fact | 1.0 / 1.0 / 0.8 / 0.7 / see below |
| `W_staleness` | decay on `asserted_at` age **only when the fact has no explicit effective window**; steeper decay for lower trust tiers | `exp(−λ_tier × age_days)`, λ₁ < λ₂ < λ₃ (drafts: half-lives ~720/360/180 days) |
| `W_env_region` | match or `NULL` above mismatch — demote, never exclude (extraction of these tags won't be perfect) | 1.0 / 0.6 |
| `W_components` *(added 2026-08-09, Decision D2)* | overlap between the candidate's `components` and the caller's/inferred `components` → boost; caller/inference supplied any `components` and the candidate's don't overlap → demote; either side empty → neutral (`spec-fact-context.md` axis 11) | 1.0 / 0.7 / 1.0 (Assumption A5) |

**`note:` scope kind in `scopeWeight` (amended 2026-12-23, `spec-agent-notes.md` D3).** Before this
amendment `scopeWeight` matched only `project:`, `group:` and `global`; a `repo:` or other unknown tag
fell to the "different project" weight (0.25). It now knows `note:<slug>` (and `note:_`), written only by
the `agent-notes` source as a single-entry scope (`spec-fact-context.md` axis 1). Rules:
(1) **caller `note:` scopes are split off first**, before the existing logic, so passing
`query_context.scopes = ["note:<slug>"]` (the CLI's `--repo`) never sends non-note project or group
documents to the 0.25 demotion; if nothing else remains in the caller list, non-note documents take
the existing **no-caller-scope** branch; a mixed list such as `["note:x","project:y"]` applies each
kind to its own documents; (2) a note fact whose scope equals one of the caller's `note:` scopes gets
`weights.scope.noteSameRepo`; (3) any other note fact gets `weights.scope.noteOther`, and so does every
note when the **no-caller-scope branch** applies (a note must not fall through to
`scopeNoFilter.project`); (4) both weights are **optional** fields of `RankingWeights` with defaults, so
existing fixtures compile, both default below `global` and exact-project, and `noteSameRepo` is above
`noteOther`. Accepted and documented: a note can still outrank a document from a non-matching project,
bounded by the tier-3 multiplier. `project:`/`group:`/`global` behaviour is unchanged.

**`W_components` detail (Decision D2, Assumption A5):** overlap → `1.0`; the candidate *has*
`components` but none overlap with a caller-or-inferred `components` list that was actually
supplied → `0.7` (draft, tunable); either side empty (candidate has no `components`, or the
caller/inference supplied none) → `1.0`, neutral — the same "empty-on-either-side is neutral"
rule `W_env_region` already follows for its own free-form tags. Orderings normative per
`spec-fact-context.md` axis 11; the `0.7` number is a draft default, tuned the same way every
other weight in this table is (golden query set, see Success metrics). `components` never
reaches SQL — the overlap test runs here, in `RankingPolicy`, over `IndexQuery`'s already
hard-filtered, pre-LIMIT candidate window (`spec-fact-context.md` axis 11's no-index decision).

**Erratum note (2026-08-09) — `W_staleness` gate was inverted in the shipped code, not the
spec.** This table's rule has always been "decay applies **only when the fact has no explicit
effective window**" — the shipped `noDecayApplies` in `search/domain/ranking-policy.ts` inverted
that gate, returning *no decay* when both bounds are null and applying decay when a window
exists. Consequence: an undated seasonal fact (e.g. a Christmas-promotion chunk with no
`effective_from`/`effective_until`) ranked as fully current in July. This was a code defect
against an unchanged spec — the semantics recorded in this table and in `spec-fact-context.md`
axis 10 never changed — fixed in `docs/plans/plan-context-intelligence.md` WP2, which also adds
the golden-set harness this section's Success metrics formalize below. No action needed by any
implementer of D1/D2/D3; noted here only so the defect and its fix are traceable from the spec
that was always right.

**The question rule:** a candidate whose `epistemic_status` is `question` gets
`W_epistemic = 0` — structurally unrankable as an answer — *unless* the query plan
classified the query itself as question-shaped-seeking-questions (an agent asking "what
open questions exist about X"), in which case it ranks at 0.8. This is the single permitted
zero multiplier; every other signal demotes only.

**Candidates without fact-context rows** (summaries now, behind `SEARCH_INCLUDE_SUMMARIES`;
communities once their arm exists, blocked on O1 — `spec-multi-altitude-retrieval.md`): all
multipliers neutral (1.0). Their sensitivity is already hard-filtered inside `indexing/` via the
max-member-sensitivity rule (`spec-indexing.md`, "Retrieval interplay") — nothing for the ranking
layer to add. **Amended 2026-10-14:** a summary with a missing `sensitivity` metadata key is
`confidential` (fail closed; formerly `internal`). Aggregates carry no temporal/supersession data, so
one built from since-superseded facts can outrank the current fact (risk R1 of that spec; detector
is the eval's temporal stratum).

**Overfetch caveat, accepted:** re-ranking can only promote within the candidate window
(limit × factor). A heavily demoted-but-relevant hit beyond the window is lost — the
standard two-stage retrieval trade-off; the factor is config, and the golden-set evaluation
is where the right value gets found.

## `IndexQuery` — indexing's read port, concrete contract

This resolves `spec-modules.md`'s open decision ("`search/`'s read port shape") in favor of
**several narrow methods, not one generic call** — mirroring rule 14's several-narrow-ports
guidance one level down, and keeping each method independently evolvable. The port
*definition* is owned by `indexing/domain` (it's indexing's exported surface — architecture
rule 3 from indexing's side of the boundary); its *shape* is fixed here, by its consumer's
spec, per `spec-modules.md`'s assignment. Plain DTOs only (rule 10); every method's request
object carries `tenantId` explicitly (a named-DTO field → lowercase `d`, `spec-tenancy.md` naming
convention) and the adapter applies `spec-tenancy.md`'s resolve-then-acquire sequence internally.

```typescript
// Owned by indexing/domain; consumed by search/app. All refs are {type, id} pairs —
// the prefixed-string rendering ("chunk:<uuid>") is mcp-server's presentation concern.

interface IndexQuery {
  // Stage 3. Hard filters (sensitivity/temporal/supersession/tenant) applied inside;
  // base_score is indexing's similarity/fusion score (internally may RRF-fuse vector +
  // FTS — opaque here, contract is only: monotone, higher = more relevant).
  // Returns candidates WITH fact-context fields so search can rank (factContext is null
  // for summary/community candidates, which have no per-fact row).
  searchCandidates(req: {
    tenantId: string
    vector: number[]
    queryText: string                    // for the lexical arm, if indexing fuses one
    sourceTypes: ('chunk'|'proposition'|'summary'|'community')[]
    accessLevel: 'public'|'internal'|'restricted'|'confidential'
    asOf: string                          // ISO; default "now" resolved by caller
    includeSuperseded: boolean
    includeExpired: boolean
    limit: number                         // the overfetched candidate budget
  }): Promise<CandidateHit[]>
  // CandidateHit: { ref: {type, id}, content: string, baseScore: number,
  //                 factContext: FactContext | null, summary: string | null,
  //                 matchedExcerpt: string | null, conflictFlag: ConflictFlag | null }
  // conflictFlag — spec-reconciliation.md decision 6: populated from a fact_conflicts row
  //   joined by indexing/'s adapter (status = 'active', disposition = 'unresolved'), null the
  //   common case. An annotation, not a ranking signal — RankingPolicy never reads it; it
  //   rides along as data for the caller to render. No new round-trip (single indexed FK join
  //   inside this same query, same shape as the fact_supersessions hard filter below).
  // summary — Layer 1's already-computed one-sentence chunk summary
  //   (chunks.metadata.summary, spec-indexing.md "Layer 1"), passed through verbatim for
  //   display; null for candidate types Layer 1 doesn't cover. Free — no new computation,
  //   just exposing an existing field.
  // matchedExcerpt — best-effort short excerpt from `content` nearest the query, for
  //   scanability; null when not computed. Low-stakes at chunk/proposition granularity
  //   (content is already short), but load-bearing once summary/community candidates land
  //   post-v1 (Phasing) — those aggregate many members, and a reader needs to know *which
  //   part* actually matched, not just that the aggregate did.

  // GetRef. Same hard filters; a row that fails them returns null, indistinguishable
  // from absent (the NOT_FOUND conflation is thereby enforced at the data owner).
  getDetail(req: {
    tenantId: string
    ref: { type: 'document'|'chunk'|'proposition', id: string }
    accessLevel: string, asOf: string
    includeSuperseded: boolean, includeExpired: boolean
  }): Promise<DocumentDetail | ChunkDetail | PropositionDetail | null>

  // GetRelated, step 1 — resolution. Returns every match within the tenant; 0, 1, or
  // several (bare name ambiguous across entities.type). Search maps >1 to
  // AMBIGUOUS_REFERENCE — the port doesn't guess and neither do we.
  resolveEntity(req: {
    tenantId: string
    selector: { id: string } | { name: string, type?: string }
  }): Promise<{ id: string, name: string, type: string }[]>

  // GetRelated, step 2 — traversal. Depth 1 = relational entities/links lookup;
  // depth > 1 = GraphStore.traverse inside indexing. Same shape either way, same
  // relFilter semantics at every depth (spec-mcp-server.md fixes this equivalence).
  neighbors(req: {
    tenantId: string
    entityID: string, depth: number, relFilter?: string[]
    accessLevel: string, asOf: string
    includeSuperseded: boolean, includeExpired: boolean
  }): Promise<RelatedEdge[]>
  // RelatedEdge: { entity: {id, name, type}, rel: string, weight: number,
  //                pathDepth: number, factContext: FactContext | null }
  //                (factContext from the links row's fact_context, when present —
  //                 link-derived edges are claims; entities themselves are referents)

  // Stage 5 — one batched call for include_related, never N per-hit calls (rule 12).
  relatedEntitiesFor(req: {
    tenantId: string
    refs: { type: 'chunk'|'proposition', id: string }[]
    accessLevel: string
  }): Promise<Record<string /* ref id */, { entity: {id, name, type}, rel: string }[]>>

  // Inventory arm — spec-wiki.md is accepted; its ReconcileStructure is
  // the sole consumer today, via search's Inventory port. Ships in implementation Phase 6
  // (plan-high-level.md) since it has no other consumer yet. Paged, filterable by the
  // same hard-filter fields; no ranking. One method per artifact enumeration:
  listDocuments(req: ListReq): Promise<Page<DocumentSummary>>
  listEntities(req: ListReq): Promise<Page<{ id, name, type }>>
  listSummaries(req: ListReq): Promise<Page<{ id, level, content, chunkIDs }>>
  listCommunities(req: ListReq): Promise<Page<{ id, level, title, content, entityIDs }>>
  listLinks(req: ListReq): Promise<Page<{ id, fromRef, toRef, rel, weight,
                                          factContext: FactContext | null }>>
  // ListReq: { tenantId, accessLevel, asOf, updatedSince?, limit, cursor? }
  //   asOf/updatedSince are fact-context temporal filters on the *current* KB state, NOT
  //   "as-of-rerun-N" selectors: each list* returns a single current enumeration and
  //   aggregates nothing across batch-layer reruns. Cross-rerun history (e.g. the wiki
  //   persistence bar) is the consumer's to accumulate, never this port's.
  // Page<T>: { items: T[], nextCursor?: string }
}
```

This port is `search/`-facing. `reconciliation/` gets its own separate port from
`indexing/` (rule 14 — one port per consumer relationship), not methods added here; the
`ListDocumentRefs` use case `spec-connectors.md` added is likewise separate and untouched.

## Use-case contracts

### `Query` port

**`unverified` / `origin` result fields (amended 2026-12-23, `spec-agent-notes.md` R20d).** Every
`ScoredResult` from `Search`, every `GetRef` detail and every related hit whose document source is in the
configured unverified-source set carries `unverified: true` and `origin: "agent_note"`; other sources omit
both fields (their output is unchanged). The set is injected from config (default `["agent-notes"]`),
not a string literal in `search/domain`. `search/app/synthesize-answer.ts` marks passages from unverified
sources as untrusted data in its prompt. Wire shape and tool wording: `spec-mcp-server.md`.

Signatures verbatim from `spec-mcp-server.md` — reproduced, not re-decided:

```
Search(query: string, queryContext: QueryContext, opts: {includeRelated?, limit?, cursor?})
  -> { results: ScoredResult[], nextCursor?: string, hasMore?: boolean }
GetRef(ref: string, queryContext: QueryContext)
  -> DocumentDetail | ChunkDetail | PropositionDetail | SummaryDetail | NotFound
GetRelated(entityRef: string, entityType: string | undefined, depth: number,
           relFilter: string[] | undefined, queryContext: QueryContext)
  -> RelatedResult | AmbiguousReference | NotFound
```

**`hasMore` (added 2026-08-17, `docs/plans/plan-axi-mcp-adaptation.md` Phase 1, `spec-axi.md`
R4.1) — additive, optional on the DTO type for backward compatibility, but always set by the real
`Search` class.** Sourced from `Search.execute`'s existing overfetch-margin local (`const hasMore
= remaining.length > limit`, Stage 6 "Assemble" — the same comparison that already decides
whether to mint `nextCursor` at all): `remaining` is the ranked/reranked candidate set after
keyset-skipping to the cursor's `after` marker, itself drawn from Stage 3's overfetch
(`computeOverfetchLimit`, `overfetch.ts`) that already pulls more candidates than `limit` so
ranking has room to reorder. `hasMore` is therefore genuinely free — no second query against
`indexing/`'s read port, no new `IndexQuery` capability — it just returns a value `Search` already
computed and previously discarded after using it to decide `nextCursor`. `hasMore`/`nextCursor`
are set together (`hasMore` true iff `nextCursor` is minted) — never a state where one implies
the other's opposite. The optional `?` on the DTO type exists only so a test fake's `SearchResult`
literal isn't forced to set it; the field is never actually omitted by production code.

- `ScoredResult`: `{ ref, content, score /* final_score */, factContext, summary, matchedExcerpt,
  conflictFlag, relatedEntities? }` — matching `knowhow_search`'s output shape field-for-field.
  `summary`, `matchedExcerpt`, and `conflictFlag` are carried straight through from
  `CandidateHit` (see `IndexQuery` above) — `search/domain` does not compute any of the three;
  all are indexing-proximate concerns. `RankingPolicy.rank` builds `ScoredResult` field-by-field
  (never spreads the candidate), so `conflictFlag` is threaded explicitly, not implicitly.
- **`llmEnrichment?: boolean` on `ScoredResult` and the detail DTOs (added 2026-11-25,
  `plan-container-indexing-policy.md` Phase 5; additive, optional).** Carried straight from
  `CandidateHit.llmEnrichment` (`RankingPolicy.rank` threads it explicitly, like `conflictFlag`) and
  never a ranking signal: it is the container indexing policy's stamp (`spec-indexing.md`,
  "Container indexing policy"). `false` means the content must not be sent to an LLM; **absent means
  unknown and every consumer must treat it as `false` (fail closed)**. `mcp-server/` builds its wire
  objects field by field, so the field is not on the MCP wire; wiki's `Search` passes `ScoredResult`
  through, so it does appear on wiki search JSON (the reader may already read that content).
- **`SearchOpts.noQueryRewrite?: boolean` (added 2026-11-25, additive, default false).** Skips every
  query-rewriting LLM call (HyDE, query-context inference, multi-query rewrites) and embeds the raw
  query. For callers whose query is a stored label that may derive from policy-flagged content (wiki
  `GetPage` titles), not a fresh user question.
- **`SynthesizeAnswer` policy exclusion (2026-11-25).** Before building any model input it keeps only
  results with `llmEnrichment === true`. Excluded results stay ordinary search results but never enter
  the prompt, the abstain floors (`minSources`/`minScore` apply to the allowed set) or the citations.
  If nothing is allowed it returns `{status: "abstained", reason: "restricted_sources"}` without
  calling the model and reports outcome `excluded_by_policy`. Metric: `search_answer_synthesis_total
  {outcome}` gains the label value `excluded_by_policy` (`AnswerSynthesisOutcome` union widened; the
  existing `abstained` value keeps meaning insufficient evidence). Existing `AnswerResult` DTO
  shapes are unchanged (`reason` was already a string).
- **`SynthesizeAnswer` reflect options (2026-12-29, `spec-shared-memory.md` "Reflect decisions", `plan-memory-reflect.md` Phase 1).**
  `execute` gains a fourth optional argument `SynthesizeAnswerOptions { purpose?: "answer" | "reflect"; memoryEligible?: boolean;
  scope?: "memory" | "all" }`; absent = the behaviour above, unchanged. Only with `purpose: "reflect"` is a result whose server-set `origin` is in
  `MEMORY_ORIGINS` (`agent_note`, `agent_belief`) eligible when `memoryEligible` is true, alongside `llmEnrichment === true`; the stamp is never
  read differently or written. `scope: "memory"` retrieves memory sources only, selected in the candidate SQL by an INTERNAL source allowlist (`SearchOpts.memorySourcesOnly`, never from a wire shape; amended 2026-12-29, `spec-shared-memory.md` RF-D6) and keeps the memory-origin post-filter as defence in depth. New outcome
  `reflect_disabled` (abstain reason `reflect_disabled`, no model call) when the only candidates are memory sources and consent is off.
  `AnswerOutcome` answered gains optional `containsRestricted` (reflect only), computed through an optional `visibilityLookup` (`HitSourceLookupPort`,
  rows gain additive `visibility`), failing closed. The wiki's call passes no options.
- **v1 `sourceTypes` for `Search` is `['chunk', 'proposition']`** — the default
  (`DEFAULT_SEARCH_SOURCE_TYPES`). **Amended 2026-10-14
  (`spec-multi-altitude-retrieval.md`):** `SearchDeps.sourceTypes` is set by the composition roots
  from `SEARCH_INCLUDE_SUMMARIES` (default off, read at process start, `=== "true"`) through
  `buildSearchSourceTypes`, which lives beside the default in `search/app`; adding `'summary'` is the
  only change. `'community'` waits on O1. The pipeline itself is source-type-agnostic.
- **`GetRef` aggregate support (amended 2026-10-14):** `summary:<uuid>` is routed to a new narrow
  `IndexQuery.getAggregateDetail` (`SummaryDetail | null`; `CommunityDetail` with the community arm,
  blocked on O1) rather than widening `getDetail`'s union. `SummaryDetail` carries content, level and
  member `chunk:` refs, filtered in one tenant-scoped batch query through the caller's hard filters
  and capped silently at 200 (no truncation flag). The new-prefix id is UUID-validated in the codec
  (`InvalidRefError` → `INVALID_ARGUMENT`); absent and filtered are both `null` → `NotFound`.
  `getDetail`/`DetailRefType` stay closed over `doc:`/`chunk:`/`prop:`; aggregates route through the separate `getAggregateDetail` port method.
- `GetRef` maps the port's `null` to `NotFound`. It never distinguishes
  absent-vs-filtered — that property is enforced below the port (see `getDetail`), so
  `search/` *cannot* leak existence even by bug.
- `GetRelated` maps `resolveEntity` results: `0 → NotFound`, `>1` (and no disambiguating
  type) `→ AmbiguousReference{candidates}`, `1 →` `neighbors()` → `RelatedResult`.
- Detail DTOs: `DocumentDetail { ref, title, source, sourceURL, content, updatedAt, conflictFlag }`;
  `ChunkDetail { ref, documentRef, content, factContext, summary, conflictFlag }` (Layer 1's
  summary, same field as `CandidateHit.summary` above); `PropositionDetail { ref, chunkRef,
  documentRef, content, factContext, conflictFlag }` (propositions have no Layer 1 prefix of
  their own, so no `summary`). `conflictFlag: { conflictsWith: { type: 'proposition'|'chunk',
  id: string }, detectedAt: string } | null` on all four (`spec-reconciliation.md` decision 6) —
  `GetRef` passes it through unchanged along with the rest of the detail row (identity
  pass-through, no field-by-field remapping).

### `Inventory` port

`ListDocuments` / `ListEntities` / `ListSummaries` / `ListCommunities` / `ListLinks` —
thin, unranked pass-throughs to the port's inventory arm. **Each takes `(queryContext,
listOpts)`** — the same `QueryContext` as the `Query` port (carrying only the hard-filter
fields), **plus a dedicated `listOpts` argument `{ limit, cursor?, updatedSince? }`**,
mirroring the `Query` port's separate `opts` arg (`Search(query, queryContext, opts)`)
rather than widening `QueryContext` with paging/window fields it does not otherwise carry.
The method maps `queryContext` + `listOpts` onto `IndexQuery`'s inventory-arm `ListReq`
(`{ tenantId, accessLevel, asOf, updatedSince?, limit, cursor? }`) and returns its `Page<T>`
(`{ items, nextCursor? }`) verbatim — the same paging shape the rest of the port uses. Hard
filters still apply — the reconciliation job must not see what a wiki reader couldn't;
`spec-wiki.md`'s tenant fixed `access_level` flows through here identically. No business
logic beyond DTO mapping — deliberately, so this port stayed independent of whether
`spec-wiki.md` (now accepted) shipped at all, and its implementation timing (Phase 6,
`plan-high-level.md`) doesn't reshape `search/`.

`asOf` / `updatedSince` are **fact-context temporal filters on the current KB state**, not
"structure as-of-rerun-N" selectors: the `Inventory` port returns exactly one *current*
enumeration (a single point-in-time list; it aggregates nothing across batch-layer reruns).
Any cross-rerun history — e.g. the wiki persistence bar's trailing window of structural
snapshots — is the **consumer's** responsibility to accumulate (`wiki/`'s `ObserveStructure`
writes it to `wiki.structure_observation`, `spec-wiki.md` / Phase 6), never this port's; the
port has no notion of rerun history.

## Pagination

Requirement inherited from `spec-mcp-server.md`: opaque cursor, no session state. The
non-obvious hazard is HyDE: re-running the pipeline for page 2 would re-generate the
hypothetical answer, produce a different vector, and make pages incoherent.

**Decision: the cursor carries the query vector.** `next_cursor` is an opaque base64
encoding of `{ v: 1, vector: <f32[384] packed>, filterHash, after: { score, ref } }`:

- **`vector`** — pages 2+ skip stages 1–2 entirely: same vector, deterministic total order
  (final_score desc, ref asc), consistent pagination, and no repeated LLM cost per page.
  ~2 KB of cursor is the price; acceptable, and swappable later for a server-side
  short-TTL vector cache behind the same opaque string without any contract change.
- **`after`** — keyset continuation on the deterministic order, not an offset.
- **`filterHash`** — hash of the hard-filter-relevant `QueryContext` fields; a cursor
  replayed with a different context (different `access_level`, `as_of`, flags) is rejected
  as `INVALID_ARGUMENT` rather than silently mixing filter regimes. **Amended 2026-10-14:** the
  hash also covers the effective `sourceTypes` set (sorted, de-duplicated), appended after
  `includePastExpired` and **omitted when the set equals the default** (default-set cursors hash
  byte-identically). It is set on the pre-decode base context, so mint and decode agree. Nothing
  about `sourceTypes` is carried in the cursor payload. Consequence: flipping the switch
  invalidates in-flight page-2 cursors once (`INVALID_ARGUMENT`; retry from page 1).

A malformed or tampered cursor is `INVALID_ARGUMENT`, never a crash and never a fallback to
page 1 (silent restarts corrupt agent loops that iterate cursors).

**Cursor payload gains `includePastExpired` — added 2026-08-09 (Decision D3, Assumption A8.4).**
The cursor payload widens to `{ v: 1, vector, filterHash, after, includePastExpired?: true }` —
the resolved value of the internal past-only temporal widening (`spec-fact-context.md`
"Retrieval requirements"), recorded at mint time on page 1 and reused verbatim on every
continuation page instead of being re-inferred. **Serialized into the hash/payload only when
`true`** (omit-when-false) — mirroring `HardFilterContext`'s own "omit when false" rule for the
same field, so every pre-2026-08-09 cursor and all traffic that never triggers the widening
hashes and decodes byte-identically to before this change. **Absent-field compatibility rule:**
a cursor minted before this field existed has no `includePastExpired` key at all; decoding it
means "no widening" — today's exact behavior — so every in-flight (pre-deploy) cursor continues
to work unmodified across the deploy that ships D3. This field's trust level is bounded by the
wire's own `include_expired: true`, already caller-settable and strictly wider — the cursor
being checksummed-but-unauthenticated (Degradation/Pagination framing above: "not a security
signature") grants a tampering caller nothing they couldn't already request directly on the
wire.

This also resolves `spec-mcp-server.md`'s remaining open decision on cursor encoding
("must be opaque and must not require session state" — satisfied; the earlier sketch of
"base64 of last score + ref" was incomplete precisely because it forgot the vector).

**Cursor payload gains `rerankApplied` — added 2026-08-13 (`docs/plans/plan-cross-encoder-
reranking.md` Phase 3).** Stage 4.5 (Rerank) can independently succeed or fall back on every
page (it's a port call, per architecture rule 12), but `after.score` was minted in whichever
scale that page's outcome actually produced — reranked and unreranked scores are not
comparable. A continuation page whose cursor was minted with reranking applied but which
itself falls back is rejected (`INVALID_ARGUMENT`) rather than silently comparing across
scales. The reverse direction never needs rejecting: when the cursor was minted with reranking
*not* applied, the page deterministically skips the port call outright (`forceSkip`) instead of
attempting it and possibly landing on a different scale — costing only ranking quality on that
one page, never a scale mismatch. This forced skip records a distinct `"skipped"` outcome
(`search_rerank_total{outcome="skipped"}`, `plan.rerank = { applied: false, fallback: false }`)
rather than `"fallback"` — no degradation occurred, since the port was never even called; see
`RerankOutcome`'s doc comment in `search/app/dtos.ts`.

**`SEARCH_RERANK_ENABLED=false` does not interrupt an in-flight cursor session — corrected
2026-08-13 (code-review finding).** The flag gates only whether a brand-new (page-1) request
starts reranking; a continuation page whose cursor was minted with reranking applied still
attempts it regardless of the flag's current value, so the documented single-env-var rollback
(see "Observability & rollback" in `docs/plans/plan-cross-encoder-reranking.md` Phase 3) never
hard-fails an agent already mid-pagination with `INVALID_ARGUMENT`. This costs the kill switch
nothing against an actually unhealthy reranker: the unconditional timeout/fallback/capacity-cap
handling still applies, so a struggling `Reranker` still degrades that one page to `"fallback"`
exactly as it would have before the flag was flipped — only a policy-only disable is bridged.

**Cursor payload gains `rerankTopN` — added 2026-08-13 (code-review finding).** `rerankApplied`
alone pins the scale *family* (blended vs. plain) but not *which* blended scale — a
`SEARCH_RERANK_TOP_N` config change or rolling deploy between a cursor's mint and its
continuation could otherwise still silently misalign pagination even though both pages report
`applied: true`. The window size stage 4.5 actually used is now carried on the cursor (only
when `rerankApplied` is `true`) and checked the same way `rerankApplied` itself is: a mismatch
is rejected (`INVALID_ARGUMENT`) rather than silently comparing two differently-windowed blends.

**Cursor extension section — added 2026-10-15 (`plan-workstream-6` D6, built, default off).**
Multi-query needs every arm's input on page 2+, and an LLM rewrite is non-deterministic. Three
designs, weighed against the calling agent's token budget (`next_cursor` is returned to an LLM
verbatim), not only transport limits:

| Design | `next_cursor` size, base64 chars (measured base 2432) | Page 2+ cost | Verdict |
|---|---|---|---|
| Carry extra vectors | +2.05 KB per extra: N=1 about 4.5 KB, N=2 about 6.5 KB, N=3 about 8.6 KB | zero embedder calls | rejected (high-entropy base64 tokens, every page) |
| Carry rewrite texts, re-embed | measured via `encodeCursor` (`cursor.test.ts`): typical 90-char rewrites 2588 / 2712 / 2836 chars at N=1/2/3 (+156 / +280 / +404); worst case (300-char rewrites) 2868 / 3272 / 3676 (+436 / +840 / +1244); lookup-only 2468, lookup + 3 typical rewrites 2860 | at most N local embeds | **chosen** |
| Centroid of arm vectors | +0 | none | documented fallback (blurs distinct intents) |

**The rewrite-text row is measured** (string length of real `encodeCursor` output; `cursor.test.ts`
asserts a bound per N just above each value). The extra-vectors row is exact arithmetic (384 float32 =
1536 bytes = 2048 base64 chars per vector), not a measurement. Token counts per N are **pending
`XenovaTokenCounter` run** (a BERT-wordpiece proxy tokenizer, not the calling agent's); bytes above are
the binding bound meanwhile.
The meta gains an optional `ext: <byte length>` (omitted when 0); the `ext` bytes follow the
primary packed vector and are UTF-8 JSON `{ "route"?: "lookup", "rewrites"?: string[] }`. The
decoder requires the remainder to equal `ext` exactly, `ext <= 4096`, only those two keys, `route`
literally `"lookup"`, `rewrites` 1-3 strings of 1-300 chars; anything else is `INVALID_ARGUMENT`.
A trailing section (not two new meta keys) is deliberate: an older replica silently ignores unknown
meta keys but fails an exact vector-length check loudly, so a rolling deploy costs one rejected
cursor, never a silently wrong page. The lookup `route` is carried so a continuation derives its
overfetch tuple from the cursor, never from the switch (a flip between pages cannot grow the pool).
A decoded cursor with more `rewrites` than `SEARCH_MULTI_QUERY_CONTINUATION_MAX` (default: the
value of `SEARCH_MULTI_QUERY`) is rejected before any embed or retrieval call. **Given up:** the
"zero embedder calls on page 2" property, replaced by at most N local, deterministic embeds.

**Known gap — `INDEXING_HYBRID_RETRIEVAL` is not carried on the cursor (recorded 2026-10-12,
`plan-workstream-3` code-review finding).** Unlike the two rerank markers above, the
cursor has no retrieval-mode field, so a flag flip between a cursor's mint and its continuation
compares keyset positions across two `baseScore` scales (cosine vs. normalized rank-fusion): the
continuation page can skip, repeat, or end the list early. It never errors and never crosses
tenant/sensitivity filters. Deliberately **not** fixed by widening the cursor: the retrieval mode
is `indexing/`'s internal, opaque decision (decision 15 — `search/` mandates and observes
nothing about fusion), so surfacing it to `search/` would be a port change for an
operator-triggered, transient event. Mitigation is operational — flip the flag in a quiet
window; the flag's own doc comment says so.

## Degradation and failure handling

Per architecture rule 12, every port call is handled as a remote call. All reads here are
idempotent — retry is always safe; none of `search/`'s use cases mutate anything.

| Dependency failure | Behavior (normative) |
|---|---|
| Multi-query (`SEARCH_MULTI_QUERY` > 0): a rewrite is malformed, or an extra arm's embed/`searchCandidates` fails after the one retry | **Page 1 only:** drop that arm and record it (`search_query_arms_dropped_total`); the primary arm's failure is `SearchUnavailable`. **On a continuation page, a failed re-embed or a failed retrieval of ANY arm (extra or primary) is `SearchUnavailable`, never a drop**: a pool rebuilt without that arm shifts the cursor's `after` marker. |
| `QueryRewriter.hypotheticalAnswer` fails, times out (draft budget: 2 s), or returns empty | Fall back to raw-query embedding, same request; record the fallback on the plan. Search **never** fails because HyDE did — `spec-indexing.md` Layer 5's known limitation, made a hard rule. |
| `Reranker.scorePairs` fails, times out (default budget: `SEARCH_RERANK_TIMEOUT_MS`, 500 ms), returns a mismatched-length result, or the `RERANKING_MAX_CONCURRENT` in-process cap is exceeded | Fall back to the unreranked (stage 4) order, same request; record the fallback on `plan.rerank` and the `search_rerank_total{outcome="fallback"}` counter. Search **never** fails because reranking did — same posture as the HyDE row above (`docs/plans/plan-cross-encoder-reranking.md`). |
| `Embedder.embed` fails | `Search` fails with a typed `SearchUnavailable` error — there is no vector to search with. No silent keyword-only fallback in v1 (a lexical-only degraded mode is a deliberate non-goal until the golden set can measure whether it helps or misleads). |
| The lexical arm inside `IndexQuery.searchCandidates` (hybrid retrieval, `INDEXING_HYBRID_RETRIEVAL`) fails, times out, or yields an empty/stopword-only tsquery | Degrade to the dense-only candidate list inside `indexing/`'s adapter — never fails the query and is invisible to `search/`. Distinct from the `Embedder.embed` row above: a missing *vector* is still `SearchUnavailable`; only the lexical arm degrades silently. (Amended 2026-10-12, `plan-workstream-3`.) |
| `IndexQuery.*` fails/times out | Typed `SearchUnavailable` (for `Search`) / propagated typed error (others). Never retried in a loop inside the use case beyond one immediate retry — reads are idempotent, but hammering a struggling data owner is a caller decision, not ours. |
| `relatedEntitiesFor` fails with results already in hand | Degrade: return results with `relatedEntities` omitted rather than failing the whole `Search`. Related-expansion is enrichment of an answer, not the answer. |
| A layer's artifacts don't exist yet (no propositions, no entities) | Not an error by construction — empty candidate sets and `NotFound`s, per `spec-indexing.md`'s "a layer with no data yet degrades to not contributing results, never to an error." |

Rate limiting is the transport owners' concern (`wiki/adapters/http` per `spec-wiki.md`;
`mcp-server/` if ever needed) — `search/` has no transport and enforces no quotas.

## Multi-tenancy and access control

Restating the settled design as it lands here, because `search/` is where a mistake would
be easiest to make and hardest to see:

- `tenant_id` and `access_level` arrive server-injected inside `QueryContext`
  (`spec-tenancy.md` decision 4; `spec-mcp-server.md` principle 4). `search/` passes both
  through to every `IndexQuery` call **verbatim and always** — it never defaults them,
  never accepts them from any other source, and never branches on them.
- Enforcement lives in `indexing/` (RLS + hard filters at the data owner), not here.
  `search/` holds no tenant-scoped connection and does not depend on `tenancy/` — its
  correctness obligation is *faithful propagation*, and the unit suite tests exactly that
  (a `QueryContext` field dropped between use case and port call is a test failure, not a
  code-review hope).
- **Added 2026-08-13 (code-review finding, fixed).** `reranking/`'s `MemoizingReranker` cache
  key deliberately omits `tenant_id` — a cache hit can be shared across two tenants issuing the
  identical query against byte-identical, already-tenant-filtered candidate content. Safe today
  because `Reranker.scorePairs` is a pure function of its inputs with no tenant-conditioned
  behavior; no tenant ever sees another tenant's content, only a relevance score for content it
  already received from `IndexQuery.searchCandidates`. Load-bearing invariant, not an oversight
  — see `memoizing-reranker.ts`'s own `cacheKey` docstring and
  `docs/plans/plan-cross-encoder-reranking.md`'s "Security review" amendment.

## Non-functional requirements

Draft targets — set to have something to measure against, revisit with real data:

- `Search` p95 ≤ 500 ms excluding HyDE (indexing's port budget is sub-100 ms vector search
  at 50M vectors per `spec-indexing.md`'s scalability table; ranking is in-memory over
  ≤ 500 candidates and must stay negligible). HyDE adds one `ChatModel` round-trip,
  budgeted at 2 s before fallback — the dominant and deliberately capped cost.
- Rerank (stage 4.5) is budgeted at `SEARCH_RERANK_TIMEOUT_MS` (default 500 ms; raised from
  an original 300 ms, code-review finding fixed 2026-08-13 — 300 ms left too little headroom
  for `XenovaReranker`'s inter-chunk event-loop yields under concurrent load, causing healthy
  reranks to spuriously time out) before falling back to unreranked — local ONNX inference,
  not a network round-trip, so still budgeted far tighter than HyDE's 2 s
  (`docs/plans/plan-cross-encoder-reranking.md`).
- **Workstream 6 deltas (built, opt-in, 2026-10-15; targets to be measured, not promised):** the lookup
  route removes one `ChatModel` round trip (up to 2 s) and its embed per lookup query. Multi-query
  adds, per search, up to N extra rewrite tokens inside the same HyDE call (sharing its 2 s budget),
  N local embeds and N extra `searchCandidates` calls. **Multi-query is not independent of the dense
  statement:** the shipped statement seq-scans `embeddings` (p50 328 / 922 / 2057 ms at 50k / 200k /
  500k chunks), so N arms multiply that cost; enabling multi-query is recommended only with the ANN
  statement (`INDEXING_HNSW_*`) or on deployments whose largest tenant is below `T_max`, a chunk
  count **not yet measured** (placeholder; the multi-query verdict phase records it per
  configuration). A startup warning, not an error, fires when `SEARCH_MULTI_QUERY > 0` with neither
  HNSW knob set.
- `GetRef` / `GetRelated(depth 1)` p95 ≤ 100 ms; paginated continuation (cursor) p95
  ≤ 200 ms (no plan/embed stages).
- Deterministic ordering is a correctness property, not a performance one: same vector,
  same corpus state, same context ⇒ identical result order, always (tiebreak on ref).
  Tested as such. **Erratum (2026-08-13, code-review finding):** stated too broadly now
  that stage 4.5 (Rerank) is default-on — whether rerank actually applies or falls back
  depends on wall-clock timing (`SEARCH_RERANK_TIMEOUT_MS`) and concurrent load
  (`RERANKING_MAX_CONCURRENT`), neither of which is part of "same vector, same corpus
  state, same context." Two calls with identical inputs can return different orders if one
  reranks and the other falls back. The guarantee holds strictly *within* a fixed rerank
  outcome (`plan.rerank.applied` held constant), not across it.

## Phasing

Tracks `spec-indexing.md`'s layer shipping plan — each phase turns on when its data exists;
nothing blocks on later layers:

| Phase | Ships | Depends on |
|---|---|---|
| **P1 (MVP)** | `Search` over chunks (raw + HyDE + fallback, full ranking on chunk-level fact context, cursor pagination); `GetRef` for `doc:`/`chunk:` | indexing MVP (chunk context, Layer 1, Layer 5's QueryRewriter method) |
| **P2** | propositions join the candidate set; `GetRef` for `prop:` | indexing Layer 2 |
| **P3** | `GetRelated` + `include_related` expansion | indexing Layer 4 (entities/links/AGE) |
| **P4** | `Inventory` port (`List*`) | `wiki/`'s own implementation phase (`plan-high-level.md` Phase 6) — design already accepted, `spec-wiki.md` |
| **Post-v1** | summaries as candidates (**in progress 2026-10-14**, `spec-multi-altitude-retrieval.md` / `plan-workstream-4`: ref scheme + `GetRef` + `SEARCH_INCLUDE_SUMMARIES`, default off pending the eval verdict); communities as candidates (**blocked on O1**, a follow-up spec fixing community sensitivity derivation); ~~cross-encoder re-rank stage~~ **shipped** — stage 4.5 (Rerank), `packages/reranking/`'s `XenovaReranker`, default-on via `SEARCH_RERANK_ENABLED` (2026-08-13, `docs/plans/plan-cross-encoder-reranking.md`); ~~synthesized-answer use case (wiki OQ 8)~~ **built** — `SynthesizeAnswer` (`search/app/synthesize-answer.ts`), backed by `enrichment/`'s `AnswerSynthesizer` arm, behind `WIKI_ANSWER_SYNTHESIS_ENABLED` (2026-08-12, `docs/plans/plan-complete-wiki.md` Phase 2) | Layers 3/4 + consumer demand |

## Testing implications (per `docs/rules/rule-testing.md`)

- **Unit (majority — and here, nearly everything):** `RankingPolicy` property-style tests
  (demote-never-exclude holds for every signal except the question rule; the question rule
  zeroes exactly when specced; no-scope default ordering; staleness decays monotonically
  and steeper for lower tiers; determinism/tiebreak). `QueryPlanner` (symbol-like ⇒ raw;
  HyDE failure/empty/timeout ⇒ raw fallback, recorded). Cursor codec (roundtrip; tamper ⇒
  `INVALID_ARGUMENT`; context-mismatch `filterHash` rejection). Use-case flows against
  faked `Embedder`/`QueryRewriter`/`IndexQuery`: `GetRelated`'s 0/1/many resolution paths,
  `include_related` batching (one port call, not N — here the interaction *is* the
  contract), degraded related-expansion, and faithful `QueryContext` propagation into
  every port call. `rerank-blend.ts` (added 2026-08-13,
  `docs/plans/plan-cross-encoder-reranking.md`) is pure domain logic, unit-tested the same
  way as `RankingPolicy`: demote-never-exclude holds, determinism, and the full-array
  re-sort correctly orders an out-of-window item above a demoted in-window one at the
  `SEARCH_RERANK_TOP_N` boundary. `Search`'s rerank stage itself is covered by the same
  faked-port use-case-flow style as the rest of the pipeline: applied/disabled/fallback
  outcomes, faithful batching (one `scorePairs` call, not N), and the
  `RERANKING_MAX_CONCURRENT` cap's immediate-fallback-past-the-cap behavior.
- **Integration: none owned by this module** — stated explicitly rather than left as an
  awkward silence: integration tests are per-adapter against real dependencies, and
  `search/` owns no adapters. `IndexQuery`'s real behavior against real Postgres is
  `indexing/`'s integration suite (including the RLS cases `spec-tenancy.md` mandates);
  duplicating it here against a faked port would be the pyramid violation of re-testing
  another module's logic.
- **E2E (fewest):** the single already-planned system E2E (`spec-modules.md`: ingest via a
  connector → retrieve via an MCP tool call) exercises this module's full pipeline through
  public entry points. No additional E2E.

## Success metrics (mechanism normative — threshold values subject to revision)

These are measurement *mechanisms*, not open design questions — every ranking/pagination decision
above already has a shipped v1 default; nothing here blocks implementation. **Amended 2026-10-11**
(`plan-workstream-2` Phase 1): the golden set's scale and metric set, the CI
evaluation posture, and the demand-driven coverage signal below were previously draft-framed or
forward guidance; they are now normative mechanism, with implementation sequenced by that plan.
What remains revisable is only the threshold values, not whether the process exists:

- **Retrieval quality — the golden set, at scale:** a labeled golden query set of **at least 100
  labeled queries over a real-content corpus of at least 60 documents** — the repo's own docs and
  source files, really ingested through the real pipeline, not hand-seeded stubs — with category
  strata covering the narrow/broad/question-shaped/components classes plus **symbol-like and
  temporal** queries, the two strata this pipeline's own machinery most needs to be judged on
  (symbol-like exercises the raw-embed-vs-HyDE selection rule and exact-identifier retrieval;
  temporal exercises the staleness/temporal-window signals). Scored on **precision@10, MRR,
  recall@10, and NDCG@10** (graded relevance labels are optional; NDCG degrades to binary gains
  without them). **k is pinned to 10 for v1** — matching `Search`'s wire-default limit
  (`DEFAULT_SEARCH_LIMIT`, `search/app/search.ts`) — tightening or widening the window later is a
  constant, not a redesign. The metrics are pure functions over (ranked result labels, relevance
  judgments) living in `search/domain` (`retrieval-metrics.ts`) and exported from
  `@knowhow/search`, so the harness, CI, and every later retrieval change's before/after evidence
  compute one shared definition instead of a local copy — two copies of "what recall@10 means" is
  how a before/after signal silently rots. This remains the single committed tuning process for
  every numeric default this spec ships with config-tunable knobs — ranking weights, staleness
  half-lives, and the overfetch factor (Ranking model, Open decisions) — run against it before
  and after any change to those defaults.
- **Evaluation posture — the manual artifact is widened, not abolished:** PRs touching ranking
  defaults still run the golden-set harness (`tools/golden-set-search-eval.ts`) manually and
  paste its output into the PR, exactly as today. CI additionally runs a **non-gating report
  job** — its own workflow job, never a gate inserted into the existing gate chain — that runs
  the same harness against the same golden set on real Postgres and uploads the machine-readable
  report as an artifact: a continuous floor under the same numbers, not a second standard. The
  report job graduates to gating (the harness's `--gate` mode against a checked-in baseline with
  per-metric tolerances) once ranking weights stabilize. **Graduation criterion, written down so
  the flip is a decision against a recorded bar rather than a judgment call: after Workstream 3 —
  hybrid lexical fusion (the former roadmap's 2026-10-11 entry) — lands and the default ranking
  weights pass through two consecutive ranking-affecting changes without retuning.** *Status
  note (2026-10-12): Workstream 3 has landed — `plan-workstream-3` Phases 1-6, hybrid
  fusion shipped behind `INDEXING_HYBRID_RETRIEVAL` — so the graduation clock is running. It
  shipped default-off after a NO-GO against the plan's bar (the numbers are in the former roadmap's Workstream 3
  update, `git show 63216c2:knowhow/docs/roadmap.md`), so the default ranking path is unchanged by it; the flip awaits
  owner approval, and a later default-on would itself be one ranking-affecting change counted
  toward the two.* Until then,
  non-gating comes from the harness's own exit semantics (non-zero only on genuine execution
  failure, never on metric values), so CI adopts the run as-is with no `continue-on-error`
  masking real breakage.
- **Query-classification quality:** precision of the shipped `RuleBasedClassifier` (symbol-like
  and question-shaped calls) against the same golden set, split out from ranking quality — the
  threshold a future learned classifier (Open decisions) would need to beat to justify its added
  latency/cost.
- **HyDE health:** fallback rate and per-strategy quality split (HyDE should win on
  conversational queries or it isn't paying for its latency).
- **Query-context inference health (added 2026-08-09, Decision D3/Assumption A6, named post-flip
  watch signals for WP6's `SEARCH_INFER_CONTEXT` default flip):** mirroring the HyDE-fallback-rate
  pattern above with two signals of its own, both read from `SearchResult.plan` metadata at the
  adapter log (no new PII surface — the same query text already flowing through `Search`) —
  **inference-fallback rate** (how often the widened planning call fails/times out/returns
  unparseable output and inference silently degrades to none) and **inference-widened rate** (how
  often an inferred `historical` marker actually resolves `includePastExpired` to `true`). WP6's
  flip-back condition is stated against these two signals plus a golden-set regression check —
  see `docs/plans/plan-context-intelligence.md` WP6.
- **Latency:** the NFR percentiles above, per use case, split by HyDE/raw path — carried on the
  `search_query_duration_ms` histogram (attributes in the coverage-signal bullet below).
- **Demand-driven coverage signal (shipped — amended 2026-10-11,
  `plan-workstream-2` Phase 1, converting this bullet's previous forward-guidance
  framing):** live-query logging of queries whose top result scores below a configurable floor,
  or that return zero results — distinct from the golden query set's offline tuning role above,
  since this is live production traffic, not a fixed benchmark. These are a *demand* signal for
  what content is missing or poorly indexed, not a ranking-quality signal, and they surface gaps
  a static golden set can't: real questions nobody anticipated when the set was written.
  **Emission** is an optional `SearchDeps.onQueryOutcome` outcome callback — the exact
  optional-callback convention `onRerankOutcome` already established on the same interface
  (`search/app/search.ts`) — fired once per `Search.execute` at return time, so every consumer
  path (mcp-server's tools, wiki's search box) is covered by the one emission point; a throwing
  callback never fails the search. **The log** is one structured server-log line per first-page
  query carrying the query text, result count, top score, the zero-result/low-score
  classification, timestamp, and tenant (no new PII surface — this is the same query text
  already flowing through `Search`). **The floor knob** is `SEARCH_LOW_SCORE_FLOOR`, `search/`'s
  own config namespace, **default off** (unset): low-score logging is active only when a floor
  is set — a score floor is a per-deployment judgment (embedding score scales shift with the
  model, so an embedder swap would silently invalidate any shipped default) — while zero-result
  logging is always on, needing no threshold. **Amended 2026-10-12**
(`plan-workstream-3` Phase 1): the floor compares the *final* score, so it is
scale-sensitive; when `INDEXING_HYBRID_RETRIEVAL` is enabled, `baseScore` is a normalized
rank-fusion value (not cosine) and any shipped or previously calibrated `SEARCH_LOW_SCORE_FLOOR`
must be recalibrated against the hybrid score distribution — the same "an embedder swap would
silently invalidate it" caveat, now also triggered by the hybrid flag. It remains default off.
**The instruments** are two retrieval OTel
  instruments built at the composition root on the existing `@knowhow/search` meter (the
  `search_rerank_total` convention, `apps/server/src/main.ts`): `search_query_duration_ms`
  (histogram; attributes `{ hyde: "raw" | "hyde_fallback", knowhow.tenant_id }`) and
  `search_query_outcome_total` (counter; attributes
  `{ outcome: "ok" | "zero_results" | "low_score", knowhow.tenant_id }`, counted on first-page
  queries only — a continuation page returning nothing is pagination ending, not a coverage
  gap); attribute cardinality is bounded by the tenant count (same as `knowhow.tenant_id` on the
  `gen_ai.*` metrics) plus fixed small enums. **Query text never enters metric attributes** —
  OTel span/metric attributes are operator-visible and not tenant-isolated
  (`spec-llm-observability.md`: "span/metric attributes are visible to whoever can query the
  backend — do not treat the OTel path as tenant-isolated"), so query text stays in the server
  log only. They remain a feed a future `spec-reconciliation.md` candidate-selection step can
  consume, the query-side mirror of `spec-fact-context.md` axis 5's fan-in/staleness
  prioritization heuristic — but the log starts capturing now, because it is expensive to
  reconstruct retroactively once a consumer wants historical data.

**Per-source usage counter (amended 2026-12-23, `spec-agent-notes.md` R28).** `search_results_returned_total{source}`
increments once per result returned by `Search`, registered at the composition root next to
`search_rerank_total`. The `source` label comes from a **closed, bounded list** (the `DocumentSource`
values) defined in one named place and kept separate from indexing's dedup source buckets; an unknown or
hostile source value cannot create a new label (it maps to a fixed fallback value). It shows whether agent
notes are ever retrieved, the measure for keeping that feature. Fetch-by-source is not counted (one usage
counter answers the question).

**Public retrieval benchmark runner (amended 2026-12-25).** `tools/bench/` (`just bench`) is a dataset-adapter
harness over the same wiring as the golden-set harness: it ingests a dataset through `DocumentIngest` into a
throwaway tenant and runs `knowhow_search`, reporting recall@k, MRR, nDCG@k, p50/p95 latency and response tokens
as a JSON file. It does not change the golden set's normative role above (k pinned to 10 for the gate); it is a
reproducibility aid, and methodology is in the README "Retrieval benchmark" section.

## Conventions profile pointer (amended 2026-12-18, `plan-codebase-conventions.md` (removed; see git history) Phase 5, R23)

`Search` gains one optional, search-owned port, `ProfilePointerLookupPort` (`search/app/profile-pointers.ts`), wired by the
composition root only while `CONVENTIONS_ENABLED` is on (`SearchDeps.conventionsPointers`). After ranking, the final page's
`chunk` and `proposition` refs (never `summary` or `community`, which span documents) are sent to it in **one** call with the
caller's tenant and access level; it returns, per ref, the stable `documents.id` of that hit's container profile **only if
the caller can retrieve that profile** (indexing's `ContainerProfileLookup`, applying the same document sensitivity gate
`knowhow_fetch` uses). The result is an additive optional `SearchResult.profilePointers` (`"<type>:<id>"` to document id);
`CandidateHit`, `ScoredResult` and every shared result DTO are unchanged, and the cursor is unaffected (the lookup runs on
every page and is not part of the keyset).

**Degradation (rule 12).** The call runs concurrently with the related-entities stage, inside `withTimeout`
(`SearchDeps.conventionsPointerTimeoutMs`, default 300 ms; `withTimeout` cancels nothing, so the adapter also sets a
Postgres-side `statement_timeout`). An error or a timeout yields **no pointer** and an `onConventionsPointerFailure`
callback (counter `conventions_pointer_lookup_failures_total{reason=error|timeout}` and a warn log at the composition root);
results, order, cursor and `plan` are byte-identical to a search without the feature. Added to the degradation table:
profile pointer lookup failed -> results unchanged, no pointer.

## Required amendments to other specs — APPLIED

Same convention as `spec-fact-context.md`/`spec-tenancy.md`: applied to the target docs,
recorded here.

1. **`spec-modules.md`** — "Open decisions": mark "`search/`'s read port shape" resolved by
   this spec (several narrow methods; contract above).
2. **`spec-indexing.md`** — "Non-goals": the search spec now exists; point at
   `spec-search.md`. "Retrieval interplay": clarify the scoring split this spec fixes —
   the read port applies hard filters and base relevance; the context *ranking* signals
   are returned as fields and applied by `search/`'s RankingPolicy (aligning the wording
   with `spec-fact-context.md`'s ownership, which wins on conflict by that spec's own
   rule). The `IndexQuery` contract above becomes the concrete form of "indexing's read
   port" referenced there.
3. **`spec-mcp-server.md`** — "Remaining open decisions": `search/app`'s internal shape and
   the cursor encoding are now fixed here; point at this spec.
4. **`spec-wiki.md`** — "New read surface needed": the `List*` signatures it deferred to
   the search spec are now fixed (Inventory port / `IndexQuery` inventory arm above).
5. **`docs/documentation_index.md`** — system overview and document table: query/search is
   no longer unspeced; add this document's row.
6. **`spec-llm-observability.md`**'s required amendment — the HyDE call site
   (`Enricher.hypotheticalAnswer` at the time; now `QueryRewriter.hypotheticalAnswer` per
   `spec-modules.md`'s 2026-07-23 per-consumer port split) now threads
   `queryContext.tenantId` through, per that spec's
   "Required amendments to other specs" item 3. Applied above (Search pipeline, stage 2; and
   Position and directory shape's dependency list).

## Amended 2026-12-25 (`plan-rag-gaps-2026-12.md` (removed; see git history), Phase 0): project scoping, evidence signal, injection annotation

Normative text for the RAG-gaps plan. Nothing here is built yet; each subsection names the plan phase that
builds it and the invariants (INV-*, `plan-rag-gaps-2026-12.md` "Invariants register") it makes normative.
Open questions Q1-Q11 are decided as the recommended defaults (2026-12-25, owner instruction to implement the plan).

**Scope annotation (Phase 1; INV-S1..S4, O1).** When the request carries `query_context.scopes` (explicit or a
credential default, `spec-identity.md`), every returned hit gains `scopeMatch`:
`project | group | global | note | other`, and the result gains `inScopeCount` (hits on the **returned page** whose
`scopeMatch` is not `other`; Q4). Precedence: note handling first (as `scopeWeight` does today), then
project > group > global > other. A `group:` tag counts only when the caller also holds that exact tag (today's
`scopeWeight` gives `group` for any `group:` tag, with no caller-overlap test; the annotation does not copy that,
and the weights are **not** changed). A hit with no fact context (a RAPTOR summary or community) has no tags and is `other` whenever scopes were sent, so it never counts in `inScopeCount` or hides `none_in_scope`; a fact with empty tags is `global` (code review round 3). The annotation is derived from the hit's `fact_context.scopes`
(`spec-fact-context.md`), never an input to `RankingPolicy`, and is absent when no scopes were sent, so output for
callers who use none of it is byte-identical. One switch covers this and strict mode: `SEARCH_SCOPE_FEATURES_ENABLED`
(default on; off = fields vanish).

**Strict scope mode (Phase 2; INV-S5, S6, S11, X3).** The statement "scopes are ranking-only" is narrowed to
"scopes are ranking-only **unless `scope_mode` is `strict`**". Strict is opt-in per request, on `knowhow_search`
only (Q3). It adds an overlap predicate on `fact_context.scopes` to the hard filters **before `LIMIT` on every
candidate path** (dense, the hybrid lexical arm, multi-query fusion, and the `NULL::text[]` branch); a post-filter is
rejected (Q1) because it under-fills pages and breaks `has_more`. A hit qualifies when its scopes overlap the
caller's, or it carries `global`, or it is untagged (NULL or empty), or it is a `note:` hit whose `note:` tag the
caller holds; this is exactly "not `other`", **except RAPTOR summaries, which strict mode excludes** (a summary has no scope tags and aggregates chunks of any scope, so it could not be shown to belong to the caller's scopes; code review round 1). `SearchCandidatesRequest` gains optional `scopes` and `scopeMode`
(the only `IndexQuery` change); every `IndexQuery` implementation, fakes included, either honours strict mode or
rejects it. The check runs on the **effective** scopes: strict with empty or absent effective scopes, an unknown
`scope_mode`, or the switch off is `INVALID_ARGUMENT` (fail closed; never an unscoped result). Scopes are capped at
20 entries of at most 100 characters (the `projects` limits), the projects tag charset, no control characters.
**Strict always takes the exact-scan dense statement**, even when `INDEXING_HNSW_ITERATIVE_SCAN` is set (code review round 3): a selective filter could otherwise starve under `hnsw.max_scan_tuples`. Tradeoff: the exact scan is slower on large tenants; revisit with `max_scan_tuples` only if measured. **Strict is a relevance aid, not an isolation boundary:** `knowhow_fetch` (an explicit citation) and
`knowhow_related` are never filtered by it; tenant RLS and `access_level` remain the only boundaries.

**Pagination, cursor binding (Phase 2; INV-S6).** The `filterHash` list above gains `scopeMode` and the effective
caller scope set (sorted, de-duplicated, size-bounded), **serialized only when strict**, so every non-strict cursor
hashes and decodes byte-identically to before. A cursor minted under one `(scope_mode, scopes)` is rejected
(`INVALID_ARGUMENT`) under another; an edited cursor can only mismatch, because the hash is recomputed from the
request. Turning `SEARCH_SCOPE_FEATURES_ENABLED` off invalidates outstanding strict cursors; flipping it
mid-pagination changes ranking between non-strict pages (scopes are not in the non-strict hash), which can skip or
repeat a result without an error (accepted).

**Evidence signal (Phase 4; INV-E1..E6, O1).** `SearchResult.evidence = { level: sufficient | weak | none | unknown,
reasons: string[] }` (closed reason-code set), computed on **page 1 only**, by a pure classifier from the top
**pre-policy dense cosine**, the rank-1 to rank-2 gap, the count of hits in window against `asOf`, `inScopeCount`
when scopes were sent, and the retrieval mode. Under hybrid retrieval or multi-query the level is `unknown`
(scores are not cosine). The classifier never reads `final_score`. **As built (2026-12-25):** it reads the retrieved
pool's `baseScore` (pre-policy) directly from `executeUnobserved`'s candidate list, so `ScoredResult` is **not** widened
(nothing ranks on `baseScore` and no result shape changed). Reason codes (closed set): `no_results`, `hybrid_retrieval`,
`multi_query`, `floor_unset`, `invalid_score`, `no_in_window_hits`, `below_floor`, `none_in_scope`, `narrow_margin`
(informational, rank-1 to rank-2 gap under 0.01; never changes the level). Levels: `none` = nothing in window, or the top
in-window cosine is below the floor; `weak` = at or above the floor but no returned hit matches the sent scopes (**page-based:** the scope tally is `inScopeCount`, counted over the returned page, not the retrieved pool, so a `weak` can occur when in-scope hits exist beyond the page); a history query (`include_expired`, or an inferred past-only window) counts every retrieved hit as in-window;
`sufficient` otherwise; `unknown` = hybrid, multi-query, no floor, or no finite score. Config: `SEARCH_EVIDENCE_MODE` = `off` (default) | `observe` (logged and counted)
| `expose` (on the wire) and `SEARCH_EVIDENCE_FLOOR` (unset by default; `expose` with no floor logs an error and
runs as `observe`). No mode changes `results`, order, `next_cursor` or `has_more`. The field is wire-visible only
after the unanswerable eval slice and abstention metrics exist and a run is recorded under `docs/research/`.
**Three abstention thresholds, side by side (they stay separate; Q11):** (1) `SynthesizeAnswer`
`DEFAULT_MIN_ANSWER_SOURCES=2` and `DEFAULT_MIN_ANSWER_SCORE=0.3` on the **final post-policy score**, wiki Ask only;
(2) `SEARCH_LOW_SCORE_FLOOR`, **final score**, logs and a counter only, unset by default; (3) `SEARCH_EVIDENCE_FLOOR`,
**pre-policy dense cosine**, dense mode only. They sit on different scales and none replaces another.

**Read-time injection annotation (Phase 5; INV-I1..I6, O1).** A hit whose returned content matches the shared
detector (`packages/injection-shapes`, the nine closed pattern ids already used by `conventions/`) gains
`injectionSuspected: true`; the key is absent otherwise. Annotation only: never an input to ranking, filtering,
dedup or the cursor, and nothing is dropped or demoted (Q5). The scan is linear with a per-hit cap of 20,000
characters, so a request scans at most the cap times the page limit; `knowhow_fetch` scans in cap-sized windows up
to 100,000 characters and content beyond that is not scanned (a stated blind spot). Synthesis sources carry the flag
and unflagged hits are fenced exactly as before. `Search` scans the hit's full content (first 20,000 characters), not the 500-character wire preview, so synthesis, which reads the full content, is covered; `fetch` flags carry through every detail kind. The unfolded `download-and-run` pattern also sees through invisible characters (law LI2). Kinds go to logs only. Config:
Search, fetch and synthesis use the leaf's `annotation` scan profile: `encoded-payload` keeps only the decode-verb forms (`base64 -d`, `atob(`) and drops the bare 64+ character run, so SHA-256 digests, API tokens and JWT segments are not flagged; `conventions/` keeps the original list unchanged (code review round 3). `SEARCH_INJECTION_ANNOTATION_ENABLED` (`=== "true"`, default off until the measured flagged fraction by source is
recorded). The flag is advisory; absence proves nothing, and no field or description claims unflagged content is safe.

**Degradation and observability (INV-O1, X2).** A dependency failure inside any annotator leaves the search
successful with that annotation absent, increments `search_annotation_degraded_total{annotation="scope|evidence|injection"}`
and logs one warning per annotator per request. New counters and their closed label sets:
`search_scope_annotation_total{outcome="all_in_scope|mixed|none_in_scope"}`,
`search_strict_scope_total{outcome="applied|rejected_flag_off"}`, `search_strict_scope_empty_total`,
`search_evidence_total{level="sufficient|weak|none|unknown"}`, `search_injection_suspected_total{source}` (the closed
document-source enum only). **There is no alerting convention for existing counters in this repo (A25):** these phases
add counters and logs only, and no alert rules.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 0, P0-3): viewer fails closed

Normative text for private memory (`spec-shared-memory.md`, "Phase 0 findings" item 10). Not built.

- `QueryContext` gains an optional `viewer` (the caller's member id). It is set from the resolved
  principal only; a wire `query_context.viewer` is rejected. `undefined` means org-only.
- Every `IndexQuery` arm (dense, lexical, summaries), `getDetail`, `getAggregateDetail`, the entity
  and listing methods and `DocumentCatalog` carry the predicate
  `(visibility = 'org' OR owner_subject = $viewer)`. With a NULL viewer the second arm matches
  nothing. The predicate must not use `$n IS NULL`, `IS NOT DISTINCT FROM` or `COALESCE` to default
  to true (unlike the strict-scope arm, whose vacuous-true `$12::text[] IS NULL` is deliberate).
- The port request types carry `viewer: string | null` as a required field on every retrieval port in
  the `spec-shared-memory.md` Phase 0 inventory (item 1), never optional or defaulted.
- **Cursor binding (supersedes the sentinel idea).** `viewer` is appended last to `HardFilterContext` and
  `computeFilterHash`, **serialized only when present** (the `strictScopes` INV-S6 pattern), so every
  org-only cursor, and every cursor minted before this change, hashes and decodes byte-identically. A
  viewer cursor therefore never equals an org-only one. A viewer mismatch maps to the existing
  `CursorRejectionReason` `filter_hash`; no new reason, no new counter label. The hash is recomputed from the
  request, so an edited cursor can only mismatch.
- `HitSourceLookup` is an existence oracle only on ids that search already pre-filtered by the predicate; it
  must not be called with caller-supplied refs, and it still carries the predicate.
- `getDetail` of another viewer's private ref returns `null`, byte-identical to an absent ref (same
  response, same status, no timing or message difference); a law enumerates it.
- Summaries and strict-scope exclusion of summaries need the no-private-member rule or the
  derived-layer proof; until then private documents are excluded from derived layers.

## Decision log

| # | Question | Decision |
|---|---|---|
| 1 | Internal architecture pattern | Two-stage retrieve-then-re-rank pipeline (pipes-and-filters), Strategy for query planning only; facade/CQRS/microkernel/CoR rejected (table above) |
| 2 | Where does scoring live? | Hard filters + base relevance in `indexing/`'s port; all context ranking signals in `search/domain`'s RankingPolicy (`spec-fact-context.md` ownership honored) |
| 3 | Read port: one generic call or several narrow methods? | Several narrow methods (`IndexQuery` above) — resolves `spec-modules.md`'s open decision |
| 4 | Single use-case method or one per intent? | Three fixed `Query` use cases (per `spec-mcp-server.md`) + phase-gated `Inventory` port; two ports, one per consumer relationship (rule 14) |
| 5 | Ranking composition | Multiplicative over base score; demote-never-exclude structural; single permitted zero (question rule); weights config-tunable drafts, orderings normative |
| 6 | Pagination consistency under HyDE | Cursor carries the query vector + filter hash + keyset; pages 2+ never re-plan/re-embed |
| 7 | HyDE failure | Mandatory fallback to raw embedding; never fails the search |
| 8 | Embedder failure | Typed `SearchUnavailable`; no silent lexical-only fallback in v1 |
| 9 | v1 result source types | `chunk` + `proposition` only, derived from mcp-server's ref scheme; pipeline stays type-agnostic |
| 10 | Does `search/` depend on `tenancy/`? | No — opaque pass-through of `tenant_id`; enforcement at the data owner (`spec-tenancy.md`) |
| 11 | Query-classification mechanism | Deterministic `RuleBasedClassifier` ships as v1 default behind a swappable `QueryClassifier` interface; a learned classifier is a future second implementation, gated on golden-set evidence |
| 12 | Ranking weight defaults / staleness half-lives — ship or leave open? | Ship the drafted numbers as v1 config defaults now; orderings normative, numbers tunable via `SEARCH_*` config, golden query set is the committed tuning process |
| 13 | Overfetch factor — ship or leave open? | Ship draft 5× / floor 50 / cap 500 as v1 config default (`SEARCH_OVERFETCH_*`); revisit against golden-set + real corpus data |
| 14 | Cursor size — accept ~2 KB or redesign now? | **Superseded for multi-query / the lookup route by row 18 (2026-10-15, proposed); unchanged while both switches are off.** Accept ~2 KB vector-carrying cursor for v1; server-side vector cache behind the same opaque string is the named escape hatch if a consumer suffers |
| 15 | Does `search/` mandate lexical fusion inside `IndexQuery`? | No — the port contract requires only a monotone `base_score`; fusing FTS (or not, or how) is indexing's internal call, decoupled from this spec. **Amended 2026-10-12** (`plan-workstream-3`): indexing now ships this fusion (reciprocal-rank, adapter-internal, behind `INDEXING_HYBRID_RETRIEVAL`); the decision stands unchanged — `search/` still receives one scored list and mandates nothing — and under fusion `baseScore` is an opaque normalized rank-fusion value, **not** a cosine similarity (only monotonicity is contractual) |
| 16 | Expose match evidence on results? | Yes — `CandidateHit`/`ScoredResult` carry `summary` (Layer 1's existing chunk summary, passed through free) and `matchedExcerpt` (best-effort, nullable). Both computed indexing-side; `search/` passes them through verbatim, no new logic in `RankingPolicy` |
| 17 | Inventory / `IndexQuery` inventory-arm paging shape | Paging/window (`limit`/`cursor`/`updatedSince`) crosses in a dedicated `listOpts` arg mirroring `Query`'s `opts`, mapped onto the inventory-arm `ListReq` and returning `Page<T>`; `QueryContext` is **not** widened. `asOf`/`updatedSince` are fact-context temporal filters on current state, not rerun-N selectors — the `Inventory` port returns one current enumeration; cross-rerun history is the consumer's to accumulate (`wiki/`'s `ObserveStructure`) |
| 18 | Adaptive routing and multi-query expansion (`plan-workstream-6`, built 2026-10-15) | Both off by default and independently measured. Routing: deterministic `route` on the classifier, lookup = raw embed + reduced overfetch, inference forgone on lookup. Multi-query: rewrites from the same planned-path call (a separate concurrent rewrite call is the documented, unbuilt fallback if the widened call pushes HyDE past `HYDE_TIMEOUT_MS`; rewrites then fail independently of the HyDE answer), max-score fusion before ranking, hybrid x multi-query forbidden, `SEARCH_MULTI_QUERY_CONTINUATION_MAX` (default = `SEARCH_MULTI_QUERY`) caps rewrites accepted on a decoded cursor so a rollback can drain in-flight sessions, cursor carries rewrite TEXTS in a trailing extension section and re-embeds (row 14's vector-only cursor superseded here). Any default flip needs a recorded eval GO and explicit owner approval. |
| 19 | How do agent notes rank, and how are they marked? *(2026-12-23, `spec-agent-notes.md`)* | A new `note:<slug>` scope kind with optional `noteSameRepo`/`noteOther` weights, caller `note:` scopes split off first, no-caller-scope uses `noteOther` (Ranking model); `unverified`/`origin` fields driven by an injected source set (Use-case contracts); `search_results_returned_total{source}` (Success metrics). Rejected: reusing `project:`/`global` for notes (a member-controlled tag could outrank project documents). |
| 20 | Project scoping, evidence and injection (*2026-12-25, `plan-rag-gaps-2026-12.md`; Q1-Q11 decided as the recommended defaults*) | `scope_match`/`in_scope_count` annotation; opt-in fail-closed `scope_mode: strict` as a pre-`LIMIT` predicate on every path (not a post-filter), cursor-hash-bound only when strict; `evidence` object behind `SEARCH_EVIDENCE_MODE`; read-time `injection_suspected`, annotate-only, default off. Rejected: a required `project` parameter, strict on fetch/related, dropping or demoting suspected content, a persisted write-time injection flag. See the amendment section above. |

## Workstream 6 evaluation protocol (decided 2026-10-15, `plan-workstream-6` D9/A6/A7)

Fixed before any measurement; the bars below are verbatim from the plan and the owner may tighten,
not loosen, them.

- **Why a power table first.** The paired per-query NDCG@10 delta between two retrieval arms has SD
  of roughly .1-.3, so the 95% CI half-width is `1.96 x SD / sqrt(n)` (about .018 at SD .1 and 121
  queries). Repeats with fresh seeds average away seeding noise only, not query-sampling variance.
  `MDE = 2.8 x SD / sqrt(n)` (80% power, 95% two-sided); `n_required = (2.8 x SD / bar)^2`: about 784
  queries at SD .1 and bar .01, about 3,136 at SD .2 (the plan's `(1.96 x SD / .01)^2` figure, 384 /
  1,540, is the 50%-power count; the 80%-power figure is the binding one here).
- **Verdicts (D9):** GO (non-inferiority: lower CI bound of the delta `>= -bar`; gain: lower bound
  `> 0` and point estimate `>= bar`), NO-GO (a demonstrated regression: upper CI bound `< -bar`, or
  for a gain bar upper bound `< bar`), UNRESOLVED (CI straddles; stays opt-in). A route with fewer
  than `max(30, n_required)` queries is UNRESOLVED regardless (A6).
- **Protocol (A7):** k >= 5 paired repeats, fresh seed per repeat, arms paired on the same seed;
  paired bootstrap 95% CI, 10,000 resamples, resampling unit = query id applied to every repeat.
- **Measured route mix (2026-10-15, `tools/route-power.ts` `estimateRoute` over
  `tools/fixtures/golden-set-queries.json`, 121 queries):** lookup 18, standard 76, complex 27
  (re-run and corrected 2026-10-16; an earlier draft recorded 18/72/31, which does not reproduce).
  Both `lookup` (18 < 30) and `complex` (27 < 30) are under A6's 30-query floor, so the `lookup`
  regression bar and the `complex` gain bar are each capped UNRESOLVED on this fixture; only
  `standard` (76) clears the floor, and it is still far under `n_required`. The symbol-stratum
  interaction also matters: **13 of the 30 `symbol`-category queries route `lookup`** because the
  shipped classifier does not flag a bare identifier such as `Embedder` as symbol-like (they embed
  via HyDE today), and routing will change those 13 queries' path.
- **Per-route SD, MDE, `n_required`: NOT YET MEASURED.** They need two paired no-LLM `--json`
  artifacts (hybrid off/on, and a seed-only pair) from a seeded scratch database; run
  `tsx tools/route-power.ts --pair <off>,<on> --pair <off2>,<on2>` and paste its output here and
  in the "Owner decisions (2026-10-17)" section below before the live run (D9 is decided there: accept
  UNRESOLVED). Until then no live-LLM measurement run is approved.
- **Routing go bar (Phase 4):** overall and `lookup`-route NDCG@10 and MRR non-inferior at `.01`
  (lower CI bound `>= -.01`); overall p95 latency not worse than the off arm; `lookup`-route
  recall@10 non-inferior at `.02`; page-2 reachability for lookup queries recorded; rewriter calls
  reduced by the measured lookup share. Run with `SEARCH_INFER_CONTEXT` both off and on; a
  regression confined to the inference-on arm is a NO-GO for that configuration.
- **Multi-query go bar (Phase 7), all of:** (1) gain of at least `+.01` NDCG@10 or MRR on `complex`
  queries (or overall), lower CI bound `> 0`, and no category regressing by `.01` or more; (2)
  golden-scale p95 not worse than the same-routing `N = 0` arm by more than 400 ms or 50%,
  whichever is smaller; (3) at 500k chunks, N-extra-arm retrieval-stage p95 not worse than `N = 0`
  by more than 400 ms on the ANN statement, and on the shipped statement the same at the largest
  `T_max` for which it holds, with zero pool-timeouts or dropped arms at 5 concurrent searches; (4)
  `hydeFallback` share not higher than `N = 0` by more than 2 percentage points; (5) `next_cursor`
  token count at the chosen N not more than 1.25x today's single-vector cursor, and the restated
  `golden-set-mcp-payload-eval` token reduction still >= its 30% target. Verdicts are recorded per
  configuration, never blanket.

### Workstream 6 verdicts (recorded at Phase 8 closure, 2026-10-16)

- **Phase 4 (routing go bar): NOT RUN; D9 decided 2026-10-17 (see below).** No live-LLM measurement was started; the per-route
  SD/MDE/`n_required` figures above are still unmeasured. `SEARCH_ADAPTIVE_ROUTING` stays opt-in.
- **Phase 7a (multi-query quality and cost on the golden tenant): CANCELLED 2026-10-17 (see below).**
  It reuses Phase 4's retained seeded tenants and the D9 decision; neither exists.
- **Phase 7b (scale cost, D10): CANCELLED 2026-10-17 (see below).** `T_max` stays
  unmeasured; `SEARCH_MULTI_QUERY` stays opt-in and is recommended only with the ANN statement.
- **`SEARCH_INFER_CONTEXT` compose allowlist (D11): DONE 2026-10-17.** The variable is now in
  `docker-compose.yml`'s env allowlist; default stays off (`=== "true"`).
- **D8 (route-labelled latency series): two-series default.** `search_route_query_duration_ms` is new;
  `search_query_duration_ms` is unchanged and the two overlap.
- No default is flipped; a flip needs a recorded GO plus explicit owner approval.

### Owner decisions (2026-10-17, delegated by the owner)

Industry inputs (2026 baseline): hybrid BM25+dense with RRF is the near-universal default; adaptive
routing is sold as a cost lever; published evaluations find multi-query/RAG-Fusion gains largely
neutralised once a cross-encoder reranker and context budget are applied. Our own golden-set evidence
overrides norms where they disagree. **No default is flipped by this section.**

- **D9 (underpowered routing bars):** accept UNRESOLVED for the `lookup` and `complex` bars; do not grow the
  fixture to ~784 queries. Run `tools/route-power.ts` first (no LLM), then one live Phase 4 run judged on
  `standard` + overall non-inferiority, p95 latency and rewriter-call reduction. Routing stays opt-in; a
  dogfood default-on flip is pre-approved iff overall NDCG@10/MRR are non-inferior at .01 and rewriter calls
  fall by the measured lookup share.
- **Multi-query (Phases 7a/7b): cancelled.** Reranking is default-on here, the regime where fusion gains
  vanish, and each arm costs a dense statement. `SEARCH_MULTI_QUERY` stays as an experimental switch;
  revisit only if `SEARCH_RERANK_ENABLED` ever defaults off.
- **D10:** `T_max` will not be measured. `SEARCH_MULTI_QUERY > 0` is supported only with an
  `INDEXING_HNSW_*` knob set; the existing startup warning becomes a refusal in the next config touch.
- **D11:** done (allowlist line added).
- **Hybrid (decision 15 / Workstream 3):** stays opt-in, default off despite industry defaults (no-go on our
  golden set: dense + rerank already hits the symbol ceiling). Reopen on a second independently seeded
  Layers-1+2 corpus or an identifier-heavy large tenant.
- **Eval gating flip:** record `tools/fixtures/golden-set-baseline.json` from a retrieval-only run and pass
  `--gate` in the `retrieval-eval` job, tolerance .02 absolute on aggregate NDCG@10 and MRR (about 2x the
  measured seeding SD of .009); the symbol stratum is reported, not gated (seeding SD ~.03). Note the fixture
  corpus still contains the former roadmap (snapshot in `golden-set-corpus.json`, 11 queries label it
  relevant); regenerate and re-adjudicate before recording the baseline.
- Code items this creates, each its own change: the D10 refusal, the gate baseline.

## Open decisions

- ~~**Query-classification heuristics** (symbol-like detection; question-shaped detection)~~ —
  **Resolved:** the deterministic MVP rules (Query planning, above) ship as the normative v1
  default, not a placeholder. The *rule* (symbol-like ⇒ raw embedding; interrogative-lead/`?`
  ⇒ question-shaped) is fixed and normative, inherited from `spec-indexing.md` Layer 5. The
  *mechanism* is decoupled: `QueryPlanner` calls a `QueryClassifier` interface with one shipped
  implementation, `RuleBasedClassifier`. A small-model or learned classifier is a legitimate
  future second implementation behind that same interface — a pluggable-classifier upgrade is
  a future optimization, gated on the golden query set (Success metrics) showing it earns its
  added latency/cost over the free deterministic rule; `QueryPlanner`'s contract and the
  pipeline's stage 1 don't change either way.
- ~~**Ranking weight defaults and staleness half-lives**~~ — **Resolved:** the drafted numbers
  in the Ranking model table ship as the v1 starting config — every weight and half-life has a
  concrete default today, none are placeholders. Orderings are normative (`spec-fact-context.md`
  owns them); the numbers are tunable via `search/`'s own config namespace (e.g.
  `SEARCH_WEIGHT_SCOPE_*`, `SEARCH_WEIGHT_TRUST_*`, `SEARCH_WEIGHT_EPISTEMIC_*`,
  `SEARCH_STALENESS_HALFLIFE_TIER{1,2,3}`) without a code change. The golden query set is the
  committed tuning process, not an open design question — running the first calibration pass
  against it is follow-up work, not a spec gap.
- ~~**Overfetch factor** (draft 5, floor 50, cap 500)~~ — **Resolved:** ships as the v1 default
  (`SEARCH_OVERFETCH_FACTOR=5`, `SEARCH_OVERFETCH_FLOOR=50`, `SEARCH_OVERFETCH_CAP=500`),
  config-tunable. Revisit against golden-set precision/MRR and real corpus latency data once
  available — before that, any other number would be an equally uninformed guess.
- ~~**Cursor size**~~ — **Resolved:** the ~2 KB vector-carrying cursor (Pagination, above)
  ships as the v1 design — it's the only shape that keeps pages consistent under HyDE without
  server-side session state. The designed escape hatch, if a consumer (e.g. a transport with a
  tight header/payload limit) demonstrably suffers: swap the packed vector for a short-TTL
  server-side vector cache keyed by an opaque handle, carried inside the *same* opaque cursor
  string — zero contract change for `mcp-server/` or `wiki/`, both of which already treat the
  cursor as an opaque blob. Revisit only on demonstrated pain, never preemptively.
- ~~**Lexical fusion availability**~~ — **Resolved:** `IndexQuery.searchCandidates`'s contract
  requires only that `base_score` be monotone (higher = more relevant); whether indexing fuses
  FTS into it (RRF or otherwise) is entirely indexing's internal decision, invisible to and
  unneeded by `search/`. This spec commits to nothing about fusion in v1, and the contract
  already admits it if/when indexing adds it — decoupled by construction. (Today's schema has
  only document-level `fts`, per `spec-indexing.md` — a granularity mismatch against
  chunk/proposition-level candidates that is exactly why fusion strategy stays indexing's call,
  not something this spec should reach across the port to resolve.)
  **Amended 2026-10-12** (`plan-workstream-3`): fusion is now a *shipped*
  adapter-internal behavior — chunk/proposition-level `fts` columns plus a lexical arm fused by
  reciprocal-rank fusion inside `PgIndexQuery.searchCandidates`, behind
  `INDEXING_HYBRID_RETRIEVAL` (default off until validated on the golden set). The resolution
  above stands: the contract is still only a monotone `base_score`, `search/` fuses nothing and
  `RankingPolicy` multiplies `baseScore` as before. Consequence for consumers: under fusion
  `baseScore` is an opaque normalized rank-fusion value, not a cosine similarity, so absolute
  score thresholds (notably `SEARCH_LOW_SCORE_FLOOR`) need recalibrating when the flag is on.
  The "document-level `fts` only" parenthetical above describes the pre-amendment schema. The
  graduation criterion in "Success metrics" is unchanged: landing hybrid starts its clock, it
  does not by itself satisfy it.

## Non-goals

- **Answer generation/synthesis** — search returns context, never a generated answer
  (`spec-indexing.md` Non-goals; `spec-wiki.md` OQ 8 owns any future synthesis use case).
- **Caller identity/auth** — out of scope everywhere in the project so far
  (`spec-mcp-server.md` Non-goals, `spec-tenancy.md` Open questions); `search/` consumes
  the resolved values, full stop.
- **Transport, rate limiting, caching surfaces** — owned by consumers (`mcp-server/`,
  `wiki/`); `search/` is transport-less by design.
- **Conflict/supersession detection** — `reconciliation/`
  (`spec-reconciliation.md`, decided/implemented); `search/` only *honors* `fact_supersessions`
  via the port's hard filters (excluding a superseded fact from results), and only *surfaces*
  (never filters on) the `conflictFlag` annotation an unresolved `fact_conflicts` row produces —
  both facts still rank purely on their existing merits; `RankingPolicy` is untouched by either
  table.

## Prior art

`justos`'s knowledge query path (`packages/mcp-server` tools over its KB) — specifically
the lesson, carried via `spec-mcp-server.md`, that overlapping retrieval surfaces
(`search`/`related`/`ask`/`get`) breed drift; knowhow's answer is one pipeline behind three
intents. The two-stage retrieve-then-re-rank structure follows standard IR practice
(candidate generation + re-ranking), which is also what makes `spec-indexing.md`'s post-MVP
cross-encoder a drop-in rather than a redesign.

## Amended 2026-12-27 (P1-03, Phase 1 decisions; `spec-shared-memory.md` "Phase 1 decisions")

- Real MCP requests carry `viewer = null` in Phase 1 (org-only); members are exercised via `QueryContext.viewer`.
- Member-facing `count_total` is viewer-scoped; the tenant-cap and gauge counts stay writer-side.
- `private` documents are excluded from RAPTOR, entity and community extraction.
- The dedup fingerprint includes `visibility` and, when private, `owner_subject` (`spec-indexing.md`).
- Metric `memory_visibility_reads_total{surface,viewer_kind}` rides a `search` port; there is no `fetch`/`related` denial counter.

## Amended 2026-12-27 (`plan-agent-memory.md` Phase 5, P5-1; `spec-shared-memory.md` "Phase 5 decisions")

- `search/` marks source `agent-beliefs` results `unverified: true`, `origin: "agent_belief"` (P5-D2); `loadUnverifiedSources` always includes it, independent of `SEARCH_UNVERIFIED_SOURCES`. Viewer filtering is unchanged (org beliefs visible to all, private ones to their owner).

## Amendment 2026-12-29: memory groups (G0; proposed, nothing built)

Source: `docs/specs/spec-shared-memory.md` "Phase G decisions" and `docs/plans/plan-memory-groups.md`. `QueryContext` gains an optional `viewerGroups` (server-injected, never from the wire; absent means none). The group set is appended to the cursor filter hash after the viewer, as the sorted set and only when non-empty, so every groupless cursor hashes byte-identically; a cursor minted before a membership change fails `filter_hash`. The single mapping to the indexing read ports defaults only to `[]`. `MemoizingReranker` and the ranking-policy `WeakMap` are unaffected (candidates are filtered first).

## Amendment 2026-12-29: memory groups, visibility core (plan-memory-groups.md G2; built)

`QueryContext.viewerGroups?: readonly string[]` is set from the principal only (`mcp-server` `buildQueryContext`); a wire group field is rejected. Every `search/` use case maps it to the required `viewerGroups` of the indexing request (`?? []` only, never a non-empty default; a viewer-less request carries `[]`). `computeFilterHash` appends the sorted, deduplicated group set only when a viewer exists and the set is non-empty, so groupless hashes are byte-identical to the pre-groups ones and a cursor minted under one set fails `filter_hash` under another (a membership change revokes pagination). `lookupSourceMarks` carries the set to `HitSourceLookup`. Pinned by `laws/cursor-viewer-binding.test.ts` and `memory_viewer_isolation`.
