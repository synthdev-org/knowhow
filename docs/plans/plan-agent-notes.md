# Plan: Agent notes (team-shared curated notes pushed by agents)

**Status (2026-12-23): Phases 0-5 built and verified at unit/integration/E2E tier (see "Phase 5 build record" at the end of Phase 5); flag default off; the owner-run steps (enable on dogfood, 5,000-note benchmark, two-week review) are open.** Sequences
`docs/specs/spec-agent-notes.md` (revision 3; every open-question default accepted by the owner
2026-12-23) into six phases (0-5; review pass 1 folded the old Phase 6 into Phase 5). A plan decides nothing: every behaviour below is decided by that
spec, by `docs/rules/architecture.md` or by the owner. Small sequencing calls are listed under
"Assumptions". Built against `docs/rules/architecture.md` (rules 5, 6, 9-14: new capability is a
new module, one data owner per table, plain DTOs across ports, idempotent retry-safe calls) and
`docs/rules/rule-testing.md` (pyramid: unit majority, few integration on the isolated test DB,
fewest E2E). Format follows `docs/plans/plan-projects-phase8.md`.

## Assumptions (verified by reading code on 2026-12-23, by an Explore pass; file:line from it)

| # | Fact | Consequence for this plan |
|---|---|---|
| A1 | `IngestPushEvent` hard-codes `WEBHOOK_PUSH_SOURCE = "webhook"` (`connectors/runtime/src/app/ingest-push-event.ts:39`) | New sibling `IngestSourcedPushEvent` (spec D1) |
| A2 | `PushInboxRow` has no scopes field; latest runtime migration is `0010`, so the next is `0011_*.sql` | Phase 1 adds the `scopes` column |
| A3 | Drain interval is `CONNECTORS_RUNTIME_SCHEDULER_TICK_INTERVAL_MS`, default 60 000 ms, started unconditionally (`main.ts` ~2298) | R22 target is "searchable within 2 minutes at p95"; the CLI states "within about 2 minutes" |
| A4 | A delivered inbox row is deleted at once (`deliverOne` then `pushInboxStore.delete`); **parked rows are never purged** by any code | R20c's delivered-payload clearing already holds; Phase 1 adds a parked-row purge for `agent-notes` (at most 7 days) |
| A5 | **`W_scope` (`search/src/domain/ranking-policy.ts` `scopeWeight`) matches only `project:`, `group:` and `global`.** A `repo:foo` tag never matches and falls to the "different project" weight 0.25 | **Decided by the owner 2026-12-23 (Q1, option a): a new scope kind `note:<slug>`** (`note:_` for no repo), single entry, never `global` or `project:`. Phase 0 amends spec D3, R3, R12; Phase 4 adds the `note:` kind to `scopeWeight` and splits caller `note:` scopes off before the existing logic so `--repo` does not demote project documents |
| A6 | `knowhow-axi search` sends only `{query}`; there is no `query_context` mapping (`search-command.ts:115`) | Phase 5 adds `--repo` flag parsing and the wire mapping; Phase 0 confirms `knowhow_search` accepts `query_context.scopes` |
| A7 | No `count`/`exists`/keyset `list` by `(tenant, source)` exists in `indexing/`; `DocumentSummaryReader` takes ids only; `listDocumentRefs` is an unbounded full list | New `DocumentCatalog` read port (spec D7) in `indexing/` (next migration index is `0026`, only if an index is needed) |
| A8 | `last_used_at` exists on `identity.webhook_token` but is never written; the OAuth resolver's fire-and-forget pattern is `oauth-resolver.ts` ~L93 | The new resolver writes it best-effort (R9b), with a test |
| A9 | `search/` has no per-document-source counter; `main.ts:2865` has `search_result_source_type_total` (chunk/proposition/…, not document source) | R28 adds a new counter with a bounded `source` label |
| A10 | `RemoveMember` sets status `suspended`; there is no hard delete; sessions are revoked after | Revoke-all-keys runs before the status change (R9a) |
| A11 | Webhook rate limiter `TokenBucketRateLimiter` (`connectors/webhook/src/adapters/http/rate-limiter.ts`) is the shape to copy, never import | Phase 3 copies it |
| A12 | Scaffold for a small module: `packages/projects/` (package.json, tsconfig, barrel); graph in `tools/module-graph.json`; lint in `tools/boundary-lint-rules.cjs`; migration order from `apps/server/src/bootstrap/migration-order.ts` | Phase 3 follows it |
| A13 | The admin has an API-keys screen only; no webhook-token screen | The Agent keys screen (Phase 2) is built new, modelled on `ApiKeysScreen.tsx` |
| A14 | `DeliverPushEvents.execute()` drains every pending `(tenant, container)` sequentially in one loop across all tenants and sources (`deliver-push-events.ts` ~L140-155) (review pass 1) | A notes burst or slow embedder could delay every tenant's webhook delivery and break R22. Phase 1 adds a per-container row cap per tick for `agent-notes` |
| A15 | `makeResolveWebhookContextDefaults` throws for a `containerRef` with no `webhook_container` row | The reserved-ref branch must land in the same phase as the first end-to-end ingest test (moved to Phase 3) |
| A16 | `RemoveMember` runs `updateStatus` first (the last-admin check is atomic inside it), then revokes sessions (`remove-member.ts`) | Revoke-all-keys goes after `updateStatus`, with a re-check in `IssueAgentKey` (amends spec R9a, Phase 0) |
| A17 | Source lists that must stay in sync: `DEDUP_KNOWN_SOURCES` (`indexing/dedup.ts:55`), `INDEXING_POLICY_SOURCES` (`accounts/app/indexing-policy.ts:16`), admin `IndexingPolicyPanel` `SOURCES`, `DedupSourceLabel` (`dtos.ts:827`) | Decision: `agent-notes` is deliberately left out of the policy lists (it falls in the dedup `other` bucket; the policy API rejects it, as wanted). A guard test pins this |
| A19 | Ref keyword search for `agent-notes:<uuid>/<key>` is **unverified** (code reading only: `websearch_to_tsquery('english')`, `pg-index-query.ts:585`) | Phase 1 deliverable: an integration test seeding a chunk and ref-searching it; R26's title/`disputes` fallback applies if it fails |
| A18 | A secret-shape detector already exists: `conventions/src/domain/rules/secret-shapes.ts` (`secretShaped`, `SHAPES`) and `redaction.ts` (`KNOWN_SECRET_PATTERNS`) (review pass 1) | `agent-notes` cannot import `conventions`. Extract the shape list to a shared leaf `packages/secret-shapes` (non-module carve-out, like `crypto/`), add pattern names, and have both consume it (Phase 1). Flagged S4 |

