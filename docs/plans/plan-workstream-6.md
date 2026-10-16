# Plan: Adaptive query routing and multi-query expansion (Workstream 6)

**Status: Built, opt-in (both switches default off); Phase 4 and Phase 7 measurements NOT RUN, awaiting D9.** Sequences `docs/roadmap.md`'s 2026-10-11 entry, Workstream 6 only (gap 6,
"Adaptive query routing & multi-query expansion"), into 8 phases. Requirements source: that roadmap
entry plus `docs/specs/spec-search.md` "Query planning". There is no PRD; this plan decides nothing
the roadmap, `spec-search.md`, `spec-mcp-server.md` or `docs/rules/architecture.md` has not, and the
choices it had to make are recorded below as **Decisions** (recommended answers, the owner may
override) and carried into the spec amendment in Phase 1 before any code. Built against
`docs/rules/architecture.md` (rules 3, 5, 10, 12, 13, 14 matter most) and `docs/rules/rule-testing.md`
(pyramid; rule 7 real dependencies for adapter tests; rule 10 dedicated test DB), in the format of
`plan-workstream-5.md` / `plan-workstream-4.md`. Every "current state" claim was checked against the
tree on 2026-10-15.

**Why now:** Workstreams 2-5 are landed, so the eval spine (`tools/golden-set-search-eval.ts`) can
judge a retrieval-plan change before it defaults on, and Workstream 4's/5's opt-in-first,
owner-approves-the-default posture is the precedent. **No search default changes**: every
retrieval behavior ships behind a kill switch that is off, and a default flip needs a recorded eval go
and explicit owner approval. **One deployment-visible exception, owner-approved as D11:** Phase 2A adds
`SEARCH_INFER_CONTEXT` to the `docker-compose.yml` allowlist, which turns inference on for any compose
deployment that already has the variable set in Doppler (it was silently ignored before); Phase 2A
audits and names those deployments first, and leaves the line out if no owner go is available.

**Read this before approving any measurement phase (Phases 4 and 7).** The `.01` go bars cannot be
resolved on this fixture as a first draft would have written them. The paired per-query NDCG@10 delta
between two retrieval arms has an SD of roughly .1-.3 (per-query scores are bounded 0-1 and mostly 0
or 1), so the 95% CI half-width is `1.96 x SD / sqrt(n)`: ~.018 at SD .1 and the full 121-query set,
~.036 at SD .2, both wider than .01, and repeats with fresh seeds average away *seeding* noise only,
not this query-sampling variance. A `.01` bar needs `n = (1.96 x SD / .01)^2` queries: ~384 at SD .1,
~1,540 at SD .2 (these are the 50%-power counts; at the 80% power the protocol uses, `n_required = (2.8 x SD / bar)^2`
is ~784 at SD .1 and ~3,136 at SD .2, which is the binding figure). **D9** therefore makes Phase 1 compute the real SD, MDE and `n_required` on the
existing fixture before any live run, and forces an owner decision (add labelled queries, or accept
that a run can only return NO-GO or UNRESOLVED) before Phases 4 and 7 spend LLM time. The
measured mix (`estimateRoute` over `tools/fixtures/golden-set-queries.json`, 121 queries, re-run
2026-10-16) is lookup 18, standard 76, complex 27, with 13 of the 30 `symbol` queries landing on
`lookup` (the earlier rough estimate of ~31 `complex` / ~20-30 `lookup` did not reproduce). Both
`lookup` and `complex` are under A6's 30-query floor and far under `n_required`, so the `complex`
gain bar and the `lookup` regression bar are **capped UNRESOLVED** unless the owner adds queries.

## Grounding and corrections (verified against the code)

- **The planner today makes exactly one decision.** `QueryPlanner.plan`
  (`packages/search/src/domain/query-planner.ts:160-167`) returns `strategy: isSymbolLike ? "raw" :
  "hyde"`, `isSymbolLike`, `isQuestionShapedSeekingQuestions`. `QueryClassification` has two fields
  (`:20-30`); `RuleBasedClassifier` is the only implementation and the seam
  (`QueryClassifier`) already exists, search/domain-internal, so extending it is additive.
- **Every non-symbol query pays one LLM round trip, whatever its shape.** `Search.resolveVector`
  (`search.ts:~757-815`, `resolveVector`) calls `queryRewriter.hypotheticalAnswer` for every `strategy === "hyde"`
  query, under `HYDE_TIMEOUT_MS` (2 s, `hyde-timeout.ts`), then embeds the hypothetical. A two-word
  keyword lookup gets the same call as a multi-hop question. The roadmap's "cheap path" is therefore
  real: the avoidable cost is the whole LLM call plus its embed.
- **Overfetch is shape-blind.** `computeOverfetchLimit` (`packages/search/src/app/overfetch.ts`): `limit x 5`, floor 50, cap
  500, applied at `search.ts:~267-272`, with `SearchDeps.overfetchFactor/Floor/Cap` already
  injectable. A reduced budget for lookups is a different input to the same pure function, not new
  logic.
- **Stage 1 runs on every page, stage 2 only on page 1** (`search.ts:~241`, `resolvePageState`
  `:~460`). Anything routing decides from query text alone is recomputed identically on
  continuation pages (the cursor's `queryHash` already forces the same text,
  `assertQueryConsistent`); anything that needs an LLM call or an extra arm must be cursor-carried
  or re-derived deterministically. This is the load-bearing constraint on multi-query.
- **The cursor carries exactly one vector.** `packages/search/src/domain/cursor.ts`: payload
  `lengthPrefixed(meta) + packed CURSOR_VECTOR_DIMENSIONS x float32` (the constant `= 384`, `:38`, is
  unchanged by this plan, D6), `decodeCursor` requires
  `vectorBuffer.length === CURSOR_VECTOR_DIMENSIONS * 4` (`unpackVector`).
  Multi-query retrieval needs every arm's input on page 2+ (an LLM rewrite is non-deterministic, so
  the texts cannot be regenerated; D6 carries them and re-embeds), so the cursor must grow. Optional meta fields already follow an
  omit-when-default, absent-field-compatible convention (`EncodeCursorOptions`); the vector section
  has no such convention yet (D6 adds one: a trailing extension section).
- **The `QueryRewriter` port already has the precedent for widening one LLM call.**
  `hypotheticalAnswer(question, tenantID, opts?: { infer?: boolean })`
  (`enrichment/src/domain/ports.ts:43-54`) and `layer5-hyde.ts` add `inferredContext` to the same
  prompt/response and **silently drop malformed fields** (untrusted-output posture, A3/A4 of
  `plan-context-intelligence.md`); `search/app` drops the field when its flag is off even if the model
  emitted it (inside `resolveVector`, `search.ts:~757-815`, the `infer` branch). Multi-query rewrites reuse that exact shape, no new port method.
- **The retrieval seam takes one vector and one query text.** `IndexQuery.searchCandidates`
  (`search.ts:~277`) takes `vector` + `queryText` (the lexical arm's text when
  `INDEXING_HYBRID_RETRIEVAL` is on). N-vector retrieval is N port calls (rule 12: each wrapped like
  a remote call, `callWithOneRetry`), not a port change.
- **Observability already carries a `hyde` label and per-stage outcome fields.**
  `onQueryOutcome` (`dtos.ts`, wired `main.ts:~3205-3215`) records `search_query_duration_ms{hyde}`;
  `result.plan` is internal-only on the wire (`mcp-server/src/app/search-tool.ts:134-145` only logs
  `plan.inference`), so a new plan field changes no `knowhow_*` wire shape.
- **The eval spine builds `Search` itself and must mirror new knobs.** `tools/golden-set-search-eval.ts`
  constructs `QueryPlanner(new RuleBasedClassifier())` (`:1644`) and reads
  `SEARCH_INFER_CONTEXT`/`SEARCH_RERANK_*` from env (`:1619-1735`). `tools/` cannot import
  `apps/server`'s composition root (`tools/eval-support.ts` documents this and mirrors config with a
  parity test), so each new knob needs a mirrored parse plus parity test.
- **With the default no-LLM stand-in, HyDE always falls back to raw**, so the harness cannot show
  either feature's effect: both change behavior only when a real rewriter answers. A live run
  (`GOLDEN_SET_LLM_PROVIDER=lm-studio|bedrock`) is the only informative arm; the stand-in run proves
  "off is byte-identical" and nothing else. Phases 4 and 7 are therefore local-only measurement
  runs, as `plan-workstream-3.md` Phase 6 and `plan-workstream-5.md` Phase 4 were.
- **`docker-compose.yml` has an explicit env allowlist** (an unlisted variable is silently ignored);
  `SEARCH_INFER_CONTEXT` is not listed there (verified 2026-10-15: the `SEARCH_*` block lists
  `SEARCH_RERANK_ENABLED`, `SEARCH_INCLUDE_SUMMARIES`, overfetch/HyDE/limit/ranking keys only), so the
  infer x multi-query combination cannot even be set in a compose deployment. It is a one-line
  omission in a block Phase 3 also edits, so **Phase 2A fixes it** (allowlist line plus an entry in
  `apps/server/src/compose-search-switches.test.ts`, the guard to extend, D11, **Phase 2A**).
- **`search_query_duration_ms` consumers (grepped 2026-10-15, whole repo excluding `node_modules`):**
  defined only at `apps/server/src/main.ts:~3133`; referenced in `packages/search/src/app/dtos.ts` and
  `search.test.ts` (comments), `docs/specs/spec-search.md` (~783, ~810), `docs/roadmap.md`, and prior
  plans. No dashboard JSON, alert rule or `docs/ops`/`infra/` reference exists in the repo; Grafana
  content is external to it, so a dashboard or alert built on the existing series cannot be ruled out.
  Hence D8 below keeps that series unchanged.
- **Search construction sites** (re-grep before Phase 3): `apps/server/src/main.ts`
  (`~3057`/`~3143-3215`), `apps/server/src/tooling/wiki-admin-cli.ts` (`~605`),
  `tools/golden-set-search-eval.ts` (`~1700`). Wiki shares the same `Search`, so a switch also changes
  wiki search; Phase 3 verifies that explicitly (Workstream 4's lesson).
- **The dense arm is the scale cost multi-query multiplies.** The shipped dense statement seq-scans
  `embeddings`: p50 328 / 922 / 2057 ms at 50k / 200k / 500k chunks (roadmap Workstream 5 Phase 1; 1082
  ms at 200k, limit 50, in its Phase 4 table), versus <= 36 ms p95 at 500k with the opt-in ANN statement
  (`INDEXING_HNSW_EF_SEARCH` / `INDEXING_HNSW_ITERATIVE_SCAN`, `hosting.md` Decision 9), which is itself
  a NO-GO as a default (recall floor unmet, small tenants short-filled). Multi-query issues N+1 of these
  per search. The golden tenant (364 chunks; the planner drives it from the tenant btree) cannot show
  this, so Phase 7 measures it with `tools/dense-arm-scale-check.ts` (D10).
- **`next_cursor` is agent context, not just a transport string.** Today's cursor is one 384 x float32
  vector (1,536 B) plus ~150-250 B of meta, ~2.4 KB base64. `mcp-server` returns it to an LLM agent
  verbatim, so every byte is tokens against `spec-axi.md`'s ~49.8% response-token reduction. (The
  `tools/golden-set-mcp-payload-eval.ts` measurement uses a placeholder `next_cursor` string, `:164`, so
  that figure never included a real cursor.) This is why D6 weighs cursor size, not only transport limits.
- **Cursor decode facts (verified `packages/search/src/domain/cursor.ts`: `unpackVector` `~248-259`, `decodeCursor` `~372-421`, it passes everything after `metaEnd` straight to `unpackVector`).**
  `decodeCursor` reads only named meta keys and **silently ignores unknown ones**; `unpackVector` requires
  `vectorBuffer.length === CURSOR_VECTOR_DIMENSIONS * 4` exactly (loud rejection of any trailing bytes);
  and it does **no finite-number check** on the unpacked float32s (no `isFinite`/`NaN` handling in the
  file), so a forged NaN/Infinity vector reaches pgvector today for the primary arm.
- **`parseOptionalPositiveInteger` rejects 0** (`apps/server/src/config/parse-number.ts`, `value < 1`
  throws, by design), and no non-negative variant exists (grepped 2026-10-15).
