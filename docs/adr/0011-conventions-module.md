# 0011. A new `conventions/` module, narrow `indexing/` ports, and a shared LLM gate

## Status

Accepted (2026-12-18). The owner ratified `spec-codebase-conventions.md` D3-D18 by instructing implementation of
`docs/plans/plan-codebase-conventions.md`. `packages/conventions/` is built through plan Phase 5
(deterministic generation only; see the addenda below); Plan Phase 6 (evaluation) is open. Not ratified here: the human-approval alternative to D12 (the
owner decides before Plan Phase 5) and the Plan Phase 3 LLM go/no-go.

## Context

`spec-codebase-conventions.md` adds a capability that reads an indexed code container, derives an
evidence-backed conventions profile (deterministic evidence plus LLM-named patterns), and publishes it as a
searchable document. Five architecture questions follow, each decided here.

## Decision

1. **`packages/conventions/` is a new module (architecture rule 6)**, not extra surface on `indexing/`,
   `enrichment/` or `reconciliation/`. It owns one table, `convention_run` (run state, lease, budget
   tallies, the persisted missing-cycle counter), with RLS per `spec-tenancy.md` (rule 11). Standard
   `domain/app/adapters` split, barrel-only exports (rule 14), registered in `tools/module-graph.json` and
   `.dependency-cruiser.cjs` in **Plan Phase 1** (one phase owns that file; this ADR does not edit it).
   Allowed edges: `conventions: [tenancy, indexing, enrichment, code-analysis]`. **No `llm-provider` edge**
   (corrects the PRD's original D4): the LLM call stays inside `enrichment/`, preserving
   `spec-llm-observability.md`'s sole-`ChatModel`-caller guarantee. No connector dependency.
2. **Publication goes through `indexing/`'s existing `DocumentIngest` port** (`indexDocument`,
   `deleteDocument`, `listDocumentRefs`) with `source = 'conventions'`, `sourceId = conventions:<container>`.
   `conventions/` never reads or writes `documents`. Order is publish, then record the run (rule 9: no shared
   transaction); a crash between them is retry-safe because `indexDocument` is an upsert. Re-publish uses
   `indexDocument`, never `reindexDocument`, which reuses stored context defaults and would ignore a sensitivity
   change. `indexing/` enforces `llm_enrichment = false` as a hard override for `source = 'conventions'`
   (a source default alone loses to a tenant default of true), so derived text is never re-enriched, never enters
   RAPTOR and never drives a reconciliation supersede.
3. **New narrow, indexing-owned public ports, plain DTOs only (rules 10, 14).** `DocumentStore` documents itself
   as "not a cross-module contract" (`packages/indexing/src/domain/ports.ts:93`), and
   `listCodeContainerFiles`/`listCodeContainers` are its methods, so `conventions/` may not read them. Three
   ports follow the precedent of `DocumentSummaryReader`, `ReconciliationSource` and
   `listCodeContainerManifestFiles`: (a) a metadata-first, bounded container reader with caps and exclusions
   enforced inside the read; (b) the container list; (c) an off-loop parse wrapper over
   `CodeAnalysisWorkerRunner.parseFiles` that returns crashed or absent source ids as data, with no callback.
   Plan Phase 5 adds a fourth, `ContainerProfileLookup`, for the search pointer. The existing comments that
   call the `DocumentStore` methods "not a cross-module contract" are amended in the introducing phase to
   point at the public ports; the ports themselves are additive and existing ports are unchanged. No wrapper
   port over them inside `conventions/` (one implementation: speculative).
4. **A new `enrichment/` arm, `ConventionAnalyst`** (precedent: `ConflictJudge`), is the only `ChatModel` caller
   for this feature, with new `CallSite` literals `conventions_naming` and `conventions_discovery` in
   `llm-usage/` and the hand-copied `CallSiteDto` in `accounts/`'s contract (parity test).