Flagged sequencing calls (the implementer may revisit, none changes architecture):
- S1. Phases 1 and 2 are independent and can run in parallel; Phase 3 needs both.
- S2. Everything ships behind `AGENT_NOTES_ENABLED` (default off), so each phase merges to main safely and is inert until Phase 6.
- S3. The module's package name is `@knowhow/agent-notes`, graph key `agent-notes`, as the spec says.
- S4. The shared secret-shape list is extracted rather than copied (A18). A new non-module
  package needs an architecture-doc carve-out note; if the owner prefers a documented copy,
  Phase 1 shrinks and Phase 3 copies the list with a drift test.
- S5. The token-bucket limiter is copied a fourth time (`webhook`, `wiki`, `accounts` already
  have drifting copies). Deliberate debt, named in the code header; extraction is a separate
  cleanup, not part of this plan.
- S7. The two `note:` weights (`noteSameRepo`, `noteOther`) are an implementer's tuning call
  within the owner's constraint (below global and exact-project); the spec does not fix numbers.
- S6. Phase 6 of the first draft is folded into Phase 5 (review pass 1, proportionality); the
  amendments stay in a standalone Phase 0 because the spec forbids building before they land.

## Review findings the plan overrules (owner decisions already made)

Review pass 1's scope reviewer called disputes, code anchors, the CLI similar-note check, the
display-name snapshot, the two-key limit, the two caps and the usage counter "not asked for".
They are kept: the owner asked for the gaps against current systems to be filled (spec
revision 3), and accepted every default (OQ1-OQ15) on 2026-12-23. The owner may still cut any
of them; each is a separable deliverable (R25, R26, R27, D14, D13, R19, R28).

## Scope

**In scope:** everything in the spec's R1-R28 and D1-D18 for v1: the new module, `agent_note_key`
credential and management plane, runtime and indexing seams, result marking, search metric, the
`knowhow-axi` commands, docs, and the Phase 0 amendments.

