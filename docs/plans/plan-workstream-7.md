# Plan: Ingest dedup / unchanged-skip (Workstream 7)

**Status: Built through Phase 4 (shadow mode only); Phase 4b (enforce) unbuilt pending a recorded go verdict; nothing enabled (re-scoped 2026-10-15; review-round log in Appendix A).** Sequences `docs/roadmap.md`'s "Workstream 7 -
Ingest dedup / near-duplicate handling" (gap 7). Requirements source: that roadmap entry; there is no
PRD. Built against `docs/rules/architecture.md` (rules 5, 9, 11, 12, 13, 14 matter most) and
`docs/rules/rule-testing.md` (pyramid; rule 7 real Postgres; rule 10 dedicated test DB), in the format
of `plan-workstream-5.md`. Claims below were checked against the tree on 2026-10-15.

**Why now:** Workstreams 2-5 are landed, so the eval spine (`tools/golden-set-search-eval.ts`) can
judge retrieval effects. Today nothing in the pipeline compares a document to any earlier version of
itself: every sweep re-enriches and re-embeds every unchanged document (LLM cost).

## Re-scope (D8): what this plan builds and what it defers

| Built here | Deferred (explicit, out of scope) |
|---|---|
| Exact **content-hash** dedup, **same key**: an unchanged re-delivery (same `(tenant, source, source_id)`, same content, same derived-row inputs; non-`code` documents only, D18) skips enrich/embed/write, behind `INDEXING_SKIP_UNCHANGED` | Cross-source alias rows, near-duplicate collapse, repair/backfill/release machinery (archived in `plan-workstream-7b-alias-dedup-draft.md`) |
| One nullable stamp column; the row-equality check done inside Postgres (D11) | Circuit breaker (C11), post-commit stamp (C9), `row_only` metadata path, skipping `code` documents (D18), skipping zero-chunk documents (D4(d)), a `last_delivered_at` column (D19) |
| Defined relation to supersession/reconciliation (D1) | Metadata-only fast path |
| Shadow mode (`INDEXING_SKIP_UNCHANGED=shadow`) measuring the real skip rate per source from counters (D12) | Bespoke sizing tool, scratch-DB restores of production backups, any LLM sampling (dropped, D12) |

The roadmap's core intent is preserved: exact content-hash dedup (per tenant by construction: the
lookup and the compared row are RLS-scoped to the same `(tenant, source, source_id)` row),
replace-on-reindex safe (a changed fingerprint or row is always a full write), and a defined relation
to supersession (D1). The cuts are recorded decisions (D8, D16, D17), not silent drops.

**Sequencing gate (shadow first, enforce after the readout; D12, D22):** Phase 3 (inert plumbing)
and Phase 4 (**shadow only**: decision + stamp + counters, no early return, no wire-contract change)
are built unconditionally; they are cheap (one nullable column, one primary-key lookup). The
enforce branch (the ~10-line early return, the literal `"true"`, the D19 `updated_at` meaning change)
is a separate **Phase 4b** that is built only after the owner records a go verdict from shadow
counters on dogfood, so the wire-visible change is evidence-gated and no production data is copied
anywhere and no sampling tool exists. No-go leaves Phase 4b unbuilt (shadow stays inert, no data
consequence); removing the code is then a separate owner call recorded in `hosting.md`, and C9
becomes its own reviewed plan.

**Hard gate (landing order; enforced, not a PR note):** WS6's uncommitted changes span far more than
the docs and config files WS7 edits (`apps/server/src/main.ts`, `tooling/wiki-admin-cli.ts`,
`__tests__`, `packages/embedding`, `packages/wiki`, `tools/`, `parse-number.ts`, `hosting.md`,
`spec-indexing.md`, `spec-mcp-server.md`, `enricher.ts`, `layer5-hyde.ts`, `docker-compose.yml`,
`CHANGELOG.md`, `documentation_index.md`), and Phase 3 edits `main.ts` itself. So the gate is **no
tracked modification and no untracked source file**, not a pathspec list. **Phases 2, 3, 4, 4b and 5 do
not start until WS6 is committed**, checked by both commands exiting 0 as the first step of each phase
(record the output in the PR; the only paths exempt are WS7's own plan files). Untracked files outside
`packages apps docs tools infra` (local tooling output, `reports/`, scratch) do not block a phase; an
untracked file *inside* those directories must be committed or removed first:

```sh
git diff --quiet HEAD -- . ':!docs/plans/plan-workstream-7.md' ':!docs/plans/plan-workstream-7b-alias-dedup-draft.md'
test -z "$(git ls-files --others --exclude-standard -- packages apps docs tools infra \
  ':!docs/plans/plan-workstream-7.md' ':!docs/plans/plan-workstream-7b-alias-dedup-draft.md')"
```

The gate is evaluated **at phase start only**: files a phase itself adds (a Phase 3 migration, `domain/dedup.ts`) are expected and do not fail a mid-phase rerun. Until WS6 lands the only permitted WS7 change is this plan file; no WS6 file is edited. Decision numbers and
prose are authored on top of WS6's *committed* text (`spec-indexing.md`, `hosting.md`), and the next
free decision number in `hosting.md`'s "Decision log" is re-read at that point.

## Grounding (verified against the code)

- **No content hash or fingerprint exists on documents.** Upsert key `(tenant_id, source, source_id)`
  (`UPSERT_DOCUMENT_SQL`, `pg-document-store.ts`, 7 bind parameters, asserted in
  `pg-document-store.test.ts`).
- **Re-delivery is the normal case** (`spec-connectors.md`: at-least-once; the sweep re-feeds every
  live document), so every sweep re-enriches unchanged content today.
- **Replace-on-reindex is one transaction in `writeDocument`**: upsert the row (takes the row lock,
  held to commit), delete old derived rows, insert fresh ones. Chunk ids are not stable.
- **Ordering of `IndexDocument.execute` (`index-document.ts`, verified):** `parseAssertedAt` ->
  `assertTenantUsable` -> `mapInputToDocument` -> `computeCodeAnalysis` (sync parse, `format ===
  "code"` + supported language only) -> layer-config resolve -> `buildDocumentWrite` ->
  `buildEntityExtractionWrite` -> `writeDocument` (commits) -> `graphStore.upsertEntities` AFTER the
  commit, failure propagates. Consequences: a document needing a graph write is never stamped (D4(c));
  degradation is invisible in the committed row so it must be known before the write (D4(a)).
- **The persisted row's `metadata` is `document.metadata` after `mapInputToDocument`** (verified:
  `document-mapper.ts` `buildStoredMetadata` merges connector metadata + `format` +
  `__knowhowIndexingReindexDefaults`; `ingest-pipeline.ts` `buildDocumentWrite` assigns
  `metadata: document.metadata`; `writeDocument` binds `JSON.stringify(doc.metadata)`). So `format`,
  `contextDefaults` and `assertedAt` are *also* inside the compared `metadata`.
- **Cross-file resolution selects work by each file's OWN `updated_at`** (verified,
  `resolve-cross-file-edges.ts` step 2, `filesToParse`: `file.updatedAt > resolved_as_of` or in the
  in-memory carry-over set). Dependents of a changed file are NOT selected by the changed file's
  `updated_at`; today they are re-parsed only because every re-delivery bumps their own `updated_at`.
  Skipping an unchanged `code` file would therefore stop re-resolving it after its target changes.
  Hence D18.
- **Inputs that reach derived rows** (`buildDocumentWrite`/`deriveFactContext`): raw content, `format`,
  `ContextDefaults` (`scopes`, `trustTier`, `sensitivity`), `assertedAt`, pipeline settings (embedder
  model, resolved layer config, chunker, enrichment prompts/parsers); `code` documents are excluded
  (D18). `title`, `sourceUrl`, `metadata` are persisted only.
- **`documents` has no `asserted_at` column** (it lives in `documents.metadata`,
  `REINDEX_DEFAULTS_METADATA_KEY`).
- **Kill-switch precedent:** `INDEXING_HYBRID_RETRIEVAL` literal `"true"`, default off, read in
  `apps/server/src/config/indexing.config.ts`, threaded at every construction site (rule 13), plus the
  `docker-compose.yml` env allowlist. Outcome callbacks are composition-root instruments: **verified 2026-10-15** (`apps/server/src/main.ts` ~l.2760-2795) the server uses an OpenTelemetry meter (`metrics.getMeter("@knowhow/indexing")`) with `createCounter` (labelled via `.add(1, {labels})`) and `createHistogram`, fed by `onDenseArmOutcome`/`onLexicalArmOutcome`; `onDedupOutcome` is wired the same way. Custom bucket boundaries need histogram `advice`/a View: Phase 3 confirms the installed OTel SDK supports it, else the explicit-bucket sentence in D14 is dropped and the default buckets are accepted. Prometheus exported names (`_total`, unit suffix) are recorded from a scrape in the Phase 3 PR.