5. **One shared `ChatModel` instance and its existing gate: no second instance and no new lane.** The dogfood
   provider (feihoa) allows one generation per account and the gate is per instance, so a second instance would
   collide on the single account slot and retry-storm. Conventions runs sequentially (global bound of one), so an
   enrichment call waits behind at most one conventions call: latency inflation, not starvation, measured in
   Plan Phase 4 with a stated bound. **Budget accounting uses no usage read-back**: `ChatModel` and the arms
   return data only and `llm-usage` is not an allowed edge, so the budget is a hard call-count cap plus a
   pre-call token estimate tallied in `convention_run`; the ledger remains the audit record. Widening the
   `ChatModel` contract is rejected because it would amend `spec-llm-observability.md`.

## Consequences

- `spec-modules.md` gains a `conventions/` entry, its dependency edges and data ownership (amended 2026-12-18);
  `documentation_index.md` lists the PRD, the plan and this ADR. `tools/module-graph.json` is edited in Plan
  Phase 1 only. Other spec amendments land with the introducing phase (`spec-llm-observability.md`,
  `spec-indexing.md` and `hosting.md` in Phase 2; `spec-search.md`, `spec-mcp-server.md`, `spec-axi.md` in
  Phase 5).
- Extracting `conventions/` into a service later means changing composition-root wiring only: it depends on
  ports it does not own and exposes none besides its operator use cases.
- The scheduler copies the standalone-module `reconciliation-scheduler.ts` shape (in-flight tick guard,
  sequential, per-tenant failure isolation) because `IntervalScheduler` and the in-module schedulers are not
  allowed edges. The drift cost is accepted; a shared tick-guard primitive is a follow-up if felt.
- Profile chunks enter ordinary search for allowlisted tenants (PRD D11), a known behaviour change measured in
  Plan Phase 6 before wider enablement.
- Rollback: flags off plus `PurgeProfiles`. A code revert alone is not rollback after Plan Phase 2, because the
  protective reconcile (sensitivity re-check, orphan removal) would stop; purge first, then revert.
- Cost: a module and a table for one feature, accepted because the capability reads code, calls an LLM and
  writes searchable data, so each boundary (policy, sensitivity, budget) needs one clear owner.

## Addendum (2026-12-18): system-rendered claims narrow the `ConventionAnalyst` contract

The M2 re-gate NO-GO (PRD decision log) led to D19: the system renders every claim sentence and the model only selects and
labels. This changes no module edge, table or port ownership in this ADR. Consequences for it: (1) decision 4's arm
`ConventionAnalyst` returns a closed `ConventionSelection` (item id, name, one-sentence gloss), not claims, so its output
schema is smaller and its prompt input is the ranked evidence items; (2) the rendering, vacuity, guard and assembly code is
pure domain/app code inside `conventions/` with no port and no `enrichment/` import, so the module's edges are unchanged;
(3) `VerifyClaims` is replaced by `assembleProfileClaims`; (4) the v2 re-gate, not this ADR, decides whether Phase 3 proceeds.

## Addendum 2 (2026-12-18, agent-assessed; owner may overrule): v1 ships deterministic generation; the LLM layer is deferred