- **Provider-contract tool already has Layer 5 fixtures.** `tools/provider-contract-check.ts` defines four
  `layer5-infer` fixtures and calls `enricher.hypotheticalAnswer(question, tenant, { infer: true })`
  (`:146`); it has no unit-test file. `llm-usage/src/domain/call-site.ts` fixes the method-to-site map
  `hypotheticalAnswer -> layer5_hyde` and the call site is set inside the enrichment adapter, so widening
  the same call with `expand` needs no `CallSite` change.

## Decisions taken (recommended answers; override by editing before Phase 1)

- **D1: kill switches are two independent opt-in env vars, both default off.**
  `SEARCH_ADAPTIVE_ROUTING` (`=== "true"`, the `SEARCH_INFER_CONTEXT`/`SEARCH_INCLUDE_SUMMARIES`
  convention) and `SEARCH_MULTI_QUERY` (integer `0-3` extra rewrites; unset or `0` = off; `> 3` or
  non-integer is a startup error). A third variable, `SEARCH_MULTI_QUERY_CONTINUATION_MAX` (D6), is
  an operational rollback aid only, never required: unset, it defaults to `SEARCH_MULTI_QUERY`, so an
  operator who never touches it has two knobs. **`0` is a valid value, so `parseOptionalPositiveInteger` (rejects
  `< 1`) cannot validate it**; Phase 6 adds a sibling `parseOptionalNonNegativeInteger(name, raw)` in
  `parse-number.ts` (same delegate-to-`parseOptionalNumber` shape, range `>= 0`, unit-tested: unset and
  blank => `undefined`, `0`, `3`, `-1`, `1.5`, `"x"`), and the upper bound is checked against the
  enrichment-exported `MAX_QUERY_REWRITES` (Phase 5). Independent so each is measured, shipped and
  rolled back alone. Both under `search.config.ts`'s own `SEARCH_*` namespace (rule 13), consumed as
  `SearchDeps` fields (rule 5).
- **D2: routing is a deterministic, rule-based extension of the existing classifier; no new LLM
  classification call.** `QueryClassification` gains `route: "lookup" | "standard" | "complex"`;
  `QueryPlan` gains the same field. **`route` is optional on `QueryClassification`** (absent is read
  as `"standard"`), so existing test fakes (`fixedClassifier` in `search.test.ts`,
  `fixedRawClassifier` in `synthesize-answer.test.ts`, `query-planner.test.ts`) and any alternate
  `QueryClassifier` compile and behave unchanged; Phase 2 re-greps fakes before editing. Rule: **lookup** = not symbol-like, not question-shaped, at most 4
  whitespace tokens, no multi-hop marker; **complex** = at least 12 tokens, or a multi-hop marker
  (`and`/`versus`/`vs`/`compared`/`between`/`relationship`/`impact of`...), or more than one `?`;
  everything else **standard**. Thresholds and marker list are exported named constants
  (judgment, not normative: the rule that *routing never chooses HyDE for a symbol-like query* stays
  normative). A learned classifier remains the documented future implementation of the same seam.
