# LLM Usage & Cost Dashboard (Admin) — Implementation Plan

**Status: Proposed.** Sequences `docs/specs/spec-llm-usage-dashboard.md` (Status: Draft) into 7
work packages (WP1–WP7), one per PRD Build Unit plus a closing verification/amendments package.
This plan decides nothing the PRD, `docs/rules/architecture.md`, or `docs/rules/rule-testing.md`
already decided — where this plan and the PRD disagree, the PRD wins; where any document and the
two rules docs disagree, the rules win. A small number of implementation-mechanism gaps the PRD
doesn't reach (module-graph wiring, exact placement of the spike-detection function, CSV-stream
plumbing) are resolved below as flagged assumptions, not silent guesses — see "Assumptions this
plan makes."

**What this builds.** Makes `llm-usage/app`'s already-built, already-tested, zero-consumer
`GetUsageSummary`/`GetTotalCost` reachable by a tenant, plus a new row-level read
(`ListUsageEntries`) neither has today, through a new `/admin/llm-usage` screen: KPI stats, three
Recharts charts, a filterable/paginated drill-down table, an error/spike "needs attention"
signal, and a bounded CSV export. No new tables, no schema migration — every deliverable is new
ports/use-cases/routes/UI over `llm_usage_log`, which already carries every column this needs.

## 0. Instructions to the implementing agent

Read these before writing any code, in this order:

1. `docs/rules/architecture.md` and `docs/rules/rule-testing.md` — binding on this repo.
2. `docs/specs/spec-llm-usage-dashboard.md` in full — this plan sequences it, it does not
   restate its rationale. Decision numbers (`Decision 1`–`Decision 7`) referenced below are its
   sections.
3. `docs/adr/0005-admin-webapp-package.md` — confirmed below (§1, item 6) to need no further
   amendment; read it anyway so the nav-shell mechanism (`AppShell`, `NAV_ITEMS`) is understood
   before WP6.

Reference implementations — you will mirror these, not invent new shapes:

- `packages/llm-usage/src/app/get-usage-summary.ts:17-32` and `get-total-cost.ts:9-22` — the
  exact `TenantResolver.resolve` → delegate-to-port shape `ListUsageEntries` (WP1) copies.
- `packages/accounts/src/app/get-connector-health.ts:26-33` — the exact thin
  authorize-then-delegate wrapper shape (`assertCan(defineAbilityFor(actingRole), "read",
  "<Subject>")` then delegate) all four new `accounts/app` use cases (WP2) copy. Not
  `get-webhook-container-health.ts` — that one gates on `manage`, not `read`.
- `packages/accounts/src/adapters/http/connector-health-handlers.ts:86-126` — the literal
  GET-route handler template (resolve session → try/catch → structured `console.error` on
  failure → `execute()` → map DTO → `sendJson`) every new handler in WP2 copies in structure.
  `handleExportLlmUsageCsv` is the one handler that deliberately does **not** copy this
  (`sendJson` returns one whole body; the export streams — see Assumption A4).
- `packages/accounts/src/adapters/http/rate-limiter.ts:77` (`CONNECTOR_ACTION_TENANT_LIMIT`) and
  `accounts-http-server.ts:414` (its instantiation) — the exact pattern
  `LLM_USAGE_EXPORT_TENANT_LIMIT` (WP2) copies.
- `packages/accounts/src/adapters/http/connector-health-handlers.integration.test.ts` — the real
  `node:http`-socket, real-`fetch`, faked-use-case integration test pattern WP2's route tests
  copy.
