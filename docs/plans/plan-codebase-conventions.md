# Plan: Codebase conventions profile — evidence, LLM-named patterns, published as searchable documents

**Status: Proposed — blocked on Phase 0 (ratify decisions).** Sequences
`docs/specs/spec-codebase-conventions.md` (the PRD; Draft, owner Andy Beak) into 7 phases (0–6). Built against
`docs/rules/architecture.md` (rules 1–14) and `docs/rules/rule-testing.md` (mandatory pyramid, rule 10 test-DB
isolation). Plan format follows `docs/plans/plan-project-onboarding.md`: Scope → Assumptions → Laws → numbered
Phases (Why first / deliverables / Tests / Observability & rollback / Laws / Acceptance) → Security review →
Compatibility & rollout. **Revision 6 (2026-12-18):** folds in `plan-review` iterations 1–5 (the loop cap; iteration 5 found one blocking item, fixed here as noted in Phase 3). No UI is built by this plan (see Scope), so the UX dimension is N/A.

**A plan decides nothing.** PRD D1 (agents first, via existing tools) and D2 (LLM naming **and** open-ended
discovery in v1) are decided by the owner. PRD D3–D10, every numeric threshold and the new decisions in Phase 0
are **assumptions or open questions**; Phase 0 ratifies them in the PRD and an ADR before code lands, and no
later phase may treat one as fixed until Phase 0 records it. Where this revision adopted a reviewer-recommended
option to close a finding, it is listed in Phase 0 as *adopted, pending owner sign-off*.

**Hard prerequisite (in flight):** the project policy tier (`plan-project-onboarding.md` Phase 4,
`packages/indexing/src/app/project-aware-policy-resolver.ts`). PRD R17 is built on it. Phases 1–2 do not need
it; Phase 3 does.

## Scope

**In scope** (PRD Must)
- A new **`packages/conventions/` module** (rule 6): evidence, verification, run-state store, orchestration.
- **Narrow, indexing-owned public ports** for what `conventions/` must read: bounded container files and their
  context defaults, off-loop parsing, and a profile lookup for search results. `listCodeContainerFiles` and
  `listCodeContainers` are `DocumentStore` methods that `ports.ts` calls "not a cross-module contract", so the
  module may not read them directly (rules 11, 14).
- **Deterministic evidence** (R1–R4); a new **`enrichment/` arm** for LLM naming and discovery (R5–R8);
  additive `CallSite` literals; **verification** (R9–R11 plus claim-text safety and redaction); **publication** as
  `source = 'conventions'` documents through `DocumentIngest` (R12–R16).
- **Policy-safe generation** (R17, R18), **triggering and budget** (R19, R20; R21 as an operator-only entry),
  **exposure through existing tools** (R22–R24), **evaluation** (M1–M4).

**Out of scope** (tracked as follow-ups, not rejected)
- **Admin API, admin view and claim dismissal (PRD R25, R26, PRD Should).** Agents are the primary user (PRD D1)
  and M1–M4 do not need them; the review found they were the plan's largest and riskiest surface (a new CASL
  subject, member-read scoping, a second table, rate limits). Operators see state through metrics and logs
  (Phase 2–4). Phase 0 records the deferral in the PRD; a follow-up PRD/plan owns them.
- Checking a diff or pull request against the profile; per-component profiles (A2); a by-name fetch or a new MCP
  tool (PRD D8); claim-text editing; style/security findings; cross-repo comparison.
- Mirroring the new pointer in `knowhow-axi`, which computes hints client-side and ignores the server's
  `suggested_next` (`packages/knowhow-axi/src/domain/suggested-next.ts`): R23 is server-side only in v1.
- Changing LLM queue throughput or adding a priority lane in `llm-provider/` (Phase 4 measures; a lane is a
  follow-up only if the measured bound fails).

## Assumptions this plan makes (flagged, not decided)

- **A1.** Risk-first: deterministic evidence first (also the R2 feasibility spike); an LLM go/no-go gate opens Phase 3.
- **A2.** One profile document per container in v1, so PRD R15 is a single-document upsert.
- **A3.** Layering aggregates `CrossFileResolver`'s per-file `ResolvedImportEdge.toPath` to package level (that
  aggregation is the only new part); no stored import-edge table exists. Phase 1 confirms or refutes this.
- **A4.** Profile documents get `llm_enrichment = false`, **enforced as a hard override for `source='conventions'` inside `indexing/`** (the resolver ranks container > project > tenant > source default, so a source default alone loses to a tenant default of true; `IndexDocumentInput` has no such field either), so derived text is
  never re-enriched, never enters RAPTOR (which reads only `llm_enrichment = true` chunks), and never drives a
  reconciliation supersede (`pg-reconciliation-source.ts` excludes `llm_enrichment = false`).
- **A5.** One shared `ChatModel` instance and its existing gate: **no second instance, no new lane.** feihoa allows
  one generation per account and the gate is per instance (`feihoa.ts`), so a second instance would collide on the
  single account slot and retry-storm. Conventions runs sequentially, so an enrichment call waits behind at most one
  conventions call (latency inflation, not starvation); Phase 4 measures it. Recorded in ADR 0011.
