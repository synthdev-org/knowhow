# Activity Read Model for the Admin Home ("what is happening now") — Technical PRD

**Status:** Decided, not yet implemented (2026-12-17) · **Owner:** Andy Beak · **Last updated:** 2026-12-17

Amends `docs/specs/spec-accounts.md` (one new management-plane wrapper use case, HTTP route and
CASL subject), `docs/specs/spec-connectors.md` (an in-process in-flight-sync registry owned by
`connectors/runtime`), `docs/specs/spec-search.md` (an in-process query-activity recorder owned by
`search/`), `docs/specs/spec-indexing.md` (one read-only indexing activity port over `chunks`), and
`docs/adr/0005-admin-webapp-package.md` (the Home screen gains its first polling reads). Builds on
`docs/specs/spec-connector-health.md`, the closest precedent: a management-plane read model whose
producers each own their data and whose consumer is `accounts/` plus `packages/admin`. It also
reuses `docs/specs/spec-llm-usage-dashboard.md`'s `GetUsageSummary` unchanged.

## Problem

The admin Home (`DashboardScreen.tsx`) answers "does any connector need attention?" from
persisted state. It cannot answer "what is happening right now?" An admin who triggers a backfill,
or who wonders why search feels slow, has nothing to look at. Four facts are missing:

- which connector syncs are running this second (no table records this: `connector_sync_state`
  only stores the outcome of finished runs);
- how many search queries are happening, how fast, and how many fail (OTel histograms exist in
  `apps/server`, but they are not tenant-readable from the admin SPA, and no per-tenant query
  record exists by design);
- how many chunks were indexed recently;
- how many LLM calls were made recently (the ledger exists; no "last hour" view of it does).

## Goals

- One cheap read, `GET /api/accounts/activity`, returns all four blocks for the caller's tenant.
  Home polls it. It never exposes another tenant's numbers.
- No new table, no persisted query log, no new dependency.
- One failing source degrades only its own block.

## Non-goals

- **History over days, charts of activity over time, OTLP/Grafana export of these numbers.** The
  OTel instruments in `apps/server` already feed Grafana for operators; this is a tenant-facing
  "now" panel, not a time-series product. A second PRD can add persisted rollups.
- **A persisted or queryable search-query log.** Query text is never stored or logged anywhere in
  this feature (see Decision 2). Only counts, error flags and latencies are kept, in memory.
- **Multi-instance correctness.** Sync and query activity are per-process (Decision 2/3). The
  system runs one `apps/server` process per environment today (`docs/ops/hosting.md`); a second
  replica would show only its own share. Documented, not solved.
- **Cancelling a sync, drilling into one sync, per-document progress.** Read-only.
- **Alerting.** Same stance as `spec-connector-health.md`.

## Decisions

### 1. The endpoint and its DTO (fixed; implementers must not rename)

`GET /api/accounts/activity` -> `200` with `GetActivityResponse` (defined in
`packages/accounts/src/adapters/http/contract.ts`; the admin SPA imports it from
`@knowhow/accounts/http-contract`, as it does every other DTO):

```ts
export interface ActivitySyncDto {
  connectorInstance: string;
  containerKey: string;
  source: string;                    // "confluence" | "slack" | "github" | "code" | ...; plain string
  mode: "incremental" | "full";
  cadence: "fetch" | "sweep";
  startedAt: string;                 // ISO-8601 UTC
  pagesDeliveredThisRun: number;     // pages delivered so far in this run, >= 0
}
export interface ActivityQueriesDto {
  lastMinute: number;                // queries that completed in the previous full minute
  lastHour: number;                  // queries completed in the last 60 minute-buckets
  errorsLastHour: number;            // subset of lastHour whose Search.execute threw
  p50Ms: number | null;              // null when lastHour === 0
  p95Ms: number | null;              // null when lastHour === 0
}
export interface ActivityIndexingDto {
  chunksLastHour: number;
  chunksLast24h: number;
}
export interface ActivityLlmDto {
  callsLastHour: number;
  totalTokensLastHour: number;       // input + output
  costLastHour: number | null;       // USD; null when any call in the window had no pricing row
}
export interface GetActivityResponse {
  generatedAt: string;               // ISO-8601 UTC, server clock at assembly
  syncsInFlight: ActivitySyncDto[] | null;   // null = this block failed (see Decision 4)
  queries: ActivityQueriesDto | null;
  indexing: ActivityIndexingDto | null;
  llm: ActivityLlmDto | null;
}
```