- **Migration runner:** one transaction per file (so `SET LOCAL` works inside a file); `0013`-`0015`
  already `ADD COLUMN` with no `lock_timeout` (precedent, but they hit tables that are not the hottest
  one); `apps/server/src/bootstrap/migrate.ts` rethrows a migration error (verified l.~194; the CLI maps it to a nonzero exit, covered by `run-migrations-cli.test.ts`; boot-time migrate throws), so a lock_timeout failure of `0020` fails the deploy rather than leaving a missing column; latest is `0019_add_chunk_proposition_fts.sql`
  (`packages/indexing/src/adapters/postgres/migrations/`), next free is `0020`; the Phase 3 PR and the
  gate re-check that no other in-flight branch claims `0020` (renumber on conflict).
- **No other writer of `documents.metadata` exists** (grep 2026-10-15 over non-test `packages`,
  `apps`, `tools`: the only `UPDATE`/upsert of `documents` is `UPSERT_DOCUMENT_SQL`; the `metadata ||`
  merge in `age-graph-store.ts` targets `entities`, not `documents`). So `rowMatches` is not
  invalidated by a post-ingest metadata merge today; Phase 3's PR re-greps, and a future module that
  merges into `documents.metadata` shows up as `write_stored_row_mismatch` (safe, visible).
- **`sync-container.ts` pushes `qualifiedSourceId` to `qualifiedSourceIdsUpserted` after the awaited
  `indexDocument` returns, regardless of its result** (verified l.236-245; `whole-source-sweep.ts:117`
  feeds that list into live-id sweep-diff), so a skipped live document is not swept as deleted.
- **`documents.source` is a closed set** (literals in the connector classes, checked 2026-10-15:
  `confluence`, `github`, `slack`, `code`, plus the `WEBHOOK_PUSH_SOURCE` literal in
  `ingest-push-event.ts`); safe as a metric label with an `other` bucket for anything else.
- **Connector `metadata` is deterministic** (`confluence`, `slack`, `github`, `code`, `webhook` mappers
  checked 2026-10-15): no fetched-at/cursor, so a re-delivery of an untouched object is identical in
  `title`/`sourceUrl`/`metadata`. A webhook sender that puts a timestamp in its payload never skips
  (safe).
- **In-text supersession resolves at write time against rows that exist then** (Layer-2
  `supersedesRef`, Layer-4 relationship `supersedesRef`); a late target is only linked by a later
  re-delivery, so a document carrying a ref is never skipped (D4(b)).
- **Pool bound:** `withTenantScopedConnection` calls `pool.connect()` first; the server pool has
  `connectionTimeoutMillis: 5_000` (`apps/server/src/main.ts`), then `TenantResolver.resolve`, then the
  query (`statement_timeout`, D14).
- **`writeDocument(` call sites (grep 2026-10-15):** production: `index-document.ts`,
  `reindex-document.ts`. Tests/tools: `pg-document-store.test.ts`, `postgres-adapters.integration.test.ts`,
  `pg-conflict-admin.integration.test.ts`, `pg-reconciliation-source.integration.test.ts`,
  `reconciliation-sweep.integration.test.ts`, `webhook-inbox-crash-redelivery.integration.test.ts`,
  `tools/dense-arm-scale-check.ts`. All build a `DocumentWrite` without a fingerprint, so after this
  plan each writes `ingest_fingerprint = NULL`, which is the correct (full-path) state. The PR re-greps
  and lists them.
- **Hashing:** `packages/indexing/package.json` does **not** depend on `@knowhow/framing` (verified
  2026-10-15; only `search` and `reranking` do). This plan uses `node:crypto` over a JSON string array
  and adds no dependency (A2). No stable-stringify helper exists in the tree and none is needed (D5).

## Dedup vs supersession vs reconciliation (D1)

| Relation | Mechanism | Writes |
|---|---|---|
| **Equivalent** (same content, same derived-row inputs) | this plan: skip the redundant work | nothing |
| **Replaced** (explicit in-text ref) | `fact_supersessions` at ingest | `fact_supersessions` |
| **Disagree** (no explicit ordering) | `reconciliation/` weekly sweep | `fact_conflicts` |

Rules: (1) anything differing in a fact-bearing token is never "equivalent"; (2) this plan never
writes or reads `fact_supersessions`/`fact_conflicts`, and a document whose write carries any in-text
`supersedesRef` is never skipped (D4); (3) a same-key re-ingest with changed content is
replace-on-reindex, never a skip.

## Scope

In scope: `INDEXING_SKIP_UNCHANGED` same-key shadow decision (Phases 3-4) and, only after a go verdict, the early return (Phase 4b), connector-metadata stability tests
(folded into Phase 3), spec and doc closure (Phases 2, 5).

Out of scope: skipping `code` documents (D18), cross-source aliasing and near-duplicate collapse (a
follow-up only after its own measurement; Phases 3-4 never depend on it), repair/backfill/release
machinery, computed pipeline probes, a circuit breaker, a metadata-only fast path, post-commit stamping,
chunk- or query-time collapse, cross-tenant dedup (never), wire surfacing of dedup state, embedder
changes (WS1).

## Decisions

- **D1:** dedup equals equivalence only (table above); recorded in `spec-indexing.md`, cross-referenced
  from `spec-fact-context.md` and `spec-reconciliation.md`.
- **D2: one switch, default off**: `INDEXING_SKIP_UNCHANGED` (`shadow` in Phase 3/4; the literal
  `"true"` is added only by Phase 4b, D22; anything else is off), plus one operator string,
  `INDEXING_DEDUP_SALT` (D6); the build identity is image-derived, not an env var (D16). No background job, loop or scheduler.
- **D3: fail open (rule 12).** The whole dedup block (fingerprint computation, `getDedupState`
  including pool acquisition and an unusable-tenant throw from `withTenantScopedConnection`, decision)
  sits in one try/catch: any error indexes the document normally, logs `error.name` once, counts
  `error_open`. Skipping can only reduce work, never block ingest. **The stamp step is a separate,
  second try/catch** (attaching `ingestFingerprint` after the entity extraction, via
  `stampBlockReason`): an error there leaves the fingerprint unset (NULL, full-write state) and counts
  `decision` unchanged plus `stamp = error` (a distinct `stamp` value), so a classifier bug is a visible
  counter, never a silent "all writes, zero skips" with no error signal.
- **D4: stamp only provably complete ingests, decided before the write.** The fingerprint is persisted
  by `writeDocument` in the same upsert (`DocumentWrite.ingestFingerprint?`; absent writes NULL, which
  also clears a stale value). The use case supplies it only when, known before the write: (a) no
  enabled enrichment layer degraded (Layer 1, Layer 2, any Layer-4 chunk); (b) no proposition or
  relationship write carries a `supersedesRef` (`supersession_pending`); (c) no Layer-4 graph write is
  needed (no extracted entity/relationship; the graph write is post-commit and can fail;
  `graph_pending`). `code` documents are never looked up or stamped (D18). (d) **A skip additionally requires the stored
  `chunkCount > 0`** (cut, not mechanism): a stamped row whose chunks were later lost (failed WS1
  re-embed, manual cleanup, cascade, interrupted reindex) is indistinguishable from a legitimately
  zero-chunk one, so zero-chunk documents always take the full write, which self-heals the lost chunks;
  they carry almost no enrich/embed cost, so nothing is given up (`write_no_chunks`).
  **Stored-chunk side, stated (D20): a stamped row whose chunks were *partially* lost is accepted as
  "unchanged"; only `ReindexDocument` or an `INDEXING_DEDUP_SALT` bump heals it.** Reasoning, verified:
  the stamp and all derived rows commit in one `writeDocument` transaction (Grounding), so a stamp
  written by this binary implies a complete chunk set at commit; an interrupted write or reindex rolls
  back as a whole and leaves the old stamp *and* the old chunks. Chunks from a different pipeline are
  covered by the fingerprint (version, salt, embedder, layer config). Only out-of-band deletion
  (manual SQL, a partial cascade) can break it, and an expected-chunk-count column would add a second
  stamp to keep in sync for that case alone (cut). NULL always takes
  the full write, today's behavior and the recovery path. Consequence (D12): (c) makes the feature a near no-op
  for Layer-4-on prose that yields entities. **Hypothesis, stated so the gate is not a formality:**
  savings concentrate in Layer-4-off prose (Confluence/Slack/GitHub text without entity extraction);
  whether the dogfood deployment runs Layer 4 was not verified from config in this review, and the
  shadow counters (`stamp=graph_pending` share) measure exactly that. **Accepted unconditional cost, recorded:** Phase 3 changes the hot upsert for every tenant (8th bind,
  one column; NULL when the switch is off or the delivery is unstamped); a conditional-column variant
  would need two statements for no data benefit, and `DROP COLUMN` reverts it. The stamp is *computed*
  only with the switch on. **C9 stays out of scope** (its
  own plan): the shadow `graph_pending` share is the evidence that decides whether C9 is worth
  writing, so C9 is justified by data, not assumed.
- **D5: no normalization, no `dedup_key`, no `canonicalJson`.** The content comparison is on raw
  stored content (a whitespace-only change is a real change). Title/URL/metadata are compared by
  Postgres itself (D11), so no JS canonical-JSON serializer is needed or built.