- **A6.** Scheduler: `IntervalScheduler` (`connectors/runtime`) and the in-module schedulers (`RaptorScheduler`, `reconciliation-scheduler.ts`, accounts' purge scheduler) are outside `conventions/`'s allowed edges, so `conventions/adapters/scheduler/` **copies the standalone-module `reconciliation-scheduler.ts` shape**
  (in-flight tick guard, sequential, per-tenant failure isolation). The drift cost is stated; extracting a shared
  tick-guard primitive (like `timeouts/`, `framing/`) is a follow-up if the drift cost is felt (this is already at least the fourth copy).
- **A7.** Flags `CONVENTIONS_ENABLED`, `CONVENTIONS_LLM_ENABLED` (`=== "true"` default-off) and an allowlist
  **`CONVENTIONS_TENANT_IDS`** (the `INDEXING_RAPTOR_TENANT_IDS` pattern; default empty = no tenant) are the only
  env config, plus the token budget. The 5% trigger, 24 h window, 10% violation share, N=3 exemplars and per-tenant
  daily cap are named constants with a one-line comment. PRD M4 says the budget is tenant-configured; a global
  default is a recorded narrowing (Phase 0 decision 7).
- **A8.** Tenancy: import `tenantIsolationRlsDdl` and `SET_LOCAL_TENANT_ID_SQL` from the `tenancy` barrel
  (`packages/tenancy/src/index.ts`); the thin per-module connection wrapper is the codebase norm (eight copies).
- **A9.** Budget accounting uses **no usage read-back**: `ChatModel`/`ConflictJudge` return only data (usage is kept
  out of enrichment call sites on purpose, and `llm-usage` is not an allowed edge). The budget is a **hard call-count
  cap plus a pre-call token estimate** (prompt characters ÷ a constant, plus the output cap), tallied in
  `convention_run`; the ledger (`call_site`) remains the audit record. The per-tenant daily cap is the sum of those
  estimates from the same table; overshoot is bounded by one run's budget (a lease reclaim may briefly run two).
  Widening the `ChatModel` contract is rejected (amends `spec-llm-observability.md`) and recorded in ADR 0011.
- **A10.** Publish order (rule 9, no shared transaction): publish through `DocumentIngest.indexDocument`, then
  record the run; a crash between them is retry-safe because `indexDocument` is an upsert. Re-publish uses
  `indexDocument`, never `reindexDocument` (which reuses stored `contextDefaults` and would silently ignore a
  sensitivity change).
- **A11.** Shared primitives: `withTimeout` from `packages/timeouts`; composite fingerprints with `lengthPrefixed`
  from `packages/framing` plus `node:crypto`.

## Laws (guardrails)

A **law** is a lexlegis stateful property test in `laws/` (`pnpm run test:laws`): a rule that must hold after any
sequence of actions, retries, failures and concurrent writes. A phase identifies its laws before coding,
implements them (DB laws in `laws/db/` against the dedicated test DB, restating the rule 10 guard
`tools/assert-safe-test-postgres.ts`), **names one concrete mutation per law that must make it fail** (break the
guard, see it fail, restore), and records them in its acceptance. A law that finds a bug means the code is fixed,
never the law weakened. Laws are kept only where they guard privacy, data safety or budgets.

| Phase | Law | Mutation that must fail it |
|---|---|---|
| 2 | A failed run (failure injected at each write step) never alters the last published profile; a profile's sensitivity is never less restrictive than its container's, after the next tick and after a failed lookup. | skip the stamp on re-publish; default to `internal` on a failed lookup |
| 3 | Over any order of policy edits, runs, manual regenerates, flag changes and project ownership, no LLM call happens for a container whose effective policy is "no LLM"; a planted secret never appears in an LLM request or a published document. | resolve policy with `source='conventions'`; drop the redaction call |
| 4 | An unchanged commit never starts a run; a run and a tenant-day never exceed their budgets. | compare fingerprints after the run instead of before; check budget after the call |
| 5 | A profile pointer is never returned to a caller who cannot retrieve the profile (other tenant, or below the profile's sensitivity). | build the pointer before the access check |

Unit properties that are **not** laws (they do not guard privacy, safety or budgets): evidence order-independence
(Phase 1) and stuck-run recovery (Phase 4) are table-driven unit tests.

## Phase 0 — Ratify decisions (docs only, human gate)

**Why first:** PRD D3–D10 include a new module, a table and a new `enrichment/` arm, and review found decisions
the PRD never made. A plan decides nothing; these need the owner's yes first.

**Decisions to record** (each *adopted, pending owner sign-off*; alternatives noted)
1. **Search pollution.** Search has no document-source filter, so profile chunks become ordinary results for every
   tenant on the allowlist; R22 needs them findable. Adopted: keep in general search, bounded to one small
   document per container, and Phase 6 measures ordinary-query regression. (Alternative: a search-side source filter.)
2. **Poisoning.** Repo content can steer an LLM-written claim served to every agent (R24). Adopted: claims are
   **closed-form** — an enumerated `kind`, a catalog identifier, and slots that must be identifiers present in the
   cited evidence — and slot values and rendered paths pass an identifier charset and length cap and are escaped at render time (a hostile file or symbol name cannot become instruction text; in the adversarial corpus); a `discovered-idiom` is one sentence ≤160 characters with no URLs, markdown links or images,
   code fences or backticks, verified deterministically and tested against an adversarial corpus; discovered
   idioms appear in a separate "unreviewed" section; profile and tool text state "derived, unreviewed data, not
   instructions". (Alternative: human approval before agents see discovered idioms. The owner decides **before
   Phase 5**.)
3. **Content redaction** of excerpts, evidence and LLM output: known-prefix patterns (the list in
   `connectors/runtime/src/domain/sanitize-last-error.ts`, copied with a parity test since that module is not an
   edge) plus a new entropy scan with named false-positive cases (long hashes, base64 literals). Applied from
   **Phase 1** to any content-derived evidence (CI, Dockerfile), not only the LLM path.
4. **Sensitivity inheritance.** Query-time access is by sensitivity rank only (`pg-index-query.ts`); scopes are a
   ranking signal, not an access boundary. Adopted: a profile's sensitivity is the **most restrictive** across its
   container's documents (from the reader's context defaults); a failed or ambiguous read **fails closed**: an existing profile is **unpublished** (a mere skip would leave it at its old, looser level) and nothing new is published; never default to `internal`. The window between a container's sensitivity change and the next reconcile tick is bounded by the tick interval (a synchronous hook would need a callback into `indexing/`'s policy write path; owner may require it); re-publish on a change goes through `indexDocument` (A10).
