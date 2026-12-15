# Plan: Per-container indexing policy (turn off all LLM use on a container's content)

**Status: Phases 1-5 built and reviewed (2026-11-25); acceptance gaps closed (see "Acceptance close-out" and "Final documentation close-out").** Originally proposed 2026-11-24. Sequences the owner's requirement, stated in conversation
(no written PRD exists for this piece): "turn off LLM enrichments for particular projects — e.g. add
`chaptered` to knowhow without sending its data to an LLM that might steal my code", editable in the
admin UI — into 5 phases. "Project" in this plan means **one connector container** (a code repo,
Confluence space, Slack channel, GitHub repo, webhook container). Grouping containers into named
multi-connector projects is **Piece 2** (separate PRD + plan); this plan only leaves its seam.

Built against this repo's plan-format convention (recovered from `git show 82fb286^:docs/plans/
plan-extend-graph.md`: Scope → Assumptions → numbered Phases with Why first / deliverables / Tests /
Observability & rollback / Acceptance → Security review → Compatibility & rollout) and against
`docs/rules/architecture.md` (rules 3, 9–14: ports owned by domain, one table one owner, only plain
data across a port, separate narrow port per consumer, no deep imports) and
`docs/rules/rule-testing.md` (unit-heavy pyramid; fakes only at ports; integration against a real,
dedicated test Postgres per rule 10). Principle carried from `plan-create`: **a plan sequences, it
doesn't decide** — every call this plan had to make without a spec behind it is listed under
"Assumptions" and tagged *pending validation*.

## Why this is bigger than "add a toggle" (findings the plan is built on)

Verified in the code at planning time (file:line as of this date):

1. **Layer 1 (`enrichChunk`) is ungated** — `packages/indexing/src/app/ingest-pipeline.ts:232`
   calls it for every chunk unconditionally. The existing `enrichment_layer_config`
   (`layer2Enabled`/`layer4Enabled`, migration `0016`) cannot stop code leaving the process.
2. **The pipeline cannot know which container a document came from.** `IndexDocumentInput`
   (`packages/indexing/src/domain/dtos.ts:48`) has no container field; `sync-container.ts:~232`
   (`deliverPageEvents`) holds `containerKey` but does not pass it. `documents` has no container
   column either (`source_id` is `${connectorInstance}:${sourceId}` — `instance-identity.ts:18`; an
   instance is not a container).
3. **Five more LLM consumers read already-indexed content, not the ingest call:**
   RAPTOR (`BuildRaptorTree` → `raptorStore.loadChunkVectors(tenantID)`, a tenant-wide read,
   `build-raptor-tree.ts:~96`, `pg-raptor-store.ts:73`), community summaries (`DetectCommunities`
   → `enricher.summarizeCommunity`, `detect-communities.ts:243`, fed entity names/types and member
   summaries), reconciliation (`ConflictJudge`, `reconciliation-sweep.ts`, fed via
   `ReconciliationSource.getFactWithContent`), and — **new finding, missed in the earlier
   analysis** — two **query-time** paths: `SynthesizeAnswer` (search/wiki "Ask") and wiki's
   `PageSynthesizer` (`packages/enrichment/src/adapters/llm/answer-synthesis.ts`,
   `page-synthesis.ts`) send retrieved chunk text to the LLM (`WIKI_ANSWER_SYNTHESIS_ENABLED`).
   Without Phase 5 the guarantee "no content of this container reaches an LLM" is **false** whenever
   synthesis is enabled.
4. **Resolver failure currently fails open** — `index-document.ts:~132-141` falls back to
   `defaultEnrichmentLayerConfig` (LLM on). For this flag it must fail closed.
5. **Code-language AST entity extraction makes zero LLM calls** (`index-document.ts:~243`
   comment; `plan-code-ast-analysis.md` Phase 3). "LLM off" must not disable it.
6. **`ingest_fingerprint` dedup** (`domain/dedup.ts`, `INDEXING_SKIP_UNCHANGED`, shadow-only today)
   hashes `contextDefaults` but not the effective enrichment policy; a policy flip must invalidate it.

## Scope

**In scope**

- A per-container indexing policy `(tenant, source, containerKey)` with fields `llmEnrichment`
  (master switch; off ⇒ Layers 1, 2, 4-LLM-path, RAPTOR, community summaries and reconciliation
  judging and query-time synthesis (Phase 5, built) never see the content), `layer2Enabled?`,
  `layer4Enabled?`. This is not an absolute guarantee: it covers the LLM call paths that the code and
  `apps/server/src/llm-consumer-policy-guard.test.ts` enumerate, and the residual limits below remain.
- A tenant-level default `llmEnrichment` for containers with no policy row ("LLM enrichment for new
  containers"), so a forgotten row cannot leak.
- Policy settable **before the first sync** of a not-yet-added container (the `chaptered` case).
- Fail-closed resolution; the flag persisted so `ReindexDocument` and the batch jobs honour it.
- Admin-UI editing (new CASL subject, accounts wrappers + HTTP routes, `packages/admin` screen).
- Spec amendments and an exhaustive "every LLM consumer honours the flag" guard test.
- A documented, explicit resolution order that Piece 2 plugs into (below).

**Out of scope** (and where it's tracked)

- Named multi-connector **projects** and adding/removing connector containers from the UI — Piece 2
  (PRD to be written next; this plan only reserves the `project` layer in the resolver).
- Moving env-declared connector config to the DB — Piece 2.
- **Purging LLM-derived artifacts already written** (propositions, chunk prefix metadata, entities)
  when a policy is flipped off after the container was indexed. Flip-off stops *future* calls and
  excludes content from batch jobs; remediation for existing data is a `ReindexDocument`/full
  re-sync. A "purge derived data" action is a named follow-up, not built here.
- Choosing a different (local) LLM provider per container — ADR 0008's `INDEXING_LLM_PROVIDER`
  already covers provider routing at deployment level.
- Query-time HyDE/query rewriting — sends only the user's query, never corpus content (re-verify in
  Phase 5's first task; if it turns out to include retrieved text it moves into Phase 5's scope).
- Tenant/source default editing UI for sources other than `code` in the existing Enrichment screen.

## Resolution contract (normative for this plan; Piece 2 builds on it)

For each field in `{llmEnrichment, layer2Enabled, layer4Enabled}` the effective value is the first
defined value, highest priority first:

1. **Container override** — row in `container_indexing_policy` for `(tenant, source, containerKey)`.
2. **Project policy** — *Piece 2; always absent in this plan.* The pure resolver takes it as an
   optional layer (`undefined` here), so Piece 2 adds a store lookup and a port argument.
3. **Tenant default** — `tenant_indexing_default.llm_enrichment_default` for `llmEnrichment`; for
   `layer2/4`, the existing `enrichment_layer_config(tenant, source)` row (migration `0016`).
4. **Source default** — `defaultEnrichmentLayerConfig(source, language)`; `llmEnrichment` defaults
   `true` (today's behaviour).

Derived gates: Layer 1 runs iff `llmEnrichment`; Layer 2 iff `llmEnrichment && layer2Enabled`;
Layer 4 LLM path iff `llmEnrichment && layer4Enabled`; AST Layer 4 path independent of
`llmEnrichment` (finding 5); RAPTOR, community summaries and reconciliation judging iff the
**document's persisted stamp** `documents.llm_enrichment` is true; query-time synthesis would use the
same stamp (Phase 5, built; absent stamp = flagged).

**Fail-closed rule:** if policy resolution throws or times out, the call is treated as
`{llmEnrichment:false, layer2:false, layer4:false}`, the document is stamped `llm_enrichment=false`
and **not** dedup-stamped, a structured error is logged. (Safe direction: enrichment is additive,
and the next re-ingest repairs it.)

## Assumptions this plan makes (flagged, not decided — *pending validation*)

- **A1.** Tenant default `llmEnrichment` = `true` for existing and new tenants (preserves current
  behaviour; an operator who wants "off for everything new" flips it). Alternative: default `false`
  for new tenants — rejected here because it silently degrades search quality for everyone.
- **A2.** A container override beats the tenant default **in both directions** (not "narrow-only"
  like sensitivity): an admin may explicitly allow LLM on a container when the tenant default is off.
- **A3.** The flag is persisted as denormalised columns on `documents` (`container_key`,
  `llm_enrichment`) stamped at ingest and bulk-updated in the same transaction as a policy write,
  rather than joining the policy table at every batch-job read. Reason: RAPTOR/reconciliation
  read hot paths and `documents` is already indexing-owned (rule 11).
- **A4.** Documents indexed **before** this ships have `container_key = NULL`, are not retroactively
  matched to a policy, and keep `llm_enrichment = true`. The admin screen reports an
  `unstampedDocumentCount` per source and tells the admin to run a full re-sync after setting a
  policy on an already-indexed container. No backfill migration (container identity is not derivable
  from `source_id`).
  **Deviation (code review, 2026-11-24):** `setTenantDefault` DOES re-stamp (bounded batches, default
  row first, `stampsPending` reported) every document with no policy row that sets `llm_enrichment`,
  *including* legacy `container_key IS NULL` rows. They cannot be matched to a policy, and with the
  default off the safe direction is off; leaving them `true` was a fail-open leak. Containers with a
  policy row are untouched; deleting a policy re-stamps to the effective default as before.
- **A5.** `IndexDocumentInput` gains an **optional** `containerKey?: string` (additive, rule 10 plain
  data). Callers that omit it (none after Phase 2) resolve with no container layer.
- **A6.** Webhook containers use the `webhook_container.id` UUID string as `containerKey`
  (`deliver-push-events.ts` already carries `containerRef`).
- **A7.** The admin UI takes free-text `containerKey` + a source select (so a not-yet-added repo can
  be pre-configured), with suggestions from the existing connector-health list.
- **A9.** Community summarisation excludes an entity if **any** document supporting it is flagged
  (conservative; a security-relevant design call this plan makes, to be confirmed or tightened by
  Phase 3's Task 0 trace).
- **A10.** Policy matching is **exact, case-sensitive, whitespace-trimmed string equality** between
  the policy's `containerKey` and the key the runtime passes (the connector config's container
  `key`; the webhook container id). No fuzzy or prefix matching — an admin must be able to tell
  precisely what a row covers. Because a non-matching key silently falls through to the tenant
  default, the plan adds match verification (Phase 4) and recommends tenant default `false` for any
  tenant using this to protect private code (see Phase 4 copy). A per-tenant cap of 1 000 policy rows
  is an assumption (no spec fixes one).
- **A8.** Synthesis exclusion (Phase 5) is in scope because the stated goal is "data never reaches an
  LLM". It requires search results to carry the document flag — a `search/`/`mcp-server/` DTO
  widening. **CONFIRMED by the owner (2026-11-25): Phase 5 is in scope and the additive widening of `search/`
  DTOs is approved.** (Phases 1-4 shipped before the confirmation; their admin copy said so until Phase 5
  landed, and has since been rewritten.)

## Phase 1 — Policy model, schema, ports (no behaviour change)

**Why first:** every later phase reads or writes this model; nothing here changes ingest, so it can
merge and deploy dark.

- `packages/indexing/src/domain/container-indexing-policy.ts` (new, pure): `PolicyLayer`,
  `EffectiveIndexingPolicy`, `resolveEffectivePolicy({container?, project?, tenant, sourceDefault})`
  implementing the contract above. Extends `enrichment-layer-defaults.ts` (reuse
  `defaultEnrichmentLayerConfig`; do not fork it).
- Migrations `0021_create_container_indexing_policy.sql` (`tenant_id, source, container_key,
  llm_enrichment BOOLEAN NULL, layer2_enabled NULL, layer4_enabled NULL, updated_at`,
  PK `(tenant_id, source, container_key)`, RLS verbatim from `0016`), `0022_create_tenant_indexing_
  default.sql` (`tenant_id PK, llm_enrichment_default BOOLEAN NOT NULL DEFAULT true`, RLS), and
  `0023_add_document_container_policy_stamp.sql` (`documents.container_key TEXT NULL`,
  `documents.llm_enrichment BOOLEAN NOT NULL DEFAULT true`, index `(tenant_id, source, container_key)`;
  additive/expand-only).
- Ports in `domain/ports.ts` (rule 14: one per consumer): `ContainerIndexingPolicyResolver`
  (`resolve({tenantId, source, containerKey?, language?}) → EffectiveIndexingPolicy`, consumed only
  by `IndexDocument`/`ReindexDocument`; the project layer lives only as an optional argument of the
  pure `resolveEffectivePolicy` — Piece 2 widens the port when it needs to, not before) and `ContainerIndexingPolicyAdmin`
  (`get/list/set/delete` container policy, `get/set` tenant default, `countUnstamped`; consumed only
  by `accounts/app`). Export both from `packages/indexing/src/index.ts` (barrel, rule 14).
- `adapters/postgres/pg-container-indexing-policy-store.ts` implementing both ports, same
  `(pools, tenantResolver)` + `withTenantScopedConnection` shape as
  `pg-enrichment-layer-config-store.ts`; its tenant layer delegates to the existing
  `PgEnrichmentLayerConfigStore.resolve` rather than re-implementing it. `set` is one atomic upsert
  **plus** `UPDATE documents SET llm_enrichment=… WHERE tenant_id AND source AND container_key` (A3).
  The policy row and the first batch commit together; a large container's remaining rows are updated
  in bounded batches (e.g. 5 000) by a loop inside the same use case, each batch its own short
  transaction, so one admin request never holds a long lock — the policy row is written **first**, so
  new ingests are already protected while older rows catch up, and the response reports
  `stampsPending` until the loop completes.

**Tests:** unit — `resolveEffectivePolicy` truth table (every layer present/absent, both directions
per A2, project layer ignored when absent, master-off forces L1/2/4 off); fake-port tests for the
admin use of the store contract. Integration (one, real Postgres per rule-testing 7/10) — store
round-trip, RLS isolation across two tenants, `set` writes the policy row first, then stamps matching `documents` rows in bounded
batches (test with a batch size of 2 over 5 rows), reports `stampsPending` until done, and leaves
non-matching rows (other container, other tenant) untouched; unit test the batch loop's termination
and resume-after-partial-failure with a fake store. No e2e.

**Observability & rollback:** none beyond migration logs (no runtime behaviour). Rollback: migrations
are additive; revert the code, leave the tables.

**Acceptance:** `pnpm` unit + the one integration suite pass; `resolveEffectivePolicy`'s truth table
test asserts the four-layer order; nothing in `apps/server` references the new ports yet.

## Phase 2 — Ingest plumbing and the Layer 1/2/4 gates

**Why next:** this is the actual privacy gate for new content and the only phase that touches the
connector-facing contract; Phase 3's batch jobs rely on the `documents` stamp it writes.

- Widen `IndexDocumentInput` with optional `containerKey` (A5). `connectors/runtime`:
  `sync-container.ts` (`deliverPageEvents`) passes `containerKey`; `deliver-push-events.ts` passes
  `containerRef` (A6). Update `spec-connectors.md` text where it says the runtime hands "contextDefaults"
  only.
- `IndexDocument`/`ReindexDocument` (and `document-ingest-service.ts`) replace the
  `EnrichmentLayerConfigResolver` call with `ContainerIndexingPolicyResolver` (existing port stays
  exported — `accounts` still uses its admin side). **Fail closed** (replace the catch at
  `index-document.ts:~132`); log `indexing: policy unresolved, failing closed` with tenant/source/
  containerKey/error.
- `ingest-pipeline.ts`: gate `enrichChunk` (L232) behind `policy.llmEnrichment` — when off, embed raw
  content with empty prefix metadata and **do not** call `logEnrichmentFailure` or set
  `degradeSignal` (a deliberate skip is not a degrade; `stampBlockReason` must not treat it as one).
  Layer 2 gate becomes `llmEnrichment && layer2Enabled`; Layer 4 LLM path likewise; AST path
  unchanged (A-finding 5, with an explicit test).
- Persist: `buildStoredMetadata`/`DocumentWrite` + `pg-document-store.ts` upsert write
  `container_key` and `llm_enrichment`. `ReindexDocument` reads the container key back from the
  `documents.container_key` column (single source of truth — no second copy in the reindex-defaults
  metadata key), re-resolves the **current** policy (not the stored stamp), then re-stamps.
- `domain/dedup.ts`: add the effective policy to `computeIngestFingerprint` inputs; in
  `ingest-pipeline.ts:576` `stampBlockReason`, add a `policy_unresolved` reason (fail-closed ingests
  are never dedup-stamped).

**Tests:** unit-heavy — pipeline with a fake `Enricher` recording calls: `llmEnrichment:false` ⇒
zero `enrichChunk`/`extractPropositions`/`extractEntities` calls for markdown, thread and non-AST
code; AST-covered code still produces static entities; resolver throws ⇒ zero calls, stamp `false`,
no fingerprint; policy flip changes the fingerprint; `containerKey` threads from runtime fakes.
Contract tests extended for the widened `IndexDocumentInput` (old shape still accepted). One
integration test: real-Postgres ingest of a flagged container writes `documents.llm_enrichment=false`
and zero `llm_usage_log` rows. One e2e: sync a fixture code container with policy off through
`apps/server` wiring and assert the stub `ChatModel` received nothing.

**Observability & rollback:** per-decision structured log (existing `console.log` pattern at
`index-document.ts:~146`) gains `llmEnrichment`/`containerKey`/`resolvedFrom` (which layer won);
counter `indexing_llm_skipped_total{layer,reason=policy|fail_closed}` registered beside the
enrichment-degrade counters (verify the metrics module while implementing); **any sustained non-zero
`reason=fail_closed` rate is an alert condition** (the policy store is unreadable and documents are
being under-enriched and under-stamped), wired through the existing observability conventions.
Rollback: revert code; see "Compatibility & rollout" — old code ignores the policy and resumes LLM
calls.

**Acceptance:** with a policy row `(tenant, code, chaptered) llmEnrichment=false` and a fake
`ChatModel`, a full sync of that container produces zero `ChatModel` calls and indexed, searchable
chunks; a sibling container is unaffected.

## Phase 3 — Batch jobs and reconciliation (the riskiest phase)

**Why next:** Phase 2 protects new ingest, but RAPTOR, community summarisation and reconciliation
re-read *stored* content tenant-wide, so a flagged document still leaks there until they filter.

- **Task 0 (trace, deliverable is a short written finding appended to this plan):** confirm exactly
  how each job reads content — RAPTOR `SELECT_CHUNK_VECTORS_SQL` (`pg-raptor-store.ts`),
  `DetectCommunities.loadEntitiesById`/link sensitivities + `graphStore.detectCommunities()` (tenant-
  wide Leiden over AGE), `PgReconciliationSource.listFactIds/findConflictCandidates/
  getFactWithContent` — and how entities/links map back to a `documents` row (links carry
  `document_id`; entities are tenant-shared nodes).
- RAPTOR: `loadChunkVectors` joins `documents` and filters `llm_enrichment = true` (flagged chunks
  never enter clustering, so higher levels exclude them transitively; `clearSummaries` rebuild purges
  prior summaries that included them).
- Communities: new `CommunityStore` read returning entity ids whose supporting links come from any
  flagged document; those entities are removed from each assignment's `entityIds` **before**
  summarisation; an assignment left empty is skipped. Conservative rule (entity excluded if *any*
  supporting document is flagged) — validate against Task 0's finding. This also removes AST-derived
  code identifiers from flagged repos from LLM prompts.
- Reconciliation: `PgReconciliationSource` excludes facts whose chunk/proposition document is flagged
  from `listFactIds` and `findConflictCandidates`; `getFactWithContent` returns `null` for them
  (the sweep already handles `null`). `reconciliation/` itself is **not** edited (rule 11/14).
- **Guard test (lives in `apps/server`, the only place allowed to see every module's barrel; unit):**
  an exhaustive `Record<LlmConsumer, ConsumerGate>` where `LlmConsumer` is the union of method names
  across **all five** LLM-calling ports in `packages/enrichment/src/domain/ports.ts` — `Enricher`
  (`enrichChunk`, `extractPropositions`, `summarizeCluster`, `extractEntities`,
  `summarizeCommunity`), `ConflictJudge.judgeConflict`, `AnswerSynthesizer.synthesizeAnswer`,
  `PageSynthesizer.synthesizePage`, and `QueryRewriter` (its methods incl. `hypotheticalAnswer`) —
  built as `` `${Port}.${keyof Port}` `` template-literal keys so adding a method to any of those
  interfaces fails to compile until classified `gated | query-only | deferred(phase 5)`. A second
  guard asserts any new `ChatModel` consumer outside `enrichment/` is registered (the
  `InstrumentedChatModel` call-site list in `llm-usage/src/domain/call-site.ts` is the source of
  truth to key against). Plus a runtime test running each `gated` consumer against a flagged fixture
  with a recording fake and asserting zero calls.

**Tests:** unit with fakes for each job's input filter and the guard test; integration (real Postgres,
one per store) — RAPTOR read excludes a flagged document's chunks; community filter excludes an
entity linked from a flagged doc; reconciliation source omits flagged facts. No new e2e beyond
Phase 2's (extend it to run the batch jobs once).

**Observability & rollback:** each job logs `excludedByPolicy` counts per run (chunks / entities /
facts) so an operator sees the filter working; zero-exclusion on a tenant with policies is the alarm
signal. Rollback: revert code; summaries rebuilt on next run.

**Acceptance:** after a full sync + RAPTOR + communities + reconciliation run over a fixture with one
flagged and one normal container, the recording fake `ChatModel` has zero calls whose prompt contains
any flagged-container text (assert on substrings, not call counts alone).

## Phase 4 — Management plane and admin UI

**Why next:** shipped after the gates exist so the UI never promises protection the pipeline can't
deliver.

- `accounts/src/domain/authorization.ts`: new CASL subject `IndexingPolicy` (`read` for members,
  `manage` for admins — same shape as `EnrichmentLayerConfig`, `authorization.ts:~127-192`).
- `accounts/app`: `GetIndexingPolicies`, `SetContainerIndexingPolicy`, `DeleteContainerIndexingPolicy`,
  `GetTenantIndexingDefault`, `SetTenantIndexingDefault` — thin wrappers over
  `ContainerIndexingPolicyAdmin`, no logic of their own (pattern: `get/update-enrichment-layer-
  config.ts`); validate `source` ∈ known sources, `containerKey` non-empty/length-capped,
  `ValidationError` → existing `400 validation_failed` mapping.
- `accounts/adapters/http`: routes + `contract.ts` DTOs; client in `packages/admin/src/api/client.ts`.
- `packages/admin/src/screens/indexing-policy/` (Screen + Panel split, like `screens/enrichment/`):
  table of policies, add-row form (source select + free-text container key, A7, with the exact-match
  rule from A10 stated beside the field), **match verification**: the list response carries
  `matchedDocumentCount` per row (count of `documents` stamped with that `(source, container_key)`)
  and the UI shows a "No documents matched — check the container key" warning on any row with zero
  matches once that source has other stamped documents; the key field offers suggestions from
  distinct stamped `container_key`s and the connector-health container list (reuse
  `ListConnectorHealth`); the tenant-default switch carries copy recommending **off** when the goal
  is keeping private code away from a model, since only the tenant default protects a container
  whose key was mistyped or not yet seen; per-row LLM
  switch + Layer 2/4 switches (disabled when master off), `ds-badge` always
  with text (a11y rule from `ConnectorsScreen`), member-role viewers read-only, the standard
  loading/error/retry states. Copy states plainly what flipping does and doesn't do (A4/out-of-scope:
  existing derived data persists until re-sync/reindex; `unstampedDocumentCount` warning; and, until
  Phase 5 lands, "AI-generated answers in the wiki can still send this content to the model"). Add
  to `AppShell` nav. Use `@knowhow/ui` components and `_synthesisui/ds/knowhow/v3/GUIDE.md` tokens.
- Composition root wiring in `apps/server` (new store instance, resolver into `DocumentIngestService`
  /`ReindexDocument`, admin port into `accounts` wiring) — single place, rule 5.

**Tests:** unit — wrappers (forbidden for members, validation errors), HTTP handler mapping, screen
render states and optimistic-free save flow (no auto-retry of mutations, matching the Enrichment
screen's D12 convention). Integration — one `accounts/adapters/http` round-trip over real Postgres.
E2E (one, Playwright against the admin build): admin creates a policy for a not-yet-existing
container, a member sees it read-only. A11y: keyboard + `aria-live` toast assertions in the component
tests.

**Observability & rollback:** audit-style structured log on every policy write (who, tenant, source,
containerKey, before/after) — note `spec-licensing.md:354` records that no audit-log capability
exists; this is a log line, not a new capability. Rollback: UI/routes revert independently; policy
rows remain valid.

**Acceptance:** an admin, in the browser, creates `code / chaptered → LLM off`, syncs the repo, and
the Phase 2 e2e assertion (zero model calls) holds; the screen then shows the policy and a correct
unstamped count.

## Phase 5 — Query-time synthesis exclusion (A8 confirmed; BUILT 2026-11-25)

**Status: done.** What was actually built is recorded in "Phase 5 Task 0 finding" and "Phase 5 second
half" below; deviations from this section: the stamp is read by one post-LIMIT statement in
`pg-index-query.ts` (not a join in the candidate SQL); the exclusion outcome for `SynthesizeAnswer` is
`{status:"abstained", reason:"restricted_sources"}` (no new status; the metric label is
`excluded_by_policy`); `GetPage` returns a fixed notice body instead of a new outcome; and review
pass 6 added `SearchOpts.noQueryRewrite` and entity/cluster title redaction, which this section did
not foresee.

**Why last:** it widens `search/` contracts (`mcp-server/` is unchanged); it is separable, and Phases 1–4 already
protect the indexing-time and batch paths. Started after the owner confirmed A8.

- Task 0: re-verify HyDE/query rewrite sends no corpus text; confirm which results the synthesis
  use cases (`search/app/synthesize-answer.ts`, wiki page synthesis) pass to the model.
- Add `llmEnrichment` (document stamp) to the search result/`GetRef` read path
  (`pg-index-query.ts` → `search/` DTO, additive optional field), then have `SynthesizeAnswer` and
  the wiki page-synthesis use case drop flagged sources before building the model prompt (still
  returned as ordinary search results/citations; an "answer unavailable from restricted sources"
  outcome, mirroring the existing `synthesis_unavailable` status, when nothing remains).
- `mcp-server` gets no change unless it forwards the field (it does not synthesize); confirm.
- Spec amendments: `spec-search.md`, `spec-wiki.md` (and `spec-mcp-server.md` only if the wire
  shape changes).

**Tests:** unit — synthesis use cases with a recording fake `AnswerSynthesizer`: flagged sources never
reach it; all-flagged ⇒ unavailable outcome. Integration — query-index read returns the stamp. One
e2e (wiki Ask over a flagged + unflagged fixture).

**Observability & rollback:** counter `search_answer_synthesis_total{outcome}` gains outcome
`excluded_by_policy` (existing metric, new label value). Rollback: revert; synthesis resumes
including flagged content (documented in rollout).

**Acceptance:** with synthesis enabled, no prompt sent to the fake `AnswerSynthesizer`/`PageSynthesizer`
contains flagged-container text; the Phase 3 guard test's `deferred(phase 5)` entries are now `gated`.

## Documentation tasks (done in the phase that changes behaviour, closed out last)

- `docs/specs/spec-indexing.md`: new "Container indexing policy" subsection (resolution order,
  fail-closed, `documents` columns, fingerprint inputs, the two new ports); amend the 2026-09-05
  note's "per-tenant, per-source-type" wording. (Phases 1–2)
- `docs/specs/spec-connectors.md`: runtime passes `containerKey` to `IndexDocument`. (Phase 2)
- `docs/specs/spec-reconciliation.md`: flagged facts excluded at `ReconciliationSource`. (Phase 3)
- `docs/specs/spec-accounts.md`: `IndexingPolicy` CASL subject, wrappers, routes. (Phase 4)
- `docs/specs/spec-search.md` / `spec-wiki.md`: synthesis exclusion. (Phase 5; done 2026-11-25. `spec-mcp-server.md` not changed: the field is not on the MCP wire.)
- `docs/documentation_index.md` (entry + "Read when"), root `CHANGELOG.md`, and
  `docs/tenant-guides/` note for admins on the screen. (final)

## Security review

- **AuthZ:** policy writes are admin-only CASL (`manage IndexingPolicy`); reads for members. The
  admin API must scope every query by session tenant; `containerKey` and `source` are untrusted
  strings → parameterised SQL only, length-capped, never used to build file paths or identifiers.
- **Tenancy:** both new tables carry `tenant_id` + RLS as in `0016`; the `documents` bulk `UPDATE` runs
  in the tenant-scoped connection (`withTenantScopedConnection`), so a crafted `containerKey` cannot
  touch another tenant's rows. One integration test asserts this with two tenants.
- **Fail-open risks closed by design:** resolver error ⇒ fail closed (above); unknown `containerKey`
  ⇒ tenant default applies, and the tenant default is the tenant's own control; missing row cannot
  mean "LLM on" for a tenant that set default off.
- **Residual leaks (stated, not hidden):** (a) documents indexed before the stamp exists (A4);
  (b) a policy written *after* a container's first sync leaves already-derived artifacts in place;
  (c) the ingest/policy race — a document being ingested at the instant its policy flips may be
  enriched with the old value — closed in practice only by setting the policy before first sync
  (the stated workflow); (d) provider choice itself (`LLM_PROVIDER`) is outside this plan.
- **Disclosure:** the admin response includes `unstampedDocumentCount` only (no content). Logs carry
  keys and counts, never document text (matches existing logging).
- **DoS:** policy list is bounded per tenant (cap enforced in the wrapper, e.g. 1 000 rows —
  assumption pending validation); the new `documents` index keeps the bulk update cheap.

## Compatibility & rollout

- **Schema:** three additive migrations (new tables; two defaulted/nullable `documents` columns) —
  expand-only, safe to deploy ahead of code. No backfill (A4).
- **Contracts:** `IndexDocumentInput.containerKey` and (Phase 5) a search result field are optional
  additive widenings; existing connectors/tests compile unchanged. `ContainerIndexingPolicyResolver`
  is new; `EnrichmentLayerConfigResolver` remains exported and used by the accounts admin path.
- **Migration lock note (review pass 4 #2):** `0023` builds two plain indexes on `documents` inside the
  runner's transaction (no non-transactional path exists, so `CREATE INDEX CONCURRENTLY` is unavailable);
  that blocks writes to `documents` for the build. Apply in a quiet window with connectors paused, as the
  Phase 2 deployment already requires.
- **Mixed-version window:** between the first Phase 2 pod starting and the last old pod stopping, an
  old pod can still write documents (`container_key = NULL`, `llm_enrichment = true`) with no policy
  check. Deploy Phase 2 with the affected connectors paused (`enabled: false`) and re-enable after the
  rollout completes — on this deployment's single-host compose stack that is one restart.
- **Behaviour:** with no policy rows and tenant default `true` (A1), ingest, RAPTOR, communities and
  reconciliation behave byte-for-byte as today. Order of deploys: Phase 1 → 2 → 3 → 4, then 5; the
  admin screen ships only after Phase 3. (Its "wiki answers can still send this content" line was
  removed once Phase 5 landed.)
- **Rollback hazard (called out explicitly):** rolling the *code* back to before Phase 2 makes every
  container's content LLM-eligible again regardless of policy rows (old code ignores them). Operators
  who depend on the guarantee must pause connectors (`enabled: false`) before any rollback. This is
  also why the policy must be set *before* first sync rather than relied on retroactively.
- **Dependency failure:** the resolver is a DB read on the ingest path; it is covered by the
  existing per-document failure isolation plus fail-closed, so a Postgres blip yields un-enriched
  (not leaked) documents. Batch-job filters are inside their existing SQL, adding no new calls.
- **Flags:** no new kill switch is added — a switch that disables a privacy control is itself a
  leak vector; the tenant default is the intended operator lever.

## Open questions requiring the owner's decision

1. **A8 / Phase 5:** ~~confirm synthesis exclusion is in scope~~ **Confirmed by the owner 2026-11-25.**
2. **A1:** tenant default `true` (recommended) vs `false` for new tenants.
3. **A4:** acceptable that pre-existing documents need a full re-sync to be covered, with no backfill?
4. **Residual (b):** is "set the policy before first sync; re-sync/reindex otherwise" acceptable, or
   is a purge-derived-data action needed in this piece?

## Phase 3 Task 0 finding (2026-11-24)

Traced in code, not from memory:

- **RAPTOR.** `PgRaptorStore.loadChunkVectors` ran `SELECT_CHUNK_VECTORS_SQL` over `chunks` joined only to
  `embeddings`/`fact_context`, filtering on `tenant_id` alone, so every chunk in the tenant fed
  `Enricher.summarizeCluster`. `chunks.document_id` is a real FK to `documents`, so the filter is one join on
  `documents.llm_enrichment`. Level >= 1 reads `summaries`, which `clearSummaries` empties at the start of every run
  and which are built only from the level-0 members, so filtering level 0 is transitively sufficient.
- **Reconciliation.** `PgReconciliationSource` (`listFactIds`, `findConflictCandidates`, `getFactWithContent`) read
  `fact_context` with no document join. `fact_context.subject_type` is `chunk | proposition | link`; chunks and
  propositions both carry a real `document_id` FK, so a flagged fact is resolvable. `link` facts hold no free text
  (`getFactWithContent` already maps them to `null`) and are never embedding candidates.
- **Communities / entities: A9's premise does not hold.** The plan says "links carry `document_id`". They do not.
  `links` has no document column (`0009`), its `metadata` is overwritten on every upsert, and `entities` rows are
  tenant-shared, unique on `(tenant_id, type, name)`. The only provenance is `entities.metadata.lastSeenDocumentId`
  (`AgeGraphStore.upsertEntityRow`), a **last-writer-wins** JSONB merge. What reaches the LLM is
  `describeEntity(entity)` = `"<name> (<type>)"` at level 0 (names of AST-derived code symbols and files from flagged
  repos included), and prior-level summaries above that.
  Consequence: "exclude an entity if any supporting document is flagged" cannot be computed from existing data. Keying
  on `lastSeenDocumentId` alone is **unsafe**: flagged doc D1 writes entity E, normal doc D2 re-sees E, the stamp now
  names D2, and E's name (a flagged repo's symbol) is sent to the model.
- **Safer variant adopted (deviation from the plan's design, A9 intent kept).** Add durable provenance:
  migration `0024_create_entity_document_provenance.sql`, table `entity_documents(tenant_id, entity_id, document_id)`
  (PK all three, RLS as `0016`), written by `AgeGraphStore.upsertEntities` in the same relational transaction for every
  entity it upserts or references as a relationship endpoint (`ON CONFLICT DO NOTHING`, additive, never overwritten).
  `CommunityStore.loadPolicyExcludedEntityIds` excludes an entity if **any** `entity_documents` row, or the legacy
  `lastSeenDocumentId`, points at a document with `llm_enrichment = false`. Exclusion happens once per run, before level 0,
  and the filtered ids flow to every higher level (prior-level records are saved with the filtered ids, so the subset test
  in `memberSummariesForLevel` still holds).
- **Residual leak (stated, not hidden).** Entities written before `0024` have no `entity_documents` rows; for them only
  the last-writer stamp is available, so the gap in the example above remains for entity rows written by a
  pre-`0024` pod and re-seen before `0024`. Closed by re-sync of the flagged container, same remedy as A4.

## Review pass 2 decisions (2026-11-24)

1. **Write guard authority:** container policy row, else tenant default, else true (`COALESCE`), on insert and update. Integration tests: tenant default flipped to off mid-ingest ends false; a container row with NULL `llmEnrichment` inherits the tenant default.
2. **Key-less writes are monotone toward off** (safe direction): new stamp = stored AND incoming. They can turn a stamp off, never on; turning on only via `stampBatch`/policy writes or a keyed re-ingest. The old "deliberate fail-open" comment is removed.
3. **One normalisation choke point:** `container_key` is `btrim`med (blank becomes NULL) inside `UPSERT_DOCUMENT_SQL`; the guard, `resolve()` and the stamp SQL match on the trimmed key.
4. **Stamp flips clear `ingest_fingerprint`** in all three batch UPDATEs so the next ingest re-evaluates and re-enriches instead of being dedup-skipped.
5. **Atomic per-tenant cap (1000):** enforced in the store's `set()` under `pg_advisory_xact_lock` + `COUNT(*)`; typed `ContainerPolicyLimitError` (`code`/`limit`), mapped by `accounts/app` to `ValidationError` via duck-typing (accounts only type-imports indexing). The wrapper no longer lists rows; `MAX_POLICIES_PER_TENANT` moved to `indexing/domain`.
6. **`countUnstamped(tenantId, source)` replaced by `countUnstampedBySource(tenantId)`**: one grouped query; the wrapper zero-fills known sources.
7. **Community exclusion query is set-based** (flagged documents first, joined to `entity_documents`); the legacy `lastSeenDocumentId` branch applies only to entities with no `entity_documents` rows. Partial index `idx_documents_llm_disabled` added by editing `0023` in place (unreleased). `migrate.test.ts` pins are per-file, so no count changed.
8. **`entity_documents` insert is `DO UPDATE SET llm_enrichment = EXCLUDED.llm_enrichment`**, so re-ingest refreshes the copied flag. The flag copied from a since-deleted document intentionally stays (fail closed: the entity content already exists in the graph).

## Review pass 3 decisions (2026-11-24)

1. **`set()` MERGES.** `undefined` = keep the stored override, `null` = clear to inherit, boolean = set; one atomic upsert (`CASE WHEN <provided> ...`). The admin UI sends only the field the user changed (the add-row carry-over was removed). Scenario pinned: `llmEnrichment=false`, then a layer2-only PUT, stays `false`.
2. **Stamping is synchronous, not background.** The loop gets an 8 000 ms wall-clock budget (`DEFAULT_STAMP_BUDGET_MS`, injectable clock); on exhaustion or a failed batch the response has `stampsPending=true`, re-saving resumes (idempotent batches). Ingest-time monotone write guards already protect new writes. Code comments, DTO docs, spec and tenant guide no longer say "background"; the UI shows "Re-stamping is incomplete: save again to continue".
3. **Reconciliation exclusion count runs under a `SAVEPOINT`** (`ROLLBACK TO SAVEPOINT` on error); it stays first-page-only, i.e. once per sweep.
4. **Fail-closed keeps the source-default `layer4Requested`** (`failClosedPolicy(source, language)`), so code documents keep their zero-LLM AST static entities.
5. **All-null rows are never stored.** A merge ending with three NULL overrides deletes the row, re-stamps to the inherited value and returns `policy: null` (wire and port types widened); an all-null creation skips the cap. The wire still requires at least one non-`undefined` field (a body with none is `400`).
6. **`resolve()` is one statement** on one scoped connection (container row + tenant default + `enrichment_layer_config` row via joins), no cache. The tenant layer falls back to `defaultEnrichmentLayerConfig` exactly as `PgEnrichmentLayerConfigStore.resolve` does. The constructor's resolver argument is kept (unused) to avoid touching ~30 composition sites.
7. **`emitLlmSkips` moved into `buildAndWrite`**, after the dedup lookup. (`unchanged_skip` is not yet a real early return, so today this is an ordering guarantee for when Phase 4b adds it; `ReindexDocument` has no dedup step and is unchanged.)
8. **Fingerprint cleared only on a flip to `true`.**
9. **`countStampedForContainer(tenant, source, key)`** added to the admin port and store; `SetContainerIndexingPolicy` uses it, the list endpoint keeps the grouped count.

## Review pass 4 decisions (2026-11-25)

1. **Fingerprint is append-only-when-meaningful.** `llmEnrichment: true` is not hashed (stamps from before the field existed stay valid, pinned by a fixture hash computed from the pre-change algorithm); `false` adds a marker. `containerKey` is hashed only when non-empty after trim.
2. **Migration 0023** keeps plain `CREATE INDEX` (the runner is transactional, no established CONCURRENTLY pattern; no new mechanism invented). Lock behaviour is commented in the file and noted under Rollout.
3. **Skip accounting uses pre-gate settings.** `EffectiveIndexingPolicy.layer2Requested` joins `layer4Requested`; a layer counts as skipped only if it would have run without the master switch (both off => only `enrich_chunk`). Note: the default table keeps Layer 2/4 on for non-code sources, so "off" comes from tenant/container config or `code`.
4. **Layer 2/4 controls are tri-state** (Inherit / On / Off); `null` is never rendered as Off. Copy: "Inherit follows the tenant/source default".
5. **The screen refetches** policies and counts after every successful save/remove/tenant-default change (silent read; mutations are never retried).
6. **`_layerConfig` constructor parameter removed** from `PgContainerIndexingPolicyStore` and all ~30 sites. An integration parity test pins RESOLVE_SQL's tenant layer to `PgEnrichmentLayerConfigStore.resolve`.
7. **Source-list guard** in `apps/server` pins accounts' `INDEXING_POLICY_SOURCES`, indexing's `KNOWN_SOURCES` (barrel-exported as `DEDUP_KNOWN_SOURCES`) and the admin panel's `SOURCES`.
8. **One `normalizeContainerKey`** (domain) is used by the document mapper, the resolver and the fingerprint.
9. **`resolve()` sets a transaction-local `statement_timeout`** (4 000 ms, `RESOLVE_STATEMENT_TIMEOUT_MS`, option-configurable) via `set_config(..., true)` before its statement, so Postgres cancels what the 5 s race cannot.
10. **Reconciliation exclusion count** starts from `documents WHERE llm_enrichment = false` and joins outward (cost scales with flagged documents); the SAVEPOINT stays.

## Review pass 5 decisions (2026-11-25)

A. **Bounded admin reads.** `countStampedByContainer` (unbounded GROUP BY) is replaced by `countStampedForContainers(pairs)` (policy pairs only) and `listStampedContainers()` (capped at 200, `truncated` flag, per-container count capped at 1000). Unstamped counts use new partial index `idx_documents_unstamped` (edited into unreleased `0023`). An integration EXPLAIN test asserts the two count queries plan the named indexes and no `Seq Scan on documents`. The wire adds optional `stampedContainersTruncated`; the UI says the list is capped.
B. **One round trip.** `withTenantScopedConnection` takes an optional `statementTimeoutMs`, set in the same `set_config` SELECT as `app.tenant_id`; only `resolve()` uses it.
C. Stale "NULL inherits" comment corrected (it refers to a policy row; `documents.llm_enrichment` is NOT NULL).
D. Parity test in `apps/server` pins accounts' container-key normalisation to indexing's `normalizeContainerKey` (plus accounts' length cap).
Unchanged by decision: the `0023` SHARE-lock risk (documented) and stamp-off not purging derived data (out of scope, UI warns).


## Phase 5 Task 0 finding (2026-11-25)

A8 is CONFIRMED by the owner (Phase 5 in scope; additive widening of `search/` DTOs approved). Traced in code:

**(a) Query-time paths that send no corpus text.** `LlmEnricher.hypotheticalAnswer` (`enricher.ts`, call site `layer5_hyde`) builds its prompt in `buildLayer5Prompt(question, {infer, expand})`: the only interpolated value is `question`, the user's own query. The same call carries query-context inference (D3) and multi-query rewrites; the planner and AXI paths (`search/app/search.ts`, `hyde-timeout.ts`, mcp-server) pass the query string to `queryRewriter.hypotheticalAnswer` only, never a retrieved chunk. The reranker (`reranking/`) does receive candidate text, but it is a local ONNX cross-encoder (no `ChatModel`), its `MemoizingReranker` caches scores only. Neither moves into scope.

**(b) Every use of `ChatModel`/`generateJSON`.** The only caller is `LlmEnricher` (`enricher.ts`), nine methods, wired from two `InstrumentedChatModel`s in `apps/server/src/main.ts` (general `enricher`, indexing-scoped `indexingEnricher`). Nothing else in `packages/` or `apps/` calls it. Consumers that put stored text into a prompt:
- Ingest/batch, already gated in Phases 2-3: `enrichChunk`, `extractPropositions`, `extractEntities`, `summarizeCluster` (RAPTOR), `summarizeCommunity`, `judgeConflict` (reconciliation).
- **Query-time, the Phase 5 targets (both are fed ONLY by `Search` results):**
  1. `SynthesizeAnswer.execute` (`search/app/synthesize-answer.ts`): `searchResult.results` is mapped by `toAnswerSynthesisSource` (`content`, `title` from `summary` or content, `epistemicStatus`) straight into `answerSynthesizer.synthesizeAnswer`. It is called from wiki `Answer` (`wiki/app/answer.ts`) = `POST /wiki/api/answer` and the wiki Ask page. No `GetRef` text is used.
  2. `GetPage.execute` (`wiki/app/get-page.ts`): `search.execute(page.title, ...)` results are mapped to `PageSynthesisSource` (`content`, `summary`, `epistemicStatus`) into `pageSynthesizer.synthesizePage`. `GetRelated` is used only for entity names/types in `memberEntities` and its result never enters a prompt. Wiki's Confluence export (`run-confluence-export.ts`) reaches synthesis only through `WikiContent.getPage`, so it is covered by the same fix.
  Both therefore need the stamp on `ScoredResult`, produced from `CandidateHit` by `RankingPolicy.rank` (the only constructor of `ScoredResult`; `Search.relate` spreads it, so the field survives).

**(c) Caching/persistence of synthesized output.** None. `GetPage` renders on every call ("content NEVER persisted", file header); `SynthesizeAnswer` and wiki `Answer` hold no cache; the grep for cache/memoize in `wiki/` and `search/` finds only the reranker's score memoizer (not LLM output, keyed on query/candidate hash) and Confluence export page-map state (ids, not bodies). So flipping a stamp takes effect on the very next request; nothing stale to invalidate. Residual: a body already exported to Confluence stays there (out of scope; remedy is re-export).

**Read-path decision (implemented).** `documents.llm_enrichment` is read by one extra post-LIMIT statement (`SELECT_LLM_STAMPS_SQL` in `pg-index-query.ts`, bounded by the result page, no change to the dense/lexical SQL). `CandidateHit`, `ChunkDetail`, `PropositionDetail`, `DocumentDetail`, `SummaryDetail` and `ScoredResult` gain an additive optional `llmEnrichment?: boolean` (plain data; ABSENT means unknown and consumers MUST treat it as flagged). Derived stamps: a chunk/proposition uses its own document's stamp; a RAPTOR summary is `true` only if it has at least one member chunk and every member resolves to an unflagged document (`chunk_ids` is the union of descendants at every level, so one rule covers all levels); empty or unresolvable members give `false`. The adapter writes `false` for any ref the lookup did not return. `community` candidates are not produced by any `searchCandidates` arm today (comment-only support), so there is nothing to stamp. mcp-server builds its wire objects field by field (`search-tool.ts`, `fetch-tool.ts`), so the field does NOT reach the MCP wire; wiki's `Search` use case passes `ScoredResult` through, so `llmEnrichment` DOES appear on wiki search JSON (readers already may read that content; accepted, recorded in the spec). The synthesis-side filtering and the `excluded_by_policy` outcome are the second half of Phase 5.

## Phase 5 second half (2026-11-25): synthesis-side exclusion

`SynthesizeAnswer` (`search/app/synthesize-answer.ts`) and wiki `GetPage` keep only results with `llmEnrichment === true` before building any model input; `false` and absent both fail closed. Excluded results are never in the prompt, the abstain floors (`minSources`/`minScore` now apply to the allowed set) or citations. Nothing allowed: `SynthesizeAnswer` returns `{status:"abstained", reason:"restricted_sources"}` and counts `search_answer_synthesis_total{outcome="excluded_by_policy"}` (no model call); `GetPage` returns a fixed "restricted from AI processing" body (no model call). Wiki `Answer` passes the reason through unchanged and the Ask page renders a distinct message. No DTO type changed (`reason` is already a string; `AnswerSynthesisOutcome` gained one label value).

**Cache decision.** Task 0 found no cache or persistence of synthesized text (GetPage renders per call; no Answer cache), so the simplest safe option is "nothing to invalidate": a stamp change applies on the next request. No other prompt path embeds retrieved text (HyDE/AXI `suggested_next` use only the query string; the reranker is a local ONNX model).

Tests: unit (recording fakes, flagged and unknown-stamp cases, all-restricted, display message), guard entries flipped to `gated`, and an m22 e2e case (wiki Answer over real Postgres, flagged + unflagged documents). Not done here: spec docs (Docs phase).

## Acceptance close-out (2026-11-25)

0. **Open deviation (Phase 4 browser acceptance).** The Phase 4 Playwright E2E was not built; the in-browser admin acceptance step is covered only by a fetch-fake screen test. See "Final documentation close-out" deviations.

1. **Phase 3 acceptance e2e.** `apps/server/src/__tests__/m23-container-policy-batch-jobs.e2e.test.ts`: two `source=code` containers in one tenant (flagged `flagged-repo`, policy `llmEnrichment=false`; sibling `open-repo`, default), real TreeSitter AST entities, then `BuildRaptorTree`, `DetectCommunities`, `ReconciliationSweep` (real stores, same constructors as `main.ts`) and wiki `Answer`, all over the real `LlmEnricher` -> `InstrumentedChatModel` -> `LmStudioChatModel` -> a stub HTTP server recording every request body. Asserts each flagged marker (comments and AST identifiers) is absent from every recorded prompt, and, as a non-vacuity guard, that the five call sites (`layer1_prefix_fusion`, `layer3_raptor_summary`, `layer4_community_summary`, `reconciliation_conflict_judgment`, `search_answer_synthesis`) were each called for the sibling. Bite check: with the policy `set` removed the same file fails 6 of 7 tests. Deviation: code documents enter via the public `DocumentIngest.indexDocument` (as m14 does), not a git-backed `CodeConnector` sync.
2. **Alert.** The repo has no alert-rule files (hosting.md: dashboards and alerts are "built in your Grafana; none are provisioned as code"; the only alert code is the managed log-grep cron, which is dropped and log-based). Per instruction nothing was invented: the rule (expr, `for`, severity, runbook) is recorded as a bullet in `docs/ops/hosting.md`'s observability list beside the RAPTOR/dedup alert bullets.

## Privacy review pass 6 decisions (2026-11-25)

1. **Flips to OFF are atomic.** `PgContainerIndexingPolicyStore.set`/`delete`/`setTenantDefault` run the stamp-to-false as one unbudgeted `UPDATE` in the SAME transaction as the policy/default row write (`STAMP_OFF_CONTAINER_SQL`, `STAMP_OFF_TENANT_DEFAULT_SQL`), so no committed state has a flagged document stamped true; a failure rolls the whole write back. Only flips to ON stay batched/budgeted (`stampsPending` there is merely conservative). Cost: a flip-off on a very large container holds one longer transaction.
2. **`ReindexDocument` fails closed for a stored row with `container_key` NULL** (legacy/unstamped): no resolver call, no LLM layer, re-stamped false. Only a keyed re-sync re-enables it.
3. **Wiki `GetPage`**: the title-driven `Search` passes the new additive `SearchOpts.noQueryRewrite` (no HyDE/inference/multi-query LLM call), and entity/cluster page titles (derived from entity names, RAPTOR text, community titles) are never sent to `synthesizePage` (replaced by `"<kind> page"`); `source_hierarchy` titles are unchanged. Wiki sidebar/structure titles remain visible to readers (accepted metadata); `ObserveStructure` inventory is not stamp-filtered.
4. **Not changed (documented limitations):** pre-0024 entity provenance (re-sync remedy), already-derived data not purged, legacy NULL-key documents under a container policy (A4), provider choice.

## Final documentation close-out (2026-11-25)

Docs only, written from the code (not from this plan). Scope: every statement that synthesis can still
send flagged text to the model was removed or rewritten, and no document claims an absolute guarantee.
The accurate wording is that the policy covers every LLM call path that the code and the guard test
enumerate.

- **A8 confirmed by the owner (2026-11-25):** Phase 5 in scope, additive widening of `search/` DTOs approved.
- **Phase 5 done:** see the two Phase 5 sections above. Built: additive optional `llmEnrichment` on
  `CandidateHit`/`ScoredResult`/detail DTOs; `SynthesizeAnswer` and wiki `GetPage` keep only
  `llmEnrichment === true`; new abstain reason `restricted_sources`; metric label
  `search_answer_synthesis_total{outcome="excluded_by_policy"}`; `SearchOpts.noQueryRewrite`; entity/cluster
  page titles replaced by `"<kind> page"` in the model prompt. The Phase 3 guard test's `deferred(phase 5)`
  entries are `gated`.
- **Docs updated:** `spec-indexing.md` (Closes paragraph, new "Query-time synthesis exclusion", known gaps),
  `spec-search.md`, `spec-wiki.md`, `docs/tenant-guides/indexing-policy.md`, `CHANGELOG.md`,
  `docs/documentation_index.md`, and the admin screen copy in `packages/admin/src/screens/indexing-policy/`
  (with its test). `spec-mcp-server.md` unchanged (no wire change).
- **Limitations kept and stated plainly (privacy-sweep items not fixed):**
  1. Entities written before migration `0024` have no `entity_documents` rows and fall back to the
     last-writer `lastSeenDocumentId`; remedy is a re-sync of the flagged container. No backfill.
  2. Wiki `ObserveStructure`/`ListEntities`/`LIST_SUMMARIES` inventories are not stamp-filtered: flagged-derived
     names and summary prefixes can appear as sidebar/page titles to authorised readers. They never reach a model
     (no HyDE call, no model-bound entity/cluster title). Filtering would need provenance stamps on entities and
     summaries and a `wiki.page` schema change.
  3. Legacy documents with `container_key` NULL that a container policy cannot match (A4, no backfill) stay
     stamped `true` until a keyed re-sync; a tenant-default flip to off does stamp them.
  4. Already-derived data (RAPTOR summaries, communities, exported pages) is not purged on a flip to off.
  5. A flip to off is one atomic transaction; on a very large container it is long and the HTTP request can
     outlast the earlier 8 s budget (which now governs flips to on only). Not measured on a 200k-document container.
  6. Also unchanged: key mismatch falls back to the tenant default, rollback to older code ignores policy, provider
     choice, fail-closed windows (under-enriched, never over-exposed), ingest/policy race.
- **Deviations from this plan, all recorded above:** Phase 3 entity provenance table (`0024`) instead of link
  document ids; Phase 5 read path and outcome shape (see Phase 5 header); m23 enters code via `DocumentIngest`
  not a git-backed `CodeConnector`; no alert rule file invented (recorded in `docs/ops/hosting.md`).
  **Phase 4 Playwright E2E not built** (the repo has no Playwright harness; recorded in `IndexingPolicyScreen.test.tsx`): the admin-creates-policy / member-sees-read-only path is covered only by the screen test against a fetch fake plus the `accounts/adapters/http` Postgres integration test. The browser-level step of Phase 4's Acceptance (real admin build, real session, CASL read-only for members) is therefore unverified.