Semantics that tests pin: `syncsInFlight: []` means "nothing is running", `null` means "could not
be read" (the UI must show these differently). `syncsInFlight` is sorted by `startedAt` ascending,
then `connectorInstance`, then `containerKey`. A 401 is returned for no session, 403 for a failed
CASL check, 503 only if the session or the whole handler fails (never for one block).
Responses carry `Cache-Control: no-store`.

### 2. Ports (each owned by its module's domain; architecture rules 3, 10, 11, 14)

Only plain data crosses every port. Every id/time is a string or number. Each module exports its
port and adapter through its own `src/index.ts` barrel and nothing else.

**2a. `connectors/runtime` owns in-flight sync tracking.** Not persisted. Process-local,
reset on restart, single-instance (same standing judgment as `SingleFlightGuard` and
`InMemoryBackfillThrottle`).

- Port file: `packages/connectors/runtime/src/domain/sync-activity.ts`

  ```ts
  export interface SyncRunStart {
    readonly tenantId: string;
    readonly connectorInstance: string;
    readonly containerKey: string;
    readonly source: string;
    readonly mode: "incremental" | "full";
    readonly cadence: "fetch" | "sweep";
    readonly startedAt: string;
  }
  export interface SyncActivityRecorder {            // write side, used by SyncContainer
    begin(run: SyncRunStart): string;                // returns an opaque runId
    pageDelivered(runId: string): void;
    end(runId: string): void;                        // idempotent; unknown runId is a no-op
  }
  export interface SyncActivityEntry {               // plain read DTO, no tenantId
    readonly connectorInstance: string;
    readonly containerKey: string;
    readonly source: string;
    readonly mode: "incremental" | "full";
    readonly cadence: "fetch" | "sweep";
    readonly startedAt: string;
    readonly pagesDeliveredThisRun: number;
  }
  export interface SyncActivityReader {              // read side, tenant-keyed
    listInFlight(tenantId: string, now: Date): SyncActivityEntry[];
  }
  ```