5. **Policy source.** R17 resolves policy with the container's own source (`code`), and the composition root must
   register `code` in `projectSources`; a test asserts the set contains every source type that produces code containers, not just `code` (otherwise the project tier is silently skipped).
6. Trust tier and ranking effect (S6); whether profile documents carry `container_key`; A4–A7, A9.
7. **Rollout knobs kept deliberately** (scope review called them extra): `CONVENTIONS_TENANT_IDS` (the only
   per-tenant rollout/rollback that exists; iteration-1 observability required it), `CONVENTIONS_LLM_ENABLED` (a
   kill switch that works without touching policy; R17 is the per-container check, this is the global one) and the
   per-tenant daily cap (iteration-1 security: N containers × a per-run budget is unbounded). Minimal alternative if
   the owner declines: allowlist only, no LLM flag, no daily cap.
8. D3–D10 and the numeric thresholds (M2–M4, 10%, 5%, 400k tokens, per-tenant daily cap, concurrency 1), and the
   global (not per-tenant) budget default.

**Other Phase 0 work**
- **Amend the PRD** and run `prd-review`: add requirements for claim-text safety, content redaction, sensitivity
  inheritance with fail-closed, R17's policy source, R10 and R2 boundary rules (tie rule), per-run and per-tenant
  budgets; **defer R25 and R26** and the per-component parts of R12/R22; correct D4 (`llm-provider` → `enrichment`);
  state that R16 also covers project deletion (the profile is removed once the container's documents are purged; project delete alone keeps data per `spec-projects.md`);
  add R4, R5, R7, R8, R10, R14 scenarios and fix the level labels the testing review flagged.
- **ADR 0011** (confirm the number after `0010-projects-module.md`): `packages/conventions/` (rule 6); edges
  `tenancy`, `indexing`, `enrichment`, `code-analysis`; its table; publication through `DocumentIngest`; the
  indexing public ports and the amended "not a cross-module contract" comments they supersede; A5 (shared LLM
  gate).
- `spec-modules.md` and `documentation_index.md` amendments land now; `tools/module-graph.json` is edited **only
  in Phase 1** (one phase owns it). Other spec amendments land with the introducing phase.
- Verify the prerequisite (project-policy tier merged and failing closed). Record verified facts: no
  `documents.source` constraint (`0001_create_documents.sql:33`); no `llm_usage_log.call_site` CHECK;
  `accounts/.../contract.ts:373` hand-copies `CallSiteDto` (parity test in Phase 2).

**Tests:** N/A — documents. Review gate: `prd-review`, owner sign-off.
**Observability & rollback:** N/A; rollback = revert the docs commit.
**Acceptance:** PRD and ADR merged with decisions 1–7 each decided or explicitly deferred; prerequisite verified.

## Phase 1 — Deterministic evidence (PRD Unit 1; also the R2 feasibility spike)

**Why first:** everything consumes evidence, and it carries the first risk (A3). No LLM, no publication, no flag.

- **`indexing/` public ports** (the module may not read `DocumentStore`; precedent `DocumentSummaryReader`,
  `ReconciliationSource`, `listCodeContainerManifestFiles`), plain DTOs only (rule 10):
  (a) a **metadata-first, bounded reader**: first call returns per-file path, size, language, content hash
  (`ingest_fingerprint`) and the container's context defaults (the most restrictive sensitivity); a second call
  returns content in **bounded batches**, with file-count and total-byte caps **enforced inside the read** (a cap
  applied after materialising content bounds nothing; `ports.ts` rejects that shape), and the container's exclusions applied in SQL (R18; the exclude list comes from an explicit field the reader's container DTO carries, populated by the composition root from connector config, and the sensitive-name rules `.env`, `*.pem`, `id_rsa`, `credentials.json`, nested and case-variant, are a stdlib-only matcher in `conventions/domain` — `picomatch` stays in `connectors/code`);
  (b) the container list;
  (c) an off-loop parse wrapper over `CodeAnalysisWorkerRunner.parseFiles` that **returns crashed or absent
  `sourceID`s as plain data, with no `onWorkerCrash` callback** (rule 10). `resolve-cross-file-edges.ts` states
  parsing is never inline: a worker thread protects the single event loop that also serves live MCP.
- `packages/conventions/` (`domain/ app/ adapters/`, barrel-only), registered **here** in
  `tools/module-graph.json` and `.dependency-cruiser.cjs`: `conventions: [tenancy, indexing, enrichment,
  code-analysis]`. No wrapper port over the indexing ports (one implementation: speculative).
- Pure functions: `extractFrameworks` (R1; language comes from the reader's DTO, so no language table is needed;
  reuse `checkManifestSizeCap` from the code-analysis barrel and confirm `safe-manifest-xml` is exported before relying on it; the existing resolvers read only the package name, so manifest field extraction is new),
  `computeLayering` (R2; aggregates `ResolvedImportEdge.toPath`; dominant direction; defined tie rule). **First check whether `ResolveCrossFileEdges`' persisted file-to-file edges (AGE graph, via `GraphStore`) can be read through a narrow indexing port**; if so, the re-parse and port (c) are dropped,
  `groupStructuralIdioms` (R3). **Redaction (decision 3) is applied to all content-derived evidence**, and evidence
  paths pass the container's exclude list (R18).
- Caps and `withTimeout` (A11) on the stage; redaction, entropy scan and claim-text checks cap per-string length and per-batch bytes first (they run on the main loop, and `withTimeout` cannot interrupt synchronous work), use non-backtracking patterns, and have an adversarial long-line test: exceeding any yields a structured-log `skipped_too_large` outcome
  (Phase 1 has no metrics sink; Phase 2 adds the counter).
- A `tools/conventions-spike.ts` runner, **named and treated as a spike** (no tests, no docs), deleted in Phase 2.