- **D6: the LLM model id is excluded from the fingerprint**, replaced by operator-set
  `INDEXING_DEDUP_SALT`. With the switch on, swapping the chat model does not re-enrich unchanged
  documents until the salt changes (O2). `INDEXING_DEDUP_SALT` is validated at config load: trimmed, max 128 chars, else a startup error
  (rule 13). The salt is **not a secret and carries no entropy requirement**, so a low-entropy value
  (`v2`) is fine. For that reason, and only that reason, the one permitted salt-derived log value is
  the startup line `dedup salt id = first 8 hex of sha256(salt)` (so a mistaken edit or a replica
  running a different salt is observable); the salt string itself and the fingerprint are never
  logged (Logging, Security). Procedure: set a new salt string, restart; the next sweep
  re-enriches everything. One document: existing `ReindexDocument` tooling.
- **D7: `ReindexDocument` is forced and never stamps** (writes NULL), keeping pipeline settings out of
  it (stamping there would need the full fingerprint inputs in a second use case: mechanism, cut).
  **Quantified cost:** for `N` documents reindexed with the switch on, the next sweep does `N` extra
  enrich+embed passes (one per document), after which they skip. Baseline today (switch off) is `N`
  passes at *every* sweep, so the worst case is "one pass later" per reindexed document and it breaks
  even at the very next sweep; it is never worse than today across two sweeps. For the WS1 embedder
  migration (reindex everything, `N` = corpus) the cost is one extra full-corpus enrich+embed, paid once.
  Owner choice for that procedure: leave the switch off through the migration and enable (shadow first)
  after it, which costs nothing extra. Recorded in `hosting.md` and the WS1 procedure. This does not
  affect the "Why now" saving, which is measured on steady-state sweeps (D12), but it does mean the
  near-no-op hypothesis (D4) is about Layer 4, not about reindexing.
- **D8: re-scope** as above; recorded in `spec-indexing.md`'s amendment and the archive file.
- **D10: no `row_only` path, one fingerprint column.** Metadata-only changes take the full write.
- **D11: the skip verifies the stored row inside Postgres, not just the stamp.** A pre-Phase-3 binary
  upserts `documents` without touching the stamp, so a stamp alone can be stale. `getDedupState` is
  given the incoming `{contentSha256, title, sourceUrl, metadata}` and returns
  `{documentId, ingestFingerprint, rowMatches, chunkCount} | null`, where `rowMatches` is computed in
  one statement: `sha256(convert_to(content,'UTF8')) = decode($contentSha256,'hex') AND title IS NOT
  DISTINCT FROM $title AND source_url IS NOT DISTINCT FROM $url AND metadata = $metadata::jsonb`
  (jsonb equality is key-order-insensitive, drops duplicate keys and normalizes numbers as
  Postgres `numeric`, exactly as the stored value was normalized; a JS-vs-Postgres numeric difference
  beyond double precision can only produce a mismatch, i.e. the safe full-write direction). Skip iff
  `rowMatches` and the stamp equals the incoming fingerprint. Nothing large crosses the wire back (no
  stored content or metadata), and no JS-side canonicalization runs. Any mismatch is a full write
  (safe direction). Residual window, stated: a pre-Phase-3 replica that rewrote the row with unchanged
  row fields but a different env-derived setting is undetectable; operator procedure: enable the switch
  only after every replica runs Phase 3.
- **D12: shadow mode replaces the sizing tool; the gate is read from counters on enable.**
  `INDEXING_SKIP_UNCHANGED` takes `"true"` (enforce), `"shadow"` or anything else (off; D2 keeps the
  literal-match convention). In `shadow` the whole dedup block runs (fingerprint, `getDedupState`,
  `decideDedup`) and counts `decision = shadow_would_skip` where enforce would skip, but **always
  writes** (and stamps as in enforce), so shadow has no data consequence beyond one lookup per
  delivery. The measured quantity is the real one: per source, `shadow_would_skip / eligible
  deliveries` after at least two sweeps (the first sweep only stamps, so it reads `write_no_state` /
  `write_fingerprint_null`; expected, not a regression). This removes the sampling tool, the Wilson/
  stratified estimator, the LLM spend of sampling, the restore of production backups into scratch
  databases (and with it the tenant-data-handling surface: no backup is restored, no customer content
  is sent to a chat model for sizing, no second classifier exists to drift from `stampBlockReason`).
  **Go/no-go is read on avoided work, not delivery count.** A count bar can pass while the saved spend
  is negligible (many tiny unchanged Slack digests) or fail while Confluence dominates, so the same
  `onDedupOutcome` callback also increments one bounded numeric counter, labelled by the same closed
  `source` set and by `decision` only: `indexing_dedup_content_bytes_total{decision, source}` (UTF-8
  byte length of `document.content`, every decision). Enrich/embed cost scales with content, so the
  avoided-work share is `sum(bytes{decision="shadow_would_skip"}) / sum(bytes)` per source, a proxy for
  LLM/embedding spend saved. **Cut (round 18): the chunk counter** (bytes is the primary proxy). **Bar:** owner-chosen,
  default 30% of **content bytes** of eligible deliveries aggregate (count share is read beside it, not
  instead of it), from dogfood; `graph_pending` and `degraded` shares are read beside it to decide C9.
  No-go or an inconclusive read leaves Phase 4b unbuilt and the switch at `shadow`/off.
  **Also measured by shadow, by construction:** the image-derived build id (D16) is in the fingerprint, so the
  readout includes the per-deploy re-validation sweep the real feature will pay; a team that deploys
  daily sees that in the number rather than discovering it after enabling.
  **The readout must be proven valid before it is read (Phase 4 acceptance).** `shadow_would_skip`
  needs stamp, `rowMatches` and `chunkCount > 0` all true, so a `rowMatches` that never matches (a
  connector field that varies, jsonb numeric normalization) reads 0% and would be recorded as a no-go
  on a bug. The verdict therefore must include, per source, the share of every non-skip `decision`
  (`write_no_state`, `write_fingerprint_null`, `write_fingerprint_changed`, `write_stored_row_mismatch`,
  `write_no_chunks`). `write_stored_row_mismatch` is only reachable when the stamp is non-NULL and equals
  the incoming fingerprint (`decideDedup` precedence), so a high share there means "same pipeline, row
  differs", i.e. a defect. **Rule: after at least two sweeps, `write_stored_row_mismatch` above 5% of a
  source's eligible deliveries (initial value) is a defect to fix, not a no-go input; that source's
  shadow share is marked invalid and no verdict is recorded until it is below the threshold or the
  source is documented as unfixable (then counted as 0 saving).**
- **D13: removed** (code-analysis inputs are not fingerprinted; `code` is excluded, D18).
- **D14: the lookup is cancelled server-side.** `getDedupState` takes `timeoutMs` and runs
  `SELECT set_config('statement_timeout', $1, true)` (bound parameter; `SET` cannot take bind
  parameters, so there is no string-interpolated SQL; `timeoutMs` is validated `Number.isInteger` and
  clamped to `1..10000`, else the module default) inside its tenant-scoped transaction, so Postgres cancels a slow
  query and the connection is released (a JS `withTimeout` race would abandon it holding the
  connection). Row and advisory locks never block it (plain MVCC primary-key `SELECT`); only an
  `ACCESS EXCLUSIVE` table lock or saturation does. **Honest bound:** per-delivery worst case is
  pool acquisition (`connectionTimeoutMillis`, 5 s) + the second `TenantResolver.resolve` + the 2 s
  `statement_timeout`, i.e. ~7 s, not 2 s. A pool-acquire timeout, a statement timeout and an
  unusable-tenant throw are all `error_open` (D3). This is acceptable without a breaker because a
  saturated pool delays the subsequent `writeDocument` identically (same pool), so the lookup does not
  introduce a new failure mode; the `error_open` dashboard warning and the switch are the mitigation. `error_open` carries a bounded `error_class` label (`timeout` for SQLSTATE `57014`/pool-acquire timeout, `other` for anything else, e.g. a `rowMatches` jsonb failure), so a SQL-side failure is distinguishable from saturation. **Kill step (recorded in
  `hosting.md`): unset `INDEXING_SKIP_UNCHANGED` and restart the server; the lookup stops on the next
  process, nothing reads the stamp, no data repair is needed.** While shadow is on, a degraded DB makes
  every delivery up to ~7 s slower; the operator who sees `indexing_dedup_lookup_seconds` p95 above 1 s
  applies the kill step. **Throughput:** the lookup cannot be folded into `writeDocument`'s
  transaction (the skip must precede enrich/embed, and a transaction held across LLM calls would pin a
  row lock and a connection for seconds). It is sequential, never concurrent with the write's
  connection, so peak demand stays 1 connection per delivery, but checkout rate doubles;
  `indexing_dedup_lookup_seconds` (histogram around the whole `getDedupState` call incl. pool wait) is
  the saturation signal (**concurrency figure, Phase 3 perf deliverable:** lookups in flight at once =
  sync-container fan-out concurrency x delivery parallelism per container; compare to the pool `max`
  and the 5 s `connectionTimeoutMillis`, recorded in the PR with p50/p95 so the checkout-rate doubling
  is a number, not a worry), with explicit buckets (seconds) `0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1,
  2, 2.5, 5, 7.5, 10` so the 2 s statement timeout and the ~7 s worst case are not clipped in `+Inf`. A breaker is follow-up C11 if dogfood counters show it is needed.