- `packages/accounts/src/adapters/http/webhook-handlers.test.ts:1021-1078` — the exhaust-then-429
  rate-limit test pattern (`WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT`) `LLM_USAGE_EXPORT_TENANT_LIMIT`'s
  test copies. (Not lines 816-876 — that range covers an unrelated disable-route test; verified
  by direct read during this plan's review pass.)
- `packages/admin/src/screens/connectors/connector-health-rules.ts` — a pure "needs-attention"
  predicate module already extracted specifically to prevent drift between the health computation
  and its rendering — the direct structural precedent WP3's `needs-attention.ts` (Assumption A2)
  follows, even though the spike-detection math itself is new logic, not a duplicate.
- `packages/admin/src/screens/dashboard/DashboardScreen.tsx:61-171` — the independent
  per-section `load*`/`Skeleton`/`Alert tone="danger"`+Retry/`Stat` pattern WP3's KPI section and
  every chart section in WP3/WP4 copy.
- `packages/admin/src/screens/conflicts/ConflictsPanel.tsx` — the `Table`/`TableCell`/
  `TableCellHead`/`TableRow`, never-color-only `Badge`, and `EmptyState`/`Pagination` pattern
  WP4's drill-down table copies.
- `packages/admin/src/screens/connectors/ConnectorsPanel.tsx` — `SortableHeader<C>` (the
  generic sortable-column component, in the ~135-163 range) and its usage example (~477-480) —
  the exact sortable-column pattern WP4's table's Should-priority sort columns copy (see PRD
  Scope's cut-order: cut first under time pressure).
- `packages/admin/src/screens/members/MembersScreen.tsx:226-237` — the `Select`+`SelectChevron`
  filter-control pattern WP4's provider/model/callSite/status filters copy.
- `packages/admin/src/shell/AppShell.tsx:59,68,184` — `NAV_ITEMS`'s shape (including the
  optional `role` field the admin-only "OAuth clients" entry at line 68 uses) and
  `visibleNavItems`'s filter (line 184) WP6 appends a `role`-less entry to.
- `packages/admin/src/api/client.ts:131-175,305-307` — `apiGet`'s shape and the
  one-function-per-endpoint pattern (`getConnectorHealth`, lines 305-307) every new
  `/llm-usage/*` client call copies.
- `apps/server/src/__tests__/m6-connector-health.e2e.test.ts` — the real-Postgres,
  ephemeral-port, real-`fetch`-driven E2E boot pattern (rule-testing rule 8) WP7's new
  `m12-llm-usage-dashboard.e2e.test.ts` copies.

Rules of engagement:

- **Do not re-decide anything in "Decisions carried forward from the PRD" or "Assumptions this
  plan makes" below.** If you believe one is wrong, stop and raise it — do not silently deviate.
- **Work the packages in order, WP1 → WP7.** Each has an acceptance check; do not start the next
  before the current one's checks pass, except WP3/WP4 whose chart/table work may overlap once
  WP3's loading/error scaffolding exists (WP4 explicitly depends on WP3 reusing that scaffolding,
  not on WP3's charts being pixel-complete first).
- Verification commands (run from repo root):
  - `pnpm run typecheck` — backend project build (`tsc -b`).
  - `pnpm run test:unit` — unit suite (`vitest.config.ts`, node env).
  - `pnpm run test:integration` — integration + E2E (`vitest.integration.config.ts`; needs
    compose Postgres + Doppler env; locally: `just dev` in one terminal, then `just
    test-integration`).
  - `pnpm run lint:boundary` — dependency-cruiser over `packages apps`, enforcing
    `tools/module-graph.json`'s allowed-edge graph (architecture rule 14).
  - `pnpm --filter @knowhow/admin run test` / `run build` — the SPA's own jsdom Vitest config
    and `tsc --noEmit && vite build`.
  - `just test` — the full local gate, cheapest-first.

---

## 1. Ground truth (verified against the filesystem)

| Piece | Status | Verified facts |
|---|---|---|
| `UsageQuery` port | Exists, read-summary-only | `packages/llm-usage/src/domain/usage-query.ts:44-47` — `summarize`/`totalCost` only. **No `listEntries` today** — WP1 adds it. |
| `UsageRangeOpts`/`UsageSummaryOpts`/`UsageSummaryRow`/`TotalCostResult` | Exist | `usage-query.ts:14-42`. No `UsageLogEntry`/`UsageEntryPage`/`UsageEntryFilters` types exist yet — WP1 adds them per PRD Decision 1's exact shapes. |
| `GetUsageSummary`/`GetTotalCost` | Exist, unconsumed | `packages/llm-usage/src/app/get-usage-summary.ts:17-32`, `get-total-cost.ts:9-22`. Both validate via `TenantResolver.resolve` then delegate — the template WP1's `ListUsageEntries` copies. |
| `CallSite` union | Exists, 9 literals | `packages/llm-usage/src/domain/call-site.ts:31-40`. (Its own header comment claims 8 — stale, pre-existing, out of this plan's scope to fix.) |
| Postgres adapter | Exists, no `listEntries` | `packages/llm-usage/src/adapters/postgres/pg-usage-query.ts`, class `PgUsageQuery` (line 44), constructor `(pools: TenantPoolMap, tenantResolver: TenantResolver)`. `summarize`/`totalCost` at lines 50-85/87-114, both via `withTenantScopedConnection`. WP1 adds `listEntries` the same way. |
| `llm_usage_log` schema | Every needed column exists | `packages/llm-usage/src/adapters/postgres/migrations/0001_create_llm_usage_log.sql:18-35` — `id, tenant_id, provider, model, host, call_site, input_tokens, output_tokens, cached_input_tokens, cost_usd, latency_ms, status, error_type, created_at` all present. No migration needed. |
| RLS | Confirmed | `0001_create_llm_usage_log.sql:37-40` — `ENABLE`/`FORCE ROW LEVEL SECURITY`, `tenant_isolation` policy. |
| Index | Confirmed for summary reads; gap for `status` filter | `idx_llm_usage_tenant_time (tenant_id, created_at DESC)` at line 42 covers the PRD's 2s p95 summary/KPI target as claimed; `idx_llm_usage_tenant_model` (43)/`idx_llm_usage_tenant_site` (44) cover WP1's `provider`/`model`/`callSite` filters. **No index covers a `status` filter** — WP1 adds `idx_llm_usage_tenant_status` (Assumption A8) so a `status='error'` filter over a 90-day range on a high-volume tenant stays cheap without needing a rate limit on `/llm-usage/entries` (found in plan-review's security pass, not in the PRD). |
| `accounts/app` read-wrapper template | Exists | `packages/accounts/src/app/get-connector-health.ts:26-33` — `assertCan(defineAbilityFor(input.actingRole), "read", "<Subject>")` then delegate. |
| CASL | Established pattern | `packages/accounts/src/domain/authorization.ts` — `defineAbilityFor` (line 120), unconditional `read` grants for both roles at lines 122-138 (e.g. `can("read", "ConnectorHealth")`, line 134), admin-only block starts line 139. New `can("read", "LlmUsage")` goes in the unconditional block; no `manage` rule (PRD Non-goals). |
| Rate limiter | In-memory, established pattern | `rate-limiter.ts:86-110` (`TokenBucketRateLimiter`), `CONNECTOR_ACTION_TENANT_LIMIT` at line 77, instantiated `accounts-http-server.ts:414` via `deps.rateLimiters?.<key> ?? new TokenBucketRateLimiter(...)`. `CONNECTOR_ACTION_TENANT_LIMIT` guards mutating routes only — the read-only connector-health routes carry **no** limiter, matching the PRD's claim that only the export route needs one. |
| Route-handler template | Exists | `connector-health-handlers.ts:86-126` (`handleGetConnectorHealth`) — resolve session → try/catch → `console.error("accounts: connector health read failed", {...})` → `execute()` → map DTO → `sendJson`. `mapUseCaseError` (86-91) maps `ForbiddenError` → 403, else → 503. |
| Route registration | No router library | `accounts-http-server.ts` — flat sequential `if (url.pathname === "..." && method === "GET") {...; return;}` blocks starting line 583; existing connector-health routes at lines 782-789. New `/llm-usage/*` routes append the same way, grouped near that block. |
| `packages/admin` dashboard/table patterns | All exist | `DashboardScreen.tsx:61-171` (independent per-section load/Skeleton/Alert+Retry/Stat); `ConflictsPanel.tsx` (Table/Badge-never-color-only/EmptyState/Pagination); `ConnectorsPanel.tsx` (`SortableHeader<C>`, ~135-163 range, usage ~477-480); `MembersScreen.tsx:226-237` (`Select`+`SelectChevron` filter). |
| `NAV_ITEMS` | Exists, supports `role` | `AppShell.tsx:59` (array), line 68 (`role: "admin"` example on "OAuth clients"), line 184 (`visibleNavItems` filter: `item.role === undefined \|\| item.role === viewerRole`). A new role-less "LLM Usage" entry is visible to both roles automatically. |
| Recharts | **Not yet a dependency** | Full read of `packages/admin/package.json` — only `@knowhow/ui`, `@knowhow/accounts`, `react`, `react-dom`. WP3 adds it (design-system-sanctioned per PRD, first real exercise of the pattern). |
| Admin API client | Exists | `client.ts:131-175` (`apiGet`), `:305-307` (`getConnectorHealth` as the one-function-per-endpoint example new `/llm-usage/*` calls copy). |
| `tools/module-graph.json` | `llm-usage` NOT yet an allowed `accounts` dependency | Line 3: `"llm-usage": ["tenancy"]`. Line 6: `"accounts": ["tenancy", "identity", "licensing", "connectors-webhook", "connectors-runtime", "indexing", "wiki"]` — no `"llm-usage"`. WP2 must add it or `pnpm run lint:boundary` fails the moment `accounts/app` imports `ListUsageEntries`. |
| Integration/E2E test precedents | Confirmed | Real-Postgres: `packages/llm-usage/src/adapters/postgres/llm-usage.integration.test.ts` (applies real migrations, no mocks). Real-HTTP-socket: `connector-health-handlers.integration.test.ts` (faked use cases, real `fetch`). Full E2E: `apps/server/src/__tests__/m6-connector-health.e2e.test.ts`. Next free E2E slot: `m12-llm-usage-dashboard.e2e.test.ts` (existing files run `m1`…`m11`, no `m12` yet). |
| `docs/adr/0005-admin-webapp-package.md` | No further amendment needed | Full read (139 lines) — its 2026-08-08 nav/dashboard-shell amendment (lines 121-138) describes the shell *mechanism* only; no fixed nav-entry list to update. Confirms PRD's claim. |

---

## 2. Decisions carried forward from the PRD (not re-decided here)

Verbatim references — implement exactly as decided, do not vary:

- **Decision 1**: `llm-usage/domain`'s `UsageQuery` gains one new method, `listEntries` (not a
  new port — same consumer relationship). New types `UsageEntryFilters`, `ListUsageEntriesOpts`,
  `UsageLogEntry`, `UsageEntryPage` per the PRD's exact shapes. `llm-usage/app` gains
  `ListUsageEntries`, following `GetUsageSummary`'s exact shape. CSV export reuses this same
  port via repeated cursor-following calls — never a second port, never materializing the full
  result set in memory.
- **Decision 2**: `accounts/app` gains four thin wrappers — `GetLlmUsageSummary`,
  `GetLlmTotalCost`, `ListLlmUsageEntries`, `ExportLlmUsageCsv` — each
  `assertCan(ability, "read", "LlmUsage")` before delegating. New CASL subject `LlmUsage`:
  `read` granted to **both** `admin` and `member`; no `manage` rule exists (nothing here
  mutates).
- **Decision 3**: Four new `GET` routes under `accounts/adapters/http` — `/llm-usage/summary`,
  `/llm-usage/total-cost`, `/llm-usage/entries`, `/llm-usage/entries/export.csv` — session-cookie
  authenticated. The first three are unrate-limited (single bounded query, ≤90-day range,
  ≤50-row page). `export.csv` is rate-limited by a new `LLM_USAGE_EXPORT_TENANT_LIMIT` bucket
  (capacity 5, refill 1/60s), a *different* threat model (self-inflicted Postgres load from
  repeated multi-page cursor-following) than `CONNECTOR_ACTION_TENANT_LIMIT`'s third-party-load
  rationale — do not reuse that bucket.
- **Decision 4**: date-range picker defaults to last 7 days, hard-capped at 90 days, enforced
  both client-side (picker disables wider selection) and server-side (`400` on `to - from > 90
  days`, never silently truncated) on every date-range-accepting route. CSV export inherits the
  table's active range — no second, separately-configured cap.
- **Decision 5**: "needs attention" = two independent signals, never conflated: (a) exact
  `status = 'error'` row count, no threshold; (b) a day flagged if its `cost_usd` exceeds 2× the
  mean of its trailing 7 calendar days (a day with zero calls counts as `cost_usd = 0` in that
  mean, **not excluded** from the denominator), evaluated only once a tenant has ≥7 calendar
  days of history since its first-ever call, falling back to `callCount` as the spike basis if
  every trailing-week cost value is zero/`null`. Both signals are computed from data already
  fetched for the time-series chart/table — no separate read path.
- **Decision 6**: three Recharts charts (time-series combo line/bar; call-site breakdown;
  provider/model breakdown), themed via `--ds-color-series-1..5`. Every chart is paired with the
  table it visualizes (the accessibility fallback and the "investigation" mechanism both). Chart
  clicks filter the drill-down table; spike/error markers are never color-only.
- **Decision 7**: drill-down/export table reuses `Table`/`TableRow`/`TableCell`
  (`ConflictsPanel`'s primitives). `status='error'` rows get a `danger` `Badge` ("Error" +
  `errorType`); `success` rows get a `neutral` `Badge` ("OK") — deliberately not `success`/green.
  Filters (`provider`/`model`/`callSite`/`status`) are `Select` controls above the table, equally
  reachable by chart click or manual selection. Cursor-paginated beyond 50 rows, one "Next"
  control, no page numbers.
- **Non-Functional Requirements**: 2s p95 render target for summary/KPI/chart reads and the
  drill-down table's first page (existing index covers the query shape, no new index needed);
  CSV export streams its first byte within 2s; no new failure mode beyond a normal read
  timing/erroring; a truncated CSV export is only detectable by a missing trailing footer row
  (written only after the cursor is fully exhausted); `console.error("accounts: llm usage read
  failed", {tenantId, actorUserId, route, error})` on any unhandled route failure, matching
  `spec-connector-health.md`'s logging posture exactly; no feature flag anywhere in
  `packages/admin`/`packages/accounts` today, and this PRD doesn't introduce one — rollback is a
  plain `git revert`.

---

## 3. Assumptions this plan makes (flagged, not decided by the PRD)

Sequencing/implementation-mechanism calls this plan is making so work can proceed — each is
small, reversible, and consistent with an existing pattern already accepted elsewhere in this
exact codebase. Challenge any of these before WP1 if they seem wrong; none are architecturally
significant enough to warrant an ADR.

- **A1 — Module-graph edge.** `tools/module-graph.json`'s `"accounts"` entry (line 6) gains
  `"llm-usage"`. Purely additive, mirrors how `connectors-runtime` was added for connector
  health.
- **A2 — Spike-detection placement.** The PRD itself leaves this open ("packages/admin or
  accounts/app, wherever computed" — Testing / Key Scenarios). This plan places the
  spike-detection formula (Decision 5b) and the error-count derivation (Decision 5a) as a pure
  function in `packages/admin/src/screens/llm-usage/needs-attention.ts`, operating on the
  `UsageSummaryRow[]`/`UsageLogEntry[]` the dashboard has already fetched — **not** in
  `accounts/app`. Rationale: it needs no new read (Decision 5's own "computed from data already
  fetched" principle), and a plain client-side function with no I/O is exactly what architecture
  rule 6 says to skip port/adapter ceremony for. Considered and rejected: `accounts/app` — that
  would mean importing `UsageSummaryRow`/`UsageLogEntry` shapes purely to run a display-only
  computation with no other backend consumer and no persistence, more ceremony for the same
  single-consumer reality, not less. Also considered and rejected: `llm-usage/domain` — the
  formula is itself flagged by the PRD as "assumption pending validation" against real usage
  data; landing it inside an enforced module before that validation happens would make the
  eventual tuning pass touch a module boundary instead of one file. If a second consumer (e.g. a
  future alerting feature, named in Non-goals as a plausible follow-up) ever needs this same
  formula, that's the trigger to extract it into a real module — this repo's own established
  "extract on the second real consumer" norm (`crypto`/`net-guards`/`lazy-load`/`framing`), not
  before. The corollary: the "7 extra trailing days" the
  spike baseline needs (Decision 5's own note that this range "is never rendered as its own
  row") is a **client-side query-parameter concern** — `packages/admin`'s fetch to
  `GET /llm-usage/summary` requests `from = visibleRangeStart - 7 days`, and `needs-attention.ts`
  trims those extra day-rows out of what's rendered while still using them in the trailing mean.
  This keeps `GetLlmUsageSummary`/`GetUsageSummary` themselves unaware of "spike" as a concept at
  all — they stay a generic grouped-range read, matching their existing, already-tested shape.
- **A3 — No wrapper-name collision.** Unlike connector-health's collision (which forced
  `GetAccountWebhookContainerHealth`/`RetryAccountConnectorSync`-style renames), none of this
  PRD's four `accounts/app` wrapper names (`GetLlmUsageSummary`, `GetLlmTotalCost`,
  `ListLlmUsageEntries`, `ExportLlmUsageCsv`) collide with `llm-usage/app`'s own exported class
  names (`GetUsageSummary`, `GetTotalCost`, `ListUsageEntries`) or with each other's barrels —
  verified by reading both packages' current exports. Use the PRD's literal names unmodified.
- **A4 — CSV streaming mechanism.** Every existing `accounts-http-server.ts` route responds via
  `sendJson` (one whole body, one `res.end(json)` call) — there is no existing streaming-response
  precedent in this file. `handleExportLlmUsageCsv`:
  1. Resolves the session and runs `assertCan(..., "read", "LlmUsage")` **before** calling
     `res.writeHead(...)` — the CASL check and the rate-limiter check (Decision 3) both complete
     before any byte is written, so an unauthorized/rate-limited caller still gets a normal
     403/429 JSON error body via the existing `sendJson` path, never a 200 with a truncated
     stream. (Not exploitable today since `read LlmUsage` is unconditional for both roles, but
     stated explicitly so it can't silently drift if that ever changes.)
  2. Builds the `Content-Disposition` filename from the **parsed, validated** `from`/`to` `Date`
     values (re-serialized as `YYYY-MM-DD`), never the raw query-string bytes — precluding
     header-injection via a crafted `from`/`to` parameter.
  3. `res.writeHead(200, { "Content-Type": "text/csv", "Content-Disposition": '...' })`, then one
     `res.write(csvChunk)` per page as `ExportLlmUsageCsv` cursor-follows `ListUsageEntries`
     internally (Decision 1), then `res.write(footerRow)` only after the cursor is exhausted,
     then `res.end()`.
  4. **Two distinct failure paths, both logged.** A thrown error mid-stream (e.g. `listEntries`
     rejects) is caught by the handler's own try/catch: `res.end()` is called without the footer
     row (Decision/NFR's documented truncation signal) and `console.error("accounts: llm usage
     export failed mid-stream", {tenantId, actorUserId, error})` is logged. A **client-initiated
     disconnect** (the browser aborts the download) does *not* throw into that try/catch — Node
     surfaces it as a `close`/`error` event on `res`/`req` instead. The handler explicitly listens
     for `res.on("close", ...)` (fired whenever the response ends, checked against whether the
     footer was written) and logs `console.error("accounts: llm usage export client disconnected
     before completion", {tenantId, actorUserId})` when it fires before the footer — without this,
     a dropped connection produces zero operator signal at all (found in plan-review's
     observability pass, not in the PRD). Both paths converge on the same user-visible signal (a
     missing footer row, per the PRD's Reliability NFR) but only the explicit listener gives an
     operator any signal for the disconnect case.
- **A5 — Rate-limiter constant and wiring.** `LLM_USAGE_EXPORT_TENANT_LIMIT = { capacity: 5,
  refillPerSecond: 1/60 }` defined in `rate-limiter.ts` beside `CONNECTOR_ACTION_TENANT_LIMIT`
  (~line 77); instantiated in `accounts-http-server.ts` following the exact `deps.rateLimiters?.
  llmUsageExportTenant ?? new TokenBucketRateLimiter(LLM_USAGE_EXPORT_TENANT_LIMIT, clock)`
  pattern already used at line 414, keyed `tenant:<id>` per the existing convention.
- **A6 — CSV field-escaping scope.** Per the PRD's own Privacy/compliance note, every string
  field in a `UsageLogEntry` row (`provider`, `model`, `host`, `callSite`, `status`, `errorType`)
  is a fixed, knowhow-set enum-like value, never third-party or user-supplied free text — so
  standard RFC 4180 comma/quote/newline escaping (already required by Decision 1/3's test
  coverage) is sufficient; no leading-`=`/`+`/`-`/`@` spreadsheet-formula-injection guard is
  needed today, unlike a CSV export of genuinely free-text fields elsewhere in this system. Flag
  this explicitly rather than silently omitting it, so it's a considered decision if a future
  field ever becomes free-text.
- **A8 — New index for the `status` filter.** `idx_llm_usage_tenant_status (tenant_id, status,
  created_at DESC)`, added by WP1 (see §1's Ground truth Index row). The PRD's NFR claims "the
  existing `idx_llm_usage_tenant_time` index already covers the query shape — no new index
  needed," which is true for the summary/KPI reads it was written about, but doesn't cover
  `ListUsageEntries`'s `status`-filtered case, which has no covering index today. Adding one here
  is what lets `/llm-usage/entries` legitimately stay unrate-limited (Decision 3's own "single
  bounded query" framing) rather than needing a new rate-limit bucket for a route the PRD
  explicitly reasoned should not need one.
- **A9 — Server-side cap on `ListUsageEntriesOpts.limit`.** The PRD's `ListUsageEntriesOpts`
  type declares `limit: number` with no stated maximum (Decision 1), and the "≤50-row page"
  framing that justifies `/llm-usage/entries` carrying no rate limit (Decision 3, NFR) is a UI
  convention only — nothing in the PRD's own port/route shape stops a direct API caller from
  requesting `limit=100000`. `ListUsageEntries` (WP1) rejects `limit > 50` with a typed error the
  HTTP layer (WP2) maps to `400`, the same enforcement shape Decision 4 already uses for the
  90-day range cap — closing the gap between what the UI sends and what the route actually
  allows (found in plan-review's security pass, not in the PRD).

---

## WP1 — Read ports (`llm-usage/domain`, `llm-usage/app`, `llm-usage/adapters/postgres`)

**PRD Build Unit 1. Risk: low (stated). No dependency.**

**Why first:** every other unit reads through `ListUsageEntries`, directly or (for the export)
indirectly.

- `llm-usage/domain/usage-query.ts`: add `UsageEntryFilters`, `ListUsageEntriesOpts`,
  `UsageLogEntry`, `UsageEntryPage` (PRD Decision 1's exact shapes); add `listEntries` to the
  `UsageQuery` interface.
- `llm-usage/app/list-usage-entries.ts` (new): `ListUsageEntries` use case, copying
  `get-usage-summary.ts:17-32`'s constructor/`execute` shape exactly (`TenantResolver.resolve`
  then delegate to `UsageQuery.listEntries`).
- `llm-usage/adapters/postgres/pg-usage-query.ts`: add `listEntries`, querying `llm_usage_log`
  via `withTenantScopedConnection` (same pattern as `summarize`/`totalCost`, lines 50-114),
  applying `UsageEntryFilters` as `WHERE` clauses and the opaque cursor as a keyset condition on
  `(created_at, id)` — reusing `idx_llm_usage_tenant_time`/`_model`/`_site` for the
  `provider`/`model`/`callSite` filters (§1's Ground truth).
- **New index (Assumption A8):** `idx_llm_usage_tenant_status (tenant_id, status, created_at
  DESC)`, added by a new migration in `llm-usage/adapters/postgres/migrations/`. A
  `status = 'error'` filter over a 90-day range has no covering index today (only
  `_time`/`_model`/`_site` exist per §1) — on a tenant with high call volume and few errors, an
  unindexed `status` filter could force scanning most of the tenant's 90-day row volume before
  returning one page. This directly closes the root cost driver rather than papering over it with
  a rate limit (see Assumption A9), and is additive — no existing query changes shape.

**Tests:**
- Unit: `listEntries` returns only the calling tenant's rows (faked `PgPool`), each filter
  applied individually and in combination, **including a combination matching zero rows**
  (returns a well-formed empty `UsageEntryPage` with `nextCursor: null`, not a bug in the
  cursor/hasMore logic); cursor pagination returns no duplicate/missing rows across a page
  boundary against a faked store; `limit > 50` is rejected by the use case with a typed error the
  HTTP layer maps to `400` (Assumption A9). *(mirrors `get-usage-summary.test.ts`'s existing
  pattern)*
- Integration: `pg-usage-query.ts`'s real `listEntries` against a real Postgres instance
  (extending `llm-usage.integration.test.ts`), proving RLS scoping across two tenants' rows in
  one table.

**Observability & rollback:** no new failure mode — a normal read that can time out/error like
`summarize`/`totalCost` already do. Purely additive; rollback is deleting the new method/types
(nothing else depends on them yet).

**Acceptance:** `ListUsageEntries` returns correctly filtered, cursor-paginated rows for the
calling tenant only, matching every combination of `provider`/`model`/`callSite`/`status`
filters, proven against real Postgres.

---

## WP2 — `accounts/app` wrappers, CASL, HTTP routes, rate limit

**PRD Build Unit 2 (Decisions 2–4). Risk: low (stated). Depends on WP1.**

- `tools/module-graph.json` (Assumption A1): add `"llm-usage"` to `"accounts"`'s dependency
  list.
- `accounts/domain/authorization.ts`: add `can("read", "LlmUsage")` to the unconditional block
  (~lines 122-138); no `manage` rule.
- `accounts/app/get-llm-usage-summary.ts`, `get-llm-total-cost.ts`, `list-llm-usage-entries.ts`,
  `export-llm-usage-csv.ts` (new): each copies `get-connector-health.ts:26-33`'s
  authorize-then-delegate shape exactly. `ExportLlmUsageCsv` additionally formats each page of
  `ListUsageEntries` results as CSV rows (a pure `formatCsvRow`/`formatCsvHeader`/
  `formatCsvFooter` helper, unit-testable independent of HTTP streaming mechanics per Decision
  1/3) and yields chunks for the handler to write (Assumption A4).
- `accounts/adapters/http/rate-limiter.ts`: add `LLM_USAGE_EXPORT_TENANT_LIMIT` (Assumption A5).
- `accounts/adapters/http/llm-usage-handlers.ts` (new): `handleGetLlmUsageSummary`,
  `handleGetLlmTotalCost`, `handleListLlmUsageEntries` copy
  `connector-health-handlers.ts:86-126`'s template exactly, including the 90-day-range `400`
  check (Decision 4) on every date-range-accepting handler. `handleExportLlmUsageCsv` follows
  Assumption A4's streaming shape instead, consuming the rate limiter first (`429` before
  `ExportLlmUsageCsv` is invoked, mirroring every other rate-limited route).
- `accounts-http-server.ts`: register the four new `GET` routes in the existing flat dispatch
  sequence, grouped near the connector-health block (~line 781+); wire the new rate limiter
  instance (Assumption A5).

**Tests:**
- Unit: each of the four wrappers rejects a caller without `read, "LlmUsage"`; the 90-day-cap
  validator rejects `to - from > 90 days` with a `400`; `LLM_USAGE_EXPORT_TENANT_LIMIT` rejects
  once its capacity (5) is exhausted for a tenant, independent of any other route's limiter
  (extends the existing generic `TokenBucketRateLimiter` unit tests, proving *this* route is
  wired to *its own* bucket); CSV formatting (header, field escaping for
  commas/quotes/newlines, footer-only-on-completion) is correct against a fixture `UsageLogEntry`
  set, tested as a pure function.
- Integration: the four routes return correct status codes (200/400/403) end-to-end through a
  real HTTP server for both `admin` and `member` sessions, including the 90-day-cap `400` case
  (mirrors `connector-health-handlers.integration.test.ts`) and a `limit > 50` `400` case on
  `/llm-usage/entries` (Assumption A9); `export.csv` returns `429` once the bucket is exhausted
  (mirrors `webhook-handlers.test.ts:1021-1078`'s exhaust-then-429 pattern); `export.csv` against
  a fixture spanning multiple internal pages streams a complete, correctly-ordered CSV with no
  duplicate/missing rows and a trailing footer row; **`export.csv` against a fixture whose
  `ListUsageEntries` port throws after N pages** streams a response that ends with no footer row
  (the NFR's documented truncation signal) while headers/status remain unaffected, and logs the
  structured `console.error` — proving Assumption A4's failure path is real, not just asserted;
  **`export.csv` with the client aborting the request mid-stream** (test closes the socket after
  N bytes) is proven to still emit the structured `console.error` via the `res`/`req`
  `close`/`error` listeners Assumption A4 wires — a plain try/catch around the cursor-follow loop
  does not observe a client-initiated disconnect, so this needs its own explicit test.

**Observability & rollback:** every handler logs `console.error("accounts: llm usage read
failed", {tenantId, actorUserId, route, error})` on unhandled failure (NFR). Rollback is `git
revert` — additive routes, one additive CASL rule, one additive module-graph edge; nothing
existing is modified.

**Acceptance:** all four routes return correct data/status codes for both `admin` and `member`
sessions; the 90-day cap is enforced server-side on every date-range route; `export.csv` streams
valid, parseable CSV (headers present, footer row present only on a complete export) for a range
wide enough to require multiple internal pages, and returns `429` once its bucket is exhausted.

---

## WP3 — Dashboard screen: KPIs + time-series chart + needs-attention signals

**PRD Build Unit 3 (Decision 6's first chart, Decision 5's signals). Risk: medium (stated — first
real chart in this codebase; spike formula is new logic). Depends on WP2.**

- `packages/admin/package.json`: add `recharts` (first real dependency exercise of the
  design-system's documented, not-yet-used chart guidance).
- `packages/admin/src/api/client.ts`: add `getLlmUsageSummary`/`getLlmTotalCost` following
  `getConnectorHealth`'s exact shape (`client.ts:305-307`).
- `packages/admin/src/screens/llm-usage/needs-attention.ts` (new, Assumption A2): pure functions
  `computeErrorCount`/`computeSpikeFlags`, unit-tested directly — the spike formula (Decision 5b:
  2× trailing-7-day mean, zero-call days count as `cost_usd = 0` not excluded, ≥7-day-history
  gate, call-count fallback when trailing cost is all zero/`null`).
- `packages/admin/src/screens/llm-usage/LlmUsageScreen.tsx` (new): independent `load*` fetches
  for KPIs and the time-series chart (copying `DashboardScreen.tsx:61-171`'s per-section
  `Skeleton`/`Alert`+Retry/`Stat` pattern), date-range picker (default last 7 days, hard 90-day
  cap enforced client-side per Decision 4), zero-usage vs. filtered-to-zero `EmptyState`
  variants (UX & Design → Flows). **The `needs-attention.ts` call is wrapped in the same
  try/catch as its section's `load*` fetch** — `computeErrorCount`/`computeSpikeFlags` run
  synchronously over data that already fetched successfully, but a bug in that new formula
  (Assumption A2, PRD-flagged as new/unvalidated logic) must not crash the whole KPI/chart
  section; a thrown error from either function renders the identical `Alert tone="danger"`+Retry
  treatment as a fetch failure, not a blank screen (found in plan-review's observability pass —
  `DashboardScreen`'s existing pattern only guards async fetch failures, not a synchronous throw
  from a client-side computation layered on top of a successful fetch).
- `packages/admin/src/screens/llm-usage/TimeSeriesChart.tsx` (new): Recharts combo line (cost)
  + bar (call volume) per day, themed via `--ds-color-series-1`/`-2`, spike-flagged days
  rendered with a non-color-only marker, clickable (wired in WP4 once the drill-down table
  exists — the click handler is added here but has nothing to filter until WP4).

**Tests:**
- Unit: `needs-attention.ts`'s spike formula flags a day ≥2× its trailing-7-day mean; does not
  flag a day within a tenant's first 7 calendar days of any recorded usage; a trailing-window day
  with zero calls (no row from `GetUsageSummary`) counts as `cost_usd = 0`, proven with a fixture
  where 6 of 7 trailing days have no usage at all; falls back to call-count when trailing cost
  values are all zero/`null`. Chart-data-shaping (`UsageSummaryRow[]` → the time-series' series
  shape) is correct, including the zero-rows case. `LlmUsageScreen` renders `Skeleton`s per
  independently-loading section; a failure in one section renders its own `Alert`+Retry without
  blocking the others; **a thrown error from `needs-attention.ts` renders the same `Alert`+Retry
  treatment as a fetch failure, not an uncaught render crash**; the zero-usage `EmptyState`
  renders with its distinct copy.
- No new integration/E2E at this WP — covered end-to-end by WP7's E2E scenario.

**Observability & rollback:** no new failure mode — client-side rendering over routes WP2 already
made observable. Rollback is `git revert` (new files, no existing file behavior changed except
the nav "coming soon" placeholder WP6 introduces and this WP replaces).

**Acceptance:** a tenant with fixture data spanning ≥14 days sees correct KPI totals and a
time-series chart whose values match `GetLlmUsageSummary`'s own grouped rows; an engineered
spike day (fixture cost ≥2× its trailing-7-day mean) is flagged; a day with insufficient trailing
history is never flagged.

---

## WP4 — Breakdown charts + drill-down table

**PRD Build Unit 4 (Decisions 6–7). Risk: low (stated — same `Table` primitives as every existing
screen; only new piece is chart-click-to-filter wiring). Depends on WP3 (reuses its
loading/error scaffolding and date-range state).**

- `packages/admin/src/api/client.ts`: add `listLlmUsageEntries` following the same
  one-function-per-endpoint pattern.
- `packages/admin/src/screens/llm-usage/CallSiteBreakdownChart.tsx`,
  `ProviderModelBreakdownChart.tsx` (new): horizontal/grouped bar charts per Decision 6,
  clickable bars.
- `packages/admin/src/screens/llm-usage/UsageEntriesTable.tsx` (new): `Table`/`TableRow`/
  `TableCell` (copying `ConflictsPanel.tsx`'s pattern), `danger`/`neutral` `Badge`s per Decision
  7, `Select` filters (copying `MembersScreen.tsx:226-237`), "Clear filters" `Button`, cursor
  pagination beyond 50 rows (one "Next" control, no page numbers). Should-priority sortable
  columns copy `ConnectorsPanel.tsx:129-163`'s `SortableHeader<C>` (cut first under time
  pressure per PRD Scope if this WP runs short).
- Wire chart clicks (all three charts, including WP3's time-series) to set the table's filter
  state — a chart click and the equivalent manual `Select`/date-click are the same code path
  (Decision 7).

**Tests:**
- Unit: clicking any chart element (a day, a call-site bar, a provider/model bar) updates the
  table's filter state identically to setting the equivalent `Select` controls manually.
  Chart-data-shaping for the two breakdown charts is correct, including the zero-rows case. The
  filtered-to-zero `EmptyState` renders with its distinct copy and a working "Clear filters"
  control. A `member`-role session renders the full screen identically to `admin` (no hidden
  sections, no disabled controls) — the DOM-level proof of the both-roles-full-visibility
  decision.
- Integration: none new at this WP (client-side only, exercised by WP7's E2E).

**Observability & rollback:** no new failure mode. Rollback is `git revert` (new files; WP3's
files gain the click-wiring, easily reverted independently).

**Acceptance:** clicking any chart element filters the drill-down table to exactly the matching
rows; the same result is reachable by manually setting the equivalent `Select` filters.

---

## WP5 — CSV export (client side)

**PRD Build Unit 5 (Decision 1's export path, Decision 3's route). Risk: low (stated — read-and-
format only, no new data path beyond WP1's port). Depends on WP4 (exports the table's active
filter state).**

- `packages/admin/src/api/client.ts`: add an `exportLlmUsageCsv` helper that triggers a same-
  origin download from `/api/accounts/llm-usage/entries/export.csv?<current filter/range query
  string>` (browser-native download, not a fetch-then-blob dance, since the response is already
  `Content-Disposition: attachment`).
- `UsageEntriesTable.tsx`: "Export CSV" `Button`, loading state until the browser reports the
  download started; copy noting the footer-row completeness signal (NFR/Reliability).

**Tests:**
- Unit: the export URL is built from exactly the table's current filter/date-range state (no
  drift between what's displayed and what's requested).
- Integration/E2E: covered by WP2's export-route tests (server side) and WP7's E2E (full click-
  through).

**Observability & rollback:** none new beyond WP2's. Rollback is `git revert`.

**Acceptance:** the exported CSV's rows exactly match the drill-down table's current
filtered/date-ranged view, for both an empty result (headers-only CSV) and a multi-page result
(cursor-followed correctly, no duplicate/missing rows across the page boundary) — verified via
WP2's integration test plus WP7's E2E.

---

## WP6 — Nav entry + screen wiring

**PRD Build Unit 6. Risk: low (stated — one array entry + one route registration, same shape
every prior screen addition used). Depends on WP3 (a nav link needs a real route/component
behind it).**

- `packages/admin/src/shell/AppShell.tsx`: add `{ label: "LLM Usage", href: "/admin/llm-usage" }`
  to `NAV_ITEMS` (no `role` field — visible to both roles per `visibleNavItems`'s existing
  filter, line 184).
- `packages/admin/src/App.tsx`: register `/admin/llm-usage` in `KNOWN_ROUTES` and the routing
  switch, rendering `LlmUsageScreen` (replacing any interim placeholder if WP3/WP6 land in
  separate commits — see PRD's own note that this typically lands in the same PR as WP3).

**Tests:**
- Unit: "LLM Usage" nav item renders for both roles with no `role`-gating, unlike the admin-only
  "OAuth clients" entry; `aria-current="page"` applies correctly when active.

**Observability & rollback:** none new. Rollback is `git revert`.

**Acceptance:** "LLM Usage" appears in the nav for both `admin` and `member` sessions, and
`aria-current="page"` applies correctly when active.

---

## WP7 — Spec amendments + full verification pass

**Not a PRD Build Unit — closes out required documentation updates and runs the full gate once
every prior WP's checks have passed independently.**

- Apply the PRD's own "Required amendments to other specs" (all three, listed there): document
  `listEntries`/`UsageEntryFilters`/`UsageLogEntry`/`UsageEntryPage` in
  `docs/specs/spec-llm-observability.md`; document the four new use cases/routes/`LlmUsage` CASL
  subject in `docs/specs/spec-accounts.md`; confirm (already true per §1 item 6) no
  `docs/adr/0005` amendment is needed beyond the `NAV_ITEMS` entry itself.
- New E2E: `apps/server/src/__tests__/m12-llm-usage-dashboard.e2e.test.ts`, copying
  `m6-connector-health.e2e.test.ts`'s real-Postgres/ephemeral-port/real-`fetch` boot pattern —
  the PRD's own three E2E scenarios (KPI/chart/spike/error-click-through for an admin; CSV export
  content match; identical `member`-session rendering).
- Full verification: `pnpm run typecheck`, `pnpm run lint:boundary` (confirms the WP2
  module-graph edge and every import boundary), `pnpm run test:unit`, `pnpm run test:integration`,
  `pnpm --filter @knowhow/admin run test`, `pnpm --filter @knowhow/admin run build`, `just test`.

**Acceptance:** every command above passes; the PRD's own feature-level acceptance criterion
holds end-to-end (a tenant with ≥14 days of mixed success/error fixture data spanning an
engineered spike sees accurate KPIs, a correct chart, a correctly-flagged spike day, a matching
error count, correct drill-down filtering from any of the above, and a CSV export whose contents
match the table) — proven by the new E2E, not just unit coverage.

---

## Security review

- **Tenant isolation**: every read goes through `llm_usage_log`'s existing RLS policy
  (`tenant_isolation`, confirmed §1) via `withTenantScopedConnection` — the same mechanism every
  other tenant-scoped read in this codebase uses; WP1 introduces no new isolation mechanism.
- **AuthZ**: CASL-gated server-side (`read, "LlmUsage"`, both roles) — defense-in-depth
  independent of the UI never rendering a route a role can't call, matching this codebase's
  standing posture.
- **No field-level redaction by role**: deliberate (PRD Decision 2) — `cost_usd` and every other
  field is knowhow's own computed/set value, not third-party free text; there is no leak
  surface analogous to `last_error` sanitization in the connector-health precedent.
- **CSV injection**: considered and found low-risk today (Assumption A6) — every string field is
  a fixed enum-like value knowhow itself sets, not free text; standard RFC 4180 escaping (already
  required by Decision 1/3's own test coverage) is sufficient. Flagged explicitly rather than
  silently assumed, since a future free-text field on this table would need to revisit this.
- **Resource exhaustion (export route)**: the one route the PRD itself treats as a distinct
  threat model from every other read — `LLM_USAGE_EXPORT_TENANT_LIMIT` (capacity 5/60s) bounds
  repeated triggering against knowhow's own Postgres, independent of
  `CONNECTOR_ACTION_TENANT_LIMIT`'s third-party-load rationale (Decision 3, Assumption A5). The
  90-day cap (Decision 4) bounds the worst case of any single export request regardless of rate
  limiting.
- **Resource exhaustion (`/llm-usage/entries`)**: the PRD's own framing of this route as a
  "single bounded query" (Decision 3) was, before this review, undercut by two gaps this plan
  now closes rather than leaving implicit — an unenforced `limit` (Assumption A9) and a
  `status`-filtered scan with no covering index (Assumption A8). With both fixed, the route's
  cost is genuinely bounded and the PRD's "no rate limit needed" conclusion holds; without them,
  it would not have.
- **No new personal/user data**: `llm_usage_log` carries only operational LLM-call metadata
  already covered by the same tenant-RLS boundary every other admin screen uses (PRD
  Privacy/compliance).
- **No new mutating surface**: every route added is `GET`-only; no CASL `manage` rule exists for
  `LlmUsage` (PRD Non-goals) — there is nothing here for an attacker to abuse into a write.
- **No query-level timeout stated**: neither the PRD nor this plan specifies a Postgres statement
  timeout for the 90-day summary query or the export's cursor-following loop — a slow page mid-
  export would hang rather than error within a bound. This is the one gap this plan does **not**
  silently resolve: it would mean picking a timeout value and a resulting user-facing behavior
  (partial export? hard error?) that isn't this plan's call to make unilaterally. Flagged for the
  PRD owner alongside the kill-switch question below, not fixed here.

## Compatibility & rollout

- **No schema change**: `llm_usage_log` already carries every column WP1 reads (§1). No
  migration, no expand-contract sequencing needed.
- **No existing API/contract changed**: every new route, CASL rule, module-graph edge, and nav
  entry is additive. `GetUsageSummary`/`GetTotalCost`/`PgUsageQuery` gain a new sibling method
  (`listEntries`) but keep their existing methods' signatures untouched — no caller of the
  existing methods is affected.
- **No feature flag — flagged as an open question, not silently decided.** The PRD's own NFR
  states "no feature-flag mechanism exists in `packages/admin`/`packages/accounts`," which is
  true as scoped but doesn't account for this repo's much broader, well-established pattern of a
  composition-root `X_ENABLED` env-var kill switch on every recently-shipped feature with a real
  risk profile (`LLM_USAGE_ENABLED`, `SEARCH_INFER_CONTEXT`, `TOON_ENCODING_ENABLED`,
  `IDENTITY_OAUTH_ENABLED`, `WIKI_ANSWER_SYNTHESIS_ENABLED`, `CONNECTORS_WEBHOOK_ENABLED`, among
  others — see `docs/documentation_index.md`). The CSV export route is exactly the kind of
  genuinely-new, self-inflicted-load risk profile every one of those precedents was added for
  (Decision 3's own reasoning for needing a distinct rate-limit bucket in the first place). This
  plan does **not** unilaterally add a `LLM_USAGE_CSV_EXPORT_ENABLED`-style switch, because the
  PRD's Rollout & release safety section already reasons through this exact tradeoff and
  explicitly decided against one — overriding a considered PRD decision is not this plan's call
  to make silently. Flagged back to the PRD owner: if the export route's rate limit (Assumption
  A5) proves miscalibrated once real usage data exists, recourse today is a full revert+redeploy,
  not a toggle; worth a conscious yes/no before WP2 ships, not an assumption either way.
- **Rollout order**: WP1 → WP2 (ports before the routes that call them) → WP3 (screen needs the
  read routes) → WP4 (table needs WP3's scaffolding) → WP5 (export needs WP4's filter state) →
  WP6 (nav needs a real route to point at, can land alongside WP3 in practice) → WP7 (docs +
  full-suite verification once everything else is green). A partial landing (e.g. WP1–WP2 merged
  before WP3 starts) is safe at every boundary — each WP's own tests pass independently and
  nothing is reachable from the UI until WP6 adds the nav entry. **Reverting is safe in strict
  LIFO order only** (most-recently-landed WP first) — WP4 edits WP3's `TimeSeriesChart.tsx` to
  wire click handlers, and WP6 edits `App.tsx` to import `LlmUsageScreen` (created in WP3); a
  revert of WP3 while WP4/WP6 are still landed would leave a dangling import/broken route rather
  than cleanly rolling back. Reverting out of order requires reverting everything landed after
  the target WP too, not just the target WP itself.
- **Dependency-failure containment**: a failure in any one section (KPIs, any chart, the table)
  never blocks the others from rendering their own successfully-fetched data (WP3/WP4's
  independent-`load*`-per-section pattern, inherited from `DashboardScreen.tsx`) — the same
  partial-failure principle `spec-connector-health.md` established, generalized across more
  sections here.
