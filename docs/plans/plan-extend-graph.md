# Plan: Closing the code-indexing gap vs. gortex (extend the code graph)

**Status: In progress — Phases 1-9 of 27 done or substantially done (see "Progress status"
below), all still uncommitted.** Sequences `docs/roadmap.md`'s 2026-09-24 entry ("Closing the code-indexing
gap vs. gortex") — its Gap summary table and seven workstreams (A–G) — into 26 phases (numbered
Phase 1 through Phase 27; Phase 5 is a placeholder with no separate deliverable, explicitly
folded into Phase 4 — see Phase 5's own text — so 27 numbers yield 26 real phases). Built
against this repo's existing plan-format convention (`plan-code-ast-analysis.md`:
Scope → Assumptions → numbered Phases, each with Why first/next, deliverables, Tests,
Observability & rollback, Acceptance → Security review → Compatibility & rollout), and against
`docs/specs/spec-code-ast-analysis.md`/`docs/specs/spec-indexing.md`'s already-decided ports,
data model, and language-tier design. Every workstream still needs its own PRD (or PRD
amendment) before the phase that implements it starts, per the roadmap's own framing — this plan
sequences that PRD work as its own early deliverables, it does not substitute for it.

**A note on the `plan-code-ast-analysis.md` citations threaded through this document (here and
below):** that plan shipped in full (`a8de954`, `a4ea7c5`) and has since been deleted from
`docs/plans/` — the same "delivery plan removed once its work is complete" convention
`docs/documentation_index.md` already records for `plan-management-plane.md` ("has been removed
now that it's complete"). Every citation to it in this document is therefore to a **historical**
plan, recoverable from git history at commit `a8de954` (`git show a8de954:docs/plans/plan-code-
ast-analysis.md`) and embodied in the shipped code it produced (`packages/code-analysis/`,
`spec-code-ast-analysis.md`), not a live file a reader can open in the working tree today — a
citation like "Phase 4's own precedent" below names a specific, git-recoverable historical
artifact, not an assumption that the file still exists to consult.

This plan's organizing principle, carried from `plan-create`'s own convention: **a plan
sequences, it doesn't decide.** Six real, roadmap-named open design questions are threaded
through the phases below; each is either resolved by an early phase whose deliverable IS a
written decision (spec amendment / design memo), or left open and listed verbatim in this
document's own "Open questions requiring a decision before execution" subsection. None are
silently resolved by this plan.

## Progress status (as of 2026-09-25)

Execution has started; roughly the first third of Workstreams A/B/C (Phases 1-9) is done or
substantially done. **Everything below is still sitting uncommitted (mostly untracked) in the
working tree** — `git status` shows no commits yet for any of this plan's phases, including this
plan file itself. Per-phase evidence lives inline in each phase's own "Status:" note (Phases 1-9);
this table is a summary, not the source of truth.

| Phase | Title | Status |
|---|---|---|
| 1 | Verify Unit 4/6 + fix `spec-code-ast-analysis.md` status header | Done |
| 2 | Fix `spec-mcp-server.md` blast-radius non-goal | Done |
| 3 | Cross-file-resolution timing/observability (`durationMs`) | Done |
| 4 | Tier 2 admission checklist + consistency guard | Done |
| 5 | (placeholder, folded into Phase 4) | N/A |
| 6 | Per-tenant/per-language code-corpus telemetry | Done |
| 7 | Evaluate regex-signature Tier 3 fallback (decision memo) | Done — "no-go for now" |
| 8 | Usage-driven prioritization ranking | **Blocked on real data** — tooling verified working, but no real ranking produced (no reachable tenant corpus in the sandbox that ran it). Phase 9 onward keeps using this plan's placeholder cluster order (JVM → Rust → C# → Swift → stretch) until an operator reruns this against real data. |
| 9 | JVM cluster: Java/Kotlin `CrossFileResolver` | **Partial** — substantially implemented with documented scope reductions (see the phase's own inline status note): worker-thread manifest-extraction protocol not widened (parses in-process instead), Maven/Gradle dependency-coordinate extraction doesn't yet affect resolution, no real-Postgres integration test for Java in this sandbox. The classpath-resolution design decision (Decision 15) was marked DECIDED by the implementing agent without repo-owner sign-off — treat it as **proposed, not ratified**. |
| 10 | Rust `CrossFileResolver` | Not started |
| 11 | C# `CrossFileResolver` | Not started |
| 12 | Swift `CrossFileResolver` | Not started — only parser/query support (`queries/swift.ts`) exists, from earlier AST-parsing work, not cross-file resolution |
| 13 | Stretch: C/C++/Ruby `CrossFileResolver` | Not started |
| 14-19 | Cross-container resolution (design, TS/JS, PHP/Go/Python, doc closure, invalidation) | Not started |
| 20-23 | Reach index (`entity_reach` schema, `GraphStore.getReach`, materialization, wiring) | Not started |
| 24-27 | Benchmarking (harness, ingest-scale, resolution, feed-back) | Not started |

**Immediate next steps implied by this status:** (1) commit the Phase 1-9 working-tree changes
(or otherwise reconcile why they're still uncommitted); (2) get Phase 8 re-run against a real
tenant corpus so Phase 9 onward stops relying on the placeholder cluster order; (3) get repo-owner
sign-off on Phase 9's Decision 15 before treating JVM classpath resolution as settled; (4) resolve
Phase 9's three documented scope reductions before calling the phase fully done, or explicitly
accept them and move on to Phase 10.

## Scope

**In scope** — the seven roadmap workstreams' concrete, scoped work:
- **A.** Correcting two stale doc status lines (`spec-code-ast-analysis.md`'s header,
  `spec-mcp-server.md`'s blast-radius non-goal).
- **B.** Formalizing the Tier 2 language-admission process, building minimal per-tenant
  language-usage telemetry, and evaluating (not building) a regex-signature Tier 3 fallback.
- **C.** Promoting Tier 2 languages to real `CrossFileResolver` adapters, usage-ranked.
- **D.** Resolving imports across containers within one tenant (never cross-tenant).
- **E.** Making cascading cross-file-resolution invalidation durable and precision-correct, then
  (stretch, gated) change-triggered resolution.
- **F.** A materialized, tenant/sensitivity-safe reach index for blast-radius-shaped queries.
- **G.** A real large-repo benchmark feeding measured numbers back into
  `spec-code-ast-analysis.md`'s NFR sections.

**Out of scope** (explicitly named, tracked elsewhere or in this plan's open questions):
- Cross-tenant call graphs, in any workstream — architecture rules 9/11 keep this a permanent
  non-goal (Workstream D only ever widens to "within one tenant").
- Type-level/data-flow analysis, executing indexed repository code, and a new admin
  observability UI for per-language/reach-index coverage — all remain non-goals per
  `spec-code-ast-analysis.md`'s own Non-goals section, unchanged by this plan.
- A real `knowhow_detect_changes`-shaped MCP tool over the reach index — Workstream A's Phase 2
  only corrects the stale *reasoning* behind today's non-goal and names it as a future gap;
  building the tool itself is explicitly deferred by the roadmap ("once this exists, revisit...")
  and is not phased here.
- Backfill/purge of already-written data for any workstream — every phase's rollout is "next
  natural run/re-ingest adopts new behavior," matching `plan-code-ast-analysis.md`'s own
  established non-retroactivity property. **This non-retroactivity policy covers adopting new
  capability on old data — it does not cover remediating a data-integrity defect.** If Workstream
  D or F's tenant-isolation tests ever miss a real case and a cross-tenant `links`/`entity_reach`
  row is actually written in production, that is a bug, not new-capability adoption, and needs its
  own out-of-band remediation — see the Security review's cross-tenant-leakage bullet for the
  concrete detection/remediation script this plan commits to having ready, independent of any
  workstream's normal rollout.
- A full incremental-invalidation redesign that also covers Workstream D's cross-container
  candidate set staying fresh — Phase 15 (Workstream E) covers per-container cascading
  invalidation for imports; whether it's the same signal as Workstream D's freshness needs is
  called out as an open question below, not merged by fiat.

## Assumptions this plan makes (flagged, not decided)

Sequencing-level calls a competent implementer would make without needing sign-off — reversible,
none change architecture or scope:

- **Workstream ordering follows the roadmap's own Sequencing section exactly:** A first (zero
  risk, one item actively misleading); then breadth work B and C (independently valuable, lower
  risk than the structural workstreams); then D and E (change how/when the graph is built); then
  F (depends on the graph being trustworthy and fresh — i.e. depends on E); G runs in **parallel**
  with whichever of B–F is in flight once A is done, and does not gate any of them — its numbered
  phases are interleaved into this plan's sequence at the point they can start, not stacked at
  the end, but no phase in B–F waits on a G phase to complete.
- **Within each workstream, phase order follows that workstream's own draft** (e.g. Workstream C
  measures real usage before building any resolver; Workstream F resolves its freshness question
  before touching schema; Workstream E hardens the already-shipped mechanism before considering
  cadence changes) — these are the source drafts' own dependency reasoning, not re-derived here.
- **Placeholder language-cluster order for Workstream C** (JVM cluster [Java, Kotlin] → Rust →
  C# → Swift → stretch [C, C++, Ruby]) is explicitly a placeholder pending Phase 8's real
  per-tenant usage data, not a decision — Phase 8 supersedes it.
- **Storage/encoding shape for Workstream F's `entity_reach` table** (a plain indexed Postgres
  table populated from the relational `entities`/`links` source of truth, storing per-hop edge
  attributes so the read path re-runs `traverse`'s own JS filter over a small row set) is treated
  as an implementer-discretion call, not the roadmap's own open question (which is about
  *freshness*, not storage shape) — a reviewer could prefer an AGE-side closure instead without
  changing any other phase.
- **Workstream B's usage telemetry (Phase 6) and Workstream C's usage-ranking read (Phase 8)
  share one underlying capability** rather than each building a separate per-language corpus
  read — both need "per-tenant, per-language code document counts," and building it once in
  `indexing/` avoids duplicate ports over the same data.
- **Workstream G's Phase 1 (timing/observability gap) is sequenced immediately after Workstream A**
  since it is small, additive, and every later G phase and several B/C/E/F phases benefit from
  the same duration logging — this is a scheduling convenience, not a dependency any other
  workstream has on G.

### Open questions requiring a decision before execution

These are real, roadmap-named design questions this plan does **not** resolve. Each has an early
phase below whose deliverable is a written decision (spec amendment/design memo); until that
phase lands, no later phase in the same workstream may assume an answer.

1. **(Workstream C, Phase 9+)** Per-language cluster module-resolution semantics are unresolved:
   Java/Kotlin's single-module-classpath-vs-multi-module-Maven/Gradle-graph question; Rust's
   single-crate-vs-Cargo-workspace scope; C#'s single-`.csproj`-vs-multi-project-`ProjectReference`
   scope; Swift's `Package.swift`/SwiftPM target-visibility semantics; and whether C/C++ resolution
   requires real build-system integration (`compile_commands.json`/CMake) or a documented-imprecise
   include-path heuristic. Each cluster phase's own first deliverable is a spec amendment
   resolving its cluster's question — not assumed here.
2. **(Workstream D, Phase 14)** How to avoid O(containers²) resolution cost as a tenant's
   container count grows, and the exact port-shape for a tenant-wide candidate read. Phase 14's
   deliverable is the design decision; Phase 15 builds only what Phase 14 decides.
3. **(Workstream D)** Whether a bare specifier's cross-container match should be resolved via a
   dedicated shared index or a bounded pairwise comparison — and how to break a tie when two
   containers in one tenant claim the same package/module name. Left to whoever answers question
   2, since the right answer is a consequence of the chosen indexing structure — not resolved by
   this plan.
4. **(Workstream E, Phase 18)** The exact durable schema/port shape for pending-import tracking
   (a new small table vs. widening `code_resolution_cursor`) is implementer discretion, but
   **whether Workstream D's cross-container freshness needs the same signal as Workstream E's
   per-container import cursor, or an independent one, is a real open question** neither draft
   resolves — flagged for whoever sequences D's Phase 14 relative to E's Phase 18 to settle
   explicitly, not assumed interchangeable.
5. **(Workstream E, Phase 19, stretch)** The exact change-triggered signal source and
   coalescing/debounce strategy (per-file connector event vs. per-sync-batch-completion vs. a
   short poll) is unresolved and explicitly gated on Phase 18 (durable invalidation) and
   Workstream G's real scale numbers existing — Phase 19's own first deliverable is the design
   memo proposing (not assuming) this.
6. **(Workstream F, Phase 20)** How a precomputed reach row stays correct when a fact's
   sensitivity or temporal window changes after materialization — the roadmap's own named
   security-relevant question. Phase 20's deliverable is the decision (invalidate-on-write vs.
   recompute-on-read-with-freshness-check, or another candidate), enumerated against every real
   mutation path (`ReconciliationSource.recordSupersession`/`narrowFactScope`,
   `ConflictAdmin.revertResolution`, re-ingest's `fact_context` `ON CONFLICT UPDATE`,
   `ReindexDocument`). No later Workstream F phase may serve a precomputed answer to a real query
   path (Phase 23) until this is decided. **Additional input for whoever settles this, surfaced by
   Phase 23's own design rather than resolved by it:** Phase 23's sampled `getReach`-vs-`traverse`
   divergence check detects drift in proportion to query frequency, not entity sensitivity, so a
   rarely-queried but highly sensitive entity is under-monitored by that ongoing production signal
   regardless of which candidate mechanism this question resolves to — see Phase 23's own "Known
   limitation" note for why this doesn't favor one candidate over the other but should still temper
   how much confidence the decision memo places in that signal as a stated mitigation.

Additionally, two scope questions are named as genuinely open but non-blocking (they don't gate
any phase below, only inform later prioritization): whether `entity_reach`/`GraphStore.getReach`
should support arbitrary `relFilter`/`entities.type` values or only a code-graph-relevant subset
(Workstream F); and whether newly-promoted Tier 2 cross-file resolvers (Workstream C) should
retrofit Workstream E's `pending`/`outOfScope` import classification if C ships before E's
Phase 18 — noted at Phase 18's own deliverables, not resolved there.

---

## Phase 1 — Verify Unit 4/Unit 6 completion and correct `spec-code-ast-analysis.md`'s status header

**Why first:** Zero design risk, the roadmap's own first-named item, and one item (the
`spec-mcp-server.md` non-goal, Phase 2) is actively misleading a reader today. Requires
verification before the doc claim: the roadmap explicitly says to verify Unit 4 against its own
acceptance criteria before marking it done.

- Confirm `packages/indexing/src/app/resolve-cross-file-edges.ts` and its five companion test
  files (`resolve-cross-file-edges.test.ts`, `.integration.test.ts`, the per-language
  `-go/-php/-python.integration.test.ts`, `tier2-language-boundary.integration.test.ts`), plus
  `apps/server/src/__tests__/m14-code-ast-analysis.e2e.test.ts`, are present, committed (verified
  at a8de954 — `git status --short` on both files clean), and pass — the concrete basis for the
  status claim.
- Also confirm Unit 6 (admin UX copy, AC #8): `packages/admin/src/screens/enrichment/
  EnrichmentSettingsPanel.tsx` line 131 carries the PRD-proposed copy string verbatim, verified by
  `EnrichmentSettingsScreen.test.tsx`.
- Edit `docs/specs/spec-code-ast-analysis.md` line 3: change `**Status: Draft. Owner: Andy Beak.
  Last updated: 2026-09-07.**` to `**Status: Decided, implemented (Units 1-6 shipped — see
  Changelog. Verified against code/tests 2026-09-24). Owner: Andy Beak. Last updated:
  2026-09-07.**` (exact wording finalized at implementation time; the load-bearing content is the
  Draft→Decided-implemented transition plus a dated verification pointer). Leave the "Last
  updated" date as-is — the spec's own content is untouched, only its status line changes.
- Add one new dated bullet to the spec's existing "Changelog" section naming the exact evidence
  (git commits `a8de954`/`a4ea7c5` for Units 1-3/5; the named test files above for Units 4/6),
  reusing that section's existing list-item convention rather than a new mechanism.
- Leave the spec's "Open questions" section (Tier 2's exact list, size/timeout thresholds,
  incremental invalidation — owned respectively by Workstreams B, G, E below) untouched — this
  phase only speaks to what's shipped, not to what's still open.

**Tests:** N/A — documentation only, per this repo's own convention (`plan-code-ast-analysis.md`
Phase 1). The verification *gate* for the claim is re-running the six cited existing suites and
confirming they pass before the status line is written.

**Observability & rollback:** N/A — no runtime behavior change. Rollback is a plain revert of the
one-file diff.

**Acceptance:** `spec-code-ast-analysis.md`'s header no longer reads "Status: Draft"; a new
Changelog entry names the exact evidence backing the claim; every cited test file is confirmed
passing at merge time.

**Status: Done (recorded 2026-09-25).** `spec-code-ast-analysis.md:3-4` now reads "Decided,
implemented ... Verified against code/tests 2026-09-24"; the Changelog cites `a8de954`/`a4ea7c5`
for the evidence. Change is currently uncommitted in the working tree (`git status`).

## Phase 2 — Correct `spec-mcp-server.md`'s stale blast-radius non-goal

**Why next:** Independent of Phase 1's content (disprovable purely by reading
`spec-indexing.md`'s already-landed Layer 4 amendment) but sequenced second per the roadmap's own
listing order; the smaller of Workstream A's two edits.

- Reuse `spec-mcp-server.md`'s own existing `~~struck-through~~` + `**Resolved by X.**`
  convention (same Non-goals section, the caller-authentication bullet immediately preceding the
  blast-radius one) for the `**No change-impact/blast-radius tool (`knowhow_detect_changes`)**`
  bullet, rather than silently deleting or rewriting it.
- New text states: (1) the schema-absence reasoning no longer holds, citing
  `spec-indexing.md`'s Layer 4 amendment ("Every `DeclaredSymbol` becomes an `entities` row...
  Every `localCalls` entry becomes a `links` row"); (2) `knowhow_related`/`GetRelated` already
  answers "what calls this" one hop (or N hops, via its existing `depth` parameter —
  `spec-search.md` line 416's `GetRelated(entityRef, entityType, depth, ...)` signature) at a
  time; (3) a *dedicated*, fast, precomputed blast-radius/reach tool remains a real, tracked gap —
  named as Workstream F (Phase 20-23 below), not silently closed.
- Do not imply `mcp-server/` now offers precomputed multi-hop reach or bypasses `GetRelated`'s
  existing tenant/sensitivity-scoped resolution.

**Tests:** N/A — documentation only. The check is re-reading the edited bullet against
`spec-indexing.md`'s Layer 4 section and `spec-search.md`'s `GetRelated` signature for citation
accuracy.

**Observability & rollback:** N/A. Rollback is a plain revert of the one-bullet diff.

**Acceptance:** The Non-goals bullet no longer claims blast-radius concepts are absent from the
`entities`/`links` schema; it correctly attributes today's partial capability to
`knowhow_related`/`GetRelated`'s depth parameter; it names Workstream F as the remaining tracked
gap rather than reading as silently resolved or unresolved.

**Status: Done (recorded 2026-09-25).** `spec-mcp-server.md:527-537` carries the struck-through
bullet plus the "Resolved by..." replacement text, naming Workstream F as the remaining gap.
Currently uncommitted.

## Phase 3 — Close the cross-file-resolution timing/observability gap (Workstream G, part 1)

**Why next:** Sequenced immediately after doc hygiene per this plan's own scheduling assumption
(above) — small and additive, and every later G phase plus several B/C/E/F phases benefit from
real duration data that literally does not exist anywhere in the system today (confirmed: no
duration field on `ResolveCrossFileEdgesResult`, no `onContainerSuccess` hook on
`ResolutionSchedulerOptions`, no duration field on `logCodeAnalysisBranch`). This also completes
`spec-code-ast-analysis.md`'s own already-documented but never-implemented Observability NFR
("Cross-file resolution run outcomes... logged per container per run").

- Add `durationMs` to `ResolveCrossFileEdgesResult` (`packages/indexing/src/app/
  resolve-cross-file-edges.ts`), computed around the existing six-step `execute()` body using an
  injectable `now()` (already a dependency on this class, per rule-testing rule 6).
- Add an optional `onContainerSuccess?: (tenantID, repo, branch, result) => void` hook to
  `ResolutionSchedulerOptions` (`packages/indexing/src/adapters/scheduler/
  resolution-scheduler.ts`), mirroring the existing `onTenantDiscoveryError`/`onContainerError`/
  `onContainerTimeout` optional-hook shape, defaulting to a `console.info` logging the full result
  including `durationMs`.
- Extend `logCodeAnalysisBranch` (`packages/indexing/src/app/ingest-pipeline.ts`) with a
  `durationMs` field measuring `codeParser.parseFile` specifically, using the same
  injectable-clock pattern already used elsewhere in that file.

**Tests:** Unit (majority): a fake clock proves `durationMs` is computed correctly in both the
result and the branch log; existing callers that don't pass the new hook are asserted unaffected
(default `console.info` path only). Integration: extend the existing
`resolve-cross-file-edges.integration.test.ts` (real Postgres) with an assertion that a successful
run's result now carries a non-negative `durationMs` — no new integration suite needed.

**Observability & rollback:** This phase *is* the observability addition — no behavior change to
what gets parsed/chunked/written. Rollback is a plain revert; no schema/data to migrate back.

**Acceptance:** A real run against the existing integration fixture produces a logged
`onContainerSuccess` event carrying `durationMs` and the existing result fields; the per-file
ingest log line carries `durationMs` for a real parsed file.

**Status: Done (recorded 2026-09-25).** `durationMs` is present on `resolve-cross-file-edges.ts`
(the result type and the `onContainerSuccess` hook usage in `resolution-scheduler.ts`) and on
`ingest-pipeline.ts`'s `logCodeAnalysisBranch`. Currently uncommitted.

## Phase 4 — Formalize the Tier 2 language-admission process + add a structural consistency guard (Workstream B, part 1)

**Why next:** Zero design risk — documents a pattern already executed 8 times in shipped code
(`packages/code-analysis/src/adapters/tree-sitter-code-parser.ts`'s `SUPPORTED_LANGUAGE_FAMILIES`,
`normalizeLanguage`, per-language `loaders` record, `resolveGrammarSet`'s exhaustiveness-checked
switch already cover all 12 Tier 1+2 languages; `packages/indexing/src/domain/
enrichment-layer-defaults.ts`'s `AST_COVERED_LANGUAGES` Set already contains all 13 language
strings) — and adds a cheap regression test preventing the two sources of truth from silently
drifting apart on the next language addition, before Phase 6's telemetry and Phase 7's evaluation
build on a written-down definition of "what a Tier 2 addition requires."

- Spec amendment to `spec-code-ast-analysis.md`'s "Language tiers" section: write the concrete,
  repeatable checklist for adding a Tier 2 language, citing the exact reused machinery
  (`SUPPORTED_LANGUAGE_FAMILIES`, `normalizeLanguage`, the `loaders` record, `resolveGrammarSet`,
  a new `adapters/queries/<lang>.ts` file following the existing per-language header-comment
  convention, `extractGenericCalls`/`assembleAnalysis` reuse where the grammar allows it, and the
  one-line `AST_COVERED_LANGUAGES` addition) — using the 8 already-shipped Tier 2 languages as the
  worked precedent.
- Refine Decision 12 in the spec's Decision log: mark the original 8-language proposal
  shipped-in-fact (cite `a4ea7c5`), and add a new PROPOSED entry stating any further language
  follows this formalized process, with the exact numeric usage threshold left explicitly open
  (per Phase 6, below — do not invent a number here).
- New unit test in `packages/indexing` (the package with a dependency edge to both sources of
  truth) asserting `AST_COVERED_LANGUAGES` and `code-analysis`'s `SUPPORTED_LANGUAGE_FAMILIES`
  normalize to the same coverage set (accounting for the deliberate typescript/javascript family
  merge).

**Tests:** Unit only — this phase's deliverable IS the unit test (the cross-source consistency
guard); no integration/e2e needed since nothing runtime-observable changes. Spec/decision-log
edits are documentation, per `plan-code-ast-analysis.md` Phase 1's identical precedent. **Scope
note:** the roadmap's own Workstream B text asks only for formalizing the admission process, not
for a regression test — this one test is a deliberate, minor addition beyond that literal ask,
justified by its cost (one small fixture-free assertion) against the concrete drift risk it closes
(the two sources of truth silently diverging on the next language addition, which nothing today
would catch); not a broader pattern of scope creep elsewhere in this phase.

**Observability & rollback:** N/A — no runtime behavior change. Rollback is a plain doc/test
revert.

**Acceptance:** The new consistency test fails if a language is added to one source of truth
without the other (demonstrated by a temporary local mutation during review, then reverted);
"Language tiers" and Decision 12 reflect shipped-8 status and the now-open numeric threshold.

**Status: Done (recorded 2026-09-25).** Checklist added at `spec-code-ast-analysis.md:147`,
Decision 12 updated (line 852); new consistency test at
`packages/indexing/src/domain/ast-language-coverage-consistency.test.ts` (untracked). Currently
uncommitted/untracked.

## Phase 5 — Extend the entity-sensitivity resolution enforcement note (spec cross-check, folded into Phase 4)

*(No separate deliverable — this placeholder is intentionally absorbed into Phase 4/6; renumbered
away. See Phase 6.)*

## Phase 6 — Build minimal queryable per-tenant, per-language code-corpus telemetry (Workstream B, part 2 — shared with Workstream C's usage ranking)

**Why next:** Phase 4's formalized acceptance bar names "real usage in an indexed corpus" as a
precondition, but that data does not exist in queryable form today — confirmed by repo-wide
search: no persisted counters or distribution queries anywhere in `packages/`/`apps/`; the only
existing signal is `apps/server/src/main.ts`'s ephemeral per-event `console.info` logging. This
phase builds the one capability both Workstream B's language-admission bar and Workstream C's
"order by real usage" requirement need — built once, per this plan's own sharing assumption
(above), not duplicated.

**This phase knowingly reverses part of the roadmap's own framing, stated explicitly rather than
left for a reader to notice:** Workstream B's roadmap text says admission evidence comes from "the
existing per-language parse success/failure counters ... no new telemetry needed." That line is
true of the *counters themselves* — Phase 3's per-language parse success/failure counts and
per-run duration logging (Workstream A/G's timing gap fix) already exist and this phase adds none
of its own. What doesn't exist, confirmed by the repo-wide search above, is any *queryable
aggregate* over that signal — today it's `console.info` lines an operator would have to grep and
hand-tally per tenant, not a report. Building `getCodeLanguageDistribution` and its operator
script is therefore new query/reporting infrastructure over existing counters, not new counters —
a narrower reversal than "no new telemetry needed" reads on its own, but a real one, and this plan
does not paper over it by pretending the roadmap's sentence still holds unmodified.

- New narrow, tenant-scoped read on `packages/indexing/src/domain/ports.ts`'s `DocumentStore`
  port (e.g. `getCodeLanguageDistribution(tenantID): Promise<{language: string; documentCount:
  number}[]>`) — a `GROUP BY metadata->>'language'` aggregate over `source='code'` documents,
  following the exact shape/RLS discipline of `listDocumentRefs`/`getSummariesByIds`/
  `listCodeContainerFiles`. **Spec amendment, this phase's own ("Required amendments to other
  specs" above):** `spec-indexing.md`'s `DocumentStore` interface sketch (line 304) gains a dated
  amendment note adding this method's real signature, the same treatment
  `CrossFileResolver.resolve()`'s signature changes already get elsewhere in this plan.
- `PgDocumentStore` implementation, plus updating every existing `satisfies DocumentStore` test
  double in `index-document.test.ts`/`reindex-document.test.ts` in the same change — per
  `plan-code-ast-analysis.md` Phase 4's own explicit lesson that a genuinely new required port
  method must update every implementer in the same phase, not just the real adapter.
- A standalone, read-only operator script under `knowhow/tools/` (borrowing only the *operational
  shape* — least-privilege role, standalone, never-composition-root-wired — of `architecture.md`'s
  documented rule-11 exception scripts; this script is **not itself a rule-11 exception** and must
  not be added to that list, since it reads exclusively through the new
  `getCodeLanguageDistribution` port method below rather than bypassing `indexing/`'s own ports —
  contrast Workstream D/F's `detect-cross-tenant-links.ts` below, which does bypass those ports and
  is a real rule-11 exception per the Security review's cross-tenant-leakage bullet)
  that calls the new read across known tenants and prints a per-tenant, per-language document-
  count report — the concrete artifact an engineer runs before proposing the next Tier 2 language
  (Workstream B) or ranking Workstream C's next cross-file-resolver candidate. **Credential/
  privilege scope (unspecified until now):** the script authenticates with the same class of
  dedicated, non-superuser, non-`BYPASSRLS` role every other rule-11 exception script in this repo
  uses (`architecture.md`'s documented exception list), scoped to `SELECT` on `documents` **and,
  since the tenant-enumeration step below reads it directly, `SELECT` on `tenancy.tenant`** — the
  role's own grant list is not just `documents`, since `TenantLister.listCreatedBefore`
  (`packages/tenancy/src/adapters/postgres/pg-tenant-lister.ts`) issues a plain, unscoped query
  against `tenancy.tenant` (that table carries no RLS at all, per that adapter's own header
  comment) — a role with `SELECT` on `documents` alone would fail on the very first step of every
  run, before ever reaching the per-tenant document read this bullet otherwise describes in full.
  **Reuses `tools/migrate-oidc-to-tier1-sso.ts`'s exported `withRoleScopedTenantTransaction`
  directly for this per-tenant scoping, not a re-derived `BEGIN`/`SET LOCAL ROLE`/`SET LOCAL
  app.tenant_id`/`COMMIT` sequence** — that helper already takes `(pool, role, tenantId, fn)` as
  plain parameters with no dependency on the OIDC/tier1-sso domain, so this script only supplies
  its own `Pool` (built from a new, this-script-owned env-var namespace per architecture rule 13 —
  e.g. `CODE_LANGUAGE_TELEMETRY_PG_HOST`/`_PORT`/`_DATABASE`/`_USER`/`_PASSWORD`, never the
  `TIER1_MIGRATION_*` namespace, which is OIDC/tier1-sso-specific) and its own new role name; the
  helper itself needs no modification to serve a second, unrelated caller. Structured logging (the
  per-tenant success/skipped-with-error entries and the partial-coverage summary below) reuses that
  same file's exported `logEvent`/`safeErrorMessage` rather than a parallel `console.log`/ad hoc
  error-formatting implementation — the same way `tools/rollback-orphan-tenant-check.ts` already
  imports both. This script does **not** import `parseArgs`/`printUsage` from that file: those
  parse an explicit `--tenant`/`--tenants-file` CLI list, and this script deliberately takes no
  tenant arguments at all (it always enumerates every tenant via `TenantLister`, per the reasoning
  below) — a stated non-reuse because the shape doesn't fit, not an oversight.
  It enumerates known tenants via `tenancy/`'s existing `TenantLister.listCreatedBefore` (a
  cutoff far in the future returns every tenant) — **explicitly `TenantLister`, not `indexing/`'s
  own static, env-var-driven `tenantIds` config-list convention
  (`RaptorSchedulerOptions.tenantIds`/`CommunityDetectionSchedulerOptions.tenantIds`).** The two
  conventions solve different problems: `indexing/`'s static list exists so an *operator*
  explicitly curates which tenants a recurring background job runs against; this script's whole
  purpose is a report/audit *across every tenant that exists*, which is exactly `TenantLister`'s
  job. Reusing `TenantLister` here is also not the inefficiency flagged elsewhere in this
  codebase (`confluence-export-config.ts`'s own comment on the N+1 `listCreatedBefore` +
  sequential-`findByTenantId` pattern `listActiveTenantIds` replaced) — that inefficiency was a
  redundant per-tenant round trip for data a single bulk query could already answer; here, the
  per-tenant round trip (`getCodeLanguageDistribution(tenantID)`, run once per tenant through the
  exact same `withTenantScopedConnection`/RLS path every other tenant-scoped call in this codebase
  uses) is not redundant — it is the mechanism, since a non-`BYPASSRLS` role structurally cannot
  read more than one tenant's rows in a single query under this codebase's own RLS discipline.
  Never one unscoped, cross-tenant query. "Recurring" (able to enumerate all tenants over time)
  does not mean "privileged to bypass RLS on any one of them"; the same connection-per-tenant
  discipline that makes this script safe for its first run makes it safe run any number of times.
  `knowhow/tools/detect-cross-tenant-links.ts` (Security review, below) follows this exact same
  `TenantLister`-based enumeration, for the identical reason — not a second, independently-decided
  choice. **Failure isolation and partial-coverage indicator (unspecified until now, unlike this
  plan's other multi-tenant jobs — e.g. `resolution-scheduler.ts`'s `onTenantDiscoveryError`/
  `onContainerError`):** one tenant's `getCodeLanguageDistribution` call failing (a transient
  connection error, an unexpected RLS/permission issue) is caught and logged per tenant, and that
  tenant is skipped — it never aborts the whole report run for every other tenant. The printed
  report explicitly lists which tenants succeeded vs. which were skipped-with-error, so a partial
  report is visibly partial (a distinguishable "N of M tenants covered" line) rather than silently
  read as complete.
- Secondary confirming signal for Workstream C's later ranking (Phase 8): aggregate the existing
  `ingest-pipeline.ts`'s `logCodeAnalysisBranch` ("indexing: code-analysis branch") event by
  `{language, branch}` to distinguish "labeled as language X" from "actually reaching a
  successful AST parse for language X" — reuses the existing log event, adds no new telemetry.
- **Scope note:** the roadmap's Workstream B text asks only for evidence to weigh a Tier 2
  language-admission threshold against; the standalone infra this phase actually builds (a new
  `DocumentStore` port method, its Postgres adapter, an operator script, and a dedicated
  least-privilege DB role) is more machinery than that literal ask. **Decision: keep** — justified
  because Phase 8's usage-ranking need (Workstream C) shares this exact same capability, per this
  plan's own sharing assumption (above); building it once, here, to the same operational standard
  (a dedicated, non-`BYPASSRLS` role, deploy-time-verified grants once Phase 15 lands — see the
  interim-gap note immediately below) every other multi-tenant read in this codebase already
  meets, avoids the alternative of either a second, duplicate read built later for Phase 8 or an
  ungoverned, manually-run one-off script with no deploy-time verification of its own
  least-privilege role — not a broader pattern of this plan padding scope elsewhere.
- **Interim provisioning gap, named here rather than left for Phase 15 to surface first:** this
  phase's new role is **not** deploy-time-verified by `infra/ansible` when this phase ships —
  Phase 15 is where its grant template is actually added to `group_vars/all.yml`/
  `roles/knowhow/tasks/main.yml` and post-deploy-asserted, "closing the gap left when Phase 6
  introduced it without deploy-time provisioning/verification" (Phase 15's own words). Until Phase
  15 lands, an operator provisions this phase's role by hand (the same one-off `psql` grant an
  operator would run for any pre-Ansible role in this repo), and the script's own credential
  namespace (`CODE_LANGUAGE_TELEMETRY_PG_*`, above) is populated manually rather than templated —
  this phase's Acceptance bar below is scoped to "the port, adapter, script, and role exist and
  are tested," not "the role is deploy-time-verified," exactly mirroring the same
  code-complete-but-not-yet-applied distinction Phase 15 later states explicitly for its own
  Ansible dependency, applied here first since this phase is what actually introduces the gap.

**Tests:** Unit: the grouping/aggregation function against a fake reader — fixture
`{tenantId, source, language}` rows, correct per-tenant-per-language counts, a tenant with zero
code documents, a mixed-source-type tenant (non-code excluded). A further unit test covers the
secondary `{language, branch}` confirming-signal aggregation over `logCodeAnalysisBranch` events
(the deliverable above distinguishing "labeled as language X" from "actually reaching a successful
AST parse for language X"): fixture log events spanning a mix of successful/failed branches per
language assert the aggregation reports correct counts per `{language, branch}` pair, including a
language with zero successful-parse events reported as a real zero rather than silently omitted
from the output. A further unit test covers the
script's per-tenant failure-isolation logic above: a fake multi-tenant read where one tenant's call
rejects asserts the run still completes, the failing tenant is reported as skipped-with-error, and
every other tenant's real counts are still present in the report. Integration (real Postgres, rule
7): the real query against a seeded multi-tenant `documents` table, real counts match seed data,
**no cross-tenant leakage** (an explicit two-tenant test — new coverage, since nothing today tests
a tenant-wide read of this shape). No E2E — internal reporting tool, not a public entry point
(rule 8).

**Observability & rollback:** Read-only, no state mutation — nothing to roll back beyond
reverting the code; running the script twice is always safe (idempotent by construction).

**Acceptance:** Running the script against a real seeded tenant returns an accurate per-language
document-count breakdown; the paired integration test proves no cross-tenant leakage.

**Status: Done (recorded 2026-09-25).** `getCodeLanguageDistribution` added to the `DocumentStore`
port and `PgDocumentStore`, with the two-tenant no-leakage integration test; operator script
`tools/get-code-language-telemetry.ts` (untracked, 664 lines) built per spec. Currently
uncommitted/untracked.

## Phase 7 — Evaluate a regex-signature Tier 3 fallback (Workstream B, part 3 — decision memo, no implementation)

**Why next:** Genuinely open design question the roadmap flags on purpose ("evaluate... this is
the weakest link... worth scoping even though it will never get a real entity graph") — not
resolved here, only evaluated, once Phase 4's process and Phase 6's real usage data exist to weigh
against estimated cost.

- Written evaluation appended to `spec-code-ast-analysis.md`'s "Language tiers" section (or a
  standalone decision memo) enumerating real Tier 3 candidates with a plausible call-graph-like
  semantic — `sql`, `shell`, `vue`, `protobuf` per `packages/connectors/code/src/domain/
  map-file.ts`'s `LANGUAGE_BY_EXTENSION` table, none of which are on the PRD's own explicit "no
  real call-graph semantic" exclusion list (YAML/JSON/CSS/SCSS/HTML/GraphQL/Terraform/Markdown).
  Estimates engineering cost per candidate against precision/recall risk and the entity-identity
  collision risk a lower-fidelity extractor could introduce into `entities`' `UNIQUE(tenant_id,
  type, name)` constraint (Decision 4); explicitly names the new ReDoS/catastrophic-backtracking
  resource-exhaustion class a hand-rolled regex introduces that tree-sitter's native
  node-count/progress-callback guards do not automatically cover, and states that any accepted
  "go" implementation must reuse Phase 9/12's three-guard shape (size cap, non-backtracking-safe
  pattern construction, dispatch through the widened `CodeAnalysisWorkerRunner` worker-thread +
  watchdog protocol) rather than a same-thread timeout wrapper, which this repo has already proven
  cannot preempt synchronous execution (Security review, "Resource exhaustion"); ends with a
  concrete go/no-go recommendation.
- New PROPOSED entry in the spec's Decision log recording the outcome — not folded into an
  existing DECIDED row.

**Tests:** N/A — decision document, not code, mirroring `plan-code-ast-analysis.md`'s own Phase 1
precedent.

**Observability & rollback:** N/A — no runtime behavior change.

**Acceptance:** The memo exists, names a concrete non-guessed candidate list (`sql`/`shell`/
`vue`/`protobuf` at minimum), and states an explicit go/no-go recommendation; a follow-on
implementation phase is sequenced only if the repo owner accepts a "go" recommendation — not
committed by this plan.

**Status: Done (recorded 2026-09-25).** Decision memo appended to `spec-code-ast-analysis.md:204-
270` covering `sql`/`shell`/`vue`/`protobuf`; Decision 14 (line 854) records a "no-go for now"
recommendation. Decision-memo-only phase — no code expected. Currently uncommitted.

## Phase 8 — Usage-driven prioritization for cross-file resolution (Workstream C, part 1)

**Why next:** The workstream is explicitly usage-driven per the roadmap ("order by real usage,
not by gortex's own list"); every later Workstream C phase's language choice depends on this data
existing. Reuses Phase 6's telemetry entirely — no new read, only a ranked output derived from it.

- Run Phase 6's per-tenant language-distribution report plus its `logCodeAnalysisBranch`
  confirming aggregation to produce a real candidate ranking for cross-file-resolver promotion,
  explicitly superseding this plan's own placeholder cluster order (Assumptions, above).
- Written output (a candidate ranking, not a spec decision) handed to Phase 9 onward as the real
  ordering input.

**Tests:** N/A beyond what Phase 6 already covers — this phase only runs the existing tooling
against real data and records the output; no new code.

**Observability & rollback:** N/A — no runtime behavior change; nothing to roll back beyond
discarding the ranking output.

**Acceptance:** A per-language count table covers every Tier 2 language currently shipped;
Phase 9 onward's build order is set from this ranked output, not from this plan's placeholder.

**BLOCKED ON REAL DATA (recorded 2026-09-25) — no candidate ranking produced yet.** This phase's
own environment (a fresh sandbox checkout, not the dogfood/managed host) has no reachable
production or seeded tenant corpus: the local `knowhow` dev Postgres container was a brand-new,
never-migrated instance (`ag_catalog`/`public` schemas only, zero tables — confirmed by direct
`\dt` inspection) and the dedicated `knowhow_test` database, once migrated, was empty of tenant/
document rows before this check. Per this phase's own instruction not to fabricate a ranking from
invented numbers, none was produced. **What was verified instead:** the operator script itself
(`tools/get-code-language-telemetry.ts`, `pnpm run report:code-language-telemetry`) runs correctly
end-to-end against a real, reachable Postgres — migrations applied via `migrate:apply` against
`knowhow_test`, a dedicated `code_language_telemetry_reader` role provisioned by hand (mirroring
this script's own documented interim-provisioning-gap note, since Phase 15's Ansible template
doesn't exist yet), one synthetic smoke-test tenant with a handful of `source='code'` documents
seeded, the script run against it, and the printed per-tenant language counts verified to exactly
match the seeded rows (`{"language":"java","documentCount":2},{"language":"rust","documentCount":1}`,
exit code 0, "1 of 1 tenants covered"). The synthetic tenant, its documents, and the role were then
deleted, leaving `knowhow_test` as found. Phase 6's own paired integration test suite
(`packages/indexing/src/adapters/postgres/postgres-adapters.integration.test.ts`'s
`PgDocumentStore.getCodeLanguageDistribution — real Postgres` block, 4 tests including the explicit
two-tenant no-cross-tenant-leakage case) also passed against the same `knowhow_test` database,
confirming the underlying read this script depends on is correct.

**Consequence: Phase 9 onward must keep using this plan's own placeholder cluster order (JVM
[Java, Kotlin] → Rust → C# → Swift → stretch [C, C++, Ruby], "Assumptions" above) until an operator
re-runs this phase against a real deployed tenant corpus and records an actual ranking here.** This
note does not supersede the placeholder order — it only confirms the tooling that will eventually
supersede it is itself working correctly.

**How an operator produces the real ranking later:** run, against the dogfood or managed host's
real Postgres (never a freshly-migrated empty test database):

```
CODE_LANGUAGE_TELEMETRY_PG_HOST=<host> \
CODE_LANGUAGE_TELEMETRY_PG_PORT=<port> \
CODE_LANGUAGE_TELEMETRY_PG_DATABASE=<real database name> \
CODE_LANGUAGE_TELEMETRY_PG_USER=code_language_telemetry_reader \
CODE_LANGUAGE_TELEMETRY_PG_PASSWORD=<the role's real password> \
pnpm run report:code-language-telemetry
```

Required env vars: `CODE_LANGUAGE_TELEMETRY_PG_DATABASE` and `CODE_LANGUAGE_TELEMETRY_PG_USER` are
mandatory (the script fails fast with a usage message if either is missing); `_HOST` defaults to
`localhost`, `_PORT` defaults to `5432`, `_PASSWORD` is optional depending on the server's auth
config. The connecting user must already be (or be a member of) the dedicated
`code_language_telemetry_reader` role, hand-provisioned with `SELECT` on `documents` and
`tenancy.tenant` until Phase 15's Ansible template exists (see this script's own header comment,
"Interim provisioning gap"). No `--tenant` argument exists or is needed — the script always
enumerates every tenant via `TenantLister`. Take the printed per-tenant, per-language counts (plus
the secondary `{language, branch}` confirming signal Phase 6 also built over
`logCodeAnalysisBranch`) and replace this note with the real ranking before treating it as
Workstream C's ordering input.

**Second attempt (recorded 2026-09-25, later same day) — still blocked, but for a more specific
reason than "no corpus exists":** this attempt went further than the first — it set up a real
local dogfood stack (`just dev`) and pointed the `code` connector at genuinely real,
already-mirrored repos (`~/knowhow-mirrors/go`, `~/knowhow-mirrors/justpark` — sparse mirrors of
`parkhub/go`/`parkhub/justpark` prepared in an earlier session), registered a real tenant via the
actual `/api/accounts/register` endpoint, and confirmed real ingestion activity (parsing,
enrichment-layer resolution, per-file `indexing: code-analysis branch` log lines) against that
tenant. **No ranking was produced even so, and none should be recorded from this run:**

- After ~30 minutes, only ~16 `documents` rows existed, and every one was a dotfile/config file
  (`.bazelversion`, `.ctags`, `.gitignore`, `.golangci.yml`, ...) — zero real `.go`/`.php` source
  files were ever reached. `uniq -c` on the server's per-file log lines showed the exact same
  handful of early-alphabetical files recurring roughly once per scheduler tick (60s cadence;
  `.ctags`/`.bazelversion` each logged 20 times in a 20-minute window) — the per-container fetch
  cursor was not advancing past its first page across ticks.
- The likely (not fully root-caused) trigger: this dev environment's Doppler `dev` config already
  had `CONNECTORS_CONFLUENCE_INSTANCES` enabled, pointing at tenant `a76552cc-...` — a tenant ID
  that does not exist in this freshly-migrated database (pre-existing misconfiguration, not
  something this attempt introduced). Every scheduler tick logs `connectors/runtime: scheduler
  tick failed Error: cannot access connector sync state: tenant "a76552cc-..." is not_found` from
  inside `runDuePerContainerFetches`'s `Promise.all`. `run-due-syncs.ts`'s own doc comments say
  different containers/instances are deliberately run concurrently (`Promise.all`, not sequential)
  specifically so one bad container can't block others — but the observed symptom (this dev
  environment's real `code` containers never advancing past page 1, tick after tick, for as long
  as the unrelated `confluence` instance keeps failing) doesn't match that intent. **This is worth
  a repo-owner-triaged bug report independent of this plan** — if a single misconfigured connector
  instance can silently stall every other instance's progress, that's a production-relevant defect
  in `connectors/runtime`, not just a sandbox inconvenience.
- Separately, even setting the above aside: per-document throughput looked CPU-bound and slow
  (local embedding inference, no GPU) — on the order of a document a minute when it was making any
  progress at all. Full ingestion of the two mirrors (1,326 + 10,128 `git ls-tree` entries, before
  the connector's own lockfile/data-file filtering) would not complete in a single working session
  at that rate even with the scheduler bug fixed.
- Per this phase's own standing instruction not to fabricate a ranking from thin data: 16
  dotfile-only documents is not a per-language usage signal and is not recorded as one. **The
  placeholder cluster order (JVM → Rust → C# → Swift → stretch) still stands** — unchanged from
  the first attempt's conclusion above. The dev stack raised for this attempt was torn down
  (`just down`, which runs `just db-backup` first) rather than left running unattended.

## Phase 9 — JVM cluster: Java (+ Kotlin) `CrossFileResolver` [placeholder priority — see Phase 8]

**Why next:** Named directly in the roadmap's Workstream C summary; sequenced first among the
language-cluster phases only as this plan's placeholder (Phase 8's real data may reorder it) —
Java/Kotlin's Gradle/Maven manifest-based classpath resolution is a single well-defined mechanism
to prove the "Tier 2 promotion" pattern once, mirroring TypeScript/JS's walking-skeleton role for
Tier 1 (`plan-code-ast-analysis.md` Phase 4's own precedent). Depends on Phase 8 for real ranking
and Phase 3's confirmed per-run duration logging for later comparison.

- **First deliverable resolves open question 1 for this cluster**: spec amendment to
  `spec-code-ast-analysis.md`'s Architecture & design section (new Decision, mirroring Decisions
  2/9's style) deciding exact classpath-resolution semantics for Java/Kotlin (single-module
  classpath vs. multi-module Maven/Gradle project graph; how a Kotlin file resolving a
  Java-declared symbol, and vice versa, is handled) — not resolved by this plan.
- **Port-signature correction, applying a DECIDED call (repo owner, not re-litigated here):
  `CrossFileResolver.resolve()` widens from a synchronous `ResolvedImportEdge[]` return to an
  async `Promise<ResolvedImportEdge[]>`.** This phase, not a later one, is where it must land —
  the worker-thread + main-thread watchdog dispatch this phase's own manifest-extraction guards
  require (below) is inherently asynchronous, and every other cross-module port in this repo
  (`Embedder.embed`, `Enricher`'s five methods, `ChatModel.generateJSON`) is already async — a
  synchronous `CrossFileResolver` was the one outlier, not a deliberate design choice worth
  preserving. Concretely: `packages/code-analysis/src/domain/ports.ts`'s interface signature
  changes; every real implementer is updated in this same phase, not left for whichever later
  phase happens to trip over the mismatch — the four already-shipped Tier 1 resolvers
  (`typescript-/php-/go-/python-cross-file-resolver.ts`, `plan-code-ast-analysis.md`) each gain
  `async` on their existing `resolve()` method (a pure signature change: none of their bodies do
  any async work today, so this changes no behavior for Tier 1, only its contract), alongside
  every `satisfies CrossFileResolver` test double across their own test suites — the same
  "a required port change updates every implementer in the same phase" discipline Phase 6 states
  for `DocumentStore`. `resolve-cross-file-edges.ts`'s orchestration (already an `async
  execute()`) adds one `await` at its existing `resolver.resolve(...)` call site; no further
  shape change is needed there. This phase's own deliverables include the dated amendment note to
  `spec-code-ast-analysis.md`'s "Ports" section this correction obligates (widening the documented
  `CrossFileResolver.resolve()` sketch to the async signature above), the same "the phase making
  the code change also amends the spec in the same phase" convention Phase 1/18 already use
  elsewhere in this plan — see "Required amendments to other specs" below for why this document
  itself only flags that amendment rather than making it now, and "Compatibility & rollout" for
  why this is a pre-ship contract correction rather than a live breaking change.
- New `JAVA_IMPORTS_QUERY`/`extractJavaImports` in `adapters/queries/java.ts` (and the Kotlin
  equivalent), wired into `tree-sitter-code-parser.ts`'s existing `buildGrammarSet` call for each
  language — currently `undefined` for both (confirmed in code: every Tier 2 grammar set carries
  no imports query/extractor today), the concrete structural prerequisite this workstream adds.
- New `packages/code-analysis/src/adapters/java-cross-file-resolver.ts` and
  `kotlin-cross-file-resolver.ts`, following the `{Lang}CrossFileResolverOptions`/`supports`/
  `preload`/`resolve` shape of `go-/php-/python-/typescript-cross-file-resolver.ts` exactly, and
  reusing `cross-file-resolver-shared.ts`'s `repoBranchOf`/`analyzeTargetFile`/
  `resolveTargetSymbol`/`findContainerManifest` helpers, resolving classpath entries from
  `pom.xml`/`build.gradle(.kts)` per the spec amendment above. **`pom.xml` is untrusted XML
  content read from indexed repositories — a genuine XXE surface, unlike every other Tier 2
  manifest this workstream reads (JSON/TOML/text), which have no DTD/external-entity concept at
  all.** The spec amendment above must also name the concrete mitigation, implemented as **one
  shared primitive reused by Phase 11's `.csproj` parsing, not re-derived per manifest format** —
  the same drift this repo's own `packages/lazy-load/`/`packages/framing/` extractions were built
  to close after `embedding/`/`reranking/` and `search/`/`reranking/` each independently
  reimplemented the identical fix and drifted (their own header comments). Concretely: a new
  `parseManifestXmlSafely` helper in `packages/code-analysis/src/adapters/safe-manifest-xml.ts`
  (a sibling shared file to the existing `cross-file-resolver-shared.ts`, the same
  "one shared file inside one module" shape those per-language resolvers already use — this stays
  inside `code-analysis/`'s own package boundary, so it doesn't need `lazy-load`/`framing`'s
  non-module-exception top-level-package treatment, which exists specifically for sharing *across*
  module boundaries): select/configure an XML parser that never resolves external entities or
  DTDs by default (e.g. a parser with no DTD support at all, such as `fast-xml-parser`'s default
  mode — not a full DOM parser with entity-expansion enabled), and explicitly reject or strip any
  `<!DOCTYPE` declaration before parsing untrusted manifest content, mirroring tree-sitter's own
  zero-code-execution-surface guarantee for source files (`plan-code-ast-analysis.md`'s
  established baseline) rather than trusting the XML parser's own defaults unverified. Phase 11
  imports and calls this same function unmodified for `.csproj` — it does not write its own
  DOCTYPE-rejection logic. `build.gradle(.kts)` is Groovy/Kotlin DSL, not XML, and carries no
  equivalent risk of XXE — parsed as plain text/regex per the Security review's existing "never
  executing untrusted build manifests" constraint, not evaluated for XXE.
  Three further guards, all required by this phase rather than assumed, and — corrected here —
  **not scoped only to the regex-extraction path: every manifest extraction call this phase makes,
  the safe-XML parse for `pom.xml` included, goes through all three:** (1) **manifest size
  cap, factored into one shared helper reused by every later manifest-reading phase in this plan
  (Phase 10/11/12/15/16), not re-implemented per manifest format** — a new `checkManifestSizeCap(
  content: string, maxBytes: number): { withinCap: boolean; byteLength: number }` pure function in
  a new sibling file, `packages/code-analysis/src/adapters/manifest-size-guard.ts` (the same "one
  shared file inside `code-analysis/`'s own package boundary" shape as `safe-manifest-xml.ts`
  above and `cross-file-resolver-shared.ts`), barrel-exported from `packages/code-analysis/src/
  index.ts` alongside `parseManifestXmlSafely` so every consumer imports it as `import {
  checkManifestSizeCap } from "@knowhow/code-analysis"` (architecture rule 14, never a deep
  import). `pom.xml`/`build.gradle(.kts)` content is passed through it before being handed to
  either the XML parser or the regex extractor (mirroring tree-sitter's own byte/line pre-check);
  an oversized manifest (`withinCap: false`) is treated as unresolvable-classpath rather than
  attempted, so a maliciously oversized manifest can't drive excessive parse cost even with
  DTD/entity resolution already disabled. The function itself does no logging — each call site
  (this phase and Phase 10/11/12/15/16) logs its own `manifest-size-exceeded` event using the
  returned `byteLength`, per this phase's own field-exclusion rule below, since only the call site
  knows which tenant/container/file/`manifestKind` the check was for; (2) **the `build.gradle(.kts)` dependency-extraction regex itself must be
  written to be non-backtracking-safe** (bounded/possessive quantifiers only, no nested unbounded
  repetition over overlapping character classes), proven by this phase's own pathological-input
  test (below) completing in bounded, near-linear time on the size-capped input — **this phase
  does NOT claim a same-thread timeout as a guard here, because this repo has already proven one
  doesn't work for synchronous execution**: `packages/mcp-server/src/adapters/toon-encoding.ts`'s
  own header comment (a `setTimeout`/`Promise.race` wrapper "cannot actually preempt" a synchronous
  call "because Node is single-threaded") and `packages/code-analysis/src/adapters/
  tree-sitter-code-parser.ts`'s own header comment (the identical reasoning, which is why that
  adapter uses tree-sitter's native in-parser `progressCallback` instead) are this repo's own
  documented proof of exactly that — **this guard is specific to the regex path (no regex, no
  backtracking risk), unlike (1) and (3) which apply to every manifest format this phase and Phase
  11/12 read, XML included**; (3) **defense-in-depth beyond the regex's own construction and the
  size cap, applying equally to the XML-parsing path — a synchronous, untrusted-content parse can
  hang regardless of whether it's regex-based or XML-based (deeply nested/adversarial XML can still
  blow up a parser's internal recursion or attribute handling even with DTD/entity resolution
  already disabled, the same class of risk tree-sitter's own node-count guard exists to bound for
  source files) — reused by Phase 11's `.csproj` parsing and Phase 12's `Package.swift` extraction
  rather than each phase building its own copy:** every extraction call — `parseManifestXmlSafely`
  for `pom.xml`/`.csproj` and the regex extractor for `build.gradle(.kts)`/`Package.swift` alike —
  is dispatched through the SAME worker-thread mechanism `CodeAnalysisWorkerRunner`
  (`packages/indexing/src/adapters/code-analysis/code-analysis-worker-runner.ts`) already uses to
  bound `CodeParser.parseFile` — genuine OS-thread-level termination via `worker.terminate()` from
  the main thread, which (unlike a same-thread race) actually can stop a hung synchronous call,
  XML or regex. **Barrel export, not a deep import (architecture rule 14):** `parseManifestXmlSafely`
  is exported from `packages/code-analysis/src/index.ts` (a new named export alongside
  `TreeSitterCodeParser`/the four `*CrossFileResolver`s already there) — `indexing/`'s worker-thread
  code (`code-analysis-worker-thread.ts`, `packages/indexing/src/adapters/code-analysis/`, the module
  that actually calls this function per the widened protocol below) imports it as
  `import { parseManifestXmlSafely } from "@knowhow/code-analysis"`, never as a deep import into
  `code-analysis/src/adapters/safe-manifest-xml.ts` directly — the same barrel-only surface every
  other cross-module consumer of `code-analysis/` already respects. **Honestly: that existing worker's message protocol doesn't cover manifest
  extraction today** (it only handles `{type: "parse", ...}` for one already-scheduled source file,
  confirmed in `code-analysis-worker-thread.ts`) — extending it is this phase's own small, scoped
  addition, reusing the mechanism's existing spawn/watchdog/terminate pattern rather than inventing
  a second, parallel one: a new `{type: "extract-manifest", manifestContent, manifestKind}` message
  handled by the same per-container worker `resolve-cross-file-edges.ts` already spawns for that
  container's file-parse loop — `manifestKind` (`"pom.xml"` | `"csproj"` | `"gradle"` |
  `"swift-package"`) selects which extraction function the worker invokes internally
  (`parseManifestXmlSafely` for the two XML kinds, the corresponding regex extractor for the other
  two) — guarded by the exact same main-thread wall-clock watchdog (`parseOneFile`'s
  `watchdog`/`onWatchdogTimeout`) that already terminates and replaces a stuck worker today,
  regardless of which `manifestKind` was in flight. `CrossFileResolver.resolve()` itself is a
  pure function — now genuinely `async` per this phase's own port-signature correction above —
  taking already-extracted manifest data as a plain input (a `{packageName, classpathEntries}`-
  shaped DTO) rather than reading/parsing the manifest itself; `resolve-cross-file-edges.ts`
  performs the extraction step — XML or regex — via the widened worker protocol, `await`s it, and
  then `await`s `resolve()` — preserving `code-analysis/`'s zero-I/O-leaf property
  (`plan-code-ast-analysis.md`'s established baseline): the module doing computation stays pure
  (no actual I/O happens inside `resolve()` itself — it only awaits a value already computed by
  `indexing/`'s own worker thread before being called), `indexing/`'s own orchestration keeps
  owning the one worker thread and its watchdog, exactly as it already does for parsing. A
  manifest rejected for DOCTYPE/external-entity content, or for
  exceeding the size cap, logs a distinct `manifest-xxe-rejected` / `manifest-size-exceeded` event
  (mirroring Phase 22's `reach-cap-exceeded` `failureReason` convention) rather than falling into
  the same undifferentiated parse-failure bucket as an ordinary malformed manifest, giving an
  operator a signal distinguishing a probable exploitation attempt from benign breakage; a manifest
  extraction that trips the widened worker's watchdog — whichever `manifestKind` was in flight —
  logs a distinct `manifest-extraction-watchdog-timeout` event, the same differentiation principle
  applied to this new failure mode. **Field-exclusion rule for all three events (unstated until
  now, unlike Phase 23's reach-index-divergence event which explicitly excludes entity content):**
  a `pom.xml`/`build.gradle(.kts)` (and, per Phase 11/12, `.csproj`/`Package.swift`) manifest can
  embed a private registry URL with an embedded credential, an internal hostname, or another
  operator-sensitive string inside a dependency coordinate — none of these three events' payloads
  may ever include the manifest's own byte content or any string parsed out of it (a dependency
  name/version/URL); each event carries only structural/identifying fields (`manifestKind`,
  tenant/container/file identifiers, the configured size cap and the manifest's actual byte length
  for `manifest-size-exceeded`, elapsed time for `manifest-extraction-watchdog-timeout`) — the same
  "structural fields only, never row/file content" discipline Phase 23's `reach-index-divergence`
  event states explicitly for entity content. Phase 11 and Phase 12 reuse these same three events
  (scoped to the guards that apply to their own manifest format) and inherit this same
  field-exclusion rule rather than restating or re-deriving it.
- **Port widening, not just an internal wire-protocol addition — a real gap in the text above,
  corrected here rather than left for a reader to notice `CodeAnalysisWorkerRunner`'s own
  documented contract never actually grew to match it:** everything above extends the worker
  THREAD's internal message protocol (`{type: "extract-manifest", ...}`), but
  `CodeAnalysisWorkerRunner` is a domain-owned port (`packages/indexing/src/domain/ports.ts`,
  architecture rule 3), not an adapter-private detail — its own header comment documents a single
  `parseFiles(...)` method wrapping `CodeParser.parseFile` specifically. Teaching the adapter to
  speak a message shape its own domain-owned interface never declares is exactly the "port
  interface lives in the adapter package instead of the domain" red flag
  (`docs/rules/architecture.md`'s "Red flags" list) — the port itself must say what the adapter can
  now do. This phase therefore widens `CodeAnalysisWorkerRunner` with a second method,
  `extractManifest(manifestContent: string, manifestKind: "pom.xml" | "csproj" | "gradle" |
  "swift-package" | "setup.py", timeoutMicros: number): Promise<ExtractedManifestData>` (a plain
  DTO return — `{packageName, classpathEntries}` for the classpath-bearing kinds, an equivalent
  shape for the others), and dated-amends that port's own header comment to state it now bounds two
  related code-analysis-domain capabilities behind one long-lived worker — parsing a source file,
  and extracting a manifest — while remaining, exactly as documented today, **`resolve-cross-file-
  edges.ts`'s only consumer** (both methods are called from that same file, per the deliverable
  text above): the single-consumer invariant is explicitly preserved by this widening, not silently
  dropped or left for a reader to reconcile themselves. The one real adapter implementation and
  `resolve-cross-file-edges.test.ts`'s own `satisfies CodeAnalysisWorkerRunner` fake are both
  updated in this same phase, per this plan's own "a required port change updates every implementer
  in the same phase" discipline (Phase 6/9's own async-signature correction above already states
  this for other ports).
- **Shared non-module primitive, extracted now rather than left for Phase 22 to either misuse this
  same code-parsing-scoped port or hand-copy an independent second implementation of the identical
  mechanism (closing a gap Phase 22 would otherwise hit — see that phase's own corrected design):**
  the actual "spawn one long-lived `worker_threads` worker, dispatch typed messages to it one at a
  time, guard every dispatch with a main-thread wall-clock watchdog that can `worker.terminate()`
  and respawn a fresh worker on crash/timeout" mechanism inside `code-analysis-worker-runner.ts` has
  no dependency on anything code-analysis-specific in its own spawn/dispatch/watchdog/respawn loop —
  only the message/result payload *shapes* (`parseFiles`'s `CodeAnalysisWorkerParseInput`/
  `CodeFileAnalysis`, this bullet's own `extractManifest` DTOs) are code-analysis-domain concepts.
  This phase extracts that generic mechanism into a new non-module primitive,
  `packages/worker-runner/` (the same "no domain/app/adapters split — a plain, generic utility with
  no plausible second backing technology" ceremony-skipping rule `crypto/`/`lazy-load/`/`framing/`/
  `timeouts/` already use, per `docs/rules/architecture.md`'s own "Apply DDD/hexagonal — don't
  cargo-cult it"): a single generic function/class parameterized over the worker's own
  message/result types (e.g. `runOnBoundedWorker<TMessage, TResult>(...)`), reused unmodified by
  `code-analysis-worker-runner.ts` (a pure, behavior-preserving refactor — the existing
  `code-analysis-worker-runner.test.ts` suite, including its own "treats a worker that never
  responds ... as a crash via its own watchdog" case, passes unchanged against the refactored
  adapter) and, per Phase 22's own corrected design below, by that phase's unrelated graph-walk
  concern too — the same "extract once two unrelated consumers need the identical primitive"
  pattern this repo's own `lazy-load`/`framing` header comments already document, applied
  proactively here (both consumers are already known at plan-authoring time) rather than after a
  second, drifted hand-copy actually ships in production. **Acknowledged deviation from this
  repo's own established reactive-extraction precedent, stated rather than left implicit:**
  `lazy-load/`, `framing/`, and `cursor-codec/` were each extracted only after a second
  implementation had already shipped and independently drifted, not ahead of one — this is a
  narrow, deliberate exception to that norm, justified specifically because Phase 22's own
  consumer is not speculative future work but a phase this same plan already fully specifies below
  (its BFS worker-thread dispatch, `GraphWalkWorkerRunner`, names `runOnBoundedWorker` by name as
  what it is built on); proactive extraction here avoids shipping this phase's own adapter with
  inline spawn/watchdog/respawn logic that Phase 22 would otherwise have to either hand-copy a
  second time or immediately refactor back out, within this same plan's own execution window
  rather than across genuinely independent, unplanned future features the way the three cited
  precedents were.
- **Composition-root registration, corrected for uniform failure containment (a real gap this
  phase's own additions widen — verified against the real code, not assumed):
  `apps/server/src/main.ts`'s existing `d.7` grammar-preload block
  (`await Promise.all(SUPPORTED_LANGUAGE_FAMILIES.map((family) => codeParser.preloadLanguage(family)))`,
  ~line 2128) and its `d.9b2` resolver-preload block
  (`await Promise.all([typeScriptCrossFileResolver.preload(), ...])`, ~lines 2744-2749) both wrap
  every language's preload in one bare `Promise.all` today — `Promise.all` rejects its whole
  aggregate the instant any single element rejects, and both blocks run at startup, before the
  server accepts traffic, so one language's `preloadLanguage`/`preload()` failure (a missing/corrupt
  `.wasm` grammar file, a resolver's own preload throwing) crashes the ENTIRE process, not just that
  language — directly contradicting this plan's own "Dependency-failure containment is uniform ...
  never a whole-tenant or whole-system failure" claim (Compatibility & rollout, below). Every
  language this phase and Phases 10-13 add to these same two `Promise.all` calls widens this blast
  radius further (four Tier 1 + two Tier 2 languages today would become up to eleven single points
  of total-server-startup failure), so the fix lands here, once, rather than being deferred to
  whichever later phase happens to trip over it in production.** This phase introduces a small,
  unit-testable helper, `preloadAllOrDegrade<T>(items: T[], preload: (item: T) => Promise<void>,
  onFailure: (item: T, error: unknown) => void): Promise<Set<T>>` (new file
  `apps/server/src/config/preload-all-or-degrade.ts` — composition-root-only glue per architecture
  rule 5, not a `code-analysis/`- or `indexing/`-owned concept, so it does not belong inside either
  module), which awaits every item's preload independently (`Promise.allSettled` under the hood),
  calls `onFailure` and logs a new `codeanalysis-preload-failed` structured event
  (`preloadKind: "grammar" | "resolver"`, the language/resolver identifier, the error) for any
  rejection, and resolves to the `Set` of items that succeeded — the aggregate call itself can never
  reject. Both `d.7` and `d.9b2` are rewritten to call this helper instead of a bare `Promise.all`;
  a language whose grammar preload failed is excluded from `SUPPORTED_LANGUAGE_FAMILIES`'s effective
  set for the remainder of that process's lifetime, and a resolver whose
  `preload()` failed is excluded from the `crossFileResolvers` array passed to
  `resolve-cross-file-edges.ts` — this phase constructs both the Java and Kotlin resolvers with the
  shared `codeParser`, and registers them through this corrected wrapper and the `crossFileResolvers`
  array — no other file changes, since `resolve-cross-file-edges.ts` dispatches generically via
  `.find(r => r.supports(language))`. Phases 10-13 reuse the same corrected wrapper by construction
  (it is now the only preload call site in `main.ts`), rather than each phase re-deciding this.
  **`codeParser.supports()` correction — closing a real gap, not restating an existing property
  (verified against the real code, not assumed): `TreeSitterCodeParser.supports(language)`
  (`packages/code-analysis/src/adapters/tree-sitter-code-parser.ts`) today is `return
  normalizeLanguage(language) !== undefined` — a purely static check against the recognized-family
  list, with zero awareness of whether that family's grammar ever actually finished loading. A
  language whose `preloadLanguage` rejected at startup is therefore still reported as "supported" by
  `supports()`; `computeCodeAnalysis` (`packages/indexing/src/app/ingest-pipeline.ts`) trusts that
  `true` and calls `codeParser.parseFile(...)` synchronously, uncaught, and `parseFile` itself throws
  ("grammar for language ... is not loaded yet — await preloadLanguage(...) before calling
  parseFile()") because `resolveGrammarSet` finds no loaded grammar set for that family — an
  uncaught throw straight out of `IndexDocument`/`ReindexDocument.execute()`, not the graceful
  "unsupported language" fallback this bullet previously (incorrectly) claimed already existed. This
  phase closes the gap where it actually lives — inside `TreeSitterCodeParser` itself, not in
  `main.ts`'s wiring — since `computeCodeAnalysis` calls `codeParser.supports()`/`.parseFile()`
  directly on the shared instance regardless of what `preloadAllOrDegrade`'s returned `Set` contains;
  threading that `Set` through `main.ts`'s own call sites would not help, because `supports()` is
  the one method every real call site actually consults. Concretely: `TreeSitterCodeParser` gains a
  private `preloadFailed: Set<SupportedFamily>` field; `preloadLanguage(language)`'s existing
  `await this.loaders[family]()` call is wrapped in `try/catch` — on success, `family` is removed
  from `preloadFailed` (so a later successful retry, e.g. after a process restart, un-fails it); on
  rejection, `family` is added to `preloadFailed` and the same error is rethrown unchanged (so
  `preloadAllOrDegrade`'s own `Promise.allSettled`-based failure containment and its
  `codeanalysis-preload-failed` log still see the rejection exactly as before — this is additive
  bookkeeping, not a change to `preloadLanguage`'s existing contract or its caller-visible
  behavior). `supports(language)` changes from a purely static check to `const family =
  normalizeLanguage(language); return family !== undefined && !this.preloadFailed.has(family)` —
  still synchronous, still no new dependency, and unaffected for the ordinary case (before preload
  has ever been attempted, or once it has succeeded, `preloadFailed` is empty for that family, so
  `supports()` behaves exactly as it does today). With this fix, `computeCodeAnalysis`'s existing
  `codeParser.supports(codeMetadata.language)` guard now correctly returns `false` for a
  preload-failed language, `parseFile` is never called for it, and the document falls through to
  the pre-existing, already-tested "unsupported language"/`codeAnalysis: null` fallback path — the
  graceful degradation this bullet always intended, now actually wired to the state
  `preloadAllOrDegrade` computes. `parseFile`'s own "grammar ... is not loaded yet" throw is
  unchanged and still correct as a genuine programming-error guard for the one remaining case it
  covers: a caller invoking `parseFile` for a language whose `preloadLanguage` was never even
  attempted (not failed — never called at all), which stays a real bug, not a runtime condition
  to degrade from. **New unit tests (this phase's own, alongside `preloadAllOrDegrade`'s tests
  below):** `preloadLanguage` rejecting for a given family causes a subsequent `supports(family)`
  call to return `false` (and `parseFile` is asserted never called for it, mirroring
  `computeCodeAnalysis`'s own real guard shape); a family that later successfully preloads (the
  retry case) is asserted to flip `supports()` back to `true`; a family whose `preloadLanguage` was
  simply never called at all still returns `true` from `supports()` and still throws from
  `parseFile()`, proving the fix narrows exactly the failed-preload case and does not paper over the
  genuine programming-error case `parseFile`'s own throw exists to catch.
  **Scope note:** the roadmap's Workstream C text asks only for a new Java/Kotlin
  `CrossFileResolver`; the `preloadAllOrDegrade` startup-reliability fix above, and this
  `supports()` correction it depends on to actually take effect, are a deliberate,
  minor addition beyond that literal ask. **Decision: keep** — justified because this phase, not
  a hypothetical later one, is what first pushes `SUPPORTED_LANGUAGE_FAMILIES`/
  `crossFileResolvers` past the four Tier 1 languages the existing bare `Promise.all` calls were
  written against, making this phase the first to concretely widen the composition root's
  already-latent single-point-of-total-startup-failure defect (and Phases 10-13 would each widen
  it further still); fixing it once, here, against a real, already-latent bug this phase itself
  is verified to make worse — rather than deferring it to whichever later phase happens to trip
  over it in production, or letting five more language-cluster phases silently compound it —
  costs one small, independently unit-tested helper plus one small, independently unit-tested
  correction to an existing method, not a broader pattern of scope creep elsewhere in this plan.
  **Why not its own small phase between Phase 3 and this one, stated explicitly rather than left
  for a reader to weigh unassisted:** splitting this fix into a standalone phase was considered and
  rejected — the fix touches exactly the two composition-root call sites (`d.7`/`d.9b2`) and the
  shared `TreeSitterCodeParser` instance this phase is already editing to register Java/Kotlin's own
  preload/`crossFileResolvers` entries, so a standalone phase would either re-touch those same lines
  a second time for no independent reason, or, if sequenced first, leave them in a still-latent state
  for however long that phase took to land with no new language yet depending on the fix to justify
  its own existence. Bundling means the fix and the first concrete widening that makes it worse land
  in one reviewable, testable unit instead of two artificially separated ones.

**Tests:** Unit (majority): `JavaCrossFileResolver`/`KotlinCrossFileResolver.resolve` against
small in-memory `repoFiles` + a fixture `pom.xml`/`build.gradle`, correct classpath-based
resolution and correct external-dependency dropping; the new imports-query extractors tested the
same way Tier 1's original parser tests were. **XXE-rejection negative test (new, mandated by this
phase's own mitigation — not just the happy-path classpath test above):** a fixture `pom.xml`
carrying a `<!DOCTYPE` declaration with an external/parameter entity (a classic `SYSTEM
"file://..."` payload) asserts the parser rejects it — either the parse call throws, or the entity
is never expanded into the parsed classpath data — with no external-entity-triggered side effect (a
resolved file path or an outbound request from the parser), **verified by interception, not merely
by inspecting the parsed result:** the test spies on/stubs the Node primitives an expanded
`SYSTEM "file://..."` or `SYSTEM "http://..."` entity would have to go through to have any real
effect (`node:fs`'s `readFile`/`readFileSync`/`open` and `node:http`/`node:https`'s
`request`/`get`, or the equivalent primitive the chosen XML library dispatches through internally)
and asserts zero calls across the whole parse attempt — the same technique this repo already uses
to assert "no real I/O occurred" for a security-relevant negative case, so the test fails loudly if
a future dependency swap reintroduces DTD/entity support silently rather than only if the specific
crafted payload used here happens to also corrupt the returned classpath data. A paired well-formed-manifest fixture
with no DOCTYPE proves the mitigation doesn't reject valid `pom.xml` files. **`checkManifestSizeCap`
itself is unit-tested directly, once, here (the shared helper Phase 10/11/12/15/16 reuse
unmodified — its correctness is proven exactly once, not re-proven per manifest format):** a
content byte-length under the cap returns `withinCap: true`; exactly at the cap returns `true`
(the boundary is inclusive); one byte over returns `false`; the returned `byteLength` matches the
real UTF-8 byte length of a multi-byte-character fixture (not the string's `.length`, which
undercounts non-ASCII content). A companion test asserts
a manifest exceeding the configured size cap is treated as unresolvable-classpath without ever
reaching the parser, logging `manifest-size-exceeded`; a companion test for `build.gradle(.kts)`'s
regex extraction feeds a deliberately pathological input (a long repeated-character run against the
extraction pattern, at the size cap's boundary) and asserts it completes in bounded, near-linear
time — proving guard (2)'s non-backtracking construction, not proving a timeout intervened, since
none exists at this layer (per the guard text above). **Deterministic, non-flaky measurement
technique for "bounded, near-linear time" (unspecified until now):** wall-clock timing via
`performance.now()` around the extraction call, measured at **two or more input sizes at/under the
size cap** (e.g. N bytes and 2N bytes of the pathological pattern) and asserted as a **ratio**
between the two durations, not an absolute millisecond ceiling — a generous bound (e.g. the 2N run
completing in under 4x the N run's duration) is deliberately loose enough to absorb ordinary CI
scheduling noise (satisfying rule-testing rule 5's no-flaky-tolerance bar) while still reliably
catching the many-orders-of-magnitude blowup catastrophic backtracking would actually produce —
this test's job is only to catch exponential blowup, not to assert a precise complexity class or a
tight absolute timing bound. **Two further tests, mirroring
`code-analysis-worker-runner.test.ts`'s own existing "treats a worker that never responds ... as a
crash via its own watchdog" case — one per `manifestKind` family, since guard (3) covers both:**
the widened worker protocol is fed a fixture `extract-manifest` handler that never responds for
`manifestKind: "gradle"` (the regex path) and asserts the main-thread watchdog terminates it and
logs `manifest-extraction-watchdog-timeout`; a second, identically-shaped test repeats this for
`manifestKind: "pom.xml"` (the XML-parsing path) — proving guard (3)'s reuse of the existing
mechanism actually bounds a hang the size cap alone didn't catch, for the XML parser just as much
as for the regex extractor, not only the regex path. **Field-exclusion test for all three events
(new — mirrors Phase 23's own `reach-index-divergence` payload-assertion test, the precedent this
phase's field-exclusion rule above cites but, until now, never itself tested):** for each of
`manifest-xxe-rejected`, `manifest-size-exceeded`, and `manifest-extraction-watchdog-timeout`, a
unit test triggers the event against a fixture manifest whose content embeds a fake,
recognizable credential-shaped string (e.g. a private-registry URL with an embedded basic-auth
token inside a dependency coordinate) and asserts the logged event object contains only the
stated structural fields (`manifestKind`, tenant/container/file identifiers, the size cap/byte
length or elapsed-time fields as applicable) and **does not** contain that fixture string, or any
other substring of the manifest's own raw content, anywhere in the logged payload — proving the
field-exclusion rule is enforced in the actual logging code, not merely described in prose, the
same standard Phase 23's own divergence-payload test holds `reach-index-divergence` to. Phase 11
and Phase 12 each add the identical test, adapted to their own manifest fixtures (`.csproj`,
`Package.swift`), rather than inheriting Phase 9's coverage by assertion alone. **`preloadAllOrDegrade`
unit tests (new — the composition-root failure-containment fix above, extracted specifically so it
is unit-testable per rule-testing rule 1):** a fixture set of items where one preload rejects and
the others resolve asserts (a) the aggregate call itself never rejects, (b) every succeeding item
is present in the returned `Set`, (c) the failing item is absent from it, and (d) `onFailure` is
called exactly once for the failing item with its real error — proving one language's preload
failure can no longer take down every other language's, let alone the whole process; a companion
test with zero failures asserts every item is present and `onFailure` is never called (no
behavior change for the happy path). Integration
(one per language, real dependency): a small real fixture repository through
the real `resolve-cross-file-edges.ts` use case, asserting the expected `calls` link lands via the
existing, unmodified `upsertEntities` path. E2E: none new — `plan-code-ast-analysis.md` Phase 4's
single e2e already proves the pipeline shape; per rule-testing's pyramid, a second e2e re-proving
the same shape is not warranted.

**Observability & rollback:** Reuses the exact per-language/per-file isolation and Phase 3's new
logging already in `resolve-cross-file-edges.ts` — no new mechanism, plus this phase's own new
`codeanalysis-preload-failed` event (see the corrected composition-root registration above:
`preloadKind: "grammar" | "resolver"`, the language/resolver identifier, the error — logged once per
failed preload, at startup, distinct from any per-file/per-run failure event). **Restating this
phase's own new log events, per the convention Phase 18/22/23 already establish (a new event
introduced elsewhere in a phase is restated in this subsection, not left only in the deliverables
prose):**
`manifest-xxe-rejected` and `manifest-size-exceeded` (a rejected/oversized `pom.xml` or
`build.gradle(.kts)`) and `manifest-extraction-watchdog-timeout` (the widened worker's watchdog
firing during manifest extraction), each field-excluded per this phase's own field-exclusion rule
above (structural fields only, never manifest content). **Alerting parity with the Security
review's `cross-tenant-leak-detected`/`reach-cap-exceeded` precedent (a real gap, closed here
rather than left implicit):** `manifest-xxe-rejected` (a probable exploitation attempt) and
`codeanalysis-preload-failed` (a startup dependency failure narrowing effective language
coverage for the remaining process lifetime) are both logged at `error` severity, the same
escalation those two events already get — this repo's own decided operational posture for a
self-hosted deployment with no external paging infrastructure (`docs/ops/hosting.md`: "This
system has no alerting/paging infrastructure of its own today") is that a structured log at
`error` severity IS the alerting hook an operator's own log-based tooling, or manual review on
dogfood, is expected to react to; leaving these two at a lower/undifferentiated severity would
make them silently invisible next to every other `error`-severity signal this plan introduces,
not because no mechanism exists to surface them but because they weren't marked to use it. This
is a severity/visibility fix, not a dead-man's-switch: unlike the cross-tenant-leakage audit (a
standalone, OS-scheduled script whose entire run could silently never fire at all — the specific
gap a dead-man's-switch closes), both of these events fire inline as part of work this plan's own
mechanisms already observe running (Phase 3's per-container `onContainerSuccess`/
`onContainerError` hooks for the ingest/resolution path; the composition root's own process
liveness for startup) — "did the check ever run" isn't the open question for an event embedded
in a job whose own running is already otherwise observable, so a dead-man's-switch would add a
mechanism this gap doesn't need; `error`-severity parity is the actual fix.
**Severity for the two remaining reused guard events, closed here too (a real gap otherwise:
`manifest-size-exceeded` and `manifest-extraction-watchdog-timeout` are reused unmodified across
seven language-cluster phases, Phase 9-16, without ever being assigned a severity, despite covering
the same resource-exhaustion guard class `manifest-xxe-rejected` does above):** both are logged at
`warn`, deliberately one level below the two `error`-severity events above — each represents a
guard doing exactly what it is designed to do (reject an oversized manifest before parsing it, or
terminate a hung extraction before it can block the shared worker), not an unhandled failure or a
probable exploitation attempt the way `manifest-xxe-rejected` is, and the affected file still
degrades gracefully to unresolvable-classpath rather than failing the ingest. `warn` still gives
both real, differentiated visibility instead of the undifferentiated default severity this gap left
them at — an operator grepping this deployment's logs for `warn`-and-above across all seven phases
that reuse these two events can tell, in one query, whether a chronic pattern (a size cap tuned too
low for this deployment's real manifests, a recurring hang against one specific dependency) is
developing, the same "distinguish an occasional expected trip from a chronic one" reasoning Phase
22's own `reachCapExceededCount` aggregate already applies to a different guard elsewhere in this
plan. Phases 10-13, 15, and 16 (every later phase reusing these two events) inherit this same
`warn` assignment for their own reuse, per this phase's own "inherit this same field-exclusion
rule rather than restating or re-deriving it" convention above — applied identically to severity,
not only to field-exclusion.
Rollback: remove the two
resolver instances from the composition-root array (no kill switch exists per this system's
decided no-flag stance) — edges stay at their last-resolved state, never partial/corrupt. A
language whose grammar/resolver preload failed at startup is not a rollback concern — restarting
the process (e.g. after fixing the underlying grammar-file/packaging issue) simply retries preload
for every language again, per `preloadAllOrDegrade`'s own stateless-per-invocation design.

**Acceptance:** A Java file that calls a function imported from another file in the same
repository, once indexed and the resolution job next runs, surfaces as a `calls`-related entity
via `knowhow_related` on the calling function — the same bar as `spec-code-ast-analysis.md`'s
AC #2, now proven for Java; Kotlin repeats the same check. Every real `CrossFileResolver`
implementer (Tier 1's four plus this phase's new Java/Kotlin pair) implements the widened async
`resolve(): Promise<ResolvedImportEdge[]>` signature and `spec-code-ast-analysis.md`'s "Ports"
section carries the corresponding dated amendment note before this phase is considered done.

**IMPLEMENTED WITH DOCUMENTED SCOPE REDUCTIONS (2026-09-25).** The classpath-resolution decision
(open question 1), the async port-signature widening across all six real resolvers, real
`JavaCrossFileResolver`/`KotlinCrossFileResolver` adapters (source-root-relative package
resolution, spanning both languages for real JVM interop), the imports/qualifier query work in
`queries/java.ts`/`queries/kotlin.ts`, and the two shared security primitives
(`manifest-size-guard.ts`, `safe-manifest-xml.ts`, both independently unit-tested including an
XXE-rejection test verified by primitive interception and a pathological-input ReDoS timing test
for the Gradle regex extractor) all shipped and are covered by new unit tests (`pnpm test:unit`
green: 6789 tests, `pnpm run typecheck` clean, `pnpm run lint:boundary` clean). Acceptance's own
`knowhow_related`-surfacing bar is proven at the resolver-unit level (a real `TreeSitterCodeParser`
against real fixture files, asserting the exact expected `ResolvedImportEdge`) rather than through
a new end-to-end/integration suite — see the two deliberate scope reductions below for why, and
what's still open:

1. **The manifest-extraction worker-thread protocol widening was NOT built.** This phase's own
   text threads `pom.xml`/`build.gradle(.kts)` extraction through a widened
   `CodeAnalysisWorkerRunner` (`{type: "extract-manifest", ...}`), a new
   `packages/worker-runner/` non-module extraction, and a `preloadAllOrDegrade`/
   `TreeSitterCodeParser.supports()` composition-root reliability fix. The implementation instead
   parses manifests in-process and synchronously inside `resolve()` — exactly how the four
   existing Tier 1 resolvers already read `go.mod`/`composer.json`/`tsconfig.json` with no worker
   involved. `jvm-classpath-shared.ts`'s own header comment states the full justification (the
   resolution job is already off the request-serving path; a small size-capped manifest parse is
   cheap next to tree-sitter's own CPU-bound work; the worker-protocol machinery doesn't change
   this cluster's resolution semantics and can be layered in later without another
   `CrossFileResolver` port-shape change). The XXE-rejection and size-cap guards themselves are
   real and independently tested — only their dispatch mechanism (in-process vs. worker-thread)
   differs from this phase's own text. Consequently `preloadAllOrDegrade` and the
   `TreeSitterCodeParser.supports()`/`preloadFailed` startup-reliability fix this phase's own text
   also specifies were **not** built either — `apps/server/src/main.ts`'s `d.7`/`d.9b2` blocks
   still use a bare `Promise.all` for grammar/resolver preload, now covering two more languages
   than before this phase, which widens (does not introduce) that already-latent single-point-of-
   startup-failure defect this phase's own text names. A follow-up phase should either build
   `preloadAllOrDegrade` as this phase originally specified, or accept the widened blast radius
   explicitly.
2. **Maven/Gradle dependency-coordinate extraction doesn't change resolution decisions yet.**
   `JavaCrossFileResolver.extractDeclaredDependencies`/`KotlinCrossFileResolver.
   extractDeclaredDependencies` are real, guard-tested, and exercised on every `resolve()` call,
   but their output isn't consumed to affect which imports resolve (full Maven `<modules>`/Gradle
   `settings.gradle` multi-module dependency-graph resolution remains out of scope, per the new
   Decision 15 in `spec-code-ast-analysis.md`).
3. **No real-Postgres integration test was added for Java** (this phase's own "Integration (one
   per language, real dependency)" ask). This sandbox session had no Doppler-scoped dedicated test
   database connection available (`pnpm run test:integration` against this checkout skips every
   real-Postgres suite for lack of connection config) — rather than guess at a workaround
   `rule-testing.md` rule 10 explicitly warns against risking (a real prior incident in this repo:
   "a local test/mutation-testing run against the shared dev database dropped two modules' real
   schema"), this was left for an operator with real Doppler-scoped test-DB access to add,
   mirroring `resolve-cross-file-edges-go/-php/-python.integration.test.ts`'s existing shape.

**Consequence for Phase 10 onward:** the placeholder cluster order (Assumptions, above) still
applies — Rust is next. Each remaining language-cluster phase (10-13) can follow this phase's own
precedent for its own manifest format (in-process parsing, reusing `manifest-size-guard.ts`/
`safe-manifest-xml.ts` unmodified for any XML manifest) rather than independently deciding to
build the full worker-protocol widening this phase deferred — but should revisit deferral 1 above
once enough languages accumulate their own manifest-parsing call sites that the shared-mechanism
argument for extracting it becomes concrete rather than speculative (the same "extract once a
second real consumer exists" discipline `lazy-load/`/`framing/` themselves were built under).

## Phase 10 — Rust `CrossFileResolver` [placeholder priority — see Phase 8]

**Why next:** Cargo's workspace/crate manifest (`Cargo.toml`) is a single well-defined resolution
mechanism, structurally closer to Go's `go.mod`-based resolver than to Java's potentially
multi-module classpath — a comparatively lower-risk repeat of an already-proven pattern.

- Resolves open question 1 for this cluster: spec amendment deciding crate-path resolution via
  `Cargo.toml` plus `mod`/`use` path resolution through the crate's module tree, and whether
  multi-crate Cargo workspaces are in scope for v1 or deferred.
- New `RUST_IMPORTS_QUERY`/`extractRustImports` in `adapters/queries/rust.ts`, wired into the
  Rust `buildGrammarSet` call.
- New `packages/code-analysis/src/adapters/rust-cross-file-resolver.ts`, reusing
  `cross-file-resolver-shared.ts` helpers.
- Composition-root registration, same pattern as Phase 9.
- **Manifest size cap, reusing Phase 9's shared helper directly, not a re-implemented copy:**
  `Cargo.toml` content is passed through Phase 9's `checkManifestSizeCap` (imported from
  `@knowhow/code-analysis`, same as Phase 11/12 below) before being handed to the TOML parser; an
  oversized `Cargo.toml` (`withinCap: false`) is treated as unresolvable-classpath rather than
  parsed, and this phase's own call site logs `manifest-size-exceeded` (Phase 9's convention) with
  the helper's returned `byteLength`. `Cargo.toml` is parsed with a
  standard TOML library (no hand-written regex, no XML/DTD concept), so neither Phase 9's XXE
  mitigation nor its ReDoS/worker-watchdog guards apply here — only the shared size-cap helper does.

**Tests:** Same shape as Phase 9 — unit per fixture, one real-fixture-repo integration test, no
new e2e. Additionally: a companion test asserts an oversized `Cargo.toml` is treated as
unresolvable-classpath without reaching the TOML parser and logs `manifest-size-exceeded`,
mirroring Phase 9/11's identical size-cap test shape; and Phase 9's field-exclusion test, adapted
to a fixture `Cargo.toml` carrying a fake credential-shaped string, for this phase's one applicable
event (`manifest-size-exceeded`).

**Observability & rollback:** Identical mechanism to Phase 9. **This phase's own new log event,
restated per the Phase 18/22/23 convention:** `manifest-size-exceeded` for an oversized
`Cargo.toml`, field-excluded per Phase 9's field-exclusion rule (structural fields only, never
manifest content) — Phase 9's `manifest-xxe-rejected` and `manifest-extraction-watchdog-timeout`
events do not apply here (no XML, no worker-dispatched extraction — `Cargo.toml` is parsed
synchronously by a standard TOML library on the main thread, per this phase's own deliverable
text). Rollback: remove the resolver
instance from the composition root.

**Acceptance:** A Rust file that calls a function imported from another file in the same crate
surfaces as a `calls`-related entity via `knowhow_related` once the resolution job next runs.

## Phase 11 — C# `CrossFileResolver` [placeholder priority — see Phase 8]

**Why next:** `.csproj`/`PackageReference` resolution has a real open question (single-project
vs. multi-project `ProjectReference` graphs) needing its own spec amendment, similar in shape to
Java's multi-module question — sequenced after the lower-uncertainty Rust cluster.

- Resolves open question 1 for this cluster: spec amendment deciding namespace/`using`
  resolution via the container's `.csproj`, and whether cross-project `<ProjectReference>` edges
  are in scope for v1.
- New `CSHARP_IMPORTS_QUERY`/`extractCsharpImports` in `adapters/queries/csharp.ts`, wired into
  the C# `buildGrammarSet` call.
- New `packages/code-analysis/src/adapters/csharp-cross-file-resolver.ts`, reusing
  `cross-file-resolver-shared.ts` helpers.
- Composition-root registration, same pattern as prior phases.
- **`.csproj` is untrusted XML content, the same XXE surface class named in Phase 9 for
  `pom.xml`** — this cluster's spec amendment names the identical mitigation, but the
  implementation itself **imports Phase 9's shared `parseManifestXmlSafely` helper from
  `code-analysis/`'s barrel export (`import { parseManifestXmlSafely } from "@knowhow/code-analysis"`
  — architecture rule 14, never a deep import into `code-analysis/src/adapters/safe-manifest-xml.ts`)
  and calls it unmodified, rather than writing a second XML-safety implementation** — the same "one
  shared primitive, not re-derived per manifest format" discipline Phase 9 establishes, not a
  re-derivation or, worse, a skip because the file extension differs. The same size-cap guard Phase 9 requires for `pom.xml` also
  applies here, via the identical shared `checkManifestSizeCap` import (not a re-implemented
  byte-length check): an oversized `.csproj` (`withinCap: false`) is treated as
  unresolvable-classpath, never handed to the parser, and this phase's own call site logs a
  distinct `manifest-xxe-rejected` /
  `manifest-size-exceeded` event separate from ordinary parse failures, mirroring Phase 9's
  `reach-cap-exceeded`-style `failureReason` convention. `.csproj` has no regex-based dependency
  extraction (unlike `build.gradle(.kts)`/`Package.swift`), **so guard (2)'s regex-non-backtracking
  requirement doesn't apply here (nothing to write a regex for) — but guard (3), the
  worker-thread + main-thread watchdog dispatch, DOES apply, exactly as it does for `pom.xml` in
  Phase 9: the `parseManifestXmlSafely` call for `.csproj` is dispatched through the same widened
  `CodeAnalysisWorkerRunner` protocol with `manifestKind: "csproj"`, since a synchronous XML parse
  of untrusted content is a hang risk independent of whether the extraction mechanism is a regex or
  a parser** — corrected here, since an earlier draft of this phase read as if no guard beyond the
  size cap applied to `.csproj`, which was true only of guard (2), not guard (3).

**Tests:** Same shape as Phase 9/10, including Phase 9's mandated XXE-rejection negative unit test
adapted to this cluster's manifest: a fixture `.csproj` carrying a `<!DOCTYPE` declaration with an
external/parameter entity asserts the parser rejects it (throws, or never expands the entity) with
no external-entity side effect — verified the same way as Phase 9's own test, by spying on/stubbing
`node:fs`/`node:http`/`node:https`'s I/O primitives and asserting zero calls, not merely by
inspecting the parsed result — alongside a well-formed-manifest happy-path fixture proving the
mitigation doesn't reject valid `.csproj` files; a companion test asserts an oversized `.csproj` is
treated as unresolvable-classpath without reaching the parser and logs `manifest-size-exceeded`;
a further test, mirroring Phase 9's own `manifestKind: "pom.xml"` watchdog test, feeds the widened
worker protocol a fixture `extract-manifest` handler for `manifestKind: "csproj"` that never
responds and asserts the main-thread watchdog terminates it and logs
`manifest-extraction-watchdog-timeout` — proving guard (3)'s dispatch is actually wired in for this
cluster too, not just described; and Phase 9's field-exclusion test, adapted to a fixture `.csproj`
carrying a fake credential-shaped string, for all three of this cluster's events
(`manifest-xxe-rejected`/`manifest-size-exceeded`/`manifest-extraction-watchdog-timeout`). These are exercised against `CsharpCrossFileResolver`'s real call
into the shared `parseManifestXmlSafely` helper (not a re-implemented local copy) — the test
asserting rejection here is what proves the shared primitive is actually wired in, not just present
in the package.

**Observability & rollback:** Same mechanism/rollback as Phase 9/10. **This phase's own new log
events, restated per the Phase 18/22/23 convention:** `manifest-xxe-rejected` and
`manifest-size-exceeded` (a rejected/oversized `.csproj`) and `manifest-extraction-watchdog-timeout`
(the widened worker's watchdog firing during `.csproj` extraction, `manifestKind: "csproj"`), all
three field-excluded per Phase 9's field-exclusion rule (structural fields only, never manifest
content) — identical event set to Phase 9's, since `.csproj` goes through the same shared
`parseManifestXmlSafely` helper and the same widened worker dispatch.

**Acceptance:** A C# file that calls a method imported from another file in the same project
surfaces as a `calls`-related entity via `knowhow_related`.

## Phase 12 — Swift `CrossFileResolver` [placeholder priority — see Phase 8]

**Why next:** SwiftPM's module system (`Package.swift`, target-based visibility) is the least
similar to any already-proven resolver pattern — the highest-uncertainty of the five named
Workstream C languages — sequenced last among the named candidates.

- Resolves open question 1 for this cluster: spec amendment deciding module/target resolution
  via `Package.swift` and Swift's implicit per-target visibility rules.
- New `SWIFT_IMPORTS_QUERY`/`extractSwiftImports` in `adapters/queries/swift.ts`, wired into the
  Swift `buildGrammarSet` call.
- New `packages/code-analysis/src/adapters/swift-cross-file-resolver.ts`, reusing
  `cross-file-resolver-shared.ts` helpers.
- Composition-root registration, same pattern as prior phases.
- **`Package.swift` is itself Swift source, not a declarative format — its target/dependency
  declarations are extracted via bounded text/regex matching only, never by executing it as Swift
  code** (the same "never executing untrusted build manifests" constraint the Security review
  states for `build.gradle(.kts)`). Because this is regex extraction over untrusted repository
  content, it reuses Phase 9's guards **directly, not a re-derived copy**: (1) the shared
  `checkManifestSizeCap` helper (imported from `@knowhow/code-analysis`, the identical call Phase
  10/11 make) gates extraction, logging `manifest-size-exceeded` on an oversized file; (2)
  an extraction pattern itself written to be non-backtracking-safe, proven by this phase's own
  pathological-input test; and (3) the same widened `CodeAnalysisWorkerRunner` `extract-manifest`
  message + main-thread watchdog Phase 9 adds — this phase's extraction call is dispatched through
  that same worker protocol, not a second one. As Phase 9's own text states, none of this claims a
  same-thread `setTimeout`/`Promise.race` guard, since this repo has already proven that cannot
  preempt synchronous execution (`toon-encoding.ts`/`tree-sitter-code-parser.ts` header comments).

**Tests:** Same shape as Phase 9-11, including a companion test (mirroring Phase 9's
`build.gradle(.kts)` case) that feeds `Package.swift`'s regex extraction a deliberately pathological
input, at the size cap's boundary, and asserts it completes in bounded, near-linear time, measured
via Phase 9's own two-input-size wall-clock-ratio technique (proving
the pattern's non-backtracking construction, guard (2)); and a further test, mirroring Phase 9's
own worker-watchdog test, that feeds the widened worker protocol a fixture handler for
`Package.swift` extraction that never responds and asserts the main-thread watchdog terminates it
and logs `manifest-extraction-watchdog-timeout` (guard (3)); and a companion test asserting an
oversized `Package.swift` is treated as unresolvable without reaching the extractor, logging
`manifest-size-exceeded` (guard (1)); and Phase 9's field-exclusion test, adapted to a fixture
`Package.swift` carrying a fake credential-shaped string, for this cluster's two applicable events
(`manifest-size-exceeded`/`manifest-extraction-watchdog-timeout` — `manifest-xxe-rejected` does not
apply here, per this phase's own Observability text below).

**Observability & rollback:** Same mechanism/rollback as prior phases. **This phase's own new log
events, restated per the Phase 18/22/23 convention:** `manifest-size-exceeded` (an oversized
`Package.swift`) and `manifest-extraction-watchdog-timeout` (the widened worker's watchdog firing
during `Package.swift` extraction), both field-excluded per Phase 9's field-exclusion rule
(structural fields only, never manifest content) — `manifest-xxe-rejected` does not apply here
(`Package.swift` is Swift source extracted via regex, not XML).

**Acceptance:** A Swift file that calls a function imported from another file in the same
package/target surfaces as a `calls`-related entity via `knowhow_related`.

## Phase 13 — Stretch: C, C++, Ruby `CrossFileResolver`, revisit after real usage data

**Why next:** Deliberately last and low-confidence: C/C++ have no single canonical per-file
import-resolution mechanism without real build-system integration (CMake/`compile_commands.json`)
— a materially larger engineering shape than a single manifest file — and Ruby's
`require`/`require_relative`/Bundler load-path resolution is comparatively more dynamic than any
prior cluster. None of this is scoped by an existing spec decision.

- Re-run Phase 8's usage report at the time this phase actually starts (usage data can shift) and
  confirm C/C++/Ruby's real corpus share justifies the extra engineering cost before further
  design work.
- If justified: a spec amendment scoping exactly how much of the C/C++ resolution problem to
  solve for v1 (open question 1's C/C++ sub-question — explicitly not answered here) — e.g.
  whether to require ingesting a `compile_commands.json`/CMake cache versus a deliberately coarser
  include-path heuristic with documented imprecision (mirroring Go's own documented package-level
  imprecision).
- New imports-query/extractor + resolver adapter per language that clears the gate above, same
  shape as prior phases.

**Tests:** Same shape as prior phases, contingent on the spec amendment's scope decision.

**Observability & rollback:** Same mechanism/rollback as prior phases.

**Acceptance:** Deferred by design — this phase's own acceptance bar is set once its gating spec
amendment lands; until then, the concrete condition is "Phase 8's re-run data and a scoping spec
amendment exist before any resolver code is written for C/C++/Ruby."

## Phase 14 — Cross-container resolution: design decision & complexity bound (Workstream D, part 1)

**Why next:** Every later Workstream D phase's code shape depends entirely on which algorithm is
chosen — building before deciding risks the exact multi-pass rework `plan-code-ast-analysis.md`'s
own plan-review corrections already show happened once for the per-container case. Resolves open
question 2 (and touches open question 3) above; nothing downstream may assume an answer before
this phase lands.

- Dated spec amendment to `spec-code-ast-analysis.md`'s Non-goals (narrowing "cross-repository/
  cross-tenant call graphs" to keep cross-tenant permanently out of scope while bringing in-tenant
  cross-container into scope) and its Performance/Scale NFR sections, naming: the chosen algorithm
  — weighed among (a) a shared per-tenant candidate index (manifest/exported-symbol-name only,
  not full file content, to keep the sibling plan's already-flagged "main-thread memory footprint
  of `repoFiles`" risk bounded rather than made tenant-wide), (b) naive pairwise container
  comparison (rejected — reintroduces the unbounded-loop class `plan-review` already caught once),
  or (c) a narrower hybrid falling through to a lighter shared index only for bare/external
  specifiers — its stated Big-O bound in terms of tenant container count and per-container file
  count, and whether it needs a new `indexing/`-owned table (extending `code_resolution_cursor`'s
  pattern per architecture rule 11) or an in-memory-per-tick structure.
- A precise, implementable port-shape decision for `CrossFileResolver`/`DocumentStore` (new
  parameter vs. new sibling port vs. `DocumentStore`-only addition), concrete enough for Phase 15
  to build directly from without re-deciding.
- A real per-tenant container-count sample against this deployment's own corpus to sanity-check
  the chosen bound against real numbers, not a hypothetical (mirrors Workstream G's "measure the
  real thing" discipline).
- Names, but does not resolve, the ambiguity-handling rule for two containers claiming the same
  package name (open question 3) — left to whoever the shared index's shape falls out of, per
  this phase's own port decision.

**Tests:** N/A — documentation/design only, per `plan-code-ast-analysis.md` Phase 1's precedent.

**Observability & rollback:** N/A — no runtime behavior changes in this phase.

**Acceptance:** The spec amendment names one concrete algorithm with a stated Big-O bound and a
precise, implementable port-shape decision, reviewed and merged before Phase 15 starts.

## Phase 15 — Cross-container resolution for TypeScript/JavaScript (walking skeleton) (Workstream D, part 2)

**Why next:** Mirrors `plan-code-ast-analysis.md` Phase 4's own ordering rationale: prove
Phase 14's algorithm, the widened orchestration, and a new tenant-scoped read together, in
isolation, on one language before Phase 16 repeats the pattern for three more real
module-resolution systems.

- Widen `resolve-cross-file-edges.ts`'s orchestration per Phase 14's decided shape: a new
  tenant-scoped read (new/extended `DocumentStore` method) supplying cross-container candidates,
  tenant_id-parameterized + RLS'd exactly like `listCodeContainerFiles`/`listCodeContainers`.
- `TypeScriptCrossFileResolver`'s bare-specifier handling extended to match a specifier against
  another in-tenant container's `package.json` `"name"` field (reusing `findContainerManifest`'s
  lookup pattern) before falling back to "external, drop" exactly as today. **Manifest size cap
  (a real gap in the original draft, corrected here — every other manifest format this plan reads
  gets one, and a JSON manifest is no exception just because it carries no XXE/ReDoS-specific
  risk), via Phase 9's shared helper, not a re-implemented byte-length check:** a candidate
  container's `package.json` content is passed through `checkManifestSizeCap` (imported from
  `@knowhow/code-analysis`, the same call Phase 9-12 already make for their own manifest formats)
  before ever being handed to `JSON.parse` — an oversized manifest (`withinCap: false`) is
  treated as unresolvable (that candidate container is skipped for name-matching purposes, never
  parsed) and this call site logs the same `manifest-size-exceeded` event Phase 9 establishes,
  field-excluded per that phase's own field-exclusion rule. No XXE/ReDoS-class guard applies here — `JSON.parse`
  has no DTD/external-entity concept and no backtracking-regex extraction step, so only the size
  cap is relevant, mirroring Phase 10's identical reasoning for `Cargo.toml`. **The same-tenant
  package-name tie-break decision (Phase 14's decided answer to open question 3) is factored into
  its own pure, injectable function** (e.g. `resolveContainerNameCollision(candidates:
  {containerId: string; repo: string; branch: string}[]): {containerId: string} | null` or
  equivalent, shaped by whatever Phase 14 actually decides), called by
  `TypeScriptCrossFileResolver`'s bare-specifier match whenever more than one in-tenant container's
  manifest claims the same package name — the same "decision logic lives in a small pure function,
  not inline inside the resolver's own control flow" pattern every other resolver's decision logic
  in this plan already follows (`isOrphanedTenant`, `classifyAuditRunOutcome`,
  `crossContainerResolutionRate`), so it is unit-testable in isolation rather than only reachable
  through an integration fixture. **Structured-log event for a real collision, not left
  operator-invisible (a gap corrected here — every other named edge case in this plan gets one, and
  the Security review's own "Entity-identity/collision integrity" bullet calls a same-tenant
  package-name collision a potential deliberate-spoofing vector, which makes silence here worse than
  for an ordinary edge case):** whenever `resolveContainerNameCollision` is actually invoked with
  more than one candidate, the call site logs a distinct `cross-container-name-collision` event —
  `tenantId`, the colliding package/module name, every candidate `containerId`/`repo`/`branch` in
  the collision set, and the resolved outcome (the winning `containerId`, or `null` for "dropped,
  ambiguous") — so an operator investigating a suspected spoofed manifest has a concrete, searchable
  trail of every time this tie-break rule actually fired, rather than only being able to infer it
  happened from the resulting edge (or the absence of one) after the fact. A unit test asserts the
  event is logged with the exact expected field set on a fixture collision, and asserts it is NOT
  logged on a single-candidate (no-collision) call, mirroring this plan's own "prove the guard fires
  exactly when it should, not merely that it exists" standard for every other named event.
- `resolution-scheduler.ts` gains the new per-tenant step Phase 14 decided, preserving its
  existing failure-isolation shape (`onTenantDiscoveryError`/`onContainerError`/
  `onContainerTimeout`, now also `onContainerSuccess` per Phase 3) for the new step too — a
  failure building the tenant-wide index degrades to intra-container-only resolution for that
  tick, never aborts the whole tick.
- **The cross-tenant-leakage audit toolchain the Security review mandates (below) — this is the
  first phase capable of producing a real cross-container edge, and therefore the first phase
  capable of producing a real cross-tenant leak row, so this phase, not a later one, must ship it:**
  - `knowhow/tools/detect-cross-tenant-links.ts` — the standalone, read-only, per-tenant anti-join
    audit script described in full in the Security review's cross-tenant-leakage bullet (query
    shape, `TenantLister`-based enumeration, structured-log heartbeat/failure-isolation
    requirements — restated below rather than duplicated here).
  - Its companion deletion script (name mirrors the audit script — e.g.
    `knowhow/tools/delete-cross-tenant-links.ts`), same Security review bullet: dry-run-by-default,
    `--confirm`-gated, backed by the pre-delete backup requirement described there.
  - **A new, `indexing/`-owned migration creating `cross_tenant_link_backup`** (RLS'd identically to
    `entities`/`links`/`entity_reach`) — the preferred backup target the Security review's deletion
    script names (below): `tenant_id`, the flagged row's original table/columns as JSONB, and a
    `backed_up_at` timestamp. Owned and migrated by `indexing/` per architecture rule 11, same as
    `code_resolution_cursor`/`entity_reach`.
  - **Two new dedicated Postgres roles**, provisioned the same way `identity/`'s
    `identity_resolution` role is (`infra/ansible/roles/knowhow/templates/grant-identity-
    resolution.sql.j2`/`verify-identity-resolution-grants.sql.j2`, wired into
    `infra/ansible/roles/knowhow/tasks/main.yml`, applied idempotently on every deploy with a
    post-deploy `ansible.builtin.assert` check) rather than left as a manually-run, undocumented
    one-off: a read-only audit role (`SELECT` on `entities`/`links`, widened to `entity_reach` in
    Phase 21, **plus `SELECT` on `tenancy.tenant`** — the same real prerequisite Phase 6's own
    telemetry role above needs and for the identical reason: this script's per-tenant enumeration
    loop is `TenantLister.listCreatedBefore` (below), which queries `tenancy.tenant` directly and
    carries no RLS of its own, so without this grant the audit role could not even enumerate which
    tenants to loop over, let alone read their `entities`/`links` rows) and a delete-only role
    (`DELETE` on `links` only, widened to `entity_reach` in Phase
    21, **plus `INSERT` on the new `cross_tenant_link_backup` table above — no broader grant** —
    since the deletion script's own backup-before-delete requirement below needs somewhere to write
    the pre-delete row content, and the dedicated-audit-table backup path is only actually usable if
    this role can write to it) — both non-superuser, non-`BYPASSRLS`. This phase extends
    `group_vars/all.yml`'s grant-template pattern with a second, generically-named list (these two
    roles' grants aren't the identical EXECUTE-only-on-a-function shape `knowhow_identity_resolutions`
    covers) rather than hand-copying a third one-off template pair, so a future fourth
    audit/remediation role only ever needs one new list entry. The post-deploy assert confirms the
    audit role has `SELECT` but never `DELETE`/`INSERT`, and the deletion role has `DELETE` on
    `links`/`entity_reach` and `INSERT` on `cross_tenant_link_backup` but never a broader `SELECT` —
    mirroring `identity_resolution`'s own "has EXECUTE, never SELECT" assertion shape, widened by one
    more named grant rather than loosened. Phase 6's own read-only telemetry-report role (above) is
    added to this same infra/ansible deliverable in this phase too, closing the gap left when Phase 6
    introduced it without deploy-time provisioning/verification — three roles verified by one
    mechanism, not three independently drifting ones.
  - **The audit script's recurring cadence is an OS-level cron/systemd timer, not a job registered
    inside `apps/server`'s composition-root scheduler** (corrected — this phase's own earlier draft
    described it as sharing `resolution-scheduler.ts`'s `intervalMs` tick, which would have made it a
    job owned by `indexing/`'s own composition root, contradicting the very "never wired into any
    composition root" property the rule-11 exception below depends on). A new small infra/ansible
    deliverable (mirroring `infra/ansible/roles/backup/`'s own nightly `pg_dump` cron exactly — same
    "OS-level scheduler invokes a standalone script as its own process" shape, a different table) adds
    a nightly cron/systemd-timer entry invoking `detect-cross-tenant-links.ts` directly, independent
    of `resolution-scheduler.ts`'s own tick — the two schedules are chosen to run at similar cadence
    for operational simplicity, not coupled in code.
  - **Credential sourcing for the audit/deletion scripts (unspecified until now):** the audit
    script runs non-interactively off a cron trigger, with no operator present to supply a
    connection credential at invocation time — the identical problem `infra/ansible/roles/backup/`
    already solves for its own nightly cron job — and the deletion script, while explicitly invoked
    by hand rather than scheduled, is run by the same `knowhow_service_user` operating account and
    needs the identical non-interactive credential source (it is never given an interactive password
    prompt either). This phase reuses that exact `infra/ansible/roles/backup/` pattern for both
    rather than inventing a second one. A new `cross-tenant-audit.env.j2` template, modeled directly on
    `infra/ansible/roles/backup/templates/backup.env.j2` (secrets-only file, sourced at run time via
    `set -a; source ...; set +a`), holds the new audit/deletion roles' login connection details
    (host/port/database/user/password); it is templated by a dedicated `no_log: true` Ansible task
    (mirroring `roles/backup/tasks/main.yml`'s "Template the backup secrets env file" task exactly),
    written with mode `0600` and owned by `knowhow_service_user` so a `-v`/`-vvv` Ansible run never
    prints it and no other OS user can read it. A thin wrapper shell script (mirroring
    `backup.sh.j2`'s own `set -a; source "${DIR}/....env"; set +a` line) sources this file before
    invoking `tsx tools/detect-cross-tenant-links.ts` / `delete-cross-tenant-links.ts`, so the
    credential never appears in the crontab line itself or in `ps`/process-listing output. The
    `ansible.builtin.cron` entry installing the nightly schedule (above) mirrors
    `roles/backup/tasks/main.yml`'s own "Install the nightly backup cron job" task shape exactly —
    run as `knowhow_service_user`, output appended to a log file rather than left to cron's
    usually-unconfigured default mail delivery.
  - **Dead-man's-switch liveness check for the nightly cron (a real gap versus the
    `infra/ansible/roles/backup/` precedent this phase's credential sourcing otherwise mirrors
    exactly): `backup.sh.j2`'s own last line pings an external healthcheck URL on success only,
    logging "dead-man's-switch monitoring is not wired up" when none is configured — this phase's
    audit script had no equivalent until now.** The structured per-tenant logging below
    (`cross_tenant_leak_check_started`/`_clean`/`_tenant_failed`) proves the script did the right
    thing on the runs where it actually fires — it says nothing about a run that never fires at all
    (a missing/misconfigured crontab entry, a systemd-timer unit failing to start, the host itself
    being down), exactly the class of silent failure a dead-man's switch exists to catch, and
    exactly the gap this plan's own single-highest-severity-risk mitigation cannot afford to leave
    open. `detect-cross-tenant-links.ts`'s own `main()` computes a three-way run outcome via a new
    pure, unit-tested function — `classifyAuditRunOutcome(flaggedTenantCount: number,
    tenantFailureCount: number): 0 | 1 | 2` (mirroring `isOrphanedTenant`'s own pure-decision-function
    shape): `0` when the run is clean (zero flags, zero tenant failures), `1` when real leaks were
    flagged but every tenant's own anti-join query completed (the check itself is healthy — it just
    found something to act on, already separately alerted via the `cross-tenant-leak-detected`
    structured-log event, per the Security review), or `2` when one or more tenant reads failed (the
    check's own output for this run cannot be trusted as exhaustive, the same "unknown, never
    confirmed-safe" posture `checkTenant`'s own catch clause uses) — a run with both flags and
    failures still yields `2`, never `1`, since an untrustworthy run must never be reported merely as
    "found leaks." `process.exitCode` is set to this value. The wrapper shell script (above) reuses
    `backup.sh.j2`'s exact ping mechanism: a new `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL` var,
    templated into `cross-tenant-audit.env.j2` alongside the connection credentials (same file, same
    `no_log: true`/`0600` handling — no separate secrets file), pinged via
    `curl -fsS -m 10 --retry 3 --retry-delay 5 -o /dev/null "${CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL}"`
    (`backup.sh.j2`'s own flags, reused verbatim) as the wrapper's last step, gated on the `tsx`
    invocation's exit code being `0` **or** `1` — never `2`. This means the dead-man's switch fires
    on both a genuinely clean sweep and a sweep that found real leaks (the check machinery itself
    worked in both cases), and stays silent — eventually paging via the external monitor's own
    missed-check-in alert — only when the check's own per-tenant reads failed or the process crashed
    before completing its loop, the same "the ping is the last thing that happens, only reached if
    the run can be trusted" principle `backup.sh.j2`'s own header comment states, adapted to this
    script's own already-decided "a tenant read failure is unknown, never confirmed clean" posture
    rather than treating every non-zero exit identically. Exactly like `backup.sh.j2`, an
    unconfigured ping URL is not an error — the wrapper logs the same class of "dead-man's-switch
    monitoring is not wired up" line and proceeds, so this remains optional infrastructure, not a
    new hard dependency for dogfood before the URL exists. **Tests (new, unit — the decision logic,
    not the shell wrapper, is what's unit-tested, per this plan's own "pure function" pattern):**
    `classifyAuditRunOutcome` is tested for all four quadrants — zero flags/zero failures → `0`;
    flags present/zero failures → `1`; zero flags/failures present → `2`; flags AND failures present
    → `2` (the case proving an untrustworthy run is never reported as merely "found leaks").
  - **Named dependency on the dogfood Ansible rollout, not silently assumed already done:** every
    deliverable in the bullets directly above (the new roles' grant templates wired into
    `infra/ansible/roles/knowhow/tasks/main.yml`, the `cross-tenant-audit.env.j2` credential
    template — now also carrying the dead-man's-switch ping URL — and the `ansible.builtin.cron`
    entry) is an `infra/ansible`-applied artifact — it only
    exists on a real host once `ansible-playbook` has actually been run there. `docs/ops/
    hosting.md`'s own "Rollout order" states this plainly for this repo's one active environment:
    step 2 ("`infra/ansible/roles/{docker,knowhow,ingress}` are fully written... but
    `ansible-playbook` has never actually been run against this machine... What's running today is
    still the plain `just dev` foreground loop") is explicitly marked "Code complete, NOT yet
    applied," and `roles/backup` (the pattern this phase's credential-sourcing bullet reuses) is
    additionally scoped today to `hosts: managed` — the now-dropped environment (`hosting.md`'s
    2026-09-10 status note) — not yet extended to `dogfood` at all (`hosting.md` names this
    extension as a known, not-yet-done fast-follow: "with the managed track dropped... dogfood would
    become this role's only remaining consumer, not one of two"). This plan does not fix that
    rollout gap — it is `hosting.md`'s own already-tracked item, out of this plan's scope — but it
    must not silently assume the gap is closed by the time this phase executes. Concretely: if the
    dogfood Ansible rollout (and `roles/backup`'s extension to the `dogfood` group) has not landed
    yet when this phase is implemented, the audit/deletion **scripts, their tests, and the new DB
    migration/roles** can still be built and merged on schedule — nothing about their own design
    depends on Ansible — but the **automated nightly cron guarantee** this phase's deliverables
    above describe, and that the Security review below treats as load-bearing for this plan's
    highest-severity risk, does not actually exist in production until that rollout lands. In that
    interim state, this phase's Acceptance bar (below) should be read as "the scripts and roles
    exist, are tested, and are ready to be scheduled the moment the dogfood rollout lands," and an
    operator must run `detect-cross-tenant-links.ts` manually (sourcing its credentials by hand, the
    same non-interactive env-var contract the eventual cron job would use) until the automated
    schedule is real — a manual interim step this phase names explicitly rather than leaving as a
    silent gap between "code merged" and "actually protecting production."
  - **`docs/rules/architecture.md`'s "Documented exceptions" section gains two separate entries, not
    one shared one — the audit script and the deletion script are two different exception shapes, not
    one:** `detect-cross-tenant-links.ts` is the first instance of a new "Rule 11, standalone
    recurring read-only audit scripts" category this phase adds to that section (scoped: read-only,
    least-privilege, tenant-scoped RLS reads, OS-level-scheduled rather than composition-root-wired —
    it is NOT the same shape as the OIDC/Tier-1-SSO scripts, since those run once, not on a permanent
    schedule); `delete-cross-tenant-links.ts` (explicitly invoked per use, never scheduled) fits the
    existing one-time-script exception category exactly as-is, and is added there using that
    category's own existing citation convention. This phase is where both entries get written down,
    not just asserted in this plan's prose. **Correction, acknowledged rather than left silent:**
    at the time of this plan's own drafting/review, `docs/rules/architecture.md`'s working tree
    already carries a draft of exactly this new "Rule 11, standalone recurring read-only audit
    scripts" category, added uncommitted during this plan's own iteration — front-running the very
    phase (this one) whose deliverable it claims to be, which is itself a small violation of this
    plan's own "a plan sequences, it doesn't decide" organizing principle (Scope, above): the
    normative rule change landed in the working tree before the code it documents exists. This plan
    does not paper over that by pretending the category doesn't yet exist. The correct resolution,
    stated here rather than left for whoever executes this phase to rediscover: treat that draft as
    exactly that — a draft, not a merged decision — and reconcile it explicitly as part of this
    phase's own work rather than adding a second, redundant entry. Concretely: (1) verify the draft
    text still accurately describes this phase's actual shipped shape (script names, role names,
    the category's four numbered constraints) once `detect-cross-tenant-links.ts`/
    `delete-cross-tenant-links.ts` are real; (2) the corresponding `architecture.md` change must land
    in the same commit/PR as this phase's script code, never merged standalone ahead of it — if the
    draft is already sitting in the working tree when this phase starts, folding it into this
    phase's own commit (correcting it first if it has drifted from what actually got built) satisfies
    this, rather than reverting it and rewriting from scratch; (3) if this phase is ever dropped,
    materially redesigned, or reordered behind other workstreams before it executes, that draft text
    must be reverted or corrected to match whatever actually ships — it is not itself binding merely
    because it is already present in the tree.

**Tests:** Unit — widened `TypeScriptCrossFileResolver`'s cross-container bare-specifier match (a
specifier matching another container's `package.json` name resolves; a specifier matching no
in-tenant container's manifest still drops as external, unchanged). A companion test asserts an
oversized `package.json` candidate is skipped for name-matching without ever reaching
`JSON.parse` and logs `manifest-size-exceeded`, mirroring Phase 9-12's identical size-cap test
shape. **`resolveContainerNameCollision`
unit-tested directly (new — closes the "integration-fixture-only" gap the original draft left,
unlike every other decision function in this plan):** a two-candidate fixture asserts the pure
function's outcome matches Phase 14's decided tie-break rule exactly (whichever container wins, or
`null` if the rule is "drop both"); a single-candidate fixture (no collision) returns that one
candidate; a three-or-more-candidate fixture proves the rule generalizes beyond the minimal
two-container case. `resolve-cross-file-edges.ts`
orchestration with every port faked — a tenant-wide index-build failure degrades to
intra-container-only resolution rather than aborting the run. A further unit test asserts the
tenant-wide candidate index Phase 14 designed is built strictly from manifest/exported-symbol-name
data (the shape Phase 14's Security-review-driven algorithm choice requires to keep memory
bounded) — the constructed index type/object carries no full file-content field for any candidate,
and a fake `DocumentStore` returning a candidate record with an (incorrectly) attached
file-content payload still produces an index entry without that payload, proving the orchestration
itself enforces the exclusion rather than merely relying on the port never sending it. Integration
(real Postgres, rule
7): two small fixture containers in the **same** tenant, one importing a bare specifier matching
the other's `package.json` name, asserting the resolved edge lands via the existing unmodified
`upsertEntities` path; a **third** container in a **different** tenant with an identically-named
package, asserting no cross-tenant edge is ever created (new — the single most severe failure
mode this workstream introduces); a **fourth**, same-tenant collision fixture — two containers in
the **same** tenant both declaring the identical `package.json` name — asserting the match
behaves per Phase 14's decided tie-break rule (new — the concrete test for open question 3 and
the Security review's "resolve deterministically or drop, never guess" requirement). This fourth
case's exact expected outcome (which container wins, or that both are dropped as ambiguous) is
fixed by whichever answer Phase 14 lands on; the invariant this test pins regardless of that
answer is that the resolver never silently picks one container's edge as if the ambiguity didn't
exist. E2E (fewest): one, mirroring `plan-code-ast-analysis.md` Phase 4's own e2e shape — index
two fixture containers, run the resolution job, assert `knowhow_related` surfaces the
cross-container `calls` edge. **Plus the audit/deletion toolchain's own tests, in this phase, not
deferred to a later one** (full detail in the Security review's cross-tenant-leakage bullet, not
repeated here): `detect-cross-tenant-links.ts`'s pure anti-join decision function unit-tested on a
planted-leak fixture (flagged) and an all-consistent fixture (zero false positives), plus a unit
test of its started/clean-run/per-tenant-failure heartbeat logging (below); a real-Postgres
integration test seeding one genuine cross-tenant row via a privileged connection and confirming
the tenant-scoped, non-`BYPASSRLS` audit role's query flags it. The deletion script's dry-run/
`--confirm` gating unit-tested (dry run deletes nothing; `--confirm` deletes exactly the flagged
rows scoped to that tenant's transaction; omitting both flags defaults to dry-run); a real-Postgres
integration test proving dry-run never mutates, `--confirm` deletes the flagged row, the backup
artifact is written first, and no other tenant's rows are touched.

**Observability & rollback:** Per-tenant cross-container resolution run outcomes (containers
considered, cross-container edges resolved vs. dropped-as-genuinely-external, index-build
failures) logged per tick, same structured-log convention as the per-container job (Phase 3). A
distinct logged event for "index build failed, degraded to intra-container-only." **This phase's
own new log events, restated per the Phase 18/22/23 convention:** `manifest-size-exceeded` for an
oversized `package.json` candidate (this bullet's own size-cap guard, above), field-excluded per
Phase 9's field-exclusion rule — no XXE/ReDoS-class event applies here, per that guard's own
reasoning; and `cross-container-name-collision` (`tenantId`, the colliding package/module name,
every candidate `containerId`/`repo`/`branch`, and the resolved outcome), logged every time
`resolveContainerNameCollision` is invoked with more than one candidate, per this phase's own
tie-break deliverable above. **The audit
script logs a heartbeat, not just its findings** — mirroring `tools/rollback-orphan-tenant-check.ts`'s
own `..._started`/`..._clean`/per-tenant `..._read_failed` events exactly: a
`cross_tenant_leak_check_started` event (tenant count) at the start of every run, a
`cross_tenant_leak_check_clean` event when a run completes with zero flagged rows across every
tenant, and a distinct `cross_tenant_leak_check_tenant_failed` event for any one tenant's query
erroring — that tenant is treated as requiring manual attention (fail loud, same posture as
`checkTenant`'s catch clause) and the run continues to every other tenant rather than aborting,
so one tenant's transient failure can never masquerade as a whole-fleet clean run. Without this, a
script that silently exits early or errors before completing its per-tenant loop would look
identical, in the logs, to a real clean sweep — this plan's single highest-severity risk having its
own detector fail silently is exactly the gap this heartbeat closes. **Restating this phase's own
new dead-man's-switch mechanism, per the Phase 18/22/23 convention:** the audit script's wrapper
pings `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL` (`cross-tenant-audit.env.j2`) on exit code `0` or
`1` (per `classifyAuditRunOutcome`, above) and skips it on `2` — a run the cron never fires for at
all, or one whose tenant-loop failed partway, is caught by the external monitor's own
missed-check-in alert rather than being indistinguishable from a healthy sweep, closing the one
failure mode the heartbeat logging above cannot: a scheduler that never invokes the script in the
first place has nothing to log. Rollback: the new per-tenant
cross-container resolution step is registered independently at the composition root — removing its
registration reverts exactly to today's per-container-only behavior, entities/links left at their
last-resolved state. The audit script's own rollback is separate and simpler, matching its
different (OS-level cron, not composition-root) registration above: removing the cron/systemd-timer
entry stops future runs; it reads only, so there is no data to roll back either way.

**Acceptance:** A TypeScript file in container A that calls a function exported from container B
(same tenant, B's `package.json` name matches A's import specifier) surfaces as a
`calls`-related entity via `knowhow_related` once the resolution job next runs; a same-named
package in a different tenant never produces a cross-tenant edge (directly tested); two
containers in the **same** tenant claiming the identical package name resolve per Phase 14's
decided tie-break rule without ever silently guessing an edge (directly tested). **This phase is
not done until the audit tooling exists and is proven, not merely planned:**
`detect-cross-tenant-links.ts` and its deletion-script companion are merged with their own test
suites passing (above, including `classifyAuditRunOutcome`'s four-quadrant unit test and the
wrapper's healthcheck-ping gating), the two new dedicated DB roles are provisioned and deploy-time-verified
via the infra/ansible deliverable above, and `docs/rules/architecture.md`'s "Documented exceptions"
list names both scripts — a real cross-container edge must never ship to production without its
paired detection/remediation mechanism already live, given this is this plan's own named
single-highest-severity risk. **This is the concrete consequence of this phase's own named
Ansible-rollout dependency above, stated as a hard gate rather than left implicit:** "deploy-time-
verified" and "already live" both presuppose the dogfood Ansible rollout has actually run — if it
hasn't, the mitigation is code-complete but not live, and per this same sentence's own rule,
cross-container resolution (this phase's actual feature) must not be enabled in production either,
even though its code may be merged. Merging this phase's code and running its automated nightly
cron are two different milestones; only the second satisfies this Acceptance bar for a production
rollout. **A third condition, not collapsible into "the cron runs" (a real gap in the original
draft — the dead-man's-switch ping URL is described everywhere above as optional/unconfigured by
default, which is correct for dogfood *before* this mitigation is load-bearing, but was never
carried through to what "already live" requires once it is):** `CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL`
must be configured (a real, non-empty healthchecks.io-class URL in `cross-tenant-
audit.env.j2`) before this phase's mitigation counts as "already live" for a production rollout,
same standard as the two DB roles and the cron entry itself. Rationale: this script is this plan's
own named single-highest-severity risk's *sole* detector, so "the cron entry exists" without a
dead-man's-switch leaves exactly the silent-failure gap (a missing/misconfigured crontab entry, a
systemd-timer unit failing to start, the host being down) this phase's own dead-man's-switch
deliverable exists to close — an unconfigured ping URL is an acceptable, explicitly-stated
default for dogfood *before* real cross-container edges exist to leak (the Named-dependency bullet
above already covers that interim state), but is not acceptable once this phase's Acceptance bar
is being invoked to certify a live production rollout. Concretely: the "cross-container resolution
(this phase's actual feature) must not be enabled in production" rule two sentences above applies
equally if the cron is running but its ping URL is still unconfigured — "already live" means
deploy-time-verified roles, a running cron, AND a configured dead-man's-switch, all three, not any
two of the three.

## Phase 16 — Extend cross-container resolution to PHP, Go, Python (Workstream D, part 3)

**Why next:** Mirrors `plan-code-ast-analysis.md`'s own Phase 4→5 relationship: Phase 15 proves
the pattern once; this phase repeats it for the other three Tier 1 languages' manifest
conventions, reusing Phase 15's orchestration/scheduler changes entirely unchanged.

- `PhpCrossFileResolver`'s bare/external-specifier path extended to match against another
  in-tenant container's `composer.json` `"name"` field. **Manifest size cap, via Phase 9's shared
  helper, same as Phase 15's `package.json` fix — not a re-implemented copy:** `composer.json`
  content is passed through `checkManifestSizeCap` (imported from `@knowhow/code-analysis`)
  before `JSON.parse`; an oversized candidate is skipped for name-matching (never parsed) and this
  call site logs `manifest-size-exceeded` — no XXE/ReDoS-class guard applies (plain JSON, no regex
  extraction).
- `GoCrossFileResolver`'s external-import path extended to match against another in-tenant
  container's `go.mod` module path. **Same shared size-cap helper:** `go.mod` content is passed
  through `checkManifestSizeCap` before its existing text-based `module` directive extraction; an
  oversized candidate is skipped and logs `manifest-size-exceeded` — `go.mod`'s `module` line
  extraction is a single fixed-anchor text match, not a general backtracking-prone pattern, so
  guard (2)/(3) don't apply, mirroring Phase 10's `Cargo.toml` reasoning.
- `PythonCrossFileResolver`'s external-import path extended to match against another in-tenant
  container's package name via **two different manifest formats, each requiring its own distinct
  treatment — corrected here, since the original draft named both without distinguishing them:**
  - **`pyproject.toml`** is declarative TOML with no code-execution surface — parsed with a
    standard TOML library, exactly like Phase 10's `Cargo.toml` treatment: the shared
    `checkManifestSizeCap` helper gates parsing (oversized -> skipped, logs
    `manifest-size-exceeded`), no XXE/ReDoS guard needed (no XML, no regex extraction).
  - **`setup.py` is executable Python source, not a declarative manifest — the same
    never-execute-untrusted-build-manifests class of risk this plan already names for
    `build.gradle(.kts)` (Phase 9) and `Package.swift` (Phase 12), and a genuine RCE surface if
    handled naively: this plan does not read a container's `setup.py` via `import`, `exec`,
    `eval`, `vm`, or a `child_process`/subprocess invocation of any kind, ever.** The package name
    is extracted via bounded text/regex matching only — a pattern matching the literal
    `setup(name=...)`/`setup(..., name="...", ...)` call-argument shape as plain text, never by
    parsing or running the file as Python — reusing Phase 9's three guards directly (guard (1)
    via the same shared `checkManifestSizeCap` helper as every sibling manifest above, not a
    re-implemented byte-length check), the same
    "one shared set of guards, not a re-derived copy" discipline Phase 10-12 already follow: (1) a
    byte-length manifest size cap before extraction, logging `manifest-size-exceeded` on an
    oversized `setup.py`; (2) the extraction pattern itself written to be non-backtracking-safe
    (bounded/possessive quantifiers, no nested unbounded repetition), proven by this phase's own
    pathological-input test (below), mirroring Phase 9's `build.gradle(.kts)` and Phase 12's
    `Package.swift` cases; and (3) the extraction call dispatched through the same widened
    `CodeAnalysisWorkerRunner` `extract-manifest` protocol Phase 9 adds (`manifestKind:
    "setup.py"`), guarded by the same main-thread wall-clock watchdog, logging
    `manifest-extraction-watchdog-timeout` on a hang — not a second, parallel guard mechanism.
    `manifest-xxe-rejected` does not apply here (no XML). All three events inherit Phase 9's
    field-exclusion rule (structural fields only, never manifest content) unchanged.
- No orchestration change needed — `CrossFileResolver.supports` dispatch already picks these up.

**Tests:** Unit per language (mirrors Phase 15's TS test shape), plus: a companion test per
language asserting an oversized `composer.json`/`go.mod`/`pyproject.toml` candidate is skipped
without reaching its respective parser and logs `manifest-size-exceeded` (mirroring Phase 15's
own `package.json` size-cap test). **`setup.py`-specific tests (new, mandated by its own
mitigation above — mirroring Phase 9's `build.gradle(.kts)` test shape exactly, not a lighter
standard because the file happens to be Python rather than Groovy/Kotlin):** a fixture-driven
happy-path test proves the regex extracts the correct package name from realistic
`setup(name=...)` call shapes (keyword-only, positional, multi-line). **Negative test proving a
malicious `setup.py`'s code never runs (blocking — the concrete proof this phase's own RCE
mitigation above actually holds, not merely asserted in prose):** a fixture `setup.py` whose body
would, if executed, produce a detectable side effect (e.g. a `subprocess.run(...)`/`os.system(...)`
call, or a top-level statement that would write a marker file/set a marker env var if actually
run as Python) is fed to the extractor; the test asserts (a) the extractor never invokes
`node:child_process`'s `exec`/`execSync`/`spawn`/`fork`, `node:vm`, the global `eval`/`Function`
constructor, or any dynamic `import()`/`require()` of the fixture's own content — verified by
spying on/stubbing those primitives and asserting zero calls across the whole extraction attempt,
the same interception technique Phase 9's XXE-rejection test uses rather than merely inspecting
the returned package name — and (b) the fixture's own would-be side effect (the marker
file/env var) is never produced. A companion well-formed-`setup.py` fixture with no malicious
payload proves the mitigation doesn't reject valid files. A companion test asserts an oversized
`setup.py` is skipped without reaching the extractor and logs `manifest-size-exceeded`. A
companion test feeds the regex a deliberately pathological input at the size cap's boundary and
asserts it completes in bounded, near-linear time, measured via Phase 9's own two-input-size
wall-clock-ratio technique (guard (2)). A companion test feeds the widened worker protocol a
fixture `extract-manifest` handler for `manifestKind: "setup.py"` that never responds and asserts
the main-thread watchdog terminates it and logs `manifest-extraction-watchdog-timeout` (guard
(3)). A companion field-exclusion test, mirroring Phase 9's own, triggers each of `setup.py`'s
two applicable events (`manifest-size-exceeded`/`manifest-extraction-watchdog-timeout`) against a
fixture carrying a fake credential-shaped string and asserts the logged payload excludes it. One
small real fixture-container-pair integration test per language through the real orchestration.
No additional e2e per language, per rule-testing's pyramid rule — Phase 15's single e2e already
proves the pipeline shape end-to-end.

**Observability & rollback:** Unchanged from Phase 15 — same job, same logging shape, now
covering four languages. **This phase's own new log events, restated per the Phase 18/22/23
convention:** `manifest-size-exceeded` for an oversized `composer.json`/`go.mod`/`pyproject.toml`
candidate (this phase's own size-cap guards, above); `manifest-size-exceeded` and
`manifest-extraction-watchdog-timeout` for `setup.py` specifically (`manifest-xxe-rejected` does
not apply — no XML) — all field-excluded per Phase 9's field-exclusion rule. Rollback identical
to Phase 15.

**Acceptance:** Proven individually for PHP, Go, and Python — a calling function in each
language, in one container, surfaces its cross-container callee via `knowhow_related` once the
resolution job has run for a small real fixture container pair in that language, same tenant.

## Phase 17 — Doc closure + tenant-scale observability hardening (Workstream D, part 4)

**Why next:** Closes the loop opened by Phase 14's own spec amendment and Workstream A's
doc-hygiene precedent — once the feature is real, the spec's language and the roadmap's Gap #3
entry need to say so, verified against what actually shipped.

- `spec-code-ast-analysis.md`'s Non-goals updated to explicitly separate the now-closed in-tenant
  cross-container case from the still-permanent cross-tenant non-goal.
- `docs/roadmap.md`'s Gap #3 row updated to reflect the shipped target state.
- A per-tenant "cross-container resolution rate" counter, computed as a plain, pure, injectable
  function (`crossContainerResolutionRate(runs: {crossContainerEdgesResolved: number;
  crossContainerEdgesDropped: number}[]): number` or equivalent) over the per-tick cross-container
  counts Phase 15/16 already log — a deliberate, fixed shape decided now rather than left
  conditional on later implementation choices, since this counter's whole point is a stated,
  testable acceptance bar. **Concrete production emission call site and cadence (unspecified until
  now — a pure function with no named caller proves nothing about production behavior):**
  `resolution-scheduler.ts`'s own per-tick loop (the same file Phase 15's `onContainerSuccess`
  hook already logs per-tick `crossContainerEdgesResolved`/`crossContainerEdgesDropped` counts
  from) maintains a small in-memory, per-tenant trailing window of the last `N` ticks' counts.
  **`N` is a fixed constant, not a runtime config value (scope-discipline correction — the original
  draft made it configurable via `code-analysis.config.ts`'s namespace; trimmed here):** nothing
  about this purely observational metric motivates operator tuning — unlike
  `INDEXING_REACH_MAX_ROWS_PER_ENTITY` or a real capacity/behavior knob elsewhere in this plan, a
  wrong window size here only makes the *rate number* noisier or staler, never a correctness or
  safety concern, so adding a config namespace entry (plus its own parse/validation/test burden)
  for it is unjustified machinery. `N = 24` (roughly the last day's worth of ticks at this job's
  existing once-per-container-per-day-class cadence, `spec-code-ast-analysis.md` Decision 9) is a
  plain `const` in `resolution-scheduler.ts`; if real operational experience later argues for
  tuning it, making it configurable then is a small, independently-justifiable follow-up, not
  assumed necessary now. Appends the
  current tick's counts to that window, calls `crossContainerResolutionRate(window)`, and logs the
  result as a new `cross-container-resolution-rate` structured-log event (`tenantId`, `rate`,
  `windowSize`) once per tick — the same cadence as the resolution job itself, not a separate timer.
  A process restart resets the in-memory window to empty (the same "no data yet" case the all-zero
  unit test below covers), which is an accepted, stated limitation — mirroring this plan's own
  "process-local state is fine for an observability signal, only correctness-bearing state needs
  durability" distinction already drawn for the resolver's own resolved/pending/outOfScope
  classification (Phase 18) versus this counter, which is pure observability with no fallback
  behavior depending on it. Surfaced via the same structured-log convention as the rest of this
  feature (no new admin UI, per the spec's own existing "no new admin UI for resolution-rate
  visibility" non-goal). **Scope note:** the roadmap's Workstream D text doesn't literally ask for
  this counter — it's a deliberate, minor addition justified by Phase 15/16 already logging
  per-tick cross-container counts (Phase 15's own Observability & rollback subsection); this
  phase's counter is a cheap aggregation of data those phases already produce, not new
  instrumentation surface, so it doesn't carry the cost a genuinely new metric pipeline would.
  **Decision: keep.** This phase's own stated purpose ("doc closure... once the feature is real, the
  spec's language and the roadmap's Gap #3 entry need to say so") has no way to say so credibly
  without a number — closing Gap #3 with "cross-container resolution now works" but no stated rate
  is exactly the kind of unverified doc-hygiene claim Phase 1/2 (Workstream A) exist to avoid
  repeating; the roadmap's own "target state" framing for Gap #3 is inherently a rate claim, not
  just a yes/no capability claim. Given the marginal cost is one pure function over data Phase 15/16
  already emit (no new log field, no new admin UI), the benefit of a stated, testable acceptance bar
  outweighs the small addition — trimming it would leave this phase's own doc-closure claim
  unverifiable.

**Tests:** N/A for the doc changes. **Unit (required, not conditional):** because the counter is
committed above to being a pure function over already-logged data, it is directly unit-tested —
fixture run sequences with a mix of resolved/dropped counts assert the correct rate, an all-zero
(no cross-container activity yet) fixture returns a defined value (e.g. `0`, not `NaN` from a
divide-by-zero), and a single-run fixture matches hand-computed expectations. This phase does not
ship without this test — the counter's shape is decided by this phase's own deliverable, not left
to whichever implementation happens to land it. **A second, separate unit test covers the
per-tenant trailing-window maintenance/eviction logic in `resolution-scheduler.ts` itself (a real
gap in the original draft, which only committed to testing the pure `crossContainerResolutionRate`
function and left the stateful window-management code around it untested):** with `windowSize`
set to a small fixture value (e.g. 3) and a fake per-tick counts source, asserting that after more
ticks than the configured window size have run, the window retains only the most recent
`windowSize` ticks' counts (the oldest entries are evicted, not merely appended to unboundedly) —
proven by asserting `crossContainerResolutionRate` is subsequently called with a window of exactly
`windowSize` entries, not a growing one. A companion test covers a tenant seen for the first time
(empty window, first tick appended correctly) and the accepted process-restart-resets-to-empty
behavior (a freshly constructed scheduler instance starts with an empty window and does not throw
or misbehave on its first tick) — the same "process-local state is fine, only correctness-bearing
state needs durability" limitation this phase's own deliverable text already states, now with a
test proving the empty-start case is handled cleanly rather than merely asserted safe in prose.

**Observability & rollback:** Restating this phase's own new log event, per the Phase 18/22/23
convention: `cross-container-resolution-rate` (`tenantId`/`rate`/`windowSize`), logged once per
resolution-scheduler tick per the concrete call site above — otherwise N/A beyond what Phase 15
already added. Rollback: removing the in-memory windowing/logging call is a plain code revert with
no data consequence (the rate is derived, never persisted).

**Acceptance:** `spec-code-ast-analysis.md` and `docs/roadmap.md` both read consistently with
what Phases 14-16 actually shipped.

## Phase 18 — Durable, precision-correct cascading invalidation (Workstream E, part 1)

**Why next:** Buildable now against already-shipped code — turns the existing in-memory-only
`carryOverByContainer` approximation (`resolve-cross-file-edges.ts`) into the real mechanism
`spec-code-ast-analysis.md`'s Open Questions still calls unsolved, and fixes two concrete gaps:
(a) `carryOverByContainer` is process-local and lost on any restart/redeploy, silently degrading
to "wait for the file itself to change again"; (b) the carry-over check cannot distinguish a
genuinely-pending internal import from a permanently-external one (e.g. `lodash`), so any file
with an external import used by a local symbol is re-added to the retry set and fully re-parsed
on every run forever — quietly defeating the incremental cursor's own Performance NFR at scale.
Sequenced after Workstream D's cross-container phases per this plan's own workstream ordering
(structural workstreams D and E both change `resolve-cross-file-edges.ts`'s orchestration; landing
D's shape first avoids the two workstreams racing on the same file — see open question 4 for the
one place their scope genuinely overlaps).

- Widen `CrossFileResolver.resolve()` (`packages/code-analysis/src/domain/ports.ts`) — already
  `Promise<ResolvedImportEdge[]>`-returning per Phase 9's async port-signature correction — to
  classify every input `UnresolvedImport` as `resolved` (already returned via
  `ResolvedImportEdge[]`), `pending` (an in-scope, container-relative specifier not currently
  resolvable — worth retrying), or `outOfScope` (a bare/external specifier — never retried), i.e.
  widening the resolved return shape to something like `Promise<{resolved: ResolvedImportEdge[];
  pending: UnresolvedImport[]; outOfScope: UnresolvedImport[]}>`; update all four real implementers
  (typescript-/php-/go-/python-cross-file-resolver.ts, plus any Workstream C resolvers already
  shipped by this point — see the non-blocking scope note above) instead of silently dropping
  both cases into one bucket. This is a second, independent widening of the same method Phase 9
  already made async — the two land in different phases because they answer different questions
  (Phase 9: is the call synchronous or async; this phase: what shape does the resolved value
  carry), not because they're unrelated changes to unrelated signatures. **Concrete call site and
  test doubles to update, named here rather than left implicit (mirroring Phase 6/21's own "confirmed
  via grep" discipline for a required port change):** `resolve-cross-file-edges.ts:239`'s
  `resolvedEdges.push(...resolver.resolve(imports, repoFiles))` — the one real orchestration call
  site — is rewritten to destructure the widened `{resolved, pending, outOfScope}` value instead of
  spreading the old plain-array return; `resolve-cross-file-edges.test.ts`'s existing `satisfies
  CrossFileResolver` fakes are updated to return the new shape (a fake returning a bare array no
  longer typechecks). Widening `CodeResolutionCursorStore` (next bullet) likewise requires updating
  its one real implementer, `PgCodeResolutionCursorStore`, and its one fake test double,
  `resolve-cross-file-edges.test.ts`'s own `fakeCursorStore` (confirmed via grep — the only two
  `satisfies`/real implementations of this port in the repo) to add `getPendingSourceIDs`/
  `setPendingSourceIDs`, not just the resolvers above.
- Replace `resolve-cross-file-edges.ts`'s in-memory `carryOverByContainer` with a durable
  per-container pending-file set, persisted via a new small table/column alongside
  `code_resolution_cursor` (new migration, same RLS pattern as `0017_create_code_resolution_
  cursor.sql`) and a widened `CodeResolutionCursorStore` port (e.g. `getPendingSourceIDs`/
  `setPendingSourceIDs`), implemented in `PgCodeResolutionCursorStore`.
- Narrow the carry-over-building logic to only re-add a file for the `pending` classification,
  never `outOfScope` — closing the unbounded-perpetual-reparse gap.
- Amend `spec-code-ast-analysis.md` in two places, both dated amendment notes, same convention as
  Phase 1's own status fix: (1) close the incremental-invalidation Open Questions bullet with
  the shipped resolved/pending/outOfScope + durable-cursor design; (2) widen the "Ports" section's
  documented `CrossFileResolver.resolve()` interface sketch a second time — from Phase 9's
  `resolve(...): Promise<ResolvedImportEdge[]>` to `resolve(...): Promise<{resolved:
  ResolvedImportEdge[]; pending: UnresolvedImport[]; outOfScope: UnresolvedImport[]}>` — the same
  documented-contract discipline Phase 9's own Ports amendment establishes, applied to this
  phase's own second breaking change to the same method (see "Compatibility & rollout" above).

**Tests:** Unit (majority): per-resolver classification tests extending each existing
`__tests__/*-cross-file-resolver.test.ts` — a relative-but-currently-missing target → pending; a
bare/external specifier → outOfScope; a resolvable import → present in `resolved`.
`resolve-cross-file-edges.test.ts` (every port faked): a fake resolver returning one outOfScope
and one pending import for the same file asserts only the pending case is persisted for retry; a
pre-seeded durable pending-set fake (simulating a restart, empty in-memory state) is still picked
up by the next run's file filter. Integration (real Postgres, rule 7 — genuinely new coverage):
two independent `ResolveCrossFileEdges` instances sharing one real `PgCodeResolutionCursorStore`
(simulating a process restart) — file A imports from not-yet-existing file B on run 1 (persisted
pending), B is added, run 2 on the fresh instance resolves the edge, proving durability across
restarts; a companion fixture where every file's only import is a bare external package asserts
none end up in the persisted pending table after a run. E2E: none new — hardens an already
end-to-end-proven mechanism.

**Observability & rollback:** Extend the existing per-run result log with a `pendingFileCount` vs
`outOfScopeImportCount` split, so a chronically-growing pending count is distinguishable from
expected external-import noise. **Rollback is reverting the code that reads/writes the new
pending-set table (restoring the old in-memory `carryOverByContainer` behavior), not "dropping"
anything via the migration** — this repo's migration runner
(`apps/server/src/bootstrap/migrate.ts`) applies each migration at most once, forward-only,
tracked in `schema_migrations`; removing or editing an already-applied migration file doesn't undo
its DDL. If the table itself needs removing (it doesn't have to be — leaving an unused additive
table costs nothing), that requires a further forward migration that `DROP TABLE`s it, authored
and applied like any other schema change. Either way this is purely additive: worst case of a code
rollback alone is today's in-memory-loss behavior returning, never a regression below today's
baseline.

**Acceptance:** A two-file fixture repository where file A imports a symbol from
not-yet-existing file B: run the job, discard all in-memory state (fresh instance against the
same real Postgres cursor store, simulating a restart), add file B, run again — the expected
`calls` edge is resolved on the second run; a fixture file whose only import is a bare external
package never appears in the durable pending table after any run.

## Phase 19 (stretch, hard-gated) — Change-triggered resolution (Workstream E, part 2)

**Why next:** Explicitly gated on Phase 18 being solid AND Workstream G's real-corpus
scale-validation numbers existing (Phase 25/26) — cascading invalidation only becomes safe to
trigger more aggressively once Phase 18's durable, precision-correct retry set exists, and the
coalescing/debounce design this phase must get right can't be sized without real per-file/
per-container timing numbers. Resolves open question 5.

- A short spec amendment to `spec-code-ast-analysis.md`'s "Cross-file resolution cadence"
  (Decision 9) proposing a concrete change-triggered signal source (e.g. the code connector's own
  per-container sync/delta-ingest completion, not a per-file event, to bound thrash) and a
  coalescing/debounce window, validated against Workstream G's measured numbers — the deliverable
  that resolves the open question, not decided here.
- Only once that amendment is accepted: wire the chosen signal as an additional trigger into
  `ResolutionScheduler`, additive alongside its existing nightly `intervalMs` tick (the tick
  remains the safety net; the new trigger is a latency improvement, not a replacement).

**Tests:** Unit (majority) — once the design is fixed, the new trigger's debounce/coalescing logic
tested deterministically with a fake clock/fake event source (rule 6), mirroring
`resolution-scheduler.test.ts`'s existing fake-timer convention, covering both: (a) a fake
"delta-ingest completed" event firing twice within the debounce window triggers exactly one
resolution run; (b) two events far enough apart trigger two runs. Nothing real (a real DB/queue/
HTTP client) is exercised by a fake event source per rule-testing rule 7, so labeling this
"integration" would mislabel a second unit test of the same debounce logic as a different pyramid
layer. **Integration (real dependency, rule 7 — new, not deferred to an unspecified later
phase): this phase itself is the one that wires the chosen real signal source into
`ResolutionScheduler` (the second deliverable above), so the real-wiring coverage belongs here,
not in some future phase that hasn't been named.** Once the design memo's chosen concrete signal
(e.g. the code connector's own per-container sync/delta-ingest completion event) is wired, a test
drives a real, small fixture container through the code connector's actual sync path (not a faked
event emitter) against a real Postgres/`ResolutionScheduler` instance and asserts a resolution run
fires from the real event without waiting for the nightly `intervalMs` tick. **Deterministic
synchronization for this assertion, named explicitly rather than left to whichever timing
mechanism an implementer reaches for first (rule-testing rules 5/6 — no sleep-based waits):** the
test does not assert via a fixed `sleep`/`setTimeout` before checking for the run; it polls (a
short, bounded interval — e.g. every 50ms — up to a generous ceiling well beyond the configured
debounce window, e.g. 10x it) for the resolution job's own observable completion signal (Phase 3's
`onContainerSuccess` hook already logs this per run) and fails the test if the ceiling is reached
with no run observed, the same bounded-polling-with-timeout technique rule-testing rule 6 names as
the deterministic alternative to a sleep. A companion assertion confirms the run's observed
timestamp falls within the configured debounce window of the triggering event (proving the debounce
*duration* itself, not just that a run eventually happened) — the bounded poll proves "it happens
at all, without waiting for the nightly tick," and this timestamp check proves "it happens within
the window this phase's own design memo committed to," which the poll alone does not. E2E: none
new.

**Observability & rollback:** New per-run log field distinguishing trigger source (nightly vs
change-triggered). Rollback: remove the new trigger's registration — the nightly tick is untouched
and keeps running exactly as before.

**Acceptance:** Given Phase 18 has shipped and Workstream G's benchmark numbers are published: a
real change to a small fixture container triggers a resolution run within the agreed debounce
window without waiting for the nightly interval, while containers with no such trigger continue
to resolve on the unaffected nightly tick.

## Phase 20 — Freshness & invalidation design decision for the reach index (Workstream F, part 1)

**Why next:** Depends on the graph being trustworthy and reasonably fresh first — per the
roadmap's own Sequencing section, Workstream F follows, not leads, Workstream E. This phase
resolves open question 6, the roadmap's own named security-relevant question, before any schema
or job work begins. **Gating note, corrected — not gating on Workstream G's full benchmark, but
not gating on nothing either:** this plan hard-gates Workstream F only on Workstream E
(Phase 18), matching the roadmap's own Sequencing text exactly — it does not hard-gate F on
Workstream G's large-public-repo benchmark (Phases 24-26) existing first, since the roadmap frames
G's role as informing prioritization across B–F ("should influence how workstreams B–F get
prioritized against each other, not gate them"), not as a go/no-go precondition for any one of
them. **This does not mean Phase 21-23's substantial new infrastructure (a new table, a new port,
a materialization job, a live-query-path change) proceeds on zero evidence that its own core
premise is true.** The roadmap's Gap #5 premise — "`GraphStore.traverse` is on-demand AGE cypher...
correct, not precomputed," implying it is worth precomputing — has never actually been measured
against this deployment's own real query traffic; Workstream G's Phases 24-26 measure a *different*
thing (ingest/resolution throughput against a large *external* repo), and won't exist on this
workstream's own timeline regardless. This phase's own first deliverable is therefore a cheap,
in-workstream measurement — not deferred to G, not skipped — of the actual claim motivating
Workstream F: **is `GraphStore.traverse`'s depth>1 arm actually slow at this deployment's real
scale, for real callers, today.** Concretely: once
Phase 18 ships, whoever sequences real engineering time should weigh Phase 20 onward against
whatever of Phases 25/26's numbers already exist by then (if `GraphStore.traverse` turns out not
to be a measured bottleneck at this deployment's real scale, that's a legitimate input to
deprioritizing F relative to unstarted C/D work) — this plan doesn't force that reprioritization
by fiat, since G's real numbers may not exist yet when F's turn comes up in the sequence — but it
does require this phase's own cheap measurement below to exist before Phase 21 begins, regardless
of whether G's numbers do.

- **Cheap, in-workstream latency evidence for `GraphStore.traverse`'s depth>1 arm (new — the actual
  evidence gate this workstream's own premise needs, distinct from and not blocked on Workstream G's
  large-repo benchmark):** extend `pg-index-query.ts`'s `GetRelated` depth>1 arm — the one confirmed
  real caller of `traverse`'s depth>1 arm (Phase 23 already establishes this) — with a `durationMs`
  measurement around the `traverse` call itself, using the same injectable-clock pattern Phase 3
  already established for `resolve-cross-file-edges.ts`, logged via a new `graph-traverse-duration`
  structured-log event (`depth`, `relFilter` presence, result-set size, `durationMs`). Run this
  against this deployment's own real production/dogfood query traffic for a stated minimum window
  (e.g. one week) before this phase's spec amendment is finalized, and report the observed p50/p95
  `durationMs` and real call volume in the amendment itself — real numbers, not a hypothetical. This
  is a small, additive, single-call-site logging change (the same class of change as Phase 3's own
  duration logging), not a new benchmark harness, so it does not wait on Workstream G's own
  infrastructure (Phase 24) to exist.
- Dated amendment to `spec-indexing.md`'s GraphStore/Ports section enumerating every real write
  path that can change a link's or entity's sensitivity or temporal window after initial write —
  re-ingest's `ON CONFLICT UPDATE` on `fact_context` and on `entities.metadata`'s merge,
  `ReindexDocument`, `ReconciliationSource.recordSupersession`/`narrowFactScope`,
  `ConflictAdmin.revertResolution` — verified against the real adapters
  (`pg-reconciliation-source.ts`, `pg-conflict-admin.ts`, `age-graph-store.ts`'s
  `upsertEntityRow` merge), not assumed from memory.
- Evaluates at least two concrete candidate mechanisms (invalidate-on-write hook triggered from
  each enumerated path; recompute-on-read gated by a cheap `materialized_at` vs. `max(relevant
  fact_context/entity updated_at)` freshness check) against real cost/latency tradeoffs, states a
  decision, and names which later phase implements it.
- Resolves whether this reuses Workstream E's per-container cursor as the same freshness signal
  or needs an independent one (part of open question 4/6's overlap) as part of the same amendment.
- **States the measured `traverse` latency/volume evidence's own implication for this workstream's
  sequencing, as a real go/no-go outcome this phase's own Acceptance bar enforces, not merely a
  recommendation left for a reader to weigh (corrected — the original draft left this
  advisory-only, which meant an unfavorable result changed nothing about whether Phase 21 could
  start):** the amendment states exactly one of two outcomes — "the numbers support
  precomputation, proceed to Phase 21" or "the numbers don't show a bottleneck at today's scale;
  Phase 21 onward is deprioritized relative to unstarted C/D work." **Phase 21 may begin only if
  the stated outcome is "proceed"; if the amendment instead states "deprioritize," Phase 21
  (and, transitively, 22/23) does not start under this plan as sequenced** — resuming Workstream F
  ahead of unstarted C/D work at that point requires a superseding, dated amendment addendum that
  explicitly overrides the "deprioritize" outcome with a stated reason (e.g. new evidence, a
  changed product priority), the same override discipline this plan's own "Open questions
  requiring a decision before execution" subsection already uses for a written decision changing
  later — not a default assumption that work proceeds unless someone objects. This keeps the
  actual go/no-go a human, written decision (the plan still sequences, it doesn't decide *which*
  outcome is true) while making adherence to whichever outcome is decided a mechanical property of
  this plan's own phase gating, not merely advisory prose Phase 21's own implementer could read past.

**Tests:** N/A for the amendment itself. **Unit (required for the new logging, not conditional):**
a fake clock proves `durationMs` is computed correctly around the real `traverse` call site, per
the same pattern Phase 3's own `durationMs` test already established.

**Observability & rollback:** This phase's own new `graph-traverse-duration` log event, restated
per the Phase 18/22/23 convention (see the deliverable above for its full field list). Rollback is
a plain revert of the one logging call; no schema/data to migrate back.

**Acceptance:** The spec amendment lands with a stated decision (not an open question), an
enumerated, code-verified list of every mutation path the chosen mechanism must react to, and the
measured `traverse` p50/p95 latency and call-volume numbers (with their stated sequencing
implication, one of "proceed" or "deprioritize" per the deliverable above) from at least the
minimum observation window above; Phases 21-23 reference it by name rather than re-deciding it.
**This phase is not "accepted enough to unblock Phase 21" merely because an amendment exists —
it must state "proceed"; an amendment stating "deprioritize" is a fully valid, complete Phase 20
outcome that leaves this workstream's own Acceptance bar met while still not authorizing Phase 21
to begin (see Phase 21's own "Why next," and the deliverable above's override-addendum path).**

## Phase 21 — `entity_reach` schema + `GraphStore.getReach` port, built in isolation (Workstream F, part 2)

**Why next:** Mirrors `plan-code-ast-analysis.md` Phase 2's own ordering rationale: build and
test the new storage shape and port contract before anything wires it into a live query path or a
background job populates it for real. Depends on Phase 20 for the freshness column shape, and —
mechanically, not just as a scheduling preference — **on Phase 20's own amendment having stated
"proceed," not merely "existing": if Phase 20's Acceptance bar was met with a "deprioritize"
outcome, this phase does not start under this plan as sequenced (Phase 20's own deliverable and
Acceptance text spell out the override path required to resume it anyway).**

- New migration under `packages/indexing/src/adapters/postgres/migrations/` (`indexing/`-owned
  per architecture rule 11) creating `entity_reach`: `tenant_id`, `from_entity_id`, `to_entity_id`,
  `depth`, an ordered JSONB array of per-hop edge attributes (`rel`, `sensitivity_rank`,
  `effective_from`, `effective_until`, `recurrence` — the same properties `age-graph-store.ts`
  already mirrors onto `kb_graph` edges), plus whatever freshness column Phase 20 decided. RLS'd
  identically to `entities`/`links`.
- A new required method on the domain-owned `GraphStore` port (`packages/indexing/src/domain/
  ports.ts`) — `getReach(entityID, depth, relFilter, accessLevel, asOf?, includeExpired?,
  recurringWindowsEnabled?): Promise<GraphNode[]>`, signature-parallel to `traverse`. **Spec
  amendment, this phase's own ("Required amendments to other specs" above):**
  `spec-indexing.md`'s `GraphStore` interface sketch (line 368) gains a dated amendment note adding
  this method's real signature, the same treatment `CrossFileResolver.resolve()`'s signature changes
  already get elsewhere in this plan.
- **`AgeGraphStore` (`packages/indexing/src/adapters/age/age-graph-store.ts`) is the ONLY class
  implementing `GraphStore` in production, constructed at both this codebase's real composition
  roots (`apps/server/src/main.ts:2048`'s `new AgeGraphStore(pools, tenantResolver)` and
  `apps/server/src/tooling/wiki-admin-cli.ts:390`'s identical call) — a required interface method
  with no implementation on that class fails to typecheck at both sites, breaking them, not a
  hypothetical.** Resolution: implement `getReach` directly ON `AgeGraphStore`, not as a
  separately-constructed adapter class standing in for it. **This is not a new precedent this
  phase invents to justify itself — `AgeGraphStore` already mixes plain SQL and AGE/Cypher today,
  confirmed by reading the real file, not asserted from the class name alone:**
  `upsertEntityRow`/`resolveEntityId` (both private methods already on `AgeGraphStore`) already run
  plain parameterized SQL (`UPSERT_ENTITY_SQL`/`SELECT_ENTITY_ID_SQL`) against the relational
  `entities` table, and `resolveDocumentTenant`/`resolveEntityTenant`/`listEntityTenants` already
  run plain SQL function calls (`resolve_document_tenant`/`resolve_entity_tenant`/
  `list_entity_tenants`) — only `traverse()`/`detectCommunities()` actually speak AGE/Cypher
  against `kb_graph`. `AgeGraphStore` was therefore already a mixed-technology adapter — one class
  per port, per architecture rule 3, backing that port with whichever of Postgres's two query
  surfaces (plain SQL vs. AGE/Cypher) each method actually needs — before this phase; `getReach`
  extends an existing pattern, it doesn't bolt a foreign one onto a single-purpose class. `AgeGraphStore` already holds the same
  `(pools, tenantResolver)` plain-Postgres pair every other `indexing/` Postgres adapter uses (it
  is not AGE-Cypher-only — confirmed by its own constructor signature), so its `getReach` method
  runs a plain SQL read against `entity_reach` and re-applies the exact same
  `relFilter`/sensitivity/temporal per-hop filter `traverse()` uses today (reusing
  `sensitivityRank()`/`isWithinTemporalWindow()` from `packages/indexing/src/domain/
  index-query-filters.ts`), never a re-derived or looser version. Factor the query/filter logic
  into a plain, side-effect-free helper module (`packages/indexing/src/adapters/postgres/
  reach-index-query.ts`, exported functions only — not a class implementing `GraphStore` on its
  own) that `AgeGraphStore.getReach` calls into, so the read-path logic is unit-testable in
  isolation (per the Tests below) without needing a second constructed object anywhere. **No
  composition-root wiring change is required at either real construction site** — both already
  construct the one object that now satisfies the widened interface.
- Every existing `GraphStore` fake/implementer updated in this same phase (confirmed via grep:
  `index-document.test.ts`, `detect-communities.test.ts`, `reindex-document.test.ts`,
  `document-ingest-service.test.ts`, `pg-index-query.(integration.)test.ts`,
  `pg-reconciliation-source.integration.test.ts`, `apps/server/src/main.ts`, every
  `apps/server/src/__tests__/m*.e2e.test.ts` constructing a real or faked `GraphStore`) — a
  minimal stub is fine for test doubles that don't exercise it, matching `listCodeContainerFiles`'s
  own precedent. **`age-graph-store.ts` itself is the one REAL implementer requiring an actual
  `getReach` body** (per the resolution above), not just a stub, since it is what both real
  composition roots construct.
- **Widen the cross-tenant audit toolchain (Security review, cross-tenant-leakage bullet) to cover
  the new table — a required deliverable of this phase, not left implicit in the Security review's
  own description of the end state:** `GRANT SELECT ON entity_reach` to the existing dedicated
  audit role (and `GRANT DELETE ON entity_reach` to the existing dedicated deletion role) added to
  this phase's migration; `knowhow/tools/detect-cross-tenant-links.ts`'s anti-join query extended
  to also select and flag `entity_reach` rows the same way it already does for `links`; a new
  planted-leak fixture (an `entity_reach` row whose `from_entity_id`/`to_entity_id` doesn't resolve
  within the fixture's own tenant-scoped entity set) added to the audit script's existing unit-test
  pair, proving it's flagged exactly like the equivalent `links` fixture.
- **The migration's raw `GRANT`/`REVOKE` statements above are necessary but not sufficient by this
  plan's own established standard — Phase 15's own deploy-time-verification mechanism must be
  widened too, not left to drift the same way `plan-oidc-machine-credentials.md`'s own
  commented-out grant once did (`grant-identity-resolution.sql.j2`'s header comment names that
  exact prior incident as the reason a post-deploy assert exists at all).** Phase 15 establishes a
  second, generically-named `group_vars/all.yml` grant list (distinct from
  `knowhow_identity_resolutions`, whose EXECUTE-only-on-a-function shape doesn't fit these two
  roles' table-level `SELECT`/`DELETE` grants) plus its own `grant-cross-tenant-audit.sql.j2`/
  `verify-cross-tenant-audit-grants.sql.j2` template pair, wired into
  `infra/ansible/roles/knowhow/tasks/main.yml` the same way `grant-/verify-identity-
  resolution*.sql.j2` are today. This phase adds `entity_reach`'s two new grants (`SELECT` for the
  audit role, `DELETE` for the deletion role) as new entries in that same generic list — never a
  second, parallel template pair — so the existing post-deploy `ansible.builtin.assert` task Phase
  15 already wired up automatically starts asserting on `entity_reach` too, the moment this phase's
  list entries land, with no new Ansible task of its own. **Ordering guarantee versus the ansible
  rollout, stated explicitly (a real gap otherwise — this phase's migration and Phase 15's
  Ansible-applied grant/verify step run through two different mechanisms with no inherent
  sequencing between them):** the `entity_reach` table itself (and the base `GRANT`/`REVOKE`
  compiled into this phase's migration file) is created by `apps/server`'s own migration runner
  (`apps/server/src/bootstrap/migrate.ts`) at process startup, on whatever cadence the service
  restarts — not by Ansible. Ansible's own grant-apply task for the generic audit/deletion role
  list already has to handle exactly this race for `identity_resolution` today (`grant-identity-
  resolution.sql.j2`'s apply task, `main.yml`: "`docker compose ... up -d` ... does not wait for
  apps/server's own `runMigrations()`... a fresh install/deploy can reach this task before that
  function exists"), and solves it with a retry loop (`until: ...rc == 0, retries: 20, delay: 3`)
  rather than a hard ordering dependency, since every statement in the templated grant SQL is
  idempotent. This phase's own `entity_reach` grant entries are covered by that exact same retry
  loop with no changes to it — the loop already tolerates "the target object doesn't exist yet,"
  which covers `entity_reach` not existing yet on a deploy that adds this phase's migration and
  runs Ansible before the service has restarted and migrated, exactly as it already covers
  `identity.resolve_oauth_client` not existing yet on an equivalent race today. The post-deploy
  assert therefore has the same guarantee it already has for `identity_resolution`: it eventually
  succeeds once both the migration and the Ansible grant/verify tasks have run, in either order,
  and fails loudly (rather than silently passing on a partial grant) if `entity_reach`'s grants are
  ever actually wrong once both have completed. Per this phase's own dependency on the dogfood
  Ansible rollout landing at all (Phase 15's own "Named dependency on the dogfood Ansible rollout"
  bullet, unchanged by this phase): until that rollout lands, this phase's Acceptance bar is
  likewise scoped to "the grant/verify list entries and migration exist and are tested," not "the
  grants are deploy-time-verified in production," for the identical reason Phase 15 already states
  for its own two roles.

**Tests:** Unit (majority): the read-time filter logic against fixture `entity_reach` rows
covering relFilter-mismatch, over-accessLevel sensitivity, and expired/active/recurring temporal
windows — each asserted to accept/reject exactly as `index-query-filters.ts`'s own already-tested
functions would. Integration (real Postgres, rule 7): seeded `entity_reach` rows read back
correctly through real RLS; a two-tenant same-shaped-row test proving no cross-tenant read
(mirrors the tenant-isolation test shape for `code_resolution_cursor`/`listCodeContainerFiles`).

**Observability & rollback:** N/A yet — nothing populates this table for real and nothing calls
`getReach` from a live path until Phase 23. **Rollback is NOT "dropping the migration"** — this
repo's migration runner (`apps/server/src/bootstrap/migrate.ts`) applies each migration at most
once, forward-only, and records it in `schema_migrations`; deleting or editing an
already-applied migration file does not undo the DDL it already ran, it only desyncs the ledger
from what the schema actually contains. The real rollback path is a new forward migration that
`DROP TABLE entity_reach` (safe to author immediately if needed, since — as this sentence already
notes — no data exists yet to be inconsistent), plus reverting the `getReach` port
method/`AgeGraphStore.getReach`'s body in the same code change; `AgeGraphStore` still satisfies
`GraphStore` for its other methods either way.

**Acceptance:** Given hand-seeded `entity_reach` fixture rows spanning every filter dimension,
`AgeGraphStore.getReach` (via the `reach-index-query.ts` helper) returns exactly the same
accept/reject decisions `AgeGraphStore.traverse`'s own tested filter logic would for equivalent
inputs — proven by test; both real composition-root construction sites
(`apps/server/src/main.ts`, `apps/server/src/tooling/wiki-admin-cli.ts`) still typecheck and
require no wiring change; Phase 15's generic grant/verify list gains `entity_reach`'s `SELECT`/
`DELETE` entries and the existing post-deploy assert covers them under the same retry-tolerant
ordering guarantee already proven for `identity_resolution` (or, if the dogfood Ansible rollout has
not yet landed, the list entries and migration exist and are tested, per Phase 15's own stated
interim scope).

## Phase 22 — Materialization job: compute + keep fresh per Phase 20's decision (Workstream F, part 3)

**Why next:** The schema and read path from Phase 21 are inert without real data; implements
Phase 20's chosen freshness mechanism against Phase 21's real schema. Depends on Workstream E
(Phase 18) per the roadmap's own Sequencing note — this job computes reach from `entities`/`links`,
whose freshness is what Workstream E's invalidation design guarantees.

- New `indexing/app` use case (e.g. `packages/indexing/src/app/build-entity-reach-index.ts`) that
  walks `entities`/`links` (the relational source of truth, following `detectCommunities()`'s own
  precedent, not `kb_graph`) up to a configured max depth per tenant/container, writing
  `entity_reach` rows.
- Implements Phase 20's decided freshness mechanism concretely (invalidate-on-write hook or
  periodic recompute + freshness check).
- A per-tenant/per-container incremental cursor and worker-thread dispatch mirroring
  `resolve-cross-file-edges.ts` + `code_resolution_cursor` exactly — same per-container failure
  isolation, same distinct logged timeout/crash events. **Corrected citation, twice over — the
  original draft first mischaracterized which mechanism `spec-code-ast-analysis.md`'s own
  bounded-call sites actually use, and a later draft compounded that by dispatching this phase's own
  unrelated concern through `CodeAnalysisWorkerRunner` itself, which this phase now corrects
  properly rather than accepting either error:** this walk needs the same genuine OS-thread-level
  preemption `CodeParser.parseFile`'s own worker-thread watchdog already proves necessary for a
  synchronous, CPU-bound body — `packages/timeouts`' `withTimeout`/`TimeoutError` and a hand-rolled
  `Promise.race`/`setTimeout` are both ruled out for the identical reason `spec-code-ast-analysis.md`'s
  own bounded-call sites already document (`packages/mcp-server/src/adapters/toon-encoding.ts`'s and
  `packages/code-analysis/src/adapters/tree-sitter-code-parser.ts`'s own header comments: a
  same-thread race cannot preempt synchronous execution; only a separate, `terminate()`-able OS
  thread can); `packages/timeouts`' own real precedent in this codebase is bounding a single
  outbound async call (`accounts/`'s `SsoProvider` call sites), a materially different shape from a
  synchronous, CPU-bound walk this phase's own guard needs to actually preempt. **This walk is NOT
  dispatched through `CodeAnalysisWorkerRunner`, though.** That port's own documented header comment
  (`packages/indexing/src/domain/ports.ts`) states it wraps `@knowhow/code-analysis`'s
  parsing/manifest-extraction concepts specifically and is `resolve-cross-file-edges.ts`'s only
  consumer (Phase 9's own port-widening bullet reaffirms this explicitly); this phase's BFS
  reach-walk over `entities`/`links` is a different, indexing-owned concern with a different
  consumer (`build-entity-reach-index.ts`, not `resolve-cross-file-edges.ts`) and no relationship to
  code parsing at all, so dispatching it through that port would both violate its documented
  single-consumer invariant and misuse a code-parsing-scoped contract for an unrelated purpose — the
  "one shared facade/interface accumulating methods for unrelated consumers instead of each consumer
  depending on its own narrow port" red flag `docs/rules/architecture.md`'s own Red-flags list names
  directly. Instead, this phase declares its own new, narrow domain port next to it in the same
  file — `GraphWalkWorkerRunner`, with a single method `computeReach(containerId: string, entityIds:
  string[], links: {fromEntityId: string; toEntityId: string; rel: string; sensitivityRank: number;
  effectiveFrom: string | null; effectiveUntil: string | null; recurrence: unknown}[], maxDepth:
  number, maxRowsPerEntity: number, timeoutMicros: number): Promise<EntityReachRow[]>` — documented,
  via its own header comment, as `build-entity-reach-index.ts`'s only consumer, mirroring
  `CodeAnalysisWorkerRunner`'s own header-comment convention for its own sole consumer, so each port
  keeps exactly one real, narrow relationship rather than one growing to cover both. Its one real
  implementation, `packages/indexing/src/adapters/code-analysis/graph-walk-worker-runner.ts` (same
  directory as `code-analysis-worker-runner.ts` — both are `indexing/`-owned worker-thread adapters,
  not code-analysis-domain code, so sharing a directory reflects shared ownership, not a merged
  port), is built on Phase 9's newly-extracted shared primitive (`packages/worker-runner`'s
  `runOnBoundedWorker`) — the identical spawn/dispatch/watchdog/respawn mechanism
  `CodeAnalysisWorkerRunner`'s own adapter now also uses post-Phase-9-refactor, reused rather than a
  third, independently hand-copied implementation of the same worker-thread-plus-watchdog logic. A
  new `graph-walk-worker-runner.test.ts` mirrors `code-analysis-worker-runner.test.ts`'s own
  crash/never-responds watchdog coverage for this second real consumer of the shared primitive,
  rather than assuming Phase 9's coverage of the primitive itself generalizes untested to a second
  caller. Same composition-root nightly scheduling registration pattern as RAPTOR/community-detection/
  cross-file-resolution. **Main-thread/worker-thread payload shape, named explicitly (unlike this
  bullet's prose above, every other reuse of this mechanism in this plan names its own single-string
  message shape — the original parse worker's `{type: "parse", sourceID, content, language, path,
  repo, branch, timeoutMicros}` and Phase 9's `{type: "extract-manifest", manifestContent,
  manifestKind}` — and this bullet should too, not leave the reader to infer it):** a new
  `{type: "compute-reach", containerId, entityIds: string[], links: {fromEntityId: string;
  toEntityId: string; rel: string; sensitivityRank: number; effectiveFrom: string | null;
  effectiveUntil: string | null; recurrence: unknown}[], maxDepth: number, maxRowsPerEntity: number}`
  message, posted main → worker once per container, over `GraphWalkWorkerRunner`'s own worker-thread
  script (`packages/indexing/src/adapters/code-analysis/graph-walk-worker-thread.ts`, mirroring
  `code-analysis-worker-thread.ts`'s shape one-for-one but as its own separate script, since it is a
  different port's own worker, not a second message type bolted onto the parse worker), after the
  main thread has already fetched that container's `entities`/`links` rows from Postgres (the same
  "main thread owns all I/O, worker only computes" split `code-analysis-worker-thread.ts` already
  establishes for parsing) — `links`'
  per-edge shape mirrors `entity_reach`'s own per-hop JSONB array fields one-for-one (Phase 21's
  schema), so the worker's BFS walk and the eventual write path serialize the identical shape rather
  than translating between two. The worker walks this in-memory subgraph and posts back
  `{type: "result", reachRows: EntityReachRow[]}` on success or `{type: "error", message: string}`
  on an internal failure, mirroring the existing parse worker's own `{type: "result", sourceID,
  analysis}`/`{type: "error", ...}` reply pair exactly — no new reply shape invented for this call.
- **Per-entity reach-row cap (security-required, cf. `plan-code-ast-analysis.md` Phase 2's
  byte/line + node-count parse guard precedent):** the bounded graph walk is capped by both max
  depth (Phase 20/21's `depth` parameter) *and* an explicit, configurable max reach-row count per
  source entity (`INDEXING_REACH_MAX_ROWS_PER_ENTITY`, mirroring the existing
  `CODE_ANALYSIS_*`/`INDEXING_RESOLUTION_*` config-namespace convention, **loaded via the existing
  shared `parseOptionalPositiveInteger` helper (`apps/server/src/config/parse-number.ts`) — the
  same "a count/cap/window-size" family that helper's own doc comment already names
  (`RERANKING_MAX_CONCURRENT`, `SEARCH_RERANK_TOP_N`), not a re-implemented numeric-env-var parse
  and range check**) — a highly-connected
  entity that would otherwise produce a combinatorially large reach set has its walk aborted once
  the cap is hit, the partial result is **not** written (a capped/incomplete reach row is worse
  than none, since Phase 23's read path must be able to trust a present row is complete), and a
  distinct `reach-cap-exceeded` event is logged per entity per Phase 3's structured-log
  convention — mirroring `plan-code-ast-analysis.md` Phase 2's own `failureReason` field
  (`guard-size`/`guard-node-count`/`guard-timeout`) rather than one undifferentiated failure
  bucket. An entity that trips the cap simply has no `entity_reach` rows for this run; Phase 23's
  existing fallback-to-`traverse` path (which has no such cap, since JS-side filtering over
  `kb_graph` already bounds cost differently) already covers it — no separate remediation needed.

**Tests:** Unit (majority): the BFS/reach-computation logic against a fake in-memory
`entities`/`links` graph, including the same collision/isolation behaviors
`resolve-cross-file-edges.ts`'s own tests already establish. Integration (real Postgres, rule 7):
seed a real small graph with mixed sensitivities and at least one time-boxed relationship, run the
job, assert `entity_reach` materializes correctly; two-tenant isolation test. **Parity test
(acceptance-critical):** seed the identical graph into both the relational tables and `kb_graph`,
run both `AgeGraphStore.traverse` and the new `getReach` over the same representative
accessLevel/asOf/relFilter/depth combinations (a mixed-sensitivity path, an expired vs. active
temporal edge, a relFilter'd vs. unfiltered call), and assert byte-identical result sets — the
concrete proof precomputation didn't change the security/correctness contract. **Reach-cap guard
test (new, mirrors `plan-code-ast-analysis.md` Phase 2's own guard-test shape):** a fake
in-memory graph engineered to exceed the configured per-entity row cap asserts the walk aborts,
no partial `entity_reach` rows are written for that entity, and a `reach-cap-exceeded` event is
logged — plus a fixture just under the cap asserting normal completion, so the boundary itself is
tested, not just "some cap exists." **Mutation-path invalidation tests (new, deterministic,
pre-production — closes a real gap: this phase's own invalidation mechanism must be proven against
each of Phase 20's own enumerated mutation paths before it ships, not left to rely solely on Phase
23's probabilistic, 1-in-1,000-sampled production divergence check, which is a continuous
production *drift detector* for a mechanism already proven correct, not a substitute for proving
the mechanism works in the first place).** One integration test (real Postgres, rule 7) per
mutation path Phase 20's spec amendment enumerates — `ReconciliationSource.recordSupersession`,
`ReconciliationSource.narrowFactScope`, `ConflictAdmin.revertResolution`, a re-ingest that exercises
`fact_context`'s `ON CONFLICT UPDATE` path (and the equivalent `entities.metadata` merge via
`upsertEntityRow`), and `ReindexDocument` — each following the same shape: seed `entities`/`links`
plus an already-materialized `entity_reach` row computed from the pre-mutation graph, invoke the
real mutation path against real Postgres, then assert the outcome Phase 20's chosen mechanism
actually promises — for an invalidate-on-write hook, that the affected `entity_reach` row(s) are
invalidated/removed by the mutation's own hook itself, not merely by the next scheduled
materialization run happening to also fix it; for recompute-on-read gated by a freshness check,
that the freshness check correctly identifies the row as stale (`materialized_at` older than the
mutation's own `updated_at`) the next time it is consulted. A companion test proves the negative:
a mutation to an entity/link with no relationship to a given `entity_reach` row's own source entity
leaves that row's freshness state untouched — proving the invalidation is scoped to what actually
changed, not a blanket recompute-everything trigger that would happen to mask a scoping bug. These
five (plus the negative case) are the deterministic, pre-production proof that Phase 23's sampled
divergence check is watching a mechanism already known to work, not the first or only place this
plan verifies invalidation-on-mutation actually happens.

**Observability & rollback:** Per-tenant/per-container materialization run outcomes (entities
processed, reach rows written/invalidated, duration) logged via the same structured-log convention
as Phase 3's cross-file resolution logging; a distinct logged event for a run aborting past its
wall-clock cap. **Aggregate reach-cap-exceeded signal, not just per-entity log lines:** each
per-tenant/per-container run's own result also carries a `reachCapExceededCount` field (the count
of per-entity `reach-cap-exceeded` events logged during that run, the same aggregation shape Phase
18's `pendingFileCount`/`outOfScopeImportCount` split already establishes for a different guard) —
an operator comparing this count across successive runs can distinguish an occasional, expected
trip (a genuinely highly-connected entity, stable count near zero) from a chronic, growing one
(a systemic problem, e.g. the cap set too low for this deployment's real graph density), which
individual per-entity log lines alone don't surface without manual aggregation. Rollback: the
job's composition-root registration is independently removable
without touching Phase 21's schema/port — a stopped job means `entity_reach` rows age past
whatever freshness the read path (Phase 23) treats as valid, and reads degrade to live `traverse`
per this plan's own fallback design, never a stale-but-served answer.

**Acceptance:** The parity test passes across every representative case above; a full
materialization run completes for this deployment's own real corpus scale within the same
nightly-cycle budget already targeted by `spec-code-ast-analysis.md`'s Performance NFR for
cross-file resolution (exact numbers left to Workstream G's scale validation); the per-entity
reach-row cap demonstrably aborts and skips (never writes a partial row for) an engineered
over-cap entity, proven by the reach-cap guard test above; each of Phase 20's enumerated mutation
paths (`recordSupersession`, `narrowFactScope`, `revertResolution`, the `fact_context`/
`entities.metadata` `ON CONFLICT UPDATE` paths, `ReindexDocument`) demonstrably triggers correct
invalidation against real Postgres, proven by the mutation-path invalidation tests above — this bar
is met before Phase 23 ships, independent of whatever Phase 23's own sampled production signal
later observes.

## Phase 23 — Wire the reach index into `GetRelated`'s depth>1 read path (Workstream F, part 4)

**Why next:** Turns the precomputed index into the roadmap's promised "lookup instead of live
traversal" — sequenced last in this workstream since it ships the precomputed index to a real
query path, which must follow, not precede, the freshness design (Phase 20), the
correctness-proven storage/read path (Phase 21), and a real, parity-tested materialization job
(Phase 22).

- **A dedicated runtime kill switch for this phase specifically — `INDEXING_REACH_INDEX_ENABLED`
  (own config namespace, architecture rule 13; defaults to `true` once this phase ships, **loaded
  via the existing shared `enabledUnlessLiterallyFalse` helper (`apps/server/src/config/
  parse-boolean.ts`) — the identical "default ON, disabled only by the literal string `"false"`"
  convention `search.config.ts`/`reconciliation.config.ts` already use, not a re-implemented
  boolean-env-var parse**) — gating
  only whether `GetRelated`'s depth>1 arm ever attempts `graphStore.getReach` at all.** This is a
  deliberate, narrow exception to this plan's own "no global kill switch" stance (Compatibility &
  rollout, below) — that stance's stated rationale (every workstream is additive, so reverting a
  composition-root registration and redeploying cleanly undoes it, with no already-live data at
  risk) is correct for Workstreams C/D/E and for Phase 21/22's own schema/materialization work, but
  does not cover what this phase specifically does: it is the one place in this entire plan that
  wires a precomputed answer into a **live, already-shipped query path** (`GetRelated`, an existing
  public capability every tenant already depends on) rather than only adding new, independently-
  removable jobs/tables/adapters. The Security review names "Reach-index staleness" as this plan's
  second-highest-severity risk, explicitly "not pre-closed by this document" — if that risk
  materializes in production (a `getReach` row serving a stale sensitivity/temporal answer
  `traverse` would have correctly blocked), a revert-and-redeploy cycle is not the fastest available
  mitigation, and for a live security-relevant read path, speed of mitigation matters in a way it
  doesn't for an additive background job. This repo already has exactly this shape of precedent —
  `INDEXING_RECURRING_WINDOWS` (`spec-indexing.md`/`spec-fact-context.md`'s `plan-context-
  intelligence.md` amendment) is a kill switch scoped to a live query-time behavior change for
  the identical reason: a query-serving code path, not a data-rewrite one, needs a fast,
  no-code-change disable lever precisely because a bug there can affect what a live caller is
  served right now, not just what a background job computes next cycle. `INDEXING_REACH_INDEX_ENABLED`
  follows that exact precedent, scoped as narrowly as it: OFF means `GetRelated`'s depth>1 arm
  always calls `graphStore.traverse` directly, structurally identical to this phase never having
  shipped (the same proven-safe path every tenant already runs today) — `getReach` is never
  invoked once the flag has taken effect, so a live-detected divergence/leak is mitigated by a
  plain process restart (see this phase's own Observability & rollback subsection for exactly why
  a restart, not a live config reload, is what "the flag flips" actually requires in this
  codebase), never a code change, image rebuild, or full redeploy. This does not reopen or
  contradict the Compatibility & rollout
  bullet below for every other workstream in this plan — it narrows that bullet's own scope to
  exclude the one phase whose risk shape it was never actually reasoning about.
- `pg-index-query.ts`'s `GetRelated` depth>1 arm (the one confirmed real caller of
  `GraphStore.traverse`'s depth>1 arm) tries `graphStore.getReach` first and falls back to
  `graphStore.traverse` when no fresh row exists for the requested entity/depth/filter
  combination, per Phase 20's staleness signal (**only when `INDEXING_REACH_INDEX_ENABLED` is
  on** — see the dedicated kill switch above). **`getReach` itself is wrapped in a try/catch (no
  new error/timeout handling primitive needed beyond what already exists)**: any error from the
  `getReach` call — a query failure, or exceeding a call-scoped budget via `packages/timeouts`'
  `withTimeout` (a legitimate use here, unlike Phase 22's own per-container walk: `getReach` is a
  single outbound async Postgres query, the same shape `accounts/`'s `SsoProvider` call sites
  already bound with `withTimeout`, not a synchronous CPU-bound traversal needing worker-thread
  preemption) — is treated exactly like "no fresh row"
  and falls back to `traverse`, never propagated to the caller; a distinct logged
  `reach-index-error-fallback` event (separate from the normal staleness-driven fallback) records
  when this happens, so a chronically-erroring reach index is distinguishable from one that's
  simply cold/stale.
- **A logged fallback-rate signal, given a concrete name/field-list/aggregation mechanism rather
  than left as unspecified prose (a real gap otherwise — every other logged event in this plan
  states its own name, fields, and, where it recurs, how it's aggregated):** the single most useful
  observability signal for judging whether the feature is working, mirroring
  `spec-code-ast-analysis.md`'s own "resolution-rate is the single most useful signal" framing.
  Logging every individual `GetRelated` depth>1 call would be too high-volume to be useful on this
  deployment's real query traffic, so this is an **aggregate**, not a per-call, event — the same
  choice Phase 22's `reachCapExceededCount`/Phase 18's `pendingFileCount`/`outOfScopeImportCount`
  already make for a recurring signal over a live/batch path. A lightweight in-process counter
  (four buckets: precomputed-hit, fallback-stale, fallback-missing, fallback-error — the same three
  fallback reasons this phase's own dispatch logic and `reach-index-error-fallback` event already
  distinguish) increments on every depth>1 call's outcome and is flushed on a fixed interval timer
  registered at the composition root (mirroring `resolution-scheduler.ts`'s own `intervalMs`-tick
  registration shape for a different recurring job), resetting the counters each flush. The flush
  logs a `reach-index-fallback-rate` event with fields `windowMinutes`, `hitCount`,
  `fallbackStaleCount`, `fallbackMissingCount`, `fallbackErrorCount`, `totalCount`, and
  `fallbackRatePercent` (`(totalCount - hitCount) / totalCount`, or `0` when `totalCount` is `0`) —
  a window with zero calls is skipped entirely (nothing to report) rather than logging a
  divide-by-zero placeholder. The flush interval is configurable via
  `INDEXING_REACH_FALLBACK_RATE_LOG_INTERVAL_MINUTES` (own namespace, architecture rule 13,
  default 15, loaded via the existing shared `parseOptionalPositiveInteger` helper per this plan's
  own established convention above). **Severity and alerting threshold, closing the rest of this
  gap:** the event logs at `info` severity by default, escalating to `warn` when
  `fallbackRatePercent` exceeds a configurable
  `INDEXING_REACH_FALLBACK_RATE_WARN_THRESHOLD_PERCENT` (own namespace, default `50`, same loader)
  for that window — a fallback rate above half of real queries means the precomputed index is not
  achieving the roadmap's own "lookup instead of live traversal" goal for most of this
  deployment's real traffic even though `traverse`'s fallback keeps every answer correct, which is
  exactly the operationally-actionable, "is the feature working" signal this bullet's own opening
  sentence names, not merely a passive count an operator has to remember to go look at.
- **Ongoing production correctness signal (beyond Phase 22's one-time build-time parity test):** a
  small, fixed sampling rate — a new `INDEXING_REACH_DIVERGENCE_SAMPLE_RATE` config value (own
  namespace, architecture rule 13, **corrected here to carry the plan's own `INDEXING_` prefix
  convention every other Workstream F config value above uses** — `INDEXING_REACH_MAX_ROWS_PER_ENTITY`,
  `INDEXING_REACH_INDEX_ENABLED` — rather than the bare `REACH_INDEX_` the original draft
  used), defaulting to **1-in-1,000 `getReach` hits (0.001)**, negligible
  added cost at this deployment's real query volume, **loaded via the existing shared
  `parseOptionalNumber` helper (`apps/server/src/config/parse-number.ts`) for the raw numeric
  parse, with this value's own additional clamp-to-floor logic layered on top of that shared
  parse (a plain fraction, not a positive-integer count, so `parseOptionalPositiveInteger` doesn't
  fit; `parseOptionalNumber` already gives the same "blank env var falls through to the caller's
  `?? DEFAULT`, a non-numeric value fails fast at load time" behavior every other numeric config
  value in this plan reuses)**, with a **hard-enforced minimum floor of
  1-in-100,000 (0.00001)** — a configured value below the floor is clamped up to it at load time,
  the same "never silently accept zero" posture `spec-code-ast-analysis.md`'s existing
  `*_ENABLED`-style guards use. The rate is deliberately **not** configurable down to exactly 0:
  a rate of 0 would silently disable this plan's only continuous, post-Phase-20-mechanism
  production drift signal (Security review, "Reach-index staleness") without ever removing the
  code that claims to provide it — an operator wanting to disable this signal entirely does so by
  removing the sampling call at the composition root, a visible code change, not a config value
  that quietly neuters it. Every sampled call also runs the equivalent `traverse` call in the
  background — **fire-and-forget from the request path, but never fire-and-forget with respect to
  its own promise: the comparison runs inside its own `try`/`catch` (or an attached `.catch(...)`),
  so a `traverse` failure during the sampled comparison itself (a transient DB error, a timeout) is
  caught and logged under a distinct `reach-index-divergence-check-failed` event, never left as an
  unhandled promise rejection** — this is a background correctness check, not part of the request's
  own error-handling path (the primary `getReach`-vs-`traverse` fallback logic above already has its
  own try/catch), and an unhandled rejection here would risk crashing the process under load
  precisely when the sampled check fires most often (high query volume). On a successful comparison,
  it logs a `reach-index-divergence` event if the two disagree — **the event payload carries only
  structural/identifying fields (tenant ID, entity ID, depth, relFilter, accessLevel, result-set
  sizes/counts, and which IDs are present in one result but not the other), never the actual node/
  entity content (names, paths, or any other field sourced from `entities`/`links` row content)** —
  since this deployment's own structured-log stream is not subject to the same per-row
  sensitivity/RLS access controls as the database itself, and a divergence log is exactly the kind
  of artifact that could otherwise leak a restricted entity's identity into a less-access-controlled
  channel. Neither call ever blocks or alters the response actually returned to the caller (the
  `getReach` result still wins on a sampled call, exactly as on any other call). This turns Phase
  22's parity test from a one-time build-time guarantee into an ongoing, low-cost production signal
  that the precomputed index hasn't silently drifted from `traverse`'s ground truth after real
  mutations start flowing through Phase 20's chosen invalidation mechanism. **Known limitation,
  stated rather than left implicit: this signal's detection probability scales with query
  frequency, not with entity sensitivity.** Sampling a fixed fraction of real `getReach` hits means
  a highly-sensitive entity that happens to be queried rarely is proportionally far less likely to
  ever be selected by this check than a low-sensitivity, high-traffic one — the inverse of where
  detection coverage matters most for a security-relevant drift signal. A rarely-queried restricted
  entity whose `entity_reach` row has gone stale could therefore go unnoticed by this check
  indefinitely, leaving Phase 22's one-time mutation-path invalidation tests and Phase 20's chosen
  mechanism itself as the only defense for that entity, with no continuous production check
  standing behind it the way there effectively is for a frequently-queried one. **This is relevant
  input for whoever finalizes Phase 20's own decision (open question 6, above), not a reason to
  change this phase's own design:** neither invalidate-on-write nor recompute-on-read-with-
  freshness-check's own *correctness* depends on this sampling — both act unconditionally, at
  write time or read time respectively, never probabilistically — so this bias does not favor one
  candidate mechanism over the other. It should instead inform how much residual confidence Phase
  20's decision memo places in "the sampled signal will catch a regression" as a stated mitigation,
  rather than treating this check as uniformly-effective coverage across the whole entity
  population. Not addressed here by weighting the sample rate toward sensitive entities: doing so
  would require looking up an entity's sensitivity before deciding whether to sample it, exactly the
  extra hot-path lookup this fire-and-forget design exists to avoid — left as a named, accepted
  limitation for a future phase to revisit if operational experience shows it matters in practice,
  not silently assumed away. **Scope note:** the roadmap's Workstream F text doesn't literally ask for
  this ongoing sampled divergence check — it's a deliberate, minor addition beyond Phase 22's
  one-time build-time parity test, justified because real mutations flowing through Phase 20's
  invalidation paths in production could drift after that one-time proof in a way nothing else here
  would catch, and the added cost is bounded by the low, configurable sampling rate; not a broader
  pattern of scope creep elsewhere in this phase. **Not a third redundant safety net on top of
  Phase 20/22 — three different layers, each catching what the others structurally cannot:** Phase
  20 is a design-time decision about *which* invalidation mechanism to build (prevention, decided
  once, before any code ships); Phase 22's parity test is a one-time, build-time proof that the
  materialization job's initial output matches `traverse` (correctness at the moment of writing);
  this sampling check is the only one of the three that runs continuously, in production, after
  real mutations flow through Phase 20's chosen mechanism over time — the one layer that can catch
  Phase 20's chosen mechanism itself having a bug that only manifests after real write traffic,
  which neither a one-time design decision nor a one-time build-time test can. **Decision: keep.**
  This is this plan's largest voluntary scope addition (a new config namespace, a hard-enforced
  clamp floor, and a background comparison call on a sampled fraction of production traffic), so the
  bar for keeping it is higher than Phase 17's small pure-function addition above — but the Security
  review names "Reach-index staleness" as this plan's *second-highest-severity risk*, explicitly
  "not pre-closed by this document," and Phase 20's decision plus Phase 22's parity test are both
  one-time (a design choice and a build-time proof respectively) — neither one can catch Phase 20's
  chosen mechanism regressing after real mutation traffic starts flowing through it in production,
  which is exactly the gap a permanently-open, high-severity, roadmap-named risk needs covered, not
  a one-time proof deemed sufficient. The added cost is bounded and floor-clamped (never below
  1-in-100,000 hits) specifically so it can't be configured away to zero cost either. Given a
  named, still-open, second-highest-severity risk with no other continuous detector anywhere else
  in this plan, keeping this addition is justified over trimming it to Phase 22's one-time proof
  alone.

  **Weighed against Phase 15's own standalone, out-of-band cron pattern for a structurally similar
  problem, and rejected for this specific check — not adopted by default just because inline was
  written first.** Phase 15's `detect-cross-tenant-links.ts` shows this plan already has, and
  prefers elsewhere, a pattern for "verify a security-relevant invariant continues to hold in
  production" that adds zero permanent complexity to any request's hot path: a standalone script on
  its own OS-level schedule, entirely outside `apps/server`'s request-handling code. This phase
  could analogously ship a `detect-reach-index-divergence.ts`-style nightly script instead of, or
  in addition to, the inline sampled comparison above — and does not, for a reason specific to what
  each check is actually verifying, not a default preference for inline code: the cross-tenant-leak
  check's population is well-defined and cheap to enumerate exhaustively (every `links`/
  `entity_reach` row, a plain anti-join, independent of what traffic happens to be flowing) — an
  out-of-band script naturally covers 100% of the relevant rows without needing production query
  traffic at all. Reach-index divergence has no equivalent well-defined population to enumerate
  out-of-band: the property being checked is "does `getReach` agree with `traverse` for the exact
  entity/depth/relFilter/accessLevel combinations real callers actually request," and a synthetic
  nightly script would have to either invent its own sample of query shapes (risking a distribution
  that never exercises the shape-specific bug an inline sampler would catch simply by riding real
  traffic) or replay captured production query parameters — which would itself require persisting
  real per-request query arguments somewhere for the script to read later, a new data-retention
  surface this plan does not otherwise need and arguably a worse hot-path/complexity cost than the
  bounded, floor-clamped inline sampler it would replace. The inline approach's cost is also
  concretely smaller in kind than a new standalone script: no new script, no new DB role, no new
  cron entry, no new Ansible deliverable — a config value, a conditional branch, and a
  fire-and-forget background call, all removable by deleting the one call site (Rollback, below).
  Given the two checks are answering genuinely different questions (exhaustive population integrity
  vs. real-traffic-shaped correctness), Phase 15's pattern is not the automatically-transferable
  precedent the finding this paragraph responds to might otherwise suggest — but a future
  out-of-band divergence script remains a legitimate complementary addition, not foreclosed by this
  decision, if operational experience later shows the sampled inline signal misses cases a
  broader offline sweep would catch; this plan does not build one now because nothing above
  establishes a concrete population for it to enumerate.

**Tests:** Unit: the dispatch logic (getReach-when-fresh, traverse-when-not, and
getReach-throws-or-times-out-falls-back-to-traverse with a distinct `reach-index-error-fallback`
log) with both ports faked; the sampling divergence check's own logic (samples at the configured
rate, logs `reach-index-divergence` on a deliberately mismatched fake pair, never on a matching
pair, never alters the returned result either way). **A further unit test asserts the logged
`reach-index-divergence` payload's exact field set** — given a fake mismatched pair whose entities
carry real `name`/`metadata` content, the logged event object contains only the structural fields
named above and none of the fake entities' `name`/`metadata` values, proving the content-exclusion
rule is enforced in code, not just described. **A further unit test proves the background
`traverse` comparison's own rejection is caught, not left unhandled:** a fake `traverse` that
rejects during a sampled call asserts (a) the caller's own result is still the unaffected `getReach`
value, (b) a distinct `reach-index-divergence-check-failed` event is logged, and (c) no unhandled
promise rejection is observed (e.g. asserted via the test runner's own unhandled-rejection listener,
mirroring how this codebase already tests other fire-and-forget paths, if such a precedent exists,
or a direct `await`/`Promise.allSettled` assertion on the background call otherwise). A further unit
test asserts the config loader clamps a configured rate below the `1-in-100,000` floor up to the
floor, and clamps a configured rate of exactly `0` up to the floor too — proving the "never silently
disable this signal via
config" guarantee above is enforced in code. **A further unit test proves the kill switch actually
short-circuits, not merely exists:** with `INDEXING_REACH_INDEX_ENABLED` off, `GetRelated`'s
depth>1 arm calls a faked `graphStore.traverse` and asserts zero calls to `graphStore.getReach` —
proving the flag genuinely prevents the call rather than only suppressing its result. **A further
unit test proves the fallback-rate aggregate counter and its severity escalation (new — closes the
gap the fallback-rate signal's own deliverable above names):** a fixture sequence of call outcomes
fed into the counter, then flushed, asserts the resulting `reach-index-fallback-rate` event's field
values (`hitCount`/`fallbackStaleCount`/`fallbackMissingCount`/`fallbackErrorCount`/`totalCount`/
`fallbackRatePercent`) match the fed sequence exactly, and that the counters reset after each flush
(a second flush with no further calls in between is skipped, not logged with zeroed fields); a
fixture whose `fallbackRatePercent` is at/under the configured warn threshold logs at `info`, and
one over it logs the same event at `warn` — proving the escalation is enforced in code at the
boundary, not merely described in prose. Integration
(real Postgres+AGE): an end-to-end `GetRelated` call at depth>1 produces identical results whether
the reach index has a fresh row or not — extends `GetRelated`'s existing integration coverage
rather than adding a new E2E test; a further integration case with `INDEXING_REACH_INDEX_ENABLED`
off confirms `GetRelated` still returns correct results (via `traverse` alone) even with fresh
`entity_reach` rows present, proving the switch's off-state is a true bypass, not merely untested.

**Observability & rollback:** The `reach-index-fallback-rate` aggregate log (per-window
hit/fallback-stale/fallback-missing/fallback-error counts and rate, `info` severity by default,
escalating to `warn` past the configured threshold — see the deliverable above for the full field
list and config knobs) and the sampled `reach-index-divergence` signal above. **The `INDEXING_REACH_INDEX_ENABLED` kill switch is
this phase's fast, no-rebuild mitigation lever** (Compatibility & rollout, below, explains why this
phase alone gets one) — **corrected here: this plan's config loaders read `process.env` exactly
once, at composition-root startup (`main.ts`'s `loadCodeAnalysisConfig()`/`loadIndexingConfig()`-
style calls, verified against the real code, not assumed), never on a live/per-request basis, so
"the next config read" is not a thing that happens automatically while the process keeps running —
flipping the env var takes effect only once `apps/server` is actually restarted.** That restart is
still the fast lever this bullet means to describe, just named accurately: it is a plain process/
container restart (e.g. `docker compose restart` against the running `apps/server` container, or
whatever this deployment's own process supervisor equivalent is) picking up the new Doppler-sourced
env value on the next startup — no new code change, no image rebuild, no PR/review cycle, and no
data migration, which is what actually distinguishes it from "revert this phase's code and
redeploy." Once that restart has happened, `getReach` is never called again and every depth>1
`GetRelated` call degrades to `traverse` — the same behavior as reverting this phase's code
entirely, but reachable in the time it takes to restart one process rather than a
commit-revert-and-redeploy cycle. Separately, code-level rollback: reverting this
phase alone (removing the `getReach` call, restoring `traverse`-only) is a pure code revert with no
data consequence — `entity_reach` rows already computed by Phase 22 are simply unread again.

**Acceptance:** `GetRelated` at depth>1 returns identical, correctly-filtered results whether or
not the reach index has a fresh row for a given query (proven by the parity test); a `getReach`
failure/timeout degrades to `traverse` rather than propagating an error to the caller (directly
tested); the fallback-rate log and the sampled divergence signal are both present and observable;
`INDEXING_REACH_INDEX_ENABLED=false` demonstrably bypasses `getReach` entirely while `GetRelated`
continues to return correct results via `traverse` alone (directly tested, unit and integration).

## Phase 24 — Benchmark repo selection + disposable harness (Workstream G, part 2)

**Why next:** Runs in parallel with whichever of B–F is in flight once Workstream A is done, per
the roadmap's Sequencing section — it neither blocks nor is blocked by them. Placed here in the
sequence as the point it becomes actionable (once Phase 3's timing instrumentation exists);
implementers may run Phases 24-27 concurrently with the Workstream B–F phases above rather than
waiting for them to finish.

- Select a public repository meeting stated criteria: file count in gortex's own cited range
  (~70,333 files), a realistic mix of Tier 1/Tier 2 languages, publicly cloneable without an auth
  token.
- A standalone benchmark harness script (same "standalone, never wired into any composition root"
  shape as `architecture.md`'s documented rule-11 exception scripts) that clones the repo via
  `git-cli.ts`, drives it through `code-connector.ts`'s real full-sync path against a scratch
  `apps/server` instance, and points `POSTGRES_DB` at a new dedicated benchmark database
  (mirroring `docker/postgres-initdb/002-test-database.sql`'s pattern) — the script refuses to run
  if `POSTGRES_DB` resolves to the real dogfood or shared `knowhow_test` databases. **Reuse, not a
  hand-copy:** extract `tools/assert-safe-test-postgres.ts`'s forbidden-name check into a small
  exported, parameterized function (e.g. `assertSafeDatabase(databaseName: string | undefined,
  forbiddenNames: string[]): void`), keep its existing vitest `setup()` export as a thin wrapper
  calling it with `["knowhow"]` (zero behavior change for the existing integration/mutation
  configs), and have the benchmark harness import and call the same function with
  `["knowhow", "knowhow_test"]` — one implementation of the fail-loud check, not two independently
  maintained copies that can drift apart, the exact class of bug this repo's own
  `lazy-load`/`framing`/`cursor-codec` non-module extractions were created to close.
  **Harness-specific tightening, closing the one gap the extraction otherwise carries forward
  unchanged (Tests, below, explains why the gap exists at all in `assertSafeDatabase` itself):**
  `assertSafeDatabase` only ever fires on an exact match against `forbiddenNames`, so an `undefined`
  `POSTGRES_DB` — never itself a member of that list — passes through unrejected, exactly like
  `assert-safe-test-postgres.ts` does today. That was harmless for the existing vitest
  `setup()` caller, since `just test-integration`/CI always set `POSTGRES_DB` explicitly and an
  unset value there would fail some other, earlier way (a missing test database connection). This
  harness is different: per this plan's own framing ("standalone... never wired into any
  composition root"), it is the caller of `assertSafeDatabase` most likely to be invoked ad hoc, by
  hand, off a developer's shell — exactly the invocation shape where `POSTGRES_DB` being simply
  unset (not merely wrong) is a realistic mistake, and one `assertSafeDatabase` alone does not
  catch. The harness therefore does not treat `assertSafeDatabase` as its only guard: before calling
  it, the harness's own entry point first asserts `process.env.POSTGRES_DB` is a defined, non-empty
  string, throwing a distinct, fail-loud error naming the missing variable if not — a small,
  harness-local check (two lines, mirroring the same fail-fast shape `tools/migrate-oidc-to-tier1-
  sso.ts`'s own private `requireEnv` helper already uses for its required env vars, not a new shared
  export, since this is the only caller with this precondition and a plain function is the correct,
  ceremony-free answer per `docs/rules/architecture.md`'s own "skip ceremony for... single-use glue
  code" guidance). This is additive to the harness only — `assertSafeDatabase`'s own contract, and
  the vitest `setup()` wrapper's zero-behavior-change guarantee above, are both untouched.
- A written report template capturing per-file parse latency distribution (p50/p95/p99/max), file
  size/line-count distribution, guard-trigger counts, and full/incremental resolution durations
  (from Phase 3's logging).
- A pure, injectable percentile-computation helper (e.g. `computePercentiles(durationsMs: number[]):
  {p50: number; p95: number; p99: number; max: number}` in a small module alongside the harness,
  not inline in the report-writing script) that the report template's p50/p95/p99/max figures are
  computed through, rather than each of Phases 25-27 hand-rolling its own percentile arithmetic
  inline. This is new logic, not glue — and per Phase 27's own use of these exact figures to
  permanently amend `spec-code-ast-analysis.md`'s NFR sections and, potentially, config defaults,
  a wrong percentile calculation here would silently corrupt a value this plan ships as ground
  truth, not just a debugging aid.

**Tests:** **Correcting this plan's own earlier mischaracterization of the rule-11 exception-script
precedent — those scripts, mostly, do NOT skip the unit-test pyramid, though the precedent isn't
uniform across all four.** Three of the four documented rule-11 exception scripts in this repo
(`migrate-oidc-to-tier1-sso.ts`, `cutover-tier1-sso.ts`, `contract-step-gate.ts`) ship both a
`.test.ts` (unit-testing their pure decision logic) and an `.integration.test.ts` (proving the real
Postgres wiring); the fourth, `rollback-orphan-tenant-check.ts`, ships only a `.test.ts` (its own
pure `isOrphanedTenant` decision function, unit-tested) with no companion `.integration.test.ts`
today — a real, pre-existing gap in that one script from a different plan (`plan-knowhow-
phase-3.md`), not a claim this plan makes about it, and not this plan's own gap to close (out of
this plan's scope — flagged here only so the precedent this phase cites is stated accurately, not
so this phase silently inherits or excuses it). "Standalone, never wired into a composition root"
describes where a script lives and how it's invoked, not a license to skip the pyramid on the logic
it contains — the real precedent, followed by 3 of 4 existing scripts, is what this phase's own new
scripts must match. This phase's own audit/deletion scripts (Phase 15) and telemetry script
(Phase 6) already follow that real (majority) precedent correctly (pure decision function
unit-tested, real-Postgres integration test) — it is only this phase's own Tests text that
previously mischaracterized the precedent as uniform across all four cited scripts, corrected here.
Applying the real precedent to this phase's own two pieces of new logic: **`assertSafeDatabase`**
(extracted for the first time in this phase, not merely reused — rule-testing rule 1 applies to it
directly) is unit-tested directly: throws for each of `["knowhow", "knowhow_test"]`; does not throw
for an allowed name (e.g. a scratch benchmark database name); does **not** throw for `undefined`
(preserving `assert-safe-test-postgres.ts`'s existing behavior exactly — the guard only fires on an
exact match against a name in `forbiddenNames`, and `undefined` is never itself a member of that
list, so an unset `POSTGRES_DB` passes through `assertSafeDatabase` itself unchecked, both before
and after the extraction — this is deliberately left as `assertSafeDatabase`'s own zero-behavior-
change contract, not silently widened); a further test asserts the existing `setup()` wrapper still
calls the extracted function with exactly `["knowhow"]` — proving the extraction is zero-behavior-
change for the existing integration/mutation configs, not just an assertion in this plan's prose.
**A further, harness-specific test (new, not covered by `assertSafeDatabase`'s own suite above)
proves the gap just described does not reach the harness's actual ad hoc invocation path**: the
harness's own entry-point function, invoked with `POSTGRES_DB` unset/empty, throws its own
distinct, named error identifying the missing variable *before* `assertSafeDatabase` is ever called
— asserted via a spy/mock on `assertSafeDatabase` recording zero calls in that case — and, given
`POSTGRES_DB` set to an allowed scratch name, the harness's precondition passes silently and
`assertSafeDatabase` is called exactly once with that value, proving the two checks compose
correctly rather than one silently masking the other.
**`computePercentiles`** (new pure logic, feeding permanent spec/config values in Phase 27 per its
own deliverable text above) is unit-tested against fixture duration arrays with known expected
percentiles: an evenly-spaced 100-element array (p50/p95/p99 match the textbook nearest-rank
values by hand-computed expectation, not a re-derivation of the function under test); a
single-element array (every percentile equals that one value); an empty array (a defined,
documented behavior — e.g. throws, or returns all-zero — rather than an unspecified `NaN`/crash,
directly asserted). The harness's own clone/sync/ingest orchestration — the actual "standalone
operator glue" the rule-11 precedent's non-pyramid framing does correctly apply to (it has no pure
decision logic of its own, only I/O sequencing) — gets one smoke run against a small (2-3 file)
fixture repo before pointing it at the real large repo, proving the harness's database-safety
refusal and ingest wiring work end-to-end at trivial scale first, same as before.

**Observability & rollback:** The harness's database-safety check must fail loud (throw,
non-zero exit), mirroring `tools/assert-safe-test-postgres.ts`'s own posture. Rollback is not
running the script again / tearing down the scratch database.

**Acceptance:** The harness runs end-to-end against the fixture repo, refuses to start when
pointed at `POSTGRES_DB=knowhow` or `POSTGRES_DB=knowhow_test`, **and also refuses to start when
`POSTGRES_DB` is unset or empty** (the harness's own precondition, directly tested above — closing
the one gap `assertSafeDatabase` alone would leave open for this specific, ad hoc-invoked caller),
and successfully ingests the fixture repo into a freshly created scratch database;
`computePercentiles` returns the correct, directly-tested percentile values for every fixture above
before Phase 25 is trusted to run it against real data.

## Phase 25 — Run the ingest-scale benchmark: AST parsing + chunking (Workstream G, part 3)

**Why next:** Produces the Performance NFR's missing p95 number and validates the size/line
guard against a real large-repo file-size distribution. Must run before Phase 26 (resolution
needs an already-ingested corpus).

- A completed full ingest run of the selected repo through the harness, with Phase 3's per-file
  duration logging enabled.
- The benchmark report filled in with real per-file parse latency percentiles, the real file
  size/line-count distribution, and counts of how often the byte/line pre-check vs. the
  node-count guard vs. the parse timeout each triggered.

**Tests:** N/A — measurement activity, not a code change (same posture as
`plan-code-ast-analysis.md`'s documentation-only phases). The "test" is the report containing
real, non-fabricated numbers from a real run.

**Observability & rollback:** Runs only against the disposable benchmark environment (Phase 24)
— nothing production/dogfood is touched. If the run needs aborting, the scratch database/
container is simply discarded.

**Acceptance:** The report contains a measured p95 (and p50/p99/max) per-file parse latency
figure and a real file-size/line-count histogram, both from a real run.

## Phase 26 — Run the cross-file resolution benchmark: full + incremental (Workstream G, part 4)

**Why next:** Depends on Phase 25's completed ingest. Runs after ingest to also measure the
cursor's incremental-skip behavior on a realistic second run (a small follow-up change, then a
second pass) — the concrete, testable half of the incremental-invalidation question, measuring it
per Workstream E's own existing (post-Phase 18) mechanism, not redesigning it.

- A completed full cross-file resolution run (Tier 1 languages) against the benchmarked repo's
  container, using Phase 3's `onContainerSuccess` logging to capture wall-clock duration and the
  full `ResolveCrossFileEdgesResult`.
- A second, incremental resolution run after a small synthetic change to a handful of files,
  capturing `filesSkippedByCursor` vs `filesParsed` to quantify how much the cursor mechanism
  actually saves at this scale.
- The benchmark report updated with full-run duration vs. the current 2-hour cap, incremental-run
  duration and skip ratio, and an explicit note on whether the single-worker-thread design was
  observed to be the bottleneck (without redesigning it).

**Tests:** N/A — measurement activity, same posture as Phase 25. Any code defect surfaced (as
opposed to a scale finding) gets its own unit/integration test fix in the module that owns it,
per normal pyramid rules.

**Observability & rollback:** Same disposable-environment posture as Phase 25. If the run exceeds
the current 2-hour container timeout, `onContainerTimeout` already handles that gracefully — a
valid, reportable data point, not a failure requiring intervention.

**Acceptance:** The report contains a real full-run duration figure and a real incremental-run
skip ratio for the resolution job against the benchmarked repo's container, both from real runs.

## Phase 27 — Feed measured numbers back into the spec and config defaults (Workstream G, part 5)

**Why last (within G):** This is Workstream G's actual roadmap deliverable — it must come last
since it depends on Phases 25/26's real numbers. Sequenced at the end of the overall plan since it
also cross-references whichever of Phases 4-23 have landed by the time it runs.

- Amend `spec-code-ast-analysis.md`'s Performance, Reliability, and Scale NFR sections: replace
  each "assumption pending validation"/"proposed" threshold (200ms p95 parse, 2h container cap,
  1MB/20k-line guard) with the real measured number and a citation to the benchmark report,
  following the dated-amendment-note convention every other spec amendment in this repo uses.
- If the measured numbers indicate a current config default is meaningfully wrong, update the
  corresponding default constant in `apps/server/src/config/code-analysis.config.ts` /
  `indexing.config.ts` — a config-value change only, per architecture rule 13, never a change to
  guard logic itself.
- Update `docs/roadmap.md`'s Gap #6 row to reflect closure, cross-referencing Workstream A's
  earlier doc-hygiene pass.

**Tests:** Spec amendment: N/A, documentation only. Any config default-value change: a small unit
test asserting the config loader's default now equals the new benchmarked value, so a future
accidental revert is caught.

**Observability & rollback:** A config-default change rolls out the same way every other
`CODE_ANALYSIS_*`/`INDEXING_RESOLUTION_*` env var already does — gradually, per-environment, via
normal deploy, instantly revertible by restoring the old default or setting the env var explicitly
(Doppler config, no redeploy required). No rollback mechanism needed for the spec-only amendments.

**Acceptance:** `spec-code-ast-analysis.md`'s Performance/Reliability/Scale sections no longer
contain "assumption pending validation" for any of the three named thresholds, each replaced with
a real number and a citation to the benchmark report; `docs/roadmap.md`'s Gap #6 is marked closed.

---

## Security review

One pass across every new input/endpoint/permission/trust-boundary this plan as a whole
introduces, building on `plan-code-ast-analysis.md`'s already-established baseline (tree-sitter's
zero-code-execution-surface guarantee, `code-analysis/`'s zero-I/O leaf status) rather than
re-litigating it.

- **Cross-tenant leakage is this plan's single highest-severity risk, concentrated in Workstream
  D.** Widening a per-container query into a tenant-wide one is exactly the kind of change that
  has caused RLS gaps elsewhere in this codebase's history. Every new read Workstream D adds
  (Phase 14's design, Phase 15's implementation) must be tenant_id-parameterized + RLS'd exactly
  like `listCodeContainerFiles`/`listCodeContainers` (architecture rules 9/11), and Phase 15's
  integration tests must include an explicit two-tenant, same-package-name test proving no
  cross-tenant edge is ever created — this is new coverage; nothing today tests a tenant-wide read
  of this shape. The same discipline applies to Workstream F's `entity_reach` table (Phase 21):
  RLS'd identically to `entities`/`links`, with an explicit two-tenant integration test, per the
  same pattern `plan-code-ast-analysis.md`'s own security review required for
  `code_resolution_cursor`/`listCodeContainerFiles`. **Remediation path, not just prevention —
  redesigned as a per-tenant anti-join, not a single cross-tenant query:** since tests reducing
  risk to near-zero is not the same as zero, this plan commits to a standalone, read-only audit
  script (`knowhow/tools/detect-cross-tenant-links.ts`). A single query comparing `tenant_id`
  values across tenants in one shot is not achievable by a non-`BYPASSRLS` role under this
  codebase's own RLS discipline — every relevant table carries `FORCE ROW LEVEL SECURITY`, and a
  role without `BYPASSRLS` only ever sees the one tenant's rows its session is scoped to via `SET
  LOCAL app.tenant_id` (confirmed by `tools/rollback-orphan-tenant-check.ts`'s own "Access
  pattern" comment: "a role without BYPASSRLS sees zero rows without this scoping"). The script is
  therefore shaped exactly like that precedent and Phase 6's telemetry script, never like a single
  cross-tenant scan: it loops over the known tenant list (the same enumeration Phase 6's script
  already reads) and, for each tenant in its own `SET LOCAL app.tenant_id`-scoped transaction
  (dedicated non-superuser, non-`BYPASSRLS` role, `SELECT` only on `entities`/`links`/
  `entity_reach`), runs an **anti-join**: select that tenant's own `links`/`entity_reach` rows,
  `LEFT JOIN` each row's `from_entity_id`/`to_entity_id` against `entities`, and flag any row where
  the join comes back with no matching entity despite the referenced ID being non-null. Under RLS,
  a `links`/`entity_reach` row that belongs to this tenant but points at an entity ID owned by a
  *different* tenant produces exactly that shape — the entity exists, but this session's RLS
  scoping makes it invisible — so the anti-join detects the leak without the script's session ever
  comparing two tenants' `tenant_id` values in one query, needing `BYPASSRLS`, or seeing the other
  tenant's actual data. This mirrors `tools/rollback-orphan-tenant-check.ts`'s own established
  shape for detecting an RLS-invisible-but-real condition per tenant, reused rather than
  re-derived — concretely, not just by analogy: the per-tenant transaction scoping above is built
  by calling `tools/migrate-oidc-to-tier1-sso.ts`'s exported `withRoleScopedTenantTransaction(pool,
  role, tenantId, fn)` directly, supplying this script's own `Pool` (a new, this-script-owned
  env-var namespace, e.g. `CROSS_TENANT_AUDIT_PG_*`, per architecture rule 13) and its own new
  audit-role name — the same function `rollback-orphan-tenant-check.ts` already imports unmodified
  for its own two roles, not a re-derived `BEGIN`/`SET LOCAL ROLE`/`SET LOCAL app.tenant_id`
  sequence. Because `entities`/`links`/`entity_reach` are all owned by `indexing/` and this
  script bypasses `indexing/`'s own ports (`GraphStore`/`DocumentStore`) to read them directly, it
  is a rule-11 exception — but **not** the same shape as `architecture.md`'s documented OIDC/
  Tier-1-SSO scripts, since this script runs on a permanent recurring schedule rather than once.
  It is the first instance of `architecture.md`'s separate "Rule 11, standalone recurring read-only
  audit scripts" category (added by this plan, scoped tighter than the one-time category: strictly
  read-only, least-privilege, tenant-scoped RLS reads, and OS-level-cron-scheduled rather than
  wired into any composition root — see that category's own text for why an audit sharing the
  audited module's own port/code path would defeat the point of the check). The companion deletion
  script below, by contrast, IS explicitly invoked per use, never scheduled, and fits the existing
  one-time-script category exactly as-is. Phase 15 (the first phase capable of producing such a
  row, where this script is first sequenced) must add both — the audit script under the new
  recurring-audit category, the deletion script under the existing one-time category — to
  `architecture.md`'s "Documented exceptions" list using that section's existing citation
  convention, not just describe them in this plan. (Phase 6's telemetry script, by contrast, is
  **not** a rule-11 exception and must not be added to that list — see Phase 6's own deliverable
  text above.) **Recurring schedule, not two fixed build-out points, and not owned by any
  composition root:** rather than running only once at Phase 15 and once at Phase 21, the audit
  script runs on its own permanent nightly OS-level cron/systemd-timer schedule — the same
  "standalone script invoked by an OS-level scheduler, never registered inside `apps/server`'s own
  composition root" shape `infra/ansible/roles/backup/`'s nightly `pg_dump` cron already uses for a
  different standalone operational script, not a job sharing `resolution-scheduler.ts`'s own
  `intervalMs` tick or any other `indexing/`-owned composition-root registration (doing so would
  make it `indexing/`'s own job, contradicting the "never wired into any composition root" property
  the new exception category above depends on). The two schedules are chosen to run at a similar
  cadence to `spec-code-ast-analysis.md`'s own decided cross-file-resolution cadence for operational
  simplicity, not coupled in code — a real, ongoing scheduled job, not an ad hoc one-off, so a
  regression introduced after either build-out point is still caught. **This recurring-schedule
  guarantee is itself contingent on `infra/ansible`'s dogfood rollout having actually landed — see
  Phase 15's own "Named dependency on the dogfood Ansible rollout" bullet above for the concrete gap
  (`docs/ops/hosting.md`'s Rollout order step 2 is not yet applied, and `roles/backup` isn't yet
  extended to the `dogfood` group) and the required manual interim step; not restated in full here
  to avoid drifting two copies of the same caveat.** **Corrected citation for its "alerting":**
  this does NOT rest on `docs/ops/hosting.md`'s Decision 6 ("Managed-environment alerting") —
  that section is scoped explicitly to the now-dropped managed environment ("Scope: the managed
  environment only... For self-hosted-enterprise, alerting remains the customer's own operational
  responsibility") and its concrete mechanism (`tools/managed-alert-check.ts`,
  `infra/ansible/roles/alerting/`) is dropped along with it — it is not a general "structured log
  is the alerting hook" posture decided for dogfood or self-hosted deployments. What this plan
  actually relies on is `hosting.md`'s own more general, still-true statement of fact about the
  system as a whole (not scoped to the dropped environment): "This system has no
  alerting/paging infrastructure of its own today." Given that, and given `roles/backup`'s own
  dead-man's-switch pattern (the template this phase's healthcheck-ping mechanism already cites
  directly, below) is itself still scoped to `hosts: managed` and not yet extended to `dogfood`
  (the same Rollout-order gap restated above) — this plan does not inherit any decided
  dogfood-specific alerting mechanism from `hosting.md`. A non-zero flagged-row count for any
  tenant logs a distinct
  `cross-tenant-leak-detected` structured-log event at `error` severity (the same differentiation
  principle as this plan's other named failure events, e.g. `reach-cap-exceeded`), which is the
  concrete, actionable signal an operator's own log-based alerting (or manual review, for dogfood)
  reacts to — this plan does not invent a new paging mechanism where the rest of this deployment
  has none. **Started/clean-run heartbeat and per-tenant failure isolation (new — without this, a
  silent failure of this plan's own highest-severity-risk mitigation is indistinguishable from a
  clean run, undermining the recurring-schedule guarantee above):** mirroring
  `tools/rollback-orphan-tenant-check.ts`'s own `rollback_orphan_tenant_check_started`/
  `_clean`/per-tenant `_read_failed` logging exactly (that script's own `main()`/`checkTenant()`) —
  and, concretely, calling the exact same `logEvent`/`safeErrorMessage` functions
  `rollback-orphan-tenant-check.ts` imports from `tools/migrate-oidc-to-tier1-sso.ts`, not a
  parallel `console.log`/ad hoc error-formatting implementation —
  `detect-cross-tenant-links.ts` logs a `cross_tenant_leak_check_started` event (tenant count)
  before its per-tenant loop begins, and a `cross_tenant_leak_check_clean` event only once every
  tenant's anti-join query has both run successfully AND returned zero flagged rows. One tenant's
  query erroring (a transient connection error, an unexpected RLS/permission issue) is caught
  per-tenant, logged as a distinct `cross_tenant_leak_check_tenant_failed` event, and that tenant is
  treated as requiring manual attention — the same fail-loud, not-silently-skip posture
  `checkTenant`'s own catch clause uses (a failed read means "unknown," never "confirmed clean") —
  while the run continues checking every remaining tenant rather than aborting. Without this, a run
  that crashes partway through the tenant list, or one tenant's query silently erroring, would look
  identical in the logs to a genuine all-tenants-clean sweep — the exact false-confidence failure
  mode unacceptable for this plan's single highest-severity risk. **This heartbeat logging only
  covers a run that fires at all — a missing/misconfigured cron entry, a failed systemd-timer
  unit, or a down host leaves nothing to log, which is a distinct failure mode this heartbeat
  cannot catch by construction.** Phase 15's own deliverables (above) close that specific gap with
  a dead-man's-switch healthcheck ping, modeled directly on `infra/ansible/roles/backup/`'s
  existing nightly-`pg_dump` precedent (`backup.sh.j2`'s success-only ping) rather than left as a
  gap unique to this plan's single highest-severity risk. **Phase 21 must explicitly widen
  this script once `entity_reach` exists — not left
  implicit in this description:** Phase 21's own deliverables (below) include widening the audit
  role's `SELECT` grant and `detect-cross-tenant-links.ts`'s anti-join query to also cover
  `entity_reach`, plus a dedicated `entity_reach`-shaped planted-leak fixture in the audit script's
  own test suite — the role/query description above already reads as covering `entity_reach`, but
  that's the end state; Phase 21 is where it's built. This gives an actual detect-then-fix path if
  this plan's own highest-severity risk ever materializes despite the tests above, rather than
  leaving "no backfill/no cleanup" as the only stated policy for the one failure mode that policy
  doesn't cover. **Tests for the audit script itself (new — not covered by Phase 15's own resolver
  tests):** the anti-join decision logic is factored into a pure, injectable function (mirroring
  `rollback-orphan-tenant-check.ts`'s own `isOrphanedTenant` pure-function pattern) and unit-tested
  two ways — a planted-leak fixture (a `links`/`entity_reach` row whose referenced entity doesn't
  resolve within the fixture's own tenant-scoped entity set) is flagged, and an all-consistent
  fixture (every row's referenced entities resolve within the same tenant) produces zero flags,
  proving no false positives. A companion integration test (real Postgres, rule 7) seeds one
  genuine cross-tenant row directly via a privileged/migration connection (the only way to
  construct the fixture at all, since no normal tenant-scoped write path can create one) and
  confirms the tenant-scoped, non-`BYPASSRLS` audit role's anti-join query flags it despite never
  seeing the other tenant's actual row content. **A further unit test asserts the findings-file
  permission bits (new — closes a real gap: this file carries full cross-tenant row content, and
  nothing above proves the stated `0600` access-control posture is actually enforced in code rather
  than only described in prose):** write a findings file for a fixture flagged-row set to a temp
  path via the real write helper, then `fs.statSync` it and assert `mode & 0o777 === 0o600` exactly
  — proving owner-only permissions are set at write time, not left to the umask's own default.
  The findings-file retention prune (below) is a
  plain shell `find`/`-delete` line inside the already-scheduled wrapper script, not a bespoke
  TypeScript helper — mirroring `backup.sh.j2`'s own untested `rclone delete --min-age` retention
  line, it gets no dedicated unit test of its own for the same reason that line doesn't: there is no
  decision logic to prove correct beyond what a one-line shell command already states declaratively
  (see "Automated purge" below for why this phase deliberately does not build a testable
  pure-function version of it).
  **Companion deletion script — concrete scoping, not left ambiguous:** the explicitly-invoked
  deletion script uses a *separate* dedicated role granted `DELETE` on `links`/`entity_reach` only,
  plus `INSERT` (not `SELECT`) on the new `cross_tenant_link_backup` table (Phase 15's own migration,
  below) — no other grant — still non-superuser/non-`BYPASSRLS`, run inside the identical per-tenant
  `SET LOCAL app.tenant_id`-scoped transaction as the audit script — a session can only ever delete
  rows already proven, by that same session's RLS scoping, to belong to the tenant being processed,
  and can only ever back a row up into the one table it's allowed to write — that identical
  transaction scoping is, again, a direct call to `withRoleScopedTenantTransaction` (imported from
  `tools/migrate-oidc-to-tier1-sso.ts`, this deletion role's name supplied as its `role` argument),
  and every logged event below (the dry-run summary, `cross_tenant_link_backup_write_failed`) goes
  through that same file's `logEvent`/`safeErrorMessage` — no separate transaction or logging
  plumbing is written for this script. **Which role/connection performs the pre-delete read of
  flagged rows' content, concretely (unspecified until now — the deletion role above has no
  `SELECT` at all, so it structurally cannot be the one reading the row content it needs to print
  for dry-run or write into the backup table before deleting):** it is the **audit role's own
  connection, at audit time, not the deletion role at delete time.** `detect-cross-tenant-links.ts`
  already holds a full-content `SELECT` (`entities`/`links`/`entity_reach`) under its own tenant-scoped
  transaction to run its anti-join in the first place; when a row is flagged, that same read also
  captures the row's full content (not just its ID) and this phase's own script writes it to a new,
  durable findings artifact — one JSON file per run per tenant with flagged rows, at a fixed,
  operator-controlled path (e.g. `${CROSS_TENANT_FINDINGS_DIR}/<tenantId>/<runTimestamp>.json`,
  the directory sourced from `cross-tenant-audit.env.j2` alongside the other connection/ping
  config), written with owner-only `0600` permissions — the same access-control posture already
  required below for the backup file's own fallback path, applied here because this findings file
  also carries full cross-tenant row content before any redaction/deletion has happened.
  **Automated purge, not just a documented/manual retention window (a real gap in the original
  draft — a written policy an operator has to remember and act on is not itself a control on
  content this sensitive) — trimmed to the simplest form that actually closes the risk, not a
  bespoke purge subsystem (decision below).** This deployment already has a directly-reusable
  precedent for exactly this shape: `backup.sh.j2` prunes its own retained artifacts with a single
  declarative line (`rclone delete ... --min-age "${RETENTION_DAYS}d"`) inside the same wrapper
  script a cron job already invokes, not a dedicated TypeScript helper, its own config knob loaded
  through a bespoke parser, a dedicated event pair, or dedicated tests. This phase's own
  `cross-tenant-audit.sh.j2` wrapper (the same file that already sources `cross-tenant-audit.env.j2`
  and pings the dead-man's-switch healthcheck URL, above) gains one equivalent line, run once per
  invocation right after `detect-cross-tenant-links.ts` completes: `find
  "${CROSS_TENANT_FINDINGS_DIR}" -mtime +"${CROSS_TENANT_FINDINGS_RETENTION_DAYS}" -type f -name
  '*.json' -delete` (default 90 days, the same `CROSS_TENANT_FINDINGS_RETENTION_DAYS` var, templated
  into `cross-tenant-audit.env.j2` alongside the other audit config, `set -a`-sourced into the shell
  environment the same way every other var in that file already is — no TypeScript-side config
  loader needed for a value only ever consumed by this one shell line). **Decision: trim, not build
  the fuller machinery.** The original draft's pure-function helper, dedicated
  `cross_tenant_findings_purged`/`cross_tenant_findings_purge_failed` event pair, and dedicated test
  suite would be proportionate for a purge whose *decision logic* needs proving (a boundary
  condition, a partial-failure branch) — but "delete files in this directory older than N days" has
  no such logic: `find -mtime -delete` states the retention rule directly, the same way
  `backup.sh.j2`'s `rclone delete --min-age` already does for this repo's other retention window,
  and neither gets nor needs a dedicated automated test for a single deployment's dogfood/self-hosted
  scale. A failed individual delete (a permission error) is `find`'s own problem to report to stderr,
  captured by the wrapper's existing log-redirection (mirroring `backup.sh.j2`'s own "output appended
  to a log file" handling) — it does not abort the script, since `find -delete` continues past a
  file it can't remove and the audit's own anti-join sweep (this script's primary purpose, run
  before the purge line) has already completed by the time this line runs regardless. This still
  turns retention from "documented, operator-executed policy" into a self-enforcing property of
  every scheduled run — an operator who never touches the findings directory still gets the 90-day
  bound enforced — at a fraction of the surface the original draft proposed. The deletion script takes this file's path as an explicit `--input <path>` argument (see the
  CLI-parsing note just below) and operates **entirely from that file's already-captured content**
  for both dry-run printing and the pre-delete backup-table/file write — it never issues a `SELECT`
  against `links`/`entity_reach` itself, which is exactly why its own role never needs one: every
  `DELETE ... WHERE id = $1` it issues targets a primary key already supplied by the input file, and
  every backup `INSERT` writes content already supplied by that same file, not re-queried. This
  also means the audit and deletion steps are decoupled in time by design (an operator can review
  the findings file before ever running the deletion script), not merely by convenience. **CLI-parsing exception, named rather than silently
  diverging:** the shared file's own `parseArgs` parses an explicit `--tenant`/`--tenants-file`
  list, which this script has no use for (its tenant scope comes from whichever tenant directory
  the supplied `--input <path>` findings file lives under, per the artifact layout above) and needs
  a `--input <path>` (the findings-file path) plus a `--confirm` boolean instead — a shape
  `parseArgs` doesn't cover. Rather than
  hand-rolling `argv.includes("--confirm")` as a one-off, this phase adds one small, genuinely new,
  named export to the shared file — `parseConfirmFlag(argv: string[]): boolean` — reused by this
  script exactly as `parseArgs`/`logEvent`/`safeErrorMessage`/`withRoleScopedTenantTransaction` are
  reused elsewhere; `--input`'s own parsing is bespoke to this script (a single required path
  argument, no shared invariant to extract, same reasoning `printUsage`'s own non-extraction below
  already gives) — a single three-line addition to an already-shared file for `--confirm`, not a
  second CLI-parsing implementation for everything. **Correction: `printUsage` is not actually an instance of that reuse
  pattern, and this phase does not extend it as one.** Verified against the real code, not assumed:
  `printUsage` is a private, non-exported `function` independently re-implemented in each of
  `migrate-oidc-to-tier1-sso.ts`, `cutover-tier1-sso.ts`, `contract-step-gate.ts`, and
  `rollback-orphan-tenant-check.ts` today — four separate bodies, not one shared export the way
  `parseArgs`/`logEvent`/`safeErrorMessage`/`withRoleScopedTenantTransaction` genuinely are. That is
  real, pre-existing drift of the general shape `lazy-load`/`framing`/`cursor-codec` were extracted
  to close elsewhere in this repo — but those three extractions closed drift in actual *decision
  logic* (a lazy-load race-avoidance rule, a byte-framing algorithm) that has one correct
  implementation and silently diverges if hand-copied; each script's `printUsage` body, by contrast,
  is bespoke, per-script *content* (its own flag names, its own required-env-var list) with no
  shared invariant to drift from — extracting a shared `printUsage` would only relocate four
  different message bodies behind one indirection, not remove a duplicated behavior. This phase
  therefore leaves `printUsage` file-local for its own new deletion script too, same as the four
  existing scripts, and does not add a fifth un-reused copy while also mischaracterizing it as
  shared. It defaults to a dry run
  (prints the exact rows it would delete, performs no mutation) and requires an explicit `--confirm`
  flag to actually delete, mirroring `tools/contract-step-gate.ts`'s own explicit-operator-
  confirmation posture before an irreversible step; before any real delete, it writes the flagged
  rows' full contents to the dedicated `cross_tenant_link_backup` table (or, only as a fallback, a
  timestamped backup file) so the action is inspectable and reversible by re-insertion, never a
  blind irreversible delete on a scan result. **Backup access-control/retention, not left unstated:**
  the dedicated-audit-table path is preferred precisely because it inherits `indexing/`'s own
  existing RLS/access-control model for free (same as every other table this plan touches) — this is
  exactly why the deletion role's grant above includes `INSERT` on that specific table rather than
  leaving the role unable to actually use the preferred path — a flat backup file is the fallback
  only when the audit table option isn't taken, and if used it MUST be written with owner-only
  permissions (`0600`) to
  an operator-controlled path outside any container-served or web-accessible directory (never
  `apps/server`'s own working/static directories), since it contains full cross-tenant row content
  a leak would otherwise expose; written as a `.json` file directly under
  `${CROSS_TENANT_FINDINGS_DIR}`'s own directory tree (same root, same extension as the findings
  artifact above, a deliberate naming choice so both fall under the identical `find
  "${CROSS_TENANT_FINDINGS_DIR}" -mtime +"${CROSS_TENANT_FINDINGS_RETENTION_DAYS}" -type f -name
  '*.json' -delete` retention line described above with no second purge mechanism needed), not a
  manually-actioned, easy-to-forget operator policy. **The backup
  write is a precondition for the delete, not a best-effort side effect — if it fails, the delete
  MUST NOT proceed:** the pure delete function only ever receives control after the backup write
  (file write with `0600` permissions, or the audit-table insert) has been confirmed to succeed;
  a failed backup write (disk full, permission error, a failed `INSERT`) aborts that tenant's
  deletion pass entirely, logs a distinct `cross_tenant_link_backup_write_failed` event, and leaves
  every flagged row for that tenant untouched — mirroring the audit script's own "a failure means
  unknown/unsafe, never confirmed-safe-to-proceed" posture rather than treating an unbacked-up
  delete as an acceptable fallback. **Scope
  discipline, stated explicitly rather than left to infer:** this audit+deletion toolchain (two
  dedicated DB roles, a recurring script, a companion deletion script, a backup requirement) is
  more machinery than the roadmap's Workstream D/F text literally asks for — justified because
  this Security review section itself names cross-tenant leakage as this plan's single
  highest-severity risk (above), and the plan's own Out-of-scope section names this toolchain as
  the sole explicit exception to its "no backfill/no cleanup" default specifically because that
  default doesn't cover a real data-integrity defect; it is not a broader pattern of this plan
  padding scope elsewhere.

  **Tests for the deletion script (new — blocking, not covered by the audit script's own tests
  above):** Unit (majority): the dry-run/`--confirm` gating logic is factored into a pure,
  injectable function (same shape as the audit script's `isOrphanedTenant`-style factoring) and
  unit-tested covering — a dry run against a fixture set of flagged rows returns the rows it would
  delete and asserts zero calls to any delete/mutation dependency; a `--confirm` run against the
  same fixture asserts exactly one delete call per flagged row scoped to that tenant's own
  `SET LOCAL app.tenant_id` transaction; a run with neither flag defaults to dry-run behavior
  (never mutates by omission); a `--confirm` run whose fake backup-write dependency rejects asserts
  zero calls to the delete dependency and a logged `cross_tenant_link_backup_write_failed` event —
  proving the backup-then-delete ordering above is enforced in code, not just in prose. **A further
  unit test asserts the fallback backup file's permission bits (new — mirrors the audit script's
  own findings-file permission test above, closing the same gap for this script's own JSON
  artifact):** with the audit-table `INSERT` dependency faked to be unavailable, forcing the
  file-fallback branch the Security review names, write a backup file for a fixture flagged row to
  a temp path and assert `fs.statSync(path).mode & 0o777 === 0o600` exactly — proving the `0600`
  posture required above for this fallback path is enforced in code, not only described in prose.
  Integration
  (real Postgres, rule 7 — against this repo's own
  dedicated test database per rule-testing rule 10, never dogfood/shared `knowhow_test`, using the
  same `assertSafeDatabase`-guarded connection Phase 24 formalizes): seed one genuine cross-tenant
  `links` row directly via a privileged/migration connection (the only way to construct the
  fixture, mirroring the audit script's own integration test setup); run the real audit script
  first to produce a real findings file for that tenant (proving the `--input` handoff end-to-end,
  not a hand-authored fixture file standing in for it); run the deletion script against that real
  `--input` path in
  dry-run mode and confirm the flagged row still exists afterward (no mutation); run it again with
  `--confirm` and confirm the flagged row is gone, the backup artifact (file or audit-table row)
  was written before the delete using content sourced from the findings file (not a live re-query —
  asserted by running the deletion script under a connection/role that never had `SELECT` on
  `links` at all and confirming it still succeeds), and no other tenant's rows were touched. **A
  further, named two-tenant integration test proves RLS isolation on the new
  `cross_tenant_link_backup` table itself (new — closes a real gap: every other new table this plan
  adds gets a named two-tenant isolation test — `entity_reach` (Phase 21), `code_resolution_cursor`
  and the tenant-wide candidate read (Workstream E/Phase 15) — and this table, despite holding full
  cross-tenant row content, had none):** run `--confirm` for two different tenants, each backing up
  a flagged row into `cross_tenant_link_backup` via the audit-table path in its own
  `SET LOCAL app.tenant_id`-scoped session, then assert tenant A's own RLS-scoped session can read
  only its own backup row and never tenant B's, mirroring the tenant-isolation test shape already
  established for `entity_reach`/`code_resolution_cursor`/`listCodeContainerFiles`. No E2E — an
  explicitly-invoked operator script, not a public entry point (rule-testing rule 8), the same
  posture as every other rule-11 exception script in this plan.
- **Reach-index staleness (Workstream F) is the plan's second-highest risk and is explicitly not
  pre-closed by this document** — a precomputed `entity_reach` row can go stale relative to a
  fact's sensitivity or temporal window changing after materialization, potentially serving a
  cross-sensitivity-boundary leak that live `traverse` would have correctly blocked. Phase 20
  exists specifically to decide the mechanism before Phase 23 ships any precomputed answer to a
  real query path (`GetRelated`); this must be treated as still-open until Phase 20's amendment
  lands. `getReach`'s inputs are identical in shape/validation to `traverse`'s already-validated
  inputs — not a new injection surface, but it IS a new place the exact same enforcement logic
  must be re-implemented correctly, which is why Phase 21/22 both require parity tests against
  `traverse`'s tested filter logic rather than a re-derived version.
- **Resource exhaustion, three distinct shapes across this plan:**
  - Workstream F's materialization job (Phase 22) does a bounded graph walk per tenant/container
    up to a configured max depth; a highly-connected graph could still produce a combinatorially
    large reach set per entity — Phase 22 should cap per-entity reach-row count the same
    defensive way `plan-code-ast-analysis.md` Phase 2 capped AST parsing (an explicit,
    configurable guard, not an unbounded loop).
  - Workstream D's cross-container candidate gathering (Phase 14's design) must keep the sibling
    plan's already-flagged "main-thread memory footprint of `repoFiles`" risk bounded rather than
    letting it become tenant-wide — Phase 14 must pick an algorithm that keeps this bounded (a
    manifest/exported-symbol-only shared index, not full per-container content concatenated
    tenant-wide).
  - Workstream G's benchmark (Phase 24-26) ingests a ~70k-file repo through the single-worker-
    thread resolution design for potentially many hours — this must run on dedicated,
    resource-capped infrastructure, never a shared dev machine or CI runner (the same class of
    concern this environment's own operator guidance about capping CPU-bound background work
    reflects). Workstream B's regex-signature evaluation (Phase 7) also names a new,
    not-yet-mitigated resource-exhaustion class for any future implementation: a hand-rolled regex
    over untrusted repository content is vulnerable to catastrophic backtracking (ReDoS), which
    tree-sitter's native node-count/progress-callback guards do not automatically extend to.
    **This plan does NOT guard that class with a "hard-timeout" (a `setTimeout`/`Promise.race`
    wrapper around the synchronous match call) — this repo has already proven that mechanism
    cannot preempt synchronous execution at all**, in two independent places: `packages/mcp-server/
    src/adapters/toon-encoding.ts`'s own header comment ("Deliberately NOT a `setTimeout`/
    `Promise.race` wrapper... Node is single-threaded, so a timeout race around a synchronous call
    cannot actually preempt it") and `packages/code-analysis/src/adapters/
    tree-sitter-code-parser.ts`'s own header comment (the identical reasoning, documenting why that
    adapter uses tree-sitter's native in-parser `progressCallback` instead of a timeout wrapper).
    The actually-effective guards this plan requires wherever it ships untrusted-content regex
    matching (Phase 9's `build.gradle(.kts)` extraction, Phase 12's `Package.swift` extraction, and
    any future Phase 7 implementation) are, in order: (1) a byte-length manifest size cap checked
    BEFORE the regex ever runs (mirroring tree-sitter's own byte/line pre-check and
    `toon-encoding.ts`'s own synchronous size-check precedent — "a synchronous size check taken
    before the call is the only mechanism that actually bounds worst-case cost here"); (2) writing
    the extraction pattern itself to be non-backtracking-safe (bounded/possessive quantifiers, no
    nested unbounded repetition), proven by a pathological-input test (Phase 9's own two-input-size
    wall-clock-ratio measurement technique — see Phase 9's Tests text); and (3), as genuine
    defense-in-depth, dispatching the extraction call through this repo's actual working
    preemption mechanism — the worker-thread + main-thread wall-clock watchdog
    `CodeAnalysisWorkerRunner` already uses to bound `CodeParser.parseFile`
    (`packages/indexing/src/adapters/code-analysis/code-analysis-worker-runner.ts`), which can
    actually terminate a hung synchronous call because it runs on a separate OS thread, not the
    same one. **Guard (3) is not scoped to the regex path alone — it applies equally to Phase 9's
    and Phase 11's `pom.xml`/`.csproj` XML parsing (`parseManifestXmlSafely`), since a synchronous
    parse of adversarial/deeply-nested untrusted XML is the same class of hang risk as a
    pathological regex, even with DTD/external-entity resolution already disabled; guard (2)'s
    non-backtracking-pattern requirement is the only one of the three that's regex-specific.** That
    worker's existing message protocol doesn't cover manifest extraction as of this plan's start —
    Phase 9 extends it once, generically, for every manifest kind this workstream reads (a small,
    scoped addition reusing the mechanism's own spawn/watchdog/terminate pattern, not a new
    mechanism from scratch, and not a second, regex-only protocol), and Phase 11/12 both reuse that
    same widened protocol — for `.csproj`'s XML parse and `Package.swift`'s regex extraction
    respectively — rather than building a second one (see each phase's own deliverable/Tests for
    the concrete guard and negative-test requirement).
- **Entity-identity/collision integrity:** Workstream D's cross-container matching (Phase 15) must
  resolve deterministically or drop, never guess, when two containers in one tenant claim the same
  package/module name (open question 3) — an incorrect guess would silently create a wrong edge.
  **This same deterministic-or-drop rule is the only defense this plan has against a container
  deliberately spoofing another container's manifest name (e.g. a compromised/malicious ingested
  repo naming its `package.json` identically to a legitimate sibling container's, to hijack
  resolution edges), and it is deliberately not distinguished from an accidental collision** —
  Phase 15's `resolve()` has no way to know intent from manifest content alone, and trying to infer
  it would mean guessing, which is exactly what open question 3's tie-break rule already forbids.
  Because Phase 14/15 scope this matching to containers within one tenant only (never
  cross-tenant), the blast radius of a deliberate spoof is bounded to data the spoofing container's
  own tenant already controls end-to-end (both the spoofing and spoofed containers belong to the
  same tenant, which could already ingest arbitrary content into either) — this is a same-tenant
  integrity question, not a cross-tenant leak, and the tie-break rule's "resolve deterministically
  or drop" bar is the correct, sufficient response to it. A stronger defense (verifying a
  container's actual ownership/provenance of a package name, e.g. a registry-style claim mechanism)
  is out of scope for this plan — it would require a package-ownership model this plan doesn't
  build, and the roadmap names no such requirement.
  Workstream C's new resolvers (Phases 9-13) parse untrusted repository build manifests
  (`pom.xml`/`build.gradle`/`Cargo.toml`/`.csproj`/`Package.swift`) as plain text for path/
  dependency extraction only — never executing them, never invoking Maven/Gradle/Cargo/dotnet/
  swift tooling against untrusted content — each cluster's own spec amendment (Phase 9-13's first
  deliverable) must state this explicitly, mirroring the TS resolver's own
  `tsconfig.json`-as-JSON-only precedent. **`pom.xml` (Phase 9) and `.csproj` (Phase 11) are the
  two manifests in this set that are actual XML**, not JSON/TOML/text — an XXE surface the other
  formats don't have. Both phases' spec amendments must name a parser with no DTD/external-entity
  support (or explicit `<!DOCTYPE` rejection before parsing), never a default-configured full XML
  DOM parser against untrusted content. Both phases' amendments must also name a manifest size cap
  before parsing (mirroring tree-sitter's own byte/line pre-check) and a distinct rejected-manifest
  log event, so a maliciously oversized or DOCTYPE-bearing manifest is both bounded in cost and
  operator-visible as a probable exploitation attempt rather than an ordinary parse failure — see
  each phase's own deliverable for the concrete guard and Tests for the negative-test requirement.
- **No new *externally-facing* secrets/credentials/network calls — corrected, not the unqualified
  "none anywhere" claim this bullet originally made, which the real deliverables below already
  contradict.** `code-analysis/`'s own zero-I/O leaf property is unchanged by this plan, and
  Workstream G (below) uses only a public, unauthenticated repository clone in a disposable
  environment that never shares a database or tenant namespace with real tenant data — that much of
  the original claim holds. It does not hold for two real, named exceptions, both already specified
  in their own phases and neither a new *external*-facing exposure: **Phase 6** introduces a new
  dedicated Postgres role and its own credential namespace
  (`CODE_LANGUAGE_TELEMETRY_PG_HOST`/`_PORT`/`_DATABASE`/`_USER`/`_PASSWORD`) for the code-language
  telemetry report script — a new internal DB credential, non-superuser/non-`BYPASSRLS`, following
  this repo's existing rule-11-exception-script credential pattern, not a new class of secret this
  repo hasn't already accepted elsewhere. **Phase 15** introduces two further new dedicated Postgres
  roles (the cross-tenant audit and deletion roles) with their own connection credentials
  (`cross-tenant-audit.env.j2`) plus one genuinely *external* outbound network call: the dead-man's-
  switch healthcheck ping (`CROSS_TENANT_AUDIT_HEALTHCHECK_PING_URL`, `curl` to an operator-configured
  external monitoring endpoint on a successful/clean audit run) — modeled directly on
  `infra/ansible/roles/backup/`'s own pre-existing `pg_dump` healthcheck ping, not a new pattern this
  plan invents. Both are internal operational credentials (DB roles, a monitoring-service URL), never
  a secret exposed to or reachable by an indexed tenant's own content, and the ping carries no
  row/entity content (Phase 15's own field-exclusion discussion elsewhere in this section covers what
  the audit/deletion tooling does and does not log) — but they are real new secrets and one real new
  external network call, and this bullet must say so rather than claim zero.
- **Scheduler fairness — flagged, not fixed, unchanged in kind by this plan.** The
  RAPTOR/community-detection/cross-file-resolution scheduling precedent every new job in
  Workstreams D/E/F mirrors (Phases 15, 18, 22) has no per-tenant concurrency/fairness mechanism —
  a slow/adversarial container can delay other tenants' passes. Out of scope to fix here (it would
  need fixing once, for every job using this pattern, not specially for this plan's new jobs) —
  named so it isn't silently inherited without comment, same as `plan-code-ast-analysis.md`'s own
  security review already flagged for the original resolution job.

## Compatibility & rollout

- **Two real breaking port-contract changes in this plan, both on `CrossFileResolver.resolve()` —
  named explicitly here, not glossed over, unlike the rest of this plan's port changes, which are
  genuinely additive (corrected — the original draft named only one and folded the second into the
  "non-breaking, required" list below alongside Phase 6/21's genuinely additive new methods,
  which understates what it actually does to existing callers):**
  1. **Phase 9:** `resolve()` widens from a synchronous `ResolvedImportEdge[]` return to an
     async `Promise<ResolvedImportEdge[]>`. **What breaks:** any existing or future caller invoking
     `resolve()` as if it returned a plain array (e.g. calling `.map`/`.length`/`for...of` directly
     on the result without `await`ing it first) gets a `Promise` object instead — a real
     behavioral break for that calling shape, not a cosmetic one.
  2. **Phase 18:** `resolve()`'s already-async resolved value itself widens again, from
     `Promise<ResolvedImportEdge[]>` to `Promise<{resolved: ResolvedImportEdge[]; pending:
     UnresolvedImport[]; outOfScope: UnresolvedImport[]}>` — a second, independent break to the
     same method's contract, not a non-breaking addition merely because, like Phase 6/21's brand
     new methods, it happens to be a *required* rather than optional change. **What breaks:** any
     caller written against Phase 9's post-correction signature (`.map`/`.length`/`for...of`
     directly on the resolved array, now expecting an array where an object sits) breaks exactly
     the same way Phase 9's own callers would have broken against the pre-Phase-9 signature — the
     failure mode recurs, not just the fact of a required update.

  **Why both are pre-ship contract corrections, not live breaking changes needing a phased
  rollout — the same reasoning applies to each, independently, at the phase that makes it:** this
  port has no caller outside this monorepo's own composition root and its own resolvers' test
  suites — no other service, module, or `knowhow-enterprise` consumer depends on either return
  shape today (`code-analysis/`'s own zero-dependents leaf status, `plan-code-ast-analysis.md`'s
  established baseline) — and each phase updates every real implementer (the four-plus
  already-shipped/by-then-shipped resolvers) and the one real orchestration call site
  (`resolve-cross-file-edges.ts:239`'s `resolver.resolve(imports, repoFiles)` call — an `await` is
  added there at Phase 9, and its result is destructured into `{resolved, pending, outOfScope}`
  there at Phase 18) in that same phase, atomically. There is therefore nothing to migrate in
  stages, no dual-signature transition period, and no compatibility shim to build for either
  change — each correction lands complete in its own single phase. See "Required amendments to
  other specs" below for the `spec-code-ast-analysis.md` Ports amendments Phase 9 and Phase 18
  each obligate.

  Every OTHER port addition in this plan follows the same "named explicitly, every real
  implementer/test-double updated in the same phase" discipline `plan-code-ast-analysis.md`'s own
  corrected-mistake precedent (`DocumentStore.listCodeContainerFiles`) established, but — unlike
  the two changes above — is genuinely non-breaking, since existing callers are unaffected either
  way: Phase 6's `getCodeLanguageDistribution` (all `DocumentStore` implementers + both test
  doubles — a brand-new method no existing caller invokes at all) and Phase 21's
  `GraphStore.getReach` (every real implementer/fake listed in that phase's own deliverables — same
  shape). Every other port change in this plan (Workstream C's new resolver adapters, Workstream
  D's cross-container read) is purely additive — new adapter classes implementing an
  existing port, or a new optional parameter/method — with zero impact on existing callers.
- **No `entities`/`links`/`fact_context` schema migration is required by any workstream.**
  Workstream C's new resolvers write through the existing, unmodified `upsertEntities` path.
  Workstream D's cross-container edges are ordinary `links` rows through the same path. Workstream
  F's `entity_reach` (Phase 21) and Workstream E's durable pending-set table (Phase 18) are both
  new, additive tables — no existing column/table changes. Workstream B's telemetry (Phase 6)
  reads an existing JSONB column (`documents.metadata`) with a `GROUP BY`, no migration.
- **No global kill switch, but on different grounds than `plan-code-ast-analysis.md`'s own
  precedent — that plan's "this system has never been deployed" rationale no longer holds and this
  plan does not reuse it.** `docs/ops/hosting.md` confirms dogfood is now a live deployment
  carrying real, non-expendable data (its own words, following a 2026-09-07 incident: "real
  dogfood data is NOT expendable"). This plan's own actual justification for skipping a runtime
  flag is narrower and specific to what it ships: every new capability is additive (new tables, new
  optional/widened ports, new composition-root registrations — Compatibility bullets above) with no
  existing behavior rewritten in place, so removing a registration and redeploying reverts a
  workstream to its exact prior behavior without needing an in-flight toggle to protect already-live
  data — the same "independently registered, independently removable" property named below, at
  deploy-cadence granularity rather than a live runtime switch. Every new capability in this plan
  adopts the same rollout shape regardless: a tenant/container sees new behavior only on its next
  natural resolution/materialization run or document re-ingest, never a backfill or instant
  rewrite. Each workstream's new job/resolver/read is independently registered at the composition
  root and independently removable without affecting any other workstream's already-shipped
  behavior — confirmed per-phase in each Observability & rollback subsection above, not asserted
  once and assumed to generalize. **One named exception to "no backfill/no cleanup":** that default
  applies to adopting new capability, not to remediating a data-integrity defect — the Security
  review's cross-tenant-leakage bullet names a standalone detection/remediation script pair kept
  ready independent of normal rollout, for the one risk category this plan treats as too severe to
  leave with no remediation path at all. **A second, narrower named exception to "no global kill
  switch" itself, not just to the backfill default:** this bullet's own reasoning (additive-only,
  new-registration-only changes, revert-by-redeploy is always safe and sufficient) is scoped to
  every workstream in this plan except one. Phase 23 (Workstream F) is the sole phase that wires new
  behavior into an existing, already-shipped, live **query** path (`GetRelated`) rather than only
  adding a new, independently-removable job/table/adapter — the risk shape this bullet's rationale
  was never actually reasoning about, since a bug there can affect what a live caller is served
  right now, not just what a background job computes on its next cycle. This repo already has a
  precedent for exactly that distinction: `INDEXING_RECURRING_WINDOWS` is a kill switch scoped to a
  live query-time behavior for the same reason, not a data-rewrite one. Phase 23 therefore ships its
  own scoped kill switch, `INDEXING_REACH_INDEX_ENABLED` (see that phase's own deliverables/
  Observability & rollback for the concrete mechanism and its off-state guarantee) — a deliberate,
  narrow carve-out from this bullet's blanket framing, not a silent contradiction of it: every other
  phase in this plan still ships with no runtime flag, for the reasons stated above, which remain
  correct for all of them.
- **Dependency-failure containment is uniform across every new job/adapter this plan adds,
  including at startup, not only at run time:** a parser/resolver failure degrades per-file,
  per-language within a container, or per-container (edges/reach rows stay at last-computed state,
  cursor untouched on failure) — never a whole-tenant or whole-system failure. This mirrors every
  existing enrichment layer's own "layers are additive, never blocking" contract (`spec-indexing.md`
  "Failure handling"), extended uniformly to Workstreams C, D, E, and F's new adapters rather than
  each workstream inventing its own failure-handling philosophy. **This includes the composition
  root's own startup preload, per Phase 9's `preloadAllOrDegrade` fix:** before that fix, one
  language's grammar/resolver preload failing at process startup would have rejected the whole
  `Promise.all` and crashed the entire server — a whole-system failure this bullet's own claim would
  otherwise have been silently false against. Phase 9 closes that gap once, for every language
  Phases 9-13 add, rather than this bullet asserting a property the composition root didn't actually
  have. **This containment is only real end-to-end because Phase 9 also corrects
  `TreeSitterCodeParser.supports()` to consult which languages actually finished preloading** (see
  Phase 9's own "codeParser.supports() correction" bullet) — `preloadAllOrDegrade` alone only stops
  the startup crash; without the `supports()` fix, a preload-failed language would still throw
  uncaught out of every subsequent `IndexDocument`/`ReindexDocument.execute()` call for that
  language, which would itself be a per-call failure this bullet's "never a whole-tenant or
  whole-system failure" framing does cover, but only because both halves of Phase 9's fix ship
  together, not because `preloadAllOrDegrade` alone was sufficient.
- **Sequencing dependencies affecting rollout timing** (restated from this plan's own phase
  ordering, not new constraints): Workstream F (Phases 20-23) must not roll out ahead of
  Workstream E (Phase 18) reaching production, since F's materialization job's correctness
  depends on E's durable invalidation already keeping `entities`/`links` fresh. Workstream C's
  language-cluster phases (9-13) and Workstream D's phases (14-17) have no ordering dependency on
  each other but do share `resolve-cross-file-edges.ts` as a common file — a team executing both
  concurrently should coordinate on that file's changes to avoid merge conflicts, not because
  either blocks the other functionally. Workstream G's phases (3, 24-27) run in parallel with
  B-F throughout and gate none of them, per the roadmap's own explicit instruction. **This is
  distinct from Phase 20's own cheap `traverse`-latency measurement (its own first deliverable) —
  that measurement is in-workstream, not part of Workstream G, and Phase 21 is gated on it existing
  even though nothing in this plan gates Workstream F on Workstream G's own numbers.**
- **New runtime dependency surface** introduced by Workstream C (per-cluster grammar/manifest-
  parsing dependencies, e.g. a `pom.xml`/`Cargo.toml`/`.csproj`/`Package.swift` parser per
  language) is isolated inside `code-analysis/`'s own package boundary, same containment property
  `plan-code-ast-analysis.md` already established for the original four Tier 1 grammars — a
  problem with one cluster's manifest-parsing dependency can be addressed by pinning/patching that
  one package, not a wider dependency-graph change.

## Required amendments to other specs

Mirroring `plan-code-ast-analysis.md`'s own "Required amendments to other specs" convention (a
plan names which other already-decided specs it obligates to change, and exactly where, without
silently rewriting them itself — the amendment lands when the phase that earns it actually
executes, not asserted upfront by the plan alone) — this plan's own per-workstream spec
amendments are each already named as that workstream's own first deliverable, not restated here:
Phase 9/10/11/12/13's cluster-specific Architecture & design amendments (open question 1), Phase
14's Non-goals narrowing (open question 2/3), Phase 17's Non-goals/roadmap closure, Phase 18's
incremental-invalidation closure (open question 4), Phase 19's cadence amendment (open question
5), and Phase 20's freshness-mechanism decision (open question 6). One further amendment this
plan itself requires, not covered by any of those phases' own deliverable text, is named here
instead:

- **`spec-code-ast-analysis.md`'s "Ports" section** must be amended to widen its documented
  `CrossFileResolver` interface sketch from `resolve(imports: UnresolvedImport[], repoFiles: {
  path: string; language: string }[]): ResolvedImportEdge[]` to `resolve(...):
  Promise<ResolvedImportEdge[]>` — the async port-signature correction Phase 9 applies in code
  (see Phase 9's own port-signature-correction bullet and "Compatibility & rollout" above for the
  full rationale, what breaks, and why this is a pre-ship contract correction rather than a live
  breaking change). This plan does not itself edit `spec-code-ast-analysis.md`'s Ports section —
  that amendment lands as part of Phase 9's own execution, a dated amendment note using the same
  convention Phase 1's status-header fix and Phase 18's incremental-invalidation closure already
  use elsewhere in this plan, not asserted as already applied by this document.
- **The same "Ports" section, widened a second time** to `resolve(...): Promise<{resolved:
  ResolvedImportEdge[]; pending: UnresolvedImport[]; outOfScope: UnresolvedImport[]}>` — Phase 18's
  own second, independent breaking change to the same method (see Phase 18's own amendment bullet
  and "Compatibility & rollout" above). Also not edited by this document directly; lands as part
  of Phase 18's own execution, dated separately from Phase 9's amendment above since the two land
  in different phases.
- **`spec-indexing.md`'s own `DocumentStore` (line 304) and `GraphStore` (line 368) interface
  sketches** — unlike `CrossFileResolver.resolve()` above, this plan never gives these two their own
  explicit amendment treatment anywhere in the per-phase deliverable text, even though Phase 6 adds a
  new required `DocumentStore` method (`getCodeLanguageDistribution`) and Phase 21 adds a new required
  `GraphStore` method (`getReach`) — both genuinely new methods on ports this spec already documents
  verbatim, the identical shape of change `CrossFileResolver.resolve()`'s signature widening already
  gets a named amendment for. Both are additive (a new method, not a changed existing one), so neither
  needs the "breaking change" framing `CrossFileResolver.resolve()`'s amendments carry — but "additive"
  does not mean "no spec update needed": a reader consulting `spec-indexing.md`'s own interface
  sketches after this plan ships would see neither method and could reasonably conclude they don't
  exist. `spec-indexing.md`'s `DocumentStore` sketch must gain `getCodeLanguageDistribution(tenantID:
  string): Promise<{language: string; documentCount: number}[]>` and its `GraphStore` sketch must gain
  `getReach(entityID: string, depth: number, relFilter: string[] | undefined, accessLevel: Sensitivity,
  asOf?: string, includeExpired?: boolean, recurringWindowsEnabled?: boolean):
  Promise<GraphNode[]>`, each as a dated amendment note in the same style Phase 1's status-header fix
  and the `CrossFileResolver` amendments above already use. This plan does not itself edit
  `spec-indexing.md` — per this section's own stated convention, each amendment lands as part of the
  phase that earns it: Phase 6 amends the `DocumentStore` sketch as part of its own execution, and
  Phase 21 amends the `GraphStore` sketch as part of its own execution, each phase's own deliverable
  text above is corrected to name this explicitly rather than leaving it only to this section.