- **D3: the lookup route = raw embed (no HyDE call) + reduced overfetch. Reranking is unchanged.**
  `strategy` is forced to `"raw"`, `hydeFallback` stays `false` (nothing failed), overfetch uses, per field,
  `min(configured, lookup constant)`: factor `min(overfetchFactor ?? 5, 2)`, floor
  `min(overfetchFloor ?? 50, 20)`, cap unchanged (an operator-lowered factor or floor never yields a
  larger lookup pool than standard; tested in Phase 3). **Reachable pagination depth shrinks accordingly**:
  `computeOverfetchLimit(limit, 2, 20, cap) = max(20, 2 x limit)` candidates, so `limit` 10 reaches ~20
  candidates (2 pages, `has_more` false after page 2 unless the pool is full) instead of ~50 (5
  pages); `limit` 15+ is above the floor and gets `2 x limit`. The cursor's `after` marker and
  `rerankApplied` scale walk that same smaller ranked pool. **`rerankTopN` minted for a lookup page 1
  is `min(configured rerankTopN (30), ranked pool actually returned)` (`rerank()` windows
  `ranked.slice(0, rerankTopN)`; `actualRerankTopN = rerankResult.windowSize` is what `buildNextCursor`
  mints, `search.ts:~362/388`)**: for `limit` 10 the pool is at most 20, so the minted value is at most
  20 (equal to the pool size, e.g. 20 for a full pool), not 30. Page 2 reproduces it because it
  re-runs stage 3 with the same vector, the same `queryText` and the same overfetch limit, so
  `assertRerankWindowConsistent(cursorRerankTopN, actualRerankTopN)` compares equal. **The lookup route
  is carried on the cursor (D6, extension-section `route: "lookup"`, omitted otherwise)**: a continuation
  derives its overfetch tuple from the cursor, never from `SEARCH_ADAPTIVE_ROUTING` or the recomputed
  route, so a restart that flips the switch between page 1 and page 2 cannot grow the pool (20 -> 50)
  and shift `after.score` / the rerank window. (Without the carry, page 2 under routing off would
  windows 30 vs a minted 20 and be rejected `rerank_window`, or, with rerank not applied, silently
  shift the margin.) Accepted and
  recorded as a limitation in the spec amendment: lookup queries are short-answer by construction;
  Phase 4 measures the effect (go bar). **Shared `Search` consumers:** wiki and `SynthesizeAnswer`
  call the same `Search.execute`. `SynthesizeAnswer` (`synthesize-answer.ts:119`) consumes only the
  returned page (`opts.limit` results, then `minSources`/`minScore` floors), never the overfetch
  pool, so a 20-candidate pool is only a ceiling on page depth, not on answer context; Phase 3 adds a
  unit case (routing on, lookup query, `SynthesizeAnswer` still receives `limit` sources) rather than
  assuming it. **Interaction with `SEARCH_INFER_CONTEXT` (decided):** the lookup route skips the
  planned-path LLM call, which is also what carries query-context inference (components and the
  past-only `historical` marker, `resolveVector`'s infer branch, `search.ts:~757-815`), so with routing on a lookup query is forced
  `inferenceOutcome: "nothing"` whatever `SEARCH_INFER_CONTEXT` says, changing `W_components` and
  temporal widening for those queries independent of the HyDE saving. Decision: **inference is
  knowingly forgone on the lookup route** (lookup queries are <= 4 tokens with no multi-hop marker,
  the least likely to carry components/temporal intent; a rewriter call without the hypothetical
  would erase the latency saving). This is recorded in the spec amendment, and Phase 4 measures it
  rather than assuming it (see Phase 4: paired comparison with `SEARCH_INFER_CONTEXT` off and on,
  temporal/components strata reported). Skipping the cross-encoder on lookups is explicitly **not**
  in this plan (the reranker is ~0.6 s and a quality lever; it is tracked as a follow-up measurement,
  Out of scope). `standard` and `complex` take today's pipeline byte-for-byte when routing is on.
- **D4: multi-query = per-arm retrieval, fused by max `base_score` per ref, before ranking.** The
  planned-path LLM call additionally returns up to `N` paraphrase rewrites (same call, same prompt,
  `opts.expand: N`, A4 precedent). Search embeds the original-or-HyDE vector plus each rewrite, issues
  `N + 1` `searchCandidates` calls, unions candidates by `ref` keeping the highest `baseScore`, then
  hands the union to the unchanged `RankingPolicy`. **Post-fusion truncation (bounds the pool):**
  each arm is called with the same `overfetchLimit`, so a raw union could reach `(N + 1) x
  overfetchLimit` (up to 2000 at the cap of 500), breaking every downstream assumption (rerank
  window, page count, cursor `after` reasoning). `fuseCandidateArms(arms, overfetchLimit)` therefore
  sorts the union by `baseScore` desc with `ref` asc as the deterministic tie-break and keeps the top
  `overfetchLimit`. The ranked pool is then at most the documented cap, the same bound as a
  single-arm search, and a pure function of (primary vector, rewrite texts, the deterministic local
  embedder, corpus, filters), so page 2 rebuilds the identical pool and `after`-marker walk.
  `baseScore` is the raw cosine produced inside `indexing/`'s arm query *before* any `RankingPolicy`
  multiplier; fact-context and supersession filtering act as row filters inside each arm (a row is in
  or out for an arm), never as score rewrites (Phase 6 asserts this by reading the adapter and with an
  integration case). **Every arm passes the ORIGINAL query text as `queryText`; only the `vector`
  differs per arm.** What a continuation page needs from the rewrites is decided in D6 (the TEXTS are
  carried and re-embedded, not the vectors). **Determinism caveat:** "page 2 rebuilds the identical pool"
  holds for the shipped exact statement only. With the opt-in ANN statement under
  `hnsw.iterative_scan = relaxed_order` (roadmap Workstream 5, limit 2) ordering at equal distances is
  not deterministic across executions, so the ANN x multi-query combination must not be assumed
  stable across pages; the spec's Pagination text states it and Phase 7 reports page-2 pool equality
  for that configuration rather than claiming it. Max-score (not RRF) because, **with
  `INDEXING_HYBRID_RETRIEVAL` off**, `baseScore` is a cosine and max keeps it on the scale
  `RankingPolicy`'s multipliers, the cursor's `after.score`, and the rerank blend were all built on
  (`rerank-blend.ts`, `cursor.ts` scale checks): RRF would be a third score scale.
  **Heterogeneous arms are attributed, not assumed comparable.** The primary arm is a HyDE
  answer-vector (answer-like text) while extra arms embed paraphrased questions; their cosines against
  chunks are not identically distributed, so max-over-arms can systematically favour one shape. Filters
  making arms comparable is not the same as scores being comparable. `fuseCandidateArms` therefore also
  returns, per fused pool, how many rows each arm won, and which arm won each returned top-`limit` row;
  that is carried as internal-only `result.plan.armWins` and in the harness artifact, and Phase 7
  reports the won-share per arm (primary vs extras) as a diagnostic, not a bar, so a no-go can be
  attributed to arm skew rather than read as "multi-query does not help".
  **Hybrid x multi-query is unsupported and forbidden.** With hybrid on, the adapter returns an
  RRF-fused `baseScore` normalized into (0, 1], an opaque monotone value (roadmap Workstream 3); a
  per-arm-normalized score makes every arm's top row ~1.0 and max-fusion discards cross-arm
  comparability. `main.ts` fails startup with a clear error when `SEARCH_MULTI_QUERY > 0` and
  `INDEXING_HYBRID_RETRIEVAL === "true"` (a cross-config check at the composition root, the only place
  both namespaces are visible, rule 5/13); `tools/golden-set-search-eval.ts` mirrors the same check
  with a parity test, and Phase 7 runs with hybrid explicitly off. Making them compose (rank-based
  fusion across arms) is a follow-up, not this plan. Rejected alternative: averaging vectors into one
  centroid (no cursor change, but it is not "fused at ranking" and blurs distinct intents); it stays
  the documented fallback if Phase 6's measured cursor cost or re-embed cost is judged unacceptable
  (D6).
- **D5: multi-query applies only where a rewriter ran.** Never to symbol-like/raw queries, never on
  continuation pages (they reuse the cursor-carried rewrite texts, D6). **`route` is consulted only when
  `SEARCH_ADAPTIVE_ROUTING` is on.** With routing off, `route` has no behavioural effect and
  multi-query applies to every `strategy === "hyde"` query (a would-be lookup query is hyde-strategy
  then, and gets expansion); with routing on, it applies to `route === "complex"` only, never to
  `lookup` (which skips the rewriter).
- **D6: cursor extension is additive: one optional trailing extension section carrying rewrite
  TEXTS (re-embedded on continuation), not vectors.** Three designs were weighed against an agent-facing
  token budget, not only transport limits:

  | Design | `next_cursor` size, base64 (today ~2.4 KB) | Page 2+ cost | Verdict |
  |---|---|---|---|
  | Carry extra vectors | +2.05 KB per extra (1,536 B each): N=1 ~4.5 KB, N=2 ~6.5 KB, N=3 ~8.6 KB | zero embedder calls | rejected: ~+1.2-1.5k estimated agent tokens per extra of high-entropy base64, per page |
  | Carry rewrite texts + re-embed | typical (90-char rewrites) +0.15 / +0.3 / +0.45 KB at N=1/2/3; legit worst case (A4 caps 3 x 300 chars) ~+1.2 KB | <= N local embeds | **recommended** |
  | Centroid of arm vectors | +0 | none | documented fallback (blurs intents, D4) |

  The byte figures are arithmetic; the token figures are estimates. Phase 6 measures real minted
  cursors at N = 0..3 with `XenovaTokenCounter` (a BERT-wordpiece proxy, not the calling agent's
  tokenizer; the proxy and its limits are stated with the numbers) and writes bytes and tokens per N
  into the spec amendment (Phase 1 writes the figures there marked **arithmetic estimates, not
  measurements**; Phase 6 owns and replaces them with the measured table); Phase 7's go bar has a
  cursor line. **What is given up:** the "zero
  embedder calls on page 2" property, replaced by `<= N` local, deterministic embeds on the carried
  texts. Recorded limits: (a) an embedder model change between pages is already a hazard for the
  carried primary vector; (b) float differences across heterogeneous CPUs could reorder exact
  near-ties between replicas (accepted; a unit/contract test on the embedder adapter embeds the same
  text twice in-process and asserts an equal vector, Phase 6); (c) **a failed re-embed on a continuation page is
  `SearchUnavailable`, never an A3 drop**, because silently dropping an arm rebuilds a different pool
  and shifts `after`; only page 1 drops an arm (A3) and only the texts of arms actually used are
  minted. **The same rule covers retrieval:** on a continuation page, a failed `searchCandidates`
  call (after `callWithOneRetry`) for ANY arm, extra or primary, is `SearchUnavailable`, never an A3
  drop, for the identical reason (a pool rebuilt without that arm shifts `after`). A3's drop applies
  to page 1 only. **Layout:** meta gains optional `ext: <byte length>` (omitted when 0); the `ext` bytes sit
  after the primary packed vector and are UTF-8 JSON `{ "route"?: "lookup", "rewrites"?: string[] }`.
  The decoder reads exactly `CURSOR_VECTOR_DIMENSIONS * 4` vector bytes, then requires the remainder to
  equal `ext` exactly (absent means 0, as today), `ext <= 4096`, only those two keys, `route` literally
  `"lookup"`, `rewrites` 1-3 strings trimmed to 1-300 chars; anything else is
  `InvalidCursorError("malformed")`; the existing payload checksum covers the new bytes unchanged.
  **Why a trailing section, not two new meta keys:** unknown meta keys are silently ignored by an older
  replica (verified, Grounding), which would then continue with the standard pool and either reject
  `rerank_window` or return a shifted page; trailing bytes break an older replica's exact vector-length
  check loudly (`malformed`), so a rolling deploy costs one rejected cursor, never a silently wrong
  page. `route` and `rewrites` share the section for that reason.
  **Continuation honoring of rewrites is bounded by a server-side cap, not by the decoder:** the
  effective cap is `SEARCH_MULTI_QUERY_CONTINUATION_MAX` (integer `0-3`; default = the configured
  `SEARCH_MULTI_QUERY` value, so `0` when the feature was never enabled; same fail-fast validation as
  D1). A decoded cursor with more `rewrites` than the cap is rejected `InvalidCursorError("malformed")`
  **before any embed or `searchCandidates` call**. Consequence for the shipped state (switch unset): a
  forged 3-rewrite cursor costs zero embeds and zero extra DB work, no amplification. Rollback story:
  to turn the feature off without breaking in-flight paginated sessions, set `SEARCH_MULTI_QUERY=0` and
  `SEARCH_MULTI_QUERY_CONTINUATION_MAX=<previous N>` for one cursor-lifetime drain window, then unset
  the latter (all three variables are in the Phase 6 compose-allowlist test list); skipping the drain costs a one-time `malformed` blip in `search_cursor_rejected_total`,
  never a silent wrong page.
- **D7: a default flip needs a recorded eval go AND explicit owner approval** (Workstream 4 Phase 6 /
  Workstream 5 Phase 4 convention). The go bars are fixed below, before any measurement.
- **D8: telemetry keeps `search_query_duration_ms` unchanged.** Adding a `route` label would change
  the series set of an existing instrument under any externally-built dashboard/alert (see the
  consumers grep above). Route latency goes on **new instruments**: histogram
  `search_route_query_duration_ms{route}` (`lookup|standard|complex|off`, `tenant` not repeated),
  histogram `search_query_arms`, and counter `search_query_arms_dropped_total` (Phase 6). The existing
  instrument's name, unit, labels and recording points are untouched; this is a deliberate non-change
  recorded in Compatibility. **The two duration series measure the same wall time under two names**:
  the `hosting.md` note (Phase 8) states they overlap, that the route series is the one to alert on,
  and that they must never be summed or double-counted. **Owner confirmation before Phase 3 ships:**
  whether any external dashboard/alert consumes `search_query_duration_ms`. If none, the cleaner
  alternative is one instrument with the `route` label (a single series, no overlap); the owner's
  answer is recorded here. **If no owner answer is available, the two-series design is the answer**
  (see "If no owner answer is available"); silence never blocks Phase 3.
- **D9: go bars are outcomes of a confidence interval, and the corpus must be able to resolve them
  (power first).** Each verdict is GO (non-inferiority: lower CI bound of the delta `>= -bar`; gain:
  lower bound `> 0` and point estimate `>= bar`), NO-GO (a demonstrated regression: a regression
  bar's *upper* CI bound `< -bar`; or a gain bar's upper bound `< bar`), or UNRESOLVED (the CI
  straddles: stays opt-in, no default flip, no claim either way). Phase 1 computes, on the existing
  fixture and before any live run, per route: the observed per-query paired delta SD, the CI
  half-width at the route's query count, `MDE = 2.8 x SD / sqrt(n)` (80% power, 95% two-sided) and
  `n_required = (2.8 x SD / bar)^2` for each bar. The SD estimate comes from two real paired no-LLM
  pairs the harness can already produce: a retrieval change that actually moves rankings (Workstream 3
  hybrid off vs on) and a seed-only pair; the larger SD is used. **Owner decision gate before Phase 4
  and 7 (recommended: 1):** (1) add labelled queries (A6) to reach `n_required` for the routes whose
  verdict matters, with the stated count written into this plan before the run; (2) run anyway,
  accepting that a route whose MDE exceeds its bar can only return NO-GO or UNRESOLVED and can never
  justify a default; (3) re-set that route's bar to its MDE as a recorded, owner-signed "relaxed bar"
  (not recommended: a .05 non-inferiority bar is a different claim from .01). **If no owner answer is
  available, Phases 4 and 7 are recorded NOT RUN, outcome UNRESOLVED, and no default changes** (see
  "If no owner answer is available").
- **D10: multi-query is not independent of the dense-arm statement; the interaction is explicit.**
  Multi-query adds N retrievals in waves of `ARM_CONCURRENCY` (A2): N=3 is 4 arms in two sequential
  waves of two, each wave ~2 s at 500k on the shipped statement (roadmap Workstream 5), and the search
  holds 2 pool connections. **Recommendation: enable multi-query only (a) together with the ANN
  statement (`INDEXING_HNSW_EF_SEARCH` and/or `INDEXING_HNSW_ITERATIVE_SCAN`, `hosting.md` Decision
  9), or (b) on deployments whose largest tenant is below the chunk count `T_max` that Phase 7's scale
  measurement shows stays inside its bar on the shipped statement.** No per-tenant size gate is built
  (the switch is process-global; a size gate is a new `indexing/` port and out of scope).
  Enforcement is a `main.ts` startup **warning** (not an error) when `SEARCH_MULTI_QUERY > 0` and
  neither HNSW knob is set, plus the `hosting.md` instruction. Option (a) inherits the ANN statement's
  own open limits (small tenants short-filled; recall unmeasured on real embeddings) and the plan does
  not call ANN a safe precondition; Phase 7 measures the combination and records the verdict **per
  configuration** (shipped statement below `T_max`; ANN statement), never as a blanket go.

- **D11: the `SEARCH_INFER_CONTEXT` compose-allowlist fix is an owner-approved, ungated behaviour
  change (recommended: approve).** It makes an already-shipped, already-measured switch settable in
  compose deployments. Rollback: unset the variable in Doppler and restart. Phase 2A **first audits**
  which deployments (dogfood, managed) have `SEARCH_INFER_CONTEXT` set in their Doppler configs, names
  them in the `CHANGELOG.md` entry, and the owner confirms each before the allowlist line merges. If
  the owner declines **or does not answer**, the line is left out, recorded as "pending D11" in the
  Phase 8 closure, and Phase 7's infer x multi-query measurement runs from the harness only. It lands
  as its own mini-phase and PR (Phase 2A), so no routing revert ever touches it.

## If no owner answer is available (default rules; the plan is executable unattended)

Several steps ask for an owner or an environment the implementer may not have. Silence is never a
blocker and never a go; each gate has a fixed default:

| Gate | Needs | Default when unanswered or unavailable |
|---|---|---|
| D8 external-dashboard question | owner | Keep **two series**: `search_query_duration_ms` untouched plus the new `search_route_query_duration_ms`. Record "owner not asked/answered; two-series default" in Phase 8. |
| D11 `SEARCH_INFER_CONTEXT` allowlist line | owner + Doppler audit of dogfood/managed | **Leave the allowlist line out**, record "pending D11" in the roadmap and the Phase 8 closure. The rest of Phase 2A (cursor hardening) still lands. |
| D9 add queries / accept UNRESOLVED / relaxed bar | owner | Phases 4 and 7 are recorded **NOT RUN, UNRESOLVED, no default change**. No live LLM run is started (~10 h, ~4,800 calls) without the recorded choice. |
| Phase 4's retained `pg_dump` seeded tenants | Phase 4 having run | Phase 7a does not run (Phase 7b, retrieval-only on a scratch DB, may still run if a scratch Postgres is available; otherwise it too is NOT RUN). |
| Any default flip (D7) | recorded GO + owner approval | No flip. Everything stays opt-in. |

**Executable with no owner input and no live LLM/provider:** Phase 1a, Phase 1b (tooling only; its
live-LLM and scratch-DB runs are manual), Phase 2, Phase 2A (hardening commit; the allowlist line only
with D11 go), Phase 3, Phase 5 (automated set), Phase 6 (automated set), and Phase 8 (closing with
"Phase 4/7 not run, awaiting D9" is a valid close). **Needs an owner answer or a live environment:**
D9 (Phases 4 and 7), D11's allowlist line, D8's confirmation (default applies without it), and every
item marked "manual/live" in the acceptance sections below.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls an implementer may override; none changes a module boundary.

- **A1: lookup-route overfetch constants (factor 2, floor 20) are fixed exported constants, not env
  vars.** They are measured in Phase 4; an env knob is added only if the sweep shows the value is
  deployment-specific. *Override:* `SEARCH_ROUTING_LOOKUP_OVERFETCH_*`.
- **A2: arms run with a per-search concurrency of `min(N + 1, ARM_CONCURRENCY = 2)`** (a small
  exported constant; waves of two, primary first), not an unbounded `Promise.all`. Each arm is its own
  `searchCandidates` call, i.e. its own tenant-scoped transaction on its own pooled connection
  (`SET LOCAL app.tenant_id` is per-transaction, architecture rule 9: arms never share a
  connection or transaction), released in the adapter's `finally`/rollback path when the arm
  rejects, so a failed arm cannot leave a transaction open while siblings are in flight (one test
  case, below). `callWithOneRetry` wraps each arm (worst case `2 x (N + 1)` = 8 queries per search,
  at most 2 holding connections at once, 30 s statement timeout). **Per-replica bound:** the `pg`
  `Pool` is `max` 10 (default; `main.ts:~550` sets none) shared with migrations, mcp-server, wiki and
  indexing jobs, and `connectionTimeoutMillis` is 5 s. Worst-case connections held by multi-query
  searches = `concurrent multi-query searches x 2`; five concurrent searches saturate the pool, after
  which extra arms time out and are dropped (A3) and only a primary-arm timeout surfaces as
  `SearchUnavailable`. Phase 6 records the measured concurrent-search headroom for the dogfood
  replica; fully sequential retrieval, or a lower N cap, is the fallback if that is insufficient.
  The scale dimension of this cost (what each arm costs on a large tenant) is D10's, measured in
  Phase 7.
- **A3: on page 1 only, a failed extra arm is dropped; the primary arm's failure is
  `SearchUnavailable`.** Rewrites are enrichment of recall, not the answer (the
  `attachRelatedEntities` degradation posture). **On a continuation page any arm failure (retrieval
  or re-embed, extra or primary) is `SearchUnavailable`** (D6): the carried cursor `after` marker
  only means something against the pool it was minted from.
- **A4: rewrites are validated in the enrichment adapter** (strings only, trimmed, `1-300` chars,
  deduplicated case-insensitively, equal-to-query dropped, capped at the requested `N`); a malformed
  field degrades to "no rewrites" and never fails the HyDE answer.
- **A5: neither flag enters the cursor's `filterHash`** (they change candidate recall, not filter
  semantics; same call as `plan-workstream-5.md` A5). Because the effective route (lookup) and the
  rewrite texts are cursor-carried (D3/D6), a mid-pagination restart that flips either switch cannot
  change a page-2 pool; the only residual is a cursor minted *without* the extension section before the
  switch was enabled, which continues exactly as it was minted (standard tuple). Recorded in
  Compatibility; the bounding test is Phase 3's "minted routing on, served routing off".
