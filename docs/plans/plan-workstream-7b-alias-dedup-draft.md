> **DRAFT ARCHIVE, NOT REVIEWED, NOT EXECUTABLE.** This is the pre-cut Workstream 7 plan, kept verbatim
> below so the alias/near-duplicate design is not lost. `plan-workstream-7.md` deliberately cut it
> (Decision D8 there). It is to be rewritten as a small, separately reviewed plan **only if** that plan's
> O3 verdict is "go". It still carries the open findings listed in `plan-workstream-7.md`'s "Deferred
> follow-up" section (notably: Phase 4b's graph-write/degradation stamping is superseded by the new plan's
> Phase 4; Phase 6's repair loop, Phase 3's migration lock design and the webhook default must be redone
> per that section). Do not implement from this file.

# Plan: Ingest dedup / near-duplicate handling (Workstream 7)

**Status: Proposed.** Sequences `docs/roadmap.md`'s "Workstream 7 — Ingest dedup / near-duplicate
handling" (gap 7) into 7 phases (plus an optional Phase 4b; read "Read this first" before Phase 1). Requirements source: that roadmap entry; there is no PRD. This plan
decides nothing `docs/specs/spec-indexing.md`, `spec-fact-context.md`, `spec-reconciliation.md`,
`spec-connectors.md` or `docs/rules/architecture.md` has not already fixed; the real product
decisions it surfaces are recorded as **Decisions** (taken here on the recommended answer, because
the interview could not be run) or **Open decisions** (owner-gated, measured first). Built against
`docs/rules/architecture.md` (rules 5, 9, 11, 12, 13, 14 matter most) and `docs/rules/rule-testing.md`
(pyramid; rule 7 real Postgres for adapter tests; rule 10 dedicated test DB), in the format of
`plan-workstream-5.md`. Every "current state" claim below was checked against the tree on 2026-10-15
unless marked *(re-grep)*; line numbers written with `~` are re-grepped at implementation time.

**Why now:** Workstreams 2-5 are landed, so the eval spine (`tools/golden-set-search-eval.ts`) can
judge whether collapsing duplicates helps or hurts retrieval. Nothing in the pipeline compares a
document to any other document today, so the same page arriving via Confluence and via a Slack
export is enriched (LLM), embedded and ranked twice, and both copies compete in one result list.

## Read this first: the likely path is small

Everything alias-related (migrations `0021`-`0023`, `DedupRepairStore`, `NearDuplicateIndex`, the repair
loop, the release tool, Phases 4-6) is gated on **O3**, whose own recommendation is *no-go unless a
real cross-source sample says otherwise* (default no-go when unmeasured). The executor must read this
table before Phase 1 and tag work accordingly:

| Verdict | Build | Do NOT start |
|---|---|---|
| **O3 no-go / unmeasured (the expected outcome)** | Phase 1 (measure), Phase 2 (docs + record verdict), Phase 3 `[4b]` subset (migration `0020` only), Phase 4b, Phase 7's non-alias docs | any `[alias]`/`[near]` item, `0021`-`0023`, Phases 4, 5, 6 |
| O3 go, O1 no-go | the above plus Phase 3 `[alias]`, Phase 4, Phase 6 | `[near]` items, Phase 5 |
| O3 go, O1 go | everything | |

**In the minimal (O3 no-go) build no repair loop is built, constructed or started**: there are no
aliases to repair, `INDEXING_DEDUP_REPAIR_*` do not exist, and the always-on-loop exception below
(D7, Phase 6) applies only to a build that contains `[alias]` items.

Headline deliverable of the minimal path: one additive migration (`0020`, three nullable columns), the
pure fingerprint functions, and `INDEXING_SKIP_UNCHANGED` so sweeps stop re-enriching unchanged
documents.

## Grounding (verified against the code)

- **No content hash, checksum or similarity dedup exists on documents, chunks or propositions.**
  Grep of `packages/indexing/src` and `packages/connectors/runtime/src` for hash/checksum/sha256
  finds nothing relevant to documents. Only entity `(type,name)` merge dedup exists in the graph.
- **The upsert key is `(tenant_id, source, source_id)`** (`UPSERT_DOCUMENT_SQL`,
  `pg-document-store.ts:~36`; `UNIQUE` in `spec-indexing.md` "Core tables"). `source_id` is opaque
  and instance-qualified by the connector runtime (`spec-connectors.md` "Deletion correctness").
  Two copies of one text under different keys are two unrelated documents today.
- **Replace-on-reindex is inside `writeDocument`'s single transaction**: upsert the `documents` row,
  select current chunk ids and proposition ids, delete the polymorphic `embeddings` /
  `fact_context` rows for them, delete `chunks` (cascades `propositions`), then insert fresh rows
  with app-generated ids. Chunk ids are therefore **not stable across a re-ingest**; anything that
  points at a chunk id from outside this transaction is invalidated by every re-ingest.
- **Compute-then-persist ordering** (rule 9): `IndexDocument` / `ReindexDocument` run map -> parse ->
  resolve layer config -> chunk -> enrich (LLM) -> embed entirely outside any DB transaction and make
  exactly one `DocumentStore.writeDocument` call (`index-document.ts`, `ingest-pipeline.ts`). A
  dedup decision that wants to *save* the LLM/embedding cost must therefore be made before that
  block, from content alone.
- **Re-delivery is the normal case.** `spec-connectors.md` "Semantics the runtime guarantees":
  delivery is at-least-once, and the whole-source sweep re-feeds every live document through the
  normal upsert path. So every sweep re-enriches and re-embeds unchanged content today.
- **`ReindexDocument` recomputes from `documents.content`** via `getStoredDocument`
  (`reindex-document.ts`); it is the existing, supported way to rebuild a document's derived rows
  without the connector.
- **`fact_supersessions` and `fact_conflicts` are about facts, not documents.**
  `fact_supersessions` (`0006_create_fact_supersessions.sql`) edges a superseding `fact_context` id
  to a superseded one and is written at ingest only from an explicit in-text `supersedesRef`
  (`supersession-write.ts`). `fact_conflicts` (`0012`) is written only by `reconciliation/`'s weekly
  sweep, whose candidate generation is "same-subject, semantically similar, no ordering edge"
  (`spec-reconciliation.md` Design 1-2). Neither has a notion of "equivalent".
- **Document-level inputs that reach derived rows (verified in `buildDocumentWrite` /
  `buildChunkWrite` / `deriveFactContext`, `ingest-pipeline.ts:184-240`, `fact-context.ts:16`):**
  chunk `fact_context` is built from `ContextDefaults` (`scopes`, `trustTier`, `sensitivity`,
  `dtos.ts:65`) **and `document.assertedAt`** (which drives validity/staleness decay, spec-fact-context
  axis 2). `components` is `[]` at chunk level; `recurrence`/`components`/`environment`/`region` come
  only from LLM proposition extraction over chunk *content*, so they are functions of content, not of
  per-document inputs. `document.metadata`, `title` and `sourceUrl` are **persisted only** (never read
  to build chunks/embeddings/fact_context); the chunker reads `format` (and, for `code`, which is out
  of scope, `metadata.language`). So the complete per-document derived-row input set is: normalized
  content, `format`, `ContextDefaults`, `assertedAt`, plus pipeline settings (embedder model, layer
  config, chunker, enrichment prompts).
- **`documents` has no `asserted_at` column**: `assertedAt` lives only in `documents.metadata`
  (`REINDEX_DEFAULTS_METADATA_KEY`, `reindex-defaults.ts:23`) and the `fact_context` rows. Retrieval
  (`PgIndexQuery`) reads chunks/propositions; `documents` is read by id (`doc:<uuid>` detail,
  `SELECT_DOCUMENT_DETAIL_SQL`) and by `LIST_DOCUMENTS_SQL` (wiki browse), so an alias row is
  invisible to search by construction (no chunks) but visible to those two surfaces.
- **The migration runner wraps each file in one transaction**
  (`apps/server/src/bootstrap/migrate.ts`, per `0019_add_chunk_proposition_fts.sql`'s lock note), so
  `CREATE INDEX CONCURRENTLY` is not available to a migration file.
- **No reindex operator tool exists today.** `ReindexDocument` is wired in `main.ts` and its own header
  (`trigger-full-sync.ts`) calls it "ops/model-swap tooling only, no runtime caller"; there is nothing
  under `tools/` that drives it. The operator release path (Phase 6) is therefore a new
  `tools/release-dedup-aliases.ts` in the one-shot ops-script shape of
  `tools/delete-cross-tenant-links.ts` / `tools/cutover-tier1-sso.ts` (dry-run by default,
  `--confirm`-gated). It issues **no raw SQL and constructs no ingest pipeline**: it calls an
  indexing-exported `ReleaseDedupAliases` use case (Phase 6), so no rule-11 exception is needed.
  *(Verified: `main.ts` has no exported factory for `DocumentIngestService`/`ReindexDocument`; the
  composition is inline at `main.ts:~2150` and depends on dozens of main-local objects, so a tool
  cannot reuse it without deep-importing the composition root. This plan does not need to.)*
- **A kill-switch precedent exists**: `INDEXING_HYBRID_RETRIEVAL` is the literal string `"true"` to
  enable, default off, read once in `apps/server/src/config/indexing.config.ts` and threaded to the
  adapter's trailing options at every construction site (rule 13), plus the `docker-compose.yml` env
  allowlist (an unlisted var is silently ignored). Outcome callbacks (`onLexicalArmOutcome`,
  `onDenseArmOutcome`) are composition-root-owned counters.
- **Composition-root background jobs exist** (RAPTOR, community detection, cross-file resolution
  schedulers, `main.ts`; `spec-modules.md` "Background work": no shared scheduler). Concretely:
  `RaptorScheduler` / `CommunityDetectionScheduler` / `ResolutionScheduler` live in
  `packages/indexing/src/adapters/scheduler/` (own interval-tick type, `tenantIds`, injected
  `scheduleTick`, `onTenantError`, sequential, never overlapping), are exported from
  `packages/indexing/src/index.ts`, are configured in `apps/server/src/config/indexing.config.ts`
  (`INDEXING_*_TENANT_IDS` / `INDEXING_*_INTERVAL_MS`, `parseOptionalNumber`; the repair loop deliberately drops the tenant list, A9) and started in `main.ts`
  (`communityDetectionScheduler.start()` near line 2825). The repair loop is a fourth hand-rolled copy
  at `adapters/scheduler/dedup-repair-scheduler.ts` (that directory's header comments forbid a shared
  scheduler class).
- **Next free migration number is `0020`** (`packages/indexing/src/adapters/postgres/migrations/`,
  last is `0019_add_chunk_proposition_fts.sql`).

## The one-paragraph definition (dedup vs supersession vs reconciliation)

Three relations between two pieces of knowledge, each owned by exactly one mechanism:

| Relation | Content | Ordering | Mechanism | Writes |
|---|---|---|---|---|
| **Equivalent** (a copy) | the same assertion, no disagreement | none needed | **dedup (this plan)** | `documents.duplicate_of` only |
| **Replaced** | different; one explicitly obsoletes the other | explicit | `fact_supersessions` (ingest, in-text ref) | `fact_supersessions` |
| **Disagree** | different; no explicit ordering | none | `reconciliation/` weekly sweep | `fact_conflicts` |

Rules that keep them from becoming double mechanisms: (1) dedup collapses only on **equivalence**;
anything that differs in a fact-bearing token is *not* a duplicate and is left for supersession /
reconciliation to see; (2) dedup **never writes** `fact_supersessions` or `fact_conflicts` and never
reads them to decide (a canonical -> alias transition may *cascade-delete* edges of that document's
own deleted facts, as any re-ingest does; Phase 4); (3) an alias has no chunks, propositions, embeddings or `fact_context`, so
reconciliation's candidate generation cannot see it by construction (no spec change to its
pre-filter is needed beyond a recorded note); (4) a same-key re-ingest with changed content is
**replace-on-reindex**, which already exists, not dedup.

## Scope

In scope:

- Exact dedup: normalized-content hash + context fingerprint, tenant-scoped, **cross-source** (a
  document whose canonical copy lives under a different `source`), as an alias row that keeps the
  document and drops its derived rows (Phases 3-4).
- Same-key unchanged short-circuit (skip enrich/embed/write when nothing that affects derived rows
  changed) under its **own** optional switch, so the sweep stops re-enriching unchanged documents
  (Phase 4b).
- Near-duplicate collapse at **document** level via chunk-embedding coverage plus a fact-bearing-
  token guard, behind its own switch, **only if Phase 2's gate selects it** (Phase 5).
- Promotion of aliases when their canonical is deleted or changes (a repair loop covering every
  tenant), a backfill and an explicit "release all aliases" operator path (rollback) (Phase 6).
- Spec amendments, ops notes and doc closure (Phases 2, 7).

**Out of scope** (with where each is tracked)

- **Chunk-level or proposition-level collapse inside the corpus.** Chunk ids are regenerated on
  every re-ingest, so a suppressed chunk's pointer to its canonical chunk would dangle on any
  re-ingest of the canonical's document. Document-level aliasing has stable keys (document ids).
  Revisit only with a chunk-stable-id design (not planned).
- **Query-time result collapsing** in `search/` (grouping near-identical results at read time). A
  different mechanism and a `spec-search.md` change; not needed once ingest-time collapse exists.
- **Same-`source` duplicates** (two Confluence pages with identical text): kept as distinct
  documents. Their titles/URLs are distinct findable things; hiding one needs a `search/` wire
  change to surface "also at". Recorded as follow-up.
- **`source = 'code'`.** Code files carry per-container AST/graph/cross-file-resolution semantics
  (`listCodeContainerFiles`, `resolve-cross-file-edges`); identical vendored files across repos are
  legitimate distinct nodes.
- **Entity-level dedup** (already exists) and **cross-tenant dedup** (never; see Security).
- **Surfacing alias/canonical in `knowhow_*` responses or the admin Confluence report.** A new wire
  field; follow-up if operators ask. Aliases are simply not retrievable.
- **Embedder-dimension / model changes**: Workstream 1.

## Decisions (taken on the recommended answer; override = open a spec amendment)

- **D1: dedup equals equivalence only; disagreement and replacement stay with their owners.** See
  the table above. Recorded in `spec-indexing.md` and cross-referenced from `spec-fact-context.md`
  (axis 2/5 prose) and `spec-reconciliation.md` (a non-goal line).
- **D2: the unit is the document, and an alias is a retained row.** The alias keeps its `documents`
  row (content, title, URL, metadata) so the upsert key, `ListDocumentRefs`, sweep-diff,
  `getStoredDocument`, `DeleteDocument` and `ReindexDocument` all work unchanged; it only lacks
  derived rows. This is what makes promotion on canonical delete possible without a re-fetch.