- **D15: the lookup timeout** is the module constant `DEDUP_STATE_TIMEOUT_MS = 2000` in
  `index-document.ts` (a fail-open safety bound, not an operator tunable).
- **D16: an image-derived build id in the fingerprint replaces the version constant and the human
  checklist (the fingerprint cannot see code, so the build identity stands in for it).** The fingerprint
  folds in the chunker strategy id, the embedder model id (via `Embedder.model` only, verified on the
  port), the whole resolved layer-config object (`EnrichmentLayerDefaults`, indexing-owned, a flat object
  of booleans, verified; a Phase 3 unit case asserts every value is a primitive so
  `Object.entries(x).sort()` is stable), the salt, and a **build id computed at image build time, never
  set by a human**: the Dockerfile build stage, after the bundle is produced, writes
  `dist/bundle/build-id` = `sha256` over the sorted `(path, sha256)` list of every other file under
  `dist/bundle/` (the prompts, parsers, chunker, `prefix.ts` and `deriveFactContext` are bundled code,
  `spec-self-hosted.md`). The runtime reads that file once at startup (composition root, passed into
  `IndexDocument` as an opaque string, rule 13/14; no enrichment/embedding config type is newly
  imported: `indexing/app` already has type-only `@knowhow/enrichment`/`@knowhow/embedding` imports, and a
  Phase 3 grep asserts no *new* import specifier). **There is no `INDEXING_BUILD_ID` env var and no
  release-checklist line.** A new image with changed bundled code necessarily has a new id, so a stale id
  cannot ship with changed bundled code. **Residual risks, stated, not claimed away:** (1) a change that
  lives outside the bundle (a production dependency version under `node_modules`, a grammar package) does
  not change the id; the embedder model id covers embeddings, anything else needs a
  **`INDEXING_DEDUP_SALT`** bump (one `hosting.md` checklist line); (2) a non-image run (`tsx`, dev)
  has no `build-id` file: the id is empty, **enforce refuses to start** (Phase 4b) and `shadow` logs
  "build id unset: skip rate overstated". Cost, stated: one full enrich/embed sweep per deploy whose
  bundle changed (a config-only restart keeps its stamps); shadow measures this (D12), and a team that
  deploys more often than it sweeps sees a low skip rate and can decline to enable. Env-only changes
  to the chat model do not change the id and need the salt; chunk-size env changes re-fingerprint on their own (the
  composition root derives `chunkerId` from the resolved chunker overrides). A unit case pins the id
  function (changing one file's bytes, adding or renaming a file changes it; the `build-id` file itself is
  excluded). `INDEXING_PIPELINE_VERSION`, `domain/dedup.ts`'s version integer, the PR-template line and
  the prompt-snapshot test are **removed** (cut: build id subsumes them). Layer 3 (RAPTOR), Layer 5 and
  synthesis are out of scope on purpose (batch/query paths).
- **D17: stamp atomicity is the concurrency invariant.** The content columns and
  `ingest_fingerprint` are written by the same single `INSERT ... ON CONFLICT DO UPDATE`, under the
  row lock held to commit. Therefore, for any interleaving of concurrent writers (two deliveries of one
  changed document, or a fingerprinted writer and a fingerprint-less one such as `ReindexDocument` or
  an old binary), the committed row's stamp is always the stamp of the committed row's content or NULL;
  and `getDedupState` is a snapshot read that can only be stale in the safe direction (a stale
  "unchanged" is re-checked by `rowMatches` against the same snapshot; a concurrently newer write just
  makes the next delivery a full write). Pinned by an integration case (Phase 3).
- **D18: `code` documents are excluded from the skip (`document.format === "code"`; a cut, not
  mechanism).** Cross-file edge resolution selects files by their own `updated_at` (Grounding), so an
  unchanged-and-skipped file `A` would no longer be re-resolved after its import target `B` changes, a
  regression needing resolver-side changes to fix. AST-language code is also mostly unstampable
  (D4(c)). Excluding `code` removes the `computeCodeAnalysis` reorder, the code-analysis fingerprint
  inputs, the parse-fallback stamp reason and their tests, and leaves `updated_at` bumping for code
  exactly as today. Cost: non-AST-language and entity-free code are re-processed every sweep as today.
  Lifting it is a follow-up that must first make dependents re-resolve.

- **D19: `updated_at` changes meaning for non-`code` documents, in enforce only (Phase 4b), and that
  is an accepted contract change, not a new column.** Today the upsert bumps `documents.updated_at` on
  every re-delivery ("last delivered"); after Phase 4b a skipped delivery does not ("last changed").
  **The consumer audit is a Phase 2 deliverable, recorded in `spec-mcp-server.md` before the amendment
  text is written (not discovered in Phase 3).** Result (grep 2026-10-15 over `packages`, `apps`,
  `tools`, SQL and non-SQL; Phase 2 re-runs and pastes it): readers of `documents.updated_at` are
  (1) `knowhow_fetch` `updated_at` (`fetch-tool.ts:152`, from `SELECT_DOCUMENT_DETAIL_SQL`,
  `pg-index-query.ts:590`); (2) `knowhow://documents` listing and its `updatedSince` filter
  (`LIST_DOCUMENTS_SQL`, `pg-index-query.ts:785-788`, results ~l.1574); (3)
  `SELECT_CODE_CONTAINER_FILES_SQL`/`..._MANIFEST_FILES_SQL` (`pg-document-store.ts:164,235`) feeding
  `resolve-cross-file-edges.ts`'s `file.updatedAt > resolved_as_of` (unaffected: `code` never skips,
  D18). **Background jobs audited and found to select work by none of it:** RAPTOR/community
  detection (entities/summaries tables, no `documents.updated_at`), reconciliation sweep selection
  (`pg-reconciliation-source.ts` reads `fact_*`/`chunks`, no `updated_at`), wiki structure/freshness
  (`pg-structure-store.ts` `updated_at` is its own `wiki_*` tables; `wiki/domain/dtos.ts` `updatedAt`
  is "a freshness signal, NOT a change event"). `packages/search` has no read of either name.
  **`updatedSince` pollers:** a poller using it to detect *re-delivery* of unchanged documents will
  silently stop seeing them (they now appear only on real content change), which is the intended
  direction; no in-repo consumer relies on the old behavior (`docs/tenant-guides/webhook-connector.md`
  has no `updated_at`/`updatedSince` guidance, no `packages/admin`/`packages/wiki` UI passes
  `updatedSince` for documents; the wiki ports' `updatedSince` is for entities/communities/summaries,
  which have no `updated_at` at all). The `spec-mcp-server.md` amendment states this explicitly for
  external pollers, and the enable verdict is not given until the owner has read it. Delivery recency
  has no consumer (connector sync state owns "last synced"), so no `last_delivered_at` is added (cut).
  **Gated by the enforce literal:** `shadow` always writes, so `updated_at` advances exactly as today
  (pinned by an integration case). Mixed fleets are monotone-safe: a value can only be *older* than
  "last delivered", never newer or going backward, and enabling requires all replicas to run Phase 3.
  Any other `documents.updated_at` reader found by the Phase 2 re-grep blocks Phase 4b until added with
  its direction of effect.
- **D20: partial chunk loss on a stamped row is accepted** (D4(d) text): healed by `ReindexDocument` or
  a salt bump; no expected-count column.
- **D21: a skip does not mean "this content is the newest indexed"; it means "the committed row at
  the lookup snapshot equals this delivery" (verified against `connectors/runtime`).**
  `sync-container.ts` `await`s `indexDocument` and ignores the result (pushes the id to
  `qualifiedSourceIdsUpserted`, records a status attempt), `deliver-push-events.ts` likewise; no
  connector consumes `chunksIndexed` or distinguishes skip from write. Race: delivery A (old content)
  matches the snapshot, delivery B (newer content) commits, A returns skip. A's content was truly
  indexed at the snapshot and B superseded it; A's cursor advance records "A processed", which is what
  the runtime means, and B (a separate delivery) is processed independently. The reverse (a stale
  delivery overwriting a newer row) is today's last-writer-wins and unchanged by this plan.

- **D22: enforce is split from shadow (Phase 4b).** Phase 4 ships decision + stamp + counters with no
  early return; the early return, the `"true"` literal and the D19 meaning change land only after a
  recorded go verdict. This cuts the risk-bearing ~10 lines from the unconditional phases at no
  extra cost since the stamp classification is shared. Phase 3/4 remain one review unit for the 0020
  migration and stamp write; Phase 4b is independently revertable.

## Open decisions (owner's)