- **A6: the eval fixture's route mix is inspected in Phase 1, before any measurement, and every route
  needs `n >= max(30, n_required)` for a verdict (D9).** If a route has fewer, extra queries go in a
  separate `--queries` file following `plan-workstream-2.md` Phase 3's labeling protocol, not into the
  legacy fixture. If the owner declines, that route's verdict is recorded **UNRESOLVED, stays
  opt-in**, never a go.
- **A7: statistical protocol (fixed before measuring).** Reseeding SD is ~.009 ALL NDCG / ~.03
  symbol NDCG, and per-category LLM-free per-arm noise alone has swung .0046 to -.0117 (roadmap), so a
  single paired run cannot resolve a .01 bar. Each verdict uses **k >= 5 paired repeats** (fresh seed
  per repeat, the two arms paired on the same seed) and a **paired bootstrap 95% CI** (10 000
  resamples) of the per-route NDCG@10 / MRR delta, computed by the Phase 1 tooling. **The resampling
  unit is the query id, drawn once per resample and applied to every repeat**, so seeding variance
  and query-sampling variance are both inside the interval; repeats shrink seeding noise only and do
  nothing for query-sampling variance, which is bounded by `n` alone (D9, the callout above). Verdict
  rules are D9's three outcomes; a route with `< 30` queries is UNRESOLVED regardless of its CI.

## Scope

In scope:

- Spec amendments (`spec-search.md`; `spec-mcp-server.md` only as a recorded "no wire shape change",
  with cursor sizes) and harness support for routing/multi-query attribution, power calculation and
  live-LLM paired runs, plus the `tools/dense-arm-scale-check.ts` multi-arm extension (Phase 1).
- Route classification in `search/domain` (Phase 2); cursor non-finite hardening and the
  `SEARCH_INFER_CONTEXT` allowlist fix (Phase 2A, independent); the cheap path and its switch, config,
  telemetry, compose allowlist (Phase 3); routing verdict (Phase 4).
- `QueryRewriter` rewrite expansion (Phase 5); multi-query retrieval, fusion, cursor extension and its
  switch (Phase 6); multi-query verdict, including scale (Phase 7); doc closure (Phase 8).

**Out of scope** (with where each is tracked)

- **Skipping or shrinking the reranker on lookups**: separate measurement
  (`plan-cross-encoder-reranking.md` territory); follow-up row recorded in Phase 8.