- **D3: eligibility is conservative.** Two documents are comparable only when: same `tenant_id`;
  **different `source`**; neither is `source = 'code'`; normalized content length >= a minimum
  (assumption A2); the **context fingerprint** is equal (`sensitivity`, sorted `scopes`, `trustTier`,
  `format`); and the alias is **not fresher than its canonical** (`alias.assertedAt <=
  canonical.asserted_at`, D4). A public copy is never hidden under a confidential canonical, a
  low-trust copy never fronts a high-trust one, and a re-post with a newer assertion never collapses
  into an older copy (which would have it decay sooner, spec-fact-context axis 2).
  *Worked example (arrival order is intentional, tested):* S1, S2 same source, C other source, all
  equal content/context/assertedAt. S1 first: canonical. C: aliases S1. S2: the lookup excludes S2's
  own `source`, which is S1's, so S1 is not a candidate, and C is an alias, so it is not either; S2
  is a second canonical. Result: S1 and S2 canonical, C hidden. Reversed order (C, S1, S2) gives C
  canonical, S1 alias of C, S2 alias of C. The set of *retrievable* documents differs by arrival
  order, and that is accepted: dedup is a best-effort cost/noise reducer, never a correctness
  guarantee, and same-source twins are deliberately kept distinct.
- **D4: canonical = the non-alias document for that key with the freshest assertion, ties broken by
  `created_at`, then `id`.** The lookup statement is deterministic: `WHERE tenant_id = $1 AND
  dedup_key = $2 AND duplicate_kind IS NULL AND source <> $3 AND asserted_at >= $4 ORDER BY
  asserted_at DESC, created_at ASC, id ASC LIMIT 1`. Several non-alias rows can share a key (same-
  source twins, rows that pre-date the switch), so the ORDER BY is part of the contract and tested.
  Incoming `assertedAt` *newer* than every candidate returns no row: the incoming copy is indexed
  normally and becomes the freshest canonical for later arrivals (the older copy stays retrievable;
  that is today's behavior, never a loss). No other "best copy" ranking: fingerprint equality already
  removes the trust/sensitivity reason to prefer one.
- **D5: exact-vs-near.** Exact = equal `dedup_key` (sha256 of normalized content + fingerprint).
  Near = Phase 5 only, requires the volatile-token guard (equal multiset of digit-bearing tokens and
  negation words) so "timeout 30s" vs "timeout 10s" is never collapsed. A guard-rejected near pair is
  indexed normally and remains visible to reconciliation, which is its job.
- **D6: fail open, and isolate every dedup side effect from the ingest's own result.** Any dedup
  lookup/decision error indexes the document normally and logs `error.name` once; dedup can only ever
  *reduce* work, never block ingest (rule 12). The lookup is bounded by a hardcoded
  `DEDUP_LOOKUP_TIMEOUT_MS = 2000` constant (not an env knob: speculative generality for an
  expected no-go feature) using the existing `withTimeout`/`TimeoutError` from `@knowhow/timeouts`
  (already an `indexing` dependency, `packages/indexing/package.json`; no new edge, module-graph lint
  unchanged); a timeout is an `error_open`. A lost race does not cancel the SQL, so the pool's 30 s
  `statement_timeout` is the real bound on the orphaned query and the plan relies on it. The
  document's own write is never made to depend on any alias bookkeeping that can fail
  independently: alias release/promotion is **not** done inline in an ingest or delete call (A5), so
  no promotion failure can fail a connector delivery.
- **D7: three independent kill switches, all default off, literal `"true"`**: `INDEXING_DEDUP`
  (exact alias creation), `INDEXING_SKIP_UNCHANGED` (the same-key unchanged/`row_only` short-circuit,
  Phase 4b; independent of dedup so exact dedup can ship without it) and `INDEXING_NEAR_DEDUP` (near;
  requires `INDEXING_DEDUP`; ignored with a startup warning otherwise). The repair loop has **no
  disabled value**: `INDEXING_DEDUP_REPAIR_INTERVAL_MS` is a positive integer (default 5 minutes,
  floor 10 s; `0` is a startup configuration error), because the loop is the only thing that promotes
  an alias whose canonical was deleted or rewritten, and aliases can exist whenever any replica ever
  ran with `INDEXING_DEDUP=true`. Alias creation therefore needs no "loop is on" guard. **Escape
  hatch (a misbehaving loop must be pausable without a code rollback, which is forbidden while aliases
  exist):** `INDEXING_DEDUP_REPAIR_TICK_DOCS=0` is allowed and means *pause reindexing, keep
  probing*: the tick still enumerates tenants, runs the unreachable counts and updates the
  `indexing_dedup_unreachable` gauge (so the backlog stays visible and alerting keeps firing), but
  makes no `ReindexDocument` call and no backfill write. It logs a startup `warn` and a per-tick
  `warn` while any tenant has a non-zero unreachable count, because every paused alias stays hidden.
  The interval itself still cannot be `0`. All under `indexing.config.ts`, per rule 13.

## Open decisions (owner's; each blocks the phase noted)

- **O1: does near-duplicate collapse ship, and at what thresholds? Blocks Phase 5. Decided in
  Phase 2 from Phase 1's numbers.** Parameters to be measured: cosine threshold `tau`, chunk-coverage
  fraction `theta`, sampled-chunk cap `K`, chunk-count ratio bound. Recommendation: ship only if the
  guard-protected false-collapse rate on Phase 1's labelled near/not-near set is 0 and the golden-set
  paired deltas stay within the W4 convention (< .01 on NDCG@10 / MRR); otherwise **no-go**, exact
  dedup alone satisfies the roadmap's "content-hash exact dedup" half and Phase 5 collapses.
- **O2: is the unchanged short-circuit acceptable given it changes today's incidental
  "sweep re-enriches everything"?** Today an enrichment-config change (e.g. Layer 2 enabled for a
  source) is picked up for free at the next sweep re-delivery. The short-circuit must not silently end
  that; A4's fingerprint (layer-config, embedder model, pipeline version) covers it. It goes beyond
  the roadmap's "content-hash exact dedup plus near-duplicate policy", so it is its own phase
  (Phase 4b) and switch (`INDEXING_SKIP_UNCHANGED`): the owner can decline it, and Phases 3, 4, 5, 6
  stand without it (override = delete Phase 4b; nothing references it: the backfill is needed by exact
  dedup only and 4b does not depend on it, and Phase 3's `[4b]`-tagged deliverables are the only shared
  work, see Phase 3). **Stated consequence:** the LLM *model id* is deliberately excluded from
  `ingest_fingerprint` (A4), so with `INDEXING_SKIP_UNCHANGED` on, swapping the chat model never
  re-enriches unchanged documents at sweep (today it does, incidentally). Operators who want a model
  swap to re-enrich must deploy a `DEDUP_PIPELINE_VERSION` bump, run
  `ReindexDocument` tooling, or briefly unset the switch; the `hosting.md` ops note says so.

- **O3: does exact dedup ship at all, and is the freshness rule (D3/D4) right? Blocks Phases 3-4
  (and everything built on aliases: 5, 6). Decided in Phase 2 from Phase 1's numbers.** `assertedAt`
  is the *source* timestamp (`dtos.ts:59`, "NEVER ingestion time"), and in the motivating case (a
  Confluence page re-posted into a Slack export) the copy is almost always **newer**, so under D3/D4 it
  never aliases: it becomes the freshest canonical and both copies stay retrievable, which is today's
  behavior. Exact dedup's value is therefore *the fraction of byte-equal pairs eligible under D3/D4*
  (assertedAt ordering **and** context-fingerprint equality), which Phase 1 measures. Recommendation:
  **go** only if that fraction is material (the owner sets the bar from Phase 1's number; provisional
  >= 20% of byte-equal cross-source pairs) **measured on a real-data sample** (Phase 1 acceptance: the
  golden-corpus figure is synthetic, its per-pair `assertedAt`/`ContextDefaults` being set by the tool's
  author, and cannot satisfy the bar on its own; with no real sample the verdict is "unmeasured,
  default no-go"; **the owner (plan owner, Andy) supplies the sample, and Phase 1 is held open for it at
  most until Phase 1's tool is otherwise complete; Phases 3 `[4b]`, 4b and 7's non-alias docs are
  schedulable in the meantime and do not depend on it, so a missing sample defers only the `[alias]`
  items and Phases 4-6, never the whole plan**); otherwise either **no-go** (record Phase 3's `[alias]` deliverables and Phases 4-6
  Skipped; only Phase 3's `[4b]` subset and Phase 4b's independent short-circuit remain) or **change the rule**: let a newer byte-equal copy
  alias an older canonical and *refresh the canonical's `asserted_at`* (cost: a write to another
  document's row, i.e. a new lock/ordering design that this plan deliberately does not take). The plan
  as drafted assumes "go with the D4 rule"; a newer copy staying visible is justified because aliasing
  it would hide the only copy carrying the fresher assertion and make it decay sooner (spec-fact-context
  axis 2).

## Assumptions this plan makes (flagged, not decided)

- **A1: columns, additive on `documents`**, in four migration files (lock reasoning below):
  `0020` adds `dedup_key text NULL`, `ingest_fingerprint text NULL`, `row_fingerprint text NULL`
  (the `[4b]` subset: no FK, no CHECK, no index); `0021` adds `asserted_at timestamptz NULL`,
  `duplicate_of uuid NULL`, `duplicate_of_key text NULL` (the canonical's `dedup_key` **as read when the
  alias was written**: equal to the alias's own `dedup_key` for `exact`, different for `near`),
  `duplicate_kind text NULL`, the foreign key
  `documents_duplicate_of_fk FOREIGN KEY (duplicate_of) REFERENCES documents(id) ON DELETE SET NULL`
  and three CHECKs, **all added `NOT VALID`** (an inline `REFERENCES` on `ADD COLUMN` would validate by
  scanning under `SHARE ROW EXCLUSIVE`, blocking writes; `NOT VALID` skips the scan and still enforces
  on new rows and the `SET NULL` action): `duplicate_kind IN ('exact','near')`, `duplicate_of IS NULL
  OR duplicate_kind IS NOT NULL`, `duplicate_of IS DISTINCT FROM id`; `0022` creates the three
  indexes and nothing else; `0023` `VALIDATE`s the FK and CHECKs (after the indexes). Indexes (each
  justified by the query it serves):
  1. `(tenant_id, dedup_key, asserted_at DESC) WHERE duplicate_kind IS NULL AND dedup_key IS NOT NULL`
     serves the D4 canonical lookup.
  2. `(tenant_id, asserted_at, id) WHERE duplicate_kind IS NOT NULL` (ascending: the repair loop
     drains **oldest assertion first**, one ordering everywhere) serves **every repair-loop
     read** (orphans *and* the non-orphan unreachable states, below) and the release path. A tenant
     with no aliases pays one empty index probe per tick; the query's cost is proportional to that
     tenant's *alias* count, never its document count.
  3. `(duplicate_of) WHERE duplicate_of IS NOT NULL` serves the `ON DELETE SET NULL` referential
     action (the FK scan for referencing rows when a canonical is deleted); it is not used by the loop.
  **Alias validity (one definition, one predicate, used by the loop, `getDedupState`'s
  `canonicalConsistent`, Phase 4b's `unchanged` and `findCanonical` re-checks; it never branches on
  `duplicate_kind`, so exact and near share it).** An alias row `a` is *reachable* iff its target `t`
  exists (`a.duplicate_of IS NOT NULL`), `t.duplicate_kind IS NULL`, `t.dedup_key = a.duplicate_of_key`
  (the key the canonical had when the alias was written; for `exact` this equals `a.dedup_key`, for
  `near` it is *not* `a.dedup_key`, which is why the predicate must not compare `a.dedup_key`) and
  `t.asserted_at >= a.asserted_at` (a NULL `t.asserted_at` is therefore *not* reachable). A near alias
  stays reachable while its canonical is unchanged and goes unreachable the moment the canonical's
  content (hence key) changes, which is the bounded re-validation: no re-embedding is needed to
  decide it. An *orphan* is `duplicate_kind IS NOT NULL AND duplicate_of IS NULL` (`ON DELETE SET
  NULL` made it). Anything else with `duplicate_kind IS NOT NULL` is *unreachable* (target is itself an
  alias, was rewritten to a different key, including NULL from a switch-off replica, has NULL
  `asserted_at`, or is staler). The unreachable-state query is
  `SELECT a.id ... FROM documents a LEFT JOIN documents t ON t.id = a.duplicate_of WHERE a.tenant_id =
  $1 AND a.duplicate_kind IS NOT NULL AND (t.id IS NULL OR t.duplicate_kind IS NOT NULL OR t.dedup_key
  IS DISTINCT FROM a.duplicate_of_key OR t.asserted_at IS NULL OR t.asserted_at < a.asserted_at) AND
  (a.asserted_at, a.id) > ($afterAssertedAt, $afterId) ORDER BY a.asserted_at, a.id LIMIT $n` (the
  keyset predicate is omitted on a first page; **oldest assertion first**): index 2 drives it, the
  target is a primary-key probe. Phase 3's integration test records
  its `EXPLAIN` (index 2 + PK nested loop, no seq scan on `documents`), and a **near alias whose
  canonical is unchanged is not returned** (no endless reindex churn, see Phase 5 acceptance).
  **Lock behavior (stated, measured, not "lock-light"):** the runner runs each file in one
  transaction, so no `CONCURRENTLY`, and every lock taken in a file is held to that file's commit. That
  is why the work is split by lock class, not just by validate-vs-not:
  - `0020` / `0021` (`ADD COLUMN` nullable, no default: metadata-only on PG 11+; `ADD CONSTRAINT ...
    FOREIGN KEY/CHECK ... NOT VALID`: no scan, the FK takes a brief `SHARE ROW EXCLUSIVE` on
    `documents`) hold `ACCESS EXCLUSIVE` on `documents` but do **no scan**, so the hold is
    milliseconds. They deliberately contain **no `CREATE INDEX`**: were a scan in the same
    transaction, the `ACCESS EXCLUSIVE` would block *reads* (`doc:<uuid>` detail, wiki browse, sweep
    refs) for its whole duration.
  - `0022` (three `CREATE INDEX`, no other statement) takes `SHARE` only: **writes to `documents` are
    blocked, reads continue**, for one table scan per index (the partial indexes are empty at
    creation: every `dedup_key`/`duplicate_kind` is NULL, so a scan, not an index fill).
  - `0023` (`VALIDATE CONSTRAINT`, after the indexes exist, so the FK validation's referenced-row
    probes use the PK and the CHECKs scan once) takes `SHARE UPDATE EXCLUSIVE` (writes not blocked;
    the FK also `ROW SHARE` on the same table).
  **Lock-queue wait (the part hold-time analysis misses).** An `ACCESS EXCLUSIVE` request queues
  behind any open transaction touching `documents` (a sweep, a reindex, a long reader), and every
  later read and write then queues behind *it* until it is granted. So **each of `0020`-`0023`
  begins with `SET LOCAL lock_timeout = '5s'`** (transaction-scoped, reset at commit/rollback, so it
  cannot leak to the pool). Failure behavior: the statement errors with SQLSTATE `55P03`, the
  runner's per-file transaction rolls back (ledger row not written, `migrate.ts` header), and
  `runMigrations` throws, so **boot fails fast and is retried in full at the next boot** (orchestrator
  restart); it never stalls the table for longer than the 5 s timeout. The ops note says "a
  `lock_timeout` boot failure on a migration `0020`-`0023` is retryable; restart when the long
  transaction ends". **Verified against `apps/server/src/bootstrap/migrate.ts` (2026-10-15), and
  what it forces here:** (a) the runner takes **no cross-replica advisory lock**: replicas booting
  together each see the file as unapplied and each `BEGIN`; the second blocks on the first's DDL lock
  and, once the first commits, re-runs the same DDL against the changed table. Existing migrations
  use no `IF NOT EXISTS`, so that second boot would fail with `42701`/`42P07` and be retried (the
  ledger insert is `ON CONFLICT DO NOTHING`). `0020`-`0023` therefore **must be idempotent**:
  `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, and each `ADD CONSTRAINT` wrapped in a
  `DO` block that checks `pg_constraint` first (`VALIDATE CONSTRAINT` is already re-runnable), tested
  by applying each file twice and by two concurrent runners. (b) A rolled-back file leaves no
  partial state: the runner wraps each file plus its ledger insert in one `BEGIN`..`COMMIT`, and
  PostgreSQL DDL is transactional, so a `55P03` rolls back every column/constraint of that file.
  (c) **Connection-affinity hazard, found while verifying:** `main.ts:1691` passes a `Pool` as the
  runner's `PgClient`, so `BEGIN`, the file, the ledger insert and `COMMIT` are four separate
  `pool.query` calls that are not guaranteed to share a connection, and a `SET LOCAL lock_timeout`
  would not be guaranteed to apply to the DDL after it. Phase 3's first step either confirms the
  pool reuses one idle client for strictly sequential calls and pins that with a test, or (preferred,
  a three-line change) has `main.ts` pass a single `migrationPool.connect()` client to
  `runMigrations`, released in the existing `finally`; the lock-timeout integration test is written
  against that. `0022`'s `CREATE INDEX` takes `SHARE` (blocks writers, not readers), so the same
  `lock_timeout` bounds only its acquisition wait; the build itself is bounded by the pool-independent
  threshold below.
  **Acceptance threshold (not just "record the time"):** Phase 3 measures `0022` and `0023`
  separately on a scratch table of >= 1M `documents` rows (the largest table; 200k understates it)
  and records both wall times in the migration headers as `0019` does. `0022`'s write-block must be
  <= 30 s (the pool's `statement_timeout`; a longer block would fail every concurrent write) or the
  phase does not merge without an **explicit, recorded owner sign-off** naming the measured time and
  the maintenance window; `0020`/`0021` are asserted to take no scan (the integration test checks
  `pg_locks`/`EXPLAIN` shows no `Seq Scan` and wall time < 1 s). No backfill in the migration; NULL keys
  simply mean "not yet comparable", and
  `asserted_at` is NULL on every pre-existing row until the Phase 6 backfill (`asserted_at >= $4`
  never matches NULL: **an existing document is not an alias target until backfilled**, tested).
  *Override:* a side table `document_dedup`.
- **A2: minimum normalized length, provisional 200 characters** (a `DEDUP_MIN_CHARS` constant in `domain/dedup.ts`, **not an env knob**; its value is edited
  from Phase 2's recorded amendment), so
  short boilerplate ("TODO", empty template pages) is never collapsed. **Provisional:** Phase 1's
  length distribution may change it; Phase 3 takes the value from Phase 2's recorded amendment, not
  from this paragraph. Same for `tau`/`theta`/`K` (O1): none is hardcoded before Phase 1 numbers exist.
- **A3: normalization = Unicode NFC, `\r\n`/`\r` -> `\n`, trim trailing whitespace per line, trim
  the whole string; no case folding, no markup stripping.** A pure function in
  `packages/indexing/src/domain/`. Conservative on purpose: a miss costs one duplicate (today's
  behavior), a false match hides a document.
- **A4: two fingerprints, both stored on the row, both pure functions in `domain/dedup.ts`.**
  `ingest_fingerprint` = sha256 of `dedup_key`, **`assertedAt`** (normalized ISO), `Embedder.model`,
  `layer2Enabled`, `layer4Enabled`, the chunker strategy id, **the resolved runtime pipeline settings
  (`PipelineSettings`, below)**, and `DEDUP_PIPELINE_VERSION`: every input that determines the derived
  rows (per Grounding's verified list plus the env-driven settings below).
  **`PipelineSettings` (env-driven; found by re-verifying `main.ts`'s wiring, 2026-10-15):** a plain
  DTO `{ chunkerOverrides, chunkSizeTokens, tokenizerModel }` built **once at the composition root**
  from exactly what `main.ts` hands the chunker and tokenizer: `chunkerOverrides` is
  `buildChunkerOverrides(indexingConfig)`'s output (`targetTokens`, `prefixReserveTokens`,
  `overlapTokens` from `INDEXING_CHUNK_TARGET_TOKENS` / `_PREFIX_RESERVE_TOKENS` / `_OVERLAP_TOKENS`),
  `chunkSizeTokens` is `INDEXING_CHUNK_SIZE_TOKENS` (a legacy knob the chunker currently does not
  consume, `indexing.config.ts` ~line 138; it is folded anyway: over-triggering is the accepted
  direction and a future consumer cannot silently bypass the fingerprint), and `tokenizerModel` is the
  **effective** id `indexingConfig.tokenizerModel ?? embeddingConfig.model` (`main.ts` ~2041), not the
  raw env value. These change chunk boundaries and token counts, hence chunks, embeddings and
  `fact_context`, so without them `INDEXING_SKIP_UNCHANGED` would leave every unchanged document
  `unchanged` after an env change and silently end O2's "a config change is picked up at the next
  sweep". `PipelineSettings` is threaded to `IndexDocument`/`ReindexDocument` deps at every
  construction site (rule 13: built from `indexing.config.ts`, the use cases never read env), and
  `computeIngestFingerprint` serializes it as stable key-sorted JSON (an absent override and an
  explicit default value are *different* inputs; that is accepted over-triggering). **Re-verified
  against `main.ts` (2026-10-15), the complete env-driven set that reaches per-document derived
  rows:** the three chunker overrides, `INDEXING_CHUNK_SIZE_TOKENS`, `INDEXING_TOKENIZER_MODEL`,
  `EMBEDDING_MODEL` (already `Embedder.model`), and the per-tenant/per-source layer config
  (`layer2Enabled`/`layer4Enabled`, already fields). `ENRICHMENT_ENABLED` is parsed but unused
  (`main.ts` binds it to `_enrichmentConfig`); `INDEXING_RAPTOR_*`, community-detection and
  resolution settings act on batch paths, not per-document write inputs; `codeAnalysisConfig` affects
  only `source = 'code'`, which is out of scope. The implementer re-greps `main.ts`'s
  `DocumentIngestService` deps for any env-derived value added since. `row_fingerprint` = sha256 of
  `title`, `sourceUrl` and the stable (key-sorted) JSON of the stored metadata **minus**
  `REINDEX_DEFAULTS_METADATA_KEY` (whose `assertedAt`/`contextDefaults` are already covered by
  `ingest_fingerprint`/`dedup_key`'s context fingerprint, and which would otherwise be double-counted
  and make the comparison order-sensitive). `getDedupState` returns both so the decision needs no
  extra read. `decideDedup` has four results: `unchanged` (both equal and the row is in a consistent
  state: non-alias with chunks, or with zero chunks when its normalized content is below the chunk
  minimum / parses to nothing, i.e. a legitimately empty document; or an alias that is reachable per
  A1's single predicate, no second definition) -> return the
  stored result, write nothing; **`row_only`** (`ingest_fingerprint` equal, `row_fingerprint`
  differs) -> new `DocumentStore.updateDocumentRow` updates `title`/`source_url`/`metadata`/
  `row_fingerprint`/`updated_at` and nothing derived (so the row is never left stale); `alias`;
  `canonical`. A changed `assertedAt` on same-content re-delivery changes `ingest_fingerprint`, so it
  is never short-circuited: it falls to the alias lookup (D4 freshness rule) or a full write, whose
  `fact_context` carries the new `assertedAt`. **`DEDUP_PIPELINE_VERSION` covers** (listed in the
  constant's doc comment and the spec): the chunker's strategy table and its **compiled-in default** size constants (the env-driven
  overrides are fingerprinted separately as `PipelineSettings`, not by source hash),
  `prefix.ts`'s assembly, the Layer-1/Layer-2 prompt templates, the Layer-4 entity/link extraction
  prompt, `buildChunkWrite`'s derivation and the enrichment layer-routing settings that decide which
  layer runs (`layer2Enabled`/`layer4Enabled` are fingerprint fields). **The input surface is
  pre-resolved here (grepped 2026-10-15), not left to implementation:** prompts live as
  `buildLayerNPrompt` functions in `packages/enrichment/src/adapters/llm/{layer1-prefix-fusion,
  layer2-propositions,layer4-entity-extraction}.ts`; chunk/prefix derivation lives in
  `packages/indexing/src/domain/{chunking/*.ts,prefix.ts,enrichment-layer-defaults.ts}` and
  `packages/indexing/src/app/ingest-pipeline.ts`. RAPTOR/community/HyDE/page- and answer-synthesis
  files (`layer4-community-summary.ts`, `layer5-hyde.ts`, `page-synthesis.ts`,
  `answer-synthesis.ts`) are *not* in it: they run in batch/query paths, not per-document write
  inputs. **Mechanism: a pinned source-hash test per owning package, so a missed input fails loudly
  instead of relying on a manual bump.** Rule 14 forbids `indexing/` reading `enrichment/`'s files, so
  each package pins its own: `indexing/`'s test hashes the text of every file in its list above and
  `enrichment/`'s test hashes its three prompt files; either fails with "derived-row inputs changed:
  bump the ingest pipeline version constant (see spec-indexing.md, Ingest dedup), or, if the change is
  provably behavior-neutral (comment/formatting only), update the pinned hash". The message is
  deliberately generic: neither package names the other's files (rule 14 in spirit); the
  `indexing/` test, which owns the constant, additionally names it. A bump costs one
  re-enrichment of every document at its next sweep, which is why the neutral-change path exists.
  Over-triggering is the accepted direction; under-triggering is what the test removes. The LLM *model id* is
  deliberately not in the fingerprint (it is a provider setting, not a pipeline semantic; swapping it
  does not invalidate stored derived rows, matching today's behavior).
- **A5: no inline release or promotion, ever; reachability is derived, repair is the loop's job
  (Phase 6).** Nothing in an ingest or delete call touches *other* documents' alias state. A canonical
  that is deleted (`ON DELETE SET NULL`), rewritten (its `dedup_key`/`asserted_at` changes, including
  to NULL from a switch-off replica) or converted to an alias simply makes its aliases *unreachable*
  by the A1 definition; there is no release `UPDATE`. The repair loop finds them with the A1 query and
  re-ingests each with `ReindexDocument` from retained content, at most `REPAIR_BATCH`
  (a hardcoded constant, 25) per tenant per tick, **outside** any ingest or delete call, so one edit never adds
  N x (LLM + embedding) latency to a connector delivery and no repair failure can fail the originating
  ingest. The lag is bounded by one tick interval and is the documented price. **The loop covers every
  tenant by default** (`TenantLister`, as `detect-cross-tenant-links` does; A9), and the loop has no
  disabled setting (D7), so there is no configuration in which an alias can exist and nothing will
  ever repair it. Operators can *pause* repair (not remove it) with
  `INDEXING_DEDUP_REPAIR_TICK_DOCS=0` (D7): probing and the gauge continue, no reindex happens.
- **A6: concurrency = per-key advisory lock plus a two-row id-ordered lock; no transaction ever locks
  more than two `documents` rows.** **Both `writeDocument` (when the call carries `lockKey: true`, which the use case sets only when
  `dedupEnabled`; a `INDEXING_SKIP_UNCHANGED`-only replica persists keys but takes no lock and writes
  NULL `asserted_at`, so it is never an alias target) and `writeAliasDocument` take, as the
  first statement of their transaction and before any `documents` row lock**, `pg_advisory_xact_lock(
  hashtextextended(tenant_id::text || dedup_key, 0))`, which serializes concurrent first-writers of
  one key (no unique index: existing duplicates make one unbuildable). `writeDocument` without `lockKey`
  (dedup off) takes no advisory lock. The key lock alone is **not** enough
  (two documents whose contents swap concurrently take different key locks, each finds the other as
  "canonical"), so `writeAliasDocument`, in its transaction: (1) resolves its own row id (if it
  exists, an unlocked read) and the candidate canonical id, (2) `SELECT id FROM documents WHERE id =
  ANY($ids) ORDER BY id FOR UPDATE` (ascending id, at most two rows, `LockRows` sits above the `Sort`
  node so acquisition follows the sort), (3) re-verifies on the locked canonical `duplicate_kind IS NULL
  AND dedup_key = $expected AND asserted_at >= $incoming`, and only then upserts itself as an alias;
  on a failed re-check it returns `lost_race` and the use case falls back to a full `writeDocument`.
  **`writeDocument` takes the advisory key lock first and then locks only its own row** (the
  upsert's implicit row lock, as today) and never touches another document's row (it neither selects
  aliases nor releases them), so the global order is: advisory key lock, then at most {own, canonical}
  ascending by id. `writeDocument` acquiring the advisory lock *before* its upsert is what makes the
  order total: otherwise a `writeDocument` holding its row lock could wait on the advisory lock a
  `writeAliasDocument` holds while that one waits on the row. **Same-tenant integrity of
  `duplicate_of`:** the canonical is selected/locked/re-verified under `FORCE ROW LEVEL SECURITY`
  (`app.tenant_id` set per transaction), so another tenant's id is invisible, the re-check finds no
  row and the call returns `lost_race`; a composite `(tenant_id, duplicate_of)` FK is therefore not
  added (it needs a `UNIQUE (tenant_id, id)` build that blocks writes on the largest table, and
  `ON DELETE SET NULL` would also have to name only `duplicate_of`). A Phase 3 integration test
  passes another tenant's document id to `writeAliasDocument` and asserts `lost_race` and no row
  change. Every multi-row locker follows
  it and no transaction waits while holding a lower-ordered lock behind a higher one, so the lock graph
  is acyclic; the only multi-row locker is `writeAliasDocument`, and the bulk `releaseAliases` (A5/Phase
  6) uses `FOR UPDATE SKIP LOCKED` and therefore never waits at all. Safety does not rest on the lock
  order alone: an alias pointing at a row that was rewritten, or that became an alias, is *unreachable*
  by A1's definition and is repaired by the loop, which is what turns the swap case and the
  A->B->C chain into self-healing states instead of corruption. DB `CHECK (duplicate_of IS DISTINCT FROM
  id)` is the last backstop (a cycle needs two aliases pointing at each other; step (3) makes the
  second one `lost_race`).
- **A7: near-duplicate candidate lookup runs inside `indexing/` over its own tables**
  (`embeddings` x `chunks` x `documents`, tenant-scoped, RLS on), not through `IndexQuery`, because it
  must exclude non-eligible documents and is write-path, not retrieval. The statement reuses
  `SENSITIVITY`-equality (not the retrieval filter fragments). **Its port is the named, narrow
  `NearDuplicateIndex` (`[near]`, Phase 3; one method, `findNearCandidates`), implemented by
  `PgDocumentStore`'s sibling adapter in the same package and consumed only by Phase 5's decision
  step.** It returns plain DTOs that already carry everything Phase 5 compares (candidate stored
  `content`, `format`, `metadata`, `chunkCount`, per-sampled-chunk best cosine), so Phase 5 needs no
  further store method and no second read.
- **A8: telemetry via a composition-root-owned `onDedupOutcome` callback** on the use cases'
  deps (throwing callback swallowed), same pattern as `onDenseArmOutcome`.
- **A9: tenant enumeration for the repair loop is `tenancy/`'s `TenantLister` (as
  `detect-cross-tenant-links.ts` and `get-code-language-telemetry.ts` do), supplied to the scheduler
  as an injected `listTenantIds: () => Promise<string[]>` function from the composition root
  (`main.ts:1595` already constructs `PgTenantLister`), so the scheduler itself imports no tenancy
  type.** Not an explicit env list: the sibling schedulers' empty-default lists are acceptable for
  opt-in batch jobs, but this loop is a correctness backstop for a state any tenant can reach.
  There is deliberately **no tenant list at all**: a tenant outside a list could still hold aliases
  nothing would repair. An enumeration failure is a logged tick error, retried next tick.
  **Multi-database (`db_target`) story, stated and enforced:** `TenantLister` only *enumerates* ids
  (the `tenants` table is tenancy's, on the default pool). Every data read/write for a tenant goes
  through `PgDocumentStore`, which is constructed with the **same `TenantPoolMap` and
  `TenantResolver` the ingest path uses** (`main.ts:2056`, `new PgDocumentStore(pools,
  tenantResolver)`) and resolves the pool per call via `withTenantScopedConnection`
  (`resolution.dbTarget ?? "default"`, `tenant-scoped.ts:44`). `DedupRepairStore` is implemented by
  that same class, so alias creation, the repair loop, the backfill and `ReleaseDedupAliases` always
  hit the pool of the database that tenant's documents live in; a dedicated-instance tenant's aliases
  are repaired and released exactly like a default-pool tenant's. There is no "default pool"
  fallback for a tenant whose `db_target` has no registered pool: the store throws (`no connection
  pool registered for db_target ...`), the loop counts it as a per-tenant error (`onTenantError`, the
  tick continues) and the release tool exits non-zero naming the tenant, so the failure is loud,
  never a silent skip. `tools/release-dedup-aliases.ts` therefore builds its `TenantPoolMap` from
  the same tenancy env namespace as `main.ts` (default pool plus every registered `db_target`
  pool) and passes it with a `PgTenantResolver` to `PgDocumentStore`; it never opens a bare single
  pool for all tenants. `main.ts`'s `listTenantIds`/store wiring takes no pool argument of its own.

## Phase 1: Measure (no production code change)

**Why first:** both the near-duplicate thresholds and the real duplicate prevalence are empirical, and
Phase 5's go/no-go and A2's minimum length need numbers (roadmap WS principle: measured, not
trusted). Nothing under `packages/` or `apps/` changes.

- `tools/dedup-measure.ts` + `.test.ts`: reuses the corpus/seeding approach of
  `tools/dense-arm-scale-check.ts` and `tools/fixtures/golden-set-corpus.json`; seeds a dedicated
  scratch DB guarded by `tools/assert-safe-test-postgres.ts` through exported ports only (rule 11,
  rule 14; no raw inserts into another module's tables).
- Builds a labelled pair set from the golden corpus: exact copies (reformatted whitespace/line
  endings), near copies (reflow, small prose edits), **fact-flipped near copies** (number/negation
  changed), and unrelated same-topic pairs.
- Reports: raw-text hash match rate vs normalized match rate; chunk-embedding cosine distributions of
  the four classes **under prefix-fusion enrichment** (two enrichments of identical text differ, so
  cosine of true copies is < 1.0; this is the number `tau` must clear); proposed `tau`/`theta`/`K`;
  the guard's false-accept / false-reject on the fact-flipped class; length distribution for A2;
  **for O3, the fraction of byte-equal cross-source pairs that are eligible under D3/D4** (equal
  context fingerprint *and* `alias.assertedAt <= canonical.assertedAt`), reported separately for the
  ordering condition and the fingerprint condition, on the golden corpus with controlled per-pair
  `assertedAt` and `ContextDefaults` (a **synthetic** figure, reported as such: the tool's author
  controls both conditions, so it can reach any bar by construction and is never the O3 evidence by
  itself) and on a **real-data sample** of cross-source duplicates exported by the owner (e.g. real
  Confluence pages and their Slack/webhook re-posts with real `assertedAt` and context defaults), which
  is the O3 evidence. **Fixture path:** `IndexDocumentInput` already carries `assertedAt` and `contextDefaults`
  (`dtos.ts:55-70`), so the pair set is ingested through the exported `DocumentIngest` port with
  per-pair values and needs no raw inserts; Phase 1's first step confirms this against
  `dense-arm-scale-check.ts`'s seeding (which writes through `DocumentStore` with its own
  `factContext`) and, if its builder cannot set them, extends the builder, not the tables.

**Tests:** the tool's pure helpers (percentiles, confusion counts, pair generation) are unit-tested;
the run itself is a measurement artifact, not a gated test (as W5 Phase 1).

**Observability & rollback:** none (tooling, scratch DB). Rollback: delete the tool.

**Acceptance:** the tool's report (committed as a measurement note at
`docs/plans/plan-workstream-7-measurements.md`, referenced by the Phase 2 spec amendment; Phase 1 does
**not** edit `docs/roadmap.md`, whose only editor is Phase 7) records the distributions, the proposed
parameters, a go/no-go recommendation for O1 and for O3 (the eligible-pair fraction), with the
fact-flipped false-collapse count. **O3's verdict rests on the real-data sample:** the note must
either report the eligible-pair fraction measured on a real sample (size stated) or record the O3
verdict as **"unmeasured, default no-go"**; a synthetic-only figure is reported but cannot yield "go".
**Owner step and deadline:** at Phase 1's start the executor notifies the owner (a note in the
Phase 1 PR/branch and a message) asking for the cross-source sample. Phase 1 closes **14 calendar
days after its tool is otherwise complete**; if no sample has arrived by then, the measurement note
records O3 as "unmeasured, default no-go" and Phase 2 proceeds on that verdict (a later sample
reopens O3 as a new amendment, it does not hold the plan). A2, `tau`, `theta` and `K` stay
provisional until this lands. Phase 1 also adds a
`docs/plans/plan-workstream-7-measurements.md` row to `docs/documentation_index.md` (summary plus a
read-when condition), per the project rule that the index lists every document.

## Phase 2: Decision gate and spec amendments (docs only)

**Why next:** this adds columns to `documents`, a new ingest-time behavior and a new relation between
documents; the repo convention is spec amendment before code (`plan-workstream-4.md` Phase 1,
`plan-workstream-5.md` Phase 2).

- Owner decides O1 and **O3** (and confirms O2) from Phase 1's numbers. If O3 is no-go (including
  "unmeasured, default no-go"), Phase 3's `[alias]` deliverables and Phases 4, 5 and 6 are recorded
  Skipped with the evidence, Phase 3's `[4b]` subset is the only part of Phase 3 built, and this plan
  collapses to that subset plus Phase 4b plus doc closure.
- Amend `spec-indexing.md`: `documents` columns (A1) in "Core tables", a "Ingest dedup" section
  (the D1 table, D2-D7, replace-on-reindex rules below), the **complete** port additions under
  "Ports" (every method with its DTO signature, as enumerated in Phase 3: the `DocumentStore`
  additions, the new narrow `DedupRepairStore` and, if O1 is go, the new narrow
  `NearDuplicateIndex`), the three kill switches, the A1 reachability definition, and the Scalability/Observability notes.
- Amend `spec-fact-context.md` (one paragraph: dedup is not supersession and writes no
  `fact_supersessions`), `spec-reconciliation.md` (non-goal: equivalent copies are collapsed
  upstream; aliases have no facts to compare; guard-rejected near pairs reach it unchanged) and
  `spec-connectors.md` ("Deletion correctness"/"Semantics the runtime guarantees": an alias is a
  normal indexed ref; sweep behavior unchanged; connectors and the runtime see no change).
- The `spec-indexing.md` amendment records A4's `DEDUP_PIPELINE_VERSION` coverage list and the
  "Layer-4 entities/links and RAPTOR/community state are not invalidated on canonical -> alias"
  note from Phase 4.
- If O1 is no-go, mark Phase 5 *Skipped* with the evidence (and `NearDuplicateIndex` unbuilt).
- **Record owner dispositions here, not only in Security:** (a) the webhook same-tier citation-
  integrity residual risk (Security section): the owner either accepts "tier-N webhook is a peer of
  every tier-N source" or selects the one-line override (exclude `webhook` as an alias-target
  source), and the choice is written into the spec amendment; (b) arrival-order dependence (D3's
  S1/S2/C example) is accepted as stated. Phase 3's `[alias]` items do not start without both recorded.
- **Record the cheapest viable subset explicitly, before Phase 3 starts.** The amendment states, as
  a table the executor must read first: **O3 no-go or unmeasured -> build only Phase 3 `[4b]` (one
  migration, `0020`, three columns, pure fingerprint functions, `getDedupState`/`updateDocumentRow`,
  `writeDocument`'s three-column persistence) plus Phase 4b plus Phase 7's non-alias docs; do NOT
  start any `[alias]` item, migration `0021`-`0023`, `DedupRepairStore`, the repair scheduler or the
  release tool.** O3 go -> full Phases 3-4/6 (Phase 5 per O1). Phase 3's first step is to read this
  table and tag its work list accordingly.

**Tests:** doc consistency review only (plan-review of the amendments, markdownlint).

**Observability & rollback:** none. Rollback: revert the docs.

**Acceptance:** D1-D7 are normative in `spec-indexing.md`, O1 is recorded with evidence, and later
phases' deliverables match the chosen option.

## Phase 3: Inert plumbing (migration, pure domain, store methods, switches)

**Conditional on O3 (go) for the `[alias]` items; the `[4b]` items are built whenever Phase 4b is
wanted, and are the *only* Phase 3 items an O3 no-go builds.** Every deliverable below is tagged
`[4b]` (needed by Phase 4b: fingerprint columns/migration `0020`, the pure fingerprint functions and
`decideDedup`'s `unchanged`/`row_only` branches, `getDedupState`'s base DTO, `updateDocumentRow`,
key/fingerprint persistence in `writeDocument`, `skipUnchangedEnabled` + its config) or `[alias]`
(everything else). **Why next:** everything behind it needs the columns, the pure decision logic and
the config; shipping it inert (all switches off => byte-identical behavior) makes the next phase a
small, reviewable behavior change.

- **Reading guide (Phase 3a / 3b):** treat Phase 3 as two parts by tag. **3a = every `[4b]` item**
  (migration `0020`, `normalizeContent`/`contextFingerprint`/`computeDedupKey`/
  `computeIngestFingerprint`/`computeRowFingerprint`, `PipelineSettings`, `getDedupState` base DTO,
  `updateDocumentRow`, the `[4b]` clause of the key-persistence rule, `skipUnchangedEnabled`, the
  `[4b]`-only schema test). **3b = every `[alias]`/`[near]` item** (migrations `0021`-`0023`,
  `DedupRepairStore`, `NearDuplicateIndex`, the `[alias]` clause, the lock-timeout/EXPLAIN/swap
  tests, `dedupEnabled`/`nearDedupEnabled`/repair config). An O3 no-go build reads and builds 3a only
  and stops at this guide's 3b boundary; the tags, not the heading, remain the canonical reference
  (other sections cite them).
- **First step (before any migration is written):** resolve A1's three runner findings: write the
  migrations idempotent (`IF NOT EXISTS` / guarded `DO` blocks) because the runner holds no
  cross-replica lock; assert file-level atomicity (a `55P03` leaves no partial columns); and fix or pin
  the pool connection-affinity hazard at `main.ts:~1691`. Also run the `new IndexDocument(` /
  `new ReindexDocument(` construction-site grep (config bullet below).
- Migrations (A1; each file's lock class is stated there, no file mixes an `ACCESS EXCLUSIVE`
  statement with a scan, and **each file's first statement is `SET LOCAL lock_timeout = '5s'`**, A1
  "Lock-queue wait"): `0020_add_document_dedup_fingerprints.sql` `[4b]` (three nullable columns),
  `0021_add_document_alias_columns.sql` `[alias]` (`asserted_at`, `duplicate_of`, `duplicate_of_key`, `duplicate_kind`,
  `NOT VALID` FK and CHECKs; metadata-only), `0022_add_document_dedup_indexes.sql` `[alias]` (the
  three partial indexes only; `SHARE`, writes blocked, reads continue; wall-time acceptance in A1),
  `0023_validate_document_dedup_constraints.sql` `[alias]` (`VALIDATE CONSTRAINT`, after `0022`); RLS
  already covers the table (no new table). **Rollback precondition:** dropping the columns or rolling back to a pre-Phase-3 build is
  valid **only while zero rows have `duplicate_kind IS NOT NULL`** (the Phase 6 rollback's end state:
  verify with a count). Once aliases exist, dropping the columns leaves alias rows permanently hidden
  and a pre-Phase-3 writer keeps a stale `dedup_key`/`asserted_at` on a rewritten canonical, so a later
  arrival could falsely alias to changed content; in that state the only rollback is Phase 6's ordered
  release first. Before the switch has ever been on, no such rows exist and revert/`DROP COLUMN` is
  safe.
- `packages/indexing/src/domain/dedup.ts` (new, pure, no I/O): `normalizeContent` (A3) `[4b]`,
  `contextFingerprint` `[4b]`, `computeDedupKey` `[4b]`, `computeIngestFingerprint` (A4) `[4b]`,
  `computeRowFingerprint` `[4b]`, `isDedupEligible` `[alias]` (D3: source, code exclusion, min
  length), `volatileTokens` + `volatileTokensEqual` `[alias]` (D5, used in Phase 5), `decideDedup`
  returning `{ kind: "canonical" | "unchanged" | "row_only" | "alias", ... }` (`canonical`,
  `row_only` and the *non-alias* arm of `unchanged` are `[4b]`; `alias`, and `unchanged`'s
  reachable-alias arm with its `duplicate_kind`-while-`INDEXING_DEDUP`-off exclusion, are `[alias]`
  and compiled/used only when `0021` is in the build). `node:crypto` only; no framework types (rule 4).
- **Port surface, enumerated in full (nothing in a later phase may widen it; Phase 5's needs are
  enumerated here as `NearDuplicateIndex`, below).** `DocumentStore`
  (`domain/ports.ts`) gains **required** methods, same "every implementer in the same change, update
  both `satisfies DocumentStore` test doubles" convention the port already follows:
  - `[4b]` `getDedupState(tenantID, source, sourceID)` -> `{ documentId, ingestFingerprint,
    rowFingerprint, chunkCount } | null` (`chunkCount: number`, so Phase 4b's `unchanged` can return
    `IndexDocumentResult.chunksIndexed` without a second read). `[alias]` widens the same DTO in this
    same phase, before any consumer, with `duplicateKind`, `duplicateOf` and `reachable`
    (**exactly A1's reachable predicate**, including `asserted_at` and `duplicate_of_key`, computed in
    the same statement so the short-circuit needs no second round trip; the former
    `canonicalConsistent` name is not used, so there is one definition). Phase 4 (exact dedup) does not read it.
  - `[4b]` `updateDocumentRow(tenantID, source, sourceID, { sourceUrl, title, metadata,
    rowFingerprint })` (A4 `row_only`; returns `boolean`, false if the row vanished).
  - `[alias]` `findCanonicalByDedupKey(tenantID, dedupKey, excludeSource, notOlderThanAssertedAt)` ->
    `{ documentId, source, sourceID, assertedAt } | null` (the D4 `ORDER BY`).
  - `[alias]` `writeAliasDocument(tenantID, doc, { dedupKey, ingestFingerprint, rowFingerprint,
    assertedAt }, canonicalDocumentId, canonicalDedupKey, kind)` (`canonicalDedupKey` is persisted as
    `duplicate_of_key` and is the `$expected` key of A6's re-check) -> `{ written: true, documentId } | { written: false,
    reason: "lost_race" }` (A6: locks, re-check, upsert as alias, delete its own stale derived rows
    exactly as `writeDocument` does; aliases that pointed at it become unreachable by A1's definition
    and are left to the loop).
  - `writeDocument`'s `DocumentWrite` gains optional `dedupKey`, `ingestFingerprint`,
    `rowFingerprint` `[4b]` and `assertedAt`, `lockKey` `[alias]` (only the `[alias]` build's SQL
    references `asserted_at`/`duplicate_*`; see the key-persistence rule).
  A **new, narrow port `DedupRepairStore`** (`domain/ports.ts`, rule 14: one port per consumer
  relationship; consumers are `PromoteUnreachableDuplicates`, the backfill and `ReleaseDedupAliases`
  only, none of which needs ingest's `DocumentStore`), all `[alias]`, implemented by `PgDocumentStore`
  and faked in unit tests, with its signatures fixed here:
  - `listUnreachableAliases(tenantID, { limit, after?: { assertedAt, id } })` -> `{ documentId,
    source, sourceID, assertedAt }[]` (the A1 query, keyset-paged, oldest assertion first).
  - `countUnreachableAliases(tenantID, { cap })` -> `{ count, capped }` (the observability gauge,
    Phase 6).
  - `countReachableAliases(tenantID, { cap })` -> `{ count, capped }` (the release tool's dry-run).
  - `releaseAliases(tenantID, { limit })` -> `number` (operator path, Phase 6: `UPDATE ... WHERE id IN
    (SELECT id ... FOR UPDATE SKIP LOCKED)` setting `duplicate_of` NULL on reachable aliases, never
    waits on a lock).
  - `listUnkeyedDocuments(tenantID, { afterId?, limit })` -> `{ documentId, source, sourceID, format,
    content, title, sourceUrl, metadata, updatedAt }[]` (backfill: documents with `dedup_key IS NULL`,
    keyset on id; `updatedAt` is returned as the **text** form of `updated_at`, `updated_at::text`, so
    microsecond precision survives the JS boundary).
  - `setDedupKeys(tenantID, documentId, { dedupKey, rowFingerprint, assertedAt, expectedUpdatedAt })`
    -> `boolean` (backfill: a single-row `UPDATE ... WHERE id = $ AND dedup_key IS NULL AND
    updated_at = $expectedUpdatedAt::timestamptz` touching only those three columns, never
    `ingest_fingerprint`. The `updated_at` guard is what makes it safe against a rewrite between the
    list and the set: every write, including a switch-off or skip-only replica's, bumps `updated_at`
    (`UPSERT_DOCUMENT_SQL`), so a row rewritten with new content fails the guard and returns `false`,
    to be re-listed next tick. `dedup_key IS NULL` alone is not enough, because those replicas
    write NULL keys on rewrite).
  A **second new narrow port `NearDuplicateIndex`** (`domain/ports.ts`, `[near]`: built only if O1 is
  go, on top of an O3-go build; consumer is Phase 5's decision step only), implemented by a
  `PgNearDuplicateIndex` adapter in `adapters/postgres/` (rule 11: it reads `embeddings`/`chunks`/
  `documents`, all indexing-owned) and faked in unit tests:
  - `findNearCandidates(tenantID, { chunkEmbeddings: number[][], excludeSource: string,
    notOlderThanAssertedAt: string, perChunkLimit: number, candidateLimit: number })` ->
    `{ documentId, source, sourceID, dedupKey, assertedAt, format, metadata, content, chunkCount,
    chunkMatches: { sampleIndex: number, cosine: number }[] }[]`. Semantics: only documents with
    `duplicate_kind IS NULL`, a non-NULL `dedup_key` and `asserted_at >= notOlderThanAssertedAt`, not
    `source = 'code'`, not `excludeSource`; `chunkMatches` holds, per sampled chunk, the best cosine
    to that candidate's chunks (absent where none reached `perChunkLimit`'s window); `content`/
    `format`/`metadata` are the stored values the domain needs for `volatileTokensEqual` and the
    context-fingerprint recompute (the fingerprint is not a stored column, so it is recomputed from
    `metadata`'s reindex defaults + `format`); `chunkCount` feeds the chunk-count ratio bound. Plain
    DTOs only (rule 10); embeddings cross as `number[][]`, never a driver vector type. The statement
    shape is Phase 5's first-step decision (W5's per-arm ANN shape); this signature does not change
    with that choice.
  **`writeDocument` key-persistence rule, stated per switch and per tag (the only unconditional
  behavior change, and only for its own row).** Two schema shapes exist, because an O3 no-go builds
  only migration `0020`:
  - **`[4b]` clause (schema = `0020` only; the only clause a no-go build contains).** `writeDocument`
    persists exactly three columns on its own row, `dedup_key`, `ingest_fingerprint` and
    `row_fingerprint`: all three computed values when `skipUnchangedEnabled`, all three NULL when it
    is off (a switch-off replica never keeps a stale key that would later match the wrong content).
    The `[4b]`-only `UPSERT_DOCUMENT_SQL`/`writeDocument` **never references** `duplicate_of`,
    `duplicate_of_key`, `duplicate_kind` or `asserted_at`, and `DocumentWrite` has no `assertedAt`/
    `lockKey` field in that build; it takes no advisory lock.
  - **`[alias]` clause (schema = `0020` + `0021`; added only if O3 is go).** The same statement
    additionally (a) with `dedupEnabled` takes A6's advisory key lock (`lockKey`) and persists
    `asserted_at`; (b) with **only** `skipUnchangedEnabled` takes no lock and writes `asserted_at`
    NULL, so that replica's rows are never alias targets; (c) with both off writes `asserted_at` NULL
    (and any alias that pointed at the row becomes unreachable by A1's definition); (d) in every case
    clears its own `duplicate_of`/`duplicate_of_key`/`duplicate_kind` (a full write is never an alias).
    **No permanent fork in the hot path:** O3 is decided before Phase 3 starts, so a build has exactly
    one `UPSERT_DOCUMENT_SQL`: the `[4b]` statement in an O3 no-go build (schema `0020` only), the
    `[alias]` statement in an O3 go build (schema `0020` + `0021`, merged in the same change, so no
    build ever pairs the `[alias]` SQL with a pre-`0021` schema). There is no constructor option and
    no runtime selection; the `[4b]` text is replaced, not kept beside it, when O3 is go.
  Neither clause selects or updates any other document (no pre-image `FOR UPDATE`, no release
  `UPDATE`): that keeps the lock order of A6 trivially acyclic. All plain DTOs (rule 10); no
  cross-module call.
- **Barrel additions (rule 14), all in `packages/indexing/src/index.ts`, listed so nothing is
  deep-imported by `apps/server`/`tools/`:** Phase 3 `[4b]`: the `DedupState` DTO type
  (`getDedupState`'s return) if any caller outside the module names it; Phase 3 `[alias]`: the
  `DedupRepairStore` port type (consumed by `main.ts`'s `PromoteUnreachableDuplicates`/
  `BackfillDedupKeys`/`ReleaseDedupAliases` construction and the tool); Phase 3 `[near]`: the
  `NearDuplicateIndex` port type and `PgNearDuplicateIndex` (constructed in `main.ts` only when
  `nearDedupEnabled`); Phase 6:
  `PromoteUnreachableDuplicates`, `BackfillDedupKeys`, `ReleaseDedupAliases` and
  `DedupRepairScheduler` (+ its options type). `PgDocumentStore` and `PgTenantLister`/
  `PgTenantResolver` (the latter two from `tenancy/`'s own barrel) are **already exported** and
  used by `tools/dense-arm-scale-check.ts`/`detect-cross-tenant-links.ts`; the plan adds nothing
  for them. A barrel test (existing pattern: the module's `index.test.ts`, if present, else a
  one-line compile-time import in the tool's test) pins the new names.
- `indexing.config.ts`: `dedupEnabled`, `nearDedupEnabled`, `skipUnchangedEnabled`, `dedupRepairIntervalMs` and `dedupRepairTickDocs` (the only two repair-loop knobs; min-chars, lookup timeout, batch, tick budget and max tenants are hardcoded constants, A2/D6/Phase 6),
  threaded to the use cases' deps at every construction site; the `IndexDocument`/`ReindexDocument`
  constructions that exist today are in `apps/server/src/main.ts` (grep `new IndexDocument(` /
  `new ReindexDocument(`) and the golden-set / admin CLI harnesses that build the same deps
  (`tools/golden-set-search-eval.ts`, `apps/server/src/tooling/`); the implementer enumerates them
  with that grep as the first Phase 3 step. `docker-compose.yml` env allowlist gains the new names.
- **All switches off: the only new behavior is the unconditional part of `writeDocument` above**
  (`[4b]`: the three 0020 columns written NULL; `[alias]` build only: `asserted_at` NULL and own
  duplicate columns cleared). No alias is ever *created*, no
  lookup/short-circuit method is called, and the repair loop (A9) is the backstop for any alias a
  previous or mixed-fleet replica left behind. This is what makes a mixed fleet and a rollback safe (see Compatibility).

**Tests:** Unit (the bulk): normalization table (CRLF, NFC vs NFD, trailing whitespace, whitespace-only
differences vs real differences), fingerprint equality/inequality per field, **including each
`PipelineSettings` field (`targetTokens`, `prefixReserveTokens`, `overlapTokens`, `chunkSizeTokens`,
effective `tokenizerModel`): changing any one changes `ingest_fingerprint`, so `decideDedup` returns
neither `unchanged` nor `row_only`; and a `PipelineSettings` built from config at the composition
root equals the one the chunker was constructed with (same source object)**, eligibility matrix
(code, same source, short, differing sensitivity/scopes/trust), `decideDedup` branches, volatile-token
guard (digits, units, versions, negations), config parsing incl. `near` without `exact`, `TICK_DOCS=0` accepted and repair interval `0` rejected
at config parse (the config lands here; the loop that uses it lands in Phase 6);
**pinned source-hash tests** (A4: `indexing/`'s list and `enrichment/`'s three prompt files) fail on
any edit until the pin is updated or `DEDUP_PIPELINE_VERSION` bumped. Integration
(one file, real Postgres, rule 7/10): migration applies, **twice (idempotent) and under two
concurrent runners**; `writeDocument` persists/clears the new
columns; `findCanonicalByDedupKey` is tenant-scoped under RLS (same key in two tenants); partial index
is used; `ON DELETE SET NULL` produces an orphan; **switch off, a canonical re-ingested with different
content leaves its alias row untouched but unreachable (`listUnreachableAliases` returns it) and an
unrelated re-ingest with identical content changes no other row**; the A1 unreachable query's
`EXPLAIN` uses index 2 with PK probes; **a near alias (own key differs from its canonical's) is not
returned by `listUnreachableAliases` while its canonical is unchanged, is returned after the
canonical's content changes, and `getDedupState.reachable` agrees in both states**; a pre-existing row (`asserted_at` NULL) is not returned by
`findCanonicalByDedupKey`; the new columns are not part of any returned DTO (assert on
`getStoredDocument`/`listDocumentRefs`/`PgIndexQuery.getDetail` output shapes); **migration lock-timeout test**: one connection holds an open transaction with a row lock on
`documents` (`SELECT ... FOR UPDATE`, or `LOCK TABLE ... IN ROW EXCLUSIVE MODE`); `0020` (and `0021`,
`0022`, `0023` in turn) is applied from a second connection and must fail with `55P03` within
~5 s + slack, leave the ledger without its row and the columns/indexes absent, and succeed when
re-run after the holder commits (deterministic: the holder is released by the test, no sleeps; the
failure is asserted by awaiting the rejection under a bounded timeout); a concurrent third
connection's plain `SELECT` on `documents` issued after the blocked migration began must complete
once the migration times out (it was queued behind it, not starved indefinitely);
**migration lock assertions**: `0020`/`0021` take no scan
(no `Seq Scan`, < 1 s on the scratch table), `0022` contains only `CREATE INDEX` and its recorded
wall time meets A1's threshold, `0023` runs after it; each new `DocumentStore`/`DedupRepairStore`
method has one real-DB case (`getDedupState` returns `chunkCount`; `countUnreachableAliases`/
`countReachableAliases` honor `cap`; `listUnreachableAliases` honors the keyset `after` and returns
oldest-first; `setDedupKeys` touches only its three columns and only where `dedup_key IS NULL`).

**`[4b]`-only schema test (O3 no-go standalone proof):** one integration case runs against a
database with migrations through `0020` only (the runner stops before `0021`): `writeDocument`,
`getDedupState` and `updateDocumentRow` succeed, persist/clear only the three `0020` columns, and
no statement of the `[4b]` build mentions `duplicate_*`/`asserted_at` (the case would fail with
"column does not exist" otherwise: the behavioral proof, and the only one; no string-grep unit test
of the SQL constant, which would be redundant and brittle under rule-testing rule 2). The case exists
only in an O3 no-go build; in an O3 go build the `[alias]` statement replaces the `[4b]` one (see the
key-persistence rule) and the case is not written.

**Test mix (rule-testing pyramid):** ~35 unit tests (normalization, fingerprints, eligibility,
`decideDedup`, guard, config, per-switch key-persistence matrix) against 1 integration file of ~14
cases (including the `[4b]`-only schema case and the lock-timeout case); no E2E.

**Observability & rollback:** inert; `onDedupOutcome` type added, no emission yet. Rollback: revert
the commit / drop the columns **only under the precondition above** (zero rows with
`duplicate_kind IS NOT NULL`, which holds trivially if `INDEXING_DEDUP` has never been enabled
anywhere); otherwise run Phase 6's ordered release first.

**Acceptance:** with all switches unset the full existing indexing suite passes and the
golden-corpus ingestion produces identical chunk/embedding/fact_context rows (the `documents` row
differs only by the NULL new columns); the new unit and integration tests pass. **Perf:** every
deployment pays the extra columns in `UPSERT_DOCUMENT_SQL` (and no advisory lock with the switches
off), so a before/after comparison on the scratch DB (golden corpus ingested through `writeDocument`,
N >= 500 documents, same machine, alternating runs) records ingest `writeDocument` p50/p95 with all
switches off vs the pre-Phase-3 baseline. This is a recorded measurement, **not a CI gate**
(rule-testing rule 5: a latency threshold turned into a test flakes): 5 alternating baseline/changed
runs, a paired per-run comparison, the figures going in the migration header and the Phase 3 note.
Acceptance is "no statistically meaningful regression" (the paired difference's range includes zero);
a clear regression is explained or fixed by the owner before merge.

## Phase 4: Exact dedup in the ingest use cases

**Conditional on O3 (go).** **Why next:** needs Phase 3's primitives; this is the first behavior change, still opt-in.
(`unchanged`/`row_only`, the same-key short-circuit, is split out as Phase 4b under its own switch.)

- `IndexDocument.execute` (and `ReindexDocument.execute`, see below): after `mapInputToDocument` and
  layer-config resolution, **before** chunk/enrich/embed, when `dedupEnabled` and `isDedupEligible`, call `decideDedup` over
  `findCanonicalByDedupKey` (lookup wrapped in `withTimeout`, D6):
  1. `alias`: `writeAliasDocument(..., "exact")`; on `written: true` return `{ documentId,
     chunksIndexed: 0 }` having made no LLM or embedding call; on `lost_race` fall through to 2.
  2. `canonical`: proceed unchanged; `writeDocument` stores the key/fingerprints/`asserted_at` for
     its own row only (A6). If a canonical
     won a race between step 1's lookup and this write, the document is simply written as a second
     canonical (correct, and today's behavior); the repair loop never needs to merge them because
     two canonicals for one key is a legal state (D4). No alias is created on this path.
  The decision needs only the alias lookup (a bounded point query), so Phase 4 does not read
  `getDedupState`.
- **Replace-on-reindex semantics (normative, tested):** a same-key re-ingest recomputes the key
  every time. alias -> now unique: full write, `duplicate_of` cleared. canonical -> now equals another
  document: `writeAliasDocument`, whose own stale chunks/embeddings/fact_context are removed by the
  same stale-row deletion `writeDocument` already does; aliases that pointed at it are now unreachable
  (A1) and left to the repair loop. Changed content under the same key is never "dedup", it is replace.
  **Derived graph/summary state (stated, not invalidated):** a canonical -> alias transition removes
  chunks/embeddings/fact_context but does not touch Layer-4 `entities`/`links` already upserted via
  `graphStore`, nor RAPTOR summaries/communities whose members were that document's chunks. Both
  already tolerate a vanished member through their existing staleness handling
  (`spec-indexing.md` "Layer 3/4 staleness", W4 O2) and are rebuilt on their next scheduled run;
  this plan adds no invalidation and the spec amendment says so.
- `ReindexDocument` is **forced**: it never takes the Phase 4b short-circuit (re-embedding is its
  purpose), still evaluates exact dedup for an alias/canonical status change, and is what the repair
  loop (Phase 6) calls for unreachable aliases.
- **`DeleteDocument` is unchanged** (this is the point of A5): deleting a canonical already turns
  its aliases into orphans through `ON DELETE SET NULL`, in the same statement, with no new code and
  no new failure mode. The use case cannot know *which* orphans were this document's and does not
  need to: promotion is the tenant-wide unreachable-alias sweep of Phase 6, bounded per tick by
  `REPAIR_BATCH`, which also covers a canonical with more aliases than one batch on a
  delta-only source that never re-delivers (it drains across ticks, oldest assertion first).
  Deleting an alias only removes the alias row. Deleting an absent document is still a no-op success.
  Crash window: there is no inline step to crash between; the only window is delete-commit to next
  tick, covered by the Phase 6 integration test "delete canonical, no promotion call at all, tick
  promotes".
- `IndexDocumentResult` is unchanged (frozen); an alias returns `chunksIndexed: 0`.
- **Canonical -> alias and `fact_supersessions` (stated, tested):** the transition deletes the
  document's `fact_context` rows (the same stale-row deletion as replace-on-reindex), and
  `fact_supersessions` rows reference `fact_context(id) ON DELETE CASCADE`, so any supersession edge
  whose source or target was one of those facts is removed by the cascade. Dedup does not *write*
  `fact_supersessions` (D1); it can *delete* edges incidentally, exactly as any re-ingest already
  does, and the rule is stated that way. Also an alias skips supersession-write, so an in-text
  `supersedesRef` in an alias's content is honored only if the canonical (byte-equal content) already
  wrote it. The integration test uses a canonical that is the source of one edge and the target of
  another, converts it to an alias, and asserts the edge rows removed by cascade and no *new* edge
  written (replacing the blanket "row counts unchanged" assertion with "no inserted edges, only
  cascade deletions of this document's facts").
- **Operator-visible behavior of an alias (expected, one-line doc + test):** `GetDocumentSummaries`,
  the Confluence page report and wiki browse (`LIST_DOCUMENTS_SQL`) list an alias as an indexed
  document with zero chunks; `doc:<uuid>` fetch still returns its full content (the unfiltered-fetch
  debt in Security is unchanged). `docs/ops/hosting.md` states this so "indexed, 0 chunks" is not
  mistaken for a failed ingest. **Checked, and pinned by a test rather than only a doc line:** no
  status is derived from chunk count today. `GetConfluencePageReport` (`accounts/app`) builds each
  row from `ListDocumentStatus`'s `connector_document_status` outcome (`lastError`/attempt status,
  `connectors/runtime`) joined with `GetDocumentSummaries`, whose DTO carries `title`/`sourceUrl`
  only, no chunk field; wiki browse (`LIST_DOCUMENTS_SQL`) lists `documents` rows. Phase 4 adds a
  unit test in `get-confluence-page-report.test.ts` (a summary for a document with zero derived
  rows, i.e. an alias, reports the same non-failed status as an indexed one, and the summaries DTO
  has no chunk-count field) and an integration case that `GetDocumentSummaries` returns an alias's
  title/URL, so a future "0 chunks = failed" derivation fails a test.

**Tests:** Unit (the bulk, ports faked, ~25 cases): exact alias written with no enrich/embed call
(assert via fakes' observable *output*, i.e. the written DTO and the returned result, not call
counts); `lost_race` -> full write; fail-open when `findCanonicalByDedupKey` throws or times out
(`withTimeout`); same content in two tenants both canonical; a newer `assertedAt` on a byte-equal copy
is **not** aliased and is the lookup winner for the next arrival, an older/equal one is; **a candidate
with NULL `asserted_at` (pre-backfill row) is never an alias target**; the S1/S2/C arrival-order
example; same-source twin never aliased; code source never aliased; switch off => nothing changes. Integration (one real-DB file, ~7 cases): alias has no
chunks/embeddings/fact_context rows and still appears in `listDocumentRefs`; replace-on-reindex
transitions (alias->canonical, canonical->alias) leave no orphaned polymorphic rows; reconciliation's
candidate source returns no row for an alias; a pre-existing NULL-`asserted_at` document is not
returned as a canonical until backfilled; **swap race, deterministic and sleep-free (rule 6)**: a
third connection holds `SELECT ... FOR UPDATE` on the lower-id row of A/B, A: Y->X and B: X->Y are
started on two more connections (**a second interleaving pairs a keyed `writeDocument` against a
`writeAliasDocument` on the same key, asserting the same no-`40P01` / no-mutual-alias outcome, so the
advisory-lock-before-row-lock ordering of `writeDocument` itself is exercised, not only alias vs
alias**), the test polls `pg_stat_activity`/`pg_locks` (bounded poll with
timeout) until both are waiting on that lock, then commits the holder; the assertions are the **A6
order itself**, not "no deadlock": no transaction errored with SQLSTATE `40P01`, exactly one of the two
returned `lost_race`/was written canonical, no two rows are aliases of each other, and the
`listUnreachableAliases` result contains whichever alias lost its target; chain test (A->B->C: B is
rewritten as an alias of C while A aliases B; A is returned by `listUnreachableAliases`, not
corrupted); the lookup returns the deterministic D4 row among several same-key canonicals;
no `fact_supersessions`/`fact_conflicts` row is *inserted* by any dedup path, asserted against **real
Postgres**, with the cascade-deletion case above (a canonical that is the source/target of an edge). One
E2E-level check through the existing ingest e2e harness (a document ingested twice via two sources
yields one retrievable result). Ratio: ~25 unit : ~7 integration : 1 E2E.

**Observability & rollback:** `onDedupOutcome` emits `indexing_dedup_total{outcome=
exact_alias|lost_race|error_open}` plus a `indexing_dedup_lookup_seconds` histogram (the lookup sits
on every eligible ingest) and an `info` log with ids only (never content). Rollback: unset
`INDEXING_DEDUP` (the repair loop stays on; Phase 6 gives the full ordered rollback). With the switch off a replica writes full documents with NULL keys, which makes any
alias that pointed at a rewritten canonical unreachable by A1's definition (Phase 3, unconditional), so
the loop repairs it. Aliases already in place are released all at once by Phase 6's
`tools/release-dedup-aliases.ts`, or by the loop if their target became unreachable (then it promotes them). A re-delivered
*reachable* alias is released by re-delivery (a full write) because Phase 4b's `unchanged` is not taken
for `duplicate_kind` rows while `INDEXING_DEDUP` is off; the release tool covers the rest;
the plan makes no claim that rolling back is
instantaneous.

**Acceptance:** with `INDEXING_DEDUP=true`, a duplicate pair across two sources yields one retrievable
document and no second LLM/embedding call; a fresher re-post is never hidden by an older copy; all
replace-on-reindex transitions behave as specified; existing documents (NULL `asserted_at`) are not
alias targets until the Phase 6 backfill has run (stated in the ops note); switch off stops creating
aliases and never leaves one reachable to changed content.

## Phase 4b: Same-key unchanged short-circuit (optional; `INDEXING_SKIP_UNCHANGED`)

**Why separate:** beyond the roadmap's "exact dedup plus near-duplicate policy" (O2); deliverable on
its own, decline-able, and independent of `INDEXING_DEDUP`. Needs only Phase 3's `[4b]` subset:
`getDedupState` (base DTO with `chunkCount`), `updateDocumentRow`, the fingerprint functions and
`decideDedup`'s `unchanged`/`row_only` branches, fingerprint persistence in `writeDocument`,
`skipUnchangedEnabled` config and migration `0020`. It does **not** depend on the backfill (a NULL
`ingest_fingerprint` simply takes one full write) nor on the alias columns, FK or indexes, so it
builds unchanged if O3 is a no-go.

- `IndexDocument.execute`, after layer-config resolution, when `skipUnchangedEnabled`: `decideDedup`
  over `getDedupState`: (1) `unchanged` (both fingerprints equal and the row is consistent per A4: a non-alias with chunks
  or a legitimately zero-chunk document `[4b]`, or `[alias]` an alias for which
  `getDedupState.reachable` (A1's one predicate) is true): return the existing `{ documentId, chunksIndexed }`
  (alias: 0; non-alias: `getDedupState.chunkCount`) with no enrich/embed/write; (2) `row_only` (`ingest_fingerprint` equal, `row_fingerprint`
  differs): `updateDocumentRow` and return. Anything else proceeds to Phase 4's path. A changed
  `assertedAt` is never `unchanged` (A4); `ReindexDocument` never takes it. **`[alias]` clause only (needs `0021`; absent from an O3 no-go
build, where `unchanged` is simply the non-alias arm): while `INDEXING_DEDUP` is off, `unchanged` is
not taken for rows with `duplicate_kind` set** (so a re-delivered alias takes a full write and is
released), which makes the Phase 4 rollback's re-delivery path real.
- Not done on rows with a NULL `ingest_fingerprint` (pre-backfill, and every backfilled row, whose
  `ingest_fingerprint` the backfill deliberately leaves NULL): they take the normal full write once,
  which stamps the real fingerprint under today's config (O2).

**Tests:** Unit (~10): taken/not taken per fingerprint field (content, `assertedAt`, title, URL,
metadata, layer-config, embedder model, each `PipelineSettings` chunker/tokenizer field, pipeline
version); `row_only` writes the row; the
`REINDEX_DEFAULTS_METADATA_KEY` alone differing does not change `row_fingerprint`; a zero-chunk document with equal fingerprints is `unchanged`; a near-alias-style row whose target changed is not; NULL fingerprints
never short-circuit, **including a row the backfill has keyed (so a layer-config change after
backfill is still picked up at the next sweep)**; switch off => nothing changes; inconsistent alias (unreachable) is not
`unchanged`. Integration (2 cases): a swept unchanged document makes no `chunks` write (row `updated_at`
and chunk ids unchanged); a backfilled row (`ingest_fingerprint` NULL) re-delivered with
`INDEXING_SKIP_UNCHANGED` takes one full write and gets a non-NULL fingerprint. Ratio: 10 unit : 2
integration.

**Observability & rollback:** `indexing_dedup_total{outcome=unchanged_skip|row_only}`. Rollback: unset
`INDEXING_SKIP_UNCHANGED`; nothing persisted depends on it.

**Acceptance:** sweeps of unchanged content stop re-enriching; any real change (content,
`assertedAt`, layer config, embedder model, chunker/tokenizer env settings) is re-indexed.

## Phase 5: Near-duplicate collapse (conditional on O1)

**Why next:** reuses Phase 4's alias/promotion machinery unchanged; only the *decision* is new.
**Skipped if O1 is no-go.**

- After embedding and before `writeDocument`, when `nearDedupEnabled` and the document is eligible
  and Phase 4 found no exact match: sample up to `K` chunks evenly; one call to
  `NearDuplicateIndex.findNearCandidates` (A7; Phase 3 `[near]`) with the sampled chunks' embeddings:
  a tenant-scoped nearest-chunk lookup. **Shape decision:** the lookup must not be `ORDER BY embedding <=> $1 LIMIT n` post-filtered
  by tenant/eligibility, because Workstream 5 showed post-filtered HNSW short-fills a small tenant
  inside a large shared table. It uses the same per-arm ANN shape W5 settled on for the dense arm
  (tenant and eligibility predicates in the candidate-selecting statement, with that statement's
  `ef_search`/iterative-scan handling and its documented limits), or an exact scan over the candidate
  document's own `dedup_key`-eligible chunk set where W5's shape does not apply; Phase 5's first step
  records which. A short or empty return means "no match", never an error.
- The document is a near-duplicate of candidate document C iff >= `theta` of the sampled chunks have
  C's chunk at cosine >= `tau`, the chunk-count ratio is within the measured bound, and
  `volatileTokensEqual(doc, C)` holds on the stored texts, all taken from the `findNearCandidates` DTO
  (`content`, `chunkCount`, `chunkMatches`; no further store read), plus context-fingerprint equality
  recomputed from its `format`/`metadata`. Then `writeAliasDocument(..., "near")`,
  discarding the computed chunks. Otherwise indexed normally.
- Cost caveat stated in the spec: the enrichment/embedding calls have already been spent when this
  check runs (the embeddings being compared are of the *enriched*, prefix-fused text, so a raw-text
  pre-check is not comparable); near collapse saves storage and result-list pollution, not ingest
  cost. Exact dedup (Phase 4) is the cost saver.

**Tests:** Unit: decision function over fabricated cosine matrices and chunk sets (coverage, ratio,
guard-reject, K cap, self/same-source/code exclusion, fingerprint mismatch). Integration (one file):
the nearest-chunk statement honors RLS (another tenant's identical chunk never matches), and its
plan and **recall are measured on a multi-tenant table** (a small tenant's true near copy is found
while a large tenant's unrelated chunks fill the table; the single-tenant golden corpus alone is not
accepted), not assumed. Eval: golden-set paired run with near-dedup on vs off within the
Phase 2 bound, on a corpus seeded with Phase 1's pair set.

**Observability & rollback:** `indexing_dedup_total{outcome=near_alias|guard_rejected|no_candidate}`.
Rollback: unset `INDEXING_NEAR_DEDUP`; near aliases are released by Phase 6's operator path.

**Reachability (shared with A1):** a near alias persists `duplicate_of_key` = the canonical's key at
alias time, so it is reachable while that canonical is unchanged and the Phase 6 loop never reindexes
it; a unit test and an integration test (Phase 3) assert a near alias is not in
`listUnreachableAliases` and that the loop makes no `ReindexDocument` call for it across two ticks.

**Acceptance:** zero fact-flipped pairs collapsed on Phase 1's set; golden-set deltas within bound;
a near alias is never churned by the repair loop; or the phase is recorded Skipped.

## Phase 6: Repair loop, backfill and operator release

**Why next:** with no inline release or promotion (A5) this loop is the *only* path that restores an
alias after its canonical is deleted, edited or itself aliased; on a delta-only source (webhook,
delete events) nothing else will ever re-deliver the alias.

- `PromoteUnreachableDuplicates` use case (`packages/indexing/src/app/`): per tenant,
  `DedupRepairStore.listUnreachableAliases({ limit, after })` (the A1 query: orphans plus non-orphan
  unreachable states), `ReindexDocument` each, one at a time with per-document failure isolation (a rejection is
  logged by `error.name`, counted, and the rest of the batch continues), idempotent and safe to re-run
  (rule 12). A document reindexed first becomes the canonical for its key (full write: LLM + embedding
  for **one** document); the rest of the batch re-decide against it and **cross-source** aliases become aliases again with
  no LLM/embedding call, so a 60-alias fan-out of cross-source copies costs one enrichment, not 60.
  **Same-source documents are the exception (D3 excludes the incoming document's own source):** once
  the first document D is promoted as canonical, every other promoted document from **D's source**
  cannot alias it and takes a full write (LLM + embedding). So the cost is `1 +` the number of promoted
  documents sharing the first-promoted document's source (not the number of distinct sources:
  documents from any other source alias D at no cost), bounded by the per-tick batch cap. The batch
  caps work per tick; the backlog drains over ticks, **oldest assertion first** (A1's ordering).
  **No head-of-line starvation:** the list is keyset-paged (`after: { assertedAt, id }`), so within a
  tick the use case pages past documents that fail instead of re-selecting them: it attempts
  documents until `REPAIR_BATCH` have been *attempted* (success or failure) or the list is exhausted.
  Across ticks the use case keeps an in-memory per-document failure backoff (consecutive failures
  `n` -> skipped for `min(2^n, 12)` ticks, skipped documents do not consume the attempt budget and
  are still counted in `skipped`; reset on success or restart, a restart merely retries once).
  Persistently failing documents (poison content, enrichment always erroring) therefore cost at most
  one attempt per backoff window and 25 of them cannot stall the rest of the backlog.
- Driver: `packages/indexing/src/adapters/scheduler/dedup-repair-scheduler.ts`
  (`DedupRepairScheduler`, the fourth hand-rolled copy of the `CommunityDetectionScheduler` shape:
  `intervalMs`, injected `listTenantIds` (A9), injected `scheduleTick`, `onTenantError`, sequential,
  non-overlapping, **with hardcoded constants: a per-tick wall-time budget `TICK_BUDGET_MS`
  (60000) and a max tenants per tick `MAX_TENANTS` (200): the tick stops starting new tenants once either is hit and resumes from a rotating
  cursor over the sorted tenant ids on the next tick, so every tenant is still visited; a slow
  `listTenantIds` is itself bounded by `withTimeout` and counts as a tick error; and a **global
  per-tick cap on full `ReindexDocument` attempts across all tenants,
  `INDEXING_DEDUP_REPAIR_TICK_DOCS` (default 100, positive integer)**, passed down as the remaining
  budget to `PromoteUnreachableDuplicates` so 200 tenants x 25 can never mean 5000 enrichments in a
  tick; the per-tenant batch is `min(REPAIR_BATCH, remaining)`. There is no shared LLM concurrency
  limiter in `indexing/` to reuse (*grep of `packages/indexing/src` found none*), so the loop's
  bound is structural: it is strictly sequential (one `ReindexDocument` in flight, the same
  enrich/embed path and the same `InstrumentedChatModel` as live ingest), and the tick cap bounds the
  work per interval, so it adds at most one concurrent enrichment to the process and cannot starve
  live ingest**), exported from `packages/indexing/src/index.ts`. **Its file header
  states that this is the one scheduler in the directory with a tick budget, a global document cap
  and a rotating tenant cursor, and why** (it enumerates *every* tenant by default instead of an
  opt-in list, so it must bound itself; the three older schedulers' explicit lists bound them
  implicitly), and that the three older schedulers deliberately do not share this logic (directory
  rule: no shared scheduler class), so a future change to one's tick shape is a conscious decision,
  not drift. Configured in
  `apps/server/src/config/indexing.config.ts` under its own names (`INDEXING_DEDUP_REPAIR_INTERVAL_MS`
  default 5 minutes, positive integer, floor 10 s, `0` rejected; `REPAIR_BATCH` is the hardcoded constant 25, not an env var), parsed with
  `parseOptionalPositiveInteger` (interval floor 10 s enforced); **`INDEXING_DEDUP_REPAIR_TICK_DOCS`
  alone additionally accepts `0` (the pause escape hatch, D7), via `parseOptionalNumber` with a
  non-negative-integer check**; **no tenant list, A9**); started in `main.ts`
  beside `communityDetectionScheduler`, with `listTenantIds` backed by the `PgTenantLister` `main.ts`
  already builds (rule 5, rule 13). **It does not require `INDEXING_DEDUP`**: a switch-off or
  mixed-fleet replica can leave unreachable aliases and they must be repaired regardless. Cost: a
  tenant with no aliases pays one empty probe of A1's index 2 per tick (no scan of `documents`); a
  tenant with aliases pays the alias-count-proportional query, bounded by `LIMIT`.
  `docker-compose.yml` env allowlist updated. **Deliberate exception to "every switch default off":**
  unlike the sibling opt-in jobs, this loop is on by default for every tenant and has no off value (only
  the `TICK_DOCS=0` pause, D7),
  because it is a correctness backstop (A5, D7) and not a feature; the spec amendment and the
  `hosting.md` ops note both call it out. **Per-tick cost at managed scale:** one `listTenantIds`
  (`TenantLister`, one query) plus, per tenant, one `countUnreachableAliases` and one
  `listUnreachableAliases` probe of index 2, i.e. ~2 empty index probes per tenant per 5-minute tick
  (at 1,000 managed tenants ~2,000 sub-millisecond probes per tick, sequential, ~one second of
  database time; the scheduler's per-tick wall time is logged so the figure is checked, not assumed).
- Backfill, **`BackfillDedupKeys`** (`packages/indexing/src/app/backfill-dedup-keys.ts`, exported
  from the barrel). **Driver:** `DedupRepairScheduler` calls it once per tenant per tick, after
  `PromoteUnreachableDuplicates` for that tenant, **only when `dedupEnabled`** (the scheduler's
  `backfill` dep is `undefined` otherwise, so the off path is one `if`). **Batch:** reuses
  `REPAIR_BATCH` (25; the work is single-row `UPDATE`s with no LLM, so no
  separate variable is warranted) rows per tenant per tick, keyset on `id` with an in-memory per-tenant
  `afterId` cursor that resets when a page comes back empty, so rows skipped for lacking defaults are
  not re-listed forever within a drain and are counted `skipped`; documents with `dedup_key IS NULL`, recompute
  **only `dedup_key`, `row_fingerprint` and `asserted_at`** from stored content and the
  `REINDEX_DEFAULTS_METADATA_KEY` defaults (no LLM, no embedding) and UPDATE, so pre-existing
  documents become comparable (alias targets) without a full re-ingest. **It leaves
  `ingest_fingerprint` NULL on purpose:** that fingerprint folds in `layer2Enabled`/`layer4Enabled`,
  the embedder model and `DEDUP_PIPELINE_VERSION`, and stamping today's values on a row whose derived
  rows were built under an unknown earlier config would make `INDEXING_SKIP_UNCHANGED` call it
  `unchanged` and silently end O2's "a config change is picked up at the next sweep". A NULL
  `ingest_fingerprint` takes Phase 4b's "NULL fingerprints take one full write" rule, which then
  stamps the real value. Runs only when `dedupEnabled` (it exists to make documents alias targets and
  Phase 4b does not need it); it uses `DedupRepairStore.listUnkeyedDocuments`/`setDedupKeys`; documents with no
  reindex defaults (pre-convention rows) are skipped and counted. Single-row `UPDATE`s only (no
  multi-row lock, A6).
- Operator release: `tools/release-dedup-aliases.ts` (+ `.test.ts`), the one-shot ops-script shape
  named in Grounding (dry-run lists the per-tenant reachable-alias count via `DedupRepairStore.countReachableAliases`; `--confirm` loops tenants
  via `TenantLister` and calls the indexing-exported `ReleaseDedupAliases` use case, which calls
  `DedupRepairStore.releaseAliases` in `limit`-sized `FOR UPDATE SKIP LOCKED` batches until none remain).
  **Decision (the finding's fork):** the tool does *not* construct `ReindexDocument` or any
  enrich/embed dependency and issues no raw SQL, so there is no shared-builder refactor of `main.ts`
  and **no rule-11 exception is needed**: it consumes only barrel exports (`ReleaseDedupAliases`,
  `PgDocumentStore`, `PgTenantResolver`, `PgTenantLister`) with a pool map built from the `TENANCY_*`
  connection config the server itself uses (per-tenant `db_target` resolution as A9 states; the tool
  is a standalone process, its own composition root, rule 5), same wiring discipline as
  `detect-cross-tenant-links.ts`. Release only clears
  `duplicate_of` (the row becomes an orphan); re-indexing is the **running server's repair loop**,
  which promotes each orphan as a full document **provided `INDEXING_DEDUP` is already off** (else it
  would re-alias). The ops note orders the rollback: unset `INDEXING_DEDUP`, restart, run the tool.
  Root `package.json` gets a `release:dedup-aliases` script. Not added to the frozen `DocumentIngest`
  port.

**Tests:** Unit (~21): **per-tenant store resolution: with a faked per-tenant `DedupRepairStore`
resolver (tenant A on `default`, tenant B on a fake `db_target` store, tenant C whose target is
unregistered and throws), the loop lists/reindexes/releases each tenant against its own store only,
never B's aliases through A's store, and C's failure is isolated (counted, other tenants proceed);
the same fake drives `ReleaseDedupAliases` and the tool's exit code (non-zero naming C)**;
paging/idempotency/crash-resume with a faked store; per-document failure
isolation; batch cap and multi-tick drain; **starvation: with 25+ persistently failing documents at
the head of the ordering, the next healthy document is still promoted in the same tick (keyset
paging), a failing document is skipped for its backoff window on later ticks without consuming the
attempt budget, and is retried after the window / reset on success**; oldest-assertion-first order; non-orphan unreachable states (chain, stale key, NULL key
from a switch-off rewrite) are picked up; backfill skips ineligible, already-keyed and no-defaults
rows; `setDedupKeys` returns `false` and writes nothing when `expectedUpdatedAt` is stale; `ReleaseDedupAliases` is a no-op with no aliases and loops until empty; scheduler non-overlap /
tenant-error isolation / enumeration-failure (injected tick and `listTenantIds`); config parsing incl.
interval `0` rejected and the 10 s floor; **load guard: with 200 faked tenants each holding 25 unreachable aliases, exactly
`INDEXING_DEDUP_REPAIR_TICK_DOCS` reindex attempts occur in the tick and the next tick resumes at the
cursor; with a fake clock past the wall-time budget, or more tenants than the cap, the tick stops starting tenants and the next tick resumes at the cursor so all tenants are eventually visited; a hung `listTenantIds` times out as a tick error**. Integration (one file, ~5 cases, real Postgres, rule 7/10): **delete a
canonical with no inline step at all, then one tick promotes it and it is retrievable through
`PgIndexQuery`**; 60 **cross-source** aliases with batch 25 drain in three ticks with one enrichment total, and a separate
case asserts two same-source twins cost two full writes; a canonical edited with the switch
**off** leaves its alias unreachable, which the loop then promotes; backfill end to end (a NULL
`asserted_at` document becomes an alias target afterwards, and its `ingest_fingerprint` is still
NULL); **backfill race: a document is listed, then rewritten with new content by a switch-off
`writeDocument` (NULL key), then `setDedupKeys` runs with the listed `updatedAt`: it returns `false`,
the row's `dedup_key` stays NULL and no stale key is ever stamped on the new content**; `releaseAliases` under RLS per tenant with
a concurrent `writeAliasDocument` (no deadlock: `SKIP LOCKED`). Ratio ~20 unit : ~5 integration.

**Observability & rollback:** `indexing_dedup_unreachable` gauge (fed by a **separate bounded count**, not by
`listUnreachableAliases`, whose `LIMIT` would saturate it at the repair batch size): the `DedupRepairStore` method
`countUnreachableAliases(tenantID, { cap })` runs the A1 predicate as `SELECT count(*) FROM (... LIMIT
$cap) q` over index 2 (cost proportional to `min(alias count, cap)`, never a scan of `documents`),
default `cap` 1000 and reported as `>= cap` semantics (the gauge value is capped at `cap`; the summary
line prints `capped=true` when any tenant hit it); one call per tenant per tick, summed across tenants by the same tenant
enumeration. It shows backlog size up to the cap and its drain. **Unlabelled** total across tenants
(the existing per-tenant `knowhow.tenant_id` label on `indexing_raptor_last_success_timestamp_seconds`
is a bounded operator-configured list; this loop covers every tenant, so a tenant label would be
unbounded). Per-tenant counts go in the per-tick `info` log, **one line only for tenants with a non-zero
`unreachable`, `promoted`, `failed` or `backfilled` count** plus one tick summary line (tenant count,
sum, wall time), so 1,000 idle tenants log one line, not 1,000 (ids and counts only).
`indexing_dedup_repair_total{outcome=promoted|failed|backfilled|skipped}`; loop errors logged
`error.name` once per tick. Alerting guidance goes in `docs/ops/hosting.md`: alert when
`indexing_dedup_unreachable > 0` for more than 3 consecutive ticks (the loop is failing),
and when `repair_total{outcome=failed}` is non-zero for 3 ticks. Rollback (ordered): unset
`INDEXING_DEDUP` fleet-wide, **keep the loop running**, run `release-dedup-aliases --confirm`, and
only once `indexing_dedup_unreachable` and the alias count read 0 may the loop be left idle (it
cannot be switched off: with no aliases it is one empty probe per tenant per tick). Stopping the
loop while aliases exist would leave them hidden forever, which A5 forbids; hence the interval has
no `0` value. **Pausing a misbehaving loop (churn, poison content):** set
`INDEXING_DEDUP_REPAIR_TICK_DOCS=0` and restart; probing and the gauge continue, no reindex or
backfill write happens, and aliases stay hidden until it is raised again (no code rollback, no
orphaned aliases). Alert on a paused loop with a non-zero gauge.
**Rollback duration and cost (stated, not implied):** with dedup off, a released alias is a
*full write* on promotion (no canonical to alias to), so releasing N aliases costs N full
enrichment+embedding passes, not one. At the defaults (`TICK_DOCS=100`, 5 minute interval) the drain
is at most 100 documents per tick = 1,200/hour = **28,800/day**: N = 10,000 aliases is about 8.3
hours, N = 100,000 about 3.5 days, each document costing one full enrichment (N x the per-document
LLM + embedding cost). To drain faster, raise `INDEXING_DEDUP_REPAIR_TICK_DOCS` (the
other per-tick bounds are constants; raising throughput further is a code change) temporarily for the rollback and restore it
afterwards; the cost is the same, only the rate changes, so an operator must provision LLM
throughput/quota for it first. The ops note and acceptance below carry these numbers.

**Acceptance:** an orphan created by a delta-only canonical delete is promoted within one tick of a
default-configured deployment (no tenant list to configure); after `INDEXING_DEDUP` is unset,
`release-dedup-aliases --confirm` plus the loop leaves zero rows with `duplicate_kind IS NOT NULL`
(drain time for N aliases is the N / `TICK_DOCS` ticks stated above, recorded in the Phase 6 note and
`hosting.md`); a unit test proves `INDEXING_DEDUP_REPAIR_TICK_DOCS=0` makes zero `ReindexDocument`
calls while the unreachable gauge is still emitted.

## Phase 7: Doc closure

- `docs/roadmap.md` (**sole owner of this edit; no earlier phase touches it; executed only with the
  owner's explicit approval, the standing instruction being not to edit the roadmap until told; until
  then record the intended edit in the Phase 7 note and leave the file untouched**): gap row 7 and
  Workstream 7 updated with the shipped state, the O1/O3 verdicts and the measured numbers from
  `plan-workstream-7-measurements.md`.
- `spec-indexing.md` / `spec-fact-context.md` / `spec-reconciliation.md` / `spec-connectors.md`
  status lines of Phase 2's amendments; `docs/ops/hosting.md` (new "Ingest dedup" operator note, as the next free decision number and decision-log row after plan-workstream-6's Decision 10 / row 11 if that has landed, re-checked against the file when written: the
  three switches, how to read the counters/unreachable gauge and the alert thresholds from
  Phase 6, that an alias shows as "indexed, 0 chunks" in summaries/wiki browse, that an alias row carries the
  document's full content and is fetchable by `doc:<uuid>` and listed by wiki browse, so access-control
  reviews must treat aliases as normal documents (sensitivity/scopes/trust are equal to the
  canonical's by D3 fingerprint equality, so an alias is never more exposed), that pre-existing
  documents are not alias targets until the backfill has run, and how to roll back: unset
  `INDEXING_DEDUP`, restart, then `tools/release-dedup-aliases.ts`, with Phase 6's drain-time and
  cost figures (N aliases = N full enrichments, <= 28,800/day at defaults, `TICK_DOCS` raisable
  temporarily) and the `TICK_DOCS=0` pause; that **which documents are retrievable depends on arrival
  order** ("why was C hidden here but not there": D3's S1/S2/C example); that with
  `INDEXING_SKIP_UNCHANGED` on, **swapping the chat model does not re-enrich unchanged documents at
  sweep** (O2); the webhook same-tier peer statement and the owner's recorded disposition; and that a
  boot failing on a migration `55P03` is retryable); `documentation_index.md` (also gains a row for `docs/plans/plan-workstream-7-measurements.md` with a
read-when condition, added in Phase 1 when the file is created); `CHANGELOG.md`.

**Tests:** doc consistency review. **Observability & rollback:** n/a.
**Acceptance:** shipped state, defaults and open items match the recorded verdict.

## Requirement -> test traceability

| Requirement | Test | Level | Phase |
|---|---|---|---|
| Duplicate prevalence and near-dup thresholds are measured | `dedup-measure` run, helpers unit-tested | Measurement + Unit | 1 |
| Normalization/fingerprint/eligibility are correct and conservative | `dedup.ts` table tests | Unit | 3 |
| Same content in two tenants is never deduped across tenants | RLS-scoped lookup test | Unit + Integration | 3, 4 |
| Copy under another source is collapsed with no LLM/embedding call | alias-write test on output DTO | Unit + Integration | 4 |
| Unchanged re-delivery is skipped; any real change is not | short-circuit matrix | Unit | 4b |
| Replace-on-reindex transitions leave no orphan polymorphic rows | transition tests | Integration | 4 |
| Canonical delete leaves an orphan; the repair tick promotes it and it is retrievable | promote test | Integration | 6 |
| Dedup never inserts `fact_supersessions`/`fact_conflicts`; canonical->alias cascade-deletes only its own facts' edges | insert/cascade assertions (real Postgres) | Integration | 4 |
| Concurrent content swap never yields mutual aliases or a chain | swap-race + chain tests | Integration + Unit | 4 |
| A fresher re-post is never hidden under an older copy | assertedAt matrix | Unit | 4 |
| Title/URL/metadata-only change updates the row without re-enriching; unchanged re-delivery is skipped | `row_only`/`unchanged` tests | Unit + Integration | 4b |
| An existing (NULL `asserted_at`) document is not an alias target until backfilled | NULL-case tests | Unit + Integration | 4, 6 |
| Unreachable aliases are found without scanning `documents` | A1 query `EXPLAIN` | Integration | 3 |
| Alias release never waits on a lock | `SKIP LOCKED` concurrent test | Integration | 6 |
| Switch off never leaves a *reachable* alias pointing at changed content | switch-off unreachable test | Integration | 3 |
| Migration locks: no scan under `ACCESS EXCLUSIVE`; index build within threshold or signed off | lock/EXPLAIN assertions + recorded timings | Integration | 3 |
| A persistently failing alias never stalls the repair backlog | starvation/backoff test | Unit | 6 |
| Key persistence per switch (dedup / skip-only / off) | persistence matrix | Unit + Integration | 3 |
| Delete of a canonical needs no inline step; the loop promotes, bounded per tick | tick/drain tests | Unit + Integration | 6 |
| New columns never appear in a wire DTO | DTO shape assertions | Unit + Integration | 3 |
| Fact-flipped near copy is never collapsed | guard tests + eval pair set | Unit + Eval | 5 |
| Orphans are repaired; rollback releases all aliases | repair/release tests | Unit + Integration | 6 |
| Switches off => derived rows identical to today | existing suite + corpus parity | Unit + Integration | 3, 4 |

## Security review

New surfaces: a write-path lookup keyed by content hash, a visibility-reducing state on documents
(an alias is unretrievable), and a repair loop. No new endpoint, credential or caller-controlled
input beyond the existing ingest paths (connector output, webhook push).

- **Cross-tenant disclosure / existence oracle (primary risk).** Every lookup is tenant-parameterized
  *and* under `FORCE ROW LEVEL SECURITY`; the key is never compared across tenants, and an alias
  response (`chunksIndexed: 0`) is identical in shape for a within-tenant duplicate only. Tested with
  the same content in two tenants (both canonical). The hash is not salted per tenant on purpose: it
  is never used outside a tenant-scoped query. `dedup_key` and the fingerprints are plain sha256
  values stored in-tenant on an RLS-protected table; a test asserts the new columns are not returned
  through any `DocumentStore`/`IndexQuery`/wire DTO.
- **Visibility reduction / confidentiality inversion.** Fingerprint equality (D3) prevents a
  `public` document being hidden under a `confidential` canonical or a low-trust copy fronting a
  high-trust one. A canonical delete or edit never leaves an alias hidden for longer than one repair tick (the loop
  covers every tenant, A9): it restores it, and the alias row retains content so nothing is lost.
- **Poisoning by pre-emptive near-duplicate.** An attacker able to write at the *same* trust tier,
  sensitivity and scopes could ingest a near copy first so a later legitimate near copy aliases under
  it. Mitigations: exact path requires byte-equal normalized content (nothing to poison), near path
  requires the volatile-token guard and the fingerprint equality, and near is a separate opt-in
  switch. Residual risk (a wording change with no digits/negations) is named and is why O1 defaults
  to a measured no-go.
- **Citation integrity (residual risk, named).** An alias's content is surfaced only through the
  canonical, i.e. under the canonical's title and `sourceUrl`. Fingerprint equality (`trustTier`
  included) stops a low-trust copy fronting a high-trust one, but a **same-tier**, attacker-controlled
  source (e.g. a webhook container whose configured trust tier equals Confluence's) can publish a
  byte-equal copy *first* and have its title/URL front content a later legitimate copy aliases under.
  **Checked (2026-10-15, against `connectors/webhook/src/domain/webhook-container.ts:44` and
  `create-webhook-container.ts:24,62`): yes.** `WebhookTrustTier = 1 | 2 | 3`, validated only as
  "one of 1, 2, 3", set per container by the tenant admin through the management plane, with no cap
  relative to any other source's tier (default 3). A webhook container can therefore be set to the
  same tier as Confluence, so the residual risk is real, not hypothetical. Disposition:
  `docs/ops/hosting.md` states that a webhook container configured at tier N is a peer of every
  other tier-N source for dedup purposes (the admin who sets the tier vouches for it), and the exact
  path hides only byte-equal content (nothing the attacker could not already have published at that
  tier). No code mitigation here; if the owner wants one, the cheap option is to exclude `webhook`
  from `isDedupEligible` as an *alias target source* (a one-line D3 addition), recorded as an
  override, not built. Recorded, not mitigated further.
- **Resource exhaustion.** Near lookup is bounded by `K` sampled chunks and a capped candidate limit;
  the repair loop is batch-capped and paged per tick (A5), and one document's enrichment serves a
  cross-source fan-out (every promoted document sharing the first-promoted document's source costs a full write, bounded by the batch cap); the existing 30 s pool
  `statement_timeout` applies. A canonical with an enormous alias fan-out is bounded by the cap.
- **Injection.** All values are bound parameters; only the integer advisory-lock key is derived from
  data and it is hashed, never concatenated into SQL text.
- **Logging.** Ids and counts only; never content, titles or hashes of content at info level.
- **Existing exposure not worsened and not fixed here:** `doc:<uuid>` fetch has no sensitivity filter
  (roadmap Doc debt, 2026-10-14). An alias row is fetchable by id exactly like any document; unchanged
  by this plan.

## Compatibility & rollout

- **Contracts changed:** `DocumentStore` (indexing-internal port) gains the required methods
  enumerated in Phase 3 (every implementer updated in Phase 3, none added later), a new narrow
  indexing-internal `DedupRepairStore` port is added, and `DocumentWrite` gains optional
  key/fingerprint fields;
  `documents` gains seven nullable columns plus an FK and three CHECKs (added `NOT VALID`, validated in a later
  migration; expand only, additive);
  `IndexDocumentResult`, `DocumentIngest`, the `IndexQuery` port, `search/`, `mcp-server/` and the
  connector SPI are **unchanged**. `knowhow_*` wire shape unchanged.
- **Minimal (O3 no-go) build:** no repair loop is built or started, no `INDEXING_DEDUP*` or
  `INDEXING_DEDUP_REPAIR_*` setting exists, and the only schema change is migration `0020`; the
  loop paragraphs below describe the O3-go build only.
- **Behavior change is gated:** all three switches default off and ship nearly inert (Phase 3: the
  one unconditional change is that a document write persists NULL/own dedup columns; it never touches
  another row). The only visible changes with a switch on are: a cross-source duplicate is no longer
  retrievable as a second result (`INDEXING_DEDUP`), and unchanged re-deliveries stop re-enriching
  (`INDEXING_SKIP_UNCHANGED`). The repair loop is **on by default** for every tenant and is a no-op
  (one empty index probe) when no alias exists.
- **Sweep interplay:** an alias is a normal `documents` row, so `ListDocumentRefs` and the
  whole-source sweep diff are unchanged: a deleted-at-source alias is deleted by the sweep; a missed
  canonical delete is healed by Phase 6.
- **Rollout order:** Phases 1-2 docs/tooling; Phase 3 deploys nearly inert (migration is additive,
  nullable columns, no table rewrite, but runs under the lock behavior A1 states and is measured); enable `INDEXING_DEDUP` on dogfood first, watch the
  counters and the unreachable gauge, then managed; `INDEXING_NEAR_DEDUP` only after Phase 5's recorded go.
  Flip all replicas together (same instruction as the other opt-in retrieval/indexing switches,
  `hosting.md`). **Alias creation and the repair loop must be flipped together fleet-wide:** the loop
  has no disabled value (only the `TICK_DOCS=0` pause) and its batch/interval are per-replica, so the requirement is that every
  replica running with `INDEXING_DEDUP=true` also runs a loop (always true by D7) and that no replica
  is rolled back to a build that predates Phase 6 **or Phase 3** while any alias exists (Phase 3's
  rollback precondition: zero rows with `duplicate_kind IS NOT NULL`; a pre-Phase-3 writer would leave
  a stale `dedup_key`/`asserted_at` on a rewritten canonical, and dropping the columns would leave
  alias rows permanently hidden); `INDEXING_DEDUP_REPAIR_INTERVAL_MS`/
  `_TICK_DOCS` may differ between replicas (the unreachable query is idempotent and every tick takes
  `SKIP`-safe single-row `ReindexDocument` writes), and the ops note says so. A mixed fleet is safe because of Phase 3's unconditional behavior, not because a
  switch-off replica "writes full documents": a switch-off replica that rewrites a canonical writes
  NULL keys, so its aliases become unreachable by A1's definition (repaired by the loop, which every
  replica runs by default, or their next re-delivery), and it can neither leave an alias hiding
  changed content nor leave a stale key that matches the wrong text. It never *creates* aliases, so the worst case is today's duplicate noise.
- **Pagination cursors:** unaffected (no ranking or filter change).
- **Cost:** reduces LLM/embedding spend when on; adds one indexed point lookup per eligible ingest
  and, for near only, up to `K` nearest-chunk lookups. No new LLM calls.
- **Dependency failure:** a dedup lookup failure fails open (D6), so Postgres slowness in the lookup
  degrades to today's behavior plus the existing statement timeout, never to a blocked ingest.

## Carried-forward constraints (moved here from plan-workstream-7.md, round 13)

Not executable; read before any alias/near-duplicate follow-up plan.

- **D9:** `webhook` is excluded as an alias-target source by default.
- **O1 (near-duplicate):** wholly deferred, only after O3 "go".
- **O3 (cross-source alias):** default no-go; unmeasured; starts with its own real-data measurement.
- **C1 (NULL-safety):** an alias's own `asserted_at` is never NULL (`CHECK ... NOT VALID`), and the
  unreachable predicate is NULL-safe, with unit + integration cases.
- **C2 (no always-on loop):** a repair loop starts only when dedup is on or a boot probe finds alias
  rows; one global existence probe per tick; knob parsed with `parseOptionalNonNegativeInteger`.
- **C3 (migrations):** idempotent; `lock_timeout` only together with a `main.ts` change passing one
  `connect()`ed client to `runMigrations`, with a regression test over the 0001-0019 ledger; the
  lock-timeout and concurrent-runner cases in their own file.
- **C4 (rollback cost visibility):** a release tool's dry-run prints N and the estimated full writes.
- **C5 (citation integrity):** `webhook` excluded as an alias-target by default (D9).
- **C6 (completeness):** alias writes defined against D4 so a failed alias write is never stamped.
- **C7 (backfill):** never stamps `ingest_fingerprint`.
- **C8 (near-duplicate, O1):** only after O3 "go" and its own measurement.