**Tests (≈14 unit, 2 integration, 0 e2e):** *Unit:* each extractor table-driven, including **R4: a recording
`ChatModel` fake records zero calls** and an order-independence property; layering with reversed, mutual, self and
tied edges; grouping at 3 and 2 members; caps and timeout; worker crash returned as data; redaction of a planted
secret in a CI/Dockerfile fixture and entropy false positives; excluded paths absent; caps and timeout asserted with a fake clock (the 60 s target for 2,000 files is a documented measured run, not a wall-clock assertion). The spike runner is a thin runner over the tested extractors; the secret-prefix parity test is added in Phase 1 alongside the copy (in `apps/server` tests). *Integration (two):* (1) the new indexing ports against a real test DB (rule 10 guard) seeded through `IndexDocument`, covering SQL-side caps, exclusions and batching; (2) a **real worker thread** crash returned as data (rule 7). *E2E:* none.
**Observability & rollback:** none beyond logs; rollback = revert.
**Laws:** none (order-independence is a unit property).
**Acceptance:** on the real knowhow mirror the spike reports TypeScript/pnpm/vitest and the `domain/app/adapters`
layering with measured violations; a refuted A3 is written to the PRD decision log and R2/R11 re-scoped before Phase 2.

## Phase 2 — Publication path, deterministic-only profile (PRD Unit 2)

**Why next:** storage, replacement, deletion and sensitivity semantics must be provably safe before any LLM-written
claim is stored. Depends on Phases 0–1.

- Table `convention_run` (tenant, container key, indexed-content fingerprint, sensitivity fingerprint, status,
  lease/heartbeat, started/finished, token spend, outcome), owned solely by `conventions/` (rule 11), RLS verbatim
  per `spec-tenancy.md` using the tenancy exports (A8). Fingerprints use A11.
- `PublishProfile`: renders the document (≤12-line summary first, labelled evidence, R13/R14) and upserts through
  `DocumentIngest.indexDocument` with `source = 'conventions'`, `sourceId = conventions:<container>`, tenant, the
  inherited sensitivity (decision 4; **fail closed**: unpublish on a failed or ambiguous read), scopes copied for ranking only,
  `llm_enrichment = false` (A4); then records the run (A10). Cost: an embed per publish unless the dedup fingerprint
  matches; an embed failure throws before any write, so the prior profile survives (writes are one `BEGIN..COMMIT`).
- `ReconcileProfiles` (R16, incl. project deletion): delete profile documents whose container is gone, with
  `sweep-diff`'s **incomplete-live-set guard carried over**: any listing error, or an empty listing while profile
  refs exist, skips the cycle (`listCodeContainers` returns `[]` rather than erroring, and is derived from
  `documents`); a profile is removed only after its container is **missing for two consecutive cycles** (counter persisted per profile in `convention_run`, so a restart does not reset it). Each cycle also **re-checks every profile's sensitivity** against its container and re-stamps only when the sensitivity differs (via `indexDocument`, no LLM, no budget; no embed on a no-op) and **unpublishes via `deleteDocument` if the re-stamp fails** (an embedder outage must not leave the looser profile searchable). A profile with no `convention_run` row (A10 crash window) gets its row created at reconcile. Tenant enumeration: **`tenancy`'s `TenantLister`** (the only sanctioned cross-tenant list), **ignoring `CONVENTIONS_TENANT_IDS`** so that emptying the allowlist (the rollback) never stops protection; per tenant it does one `listDocumentRefs('conventions')` and skips cheaply when there are none (tested with a tenant that is off the allowlist and has a leftover profile). Each re-stamp has a per-call timeout and a per-tick cap, and backs off while the embedder is failing. **This protective reconcile runs even with `CONVENTIONS_ENABLED` off** (generation stops; protection does not), so a flag-off profile cannot go stale or outlive its container. A skipped (guard) cycle logs the reason and increments `conventions_reconcile_skipped_total`.
- `PurgeProfiles` use case (all, or one container; the single entry point for purge, incident and rollback; it sets the run epoch/cancel flag first so an in-flight run cannot re-publish, tested), invoked by an operator script a bundled CLI `apps/server/src/tooling/conventions-purge-cli.ts` (prints per-tenant deleted counts and writes an audit log line; `--dry-run` supported) (the `rewrap-project-secrets-cli.ts` pattern, run through a `pnpm` script or `docker compose exec`) that builds the use case from the composition root, loops tenants with a per-tenant `SET LOCAL` (never a bypass role; tested: purge for tenant A never touches B), and **works with the flags off**, documented in `docs/ops/hosting.md`
  **in this phase** with: flags and the **`docker-compose.yml` env allowlist** step that `hosting.md` requires for
  every switch (a flag set in Doppler would otherwise silently not reach the container), a **startup log line
  printing the effective flag/allowlist values**, purge and verification queries, and the policy that
  `convention_run` rows are kept so a re-enable resumes.