After the v1 and v2 NO-GO re-gates the profile is the deterministic default selection of system-rendered claims (PRD D2 amendment). Consequences for this ADR: (1) decision 4's `ConventionAnalyst` arm and the `conventions_naming`/`conventions_discovery` call sites are **not built or used**; the module makes no `ChatModel` call, and `conventions -> enrichment` stays an allowed but unused edge (kept for the follow-up; nothing is imported from it); (2) decision 5's shared-gate and budget reasoning is moot until the layer exists; (3) `GenerateProfile` (app) composes `BuildDeterministicEvidence` and `PublishProfile` and is the only generator; its evidence dependency is the seam where a future selection port is added without changing any edge, table or data owner; (4) the operator CLI builds its own adapters at the composition-root layer (the purge CLI's pattern) and hands the document ingest an enricher that rejects every call, so "no LLM" is structural; (5) rollback is unchanged (flags off, `PurgeProfiles`, then revert).

## Addendum 3 (2026-12-18, agent-assessed; owner may overrule): scheduled generation (Plan Phase 4)

Plan Phase 4 ships as deterministic scheduled generation. No module edge, port ownership or table owner changes: `convention_run` gains two nullable columns (`source_hashes`, `generated_at`, migration 0002) and uses its existing lease/heartbeat columns. Consequences for this ADR: (1) decision 5's token budget and per-tenant daily cap are **reserved, not built** (nothing is sent to a model); (2) the generation scheduler is a second in-module scheduler copying the reconcile scheduler's shape, enumerating tenants through tenancy's `TenantLister` and restricted to `CONVENTIONS_TENANT_IDS`, so the protective reconcile still ignores the allowlist; (3) a live profile's row `status` is never set to `running` (the reconcile unpublishes any profile whose row is not `published`), so a run in flight is `outcome = 'running'` plus a lease; (4) the baseline is recorded after a successful publish, so a crash in between regenerates once (idempotent upsert). ~~Single-instance assumption: lease claim is not compare-and-set.~~ **Superseded (Addendum 5).**


## Addendum 5 (2026-12-18, agent-assessed; owner may overrule): lease compare-and-set, manual path, R18 and metrics (Phase 4 follow-up)

No module edge, table or migration changes. (1) `ConventionRunStore` gains `claimLease(tenantId, patch, nowIso)`: one `INSERT .. ON CONFLICT DO UPDATE .. WHERE lease_expires_at IS NULL OR lease_expires_at <= now`, so of any number of concurrent claimants (two servers, the scheduler and the CLI) exactly one wins and the loser writes nothing and is reported `skipped` / `lease_held`. It runs through the same tenant-scoped connection, so RLS is unchanged. The multi-instance assumption of Addendum 3 no longer holds. (2) The CLI's real run goes through `RunConventions.runManual` (thresholds bypassed; flag, allowlist and lease never), so it records the baseline; `GenerateProfile` is now the side-effect-free `--dry-run` preview only. (3) `conventions_runs_total` is counted once per run by `RunConventions` alone; `PublishProfile` no longer counts it (a throw before its write path was uncounted, and a timed-out run's late publish could be counted twice). (4) R18: connector excludes act at index time, so an excluded file is never indexed and cannot reach evidence. Residual gap, accepted and owner-visible: a file indexed before an exclude was added stays in the index (and is readable by the evidence stage) until the connector's next full sweep or a modification deletes it; `conventions/` cannot see connector config, and threading it in would cross a module boundary for a bounded window. The sensitive-name rules (`.env*`, `*.pem`, `id_rsa`, `credentials.json`, which the connector also never indexes whatever its config) are the backstop; a pinned test documents it.


## Addendum 4 (2026-12-18, agent-assessed; owner may overrule): exposure through existing tools (Plan Phase 5)

Plan Phase 5 ships. No new module, table or migration. `indexing/` gains a narrow read port, `ContainerProfileLookup`
(plain DTOs: a tenant, an access level, a page of hit refs in; profile document ids out) with a Postgres adapter that applies the
same document sensitivity gate as `knowhow_fetch`; the profile `source` string and the allowlist come from the composition root,
so `indexing/` hard-codes no consumer. `search/` consumes it through its own thin `ProfilePointerLookupPort` (rule 3) and
degrades to no pointer on error or slowness. `mcp-server/` renders the pointer and the instruction, both behind
`CONVENTIONS_ENABLED`. `CandidateHit` and every shared result DTO are untouched; no edge in `tools/module-graph.json` changes
(`conventions/` gains none; `apps/server` wires it). `knowhow-axi` is not changed (see `spec-axi.md` R5.5). Rollback is the
flag: off removes pointer and instruction with no data change.

## Addendum 6 (2026-12-19, agent-assessed; owner may overrule): Propose-and-Measure, built offline

