# Plan: Skip unchanged documents at ingest, including code

**Status: Proposed (2026-12-16).** No PRD. Sequences the owner's request ("skip the LLM calls for
unchanged code files, keep cross-file links correct") on top of `spec-indexing.md` "Ingest dedup"
(plan-workstream-7: shadow mode built, enforce unbuilt). Follows `architecture.md` (rules 3, 9-12:
domain-owned ports, one table owner, plain data, safe retries) and `rule-testing.md` (unit-heavy;
integration against a dedicated test Postgres).

## Problem (verified 2026-12-16)

A container with no `last_sweep_at` is sweep-due at once (`run-due-syncs.ts:334`), so the first sync
is followed by a second full pass, then one every 24h. `IndexDocument` rewrites and re-enriches every
delivery. On the dogfood VM one pass over 2,871 documents takes about 12 hours. The existing switch
cannot fix it: `code` is excluded (D18), and `stampBlockReason` refuses to stamp any document with
graph entities (D4(c)), which includes AST-parsed code.

## Scope

**In scope:** `INDEXING_SKIP_UNCHANGED=true` for every format, including `code`.
**Out of scope:** making the first sync count as a sweep (after this, that second pass costs no LLM
calls); persisting sweep progress across restarts; pruning stale graph links; changing
`sweep_interval`.

## Decisions (made by the owner, 2026-12-16)

1. Build enforce mode now, for code too. This replaces the D12 go/no-go gate.
2. A deploy does **not** re-process documents. The image build id leaves the fingerprint (replaces
   D16). Re-processing happens when content, title/metadata, context defaults, indexing policy,
   chunker settings, embedding model or `INDEXING_DEDUP_SALT` change.

## Assumptions this plan makes (flagged, pending validation)

- **Touch, not ignore** (replaces D18): a skipped document still gets `updated_at = now()`, so
  `ResolveCrossFileEdges` (which selects by `updated_at`) and "changed since" reads behave exactly as
  today. Only LLM, embedding and row-rewrite work is removed.
- **Stamp after the graph write** (replaces D4(c)): a document that needs a graph write is written
  unstamped, then stamped once `upsertEntities` succeeds.
- A skip does not repair graph rows lost out of band. A salt bump does (`ReindexDocument` also
  would, but has no runtime caller today).

## Phase 1: Make stamps correct for every document (shadow mode, nothing skipped)

**Why first:** enforce is only as safe as the stamps it trusts, and this is observable without
changing what gets written.

- `indexing/domain/dedup.ts`: drop `buildId` from `FingerprintInputs` and the hash. Once a grep
  confirms dedup is the only reader, delete `apps/server/src/config/build-id.ts` and its test,
  `tools/write-build-id.mjs` and its test, the Dockerfile step, and the wiring and comment in
  `main.ts`; update `spec-self-hosted.md` and the CHANGELOG.
- **A parse timeout is never stamped.** `parseFile` returns `null` for a timeout and for permanent
  failures alike, so treat `codeAnalysis === null && durationMs >= ` the ingest timeout as
  `degraded`. Without this, one slow parse would leave a file with no entities or cross-file edges
  for good. Permanent failures (size, node count, syntax error) are still stamped.
- `index-document.ts`: remove the `ineligible_code` branch (and label in `dtos.ts`).
- `DocumentStore.writeDocument` also returns `rowVersion` (`xmin::text`); `IndexDocument` strips it
  from its public result.
- `IngestDedupStore` gains `confirmIngest(tenantId, documentId, rowVersion, fingerprint,
  timeoutMs)`: `UPDATE documents SET ingest_fingerprint = $ WHERE id = $ AND xmin::text = $`,
  tenant-scoped, implemented in `PgDocumentStore` reusing `applyStatementTimeout`. A concurrent
  writer changes `xmin`, so a stamp never lands on content it does not describe.
- `IndexDocument`: when `stampBlockReason` returns `graph_pending`, call `confirmIngest` after
  `graphStore.upsertEntities` resolves. A failed confirm is logged and leaves the stamp NULL. Other
  block reasons (`degraded`, `supersession_pending`, `policy_unresolved`) are unchanged.