- Additive: a hard `llm_enrichment=false` override for `source='conventions'` in `indexing/` (test with a tenant default of true) and `sourcePolicyDefault('conventions')`; `CallSite` literals `conventions_naming`, `conventions_discovery` (fixing `call-site.ts`'s stale "exactly EIGHT literals" comment) in `llm-usage/` and `accounts/.../contract.ts` `CallSiteDto` (parity test).
- Delete the Phase 1 spike runner. `conventions` registers in the topological migration order, so the table exists on every deployment (additive); add the conventions migration directory to `migrate.test.ts` (it hard-codes per-module dirs), and wire the package into `apps/server` as `projects` was: `package.json` dependency, tsconfig reference, `pnpm-lock.yaml`, and the self-hosted bundle's migration-directory list (a miss fails only in the built image).
- Migration number checked against the in-flight project-onboarding migrations; rollback leaves `convention_run` in place
  (additive, harmless). Check `packages/admin` has no exhaustive `Record<CallSiteDto, …>` label map for the new literals.

**Tests (≈10 unit, 3 integration, 0 e2e):** *Unit:* render (length, labels, hostile-filename escaping), publish idempotence, failed lookup → unpublish not default (incl. "sensitivity raised, then lookup fails"), re-publish trigger, flag-off still runs the protective reconcile but not generation, startup log line, metric label bound, orphan diff incl. the guard and the two-empty-cycle rule, policy default,
`CallSiteDto` parity, `PurgeProfiles` scoping. *Integration (rule 10 guard; each justified by a distinct adapter or
data-safety path):* (1) Postgres store: RLS and migration idempotency; (2) publish → replace → delete through the real
`DocumentIngest` with fault injection at every write step (the law), atomic replace, RLS and project-deletion removing the profile (sensitivity inheritance stays a unit assertion; one real-DB assertion that stored chunks carry `llm_enrichment=false` under a tenant default of true; the persisted missing-cycle counter surviving a restart; the missing-row recreation; and that the `DocumentIngest` caller paths — webhook, connectors, API — cannot set `source='conventions'`);
(3) `PurgeProfiles` against real data (destructive; under the guard).
**Observability & rollback:** `conventions_runs_total{outcome}`, `conventions_reconcile_failures_total`, and a
bounded gauge `conventions_oldest_profile_age_seconds{tenant}` measuring time since the **last successful check or run** (unchanged commits legitimately never republish), over allowlisted tenants only, plus a liveness gauge `conventions_last_successful_tick_timestamp`; both alert rules are written in `hosting.md` now (plus one rule on sustained `daily_cap_reached`/`budget_exceeded`/`llm_degraded`) with a named evaluator (the operator's own Prometheus where one exists; **on dogfood, a documented SQL/log check run after each phase**, since `hosting.md` has no alerting infrastructure), plus rules for sustained `reconcile_skipped`/`tick_failures`, and the age alert is suppressed when `CONVENTIONS_ENABLED` is off, plus a rule for a tenant with allowlisted containers and zero profiles after N hours. Outcomes add `daily_cap_reached`. Logs carry redaction counts and pattern kind only, never the value (tested). Outcomes include `skipped_too_large` and `publish_unavailable` (fail-closed). One structured **run-summary log line** (tenant, container, run id, outcome, estimated tokens) per run; redactions are logged and counted. The startup log line also prints `CONVENTIONS_LLM_ENABLED`, the budget and the daily cap. Rollback = flag off + `PurgeProfiles`; **a code revert alone is not rollback after Phase 2** (the protective reconcile would stop), so purge first, then revert.
**Laws:** the Phase 2 law (failure injection includes "sensitivity raised, then lookup or re-stamp fails"); mutation proven. Also tested: no other writer can produce `source='conventions'`, and the secret-prefix parity test lives in `apps/server` tests (the only place that sees both modules).
**Acceptance:** with the flag and allowlist on in a test instance, a deterministic-only profile is published,
replaced atomically, never less restrictive than its container, and removed with the container; `PurgeProfiles` is
tested and documented; the compose allowlist step is done.

## Phase 3 — LLM naming, discovery and verification (PRD Unit 3; the high-risk unit)

**Why next:** the product value and the main risk. Depends on Phase 2 and the project policy tier.

- **Go/no-go gate first.** A time-boxed offline experiment on the Phase 1 evidence for this repository against the
  real model, with `docs/` excluded from the input (see Phase 6 contamination rule); the owner judges precision
  against `docs/rules/architecture.md` (M2). Record it in the PRD decision log. A clear miss stops the plan here.
- New `enrichment/` arm `ConventionAnalyst` (precedent: `ConflictJudge`, port `enrichment/domain/ports.ts:123`,
  implementation in `adapters/llm/enricher.ts`), the only `ChatModel` caller for this feature, on the **shared
  instance** (A5), with bounded plain-DTO input. Schema-validated, closed-form output (decision 2).
- `VerifyClaims` (**new code**; no existing helper verifies evidence refs): refs resolve to file **and** line range;
  ≥2 distinct exemplar files; measured-contradiction downgrade; closed-form and claim-text rules; redaction of LLM
  output (decision 3); evidence paths pass excludes.
- `GenerateProfile`: resolve effective policy **before** any LLM call via `ContainerIndexingPolicyResolver`
  (`indexing/src/domain/ports.ts:884`) **with source `code`** (decision 5). Policy is **re-resolved before every LLM call, including each retry** (a flip to "no LLM" mid-run stops the run). Policy off or lookup error →
  deterministic-only profile ("pattern naming skipped by policy"). An LLM error, timeout or malformed output (after
  ≤2 retries) → deterministic-only profile labelled "pattern naming unavailable (llm_degraded)" **in the document
  itself** plus a structured log (container, reason, run id), and states plainly whether content was sent to an LLM.
  Call `tenantId` comes from the server-resolved tenant only (`spec-tenancy.md` §4). Gated by `CONVENTIONS_LLM_ENABLED`.

**Tests (≈22 unit, 1 integration, 1 e2e):** *Unit:* R5 (N=3, length cap); R6 boundaries (0 and 6 refs, invalid
kind/confidence); R7; R8; R9 (unresolved file, out-of-range line); R10 (1 vs 2 files); R11 (exact 10%, just-below,
tie); **claim-text accept/reject table** and an adversarial corpus; **output-side redaction** (model echoes a planted
secret; entropy false positives); R17 negative (policy off, lookup throws, project-owned container → zero
`ChatModel` calls) **and positive** (a project-owned container whose policy allows the LLM reaches the model, the
resolver having been called with source `code`; and the composition root's `projectSources` contains every source type that produces code containers); LLM error
and timeout → `llm_degraded` with the deterministic profile intact; `skipped_by_policy` vs `llm_degraded`; R18
(`.env`, `*.pem`, `id_rsa`, `credentials.json`, nested and case-variant paths, container excludes, a secret inside
ordinary source); malformed output retried twice then **`llm_degraded`** (deterministic-only profile, never `failed`); injection fixture is a **recorded real-model
response** asserting the verifier's disposition (model resistance is a manual evaluation, stated). *Integration
(one):* the arm through the **real provider adapter replaying HTTP-level fixtures** recorded from feihoa
(provenance: model and version; refresh procedure; **fixtures keyed by prompt hash, mismatch fails the test**; CI
never calls a live model), asserting usage rows with the new `call_site`. *E2E (one, embedder pinned as in Phase 5):* sync via a `RunDueSyncs` tick on the committed fixture, then the profile is generated through the **operator CLI `apps/server/src/tooling/conventions-run-cli.ts`** (the public entry point for rule 8; it is also R21's manual-regenerate entry, introduced here rather than in Phase 4, and it still honours R17/R20) on the committed fixture `packages/conventions/test-fixtures/knowhow/` (shared with Phase 6), then read the profile through MCP `knowhow_search`; recorded LLM. All DB tests under the rule 10 guard.
**Observability & rollback:** `conventions_claims_total{kind,disposition}`, `conventions_llm_tokens_total{call_site}`,
`conventions_runs_total` gains `llm_degraded{reason}` and `skipped_by_policy`, with the policy-skip split mirrored
from `indexing_llm_skipped_total{reason=policy|fail_closed}` (a sustained `fail_closed` rate is an alert).
**Rollback is not "no data change":** `CONVENTIONS_LLM_ENABLED=false` stops new LLM runs, but already-published
claims stay searchable. The **incident procedure** (in `hosting.md`): flag off → `PurgeProfiles --container` (or
re-publish deterministic-only) for affected containers → confirm via the usage ledger by `call_site` that no further
requests were sent; used for a redaction failure or a poisoned claim.
**Laws:** the Phase 3 law; mutation proven.
**Acceptance:** the e2e passes; a failing lookup yields zero LLM calls including for a project-owned container; M1 holds on the fixture (the M1 verifier is a Phase 3 unit test; Phase 6 reuses it); a planted secret never leaves; the go/no-go record exists.

## Phase 4 — Triggering, budget, scheduler (PRD Unit 4)

**Why next:** generation must be bounded and automatic before it is safe to leave on. Depends on Phase 3.

- `ShouldRegenerate` (pure): content-fingerprint change ≥ 5% (from the reader's per-document hashes, metadata only,
  never full content) or a changed manifest, once per 24 h, a sensitivity change (Phase 2). **Manual regenerate
  (R21) is the operator CLI `conventions-run-cli.ts` from Phase 3** (no HTTP route in v1); it bypasses the thresholds
  but never R17/R20 or the daily cap.
- Budget (A9): per-run token tally with a pre-call estimate and clean abort keeping the previous profile; a **per-tenant daily token cap** (constant) summed from the estimates in `convention_run`; a **per-call timeout and output-token cap** plus a wall-clock bound per run via `withTimeout` (outcome `timed_out`); `withTimeout` does not cancel work, so each run carries an **epoch/cancelled flag checked before every LLM call and before `PublishProfile`** (tested: a timed-out run never publishes). The pre-call estimate is written to the row **before** each call and failed/reclaimed rows count toward the daily sum, with a margin on the estimate.
- `ConventionsScheduler` copying `reconciliation-scheduler.ts`'s shape (A6): in-flight tick guard, sequential across containers
  and tenants (a global bound of one run), a container's error never stops the tick, tick-level failure counter.
- **Stuck-run recovery:** a `running` row older than its lease is marked `failed` at startup and each tick
  (counter `conventions_runs_reclaimed_total`).
- `conventions.config.ts` under its own namespace (rule 13): the flags, allowlist and token budget only.

**Tests (≈14 unit, 1 integration, 0 e2e):** *Unit:* trigger table (4%/5%/6%, manifest, 23h59/24h, sensitivity change,
manual); budget at-limit and single-call-exceeds-remaining; daily cap; tenant A's spend never blocks tenant B; a timed-out run never publishes; the estimate is written before each call; failed and reclaimed rows count toward the daily sum; a slow but heartbeating run is not reclaimed; **R21 negative (manual on a no-LLM
container makes zero calls and still stops at R20)**; stuck-run lease; error isolation; global bound of one; a fake
clock (no sleeps). *Integration (two, rule 10 guard):* (1) the tick against the real store; (2) the cap sum with two tenants, UTC day rollover and lease reclaim (one adapter, `convention_run`). Unit adds a daily-cap rollover case with a fake clock.
**Observability & rollback:** outcomes `unchanged`, `budget_exceeded`, `timed_out`; `conventions_run_duration_seconds`;
`conventions_scheduler_tick_failures_total`; `hosting.md` runbook extended with the pause procedure (flag/allowlist),
stuck-run recovery, and the stale-profile alert.
**Laws:** the Phase 4 law (stated in its bounded form: no run exceeds its budget by more than one call, and a tenant-day by more than one run's budget, per A9); mutation proven.
**Acceptance:** an unchanged commit never starts a run; a budget abort keeps the previous profile; a killed run does
not block the next; **enrichment latency during a profile run on the dogfood host stays within a stated bound**
(assumption: p95 enrichment call latency ≤ 2× its idle baseline, taken from the existing LLM latency metric in
`llm_usage_log`; method: timed run on the dogfood host), measured from operator-side SQL on the ledger, not module code), **and search-time HyDE and answer-synthesis latency (they share the gate)**, else the run is paused (allowlist emptied) and the priority-lane follow-up opens.

## Phase 5 — Exposure through existing tools (PRD Unit 5)

**Why next:** agents are the primary user, so this is the value path. Depends on Phase 2 (3 for real profiles).

- **No change to `CandidateHit` or other shared result DTOs** (architecture "Designing for extraction": add a narrow
  port, do not widen a shared one for one caller). A new narrow `indexing/` port `ContainerProfileLookup`: given a
  tenant, access level and a page of result **`ref` ids** (`CandidateHit.ref`; indexing resolves chunk, proposition or fact to its document internally), return the profile's stable document id (`documents.id`
  survives the upsert; chunk ids regenerate on every write), **only if the caller can retrieve it** (sensitivity
  rank), batched per result page. Summary (RAPTOR) hits span documents, so they get **no pointer**. The lookup short-circuits when the allowlist is empty or the caller's tenant is not on it (a de-allowlisted tenant with leftover profiles gets no pointer or instruction; tested), uses a `SET LOCAL statement_timeout` as well as the `withTimeout` race (a race cancels nothing), is tested for chunk, proposition and fact refs, or the page has no `code` hits, is one indexed query by ref ids (no per-hit join), takes the profile `source` string from the composition root (so `indexing/` does not hard-code a consumer), and is wrapped in `withTimeout` and **degrades to "no pointer" on error or slowness; it never fails or slows a search**; failures are logged and counted (`conventions_pointer_lookup_failures_total`).
- `search/app` consumes it through a thin port; `mcp-server`'s `suggested-next.ts` (`packages/mcp-server/src/domain/`)
  takes a profile pointer in an extended signature; `tool-registrations.ts` (`.../adapters/http/`) gains the
  instruction and the "derived, unreviewed data" statement. **Both are gated by `CONVENTIONS_ENABLED`** so a flag-off
  deployment neither emits the pointer nor tells agents to fetch an unmaintained profile.
- Amend `spec-search.md`, `spec-mcp-server.md`, `spec-axi.md` (noting the `knowhow-axi` exclusion).

**Tests (≈9 unit, 2 integration, 0 e2e):** *Unit:* pointer with/without a profile; omitted for another tenant and
for a caller below the profile's sensitivity; no pointer for a summary hit; flag-off → no pointer and no instruction; lookup throws or times out → search unaffected, no pointer; stale pointer (profile purged before fetch); description string; the port with fakes. *Integration (rule 10 guard):* (1) an **other-tenant caller on real RLS** gets no pointer, and a profile of a container holding one `confidential` file is invisible to an `internal` caller in search and `knowhow_fetch`; (2) search over a real store
with a **pinned named embedder** (and a stated fallback procedure if ranking drifts) asserts "conventions of X"
returns the profile in the top 3 (R22), plus the lookup respecting access level.
**Observability & rollback:** additive; flag off removes pointer and instruction; the one new counter is `conventions_pointer_lookup_failures_total` (a broken pointer path is otherwise invisible).
**Laws:** the Phase 5 law; mutation proven.
**Acceptance:** a code search in a profiled container returns a pointer only to authorised callers; R22 passes.

## Phase 6 — Evaluation and enablement (PRD Unit 6)

**Why here:** it measures the whole feature on real data and decides enablement. Depends on 3–5.

- Commit the 10-task set, a **pre-registered correction rubric** and a **rubric for matching a rediscovered rule**
  (M2); run repeated runs per arm, rater blinded where possible; state the minimum sample behind M2's 80%.
- **M2 contamination rule:** the indexed input for the evaluation **excludes `docs/rules/architecture.md` and
  `docs/`** (container excludes), and an automated check, itself tested, asserts those paths are absent from the
  evidence and exemplars before the run counts.
- **Rule 10:** the automated M1 check and the golden check on the committed fixture run **only in the dedicated test
  database**; the dogfood run is a **deliberate write to the dogfood tenant, outside the test suites** (no suite points at the dogfood DB).
- Generate the profile on the dogfood tenant (this repo, indexed from `~/knowhow-mirrors/knowhow`); the owner judges
  M2 and M3; run the **ordinary-query regression** from decision 1.
- Record M1–M4 and R22 in the PRD decision log; update PRD status; enable beyond the allowlisted tenant only after
  the owner records the verdict.

**Tests (≈3 unit, 1 integration):** *Unit:* the M1 verifier and the contamination check (the only new logic).
*Integration:* the golden evidence check on the committed fixture, under the rule 10 guard. The evaluation itself is
a documented procedure, not a suite.
**Observability & rollback:** the Phase 2–4 metrics; rollback = flags off / allowlist emptied.
**Laws:** none (evaluation); covered by 3 and 4.
**Acceptance:** M1 = 100%, M2 and M3 meet the Phase 0 thresholds with the owner's signed verdict and no
ordinary-query regression; otherwise the shortfall is reported and the allowlist stays empty.

## Security review

- **S1 — Code to an LLM.** Policy resolved before every call, with the container's own source, fail-closed (R17,
  Phase 3 law incl. project-owned containers, composition-root assertion); container excludes and content-based
  redaction on excerpts and output; own `call_site` for audit. Residual: excerpts already sent cannot be recalled.
- **S1 residual:** prefix patterns and an entropy scan miss non-prefixed secrets and PII (YAML passwords, internal hostnames); sensitivity inheritance limits who reads a profile, not what the provider receives. Mitigation: excerpts are restricted to identifier-level evidence (names, paths, import specifiers), not raw lines.
- **S2 — Persistent poisoning of agents.** Closed-form claims, deterministic text constraints and an adversarial
  corpus, evidence must resolve, discovered idioms in an "unreviewed" section, derived-data statement; the human-
  approval alternative is the owner's call before Phase 5. This replaces revision 1's wrong claim that the worst
  case is a dropped claim.
- **S3 — Disclosure.** RLS on the new table; documents inherit via `DocumentIngest`; **scopes are not an access
  boundary** (query access is sensitivity rank), so the control is the profile's sensitivity being the container's
  most restrictive, failing closed, re-published through `indexDocument`; the pointer applies the same sensitivity
  check as retrieval.
- **S4 — Privilege.** No new HTTP surface or CASL subject in this plan; manual regenerate and purge are operator-only
  through the composition root.
- **S5 — Resource exhaustion and cost.** Reader and parse caps and timeouts; per-run and per-tenant-daily token
  budgets; a global bound of one run; the shared LLM gate (latency measured, Phase 4); the allowlist bounds who can
  incur cost at all.
- **S6 — Trust misinterpretation.** Labels and confidence per claim; trust tier decided in Phase 0.
- **S7 — Injection and rendering.** Parameterised SQL; claim text is plain text: no HTML, **no markdown links or
  images** (an image load could exfiltrate data) — enforced in the claim-text rule.
- **S8 — Evidence path leakage and secrets in evidence.** Paths pass the container's excludes; content-derived
  evidence is redacted from Phase 1, so nothing secret-bearing reaches a Phase 2 publish.

## Compatibility & rollout

- **Additive.** New module, one table, a new `documents.source` value (verified unconstrained), two `CallSite`
  literals (no CHECK; `CallSiteDto` parity test), new indexing ports (existing ports unchanged), an extended
  `suggested_next` signature and a tool-description sentence (both flag-gated), env vars (`CONVENTIONS_ENABLED`,
  `CONVENTIONS_LLM_ENABLED`, `CONVENTIONS_TENANT_IDS`, the token budget). No shared result DTO changes.
- **Known behaviour change (decision 1):** profile chunks enter general search for allowlisted tenants. Phase 6
  measures it before wider enablement.
- **Order:** Phases 1–2 ship dark (`CONVENTIONS_ENABLED=false`, empty allowlist) → 3 behind the LLM flag → 4 scheduling
  for the dogfood tenant only (the allowlist makes per-tenant rollout and rollback real) → 5 exposure → 6 evaluation
  decides enablement. Rollback at every step is the flag or the allowlist; purge is a named, tested step; LLM-text
  incidents follow the Phase 3 procedure.
- **Flag off after use:** profile documents stay searchable until purged; the pointer and tool instruction are
  removed with the flag; the generation scheduler does not run but the **protective reconcile does** (sensitivity re-check, orphan removal), and `PurgeProfiles` remains the full rollback (the startup log line shows the effective state); the policy check never depends on the flags.
- **Failure containment:** a failing run keeps the previous profile; a failing policy lookup fails closed; a failing
  LLM degrades visibly (`llm_degraded`) for that container only; a stuck run is reclaimed; a failing or empty
  container listing never purges profiles.
- **Dependency on in-flight work:** Phase 3 needs the project policy tier; if its scope changes the resolver, Phase 3
  is re-checked.
- **Docs sequencing:** spec, ADR 0011, `spec-modules.md` in Phase 0; `spec-llm-observability.md`, `spec-indexing.md`
  and the `hosting.md` runbook (flags, compose allowlist, purge, alert) in Phase 2, extended in Phases 3–4;
  `spec-search.md`/`spec-mcp-server.md`/`spec-axi.md` in Phase 5; `documentation_index.md` and `knowhow/CLAUDE.md`
  with each introducing phase.

## Appendix — Reuse map (verified in this codebase while drafting and in review)

| Need | Reuse | Location |
|---|---|---|
| Scheduler shape | `packages/reconciliation/src/adapters/scheduler/reconciliation-scheduler.ts` (copied shape, A6; `parseTenantIds` is already duplicated in two configs, so share one parser rather than add a third copy); `IntervalScheduler` evaluated and rejected (not an allowed edge) | `packages/indexing/src/adapters/scheduler/raptor-scheduler.ts`, `packages/connectors/runtime/src/adapters/scheduler/interval-scheduler.ts` |
| Module shape | `reconciliation/` | `packages/reconciliation/src` |
| Public indexing read ports (precedent) | `DocumentSummaryReader`, `ReconciliationSource`, `listCodeContainerManifestFiles` | `packages/indexing/src/domain/ports.ts` |
| Per-file import resolution | `CrossFileResolver`, `ResolvedImportEdge.toPath` | `packages/code-analysis/src/domain/ports.ts` |
| Off-loop parsing | `CodeAnalysisWorkerRunner.parseFiles` (wrapped, no callback) | `packages/indexing/src/app/resolve-cross-file-edges.ts`, `ports.ts` |
| Manifest guards | `manifest-size-guard.ts`, `safe-manifest-xml.ts` | `packages/code-analysis/src/adapters` |
| Publish and delete derived documents | `DocumentIngest` (`indexDocument`, `deleteDocument`, `listDocumentRefs`) | `packages/indexing/src/domain/ports.ts:65` |
| Effective policy, fail-closed | `ContainerIndexingPolicyResolver` (`ports.ts:884`), `ProjectAwarePolicyResolver`, `sourcePolicyDefault` | `packages/indexing/src` |
| LLM arm | `ConflictJudge` arm, `InstrumentedChatModel`, closed `CallSite` | `packages/enrichment`, `packages/llm-usage/src/domain/call-site.ts` |
| Tenancy RLS | `tenantIsolationRlsDdl`, `SET_LOCAL_TENANT_ID_SQL` | `packages/tenancy/src/index.ts` |
| Timeouts, fingerprints | `withTimeout`; `lengthPrefixed` | `packages/timeouts`, `packages/framing` |
| Secret prefix list (copied, parity test) | `sanitizeLastError` | `packages/connectors/runtime/src/domain/sanitize-last-error.ts` |
| Agent hints and tool text | `suggested-next.ts`, `tool-registrations.ts` | `packages/mcp-server/src/domain/`, `packages/mcp-server/src/adapters/http/` |
| Allowlist env pattern | `INDEXING_RAPTOR_TENANT_IDS` | `apps/server/src/config` |
| Metrics pattern | per-feature observability files | `apps/server/src/indexing-policy-observability.ts` |
| Test-DB isolation, boundary lint, laws | `tools/assert-safe-test-postgres.ts`, `tools/module-graph.json`, `.dependency-cruiser.cjs`, `@quodlex/lexlegis` | `tools/`, repo root |
| **New, no reuse found** | `VerifyClaims` (no evidence-ref verifier exists), entropy scan, package-level layering aggregation, per-run budget tally | `packages/conventions` |