**Outcome (2026-12-19, agent-assessed; owner may overrule): the v3 gate returned NO-GO (spec decision log), the offline code was deleted (the port `ConventionHypothesisProposer` and the v2 model-selection guard went with it; recover from git `6739e77`), so the LLM layer stays deferred, the `enrichment/` arm below is NOT built, and no flag is wired.** The deferred LLM layer has a new design (PRD D20, R49-R56): a model proposes closed-vocabulary, integer-referenced hypotheses over a vocabulary sheet and the system measures, gates and renders them, so no model text reaches a claim. It is built as pure `domain/` and `app/` code in `conventions/` and is **not wired**. Consequences for this ADR: (1) `conventions/` owns a new port, `ConventionHypothesisProposer` (tenant id and prompt in, unparsed JSON out; plain DTOs, rule 10); the prompt and every validation, measurement and rendering step live in `conventions/`, so the future implementation is a thin transport. (2) This supersedes decision 4's `ConventionAnalyst` arm and its `conventions_naming`/`conventions_discovery` call sites for the model path: when, and only when, the pre-registered bar passes, an `enrichment/` arm implements the port over `ChatModel` under `InstrumentedChatModel` with one new `CallSite` literal (and the accounts `CallSiteDto` parity), wired at the composition root behind `CONVENTIONS_LLM_ENABLED`; `conventions -> enrichment` remains the only edge that arm needs, and `llm-provider` stays unreachable from `conventions/` (rule 13). (3) No table, migration or module edge changes; `ClaimKind` gains `"hypothesis"`, and `BuildDeterministicEvidence` gains `collect()` (bundle plus the in-memory files) for the offline run, with `execute()` unchanged. (4) The offline experiment is `tools/conventions-hypothesis-experiment.ts`, outside the module graph like the other operator scripts, importing each package through its barrel; it calls `FeihoaChatModel` directly because it is an operator script, never application code (rule 5 is about application wiring). (5) Failure of the proposer never fails publication: ARM-0 is the fallback. Whether the layer ships is decided by the bar in the PRD decision log, not by this ADR.

## Addendum 7 (2026-12-19, agent-assessed; owner may overrule): the deterministic pattern catalog is additive

Sequenced by `docs/plans/plan-conventions-pattern-catalog.md` Phases 1-6; requirements R57-R72 and decision D21 in `docs/specs/spec-codebase-conventions.md`. **No module edge, table, migration, port, `CallSite` or shared DTO changes, and no LLM flag is added or wired**: `conventions/` still depends on `tenancy/`, `indexing/` (public read ports and `DocumentIngest`), `enrichment/` (the unused allowed edge) and `code-analysis/`, and `tools/module-graph.json` is unchanged. What changes is inside `packages/conventions`: an explicit measure-module registry (`domain/measure/registry.ts`) so a new convention is one module file plus one registry line instead of edits to six shared files; 17 registered modules, all `experimental` (hidden from every published profile until a recorded gate pass flips `status`); a pattern engine and 14 fixed pattern signatures (`domain/patterns/`) whose labels are compressions of already-listed items and whose only text is fixed phrases plus the items' own N and M; and `MAX_MEASURED_ITEMS` becoming a per-module quota. Two new `CONVENTIONS_*` variables (`CONVENTIONS_DISABLED_ITEMS`, `CONVENTIONS_PATTERNS_ENABLED`) stay in the module's own namespace (rule 13) and in the compose allowlist. The one new vocabulary commitment is the fixed, generic architecture role vocabulary (spec D21), documented as an exception to "generic extractors know no repository vocabulary". Rollback: `CONVENTIONS_PATTERNS_ENABLED=false`, the disable list, or a module's `status`; no schema change means a code revert of this work needs no data step (unlike Phase 2's reconcile, which a revert alone must not remove).

## Addendum 8 (2026-12-19, agent-assessed; owner may overrule): gate M5 returned NO-GO