**Tests:** unit (`dedup.test.ts`, `index-document.test.ts` with fake ports): code is looked up and
stamped; graph failure leaves no stamp; degraded stays unstamped; same content gives the same
fingerprint with no build id; a parse that hit the
timeout is unstamped while a syntax error is stamped; a policy change between write and confirm
leaves no stamp. Integration (extend `pg-shadow-dedup.integration.test.ts`): a code
document with entities is `shadow_would_skip` on redelivery; `confirmIngest` with an old
`rowVersion` changes nothing; it cannot touch another tenant's row.
**Observability & rollback:** existing `indexing_dedup_total{decision,stamp,source}`; a confirmed
stamp counts `stamped`, a failed one `error`. Rollback: unset the variable.
**Acceptance:** in shadow mode, a second delivery of an unchanged TypeScript file with entities
counts `shadow_would_skip`.

## Phase 2: Enforce

**Why second:** depends on Phase 1's stamps.

- `indexing.config.ts`: accept the literal `"true"` (mode `off | shadow | enforce`);
  `buildDedupDeps` passes the mode. Compose already passes the variable.
- `IngestDedupStore.touchUnchanged(tenantId, documentId, fingerprint, timeoutMs): boolean`:
  `UPDATE documents SET updated_at = now() WHERE id = $ AND ingest_fingerprint = $`, tenant-scoped.
  The fingerprint condition stops a skip from dropping a delivery when another writer changed the
  row between the lookup and the touch.
- `index-document.ts`: in enforce mode, on `unchanged`, touch and return `{ documentId,
  chunksIndexed: <stored count> }` with decision `unchanged_skip`. No chunking, enrichment,
  embedding, document write or graph write. If the touch returns false (row changed or deleted
  meanwhile) or throws, fall through to the full write, counted as `write_touch_missed` rather than
  `unchanged_skip`.

**Tests:** unit: enforce skips with zero enricher and embedder calls; changed content, changed
policy, changed salt and NULL stamp each write; touch false or throwing writes and counts
`write_touch_missed`; shadow still writes.
Integration: (a) redelivery leaves chunk ids unchanged and advances `updated_at`; (b) file A imports
B, B changes, A is redelivered and skipped, and `ResolveCrossFileEdges` re-resolves A's edge. No new
E2E: the public entry point and its result shape are unchanged.
**Observability & rollback:** `unchanged_skip` in the same counter, plus its content bytes (avoided
work). Rollback: unset the variable and restart; every delivery writes again. No schema change.
**Acceptance:** a second sweep over an unchanged repository makes zero LLM calls and zero embedding
calls.

## Phase 3: Docs and dogfood rollout

- Amend `spec-indexing.md` "Ingest dedup" (D4(c), D12, D16, D18, config table), `hosting.md` item 11
  and its decisions table, and `spec-mcp-server.md`'s notes that say `code` is never skipped.
- Set `INDEXING_SKIP_UNCHANGED=true` in Doppler `knowhow/prd`, deploy, set
  `CONNECTORS_CODE_ENABLED=true`.
- The first pass re-processes everything once to write stamps (about 12 hours, full LLM cost). The
  next sweep, 24h later, is the check.

**Tests:** N/A, docs and configuration. The check is the acceptance below.
**Observability & rollback:** count `llm` usage rows during the second sweep. Rollback as Phase 2.
**Acceptance:** `last_sweep_at` is set twice; during the second sweep no indexing LLM calls are made
for unchanged files (failed or supersession-carrying documents may still write).

## Security review

No new endpoint, credential or user input. The two new writes are tenant-scoped under the existing
RLS connection and take only server-generated ids. A repository author can force work (change a
file) but not force a skip of changed content, since the fingerprint covers the raw content hash.
Policy changes still apply: the effective policy is in the fingerprint, so turning LLM enrichment on
or off rewrites on the next delivery. Worst case is stale enrichment after a prompt or chunker code
change, or a parser or grammar upgrade, fixed by a salt bump (`hosting.md` says so).

Two accepted limits. Unchanged documents no longer re-assert graph links they share with other
documents, so one changed document's lower-sensitivity or expired assertion can stay on a shared
link where today a later sweep might restore it. And `confirmIngest` guards only the `documents`
row: two concurrent deliveries of one document can interleave their graph writes and leave the
newer stamp with the older link context. Both need a salt bump to repair.

## Compatibility & rollout

- No migration: `ingest_fingerprint` exists. No stored stamps exist on dogfood, so dropping the build
  id invalidates nothing there; elsewhere it costs one full write per document.
- `DocumentStore.writeDocument`'s return type widens; update `PgDocumentStore` and fakes. The public
  `IndexDocumentResult` is unchanged.
- Default stays off. Mixed versions are safe: an older binary writes NULL or a different stamp, which
  only causes a full write.
- A slow or failing lookup, touch or confirm fails open to today's behaviour, bounded by the 2000 ms
  statement timeout.