**Out of scope (tracked in the spec's Phase 5 "Optional, later", not here):** MCP write tool
(OQ15); automatic stale-note detection against code (`CheckNoteAnchors`); hard expiry (OQ4);
admin removal of another person's note (OQ12); a `supersedes` shorthand; a notes admin screen
for parked notes (OQ8); repo-restricted or read-only keys (raised by the owner 2026-12-23,
not decided; would extend the credential and needs a spec change first).

## Requirements traceability

Each phase cites spec ids. The authoritative table (requirement id to test file and test name) is
kept in the Phase 3 build record, as the spec's acceptance for Phase 3 requires. Coverage by
phase: R6-R9c, D8, D13, D14 → Phase 2; R10-R12, R16, R19a, R20c, D1-D3, D7 → Phase 1;
R1-R5, R13-R15, R17-R20b, R22-R24, D4-D6, D9-D12, D18 → Phase 3; R20d, R21 (search side), R28 →
Phase 4; R25-R27, D10, D15-D17 (CLI parts), `--repo` → Phase 5; amendments → Phase 0.

---

## Phase 0 - Amendments and verification (docs and read-only checks; no source)

**Why first:** the spec states nothing takes effect until the amendments are applied; later
phases build to the amended specs, and two spec statements are already wrong (A5, A3).

- The spec's D3, R3, R12, threat table and verification table are already amended for Q1
  option (a) (2026-12-23). Still to amend: `spec-fact-context.md` axis 1 and `spec-search.md`
  for the `note:` scope kind and its two weights. Amend `spec-agent-notes.md`: replace the R22 wording with the 60 s drain figure; record A4's parked purge; mark status
  "decided" and add the verification results to its table.
- Apply the spec's "Required amendments to other specs" list: `spec-modules.md`,
  `spec-connectors.md`, `spec-webhook-connector.md`, `spec-identity.md`, `spec-accounts.md`,
  `spec-indexing.md`, `spec-fact-context.md`, `spec-search.md`, `spec-mcp-server.md`,
  `spec-knowhow-axi.md`, `docs/adr/0007-*`, `docs/documentation_index.md`, `knowhow/CLAUDE.md`
  (reuse the existing amendment-log style in each).
- Amend spec R9a: `RemoveMember` order becomes `updateStatus` (suspended), then revoke all the
  user's agent keys (idempotent, retried), then revoke sessions; `IssueAgentKey` re-checks the
  user is still active after inserting and revokes the new key if not (closes the race where
  a late issue outlives revoke-all). List every code path that sets a status other than active
  (SSO and others) and give each the same revoke-all call.
- Spec D3/R12 (amended): the scope allow-list is one anchored pattern for a single-entry array
  `["note:<slug>"]` or `["note:_"]`, tested against embedded and trailing newlines, `group:*`,
  `project:*`, `global` and multi-entry forgeries. The predicate and
  `AGENT_NOTES_CONTAINER_REF` live in the `agent-notes` barrel; `main.ts` only passes them in.
- Amend spec D9: the production listener is TLS-only behind the reverse proxy; the trusted
  proxy count for client-IP derivation is configured and **fails closed** (default 0: use the
  socket address, never a raw `X-Forwarded-For`); `headersTimeout` and `requestTimeout` are set
  explicitly on the listener (Node defaults are not relied on silently).
- Amend the spec's Observability section and R21 to the final metric list: replace "Alert:
  parked notes > 0 for 15 minutes" with the gauges, warn logs and operator check; make
  `inbox_pending` and `oldest_pending_age_seconds` gauges (not `_total` counters); add
  `agent_key_rejected_total{reason}`, `push_inbox_parked_purged_total{source}` and a revoke-all
  failure counter; add a tick-capped debug counter. Amend the spec's "Test strategy" with the
  tests this plan adds (drain cap, parked purge, `note:` ranking, per-surface marking,
  `REVOKE PUBLIC`, `RemoveMember` both orders, reconciliation guard). R22 states the drain-cap
  trade-off: a burst larger than the per-tick cap takes several 60 s ticks, so the 2-minute
  p95 target holds for bursts up to about 40 notes per container.
- `knowhow/CLAUDE.md`: add `secret-shapes/` to the non-module exceptions list and its count.
- Amend spec R23: the team listing is available to any `agent_note_key` holder (tenant
  members). It does not apply the search visibility floor; accepted and documented (Q3).
- Pre-check for the reserved ref: a read-only query that no tenant already has a
  `webhook_container` named `agent-notes`; record the result before the webhook rule ships.
- Read-only checks, results recorded in the spec (the three that gate a feature are committed
  as tests in the phase that needs them, not left as a throwaway script): `knowhow_search` accepts wire
  `query_context.scopes` and passes it to ranking (A6); a keyword search for
  `agent-notes:<uuid>/<key>` finds a note containing that string (R26, tokenization); the
  plaintext chunk target size (R20a); whether `api_key` touches `last_used_at` (informational,
  A8); the free state of port 3680 (re-grep).

**Tests:** none (docs). The read-only checks use existing test fixtures or a throwaway local
script that is not committed.

**Observability & rollback:** none; docs revert with git.

**Acceptance:** every amendment in the spec's list is present in its target doc; the spec's
verification table has no "Not verified" row left that a later phase depends on; the wire
`query_context.scopes` and the fact-context scope storage/validators are confirmed to accept a
`note:` string (cite the test or file; if a validator rejects unknown kinds, widening it becomes
a Phase 1 deliverable).

## Phase 1 - Runtime and indexing seams

**Why first (with Phase 2):** the module cannot ingest without them. Parallel with Phase 2 (S1).

- `connectors/runtime`: `IngestSourcedPushEvent` as a sibling of `IngestPushEvent` (A1). The
  frozen use case is untouched. A per-source registry (set at the composition root) holds a
  scopes allow-list predicate; a scopes override from any other source, and via the frozen use
  case, is ignored/rejected. Reuses `PushInboxStore.enqueue` and the existing drain; extends
  `PushInboxRow`/`pg-push-inbox-store.ts` with a nullable `scopes` column
  (`0011_push_inbox_scopes.sql`, expand-only), carried into `DeliverPushEvents`.
  The allow-list check runs at ingest **and again at delivery**; a NULL `scopes` row (every
  webhook row) uses container defaults exactly as before. The claim/`RETURNING` column list,
  `toPushInboxRow`, `PushInboxDbRow` and `test-support.ts` fixtures all carry the new field.
- `connectors/runtime`: **drain budget** (A14): `claimDue(tenantId, containerRef, asOf)` gains
  an **optional** options argument with a row limit (oldest first, `FOR UPDATE SKIP LOCKED`
  subquery in `CLAIM_DUE_PUSH_INBOX_SQL`), passed by `DeliverPushEvents` only for registered
  sourced containers (default 20); webhook calls stay uncapped so their ordering, backoff and
  parking are unchanged. Other callers (`redeliver-parked-events.ts`, the
  `manifest-reconciliation-store.ts` mirror) and the `claimDue` fakes in `test-support.ts` are
  listed and left compiling. Stated trade-off: a `forget` newer than a still-unclaimed upsert
  can leave the forgotten note searchable for one more tick (relevant because forget is also
  the secret-removal path).
- `connectors/runtime`: a per-row timeout around `documentIngest` for sourced rows, using
  `packages/timeouts`; a timed-out row takes the existing retry-and-park path, so one hung
  embedder call cannot wedge the shared tick. Scopes are merged per row inside `deliverOne`
  (container defaults are resolved once per container per tick). A failed delivery-time
  allow-list check **parks the row and logs; it never falls back to the container defaults**.
  The notes defaults' base scope is `note:_`, never `global` or `project:`.
- The reserved-ref branch, the allow-list registration and the notes defaults are wired
  **unconditionally** in `main.ts`; only the listener is gated by the flag, so queued notes
  keep draining after the flag is turned off.
- `connectors/runtime`: `PushInboxStatus` read port (`pendingCount(tenant)`, `statusOf(tenant,
  sourceId)`, `oldestPendingAgeSeconds(tenant)`), built on the existing `PushInboxStore` count
  methods; a parked-row purge for source `agent-notes` older than 7 days, modelled on
  `accounts/.../oidc-login-attempt-purge-scheduler.ts` and driven by the existing scheduler
  tick (no new timer; it keeps running when the notes flag is off, so rows never sit forever);
  it logs and counts every purge (`push_inbox_parked_purged_total{source}`); a `forget` also
  deletes any parked or pending upsert for that key at once.
- `connectors/webhook`: webhook container creation rejects reserved refs passed in as injected
  config (D2); the runtime and webhook never import `agent-notes`.
- `packages/secret-shapes` (new non-module leaf, S4/A18): one **named** detect list that merges
  `conventions/.../secret-shapes.ts` `SHAPES` and `redaction.ts` `KNOWN_SECRET_PATTERNS`
  (including the `Authorization`/`Bearer` and URL-userinfo kinds notes are most likely to
  contain). `conventions` consumes it and keeps re-exporting `KNOWN_SECRET_PATTERNS` and
  `secretShaped` from its barrel, so `harvest.ts`, `conventions-redaction-parity.test.ts`,
  `planted-secrets.law.test.ts` and `tools/conventions-rules-eval.ts` stay unchanged.
  `connectors/runtime/.../sanitize-last-error.ts` is a third copy; it stays **out of scope**
  here (its own parity test remains) and is named as follow-up debt.
- `indexing`: add `agent-notes` to `LLM_FORBIDDEN_SOURCES` (`container-indexing-policy.ts:38`);
  a guard test pins A17. New `DocumentCatalog` port (`count`, `exists`, `list`) with a Postgres
  adapter next to `pg-document-store.ts`, single-statement queries, cursors through
  `packages/cursor-codec`. Migration `0026_*` is **unconditional**: an index
  `(tenant_id, source, updated_at DESC)` for newest-first listing and one on `source_id` with
  `text_pattern_ops` for the per-author prefix count; the integration test asserts both plans
  with `EXPLAIN`. Reuse `deleteDocument` unchanged for forget.
- `apps/server/src/main.ts` wiring for the reserved ref and the allow-list lands in Phase 3
  (A15); Phase 1 proves the runtime seam with a fake defaults resolver.

**Tests:** unit - sourced ingest builds the same inbox row shape as the webhook path plus
scopes; allow-list accepts a registered source and rejects/ignores others and the frozen use
case; a webhook-sourced event carrying scopes is ignored; a NULL-scopes row behaves identically
before and after; delete after upsert keeps newest; the drain cap lets another tenant's webhook
row through while a notes backlog waits; `PushInboxStatus` mapping; webhook creation rejects the
reserved ref; `LLM_FORBIDDEN_SOURCES` contains the source; the source-list guard test; parked
purge honours the age, never touches other sources' rows, never touches rows at or under 7 days,
and counts what it deletes; forget removes a parked upsert; delivery success/error recording is
a no-op for a container with no `webhook_container` row; secret-shapes parity tests; a row
whose scopes were never validated at ingest, and a NULL-scopes `agent-notes` row, are parked at
delivery and never indexed with defaults; flag off with a pending notes row still delivers; a
fake-scheduler test shows an upsert delivered by the second 60 s tick (R22); the source-list
guard asserts `agent-notes` lands in the dedup `other` bucket and the closed types still
compile; a reconciliation guard asserts notes never reach `ReconciliationSource`.
Integration (real test Postgres, guarded by `tools/assert-safe-test-postgres.ts`) - the `scopes`
column round trip; `PgPushInboxStore` payload gone after delivery; **`claimDue` with the cap: 50 notes rows plus
one other tenant's webhook row, one claim returns at most 20 notes rows and includes the webhook
row; the parked purge and `forget` deletes against a seeded mixed-source, mixed-age corpus
(7 days kept, older deleted, other sources untouched)**; `PushInboxStatus` adapter;
`DocumentCatalog` counts/exists/list/keyset against a seeded corpus with the two `EXPLAIN`
assertions (the author-prefix index is `(tenant_id, source, source_id text_pattern_ops)`, not a
table-wide index); a deleted document leaves zero chunk and embedding rows (spec R20c). No E2E.

**Observability & rollback:** `connectors_webhook_inbox_*` metrics are keyed by `container_ref`,
so notes appear there as `container_ref="agent-notes"` (not a `source` label); the new
purge counter carries `source`. Gauges `agent_notes_inbox_pending` and
`agent_notes_oldest_pending_age_seconds` (from `PushInboxStatus`) make a stuck drain visible;
parked and purged rows log at warn. Rollback: the `scopes` column is nullable and unused when
the flag is off; revert the code, the column may stay; the purge keeps running.

**Acceptance:** at the runtime level (fake defaults resolver), an `agent-notes` upsert pushed
through `IngestSourcedPushEvent` is delivered with the given scopes, and no LLM call is made by
the indexing policy; a `webhook` event behaves exactly as before; a delete leaves no rows; a
non-registered source cannot set scopes; a notes backlog does not delay another tenant's row.

## Phase 2 - Credential and management plane

**Why here:** the notes endpoint cannot authenticate without it. Parallel with Phase 1.

- `identity`: migration `0005_agent_key.sql` — `identity.agent_key` (`id, tenant_id, key_hash
  UNIQUE, user_id, display_name, status, created_at, expires_at, last_used_at`), RLS
  `tenant_isolation` FORCE, `SECURITY DEFINER identity.resolve_agent_key(hash)` with
  `search_path` pinned (`pg_catalog` first), `REVOKE ALL ON FUNCTION ... FROM PUBLIC` then an
  explicit `GRANT EXECUTE` to the app role (the `0003` file has no revoke and its grant is
  commented out, so Postgres's default PUBLIC execute would apply: do not copy that part), a
  partial unique/exclusion constraint for at most two active keys per user. Otherwise copy the
  `0003_webhook_token.sql` structure.
- `identity`: `AgentKeyResolver` (mirrors `WebhookTokenResolver`, adds expiry, display name and
  the best-effort `last_used_at` touch from the OAuth resolver's pattern), plus the
  issuer/lister/revoker/revoke-all trio and Postgres adapters (mirror `pg-webhook-token-*.ts`),
  barrel exports. Prefix `knk_`; hash with the existing `domain/hash-token.ts`.
- `accounts`: `IssueAgentKey` (validates display name, takes the member's name),
  `ListAgentKeys`, `RevokeAgentKey`, `RevokeAllAgentKeysForUser` as thin
  authorize-then-delegate wrappers (mirror `issue-webhook-token.ts`); routes under
  `/api/accounts/agent-keys` in `accounts-http-server.ts` with a per-tenant issue bucket (mirror
  `webhookTokenIssueTenant`); CASL subject `AgentKey` in `authorization.ts`; ownership enforced
  in the use case. `RemoveMember` order per the amended R9a: `updateStatus`, then the key
  revoke-all and the existing session revoke run **independently** (settle both, then rethrow),
  so a key-revoke failure can never leave a removed member's session alive. The key revoker is
  an optional dependency so the four existing `remove-member.test.ts` cases stay valid. A
  failed revoke-all is returned to the admin as an error saying the removal must be repeated
  (the operation is idempotent), counted (`agent_key_revoke_all_failed_total`) and logged; the
  90-day expiry is the backstop. There is no resolver-side user-status check (rule 11).
  `IssueAgentKey` **commits the insert, then re-checks** the user is active, and revokes the
  key if not; an integration test interleaves two connections (suspend and revoke-all between
  the insert commit and the re-check) and the key still ends revoked.
- `packages/admin`: "Agent keys" screen that reuses the table, issue modal and one-time-secret
  display from `ApiKeysScreen.tsx` by extracting the shared pieces (not a copy), states the
  visibility floor, and shows a notice for any key expiring within 14 days. The resolver counts rejections
  by reason (`agent_key_rejected_total{reason=expired|revoked|unknown}`, bounded) so a wave of
  expiries is visible to operators; the CLI's 401 text says "key unknown, revoked or expired;
  check the Agent keys page" (the wire 401 stays uniform).

**Tests:** unit - resolver (expired, revoked, wrong kind, unusable tenant, display name,
`last_used_at` touched and failure ignored); CASL (member own vs other, admin); two-key limit;
issue bucket; revoke-all ordering and retry in `RemoveMember`; display-name validation; admin
screen component tests; `RemoveMember` failure in both orders (last-admin error leaves keys
alone; revoke failure after suspension is retried and the issue re-check blocks a late key);
`knk_` tokens never appear in logs (scrubbing test). Integration - store/issuer/lister/revoker and
`resolve_agent_key` against the test DB: RLS, concurrent issue vs the two-key limit,
revoked/expired, `SECURITY DEFINER` shape, **`has_function_privilege('public', ...)` is false**,
**cross-tenant same-key read and overwrite denied**, a key resolves to nothing for a
non-`agent_note_key` token and the reverse. No E2E.

**Observability & rollback:** issue/revoke audit log lines (tenant, user, key id, never the
token). Rollback: the table is additive; with no UI route use the keys are inert.

**Acceptance:** a member issues, lists and revokes their own key; revocation is effective on the
next resolve; expiry honoured; a member cannot list or revoke another's; removing a member
revokes their keys; cross-tenant test green.

## Phase 3 - The `agent-notes` module and HTTP surface

**Why here:** needs Phases 1 and 2. Everything stays behind `AGENT_NOTES_ENABLED=false`.

- New `packages/agent-notes/` (scaffold copied from `packages/projects/`, A12): `domain`
  (validators for R3, secret tripwire R20b, renderer D4/R20, ports `NotePusher`, `NoteCatalog`,
  `NoteInboxStatus`), `app` (`RememberNote`, `ForgetNote`, `ListNotes`, `GetNote`, caps R19/R19a/
  R19b, forget candidates), `adapters` (runtime/indexing/identity adapters, `node:http`
  listener, token-bucket limiter copied from the webhook limiter A11, failure-by-IP limiter,
  metrics), using the shared `secret-shapes` list (Phase 1) and the `cursor-codec` package for
  list cursors. The listener sets `headersTimeout` and `requestTimeout`,
  trusts a configured proxy count for client IP, and is bound for TLS termination at the proxy.
  Own `AGENT_NOTES_*` config in `apps/server/src/config/agent-notes.config.ts` (copy
  the `connectors-webhook.config.ts` pattern, `enabledUnlessLiterallyFalse` inverted to default
  off). `tools/module-graph.json` gets the three edges. Barrel exports the context-defaults object.
- `apps/server/src/main.ts`: the reserved-ref branch in `makeResolveWebhookContextDefaults`, the
  scopes allow-list registration, listener start gated on the flag (port 3680, re-grepped).
- Single-chunk invariant (R20a) and body cap set by a unit test against the real chunker config.

**Tests:** unit (majority) - the lists in the spec's "Test strategy", including the abuse cases
(fence escape, header forgery, secret tripwire, grammar smuggling, caps at and above the limit,
existing key at the cap, backlog, author namespace, disputes untouched, no rewrite limit).
Contract tier - HTTP adapter on a real `node:http` server with faked ports; status/exit mapping
table. Config parsing (the default-off flag, bad values); flag off starts no listener; the
failure-by-IP limiter runs before the key lookup; the `main.ts` reserved-ref branch returns the
notes defaults and the webhook branch is unchanged. Integration - kind isolation in both
directions with the **real** resolver on the test DB (agent key on `/mcp` = 401, `api_key` on the
notes endpoint = 401); one real-use-case HTTP test with real use cases and real adapters (fake
embedder only): write, list, state and forget end to end inside the server process, including
the real composition-root defaults branch (A15). No E2E (Phase 5 owns it).

**Observability & rollback:** the `agent_notes_*` metrics and an assertion test for each (R21),
with `inbox_pending` and `oldest_pending_age_seconds` as gauges, and a warn log on every cap
rejection and parked note. **There is no metric alerting in this repo** (the only alerting is
the managed-host log check, and the managed SaaS was dropped), so the "parked for 15 minutes"
alert in the spec is replaced by: the gauges and warn logs, plus a documented operator check in
`docs/ops/hosting.md` (what to query, what a healthy value is). The spec's Observability section
is amended to match (Phase 0). Rollback: set the flag false (listener not started); documents
stay indexed and searchable and the drain and purge keep running; a **bulk purge** of all
notes, and a bulk revoke of every agent key, have no product path in v1 (per-note `forget`
needs the author's key; per-user revoke is in the admin screen), so `hosting.md` gets an
operator runbook entry and Q4 records the gap.

**Acceptance:** every R1-R24 and D-numbered behaviour assigned to this phase has at least one
named test in the traceability table kept in this phase's build record; flag off starts nothing.

### Phase 3 build record (2026-12-23)

Built: `packages/agent-notes` (domain, app, adapters), `apps/server` config/wiring, the admin nav gate. Flag
`AGENT_NOTES_ENABLED` default off; the runtime-side registration (sourced source, parked purge, reserved-ref defaults,
gauges) is wired unconditionally. Decisions taken while building:

- Listener port **3680** everywhere (spec D9, `spec-modules.md`, `group_vars/all.yml`, `docker-compose.yml`, dev Caddy
  `handle_path /agent-notes*`, `docs/ops/hosting.md`).
- The reserved-ref branch is `withAgentNotesContextDefaults(makeResolveWebhookContextDefaults(...))`
  (`apps/server/src/agent-notes-runtime/context-defaults.ts`), applied at the same call site in `main.ts`, so it is unit
  tested without booting `main()` and the webhook function is untouched.
- `DocumentCatalog` gained `find(tenantId, source, sourceId)` (a D7 amendment, unit and integration tested) for R24.
- `DeliverPushEvents` gained an optional `onTickCapped` callback (the spec's debug counter); no other runtime change.
- `PgAgentKeyIssuer` gets `AGENT_NOTES_KEY_TTL_DAYS`. The accounts display name is still the email local part
  (accounts has no user name field), as Phase 2 left it.
- `GET /session` reports `agentNotesEnabled`; the admin nav shows "Agent keys" only when it is true. The agent-key routes
  stay wired regardless, so keys stay revocable with the flag off.
- The `agent_note_key` resolver is constructed only inside the flag-on branch and handed only to the notes listener.
  `/mcp` resolves through its own dispatcher, so an agent key there is an unknown `api_key` token (401). Both directions
  are tested (below).
- Sampled gauges: `agent_notes_inbox_pending` and `agent_notes_oldest_pending_age_seconds` are read cross-tenant through
  `listPendingContainerRefs` (the existing elevated role); `agent_notes_note_count` is sampled only for tenants that used
  the edge recently in this process (bounded at 200). A tenant with notes but no traffic since restart is not sampled.
- The failure limiter keeps hard-capped state (10,000 addresses) because its keys are attacker-fed.

Requirement to test traceability (unit unless noted; files under `packages/agent-notes/src` unless a path is given):

| Requirement | Test file and name |
|---|---|
| R1 (no bulk or transcript input) | `adapters/http/notes-server.test.ts` "a JSON array or scalar body is a 422"; one note per PUT by construction (routes) |
| R2, R3 grammar, caps | `domain/grammar.test.ts` (every field block); `adapters/http/notes-server.test.ts` "-> 422/413 with the field" table |
| R4 (413 over-size, 422 otherwise, no truncation) | `notes-server.test.ts` "an over-cap body -> 413 too_large"; `app/remember-note.test.ts` "refuses, rather than splits" |
| R5, R16 forget idempotent, own namespace | `app/forget-get-list.test.ts` "ForgetNote ..."; `notes-server.test.ts` "DELETE is 202 even for an absent key" |
| R6 kind isolation, uniform 401 | `notes-server.test.ts` "401 is byte-identical ..."; `apps/server/src/agent-notes-runtime/agent-notes-isolation.integration.test.ts` (real resolver, real Postgres, both directions); `adapters/bridges.test.ts` AgentKeyAuthenticator |
| R7, R9, R9a, R9b | Phase 2: `identity/.../pg-agent-key.integration.test.ts`, `identity/src/app/agent-key-resolver.test.ts`, `accounts/src/app/*agent-key*.test.ts`, `remove-member.test.ts` |
| R8 (tenant and author from the Principal only) | `adapters/bridges.test.ts` "AgentKeyAuthenticator ... refuses a subject it cannot attribute"; `app/remember-note.test.ts` author-namespaced id |
| R9c failure limiter before lookup, fail-closed client IP | `notes-server.test.ts` "the failure limiter runs BEFORE the key lookup", "ignores a spoofed X-Forwarded-For by default", "with one trusted proxy ..."; `adapters/http/rate-limiters.test.ts` FailureLimiter and clientIpFrom |
| R10, R11, R12 | `adapters/bridges.test.ts` RuntimeNotePusher; `app/remember-note.test.ts` "makes exactly one runtime call ..."; `domain/scope.test.ts`; `apps/server/src/agent-notes-runtime/context-defaults.test.ts` |
| R14, R15 | `notes-server.test.ts` "accepts a note: 202 ...", "503 unavailable ... an identical retry converges" |
| R17 flag off starts nothing | `apps/server/src/agent-notes-runtime/compose-agent-notes.test.ts` "flag off"; `apps/server/src/config/agent-notes.config.test.ts` (default off, only the literal true) |
| R18 buckets | `notes-server.test.ts` "per-credential bucket", "per-tenant bucket"; `rate-limiters.test.ts` TokenBucketRateLimiter |
| R19, R19a, R19b | `app/remember-note.test.ts` "caps (R19, R19a, R19b)"; `notes-server.test.ts` "409 ... forget_candidates", "429 inbox_backlog" |
| R20, R20a, R20b | `domain/render-note.test.ts`; `domain/secret-tripwire.test.ts`; `notes-server.test.ts` "never echoes the secret text" |
| R20c | Phase 1 (`pg-document-catalog.integration.test.ts`, runtime push-inbox tests); not re-tested here |
| R20d | Phase 4 |
| R21 metrics | `apps/server/src/agent-notes-runtime/agent-notes-metrics.test.ts` (one assertion per metric and gauge); `notes-server.test.ts` (edge increments) |
| R22 | Phase 1 `connectors/runtime/src/app/deliver-push-events-sourced.test.ts` plus the new "reports a capped tick" test |
| R23 | `notes-server.test.ts` "GET /v1/notes lists mine by default ...", "an empty listing ..."; `app/forget-get-list.test.ts` ListNotes |
| R24 | `notes-server.test.ts` "GET /v1/notes/{key} reports indexed, pending, parked and absent"; `indexing/.../pg-document-catalog.test.ts` and integration "find" |
| D9 listener hardening | `notes-server.test.ts` "listener hardening (D9)"; `agent-notes.config.test.ts` |
| D10 status/error table | `notes-server.test.ts` (400, 401, 403, 404, 405, 409, 413, 415, 422, 429, 500, 503) |
| D12 author namespace | `app/remember-note.test.ts` "two authors writing one key never collide"; `notes-server.test.ts` DELETE test |
| D18 no rewrite limit | `app/remember-note.test.ts` "an immediate second write ..." |
| Admin nav gate | `packages/admin/src/shell/AppShell.test.tsx` "Agent keys nav item"; `accounts/.../auth-handlers.test.ts` session body |

Integration additions (2026-12-23, Phase 3 close-out), both on `POSTGRES_DB=knowhow_test`:

| Requirement | Test file and name |
|---|---|
| Real-use-case HTTP test (A15, R5, R10-R12, R14, R23, R24) | `apps/server/src/agent-notes-runtime/agent-notes-real-adapters.integration.test.ts` "write -> pending -> drained -> indexed -> listed -> forgotten, through the real inbox, drain and catalog" (real use cases, `PgPushInboxStore`, real `DeliverPushEvents` with `withAgentNotesContextDefaults`, `DocumentIngestService`, `PgDocumentCatalog`; fake embedder and enricher only) |
| D12 author namespace, D16 disputes, cross-tenant denial | same file, "author namespace, disputes and cross-tenant denial" (B cannot overwrite or forget A's note; B disputes A's note and A's stays untouched; self-dispute 422; tenant B gets `disputed_not_found`, sees 0 notes, and its forget touches nothing) |
| R6 kind isolation, both directions | same file, "kind isolation, both directions, real resolvers" (api_key, webhook_token, JWT-shaped OAuth token and a garbage `knk_` token on the notes endpoint = 401 `unauthenticated`; an agent key on `/mcp`'s `DispatchingIdentityResolver` is rejected as `api_key` and as `agent_note_key`); plus `agent-notes-isolation.integration.test.ts` |

Bug found and fixed by these tests: `IndexingNoteCatalog` queried unqualified ids, but the runtime stores a pushed document as
`{containerRef}:{sourceId}` (`agent-notes:<author>/<key>`). Every `GET`, list, count, dispute check and forget lookup
would have reported `absent` or zero against real Postgres, while all fake-port tests passed. The adapter now qualifies
ids in and unqualifies list items out (unit test in `adapters/bridges.test.ts`). Operators querying `documents` by hand see the qualified id.

No requirement of R1-R24 or the Phase 3 D-numbered behaviours is left without a test, with these caveats: R20c and R22 are
proved in Phase 1 (plus the new capped-tick test), R20d belongs to Phase 4, R7/R9/R9a/R9b to Phase 2. No E2E (Phase 5 owns it).
The R21 `agent_notes_note_count` gauge is untested for a tenant with notes and no traffic since restart (by design: not sampled).

## Phase 4 - Read-side marking and usage metric

**Why here:** the spec requires consumers to see `unverified` before notes are enabled anywhere.

- `search` (+ `mcp-server`): `unverified` and `origin` result fields for `agent-notes` hits on
  search, fetch, `knowhow_related` and `GetRef`; tool-description wording (data not
  instructions; verify anchors against the current code; find disputes by ref); wire schema and
  the TOON encoder preserve the fields. The set of unverified sources is injected from config
  (default `["agent-notes"]`), not a string literal in `search/domain`.
- `search` ranking (Q1 option a): `scopeWeight` in `ranking-policy.ts` gains the `note:` kind with
  two weights, `noteSameRepo` and `noteOther`, added to `RankingWeights` as **optional with
  defaults** so existing fixtures still compile. A note fact gets `noteSameRepo` when the
  caller has the same `note:` scope, otherwise `noteOther` (this includes `note:_` and **a
  search with no caller scopes**, which must not fall through to `scopeNoFilter.project`). Caller
  scopes of kind `note:` are split off before the existing logic; if nothing else remains,
  non-note documents take the existing no-caller-scope branch, not the 0.25 "different project"
  demotion. The default values are a flagged sequencing call (S7): both below the `global` and
  exact-project weights, `noteSameRepo` above `noteOther`, tuned on the golden set. Accepted and
  documented: a note can still outrank a document from a non-matching project; bounded by the
  tier-3 multiplier. `spec-search.md` and `spec-fact-context.md` are amended in Phase 0.
- `search/app/synthesize-answer.ts` (the wiki "Ask" path) marks unverified-source passages as
  untrusted data in its prompt, and the wiki page renderer shows the marking, so the note text
  is not an unmarked prompt-injection channel on any read surface.
- `search`: `search_results_returned_total{source}` (A9, R28), next to the existing counters
  registered in `main.ts`. Its label set is the closed `DocumentSource` list, defined in one
  named place and kept separate from the dedup source buckets (A17). The fetch-by-source counter
  is dropped (review pass 1; one usage counter is enough to answer G8).

**Tests:** unit - marking present for notes and absent for other sources; schema/golden tests
for the wire shape and TOON; counter increments with the bounded label set, and an unknown or
hostile source value cannot create a new label; `scopeWeight` for `note:` (same repo, other
repo, `note:_`, no caller scope; `noteSameRepo` x tier 3 stays below `global` x tier 3 and below
any same-project document; a caller list of only `["note:x"]` leaves non-note documents on the
no-scope branch; a mixed `["note:x","project:y"]` list; a caller `note:` scope does not change
any non-note document's weight; optional weights keep old fixtures compiling; `project:`/`group:`/`global` behaviour is
unchanged, covered by the existing ranking tests); a note whose title or body imitates the marking
does not change the real marking; one marking test per surface (search, fetch, related,
`GetRef`, synthesis prompt, wiki page); `knowhow-axi` parsing tolerates the new keys. Existing
golden-set tests must stay green (no change to other sources' output).

**Observability & rollback:** the counters are the observability. Rollback: fields are additive
and optional on the wire (`spec-mcp-server.md` shared shapes), so reverting breaks no client.

**Acceptance:** a search over a seeded `agent-notes` document returns `unverified: true` and
`origin: "agent_note"` in JSON and TOON; non-note results are byte-identical to before.

## Phase 5 - `knowhow-axi` commands

**Why here:** needs the endpoint (Phase 3) and marking (Phase 4).

- `knowhow-axi`: `remember`, `forget`, `notes` subcommands (register in `KNOWN_SUBCOMMANDS`,
  `parseKnownSubcommand`, `dispatch`; help in `help-text.ts` with at least two examples each;
  exit codes reuse `exit-codes.ts`); `adapters/notes-client.ts` using `noRedirectFetch`; config
  `KNOWHOW_NOTES_URL`/`KNOWHOW_NOTES_KEY`; structured errors on stdout plus one stderr line;
  `search --repo` mapped to `query_context.scopes` (`search-command.ts`, A6); `commit`
  auto-fill, similar-note check (R27); `setup-snippet.ts` text.
- Docs: `docs/tenant-guides/agent-notes.md`, `docs/ops/hosting.md`, `group_vars/all.yml` port.

**Tests:** unit - every row of the HTTP-to-exit table, `retryable`/`retry_after_s`, strict flag
rejection, empty stdin, config resolution, `--repo` mapping, commit auto-fill cases, similar
check (skips, never changes exit code); every CLI output that prints other members' text (the
`similar` list and the `notes` team listing) is fenced and labelled untrusted, one test each;
a 3xx response is not followed and a non-loopback
`http://` `KNOWHOW_NOTES_URL` is refused (both protect `KNOWHOW_NOTES_KEY`); the key never
appears in stdout, stderr or `--json` output. Contract - the CLI as a child process against the
fake server. **E2E (one):** member A `remember`s, member B (search key at `internal`) finds it with
the marking and A's name, B's `forget` leaves A's note, B's dispute is found, A's `forget`
removes it; extends the existing SEA-binary test minimally.

**Observability & rollback:** none beyond the server's. Rollback: the commands are new; revert
the CLI release.

**Acceptance:** the spec's Phase 4 acceptance, including the full error table and the E2E.

### Phase 5 build record (2026-12-23)

Built: the `knowhow-axi` commands (`remember`, `forget`, `notes`, `search --repo`, similar check, commit auto-fill), the
tenant guide, **the E2E** `apps/server/src/__tests__/m30-agent-notes.e2e.test.ts` (real Postgres on the test DB, real
listener, inbox, drain, indexing, `Search` with marking, `/mcp`; only embedder, enricher and reranker faked; the CLI runs
from source via `tsx`, the SEA binary was not rebuilt), the benchmark script `tools/agent-notes-search-latency-check.ts`
(`pnpm run bench:agent-notes`, unit-tested helpers, smoke-run at 40 notes on a scratch DB), and the closing docs.
Closing steps that remain the owner's, none done: enable `AGENT_NOTES_ENABLED` on dogfood (`docs/ops/hosting.md` "Agent
notes", step list), run the 5,000-note benchmark, and the two-week counter review.

### Phase 5 closing steps (formerly Phase 6, S6)

- Enable `AGENT_NOTES_ENABLED` on the dogfood instance only (`docs/ops/hosting.md`), issue keys
  to the team, ansible port/proxy entries, the operator runbook (stuck drain check, bulk purge
  and bulk key revoke by hand, backups caveat).
- Run the 5,000-note search-latency benchmark as a documented scheduled check (not a PR gate).
- After two weeks read `search_results_returned_total{source="agent-notes"}`: if notes are never
  returned, record that and revisit the feature (spec G8).

Tests: none new (the benchmark is a scheduled check). Rollback: flag off.
Acceptance: the team can write and find a note on dogfood; the counter is non-zero.

## Test plan (rule-testing.md)

Unit majority in Phases 1-5; integration limited to one per adapter plus one real-use-case HTTP
test, always on the isolated test DB; one E2E. Unit-tier contract tests (real `node:http`
server, faked ports) are counted as unit. Every bug found later gets a regression test at the
lowest tier that reproduces it. No sleeps; injected clocks for limiters and the 2-minute target.

## Security review

| Surface | Worst case | Control (phase) |
|---|---|---|
| Notes endpoint | Leaked member key writes poisoned notes as that member | `internal` sensitivity, tier 3, attribution, per-person revocation and expiry, caps and limits, unverified marking (2, 3, 4) |
| Cross-member overwrite/delete | One member destroys another's notes | Author-namespaced ids (3); integration test (2, 3) |
| Cross-tenant | Key reads or writes another tenant | Tenant from the key's row only; RLS; `SECURITY DEFINER` review; cross-tenant test (2) |
| Header/scope forgery, fence escape | Injected instructions or false provenance | Strict grammars, validated-only header, fence algorithm, scope allow-list (1, 3) |
| Secrets/PII | Pasted secrets shared with the team | Pattern tripwire, forget purge, parked purge, backups caveat in guide (1, 3, 5) |
| Brute force / DoS | Key guessing or inbox flood | Per-IP failure limiter before lookup, uniform 401, bucket limits, inbox bound, caps (3) |
| Credential lifecycle | Departed user keeps access | Revoke-all on removal before status change, 90-day expiry (2) |
| New listener | Exposed unauthenticated port | Flag default off, bearer auth, loopback-only plaintext in the CLI (3, 5) |
| Member-controlled scope tag (A5) | **Review pass 1 (security): a member can set `repo` to any slug.** A `project:X` or `global` tag would tie with or outrank genuine project documents, on the channel that is also the prompt-injection route | Closed by Q1 option (a): a distinct `note:` scope kind, single entry, weights below global and exact-project, `global` never attached (0, 1, 4); unit tests assert a note never outranks a project document on scope alone and `--repo` does not demote other sources |
| Scope allow-list | A regex slip lets `group:*` through for a ranking boost | One anchored pattern for the two exact shapes, at most 2 entries, re-checked at delivery, tested with newline and `group:` forgeries (0, 1) |
| `SECURITY DEFINER` function | Default PUBLIC execute lets any DB role resolve a key | `REVOKE ... FROM PUBLIC`, explicit grant, `has_function_privilege` test (2) |
| Offboarding race | A key minted after revoke-all lives 90 days | Status first, then revoke-all, plus issue-time re-check; every status-changing path covered (0, 2) |
| Unmarked read surfaces | Note text reaches an LLM prompt unmarked (wiki "Ask", `related`, `GetRef`) | Marking on every read surface, one test each (4) |
| Team listing | Any key holder lists tenant titles and authors regardless of search access level | Accepted and documented (Q3) |
| Listener exposure | Slow-loris, spoofed forwarded-for to dodge the failure limiter | Timeouts, configured trusted-proxy count, TLS at the proxy (0, 3) |
| Disputes existence oracle | `disputed_not_found` reveals whether a key exists | Accepted: ids are unguessable UUIDs and tenant-internal |

## Compatibility and rollout

All changes are additive: nullable inbox column (expand only), new tables and use cases,
optional wire fields, new CLI commands. The frozen `IngestPushEvent`, `resolveContextDefaults`
signature and `Principal` shape are unchanged. Rollout is flag-gated and inert until Phase 6.
Failure containment: a slow indexing or runtime call is bounded by per-call timeouts and the
inbox bound; notes can be paused by the flag without data loss.

## Open questions

- ~~Q1. How do repo-tagged notes rank?~~ **Decided by the owner 2026-12-23: option (a)**, a
  distinct `note:<slug>` scope kind in `W_scope` with its own weights (see A5, S7, Phase 4).
  Rejected: (b) keep `project:` and drop `global`; (c) drop `--repo`.
- Q2. Repo-restricted or read-only keys (raised 2026-12-23). Out of scope here; needs an owner
  decision and a spec change before it can be planned. The key already cannot do anything but
  read and write notes.
- Q3. Team listing ignores the search visibility floor (any key holder sees titles and authors).
  Default: accept, document.
- Q4. No product path for a bulk purge of all notes or a bulk key revoke (operator runbook only).
  Default: accept for v1; OQ12 (admin removal) is the natural follow-up.

## Plan review log

| Pass | Date | Verdict | Notes |
|---|---|---|---|
| 1 | 2026-12-23 | Needs revision | Seven parallel reviewers. Blocking: no home for the parked-notes alert, no stuck-drain signal, no key-expiry warning, duplicated secret-pattern list, one-loop drain blast radius, `project:` scope ranking abuse, unmarked read surfaces, offboarding race, `SECURITY DEFINER` PUBLIC execute, unconditional index needs, proportionality of seven phases. All fixed above except Q1 (owner decision). Scope reviewer's "not asked for" items overruled by the owner's revision-3 request (see "Review findings the plan overrules"). |
| 2 | 2026-12-23 | **No blocking items; ready to execute once Phase 0 lands** | Seven reviewers verified every pass-1 blocker closed. Medium findings, all fixed in the text above: delivery-time scope failure must park (never fall back to defaults) and the notes base scope is `note:_`; `note:` ranking must cover the no-caller-scope and empty-remainder branches, with optional weights; `IssueAgentKey` commit-then-recheck with an interleaving test; `RemoveMember` independent revokes so sessions are always revoked; drain cap needs an optional `claimDue` arg, a per-row timeout and real-DB tests; purge/forget SQL integration test; CLI output of other members' text fenced; secret list merged (`Authorization`, URL userinfo) with the third copy named as debt; Observability amendment made explicit; admin screen reuses `ApiKeysScreen` pieces. Scope reviewer's trims (drop wiki renderer marking, one weight, config list, 14-day notice, rejection counter, connection cap) were weighed: connection cap dropped; the rest kept because a pass-1 or pass-2 blocker depends on them. |
| 3 | not run | | Optional. The cap is three passes; pass 2 had no blocking items. Run before Phase 0 closes if the owner wants a final check of this revision. |

## What this plan did not verify

`api_key` `last_used_at` behaviour; the plaintext chunk target; ref-string keyword search for
disputes; wire `query_context.scopes` acceptance. All four are Phase 0 checks.