- **O2: is the unchanged short-circuit acceptable given it ends today's incidental "sweep re-enriches
  everything"?** Recommendation: yes, behind the default-off switch. Consequences: D6, D16 (a chat-model swap needs a salt bump, a chunk-size env change re-fingerprints through `chunkerId`; a bundled-code change re-validates via the image-derived build id), D4(b)/(c) (supersession-ref and graph-needing
  documents never skip). Override granularity: Phase 3 (migration, port, stamp) and Phase 4 (shadow)
  are one unit; Phase 4b (enforce) is separately gated (D22); everything else was already cut.
- **O2 residual (D16):** any deploy touching bundled code, even an unrelated module, changes the build id
  and costs one full enrich/embed sweep once enforce is on. The go verdict must therefore quote the skip
  rate net of one per-deploy sweep at the owner's actual deploy cadence, not only the steady-state 30%.
- **O4: the enable bar** (D12): owner-chosen; default 30% of eligible **content bytes** (count share read beside it) from shadow
  counters. Expected value is the stated hypothesis in D4: high for Layer-4-off prose, near zero for
  entity-yielding Layer-4 corpora, so the aggregate depends on the dogfood layer config.

## Assumptions

- **A1: one nullable column, one migration.** `0020_add_document_ingest_fingerprint.sql`:
  `ADD COLUMN IF NOT EXISTS ingest_fingerprint text NULL`. No FK/CHECK/index/backfill (metadata-only on
  PG 11+, same lock class as `0013`-`0015`); the lookup is a primary-key probe on the existing unique
  key.
- **A2: fingerprints are pure functions in `packages/indexing/src/domain/dedup.ts`** (`node:crypto`,
  no framework types, rule 4). `contentSha256` = sha256 hex of the raw content (bounded by existing
  ingest limits: webhook `MAX_BODY_BYTES` 1 MiB; so the added CPU is a single sha256 over an
  already-accepted payload, not attacker-amplifiable beyond what ingest already does).
  `ingest_fingerprint` = sha256 (`node:crypto`) of `JSON.stringify([...])` of the string fields
  below (an array of strings is uniquely decodable; **no `@knowhow/framing` dependency**: `indexing`'s
  `package.json` does not list it today and non-module leaves are prose-only in `spec-modules.md`, so
  adding it would need a manifest and spec edit for no gain): `contentSha256`, `format`, `ContextDefaults` (`sensitivity`, sorted
  `scopes`, `trustTier`), `assertedAt` (normalized ISO), `Embedder.model`, the resolved
  `EnrichmentLayerDefaults` as `JSON.stringify(Object.entries(x).sort())` (a flat object; hashing the
  whole object means a field added later flows in), the chunker strategy id,
  the image-derived build id (D16), and the salt. `decideDedup(incoming, state)` ->
  `unchanged | write{no_state|fingerprint_null|fingerprint_changed|stored_row_mismatch|no_chunks}` (a `code`
  document never reaches it, D18); `unchanged`
  iff the stamp is non-NULL, equals the incoming fingerprint, `rowMatches`, **and `chunkCount > 0`**
  (D4(d)).
- **A3: telemetry via a composition-root `onDedupOutcome` callback** on `IndexDocument`'s deps (a
  throwing callback is swallowed), same pattern as `onDenseArmOutcome`.
  **Emission point (exactly one `indexing_dedup_total` increment and one byte increment per delivery):**
  `execute` records the decision and the stamp outcome in locals and emits once, in a `finally` that runs
  after the stamp step, the same way whether `writeDocument` returned or threw (a failed write is counted
  with the decision and stamp already made; the error still propagates as today). A delivery that throws
  before the dedup block (unusable tenant, mapping failure) emits nothing.
- **A4: narrow port (rule 14).** `IngestDedupStore` in `domain/ports.ts`, one method
  `getDedupState(tenantID, source, sourceID, incoming, timeoutMs) -> {documentId, ingestFingerprint,
  rowMatches, chunkCount} | null` (plain DTOs, rule 10). **`incoming` is built from the post-`mapInputToDocument` `document`:**
  `contentSha256 = sha256(document.content)`, `title = document.title`, `sourceUrl =
  document.sourceUrl`, `metadata = document.metadata` (the object that already contains `format` and
  the `__knowhowIndexingReindexDefaults` blob), never `input.metadata`. It is the same object
  `buildDocumentWrite` assigns to `write.document.metadata`, and `getDedupState` binds
  `JSON.stringify(metadata)` exactly as `writeDocument` does, so equality is against what is persisted
  (pinned by Phase 4 unit + integration cases). `PgDocumentStore` implements it additionally;
  `IndexDocument` takes it as an optional dep (absent => behaves off). `writeDocument`'s signature is
  unchanged; no existing `DocumentStore` double changes. `chunkCount` is a scalar subquery used only
  to return `chunksIndexed` on a skip.
- **A5: stamp classification is one pure function** `stampBlockReason(write, entityExtraction,
  degraded) -> null | "degraded" | "supersession_pending" | "graph_pending"` (fixed precedence in that
  order) in `app/ingest-pipeline.ts`, introduced in Phase 3. `degraded` is surfaced by
  `buildDocumentWrite`/`buildEntityExtractionWrite` as a boolean (true iff an *enabled* layer's degrade
  path ran). It is the only classifier: shadow mode and enforce mode share it, so no parity test is
  needed.

## Phase 1: folded into Phase 3 (no separate phase)

The connector mapper-determinism tests (same source object mapped twice yields deep-equal
`title`/`sourceUrl`/`metadata`, five connectors) are a Phase 3 deliverable: they touch no WS6 file and
need no ceremony of their own. The earlier sizing tool and scratch-DB restores stay removed (D12): the
real skip rate is read from shadow counters in Phase 4. A violating connector is a finding (it shows
as `write_stored_row_mismatch` in shadow), not a blocker.

## Phase 2: Spec amendments (docs only)

**Blocked by the Hard gate (command is the first step).** Authored on top of WS6's committed text.
**Deliverable before any spec text: the D19 `documents.updated_at` consumer audit** (re-run the grep, paste the result and each reader's direction of effect into `spec-mcp-server.md`'s amendment; D19 holds the 2026-10-15 result). **Acceptance includes markdownlint clean** (MD032/MD036 were
hit on WS5 and WS6 plans). Written before the enable verdict (the feature is built regardless; the
verdict only flips the switch). If the verdict is no-go, a one-paragraph "evaluated, not enabled"
note with the shadow numbers is appended in Phase 5.

- `spec-indexing.md`: `documents` gains `ingest_fingerprint`; a new "Ingest dedup" section (D1 table,
  D2-D7, D10-D12, D14, D16, D17, D19, A2, the D4 rule incl. (d), D18 (code excluded), `chunksIndexed`
  semantics on a skip (stored count, not work done), the O2/D6/D16 consequence, the D8 deferral);
  `IngestDedupStore` under "Ports"; the settings under configuration.
- `spec-mcp-server.md`: the audit result, then: `updated_at` on `knowhow_fetch` and `knowhow://documents`
  means "last content change" for non-`code` documents **when `INDEXING_SKIP_UNCHANGED=true` (Phase 4b)**;
  `updatedSince` re-delivery pollers stop seeing unchanged documents (D19). Marked "takes effect with
  Phase 4b".
- `spec-self-hosted.md`: one line, the build stage writes `dist/bundle/build-id` (sha256 over the other
  bundle files) and the runtime reads it once (D16; Phase 3 Dockerfile edit).
- `spec-fact-context.md` (one paragraph: dedup is not supersession; ref-carrying documents never
  skipped), `spec-reconciliation.md` (non-goal line).
- **Tests:** consistency review, markdownlint. **Rollback:** revert docs.

## Phase 3: Inert plumbing (migration, pure domain, port, switch)

**Needs:** the Hard gate. All switches off => derived rows and behavior identical, **but production SQL
is not byte-identical for any tenant**: every `writeDocument` upsert gains an 8th bind parameter and the
`ingest_fingerprint` column (NULL) in the hot upsert. This is the one unconditional change, accepted:
Phase 3 and 4 are one review unit (O2) and the column is needed by shadow.

- **Hard gate command** (exits 0; output in the PR), then the five connector mapper-determinism unit
  tests (former Phase 1), then grep `new IndexDocument(` construction sites (main.ts,
  golden-set and admin-CLI harnesses; `DocumentIngestService` builds one) and `writeDocument(` call
  sites (Grounding list) and record both in the PR.
- **`documents.updated_at` consumer audit (D19):** already a Phase 2 deliverable; the PR only re-runs
  `rg "updated_at|updatedAt"` and confirms no new reader appeared since Phase 2. A unit case in
  `index-document` pins that a `code` document is always written (so its `updated_at` advances).
- Migration `0020` (A1), **which starts with `SET LOCAL lock_timeout = '5s';`** (the runner wraps each
  file in a transaction, so `SET LOCAL` scopes to it): `ADD COLUMN` is metadata-only but still takes a
  brief `ACCESS EXCLUSIVE` on `documents` and queues behind long-running transactions, blocking all
  ingest and reads while it waits; on timeout the migration fails cleanly and is retried (`hosting.md`
  note: re-run the migrate step off-peak; it is idempotent via `IF NOT EXISTS`). The 0013-0015
  precedent is not relied on for the hottest table. `domain/dedup.ts` (A2); `IngestDedupStore` + `PgDocumentStore.getDedupState`
  with `SET LOCAL statement_timeout` (A4, D11, D14).