The pre-registered evaluation of the deterministic catalog (plan Phase 7, rubric v4) ran on five scored repositories (a sixth, chaptered, truncated and was not scored). No entry reached 90 percent precision with at least 8 sentences, pattern faithfulness was 2 of 8, the `nonDiscoverable` flag agreed with the judge on 66.9 percent, and the quack planted-secret path check failed. No module `status` and no flag default changed; this ADR's structure (no new edge, table, port or flag) is unaffected. Full numbers: the decision-log entry "GATE M5 RESULT" in `docs/specs/spec-codebase-conventions.md`.

## Addendum 9 (2026-12-19, agent-assessed; owner may overrule): the M5 re-gate also returned NO-GO

After the shared-code fixes the same pre-registered criteria were re-run on a fresh draw (rubric v5, seed prefix `catalog-gate-v2`). Still no entry reached 90 percent precision with at least 8 sentences (best: `naming` 0.800 and `library-use` 0.778 on 45 each), pattern faithfulness was 4 of 8 (truth precision 8 of 8), the `nonDiscoverable` flag agreed on 74.0 percent, and safety (60 of 60 checks, 42 of 42 laws) and performance passed. No module `status` and no flag default changed; this ADR's structure is unaffected. Full numbers: the decision-log entry "M5 RE-GATE RESULT" in `docs/specs/spec-codebase-conventions.md`; evidence in `packages/conventions/test-fixtures/m5-regate-2026-12-19/`.

## Addendum 10 (2026-12-20, agent-assessed; owner may overrule): sourced rules gate G1 returned NO-GO

The sourced-rules layer (`domain/rules/`, `convention_rule`, flag `CONVENTIONS_RULES_ENABLED`, default off) stays inside `conventions/` and is built as a candidate generator only. Gate G1 was decided on 2026-12-20: fidelity, canary safety and performance passed mechanically, but no judge scored any sample (blind inputs and the controls file were never produced), so precision, evidence, non-redundancy and judge calibration are unscored for every class and three classes (dep-cruiser, eslint, biome) harvested nothing. No class is `released`; all remain `experimental`. Result and hashes: spec decision log "G1 RESULT"; artefacts `packages/conventions/test-fixtures/rules-gate/run-1/`. A new attempt needs G2 and seed `rules-gate-v2`.


## Addendum 11 (2026-12-20, agent-assessed; owner may overrule): sourced rules gate G2 INSUFFICIENT, NO-GO

Gate G2 (rubric `rubric-g2.md`, seed `rules-gate-v2`) was decided on 2026-12-20. Mechanical results pass again (fidelity 566 of 566, canary 10 of 10, performance at most 0.08 s), but all six judge sessions returned `JUDGE INPUT MISSING` (the blind inputs were at `out/sample/`, the judges were given `g2/`), so no class has a precision, recount, non-redundancy or calibration result. No class is `released`; `classes.ts` is unchanged and `CONVENTIONS_RULES_ENABLED` stays default off. Result and hashes: spec decision log entry "G2 RESULT"; artefacts in `packages/conventions/test-fixtures/rules-gate/run-2/`. Any further attempt needs G3, a new rubric and seed, and verified judge input paths.


## Addendum 12 (2026-12-20, agent-assessed; owner may overrule): sourced rules gate G3 PARTIAL, `ci` released

Gate G3 (rubric `rubric-g3.md`, seed `rules-gate-v3`) was the first run in which judges scored. Only the `ci` source class passed every pre-registered criterion (precision 38 of 40 = 0.95, Clopper-Pearson lower bound 0.851; evidence recount 40 of 40; controls valid 5/5 and 5/5; fidelity, safety and performance pass) and is now `released` in `domain/rules/classes.ts`. `CONVENTIONS_RULES_ENABLED` stays default off per tenant and every rule still needs an admin approval; the module boundary is unchanged. The other nine classes stay `experimental` (tsconfig failed evidence correctness; scripts and contributor-doc failed precision; agent-doc, adr, eslint, hooks, dep-cruiser, biome INSUFFICIENT). The `conventions_rules_harvest` law's default-options clause was made release-aware (default harvest may yield only released-class units). Result and hashes: spec decision log "G3 RESULT"; artefacts `packages/conventions/test-fixtures/rules-gate/run-3/`.