- **A learned/LLM query classifier**: the `QueryClassifier` seam exists for it
  (`spec-search.md` decision log #11); not built here.
- **Caller-facing routing control** (a `knowhow_search` parameter to force a route): no wire change in
  this plan; revisit only if operators ask.
- **Flipping any default**: gated on D7.
- **Multi-query for `knowhow_related`/`knowhow_fetch`/wiki-only paths**: search pipeline only.
- **The `doc:<uuid>` sensitivity-filter debt** (roadmap Doc debt): pre-existing, surfaced, not fixed
  here. (The `SEARCH_INFER_CONTEXT` compose-allowlist omission *is* fixed, in Phase 2A, owner-gated.)

## Phase 1: Spec amendments, power table, then harness readiness (docs + tooling, no `packages/` change)

**Why first:** both features change a normative pipeline (`spec-search.md` stages 1-3 and
"Pagination"); the repo convention is spec before code (`plan-workstream-2.md` Phase 1,
`plan-workstream-4.md` Phase 1, `plan-workstream-5.md` Phase 2), and the go bars must be fixed before
a number exists.

**Split (the tooling is large and most of it may never run):** **1a** = the spec amendments, the
minimum env-parse mirror, the per-query paired diff and the **power table**; it gates the D9 owner
decision and is the only part Phases 2-3 and 5-6 depend on. **1b** = the remaining harness and scale
tooling (per-route aggregates, cross tab, bootstrap-CI verdict aggregator, call-count wrappers,
`dense-arm-scale-check.ts` multi-arm extension); it starts **only after D9 option 1 or 2 is recorded**
(Phases 4 and 7 are its only consumers). If D9 is unanswered, 1b is not built and Phases 4/7 are NOT
RUN (see "If no owner answer is available"). Items below are tagged **(1a)** or **(1b)**.

- **(1a)** `docs/specs/spec-search.md`: amend "Query planning" (route classification, rule + thresholds as
  judgment, the normative symbol-like-never-HyDE rule restated), "The Search pipeline" stage 3
  (reduced overfetch on the lookup route with the per-field `min(configured, constant)` rule; N-arm
  retrieval, max-score fusion, post-fusion truncation, arm-win attribution), "Pagination" (the D6
  extension section, the three-design comparison with byte and token size per N **labelled as
  arithmetic estimates until Phase 6 replaces them with measured values**, the texts-plus-re-embed
  decision and its given-up property, the continuation cap, the ANN `relaxed_order` determinism
  caveat), "Degradation"
  (extra-arm and rewrite failures on page 1; on a continuation page a failed re-embed OR a failed
  retrieval of any arm is `SearchUnavailable`, never a drop), the lookup route's forgone query-context
  inference (D3),
  "Non-functional" (latency/LLM cost deltas, and the D10 multi-query x dense-statement interaction
  with the `T_max` placeholder), decision log + the two new switches plus
  `SEARCH_MULTI_QUERY_CONTINUATION_MAX`, the lookup-route depth limitation (D3), the D9/A7 statistical
  protocol with the power table, the separate-rewrite-call fallback (Phase 5), and the hybrid x
  multi-query prohibition (D4). **Phase 1 owns the `spec-search.md` status line** (both switches
  recorded as opt-in/proposed); Phase 8 does not re-edit it, it only updates the
  roadmap/hosting/index/changelog entries and the decision-log verdict lines.
- **(1a)** `docs/specs/spec-mcp-server.md`: one amendment note recording **no wire shape change**
  (`result.plan` is internal-only; `knowhow_search`'s schema unchanged) and that `next_cursor`, an
  opaque string, changes length only when multi-query or the lookup route is active (sizes per D6),
  so a reader is not left to infer either.
- **(1a)** `docs/specs/spec-indexing.md` Layer 5 "When to apply": one sentence pointing at the route rule so
  the two specs cannot drift.
- **(1a)** `tools/golden-set-search-eval.ts` (+ `eval-support.ts` parity, tests): parse
  `SEARCH_ADAPTIVE_ROUTING` / `SEARCH_MULTI_QUERY` mirrored from `search.config.ts`'s rules, record
  the parsed values in the `--json` `environment`, and write per-query `route` into `queries[]`
  (needed by the power table). **(1b)** the rest of this bullet: wrap the
  rewriter to **count** `hypotheticalAnswer` calls and embed calls; record per-query `route` and the
  counts in the `--json` artifact's `queries[]` and `environment`; print a route-mix summary
  (`lookup/standard/complex` counts per `category`) so A6 is decided from data. With both switches
  unset the run, columns and JSON are unchanged apart from the added fields.
- **(1b)** **Per-route attribution (the existing aggregate rows are per fixture `category`, a hand-assigned
  stratum, not per computed route):** add `aggregateByRoute` (precision@10 / MRR / recall@10 /
  NDCG@10 plus per-route latency p50/p95, one row per distinct `route`) beside `aggregateByCategory`,
  printed and written to the `--json` artifact; and a paired-run diff that joins two artifacts by
  query id (`route`, per-route NDCG@10/MRR delta, per-route p95 delta, `hydeFallback` share, rewriter
  and embed call deltas, queries missing from either arm listed, not dropped), extending the
  existing off/on `paired` comparison (`:~1249-1275`). The Phase 4 and Phase 7 bars are computed
  only from this output.
- **(1b)** Mirror the hybrid x multi-query startup rejection (D4) in the harness's env parse, and
  `SEARCH_MULTI_QUERY_CONTINUATION_MAX` (D6).
- **(1b)** **Per-category x per-route cross tab** (printed and in `--json`): the golden set's `question`/
  `broad` strata reported per computed route, so a conceptual 3-token query with no interrogative
  lead (D2 routes it `lookup`/raw, the HyDE-benefits case) shows up as a regression in a specific
  cell rather than being averaged away.
- **(1a)** **Power table (D9), the minimal paired diff it needs:** join two `--json` artifacts by query
  id, emit per-query paired deltas, and compute the per-route **power table**; **(1b)** the repeat
  runner/aggregator that takes k paired artifacts and emits, per route, the delta, the paired
  bootstrap 95% CI (query-id resampling, A7) and the GO / NO-GO / UNRESOLVED outcome per bar. The power table
  holds: observed per-query delta SD, achievable CI
  half-width at the route's `n`, `MDE`, and `n_required` per bar (D9). It is **run on the existing
  fixture before any live run** (the two no-LLM pairs named in D9: hybrid off/on and a seed-only pair),
  and its output is pasted into the spec amendment and `docs/roadmap.md` so the owner's D9 decision
  (add queries, accept UNRESOLVED, or a signed relaxed bar) is made against numbers, not against this
  plan's estimates. Unit-tested with seeded RNG.
- **(1b)** **`tools/dense-arm-scale-check.ts` multi-arm extension (D10; tool only, no `packages/` change):**
  new flags `--arms 0,1,2,3` (extra arms per simulated search), `--concurrent-searches 1,5,10` and
  `--arm-concurrency 2` (mirrors A2's `ARM_CONCURRENCY`; a parity assertion against the search barrel's
  exported constant lands in Phase 6). Each simulated search issues N+1 `PgIndexQuery.searchCandidates`
  calls (distinct random unit vectors) in waves, the `--concurrent-searches` searches in parallel on one
  `pg` pool of `max` 10 (the production default), and reports per-search p50/p95 wall time, pool-timeout
  and dropped-arm counts, per size (`--sizes 50000,200000,500000` as today) and per statement (shipped,
  and the ANN statement when `--ef-search`/`--iterative-scan` are given). Pure helpers (wave scheduler,
  arg parse) unit-tested, the run is manual on the scratch DB per the tool's existing contract.

**Tests (pyramid):** unit (many): env-parse parity for both knobs (unset, `"true"`, `"TRUE"` rejected,
`0-3`, `4`, `"x"`, multi-query with hybrid on rejected), bootstrap CI (known fixture, seeded),
verdict outcome table (GO / NO-GO / UNRESOLVED at the boundaries; 29 vs 30 queries), power table
(known SD and n gives known MDE / `n_required`), cross tab, route-mix summary, counter wrapper counts,
per-route aggregate rows and latency percentiles, paired diff joined by query id (missing id on one
side, route differing between arms), scale-tool wave scheduler (in-flight never exceeds
`--arm-concurrency`, N+1 calls per search) and arg parse; no integration/e2e added (tooling).
**Observability & rollback:** none (docs/tooling). Rollback: revert.
**Acceptance (automated, required to merge):** **1a:** the amended specs state the rule, the switches,
the cursor change with sizes (arithmetic estimates, labelled), the D9 power table and the go bars
(Phase 4/7 below, verbatim); the power table unit tests pass; `pnpm` unit suites for `tools/` pass with
byte-identical output when both knobs are unset. **1b (only after D9 option 1 or 2):** the harness
reports the route mix, per-route metric/latency rows, a paired per-route diff, call counts and verdict
outcomes; scale-tool unit tests pass. **Manual/live (recorded when run, never blocks the phase):** the
power table run on the two real no-LLM paired artifacts (needs a seeded scratch DB) and its paste into
the roadmap; the scale tool's scratch-DB run.

## Phase 2: Route classification (pure domain, inert)

**Why next:** the cheap path and multi-query both consume `route`; a pure, fully unit-testable
function can land with zero behavior change.

- `packages/search/src/domain/query-planner.ts`: `QueryClassification.route`, `QueryPlan.route`
  (extends the existing types and `RuleBasedClassifier`; no new module). `QueryPlanner.plan` keeps
  `strategy` exactly as today; `route` is computed alongside and **not yet consumed**.
- Exported constants `LOOKUP_MAX_TOKENS`, `COMPLEX_MIN_TOKENS`, `MULTI_HOP_MARKERS` (named, not
  inline), reusing the existing token/regex idioms in the file (`hasSnakeCaseToken`'s atomic-capture
  note applies to any new regex: no backtracking-prone patterns on caller-controlled text).
- Before editing, grep every `QueryClassifier`/`QueryClassification` fake (`search.test.ts`,
  `synthesize-answer.test.ts`, `query-planner.test.ts`, `tools/`) and confirm they compile with the
  optional field unchanged.
- Barrel (`packages/search/src/index.ts`) re-exports the new type only if a composition root or the
  harness needs it (rule 14).

**Tests:** unit (many, extend `query-planner.test.ts`): each lookup/standard/complex boundary
(token counts 4/5, 11/12), question-shaped never lookup, symbol-like never lookup or complex
(normative rule preserved), multi-hop markers (case, punctuation), empty/whitespace, a
pathological long input (linear time), and a table asserting `strategy`/`isSymbolLike`/
`isQuestionShapedSeekingQuestions` are **unchanged** for every pre-existing test input. No
integration test (pure).
**Observability & rollback:** none; rollback is revert (nothing consumes the field).
**Acceptance:** existing planner tests pass unmodified; new route tests pass; `Search` behavior and
golden-set numbers are byte-identical.

## Phase 2A: Cursor hardening and `SEARCH_INFER_CONTEXT` allowlist (independent of routing)

**Why separate:** two unrelated, pre-existing fixes used to ride in Phase 3. They have no dependency on
`route`, and a routing revert must never undo them. Two commits/PRs, either mergeable alone, ahead of
Phase 3.

- **Forged-cursor vector hardening (own commit):** (the NaN/Infinity test cases must build the forged payload with a **valid** checksum, recomputed with the same unkeyed sha256-prefix `checksumOf`, else they are rejected as `checksum mismatch` and never exercise the finite check) `packages/search/src/domain/cursor.ts`
  `unpackVector` rejects any non-finite float32 (`Number.isFinite`, NaN/Infinity) with
  `InvalidCursorError("malformed")`, so a forged vector can no longer reach pgvector. Real minted
  vectors are finite, so no valid cursor is affected. Unit (`cursor.test.ts`): a NaN and an Infinity
  float in the primary vector each rejected `malformed`; a valid cursor decodes unchanged. A one-line
  behavioural note goes in a `CHANGELOG.md` `Unreleased` entry.
- **`SEARCH_INFER_CONTEXT` compose-allowlist line (D11, own commit, owner-gated):** one line in
  `docker-compose.yml` plus a `compose-search-switches.test.ts` entry. It newly makes an
  already-shipped switch settable in compose deployments, so a deployment that already has it set in
  Doppler (previously ignored) starts inferring query context on the restart that applies it. Before
  the line merges: audit which deployments (dogfood, managed) have it set, name them in a separate
  `CHANGELOG.md` behaviour-change entry, and record the owner's go. **No owner go available => the
  line is not merged and the roadmap records "pending D11"** (the hardening commit is unaffected).

**Observability & rollback:** none; each commit reverts independently (unset the variable in Doppler
and restart reverts the allowlist's effect without a code revert).
**Acceptance (automated, required to merge):** the new `cursor.test.ts` cases and (only with the D11
go) the compose allowlist test pass; full suite otherwise unchanged. **Manual (recorded when run):** the
Doppler audit and the owner's go.

## Phase 3: Cheap path behind `SEARCH_ADAPTIVE_ROUTING` (default off)

**Why next:** needs Phase 2's `route` (and lands after Phase 2A so the decoder it extends already has
the finite check); ships inert.

- `packages/search/src/app/search.ts`: `SearchDeps.adaptiveRouting?: boolean`. In
  `resolveVector`, when `adaptiveRouting === true && plan.route === "lookup"`, skip the rewriter and
  return the raw vector with `hydeFallback: false`, `inferenceOutcome: "nothing"` (same shape as the
  symbol-like branch). In `executeUnobserved`, choose the overfetch tuple from the route via the
  existing `computeOverfetchLimit` (constants `LOOKUP_OVERFETCH_FACTOR/FLOOR`, A1) **using, per
  field, `min(configured, lookup constant)`**: `factor = min(deps.overfetchFactor ?? 5, 2)`,
  `floor = min(deps.overfetchFloor ?? 50, 20)`, `cap = deps.overfetchCap ?? 500` (D3), so a
  deployment that configured a lower factor or floor never gets a larger lookup pool than standard.
  `result.plan` gains `route` (internal-only; `SearchResult.plan` shape in `dtos.ts`), and
  `SearchQueryOutcome` gains `route` for telemetry. Stage-1 planning still computes `route` on
  cursor-continued pages purely for telemetry (no behavioural effect when routing is off).
- `apps/server/src/config/search.config.ts`: `adaptiveRouting: process.env.SEARCH_ADAPTIVE_ROUTING
  === "true"`; `main.ts` threads it into `Search` and records the new histogram
  `search_route_query_duration_ms{route}` (`lookup|standard|complex|off`, D8; low cardinality, query
  text never in labels). The existing `search_query_duration_ms` is left untouched. The label is
  `off` whenever `adaptiveRouting` is off, whatever `plan.route` computed.
  `wiki-admin-cli.ts` and the eval harness are wired at every construction site (re-grep). The histogram is registered at the same `main.ts` site as `search_query_duration_ms` (~3133), and a unit attribute assertion pins the old series unchanged.
- **Cursor extension section, route half (D3/D6):** `cursor.ts` gains the optional `ext` trailing
  section with the `route` key (the `rewrites` key lands in Phase 6 on the same decoder);
  `buildNextCursor` mints `route: "lookup"` when the page-1 pool used the lookup tuple;
  `resolvePageState` returns it and `executeUnobserved` chooses the overfetch tuple from the cursor on
  continuation pages, so it is also what makes an older replica reject the cursor loudly (D6).
- `docker-compose.yml` allowlist gains `SEARCH_ADAPTIVE_ROUTING` (one line) +
  `compose-search-switches.test.ts` entry. (The forged-cursor hardening and the
  `SEARCH_INFER_CONTEXT` allowlist line are **not** in this phase: Phase 2A, so a routing revert never
  touches either, and "ships inert" below is literally true.) Phase 3 adds a `CHANGELOG.md`
  `Unreleased` routing entry.
- **Decoder split order (D6):** `decodeCursor` today hands everything after `metaEnd` to
  `unpackVector` and silently ignores unknown meta keys. The change must read and validate the meta
  `ext` length **before** splitting: take exactly `CURSOR_VECTOR_DIMENSIONS * 4` bytes for the vector,
  require the remainder to equal `ext` exactly, parse the remainder as the extension JSON, and only then
  call `unpackVector` on the vector slice. A cursor with an `ext` meta key but zero trailing bytes, and
  one with trailing bytes but no `ext` key, are both `malformed` (unit cases below).

**Tests (pyramid):** unit (many, `search.test.ts` fakes at ports only, real `QueryPlanner`/
`RankingPolicy` per rule 4): flag off => rewriter called for a lookup query exactly as today and
overfetch unchanged; flag on + lookup => rewriter **not** called, `plan.strategy === "raw"`,
`hydeFallback === false`, `searchCandidates` receives the reduced `limit`; flag on + standard/complex
=> identical call arguments to flag-off; flag on + lookup + `inferQueryContext: true` =>
`inferenceOutcome === "nothing"` and no rewriter call (the D3 forgone-inference interaction, pinned);
`SynthesizeAnswer` over a routing-on lookup query still receives `limit` sources (D3); symbol-like unchanged; continuation page recomputes the same
route and overfetch; **configured-overfetch property test:** for every `limit` in a grid and configured
tuples including factor 1 / floor 10 / cap 30 and factor 8 / floor 100, the lookup pool is `<=` the
standard pool for the same configuration (`min` per field); lookup-route pagination (D3): `limit` 10 =>
20 candidates, page 2 returns the remainder and `has_more` is false after it, page 3 returns empty,
`limit` 25 (above the floor) gets `2 x limit`; **minted `rerankTopN` for a lookup page 1 asserted equal
to `min(30, pool returned)` (20 for a full 20-pool, not 30)** and page 2 compares equal;
**"page 1 minted under routing on, page 2 served by a fresh `Search` (restart) with routing off"**:
the continuation still issues `searchCandidates` with `limit` 20 (not 50), returns the same
continuation items with no `InvalidCursorError`, and `after.score`/`rerankTopN` match (the bounded
damage test; fails if the route is not cursor-carried); the reverse (minted off, served on) keeps
the 50-pool; a pre-change cursor with no `ext` continues under the standard tuple; **cursor decode**
(`cursor.test.ts`): `ext` round-trip with `route`, `ext` length mismatch, unknown key, bad `route`
value and `ext > 4096` rejected `malformed`, **an `ext` meta key with zero trailing bytes rejected, and trailing bytes with no `ext`
meta key rejected**, a valid cursor unchanged byte-for-byte when `ext` is absent; the
`search_route_query_duration_ms` `route` value is `off` with routing off and the real route when on
and `search_query_duration_ms` attributes are byte-identical to today; config parse tests; compose
allowlist test lists `SEARCH_ADAPTIVE_ROUTING`.
Integration (few, real Postgres, rule 7/10): **one case in a new, small, dedicated file
`apps/server/src/__tests__/search-adaptive-routing.integration.test.ts`**, so a routing test is not
coupled to RAPTOR seeding (it reuses the real `Search`-over-`PgIndexQuery` construction pattern at
`raptor-summary-retrieval.integration.test.ts:~137`, by **copying** that Search-over-`PgIndexQuery`
construction into the new file; decided, not deferred; no edit to the RAPTOR suite): a second case in the same file builds `Search` the way `wiki-admin-cli.ts` does (routing on) and a lookup query through it returns results (the wiki-search acceptance line, so it is not manual-only); a `Search` built with `adaptiveRouting: true` returns the same
top ref as the routing-off `Search` for a short lookup query on the seeded corpus, and its page-1 cursor
continues on page 2; it runs against the dedicated test DB (rule-testing rule 10,
`assert-safe-test-postgres.ts`). The retrieval adapter and SQL are untouched, so
`pg-index-query.integration.test.ts` is re-run, not extended. E2E: none new (public entry unchanged).
**Observability & rollback:** `search_route_query_duration_ms{route}` makes the cheap path's
latency visible against `standard` without touching the existing series (D8); rollback is unsetting
the env var + restart (inert).
**Acceptance (automated, required to merge):** with the flag unset the full suite and golden-set
stand-in numbers are identical; with it set, the unit cases above and the new integration case pass and
wiki search (shared `Search`) still returns results on a lookup query (the named wiki-construction case above). **Manual/live (recorded when
run):** the D8 owner confirmation (default: two series, no block).

## Phase 4: Routing verdict (measurement, no production code)

**Why next:** needs Phase 3's switch and Phase 1's attribution; resolves D7 for routing.

- **Expected outcome stated up front:** on the 121-query fixture, option (2) (run anyway) is expected
  to return UNRESOLVED for the `lookup` regression bar (18 queries, `n_required` ~784+ at 80% power). **Adding
  queries is a hard precondition of the ~10 h seeding spend; this phase is not approved by default.**
  Sizing option (1): reaching `n_required` is hundreds of labelled queries on the `lookup` route
  (~784 at SD .1, ~3,136 at SD .2, 80% power) **plus answerable corpus documents for each**, per
  `plan-workstream-2.md` Phase 3's labelling protocol; the owner decides against that number.
- **Precondition: the D9 owner decision is recorded** (Phase 1's power table is in the roadmap and the
  owner chose add-queries / accept-UNRESOLVED / signed relaxed bar). **Without it this phase does not
  run: it is recorded "NOT RUN, UNRESOLVED, awaiting D9" and nothing downstream is blocked** (Phase 7a
  likewise; see "If no owner answer is available").
- **Inference interaction (D3):** the paired comparison runs in the deployed setting, with
  `SEARCH_INFER_CONTEXT` both off and on (switch-off vs switch-on within each), and reports the
  temporal and components strata separately, so the go bar is not computed only in a configuration
  the dogfood deployment may not run. A lookup-route regression confined to the inference-on arm is a
  NO-GO for that configuration.
- Live-LLM paired golden-set runs (`GOLDEN_SET_LLM_PROVIDER=lm-studio`, switch off vs on; **pair, do
  not reseed between the two arms of one pair**, per `plan-workstream-3.md`'s recorded lesson), **k >=
  5 repeats with a fresh seed per repeat** and the A7 bootstrap CI. Check the Phase 1 route mix first:
  fewer than `max(30, n_required)` `lookup` queries => that bar's outcome is capped at UNRESOLVED
  (A6/D9). Record NDCG@10 / MRR / R@10 overall, per `category`, per route and the category x route
  cross tab, p50/p95 latency, and rewriter calls avoided. **Keep the k seeded tenants** (a `pg_dump`
  per seeding on the scratch DB): query arms re-run deterministically against a seeded tenant, so
  Phase 7 reuses them instead of reseeding.
- **Go bar (fixed here, before measuring), computed from Phase 1's per-route paired diff and A7/D9's
  CI (CI bounds, never the point estimate alone):** GO requires overall and `lookup`-route NDCG@10
  and MRR non-inferior at `.01` (lower CI bound `>= -.01`, the Workstream 4 convention); overall p95
  latency not worse than the off arm; `lookup`-route recall@10 non-inferior at `.02`; page-2
  reachability for lookup queries recorded (D3: depth ~20 vs ~50 is an accepted limitation only if
  the metrics hold); and rewriter calls reduced by the measured lookup share. A demonstrated
  regression (upper CI bound below the bar) is **NO-GO**; a straddling CI is **UNRESOLVED**. Both
  leave the flag opt-in and the thresholds revisited rather than the bar.
- **Feasibility / cost (estimate, so the owner approves knowingly):** seeding is the dominant cost,
  ~2 h of local LLM time per Layers 1+2 seeding on this hardware (roadmap Workstream 3), so
  **k = 5 seedings is ~10 h wall-clock**; the two arms of a pair share each seeding, which is why 5
  suffice, not 10. Query time is small by comparison: 2 arms x 121 queries x 5 seedings = ~1,200
  rewriter calls (~1-3 s each, ~0.5-1 h) at roughly 100-200 input and 150-400 output tokens per call
  (~0.5M tokens, free on lm-studio, billable on bedrock). Adding labelled queries (D9 option 1)
  multiplies the query term, not the seeding term, but needs corpus documents that make the new
  queries answerable.

**Tests:** the run is the evaluation (local-only report, figures recorded in the roadmap); no new
automated test. **Observability & rollback:** the Phase 3 label; rollback = env override.
**Acceptance:** *Automated:* none (measurement phase). *Recorded when run:* `docs/roadmap.md` carries
the table and a GO / NO-GO / UNRESOLVED per bar; any default flip only on GO + explicit owner approval,
otherwise it stays opt-in. **"Not run, awaiting D9" is a valid terminal state** and does not block
Phase 8.

## Phase 5: Rewrite expansion in the enrichment adapter (inert)

**Why next:** the search side (Phase 6) consumes it; `enrichment/` owns the prompt and the untrusted
parse, so it lands and is tested alone.

- `packages/enrichment/src/domain/ports.ts`: `hypotheticalAnswer`'s `opts` gains `expand?: number`;
  `domain/dtos.ts` `HypotheticalAnswerResult` gains `rewrites?: string[]`. Omitted/`0` => today's
  prompt, result and call shape byte-for-byte (the `infer` precedent).
- `packages/enrichment/src/domain/ports.ts` also exports `MAX_QUERY_REWRITES = 3` (re-exported
  from the enrichment barrel; the single source for the adapter clamp and the config validation in
  Phase 6, rule 14). Verify with `lint:boundary` that consumers import it from the barrel only, never deep from `tools/` or `search/`.
- `packages/enrichment/src/adapters/llm/layer5-hyde.ts`: when `expand > 0` (the adapter itself
  clamps to `min(expand, MAX_QUERY_REWRITES)`, so a direct adapter caller cannot request more than the hard cap, and
  `normalizeRewrites` drops anything beyond the clamped `expand`), the same
  prompt additionally asks for `"rewrites": [...]`; a `normalizeRewrites` mirroring
  `normalizeInferredComponents` implements A4 (silently drop malformed, never throw, never invalidate
  the validated `answer`).
- No new port method, no new dependency; `tools/module-graph.json` unchanged.

**Tests (pyramid):** unit (many, `layer5-hyde` tests): `expand` omitted => prompt/result identical to
today (snapshot of the prompt string); well-formed rewrites parsed; non-array, non-string entries,
empty, over-length, duplicates, query-equal, more than `N`, hostile/oversized entries dropped; rewrites
absent with `answer` valid still returns the answer; combined with `infer: true`; **the chat-model
fake receives call site `layer5_hyde` with and without `expand`** (the ledger keeps attributing the
widened call to the same site; `llm-usage/src/domain/call-site.ts` needs no change). No integration
(fakes `ChatModel` at its port). **`tools/provider-contract-check.ts` is extended now, not deferred**
(verified: it already defines four `layer5-infer` fixtures and calls `hypotheticalAnswer` at `:146`):
a new fixture kind `layer5-expand` calls `hypotheticalAnswer(question, tenant, { infer: true, expand:
3 })` against the live provider and prints the parsed `rewrites` count and token usage beside the
`inferredContext` line, so a provider that cannot emit the widened JSON is caught by the existing
manual contract check. The tool has no unit-test file, so the fixture table is exported (or moved to
a small `provider-contract-fixtures.ts`) and a unit test asserts the `layer5-expand` fixture's shape
(kind, `expand: 3`, expected keys); the live run output is recorded in the phase report **when a live
provider is available, and does not gate the phase**.
**Documented fallback (recorded in the Phase 1 spec amendment so a Phase 7 no-go on `hydeFallback`
share has a defined next step):** if asking one call for both `answer` and `rewrites` raises output
tokens enough to push HyDE past `HYDE_TIMEOUT_MS`, rewrite generation becomes a **separate,
concurrent call issued only when N > 0**, keeping the page-1 critical path's HyDE call identical to
today (cost: one extra LLM round trip, which this plan otherwise avoids; own timeout, a rewrite
failure drops rewrites only). Not built here.
**Observability & rollback:** token cost is attributed through the existing `InstrumentedChatModel`
ledger (same call, tenantId already threaded); rollback is revert (nothing passes `expand` yet).
**Acceptance (automated, required to merge):** existing enrichment tests pass unmodified; new
parse/prompt/call-site tests and the `layer5-expand` fixture-shape unit test pass. **Manual/live
(recorded when run, non-blocking):** `tools/provider-contract-check.ts` against a live LM Studio/Bedrock
provider, `rewrites` count and token usage noted.

## Phase 6: Multi-query retrieval, fusion and cursor extension behind `SEARCH_MULTI_QUERY`

**Why next:** needs Phase 5's rewrites and Phase 2's `route`; ships inert.

- `packages/search/src/domain/candidate-fusion.ts` (new, pure): `fuseCandidateArms(arms,
  overfetchLimit)` unions by `ref` keeping the highest `baseScore`, then truncates to the top
  `overfetchLimit` by `baseScore` desc / `ref` asc (D4), deterministic regardless of arm order, and
  returns the per-arm win counts and per-row winning arm (D4 attribution). Unit-tested alone.
- `search.ts`: `SearchDeps.multiQueryRewrites?: number` (0-3). In `resolveVector`, when set and D5
  allows it, pass `{ expand: N }` alongside `infer`; embed each valid rewrite (embedder failure for an
  extra arm drops that arm on page 1, A3). Stage 3 issues `N + 1` `searchCandidates` calls (A2), each
  through `callWithOneRetry` at the A2 concurrency, then `fuseCandidateArms`, then the existing
  `rankingPolicy.rank`. The `rewrites` field is dropped here when the flag is off even if the model
  emitted it (the precedent is `plan-context-intelligence.md` A6, `resolveVector`'s infer branch, `search.ts:~757-815`, not this
  plan's A6). Page 1 mints only the texts of arms actually used.
- `packages/search/src/domain/cursor.ts` (D6): the `ext` section gains the `rewrites` key
  (`EncodeCursorOptions.rewrites?: string[]`, `DecodedCursor.rewrites`), strict validation exactly as
  D6 states, checksum unchanged; **no change to `CURSOR_VECTOR_DIMENSIONS` or the packed vector**.
  `resolvePageState` returns the carried texts; the continuation re-embeds them (`<= N` local embeds,
  failure => `SearchUnavailable`, D6) and never calls the LLM.
- **Compose allowlist (explicit):** `SEARCH_MULTI_QUERY` and `SEARCH_MULTI_QUERY_CONTINUATION_MAX` are
  added to `docker-compose.yml` and both listed in `compose-search-switches.test.ts`.
- Config/wiring/compose allowlist/eval-harness mirror as in Phase 3, **at every `Search`
  construction site including `apps/server/src/tooling/wiki-admin-cli.ts`**, each of which runs the
  hybrid x multi-query cross-config check (a shared helper exported from the config module, so the
  CLI cannot construct the unsupported combination) and the D10 startup warning;
  `SEARCH_MULTI_QUERY_CONTINUATION_MAX` is parsed in the same place with
  `parseOptionalNonNegativeInteger` (D1). `N` is validated against **one** `MAX_QUERY_REWRITES = 3`
  constant exported from the enrichment port module's barrel; the composition-root config imports it
  (it sees both namespaces, rule 5/13) and the enrichment adapter's clamp uses it, so there are no
  three independent `3` literals in enrichment, search and config. The scale tool's
  `--arm-concurrency` default gets a parity assertion against the search barrel's `ARM_CONCURRENCY`.
- **Telemetry and degradation signals (D8):** `SearchQueryOutcome` gains `queryArms` (1 + extras
  actually used) and `requestedArms`; the composition root records histogram `search_query_arms`
  (`queryArms`) **and counter `search_query_arms_dropped_total` (`requestedArms - queryArms`, added only
  when `> 0`, tenant label as the other search counters)**. A dropped arm does **not** change the
  `onQueryOutcome` zero-result / low-score classification (the primary arm still answers; the coverage
  signal means "the query found nothing", not "recall was reduced"); the counter is the signal that
  recall was reduced, and a sustained non-zero rate is the thing to alert on.
- **Cursor size measurement (D6):** a unit test mints real cursors at N = 0..3 (and a lookup-route
  cursor) with the synthetic worst-case texts and asserts byte length bounds (the ~2.4-4 KB figures).
  **Manual/live, recorded when run:** token counts per N via `XenovaTokenCounter` (needs the model
  weights) and a re-run of `tools/golden-set-mcp-payload-eval.ts` with a real-size `next_cursor` in
  place of its placeholder so the spec-axi token-reduction figure is restated; both go into the spec
  amendment replacing Phase 1's labelled estimates. Until run, the estimates stay labelled as such.
- **Cursor transport (the texts design keeps `next_cursor` to ~2.4-4 KB).** Each cursor-carrying
  surface is listed. **Automated, blocking (unit):**
  1. `mcp-server`: `cursor` is `z.string().optional()` (`tool-registrations.ts:~390`), no length cap
     (grepped, none in mcp-server, wiki or search); a unit test submits a worst-case (3 x 300-char
     rewrites + route) cursor through the tool schema.
  2. `wiki/adapters/http`: cursor travels in a JSON POST body (`json-api.ts`, `body.cursor`), not a
     URL; a unit test round-trips a worst-case cursor through `json-api.ts` and asserts it is under the
     request-body size limit read from `wiki-http-server.ts`.
  **Manual, recorded when run, non-blocking (never holds the phase):**
  3. The MCP HTTP transport round trip with a worst-case cursor.
  4. `packages/knowhow-axi`: the CLI only *emits* `next_cursor` today (`search-command.ts`, no
     `--cursor` input found 2026-10-15); re-grep, and if a cursor argument exists record OS
     argument-length and shell-quoting behavior (Linux `MAX_ARG_STRLEN` is 128 KiB per argument), plus
     a TOON-encoding check that the cursor survives `response_format: "toon"` unchanged.
  5. Reverse proxy (Caddy, `docs/ops/hosting.md`) and any admin/CLI surface: confirm no surface carries
     the cursor in a query string or header; if one does, the default 8 KiB header limit is the bound,
     and that surface must move the cursor to the body or the feature stays off there.
- **Per-request arm cap (D6):** continuation honors `rewrites` only up to
  `SEARCH_MULTI_QUERY_CONTINUATION_MAX`, else `InvalidCursorError("malformed")` before any embed or
  `searchCandidates` call. **Manual/live (non-blocking):** the A2 measured concurrent-search headroom
  for the dogfood replica, recorded via the Phase 1b scale tool when run; the bound stated in A2
  (`concurrent searches x 2` against `max` 10) is the automated, documented figure.

**Tests (pyramid):** unit (many): fusion (duplicate refs across arms, max wins, stable order, empty
arm, single arm == input, **union larger than `overfetchLimit` truncated to exactly
`overfetchLimit` with `baseScore` desc / `ref` asc tie-break, result identical under arm
permutation**, a pool-size-never-exceeds-cap case at `overfetchLimit` 500 with N = 3, and the win
counts sum to the pool size); `Search` with faked ports: flag off => one `searchCandidates` call and no
`expand` option; flag on + hyde route => `N + 1` calls with the right per-arm vectors and the **original**
`queryText` on every arm; lookup route (routing on) and symbol-like => single arm; routing off +
a would-be lookup query => expanded (D5); extra-arm failure on page 1 degrades to primary and mints
only the used texts; primary failure => `SearchUnavailable`; **page 2 with one extra arm's
`searchCandidates` rejecting (after the retry) => `SearchUnavailable`, no partial page, no
cursor** (D6/A3); page 2 makes **zero** rewriter calls,
exactly `N` embedder calls on the carried texts, and `N + 1` retrievals whose `searchCandidates`
arguments (vectors, `queryText`) are equal to page 1's (with a deterministic fake embedder); **a failed
re-embed on page 2 is `SearchUnavailable`, not a silent drop**; startup/config rejects multi-query with
hybrid on, warns (does not throw) with neither HNSW knob set (D10), and accepts `0`; cursor round-trip
with `0..3` rewrites, `4`, a 301-char rewrite, an empty string, a non-string, a duplicate key and a
truncated `ext` rejected, a pre-change cursor (no field) decodes to `rewrites: []`, the checksum
(corruption detection) still covers the new bytes; a multi-query cursor continues with the flag off
**only up to the continuation cap**: a forged 3-rewrite cursor with `SEARCH_MULTI_QUERY` unset performs
**zero** embedder and `searchCandidates` calls and is rejected `malformed`; with the switch at N = 1 and
the continuation cap at its default, a 2-rewrite cursor is rejected the same way; a cursor minted at
N = 2 and continued with `SEARCH_MULTI_QUERY=0` + `SEARCH_MULTI_QUERY_CONTINUATION_MAX=2` makes exactly
3 calls; arm concurrency never exceeds `ARM_CONCURRENCY` (fake port counting in-flight calls); **one
arm rejects while others are in flight**: the extra arm's rejection is dropped (A3), the sibling and
primary results are used, and no unhandled rejection or leaked in-flight call remains; a dropped arm
increments `search_query_arms_dropped_total` and leaves the zero-result classification unchanged; the
wiki-admin-cli construction path rejects hybrid x multi-query; rewrite text never appears in metric
attributes (`onQueryOutcome` payload and instrument attributes asserted to contain only
`route`/`hyde`/`tenant`/arm counts); `parseOptionalNonNegativeInteger` cases (D1).
**Embedder unit/contract test** (on the embedding adapter, not Postgres; rule-testing rule 7): the same
text embedded twice in-process yields an identical vector (the D6 reproducibility premise).
Integration (few, real Postgres; the no-leaked-transaction assertion awaits settlement of the search promise, then checks `pool.totalCount`/`idleCount` back at baseline, never sleeps, rule-testing rule 6): one search with `N = 2` against seeded rows, asserting a row nearest
only to a rewrite vector is returned, and that a `confidential` / other-tenant nearest
neighbour never is (every arm goes through the same tenant/sensitivity filters). One further case in
the same test: an arm whose query fails does not leave an open tenant transaction (the pool's
idle/total counts return to baseline). E2E: none new (the public entry shape is unchanged).
**Observability & rollback:** `search_query_arms`, `search_query_arms_dropped_total`,
`search_route_query_duration_ms{route}`, and the existing LLM usage ledger make cost visible per
tenant; rollback is unsetting the env var + restart, with the D6 drain-window setting if in-flight
multi-query cursors matter; no schema change.
**Acceptance (automated, required to merge):** with the switch unset the whole suite and golden-set
stand-in numbers are identical; with it set, the unit and integration cases above pass, including the
two unit transport cases and the byte-size bounds. **Manual/live (recorded when run, never blocks the
phase):** MCP HTTP transport check, knowhow-axi/Caddy checks, `XenovaTokenCounter` token table,
real-cursor `golden-set-mcp-payload-eval` re-run, dogfood pool-headroom measurement.

## Phase 7: Multi-query verdict (measurement, no production code)

**Why next:** needs Phase 6; resolves D7 for multi-query.

- **Expected outcome stated up front:** with 27 `complex` queries (under the A6 floor of 30) against `n_required` ~784+ (80% power), the
  `complex` gain bar is expected UNRESOLVED on the existing fixture under option (2). **Adding queries
  is a hard precondition of the ~4,800 rewriter calls and ~2-4 h; the run is not approved by default.**
- **Precondition:** the D9 owner decision is recorded for the `complex` route (and overall) and the
  Phase 4 seeded tenants are retained (re-query, do not reseed); **if either is missing, Phase 7a is
  recorded NOT RUN, UNRESOLVED** (7b needs neither and may still run on a scratch DB). Page-2 pool equality is reported
  for the ANN `relaxed_order` configuration (D4 caveat), not assumed.
- **7a. Quality and cost on the golden tenant.** Live-LLM paired run, **`INDEXING_HYBRID_RETRIEVAL`
  explicitly off** (D4), `N` in `{0, 1, 2, 3}`, with routing off and with routing on (so `complex`-only
  application is measured), on the Phase 4 seeded tenants (k >= 5, A7); record NDCG@10 / MRR / R@10
  overall, per route and per `category`, p50/p95 latency, LLM tokens per query, DB calls per query,
  the per-arm win share (`armWins`, D4: a diagnostic, not a bar), and the `next_cursor` byte and token
  size per N (D6).
- **7b. Scale cost (D10) with `tools/dense-arm-scale-check.ts --arms 0,1,2,3
  --concurrent-searches 1,5,10`** at 200k and 500k chunks on a scratch DB (rule 10), on the shipped
  statement **and** with the ANN statement (`--ef-search`, `--iterative-scan`), `INDEXING_HYBRID_RETRIEVAL`
  off. Records per-search p50/p95 retrieval-stage wall time, pool-timeout and dropped-arm counts,
  and the chunk count `T_max` at which the shipped statement stays inside the scale bar.
- **Go bar (fixed here, before measuring; owner may tighten, not loosen):** all of
  1. **Quality (7a):** a gain of at least `+.01` NDCG@10 or MRR on `complex` queries (or overall) with
     lower CI bound `> 0` (D9), and no category regressing by `.01` or more (non-inferior, lower CI
     bound `>= -.01`); UNRESOLVED if `n` cannot resolve it.
  2. **Golden-scale latency (7a):** p95 not worse than the same-routing `N = 0` arm by more than 400 ms
     or 50 %, whichever is smaller (this is the *cheap-arm* bar: on 364 chunks the dense arm costs
     almost nothing, so it proves only the embed/orchestration overhead).
  3. **Scale latency (7b), the bar that actually bounds regression:** at 500k chunks, `N`-extra-arm
     retrieval-stage p95 not worse than the `N = 0` arm by more than **400 ms** on the ANN statement,
     and on the shipped statement the same bar at the largest size `T_max` for which it holds (a
     deployment above `T_max` is told not to enable multi-query without the ANN statement, D10); at 5
     concurrent searches, **zero** pool-timeout or dropped arms. If the shipped statement at 500k
     exceeds the bar (expected: ~2 s per wave, two waves at N = 3), that is a recorded configuration
     verdict, not a failure of the ANN-backed one.
  4. **`hydeFallback` share** not higher than the `N = 0` arm by more than 2 percentage points
     (`expand` raises output tokens inside the shared 2 s `HYDE_TIMEOUT_MS`; a timeout drops the HyDE
     answer too, so multi-query can degrade the primary arm).
  5. **Cursor size / agent token cost:** `next_cursor` token count at the chosen `N` not more than
     1.25x today's single-vector cursor, and the restated `golden-set-mcp-payload-eval` token
     reduction still >= its 30% target (D6). A carried-vector design would fail this line at every N.
  Otherwise **no-go**: ships opt-in/inert and the verdict is recorded per configuration (as Workstream
  5's O2). A GO is recorded per configuration (shipped below `T_max`; ANN statement), never blanket.
- **Feasibility / cost (estimate):** 7a reuses the Phase 4 seedings, so it adds only query time: 8 arms
  (N 0..3 x routing off/on; the N = 0 arms repeat Phase 4's) x 121 queries x 5 seedings = ~4,800 live
  rewriter calls (~1-3 s each, ~2-4 h wall-clock; `expand` calls emit more tokens, roughly 200-500
  output each, ~1-2M tokens, free on lm-studio, billable on bedrock). If Phase 4 did not retain the
  tenants, add ~10 h of reseeding. 7b needs two scratch-DB seedings of 200k/500k random-vector chunks
  (the Workstream 5 tool seeds them; ~30-60 min each) and ~1 h of runs; it is retrieval-only (no LLM).

**Tests:** the run is the evaluation (local-only, figures in the roadmap). **Observability &
rollback:** Phase 6 instruments; rollback = env override. **Acceptance:** *Automated:* none. *Recorded when run:* roadmap carries the tables,
a go/no-go/unresolved per `N` and per configuration, the `T_max` figure, and the owner's approval
status for any default; "7a NOT RUN, awaiting D9 / Phase 4" and "7b NOT RUN, no scratch DB" are valid
terminal states.

## Phase 8: Doc closure

- **Cursor-size decision row:** Phase 1 amends row 14 ("Accept ~2 KB vector-carrying cursor") in place, marking it superseded by the D6 extension section, and appends the new row at the next free number (currently 18; re-check, plan-workstream-7 may append first). Phase 4/7 are recorded "NOT RUN, awaiting D9" unless 1b was built after an owner D9 option 1 or 2; 1b is never built unprompted.
- **Operator note:** the hosting.md decision also states that wiki pagination over lookup-shaped queries gets shallower (~20 candidates instead of ~50) when routing is on.
- **Numbering with plan-workstream-7 (both land on this branch; order is 6 then 7):** this plan's
  `hosting.md` addition is **Decision 10** (the file currently ends at Decision 9) and decision-log
  **row 11** (currently ends at row 10). plan-workstream-7's "Ingest dedup" note takes the next free
  number after whatever is present when it lands (Decision 11 / row 12 if this plan landed first);
  neither plan hardcodes a number it has not re-checked. Roadmap, `documentation_index.md` and
  `CHANGELOG.md` edits are in-place extensions, so they merge without collision.
- `docs/roadmap.md`: gap row 6 and Workstream 6 updated with verdicts and the Phase 4/7 figures;
  follow-up row for lookup-route rerank skipping.
- Items for Phases 4/7 not run are recorded as "not run, awaiting D9"; the `SEARCH_INFER_CONTEXT` line
  as "pending D11" if declined or unanswered; D8 as "two-series default" if unconfirmed.
- `spec-search.md` decision-log verdict lines only (status line owned by Phase 1),
  `docs/ops/hosting.md` (a new decision: both switches, how to read the `route` label,
  `search_query_arms` and `search_query_arms_dropped_total`, restart-to-apply, **flip all replicas
  together (covers the new cursor extension section: an older replica rejects such a cursor loudly,
  `malformed`)**, rollback, the hybrid x multi-query prohibition, **the multi-query x dense-statement
  interaction and `T_max` (D10)**, the drain-window rollback setting, that `search_query_duration_ms`
  is unchanged while route latency is on `search_route_query_duration_ms` and **that the two series
  overlap (same wall time), so alert on the route series and never sum them**, and the
  `SEARCH_INFER_CONTEXT` compose-allowlist behaviour change),
  `documentation_index.md`: extend the **existing** `spec-search.md`/search and hosting rows with
  the new switches in place (the file is ~277 lines with a run-on overview paragraph; do not append
  a new paragraph) (Phase 8 only; the citations are to Decisions 8 and 9, which exist today, and the new decision is
  Decision 10, see above; re-check `hosting.md`'s last number before writing it), `CHANGELOG.md` (the routing/multi-query entry; the
  `SEARCH_INFER_CONTEXT` behaviour-change entry already landed in Phase 2A, if D11 was answered).

**Tests:** doc consistency review. **Observability & rollback:** n/a.
**Acceptance (automated: markdownlint, required):** shipped state, defaults and open items match the
recorded verdicts; **closing with "Phase 4/7 not run, awaiting D9" is acceptable**, as are "pending
D11" and "two-series default"; no default is flipped without a recorded GO plus owner approval.

### Manual and live checks (recorded at closure, 2026-10-16)

All **NOT RUN** in the audit environment; none gates the merge, and each remains open:

- Live-provider `layer5-expand` fixture via `tools/provider-contract-check.ts` (LM Studio or Bedrock).
- Cursor round trip over MCP HTTP, `knowhow-axi` and the proxy with a real-size `next_cursor`.
- "Off is byte-identical" paired stand-in run (both switches unset vs. today's golden-set numbers).
- Postgres-backed integration suites (no Postgres available in the audit environment).
- `tools/golden-set-mcp-payload-eval.ts` re-run with a real-size cursor.
- Dogfood connection-pool headroom measurement.

## Requirement -> test traceability

| Requirement | Test | Level | Phase |
|---|---|---|---|
| Symbol-like never HyDE, never routed to complex/lookup (normative rule preserved) | classifier boundary table | Unit | 2 |
| Lookup route skips the rewriter and uses reduced overfetch only when enabled | `search.test.ts` route cases | Unit | 3 |
| Configured overfetch never makes the lookup pool larger than standard | `min`-per-field property test | Unit | 3 |
| Off is byte-identical to today | existing suites + paired stand-in run | Unit + Measurement | 3, 6 |
| Forged NaN/Infinity cursor vector rejected | `cursor.test.ts` finite-check cases | Unit | 2A |
| Routing never regresses quality | live-LLM paired golden-set run vs D9 bar | Measurement | 4 |
| Bars are resolvable by the corpus before spending LLM time | power table (SD, MDE, `n_required`) | Unit + Measurement | 1 |
| Untrusted rewrites are validated and never fail the answer | `layer5-hyde` parse tests | Unit | 5 |
| Widened HyDE call keeps its ledger call site | `layer5_hyde` assertion | Unit | 5 |
| `layer5-expand` fixture shape | fixture-shape unit test | Unit | 5 |
| Provider can emit the widened JSON | `provider-contract-check` `layer5-expand` against a live provider | Manual (non-blocking) | 5 |
| Multi-query fuses by max score, deterministic, attributed per arm | `candidate-fusion` tests | Unit | 6 |
| Pagination stable with carried rewrites; no LLM on page 2+; re-embed or arm-retrieval failure on a continuation page not silent | cursor + `Search` continuation tests | Unit | 6 |
| Same text embeds to an identical vector (D6 premise) | embedder adapter contract test | Unit | 6 |
| Every arm keeps tenant/sensitivity filters | isolation integration test | Integration | 6 |
| Multi-query earns its cost on quality | live-LLM paired run vs bar (k >= 5, CI, `n >= n_required`) | Measurement | 7 |
| Multi-query's scale cost is bounded, per statement | `dense-arm-scale-check` 200k/500k, N 0..3, concurrent | Measurement | 7 |
| Cursor size / agent token cost recorded and barred | cursor size table + go-bar line 5 | Unit + Measurement | 6, 7 |
| Fused pool never exceeds the overfetch cap; deterministic truncation | `candidate-fusion` truncation tests | Unit | 6 |
| Forged rewrite cursor bounded; switch unset => zero embeds and extra DB calls | continuation-cap `Search` tests | Unit | 6 |
| Hybrid x multi-query rejected at startup, harness and CLI | config + wiki-admin-cli construction tests | Unit | 6 |
| Cursor minted with routing on continues with routing off, same pool | restart/route-carry `Search` test | Unit | 3 |
| Failed arm does not leak a transaction or fail siblings; drop is counted | arm-rejection unit + integration case | Unit + Integration | 6 |
| Cursor transports through mcp-server schema and wiki json-api | worst-case cursor unit tests | Unit | 6 |
| Cursor transports over MCP HTTP, knowhow-axi, proxy | recorded checks | Manual (non-blocking) | 6 |
| Rewrite text never in metric labels or beyond query-level logs | `onQueryOutcome`/attribute assertions | Unit | 6 |
| Existing `search_query_duration_ms` series unchanged | attribute assertion | Unit | 3 |

## Security review

New surfaces: LLM-generated query strings flowing into retrieval, a larger cursor, and N-fold
per-request cost. No new endpoint, credential or caller-controlled routing input.

- **Prompt-injection through the query into rewrites.** The query is attacker-influenceable (agents
  embed third-party text). Rewrites are untrusted model output: validated and length-capped in the
  adapter (A4), used **only** as embedding/lexical input, never as a filter, role, identifier or
  returned content; every arm passes through the same `tenantId`/`accessLevel`/temporal/supersession
  filters inside `indexing/`, so a hostile rewrite can at worst retrieve the caller's own permitted
  rows.
- **Cross-tenant / over-sensitivity exposure.** No arm bypasses the existing filter fragments
  (Phase 6 integration test); fusion operates on rows already filtered per arm.
- **Cursor tampering.** The checksum is an unkeyed 8-byte sha256 prefix
  (`packages/search/src/domain/cursor.ts:~261-275`): it detects accidental corruption only, not
  forgery. A caller can already forge a cursor with an arbitrary primary vector (true today), bounded
  by the tenant/sensitivity filters in every arm; that vector previously had **no finite-number
  check**, so NaN/Infinity reached pgvector: Phase 2A closes it (`Number.isFinite`, `malformed`).
  New exposure: a forged cursor can carry up to 3 rewrite TEXTS and multiply embed and DB work per
  page-2 request, and the texts are caller-chosen embedding input (no more powerful than the query
  text the caller already controls, but not LLM-filtered by A4's normalization). Bounded by the
  server-side continuation cap (D6: default equals the configured `SEARCH_MULTI_QUERY`, so `0` with
  the switch unset, rejected before any embed or DB call), by the decoder's own validation (`ext <=
  4096`, `<= 3` strings of `1-300` chars, only the two known keys), and by the A2 per-search arm
  concurrency of 2, with the pool-saturation consequence in A2. A forged `route: "lookup"` can only
  shrink that caller's own pool. All new bytes are covered by the existing checksum; malformed =>
  `InvalidCursorError`, no new failure mode, no vector dimension trusted from input.
- **Cost amplification / resource exhaustion.** Hard cap `N <= 3` enforced at config parse; routing
  only ever reduces work; the fused pool is truncated to `overfetchLimit` (D4); per-tenant LLM spend
  stays attributed through the existing usage ledger; concurrent arms bounded by A2
  (`ARM_CONCURRENCY`, pg pool `max` 10 stated) and the 30 s pool `statement_timeout`. **Scale:** each
  extra arm is a full dense-arm statement, ~2 s at 500k on the shipped statement (D10), so the
  cost-amplification bound that matters on a large tenant is wall time and pool occupancy, not LLM
  spend; D10 and Phase 7b bound and measure it.
- **Information disclosure via logs.** Query and rewrite text go to structured logs at most as the
  query already does; never to metric labels (only `route`, an enum).
- **Existing exposure not worsened and not fixed here:** `doc:<uuid>` fetch sensitivity gap
  (roadmap Doc debt, 2026-10-14).

## Compatibility & rollout

- **Contracts changed:** `QueryClassification`/`QueryPlan` gain a field (search/domain-internal);
  `SearchDeps`, `SearchResult.plan`, `SearchQueryOutcome` gain optional fields; the `QueryRewriter`
  port's `opts`/result gain optional members (additive, existing callers unchanged); the cursor gains
  one optional meta field (`ext`) and an optional trailing extension section. `IndexQuery` port, SQL,
  schema and the `knowhow_*` wire shape are unchanged.
- **Behavior change is gated:** every phase ships inert; the one semantic change (a different
  candidate set / no HyDE for lookups) only appears when an operator sets a switch or the owner flips a
  default after a recorded go. Two ungated changes, both called out: the `SEARCH_INFER_CONTEXT`
  compose-allowlist fix (D11: owner-approved, deployments audited and named first; it newly makes
  that switch settable in compose; Phase 2A changelog entry) and
  the cursor non-finite-float rejection (affects only forged cursors).
- **Observability:** `search_query_duration_ms` is unchanged (D8); route latency is the new
  `search_route_query_duration_ms` (the two overlap; alert on the route series), arms the new
  `search_query_arms` and `search_query_arms_dropped_total`. Any externally built dashboard keeps
  working.
- **Pagination:** neither switch is in `filterHash` (A5). The lookup route and rewrite texts are
  cursor-carried, so a restart that flips a switch mid-session does not change a page-2 pool; a
  multi-query cursor continues after the switch is turned off only within the D6 continuation cap.
  **Rolling deploy / revert (route and rewrites alike):** both live in the trailing extension section,
  so an *older* replica receiving such a cursor rejects it `malformed` on its exact vector-length
  check (verified: it would silently ignore an unknown meta key, which is why a meta key was not used).
  The alternative failure it avoids is concrete: an older replica ignoring `route` would continue with
  the 50-pool against a minted `rerankTopN` of 20 and reject `rerank_window`, or, with rerank not
  applied, rank a different pool and return a shifted page. Restart to apply and flip all replicas
  together (same instruction as `SEARCH_INCLUDE_SUMMARIES`, `hosting.md` decision 8), and expect a
  one-time `malformed` blip in `search_cursor_rejected_total` during a mixed-version window or a
  version revert; clients retry from page 1.
- **Rollout order:** Phases 1, 4, 7, 8 are docs/tooling/measurement; 2, 3, 5, 6 deploy inert; operator
  enables on dogfood first; managed only after the matching verdict and owner approval.
- **Dependency risk:** LLM provider slowness is contained by the existing `HYDE_TIMEOUT_MS` (rewrites
  share the budget: a timeout drops rewrites and the HyDE answer together, falling back to the raw
  vector exactly as today); embedder failure for an extra arm drops that arm only on page 1 (A3) and is
  `SearchUnavailable` on a continuation page (D6).
- **Cost:** no extra LLM *round trips* (rewrites ride the existing call; lookups remove one); extra
  output tokens, `N` local embeds per page and `N` DB queries per multi-query search, whose large-tenant
  wall-time and pool cost is D10's and measured in Phase 7b, and a cursor that grows by a few hundred
  bytes (D6).