- `DocumentWrite.ingestFingerprint?: string`; `writeDocument`'s upsert gains an 8th bind parameter and
  sets `ingest_fingerprint` to it or NULL on **every** write.
- `indexing.config.ts`: `skipUnchanged` (`"shadow"` | off; `"true"` arrives in Phase 4b), `dedupSalt` (optional string,
  default empty, trimmed, max 128, D6); startup logs the salt id (D6); `docker-compose.yml` env allowlist gains
  `INDEXING_SKIP_UNCHANGED` and `INDEXING_DEDUP_SALT`. **Files: root `Dockerfile`** (runtime `CMD` is `node dist/bundle/main.js`, so the bundle path is confirmed): the build stage, after the bundle step, writes `dist/bundle/build-id` (D16); the composition root reads it once. No numeric config is added (timeout is a
  constant); if one is added later it uses WS6's `parse-number.ts` helpers.

**Tests (pyramid):** Unit (~18, the bulk): fingerprint changes per field (content hash, format, each
context field, `assertedAt`, embedder model, each layer-config key including an extra cast-added key,
chunker id, build id, salt) and is order-insensitive for scopes;
`decideDedup` branches and reasons incl. a stamped row with `chunkCount = 0` (`no_chunks`, written);
`stampBlockReason` (each reason, precedence); `set_config` timeout is a bound parameter and an
out-of-range/non-integer `timeoutMs` falls back to the default; metric `source` bucketing maps an
unknown source to `other`; config parsing (`shadow`/other in Phase 3-4; salt trim/length cap; build-id file function, missing file => empty id; layer-config values all primitives); **the existing `pg-document-store.test.ts` upsert-parameter assertion is *updated* (8th
parameter = `doc.ingestFingerprint ?? null`), not a new fake-pg harness**. Integration (one file, real Postgres, rule 7/10, 5 cases): migration `0020` applies
twice; **`rowMatches` encoding case: emoji and combining-character content (NFC vs NFD stay distinct, no
normalization, D5), `SHOW server_encoding` asserted UTF8. Lone surrogate, verified by reasoning and a
Node check 2026-10-15: Node's `sha256(string)` and the `pg` driver's UTF-8 encoding both substitute
U+FFFD for a lone surrogate, so the stored text and the hashed text agree and `rowMatches` is **true**
(the stored content is the substituted text; a redelivery then skips, which is correct). A NUL byte in
content/metadata fails at the existing upsert as it does today; in the dedup block it is `error_open`
(D3) followed by the same write failure as today. The test asserts these observed outcomes, not an
assumption;** `writeDocument` without a fingerprint clears a previously stamped value; `getDedupState`
`rowMatches` is true for an equal row (nested/unicode/float/array metadata incl. the
`__knowhowIndexingReindexDefaults` blob, key-order-permuted) and false for each of content/title/URL/
metadata differing, with `chunkCount`; **two concurrent `writeDocument` calls on one key, one with a
fingerprint and one without (D17): the final row satisfies (content == A and stamp == fp_A) or
(content == B and stamp IS NULL), asserted regardless of commit order.**

**Observability & rollback:** `onDedupOutcome` type added, no emission yet. Rollback: revert;
`DROP COLUMN` is safe.