- Adapter: `packages/connectors/runtime/src/adapters/memory/in-memory-sync-activity.ts`,
  `InMemorySyncActivity implements SyncActivityRecorder, SyncActivityReader`. `runId` comes from an
  injected `idGenerator: () => string` (default `crypto.randomUUID`). Entries older than
  `staleAfterMs` (default 30 minutes, a constructor option) are dropped on `listInFlight` and on
  `begin`, so a hung connector fetch (nothing in the fetch stack has a timeout; see
  `SingleFlightGuard`'s header) can never show a phantom sync forever or leak memory. Hard cap of
  2000 live entries; `begin` over the cap evicts the oldest.
- Use case: `packages/connectors/runtime/src/app/list-sync-activity.ts`,
  `ListSyncActivity.execute(tenantId: string, now: Date): SyncActivityEntry[]`, a thin class over
  `SyncActivityReader` (same file shape as `list-connector-health.ts`).
- `SyncContainerDeps` gains `readonly syncActivity?: SyncActivityRecorder` (optional, like
  `backfillThrottle`/`metrics`, so existing unit tests are untouched). `SyncContainer.execute` calls
  `begin` right after config/tenant validation (once `config.source`, `mode` and `cadence` are
  known), `pageDelivered` after each page is persisted (next to `pagesDeliveredThisRun += 1`), and
  `end` in a `finally` that wraps the paging loop, so every exit path (ok, quarantined,
  rescheduled, throttled, thrown) ends the run. All three calls are wrapped in a best-effort
  try/catch: a recorder failure must never fail or alter a sync (same rule as the
  `documentStatusStore` write).
- Barrel additions: `SyncActivityRecorder`, `SyncActivityReader`, `SyncActivityEntry`,
  `SyncRunStart`, `InMemorySyncActivity`, `ListSyncActivity`.

**2b. `search/` owns query activity.** In-process, no query text, reset on restart, single-instance.

- Port file: `packages/search/src/domain/query-activity.ts`

  ```ts
  export interface QueryActivityRecorder {           // write side, used by Search
    record(sample: { tenantId: string; durationMs: number; failed: boolean }): void;
  }
  export interface QueryActivitySnapshot {           // plain read DTO
    readonly lastMinute: number;
    readonly lastHour: number;
    readonly errorsLastHour: number;
    readonly p50Ms: number | null;
    readonly p95Ms: number | null;
  }
  export interface QueryActivityReader {
    snapshot(tenantId: string, now: Date): QueryActivitySnapshot;   // zeroed/null for an unknown tenant
  }
  ```

  The write port takes no `query`, `rewrite`, filters, cursor or result data. This is a
  compile-time guarantee against ever recording query text.
- Adapter: `packages/search/src/adapters/memory/in-memory-query-activity.ts`,
  `InMemoryQueryActivity implements QueryActivityRecorder, QueryActivityReader`. Per tenant: a ring
  of 60 one-minute buckets keyed by `floor(epochMs / 60000)`; each bucket holds `count`, `errors`
  and a fixed latency histogram (the fixed upper bounds, ms:
  `5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, +Inf`, so 12 integers). `lastMinute` =
  the count of the previous full minute bucket (the in-progress minute is partial; documented in
  the DTO comment). `lastHour` = sum of the 60 most recent minute buckets including the current
  one. `p50Ms`/`p95Ms` = the upper bound of the histogram bucket containing that rank over the
  merged hour (an approximation, stated as such in the UI tooltip; `+Inf` reports the last finite
  bound, 10000). Bounded memory: at most 1000 tenants tracked (LRU on last record), so worst case
  is about 1000 x 60 x 14 integers, a few MB. Clock is an injected `() => Date` (constructor), never
  `Date.now()` inside logic (rule-testing rule 6).
- `SearchDeps` gains `readonly queryActivity?: QueryActivityRecorder`. `Search.execute` (the public
  wrapper around `executeUnobserved`) measures wall time with an injected clock and records
  `{ tenantId: queryContext.tenantId, durationMs, failed }` in a `finally`-style path: `failed` is
  true when `executeUnobserved` throws (any error, including `SearchUnavailable` and
  `InvalidCursorError`; a rejected cursor is a failed query from the caller's view). A degraded but
  successful query (HyDE or rerank fallback) is NOT a failure. The `record` call is wrapped in
  try/catch (telemetry is best-effort, like `onCursorRejected`). Counting happens once per
  `execute` call, so a paged "next page" request counts as a query.
  `queryContext.tenantId` is the existing `QueryContext` field (`domain/query-context.ts`).
- Every caller of the one shared `Search` instance (MCP, wiki, answer synthesis) is counted, which
  is what "queries happening" should mean.
- Barrel additions: the three types plus `InMemoryQueryActivity`.
- Search has no use-case class for this read (a use case that only forwards one method adds
  nothing; the `accounts` wrapper depends on `Pick<QueryActivityReader, "snapshot">` directly).

**2c. `indexing/` owns the chunk-activity read.** `chunks` is indexing's table (rule 11).

- Port, appended to `packages/indexing/src/domain/ports.ts` (the file that already holds every
  indexing port):

  ```ts
  export interface IndexingActivityCounts {
    readonly chunksLastHour: number;
    readonly chunksLast24h: number;
  }
  export interface IndexingActivityReader {
    countRecentChunks(tenantId: string, now: Date): Promise<IndexingActivityCounts>;
  }
  ```

- Adapter: `packages/indexing/src/adapters/postgres/pg-indexing-activity-reader.ts`,
  `PgIndexingActivityReader implements IndexingActivityReader`, built on the existing
  `tenant-scoped.ts` helper so every query runs under the RLS `app.tenant_id` discipline. One
  statement:
  `SELECT count(*) FILTER (WHERE created_at >= $1) AS h, count(*) AS d FROM chunks WHERE created_at >= $2`
  with `$1 = now - 1h`, `$2 = now - 24h`. **It counts `chunks.created_at`, not
  `documents.updated_at`**: a dedup-skipped document gets `updated_at` touched without any chunk
  being written, so `documents.updated_at` would report indexing work that did not happen. Chunks
  are re-created (delete + insert) on a changed document, which is real indexing work and is
  counted. A new migration `indexing/src/adapters/postgres/migrations/<next>_chunks_tenant_created_at_idx.sql`
  adds `CREATE INDEX IF NOT EXISTS idx_chunks_tenant_created_at ON chunks (tenant_id, created_at)`
  (migration owned by indexing; the implementer takes the next free number in that directory).
  The tenant is also usability-checked the way other indexing reads do, via the existing
  `app/tenant-usability.ts`, in a use case `packages/indexing/src/app/get-indexing-activity.ts`
  (`GetIndexingActivity.execute(tenantId, now)`) that wraps the reader.
- Barrel additions: `IndexingActivityReader`, `IndexingActivityCounts`, `PgIndexingActivityReader`,
  `GetIndexingActivity`.

**2d. `llm-usage/` is reused unchanged.** `accounts` calls the existing
`GetUsageSummary.execute(tenantId, { from: now - 1h, to: now, groupBy: "provider" })` and reduces
the rows: `callsLastHour = sum(callCount)`, `totalTokensLastHour = sum(inputTokens + outputTokens)`,
`costLastHour = null` if any row has `costUsd === null`, else `sum(costUsd)` (`0` when there are no
rows). The 1-hour range is far inside `MAX_USAGE_RANGE_MS`. No new llm-usage code. (If a future
profile shows that the group-by query is too heavy to poll, add a purpose-built `recentTotals`
method to `UsageQuery`; do not widen anything now.)

### 3. `accounts` wrapper, CASL and route

- Use case: `packages/accounts/src/app/get-activity.ts`, `GetActivity.execute(input:
  { actingRole: Role; tenantId: string }): Promise<GetActivityResult>` where `GetActivityResult` is
  the same shape as `GetActivityResponse` with each block `| null` (it lives in the same file;
  the HTTP layer maps it to the wire DTO, field-for-field, in `contract.ts`'s `toActivityDto`
  style used by the sibling handlers).
- Deps (`GetActivityDeps`), each a `Pick<..., "execute" | "snapshot">` of a module port so it can
  be faked at the port in unit tests:
  `listSyncActivity: Pick<ListSyncActivity, "execute">`,
  `queryActivity: Pick<QueryActivityReader, "snapshot">`,
  `getIndexingActivity: Pick<GetIndexingActivity, "execute">`,
  `getUsageSummary: Pick<GetUsageSummary, "execute">`,
  `clock: { now(): Date }` (required, injected).
- CASL: new subject `Activity`. `can("read", "Activity")` for BOTH roles, in the unconditional
  block of `domain/authorization.ts` next to `read ConnectorHealth`/`read LlmUsage`.
  **Justification:** the precedent is not admin-only. Connector health and LLM usage (the two
  sources this snapshot aggregates) are both readable by members; the snapshot adds only
  tenant-scoped counts and latencies, no query text, no document content, no user identity. Making
  Home's numbers admin-only would show a member a Home that is poorer than the Connectors and LLM
  usage screens already available to them. There is no mutation, so no `manage` ability.
- `assertCan(defineAbilityFor(role), "read", "Activity")` is the first statement of `execute`.
  The tenant id comes only from the resolved session (never a query param), so cross-tenant reads
  are impossible by construction. Every module read is also tenant-keyed on its own side.
- **Failure isolation (architecture rule 12).** `execute` runs the four reads with
  `Promise.allSettled`. Each read is also wrapped in `withTimeout` from `@knowhow/timeouts` at
  `ACTIVITY_SOURCE_TIMEOUT_MS = 2000`. A rejected or timed-out source yields `null` for exactly its
  block and one `console.error("accounts: activity block failed", { tenantId, block, error })`
  (`block` is one of `"syncs" | "queries" | "indexing" | "llm"`). `ForbiddenError` from the CASL
  check is the only thing `execute` throws. The two in-process reads are synchronous; they are
  wrapped in try/catch inside the same `allSettled` shape so the structure is uniform.
- **Load bound.** Many open Home tabs poll every 10 s. `GetActivity` memoizes the assembled result
  per `tenantId` for `ACTIVITY_CACHE_TTL_MS = 5000` (a `Map<tenantId, {at, promise}>`, evicting
  expired entries on write, capped at 1000 entries), single-flighting concurrent callers onto one
  promise, so DB load is at most about one chunk-count plus one usage-summary query per tenant per
  5 s regardless of tab count. `generatedAt` is the assembly time of the cached value. A cached
  result is keyed by tenant only; the CASL check runs before the cache lookup for every call.
- Handler: `packages/accounts/src/adapters/http/activity-handlers.ts`, `handleGetActivity(req,
  res, ctx)`, copying `connector-health-handlers.ts`'s template (resolve session, execute, map
  DTO, `sendJson`). Route registered in `accounts-http-server.ts` next to
  `/api/accounts/connectors/health`: `GET /api/accounts/activity`. No rate-limit bucket (the cache
  is the bound). Logs `console.error("accounts: activity read failed", { tenantId, actorUserId,
  error })` on a 503, matching `connector health read failed`.
- `GetActivityDeps`/`ActivityRouteContext` are added to the accounts HTTP deps type the same way
  `connectorHealth` was.
- **Composition (rule 5).** `apps/server/src/main.ts` constructs one `InMemorySyncActivity` (passed
  to `SyncContainer` as `syncActivity` and to `new ListSyncActivity`), one `InMemoryQueryActivity`
  (passed to `new Search({ ..., queryActivity })` and to `GetActivity`), a `PgIndexingActivityReader`
  wrapped in `GetIndexingActivity`, and the existing `GetUsageSummary`, then builds `GetActivity` and
  hands it to the accounts HTTP deps. If `ACTIVITY_ENABLED=false` (Decision 6), none of the
  recorders is constructed and the route is not registered. No other file outside the four modules
  and `accounts` changes.

### 4. Admin Home (the UI)

`packages/admin/src/screens/dashboard/DashboardScreen.tsx` keeps its connector-health block
unchanged and gains an "Activity" section above it (what is happening now outranks the health summary), in a new component
`packages/admin/src/screens/dashboard/ActivityPanel.tsx` (the screen stays a thin composer).
`api/client.ts` gains `getActivity(deps): Promise<GetActivityResponse>`, same shape as
`getConnectorHealth`. A hook `packages/admin/src/lib/use-activity-poll.ts` owns the loop.

- **Polling.** The first fetch runs on mount. Then every 10 s via a `setTimeout` chain (not
  `setInterval`), scheduled only after the previous request settles, so slow responses never
  overlap. The loop pauses while `document.hidden` (a `visibilitychange` listener cancels the timer;
  on becoming visible it fetches immediately, then resumes the 10 s cadence) and stops on unmount
  (clears the timer, ignores in-flight results through the existing request-generation guard in
  `use-async-section.ts`). On a failed poll the delay backs off: 10 s -> 20 s -> 40 s -> 60 s cap,
  reset to 10 s on the next success. Between failures the last good snapshot stays on screen,
  dimmed, with the text "Last updated HH:MM:SS. Retrying." The backoff means a down server is
  hit at most once a minute per tab, and there is no error toast per tick. The poll interval,
  backoff steps and clock are injected into the hook (defaults above) so tests drive them with
  fake timers, with no real sleeps.
- **A null block** (server-side isolation) renders that tile as "Unavailable" with the DS muted
  `Text`, never as 0. An empty `syncsInFlight` renders "No syncs running". The panel shows a
  one-line caption: "Queries and running syncs are counted since the server last started."
  (the in-memory reset must not be a surprise).
- **Layout (matches the existing dashboard language).** `Heading size="lg" as="h2"` "Activity"
  inside the screen's existing `Stack gap="lg"`; `Row`/`Stat`/`StatLabel`/`StatValue` tiles for
  queries (per minute, per hour, errors, p50, p95), indexing (chunks 1 h, 24 h) and LLM (calls,
  tokens, cost via the existing `format-currency.ts`/`format-number.ts`); running syncs as a
  `ds-table` (`Table`/`TableRow`/`TableCell`, same primitives as `ConflictsPanel`) with columns
  Connector, Container, Mode, Started (via `format-date.ts`), Pages. Mode/cadence is a `Badge`
  that always carries text (`neutral` tone; there is no color-only state). Skeleton on first load,
  `Alert tone="danger"` plus a Retry `Button` only when the very first load fails (no snapshot to
  show). Semantic tokens only (`var(--ds-color-semantic-*)`, `--ds-spacing-*`), no raw values, under
  the existing `data-ds="knowhow"` scope; follow `_synthesisui/ds/knowhow/v3/GUIDE.md`. No chart in
  v1 (non-goal: history).
- **Accessibility.** Live updates must not make a screen reader chatter every 10 s. The tile grid
  is NOT an `aria-live` region. One visually-hidden `role="status"` `aria-live="polite"` element
  carries a short summary ("3 syncs running, 12 queries in the last minute, 0 errors") that is
  re-rendered only when a derived announcement key changes: sync count, error count crossing from
  0 to >0 or back, or a block flipping to/from Unavailable. Pure numeric churn (query count, chunk
  count, latency) never changes the key. A visible "Updated HH:MM:SS" caption is plain text, not
  live. Pausing when hidden also means no announcements while the tab is in the background.
  Tables get a caption and header scope like `ConflictsPanel`. Reduced motion: no animation is
  introduced.
- **Auth.** Both roles see the panel (Decision 3). A 401 follows the existing client behavior
  (redirect to login) and stops the loop.

### 5. Privacy and security constraints (normative)

- **No query text, ever.** Not in the recorder port (Decision 2b), not in any log line, not in the
  DTO, not in an error. A unit test asserts the recorder's `record` argument type has exactly three
  keys by exercising it with a sentinel and checking the stored/returned state cannot contain it;
  the handler's logs carry only tenant/actor ids and the error.
- **Tenant isolation.** Session-derived tenant id only; each of the four sources is tenant-keyed;
  the cache is tenant-keyed; a unit test records samples for tenant A and B and asserts A's
  snapshot never changes with B's activity, for the recorder, the registry and the wrapper.
- `last_error`-style strings are not part of this DTO at all (no free text leaves the server).
- `connectorInstance`, `containerKey` and `source` are config identifiers the tenant already sees
  on the Connectors screen; the registry stores no credentials, cursors or document ids.

### 6. Observability, kill switch and rollout

- **Kill switch:** `ACTIVITY_ENABLED`, read at boot, `enabledUnlessLiterallyFalse` convention
  (default on), in a new `apps/server/src/config/activity.config.ts` under its own namespace (rule
  13), documented next to `ADMIN_UI_ENABLED`. Off means: no recorders constructed (so the hot path
  pays nothing), the route returns `404`, and the Home panel treats a 404 as "feature off" and
  hides the Activity section silently (not an error). Toggling needs a restart. This is the only
  flag; per-block flags are rejected as ceremony.
- **Operational signals.** The block-failure and read-failure `console.error` lines above are the
  logs. The existing OTel instruments are untouched. No new metric.
- **Post-deploy check.** The same minimal smoke step `spec-connector-health.md` Decision 8 uses:
  call `GET /api/accounts/activity` against the fixture tenant and assert `200` with all four
  blocks non-null.
- **Rollout order (each step independently shippable):** (1) the four module ports and adapters
  with unit tests, behind `ACTIVITY_ENABLED`; (2) `accounts` use case, CASL, route; (3)
  `composition root` wiring; (4) admin panel. Steps 1-3 are invisible until step 4. Rollback is
  `ACTIVITY_ENABLED=false` plus restart, or `git revert` of the panel alone.
- **Known limits (documented, accepted):** counts reset on restart; two server replicas would each
  show a partial view; `lastMinute` is the previous full minute, so it lags by up to 60 s; p50/p95
  are bucketed approximations; chunk counts include re-created chunks of re-indexed documents.

## Test plan (rule-testing pyramid; the ratio is unit-heavy by design)

**Unit (the majority; ports faked, fake clocks, no sleeps):**

- `InMemorySyncActivity`: begin/pageDelivered/end lifecycle, `end` idempotent and unknown-id safe,
  tenant isolation, sort order, stale entry dropped after `staleAfterMs`, cap eviction, `listInFlight`
  returns plain copies (mutating the result does not change the registry).
- `SyncContainer` with a faked `SyncActivityRecorder`: `begin` once per run with the right
  `source`/`mode`/`cadence`; `pageDelivered` once per delivered page; `end` called on ok,
  quarantine, reschedule, throttle and thrown-error exits; a throwing recorder never changes the
  run's outcome.
- `InMemoryQueryActivity`: minute rollover, `lastMinute` is the previous full bucket, 60-bucket
  expiry (a sample 61 minutes old is gone), error counting, percentile bucket boundaries
  (including the `+Inf` clamp and `null` when empty), LRU tenant cap, tenant isolation.
- `Search.execute` with a faked `QueryActivityRecorder`: success records `failed: false`; a throw
  records `failed: true` and rethrows the original error; a degraded success is `failed: false`; a
  throwing recorder does not mask the result or the error; the recorded sample contains no query
  text.
- `GetIndexingActivity`: delegates, rejects an unusable tenant.
- `GetActivity`: CASL (both roles allowed, an unknown role rejected), happy-path assembly including
  the LLM reduction (`costLastHour` null when any row is null, 0 when no rows, tokens summed), each
  of the four sources failing independently yields `null` for only that block and one log line, a
  hanging source times out to `null`, the 5 s cache serves a second call without re-reading and
  expires after the TTL, concurrent calls single-flight, cache is tenant-keyed.
- `activity-handlers`: 401/403/503/200 mapping, `no-store` header, DTO field mapping, no extra
  fields, tenant from session only.
- `use-activity-poll` and `ActivityPanel` (testing-library, fake timers): polls every 10 s, pauses
  while hidden and refetches on becoming visible, backoff 10/20/40/60 s and reset on success, stops
  on unmount, null-block tile renders "Unavailable", empty vs null sync lists, announcement text
  changes only on the announcement key (numeric churn leaves the live region untouched), first-load
  failure shows Retry, 404 hides the section.

**Integration (few, one per real adapter, real Postgres on the dedicated test DB per rule 10):**

- `PgIndexingActivityReader`: seeds chunks with `created_at` at 30 min, 5 h and 30 h ago for two
  tenants; asserts counts per tenant (RLS isolation) and that a document whose `updated_at` was
  touched with no new chunk adds nothing.
- The `GET /api/accounts/activity` route through the real `accounts` HTTP server with in-memory recorders and
  a real session: 200 shape, 401 without a session, tenant B's session never sees tenant A's sync.

**E2E (one):** `apps/server/src/__tests__/` gets one test: start a faked slow connector sync for a
tenant, issue one search, call `GET /api/accounts/activity` over HTTP as that tenant's member, and
assert the sync is listed, `queries.lastHour >= 1`, and the response contains none of the search
text. (Follows the existing `m1x-*.e2e.test.ts` naming and public-entry-point-only rule.)

Integration tests may fail in a sandbox without database credentials or with a stale `dist/`; that
is an environment limit, not a spec defect.

## Work split (four implementers, disjoint packages)

1. `connectors/runtime`: Decision 2a (port, adapter, use case, `SyncContainer` hooks, barrel, tests).
2. `search` + `indexing`: Decisions 2b and 2c (ports, adapters, `Search` hook, migration, barrels,
   tests).
3. `accounts` + `apps/server`: Decision 3 (use case, CASL, DTOs in `contract.ts`, handler, route,
   config, composition wiring, tests). Depends on the exact port names in 2a-2c and the DTOs in 1.
4. `admin`: Decision 4 (client function, poll hook, `ActivityPanel`, `DashboardScreen` wiring,
   tests). Depends only on the DTOs in Decision 1.

## Note 2026-12-30: audit events

Activity is unchanged. An installed plugin may additionally record audit events; see `docs/tenant-guides/audit-export.md`.
