# Roadmap

**Tracking, not normative.** Nothing here is decided until it gets its own PRD and, once
accepted, a delivery plan — same spec → plan → implement workflow as everything else in this
repo (`docs/documentation_index.md`'s own description of this file). Two kinds of content live
here: (1) a dated backlog of concrete gaps, each scoped enough to turn into a PRD without
re-deriving the "why," and (2) a running note of doc debt discovered along the way.

## 2026-09-24 — Closing the code-indexing gap vs. gortex

**Context.** A comparison against `github.com/zzet/gortex` (a code-only indexing/retrieval tool
for AI agents: tree-sitter parsing across 257 languages, a SQLite-backed call graph with
precomputed blast-radius reach, BM25+GloVe-50d hybrid search) found knowhow's `code-analysis/` +
`indexing/` stack ahead on retrieval *quality* (RRF-fused vector+lexical search, cross-encoder
reranking, HyDE, prefix-fusion, fact-context governance — none of which gortex has, and none of
which gortex needs, being a single-repo local tool) but behind on code-*graph* breadth, freshness,
and demonstrated scale. This section tracks the seven gaps identified and sequences work to close
them. Every workstream below still needs its own PRD before implementation starts — this is the
backlog entry, not the spec.

### Gap summary

| # | Gap | Current state | Target state |
|---|---|---|---|
| 1 | Language breadth | 12 languages with real AST support (4 Tier 1 full, 8 Tier 2 intra-file-only); everything else falls back to a regex/paragraph chunker with no entity graph | Broad long-tail coverage via a repeatable "add a Tier 2 language" process, closing the gap toward gortex's 257 |
| 2 | Cross-file resolution breadth | Only the 4 Tier 1 languages (TS/JS, PHP, Go, Python) get resolved `calls` edges across files | Promote the highest-value Tier 2 languages to real `CrossFileResolver` adapters |
| 3 | Cross-repo graph | **Code merged, NOT yet production-enabled** (`docs/plans/plan-workstream-d.md` Phases 1-4, 2026-09-26): `CrossFileResolver.resolve` now resolves imports across containers within the same tenant, for all four Tier 1 languages (TypeScript/JavaScript, PHP, Go, Python), via a tenant-wide manifest-name candidate index, plus a standalone cross-tenant-leakage audit/remediation toolchain (`detect-cross-tenant-links.ts`/`delete-cross-tenant-links.ts`) as a shipped precondition — still never across tenants. **No live-corpus resolution-rate number exists** — no real tenant with more than one code container has been observed yet (same gap Phase 1's own "Scale" amendment already flagged, not newly discovered here); the only stated, tested numbers are fixture-derived: `crossContainerResolutionRate`'s own unit tests (e.g. 3 resolved / 1 dropped → 75%) prove the metric's math is correct, and the one shipped per-language e2e proof (`m18`-`m21`, TypeScript/PHP/Go/Python) each achieve 100% (1/1) resolution for their single seeded cross-container candidate — real, tested numbers, but not a live-corpus measurement. **Production gate not yet cleared**: per Phase 2/3's own Acceptance, this must not be enabled in a production deployment until the dogfood Ansible rollout (`infra/ansible/roles/cross-tenant-audit/`) has actually run, a `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL` is configured, and the induced-failure drill has been completed and proven — none of which has happened yet (code/config only, not deployed). The underlying Phase 1 design decision (Decision 16 in `spec-code-ast-analysis.md`) is itself still `PROPOSED — pending repo-owner review, not yet ratified`, consistent with this row's status, not contradicting it. | Code-complete and unit-tested for the four Tier 1 languages; remaining before this can be called "Achieved": (1) repo-owner ratification of Decision 16, (2) the dogfood Ansible rollout + induced-failure drill, (3) a real multi-container-tenant corpus measurement once one exists. Extending the same mechanism to a Tier 2 language as it graduates (Workstream B/C) is the only remaining *design* edge. |
| 4 | Graph freshness | Cross-file edges refresh via a nightly batch job; the incremental-invalidation rule ("which files need re-resolution after a change") is flagged in `spec-code-ast-analysis.md`'s Performance NFR as an open question, not designed | A real incremental-invalidation design, then (stretch) move off a fixed nightly cadence toward change-triggered resolution |
| 5 | No precomputed blast-radius/reach structure | `GraphStore.traverse` is on-demand AGE cypher, per-hop sensitivity/temporal filtering in JS — correct, not precomputed | A materialized, tenant/sensitivity-safe reach index so "what would this change affect"-shaped queries are lookups, not live traversals |
| 6 | Demonstrated scale | Sized against this deployment's own corpus (~8,737 code documents / 39,011 chunks) | A real benchmark against a large public repo, feeding measured numbers back into the NFR sections currently marked "assumption pending validation" |
| 7 | Doc hygiene | `spec-code-ast-analysis.md` still reads "Status: Draft" despite two commits (`a8de954`, `a4ea7c5`) shipping most of it; `spec-mcp-server.md`'s "No change-impact/blast-radius tool" non-goal predates the code-analysis work and is now stale; this very file (`docs/roadmap.md`) was referenced by `docs/documentation_index.md` but didn't exist until this entry | Every doc's status line matches what's actually shipped |

### Workstream A — Doc hygiene (do first, cheap, no design risk)

- Update `spec-code-ast-analysis.md`'s header from "Status: Draft" to reflect what's actually
  landed (Units 1–3 and the language expansion in Unit 5 are shipped per `git log`; verify Unit 4
  — the cross-file resolvers and `ResolveCrossFileEdges` — against its own acceptance criteria
  before marking it done too).
- Reconcile `spec-mcp-server.md`'s "No change-impact/blast-radius tool (`knowhow_detect_changes`)"
  non-goal: it's stale on its stated reasoning ("relies on caller/callee/dead-code concepts absent
  from knowhow's `entities`/`links` schema" — no longer true, `code-analysis/` populates exactly
  that). Update the note to say `knowhow_related`/`GetRelated` already answers "what calls this"
  one hop (or N hops) at a time, and that a *dedicated* fast blast-radius tool remains a real gap,
  tracked as Workstream F below — not silently re-close the non-goal without saying why.
- No other doc changes needed for this workstream — it's a correctness pass on existing specs,
  not new design.

### Workstream B — Language breadth

- Turn Tier 2 expansion from a one-off PRD decision into a repeatable process: a language enters
  Tier 2 once (a) a maintained tree-sitter grammar exists and (b) real usage in an indexed corpus
  justifies it (the existing per-language parse success/failure counters — `spec-code-ast-
  analysis.md`'s Observability section — are the evidence source; no new telemetry needed).
- For languages with no tree-sitter grammar at all, evaluate a regex-signature fallback (gortex's
  second tier) to replace today's blank-line-paragraph split — this is the weakest link for the
  genuine long tail and worth scoping even though it will never get a real entity graph.
- Needs: a short PRD amendment to `spec-code-ast-analysis.md`'s "Language tiers" section defining
  the acceptance bar above, plus a running candidate list sourced from real per-tenant `code`
  connector language distributions (not guessed).

### Workstream C — Cross-file resolution breadth

- Promote the highest-value Tier 2 languages to real `CrossFileResolver` adapters, following the
  existing per-language pattern (`go-cross-file-resolver.ts`, `php-cross-file-resolver.ts`,
  `python-cross-file-resolver.ts`, `typescript-cross-file-resolver.ts`) — each language's own
  module-resolution semantics (Java classpath, Rust crate/module system, C#/`.csproj` references,
  Kotlin/Swift package managers) is real, separate engineering, same as Tier 1's four resolvers
  were.
- Order by real usage, not by gortex's own list — check per-tenant corpus language distribution
  before committing to which language ships first.
- Needs: one PRD (or an amendment) per language cluster, sized the same way
  `plan-code-ast-analysis.md`'s Phase 4 sized the original four.

### Workstream D — Cross-repo graph

- `spec-code-ast-analysis.md`'s Non-goals explicitly excludes this ("Resolution is scoped to one
  container ... matching how every other tenant-scoped background job in this system is already
  isolated"). Closing it means widening `CrossFileResolver.resolve`'s `repoFiles` input to span
  every container within a tenant (never across tenants — architecture rule 9/11 still apply),
  which changes the periodic resolution job's shape (it currently runs per-container).
- Real open design question, not decided here: how to avoid an O(containers²) resolution cost as
  a tenant's container count grows — needs its own PRD, not assumed away.

### Workstream E — Graph freshness

- Design the incremental-invalidation mechanism `spec-code-ast-analysis.md`'s Performance NFR
  already flags as unsolved: a per-container "resolved as of" cursor (mirroring the code
  connector's own `git diff cursor..HEAD` delta model) plus a rule for cascading invalidation when
  a changed file was the *target* of another file's previously-unresolved import.
- Stretch goal, only after the above is solid: move off the fixed nightly cadence toward
  change-triggered resolution (e.g. queued off the code connector's own delta-ingest events)
  to close the freshness gap against gortex's filesystem-watching model. This is a bigger swing —
  needs its own scale/NFR validation before committing, not a default assumption that
  "more frequent is strictly better."

### Workstream F — Blast-radius / reach precomputation

- New capability: a materialized reach index (e.g. an `entity_reach` table or AGE-side
  precomputed closure, refreshed alongside the cross-file resolution job) so an N-hop
  "what would this change affect" query is a lookup instead of live `GraphStore.traverse`
  cypher — this is gortex's own headline optimization (depth-3 reach precompute).
- Must preserve `traverse`'s existing tenant/sensitivity/temporal per-hop enforcement
  (`spec-indexing.md`'s `accessLevel`/`asOf`/`includeExpired`/`recurringWindowsEnabled` params) —
  a precomputed reach set that leaks past a sensitivity boundary because it was computed once and
  cached is a real security regression, not an acceptable shortcut. Any design here needs an
  explicit answer for "how does the precomputed index stay correct when a fact's sensitivity or
  temporal window changes after the index was built," not just an assumption that it does.
- Once this exists, revisit `spec-mcp-server.md`'s non-goal (Workstream A) and consider a real
  `knowhow_detect_changes`-shaped tool over it.

### Workstream G — Scale validation

- Benchmark the full ingest pipeline (AST parsing + chunking + cross-file resolution) against a
  large public repository, not just this deployment's own ~8,737-document corpus, to get numbers
  comparable to gortex's published Linux-kernel benchmark (70,333 files, ~3 minutes).
- Feed the measured numbers back into `spec-code-ast-analysis.md`'s Performance/Reliability/Scale
  sections, replacing the "assumption pending validation" thresholds (200ms p95 per-file parse,
  2-hour per-container resolution cap, 1MB/20k-line size guard) with numbers backed by a real run.

### Sequencing

Doc hygiene (A) first — it's zero-risk and some of it (the `spec-mcp-server.md` non-goal) is
actively misleading a reader today. After that, breadth work (B, C) is independently valuable and
lower-risk than the two structural workstreams (D, E) that change how/when the graph gets built.
Precomputation (F) depends on the graph being trustworthy and reasonably fresh first (E), so it
should follow, not lead. Scale validation (G) can run in parallel with any of the above once
Workstream A is done — it produces evidence that should influence how workstreams B–F get
prioritized against each other, not gate them.

### Out of scope for this entry

Pre-existing backlog items this file is also meant to track per `docs/documentation_index.md`'s
description (an OAuth/OIDC adapter for machine credentials, wiki export adapters and page
synthesis, licensing billing integration, ColBERT v2/PLAID retrieval) are not restated here —
none were re-verified in the session that produced this entry, and this file didn't exist yet to
carry them forward. Whoever picks this up next should confirm those items against their
originating specs' Non-goals/Open-questions sections before adding them here, rather than trusting
this note.