**Acceptance:** switch unset => the full existing indexing suite passes and golden-corpus ingestion
produces identical chunk/embedding/`fact_context` rows (content, order, token counts; ids and
timestamps excluded); **the same parity check with the switch ON (`shadow`) for a first-time ingest** (no stored
state; run with a deterministic fake `Embedder` and fake `Enricher` at their ports, never the xenova ONNX model, so it is fast and non-flaky under testing rule 5/7's real-Postgres-only requirement) shows the stamp path leaves derived rows identical (only `ingest_fingerprint` differs). **Perf:** `writeDocument` and (switch on) `getDedupState` p50/p95 vs baseline on
the dedicated test DB (N >= 500), recorded in the PR as a measurement, not a CI gate, together with the D14 concurrency figure.

## Phase 4: Shadow-mode decision, stamp and counters (`INDEXING_SKIP_UNCHANGED=shadow`)

**Needs:** Phase 3 and the Hard gate command (first step). **No early return and no wire-contract change
in this phase**: the enforce branch is Phase 4b (D22).

- `IndexDocument.execute` order is **unchanged** (no reorder): `parseAssertedAt` ->
  `assertTenantUsable` -> `mapInputToDocument` -> `computeCodeAnalysis` -> layer-config resolve ->
  **dedup decision** -> build/write. The decision runs only with the switch `shadow`, the store wired and
  `document.format !== "code"` (D18; a code document counts `decision = ineligible_code` and takes
  the full path). `shadow` never returns early (D12). Inside the first try/catch (D3): compute the fingerprint, `getDedupState(incoming,
  DEDUP_STATE_TIMEOUT_MS)` with `incoming` built per A4, `decideDedup`.
  1. `unchanged` counts `shadow_would_skip` (plus the byte counter, D12) and continues to step 2.
  2. the existing path; after the entity extraction and **before** `writeDocument`, attach
     `ingestFingerprint` iff `stampBlockReason(...) === null` (A5), else leave unset, inside a second
     try/catch whose failure counts `stamp = error` (D3). With Layer 4 off the extraction is the empty
     literal, so (c) is trivially true.
- `ReindexDocument` unchanged (D7). Switch off => no lookup, no fingerprint (column stays NULL).

**Tests:** Unit (~15, ports faked; "skip" below reads `shadow_would_skip`, the real early return is tested in 4b): would-skip only when stamp and `rowMatches` both hold; each changed input
(content, title, URL, metadata, `assertedAt`, format, context defaults, layer config, embedder model,
chunker id, build id, salt) is a write; **the `incoming` object passed to
`getDedupState` deep-equals the `write.document.metadata`/`title`/`sourceUrl` passed to
`writeDocument` for the same delivery, and its metadata contains the
`__knowhowIndexingReindexDefaults` blob (A4: never raw connector metadata)**; a `code` document is
never looked up and always written; a throwing `stampBlockReason` counts `stamp = error` and writes with a NULL stamp, not `error_open`; the byte counter adds `document.content` UTF-8 length; NULL stamp writes; stored-row mismatch with a matching stamp
writes; zero-chunk (`chunkCount = 0`) stamped document is written (`write_no_chunks`); shadow never skips
and counts `shadow_would_skip`; degradation (Layer 1/2/a Layer-4 chunk) is not stamped
and a recovered re-delivery stamps; a `supersedesRef` document is not stamped while an otherwise
identical ref-less one is skipped; graph-needed not stamped; Layer 4 off + Layer 2 on + no refs is
stamped; exactly one outcome per delivery; **a recording client shows `getDedupState` runs `set_config('statement_timeout', <clamped
value>, true)` first as a bound parameter, an out-of-range/non-integer `timeoutMs` falling back to the
default; lookup error, timeout, and an unusable-tenant throw from
the store each fail open (the write proceeds, `error_open` counted, nothing thrown out of
`execute`)**; an unusable tenant still throws from `assertTenantUsable` before any lookup; switch off
changes nothing. Integration (2 cases, real Postgres, dedicated test DB, rule 7/10; the former case (3), the real-DB 57014 statement-timeout test, is **deferred** (round 18: a saturated pool delays the write identically, D14; the recording-client unit case covers the bound-parameter wiring), and the helper may be inlined): **(1) the end-to-end `rowMatches` proof, owned by this phase because shadow's verdict depends on exactly this equality: a document ingested through the real
`IndexDocument` + `PgDocumentStore` (switch `shadow`, fake `Embedder`/`Enricher` at their ports) and then re-delivered unchanged
counts `shadow_would_skip` (the persisted `metadata` incl. the `__knowhowIndexingReindexDefaults` blob compares
equal in Postgres) and is still fully written (new chunk ids, `updated_at` advanced, D19)**, so the counter cannot
be structurally zero; (2) a raw `UPDATE documents SET content = ...` on a stamped row then a re-delivery of the
original content counts `write_stored_row_mismatch`, is not would-skip, and derived rows are rebuilt; (3, deferred, kept for reference) **one
real-DB statement-timeout case** (own file; `vitest.integration.config.ts` has `fileParallelism: false`, verified, and
`assert-safe-test-postgres` guards the DB; Phase 4 confirms the file matches the integration include glob):
the exported `applyStatementTimeout(client, ms)` helper that `getDedupState` uses runs with `ms = 200`, then
`SELECT pg_sleep(2)` on the same tenant-scoped client rejects with SQLSTATE `57014` (code only, no elapsed-time
bound, rules 5/6; the case tests the helper, not `getDedupState`, so wiring is covered only by the recording-client unit case and this is not a full adapter-honors-port test) and afterwards the pool's `waitingCount` is 0 and `idleCount === totalCount`.
`withTenantScopedConnection` opens `BEGIN` then `SET LOCAL app.tenant_id` before `fn` (verified), so the
transaction-local `set_config(..., true)` inside `getDedupState` is scoped to that transaction; that
`getDedupState` calls the helper with the clamped value is the unit case, so no pool wrapper rewrites SQL
text. The real skip assertions (no `chunks` write, ids and `updated_at` unchanged) are Phase 4b's, where a skip exists.

**Observability (one decision counter, exclusive, plus one histogram):** every delivery that reaches the dedup block (A3: emitted once, in a `finally` after the stamp step, also when
`writeDocument` throws)
increments exactly one `indexing_dedup_total{decision, stamp, source}`: `decision` in
`unchanged_skip | write_no_state | write_fingerprint_null | write_fingerprint_changed |
write_stored_row_mismatch | write_no_chunks | shadow_would_skip | ineligible_code | error_open` (`unchanged_skip` joins in Phase 4b); `error_class` in `timeout | other` (only on `error_open`); `stamp` in `stamped | degraded |
supersession_pending | graph_pending | error | none` (`none` for skip/error_open/ineligible; `error` = the stamp step itself failed, D3); `source` is
`documents.source` bucketed to the closed set `confluence | github | slack | code | webhook | other`
(verified closed, Grounding; never tenant or document id). `indexing_dedup_lookup_seconds` observes
`getDedupState` including pool wait (D14). The sum over `decision` is the "all deliveries"
denominator. Concurrent same-key first deliveries can both read `no_state` and both enrich+embed
(double cost, not a correctness issue, D17; no advisory lock), so `write_no_state` bursts at first
ingest are expected, as is a whole first sweep of `write_no_state`/`write_fingerprint_null` after
enabling on an existing corpus, and another full sweep after a salt bump: neither is read as a
regression or as `stamp=degraded`. Alerts (documented in `hosting.md`; **initial values, no empirical basis**):
`error_open` > 5% of deliveries over 15 minutes; `stamp = degraded` > 50% of writes for 1 hour.
**Tuning:** the dogfood operator (the owner) reviews both thresholds after 14 days of dogfood counters
or 10k eligible deliveries, whichever is later, and records the values in `hosting.md`; until then
they page nobody (dashboard warnings only) so they cannot ossify; the dashboard warning is what the Phase 5 "pre-enable requirement" refers to. Success is measured per source
against all deliveries: `unchanged_skip` per source (4b) tracks its shadow `shadow_would_skip` share, read on the content-byte counter as well as by count (D12); `code` and webhook
at 0 ("no saving there", not a fault); an aggregate below the bar keeps the switch off (O4). Info logs carry
ids only, never content, hashes, the salt or the fingerprint.

**Rollback:** unset `INDEXING_SKIP_UNCHANGED`; nothing then reads the stamp. After reverting to a
pre-Phase-3 binary (which can rewrite rows without touching the stamp) **set a new
`INDEXING_DEDUP_SALT` before re-enabling**: every stored stamp then mismatches the new fingerprint, so
every document takes one full write regardless of what the old binary did or which env settings
changed. This is sufficient on its own (a stamp is only ever written by a binary computing the
current fingerprint), so no fleet-wide `UPDATE` tool is built. The same step is the recommended way to
enable on a mixed fleet (D11 residual window).

**Acceptance (Phase 4):** shadow on dogfood for at least two sweeps reports, per source, the count,
content-byte share of `shadow_would_skip`, plus the `graph_pending`/`degraded` shares, **and the per-source
share of every non-skip `decision` (D12 validity rule: `write_stored_row_mismatch` above 5% is a defect to fix
before a verdict, never a no-go input; the recorded verdict lists these shares so a 0% skip read cannot be
mistaken for data);** all
documents are written exactly as today (rows identical apart from `ingest_fingerprint`, `updated_at`
advancing); the owner records the verdict in `hosting.md` (go builds Phase 4b; no-go stops here).

## Phase 4b: Enforce (early return), only after a recorded go verdict

**Needs:** Phase 4 verdict = go, the Hard gate command, the Phase 2 D19 audit signed by the owner,
all replicas on Phase 3/4, and a non-empty image-derived build id (D16).

- `indexing.config.ts` accepts the literal `"true"`; with an empty build id (no `build-id` file) startup fails (D16).
- In `IndexDocument.execute`, when the decision is `unchanged` and mode is `true`: return
  `{documentId, chunksIndexed: chunkCount}` (the connector runtime does not read it; verified) with no
  enrich, embed or write; counts `unchanged_skip` plus the byte counter. `shadow` is unchanged.
- **Tests:** Unit (~5): skip only when stamp and `rowMatches` both hold, any changed input writes
  (each changed input from Phase 4's matrix, asserting a write result and no `unchanged_skip`), a skip returns the stored `chunkCount`, `true`
  with empty build id is a config error, **a connector-runtime-level case with a skip-returning
  `IndexDocument` fake shows the id is still in `qualifiedSourceIdsUpserted` (D21)**. Integration (2, real
  Postgres): the real-`IndexDocument` redelivery with `true` returns the stored `chunkCount` and is skipped
  (no `chunks` write; chunk ids and `updated_at` unchanged; the state Phase 4 case (1) already showed
  equal); a raw `UPDATE documents SET content = ...` then redelivery of the original is not skipped and
  derived rows are rebuilt. **`CHANGELOG.md` gains the `updated_at` meaning-change entry here (D19), not in
  Phase 5**, since this phase is the user-visible contract change. The statement-timeout cases stay in Phase 4's list (they test the Phase 3 helper).
- **Rollback:** set back to `shadow`/unset; a stale stamp after an old-binary revert is handled by a
  salt bump (Phase 4 Rollback).
- **Acceptance:** sweeps of unchanged, complete non-`code` documents stop re-enriching and
  re-embedding; any real change, degraded ingest, ref-carrying or graph-needing document is re-indexed
  at the next delivery as today; `code` documents behave exactly as today; per-source `unchanged_skip`
  share is reported on dogfood against the D12 bar.

## Phase 5: Doc closure

- **Hard gate command first** (Phase-2/5 explicit, as for 3/4/4b).
- `docs/roadmap.md`: gap row 7 updated with shipped state, the verdict and numbers. **Executed only
  with the owner's explicit approval**; until then recorded in the PR note.
- `docs/ops/hosting.md` "Ingest dedup" note (next free decision number, re-checked after WS6): the
  switch; enable only after every replica runs Phase 3; counters, alerts (initial values) and expected
  steady state; D6 and the **the build id is baked into the image (D16, nothing to set); the release checklist line is only: an env-only or out-of-bundle dependency change (chat model, a grammar/dependency bump) requires an `INDEXING_DEDUP_SALT` bump; the kill step (unset `INDEXING_SKIP_UNCHANGED`, restart; D14) and the 0020 re-run note**; the salt procedure; the D7 double-work after a bulk
  reindex (cross-referenced from the WS1 procedure); the D14 latency bound, `indexing_dedup_lookup_seconds` and the `error_open` dashboard warning (satisfying the "alert" pre-enable requirement: both thresholds are dashboard-only until tuned, Phase 4; the pre-enable requirement is that the panel exists and reads sane in shadow, not that anything pages); the shadow-then-enforce enable procedure (D12), the one-full-sweep cost on first enable
  and after any salt bump, and the `updated_at` meaning change (D19); the alert-tuning owner/date (Phase 4); webhook and `code` never skip (D18); the D12
  shadow readout and the recorded verdict; **the named dashboard panels (below)**; the post-revert reset (salt bump, Phase 4 Rollback); the 0020 lock note (below); the byte-counter panel (avoided-work share, D12).
- **Dashboard artifact (no dashboard-as-code exists in the repo; panel queries are recorded in
  `hosting.md` for the operator's Grafana):** (1) skip share per source,
  `sum by (source)(rate(indexing_dedup_total{decision="unchanged_skip"}[1h])) / sum by
  (source)(rate(indexing_dedup_total[1h]))`; (2) shadow share, same with `shadow_would_skip`; (3)
  non-skip reason breakdown per source, `sum by (source, decision)(rate(indexing_dedup_total[1h]))` (the
  D12 validity read; `write_stored_row_mismatch` is the defect signal); (4) `error_open` share (alert
  input); (5) `stamp="degraded"` share of writes (alert input); (6) `graph_pending` share (C9 evidence);
  (7) avoided-work share, `sum by (source)(rate(indexing_dedup_content_bytes_total{decision="shadow_would_skip"}[1h])) / sum by (source)(rate(indexing_dedup_content_bytes_total[1h]))`; (8) `histogram_quantile(0.95, sum by (le)(rate(
  indexing_dedup_lookup_seconds_bucket[5m])))`. Metric names are the exported names, re-checked in
  the PR.
- Status lines of Phase 2; `documentation_index.md`; `CHANGELOG.md` (both re-read after WS6 lands). **Tests:** consistency review and
  markdownlint. **Acceptance:** shipped state and defaults match the verdict.

## Requirement -> test traceability

| Requirement | Test | Level | Phase |
|---|---|---|---|
| Gate reads the real skip rate with the shipped predicate (shadow = enforce decision, never skips) | shadow unit cases (counts `shadow_would_skip`, always writes) | Unit | 4 |
| Stamped row with lost chunks self-heals | `chunkCount = 0` -> `write_no_chunks` case | Unit | 3, 4 |
| `updated_at` meaning change is audited and recorded | audit list incl. `knowhow_fetch`/documents resource; spec-mcp-server amendment | Review | 2, 3 |
| Timeout is a bound parameter; metric label set is closed | `set_config` bind case; unknown source -> `other` case | Unit | 3 |
| Hash/encoding edge cases behave as observed (surrogate -> U+FFFD, NUL -> error_open) | emoji/NFC-NFD/surrogate/NUL `rowMatches` case | Integration | 3 |
| Compared metadata is the persisted object (blob included) | `incoming` == `write.document` unit case + real-`IndexDocument` redelivery counts `shadow_would_skip` (integration case 1) | Unit + Integration | 4 |
| Real skip returns stored count, writes nothing, leaves ids/`updated_at` | real-`IndexDocument` redelivery with `true` | Integration | 4b |
| Gate readout is valid: a never-matching `rowMatches` is detected | non-skip reason shares in verdict; `write_stored_row_mismatch` > 5% blocks verdict | Review + Integration | 4 |
| Connector row-field stability | mapper determinism tests | Unit | 3 |
| Fingerprint covers every derived-row input incl. layer config, version, salt | per-field tests + whole-layer-config test | Unit | 3 |
| Row equality is jsonb-stable and done in SQL | `rowMatches` integration | Integration | 3 |
| Every `writeDocument` caller omission clears the stamp | updated upsert-param test + NULL-write case | Unit + Integration | 3 |
| Concurrent writers cannot leave a mismatched stamp (D17) | two-writer integration case | Integration | 3 |
| `code` never skipped (cross-file resolution stays correct) | code-document-always-written case | Unit | 4 |
| Lookup sets a bounded server-side timeout | recording-client `set_config` case | Unit | 4 |
| Cancelled query releases its connection | deferred (round 18); recording-client case only | n/a | - |
| Shadow never changes `updated_at` semantics (D19) | shadow redelivery case | Integration | 4 |
| A bundled-code change cannot cause a stale skip (D16); out-of-bundle change is a documented salt step | build-id function + build-id-changes-fingerprint cases; empty id refuses enforce | Unit | 3, 4b |
| Stamp-step failure is counted, not silent (D3) | `stamp = error` case | Unit | 4 |
| Skipped live document is not swept as deleted (D21) | runtime-level case, skip-returning `IndexDocument` fake | Unit | 4b |
| Skipping never blocks ingest (incl. unusable tenant) | error/timeout/tenant fail-open cases | Unit | 4 |
| Shared `updated_at` semantics change is safe for internal consumers | audit (code unaffected, D18) | Review | 3 |
| Degraded / ref / graph never stamped | per-reason cases | Unit | 4 |
| Stale stamp from a non-maintaining binary cannot cause a wrong would-skip/skip | mismatch unit + raw-UPDATE integration (`write_stored_row_mismatch`); real skip variant in 4b | Unit + Integration | 4, 4b |
| Unchanged re-delivery is would-skip (shadow) / skipped (enforce); any real change is not | decision matrix (`shadow_would_skip`); early-return matrix | Unit | 4, 4b |
| Switch off, and switch on for first ingest => derived rows identical to today | existing suite + corpus parity (both) | Unit + Integration | 3 |

## Security review

New surfaces: one nullable sha256 column and a short-circuit that can *skip* an ingest. No endpoint
or credential; no caller input beyond existing ingest paths.

- **Cross-tenant:** every read/write is tenant-parameterized under `FORCE ROW LEVEL SECURITY`; the
  comparison is against the same row only.
- **Skipping hides nothing:** a skip happens only when the stored row's content/title/URL/metadata
  equal the incoming ones (compared by Postgres) and the stamp (covering sensitivity, scopes and every
  pipeline input) equals the incoming fingerprint.
- **Cross-file resolution safety:** `code` documents never skip (D18), so their `updated_at` bumps
  as today and dependents are re-resolved as today.
- **Stale-skip safety:** the column is written NULL by every new-code write and set only on a complete
  ingest (D4), atomically with the content (D17); a non-maintaining binary is caught by the row check
  (D11), residual window stated.
- **Data over the wire / DoS:** the lookup returns four scalars, not stored content or metadata; the
  incoming `content`/`metadata` are already bounded by existing ingest limits and are hashed/compared
  once (sha256 + one SQL comparison), with no recursive JS canonicalization, so a crafted webhook
  payload adds no attacker-amplifiable CPU beyond ingest itself and can at worst force
  `stored_row_mismatch` (a normal full write).
- **No tenant-data copy:** the gate uses in-process counters on the running stack; no backup is
  restored and no document text is sent anywhere new (the earlier scratch-restore sizing was removed).
- **Logging:** ids and counts only; the salt and fingerprint are never logged.
- **Existing exposure unchanged:** `doc:<uuid>` fetch has no sensitivity filter (roadmap doc debt).

## Compatibility & rollout

- **Contracts changed:** `DocumentWrite` gains an optional field; a new narrow `IngestDedupStore`
  port; `documents` gains one nullable column (additive). `DocumentStore`'s method set,
  `IndexDocumentResult`, `DocumentIngest`, `IndexQuery`, `search/`, `mcp-server/` and the connector SPI
  are unchanged in shape; **the wire value of `updated_at` on `knowhow_fetch` and
  `knowhow://documents` changes meaning (D19).** On a skip `chunksIndexed` is the stored count (not consumed by the runtime; verified).
- **Gated:** the switch defaults off; the only unconditional change is a NULL column written, which
  changes the production upsert SQL text (8th bind parameter) and takes a `lock_timeout`-bounded
  `ACCESS EXCLUSIVE` once at migration; derived rows are identical.
- **Mixed fleet:** an off or older replica leaves NULL or a stale stamp; the on replica re-verifies the
  row (D11). Enable only after all replicas run Phase 3.
- **Rollout:** deploy Phase 3 inert; `shadow` on dogfood, read counters (byte-weighted), then build Phase 4b and set `true`; the first sweep
  after enabling and after any salt bump is a full sweep.
- **Cost:** removes LLM/embedding spend for unchanged re-deliveries; adds one primary-key-probe read
  per delivery when on; no extra write round-trip. No new LLM calls, no background job.
- **UX / design system:** no new surface. One observable change: the MCP `updated_at` (`knowhow_fetch`, `knowhow://documents`) for non-`code`
  documents now means "last changed" rather than "last delivered" (D19; noted in the PR, `hosting.md`
  and `spec-mcp-server.md`). Wiki freshness is unaffected: verified 2026-10-15 that wiki's `updatedAt` is
  `page.updatedAt` from its own `wiki_page` table (`get-page.ts`, `wiki/domain/dtos.ts`) and its
  `GetRefQueryPort` wrapper (`wiki/app/ports.ts`) does not surface a document `updated_at`; Phase 2's
  re-grep covers those ports and the documents listing, and a hit reopens this line and D19.

## Deferred follow-up (new plans, each separately reviewed)

Cross-source alias and near-duplicate dedup live only in `plan-workstream-7b-alias-dedup-draft.md`
(archived, not executable; nothing in this plan depends on it). Follow-ups this plan's decisions point at:

- **C9 (post-commit stamp, lifts D4(c)):** a guarded `UPDATE documents SET ingest_fingerprint = $fp
  WHERE <identity> AND ingest_fingerprint IS NULL AND <stored row still equals the written row>` after
  `graphStore.upsertEntities` succeeds; its own review; the lever if shadow counters show `graph_pending` dominating
  (D4, D12). The per-deploy re-validation sweep (D16) is the cost to watch; avoiding it would be its own
  plan (probe-based id), only if shadow shows it dominates.
- **C11 (circuit breaker):** a per-process consecutive-error breaker with an injectable clock around the
  lookup, only if the `error_open` counter shows sustained DB degradation costs real latency (D14).

## Appendix A: review-round log

Rounds 1-8 re-scoped cross-source aliasing to same-key exact-hash skip (D8); 9-16 removed mechanism
(`code` excluded, sizing tool replaced by shadow mode, enforce split into Phase 4b). Round 18: final-review nits (chunk counter cut, 57014 integration case deferred, `error_class` label, wiki/updated_at reconciled, spec-self-hosted amendment, gate at phase start only, 0020 re-confirmed at Phase 3 start, deploy-cadence net skip rate). Round 17: build id is
image-derived with stated residual risks (D16); shadow readout validity rule and phase-correct test
ownership (D12, Phase 4/4b); gate scoped to tracked changes plus untracked source dirs; single counter
emission point (A3); metrics and migration-runner claims verified; `INDEXING_BUILD_ID` env var, C10 and
the 7b cross-references removed.
