# LLM Usage & Cost Dashboard (Admin) — Technical PRD

**Status:** Draft · **Owner:** Andy Beak · **Last updated:** 2026-09-08

Amends `docs/specs/spec-llm-observability.md` (adds a new `ListUsageEntries` read port and
`UsageLogEntry` DTO — the aggregate-only `GetUsageSummary`/`GetTotalCost` ports it fixed have no
consumer and no row-level read path today), `docs/specs/spec-accounts.md` (four new management-plane
wrapper use cases, HTTP routes, and a new `LlmUsage` CASL subject), and `packages/admin`'s nav
(`AppShell`'s `NAV_ITEMS`, `docs/adr/0005-admin-webapp-package.md`) — no amendment to the nav
*shell itself* is needed since `docs/specs/spec-connector-health.md` already built it; this PRD only
adds one more item to an existing list.

**Prior art in this repo:** `docs/specs/spec-connector-health.md` is the closest precedent —
another `packages/admin` dashboard addition, both-roles read visibility, a thin `accounts/app`
wrapper per read, reusing `AppShell`'s nav pattern. Its `DashboardScreen`/`ConnectorsScreen`
(loading/error/retry, `Alert`/`Skeleton`/`EmptyState`, partial-failure handling, cursor pagination)
set the UI conventions this PRD follows. **What's new here, with no existing precedent in this
codebase:** this is the first screen to render a chart. The KnowHow design system documents charts
as bring-your-own-renderer (`_synthesisui/ds/knowhow/v3/GUIDE.md`: "charts are themed through your
series tokens, but you bring the renderer. Run `npm i recharts` (the gallery uses Recharts)"),
themed via `--ds-color-series-1` through `--ds-color-series-5`. This PRD is what actually exercises
that pattern for the first time.

**What already exists and needs no new work:** `packages/llm-usage/app`'s `GetUsageSummary`
(grouped by `provider`/`model`/`call_site`/`day`) and `GetTotalCost` — both fully built, unit-tested,
and unconsumed by anything (`spec-llm-observability.md`: "No consumer of `GetUsageSummary`/
`GetTotalCost` exists yet in this system"). Every generation call already lands a row in
`llm_usage_log` via `InstrumentedChatModel`, gated deployment-wide by `LLM_USAGE_ENABLED`
(`apps/server/src/config/llm-usage.config.ts`, default off).

## Problem

Every generation call knowhow makes is already recorded — provider, model, host, tenant, call site,
token counts, cost, latency, success/failure (`spec-llm-observability.md`) — but none of it is
reachable by anyone. The two read use cases that exist (`GetUsageSummary`/`GetTotalCost`) have zero
callers. A tenant today has no way to know:

1. **What their LLM spend actually is** — no dollar figure, no trend, nothing beyond "some cost
   exists in a database the product team can query directly."
2. **Whether generation calls are failing** — `llm_usage_log.status = 'error'` rows are recorded for
   every failed call (timeout, rate limit, malformed JSON, provider error) but never surfaced; a
   tenant experiencing degraded search/enrichment quality from repeated LLM failures has no signal
   pointing at the cause.
3. **Where cost/volume is concentrated** — which of the five enrichment layers, which provider,
   which model is driving spend — so nobody can answer "why did this month cost more" without a
   direct SQL query against `llm_usage_log`.

This matters to the end user (every member of a tenant, not just its admin — LLM cost is a shared
operational concern, not an admin-only secret, and the person best placed to notice "search feels
broken today" is often a member using it, not the admin who configured it) because the product's
LLM-dependent features (enrichment quality, wiki page synthesis, HyDE search rewriting, reconciliation
judgments) silently degrade with zero visibility and zero way to investigate today, exactly the same
shape of problem `spec-connector-health.md` already solved for ingestion health.

## Goals

- **Visibility**: any tenant user (admin or member) can see their tenant's LLM cost and usage trend
  at a glance, without a database query or a support request.
  - *Success metric*: cost, token volume, and call-count trend over a selected date range render as
    a chart within one page load, for a tenant with real recorded usage.
- **Problem detection**: a user can tell, within one page load, whether LLM calls are failing or
  spending abnormally, without knowing to look for it.
  - *Success metric*: 100% of `status = 'error'` rows in the selected range are counted and
    reachable via one click; a day whose cost/volume is a defined outlier relative to its own
    trailing history is visually flagged.
- **Investigation, not just observation**: a user who sees a problem indicator can drill into the
  specific calls behind it (which call site, which model, when) without leaving the dashboard.
  - *Success metric*: clicking an error count or a flagged day filters the underlying call list to
    exactly those rows, in place, no separate screen or lost context.
- **Take-it-elsewhere**: a user who wants to analyze usage outside the product (spreadsheet,
  internal BI tool, sharing with a teammate) can export exactly the rows they're currently looking
  at.
  - *Success metric*: the CSV export contains the same rows as the currently-filtered table, headers
    included, opens correctly in a spreadsheet application.

## Non-goals

- **Budget enforcement / hard caps / throttling.** Explicitly deferred by `spec-llm-observability.md`
  itself ("Post-MVP: Budget enforcement ... needs this data to exist first"). This PRD is what makes
  the data reachable; enforcement is a separate future PRD once this ships.
- **Proactive alerting / notifications** (email, Slack) on errors or spikes. Same reasoning as
  `spec-connector-health.md`'s identical non-goal: worth revisiting once usage data shows a dashboard
  alone isn't sufficient, not before.
- **Remediation actions.** Unlike `spec-connector-health.md`, there is nothing to retry, clear, or
  redeliver here — a failed generation call already completed (successfully or not) by the time it's
  recorded; this dashboard is pure observability. No admin-only mutating actions exist in this PRD,
  and therefore no CASL `manage` rule is needed for its subject — only `read`.
- **Real-time/live-updating charts.** Matches `packages/admin`'s existing zero-polling precedent
  (every current screen, including `spec-connector-health.md`'s dashboard) — data refreshes on load
  or manual retry, never on an interval or a websocket push.
- **Cross-tenant or platform-operator views.** Scoped by the same RLS/tenant boundary as every other
  `packages/admin` screen and as `llm_usage_log`'s own RLS policy.
- **Configurable/tenant-editable spike-detection thresholds.** V1 ships one fixed, documented
  formula (Decision 5). Making it tunable is a natural follow-up once real usage data shows the
  fixed threshold is too noisy or too quiet — not built speculatively now.
- **Anything about `llm_pricing` catalog management.** Editing the pricing table is an operator/DB
  action per `spec-llm-observability.md`'s own design ("editable independently of application code");
  this PRD only reads `cost_usd` values already computed at write time, never writes pricing rows.

## Scope, in priority order

| Priority | Item |
|---|---|
| Must | `/admin/llm-usage` screen reachable from nav, visible to both `admin` and `member` |
| Must | Date-range picker (default: last 7 days), driving every read on the screen |
| Must | Summary KPI stats: total cost, total input+output tokens, total calls, error count — for the selected range |
| Must | Time-series chart: cost and call volume per day over the selected range |
| Must | Breakdown chart: cost/tokens by call site (which of the five enrichment layers, wiki synthesis, reconciliation) |
| Must | Breakdown chart: cost/tokens by provider/model |
| Must | Drill-down table: raw per-call rows (provider, model, call site, tokens, cost, latency, status, timestamp), filterable and paginated |
| Must | Clicking the error-count stat or a flagged day filters the drill-down table to those rows in place |
| Must | CSV export of the drill-down table's *current filter*, bounded to the selected date range |
| Must | "Needs attention" problem signal: error count (any `status = 'error'` row) and spike-flagged days (Decision 5) |
| Should | Sortable columns on the drill-down table (matches `ConflictsPanel`'s existing sortable-table precedent) |
| Could | Saved/preset date ranges (last 24h / 7d / 30d / custom) beyond a plain date picker |
| Could | Per-provider/model color-coded legend consistency across all three charts (nice-to-have polish, not required for the charts to be individually correct) |

Cut under time pressure, in this order (least user-visible-impact first): sortable columns (the
table is still usable unsorted, just less convenient), then the "by call site" and "by
provider/model" breakdown charts in favor of the time-series chart alone
(the KPI stats + time-series + drill-down table + export together already satisfy every stated Goal;
the breakdown charts are the investigative "where" on top of "how much" — valuable but not
load-bearing) — never the drill-down table, CSV export, or error-count problem signal, since those
are what turn "observation" into "investigation" (Goals), the actual point of this feature over a
static cost number.

## Decisions

### 1. Read ports — extend `llm-usage/domain`'s `UsageQuery` (architecture rule 3/11)

`GetUsageSummary`/`GetTotalCost` (already built) cover aggregate reads but not row-level access —
neither the drill-down table nor the CSV export can be built from aggregates alone. `llm-usage/domain`
gains one new method on the existing `UsageQuery` port (not a new port — same consumer relationship,
same producing module, architecture rule 14's "one port per real consumer relationship" doesn't
require splitting reads that share one caller and one shape):

```typescript
// Added to llm-usage/domain/usage-query.ts
export interface UsageEntryFilters {
  provider?: string;
  model?: string;
  callSite?: CallSite;
  status?: "success" | "error";
}

export interface ListUsageEntriesOpts extends UsageRangeOpts {
  filters?: UsageEntryFilters;
  /** Cursor-paginated, same opaque-cursor convention as every other
   * list read in this system (spec-search.md's cursor pagination,
   * ConflictsPanel's existing UI pattern). */
  cursor?: string;
  limit: number;
}

export interface UsageLogEntry {
  id: string;
  provider: string;
  model: string;
  host: string;
  callSite: CallSite;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
  costUsd: number | null;
  latencyMs: number;
  status: "success" | "error";
  errorType: "timeout" | "rate_limited" | "malformed_json" | "provider_error" | null;
  createdAt: string; // ISO timestamp
}

export interface UsageEntryPage {
  entries: UsageLogEntry[];
  nextCursor: string | null;
}

// UsageQuery gains:
listEntries(tenantID: string, opts: ListUsageEntriesOpts): Promise<UsageEntryPage>;
```

`llm-usage/app` gains one new narrow use case, `ListUsageEntries`, following `GetUsageSummary`'s
exact shape (validates tenant usability via `TenantResolver`, then delegates to `UsageQuery`). The
Postgres adapter (`pg-usage-query.ts`) implements `listEntries` against `llm_usage_log` directly —
no new table, no schema change; every column this needs already exists.

**CSV export reuses the same port, not a separate one.** `ExportLlmUsageCsv` (Decision 2, below)
calls `listEntries` repeatedly (cursor-following, server-side) within `accounts/app`, formats each
page as CSV rows, and streams the HTTP response incrementally — never materializing the full result
set in memory at once, so an export near the 90-day cap (Decision 4) doesn't require holding
potentially tens of thousands of rows in a single response buffer.

### 2. `accounts/app` thin wrappers + CASL ability

Matching `GetConnectorHealth`'s exact shape: `accounts/app` adds four thin authorize-then-delegate
wrappers, each `assertCan(ability, "read", "LlmUsage")` before delegating — no re-implementation of
read logic in `accounts/`:

- `GetLlmUsageSummary` → `llm-usage/app`'s `GetUsageSummary`
- `GetLlmTotalCost` → `llm-usage/app`'s `GetTotalCost`
- `ListLlmUsageEntries` → `llm-usage/app`'s new `ListUsageEntries` (Decision 1)
- `ExportLlmUsageCsv` → `llm-usage/app`'s new `ListUsageEntries`, paginated internally and
  streamed as `text/csv` (Decision 1)

New CASL ability: `read, "LlmUsage"` — granted to **both** `admin` and `member` roles (per the
cost-visibility decision below). No corresponding `manage, "LlmUsage"` rule exists — see Non-goals:
there is nothing in this feature to mutate.

**Cost visibility is not redacted by role.** Unlike `last_error` sanitization in
`spec-connector-health.md` (which redacts secret-shaped substrings originating from third-party
APIs), `cost_usd` here is knowhow's own computed value, not third-party-sourced text that could leak
credentials — there's no analogous leak risk to redact against. Both roles see identical data,
matching the `ConnectorHealth` precedent exactly (`read` ungated by role) rather than introducing a
new field-level redaction-by-role pattern this codebase has never used.

### 3. HTTP routes (`accounts/adapters/http`)

Four new `GET` routes, session-cookie authenticated like every existing `accounts/adapters/http`
route, mirroring the connector-health routes' shape:

- `GET /llm-usage/summary?from&to&groupBy` → `GetLlmUsageSummary`
- `GET /llm-usage/total-cost?from&to` → `GetLlmTotalCost`
- `GET /llm-usage/entries?from&to&provider&model&callSite&status&cursor&limit` →
  `ListLlmUsageEntries`
- `GET /llm-usage/entries/export.csv?from&to&provider&model&callSite&status` → `ExportLlmUsageCsv`,
  response `Content-Type: text/csv`, `Content-Disposition: attachment;
  filename="llm-usage-<from>-<to>.csv"`

All four are read-only and CASL-gated the same way. `GET /llm-usage/summary`, `/total-cost`, and
`/entries` are unrated-limited, the same class of action `GetConnectorHealth`/`GetWebhookHealth`'s
existing unlimited routes already are — each is a single bounded query (≤90-day range, ≤50-row page)
cheap enough that `spec-connector-health.md`'s third-party-load rationale for skipping rate-limiting
extends here too.

**`GET /llm-usage/entries/export.csv` is the one exception, and needs its own rate limit for a
different reason than any existing precedent.** Unlike a bounded single-page read, one export
request cursor-follows `ListUsageEntries` internally until the entire (up to 90-day) filtered result
set is exhausted — for an actively-ingesting tenant this can be a genuinely large,
multi-page Postgres workload per request, and nothing stops a user (malicious or just impatient,
double-clicking "Export") from firing it repeatedly. This is a *self-inflicted* resource-exhaustion
risk against knowhow's own Postgres instance, not the third-party-load risk
`CONNECTOR_ACTION_TENANT_LIMIT` was built for — a distinct threat model that existing rate-limit
bucket doesn't cover and shouldn't be reused for. A new tenant-scoped bucket,
`LLM_USAGE_EXPORT_TENANT_LIMIT` (capacity 5, refilling one token every 60 seconds — generous for
legitimate use, since exporting the same filtered view twice in a minute is a plausible accident,
but bounds sustained repeated triggering), reuses `accounts/adapters/http/rate-limiter.ts`'s existing
`TokenBucketRateLimiter` and per-tenant `tenant:<id>` keying convention. An exhausted bucket returns
`429` before `ExportLlmUsageCsv` is invoked, same as every other rate-limited route in
`accounts/adapters/http`.

### 4. Date range and export bound

The screen's date-range picker defaults to the last 7 days and accepts any custom range up to a
**hard maximum span of 90 days**, enforced both client-side (the picker rejects a wider selection)
and server-side (`GetLlmUsageSummary`/`ListLlmUsageEntries`/`ExportLlmUsageCsv` all reject `to - from
> 90 days` with a `400`, never silently truncating) — the CSV export inherits whatever range is
currently active on the drill-down table, so the same 90-day ceiling bounds both the interactive
table and the export without a second, separately-configured limit. 90 days is a judgment call (no
usage-volume data exists yet to calibrate a tighter or looser bound) — flagged in Open items for
validation.

### 5. "Needs attention" definition (mirrors `spec-connector-health.md` Decision 5's shape)

Two independent problem signals, shown as separate stats (never conflated into one number, same
principle as connector-health's pull-vs-webhook breakdown):

- **Errors**: count of rows with `status = 'error'` in the selected range. Always exact, no
  invented threshold — every error is already a fact, not an inference.
- **Spike days**: a day (from `GetUsageSummary`'s `groupBy: 'day'` rows) is flagged if its total
  `cost_usd` exceeds **2× the mean of the trailing 7 days immediately before it**. The trailing
  window always spans exactly 7 calendar days regardless of how many of them have a row: `GetUsageSummary`
  returns no row at all for a day with zero calls (a plain `GROUP BY`, nothing to aggregate), and
  such a day counts as `cost_usd = 0` in the mean — **not excluded from the denominator** — since a
  genuinely quiet day is real trailing history, not missing data; excluding it would silently divide
  by fewer than 7 and overstate the baseline for tenants with irregular usage patterns. A day is
  only eligible for spike evaluation once its tenant has ≥7 calendar days of history *at all* since
  its first-ever recorded call (the summary fetch for spike detection pulls 7 extra days before the
  visible range start, purely for baseline computation — never rendered as its own row); a
  newly-onboarded tenant's first week is never flagged (absence of a flag, not a false negative shown
  as "not a spike"). If every day in the trailing window has `cost_usd = 0` or `null` (no priced
  calls at all that week), volume (`callCount`, same zero-for-missing-day rule) is used as the spike
  basis instead, same 2×/7-day rule.
  **Assumption pending validation** (no historical usage data exists anywhere in this system yet to
  calibrate 2×/7-day against real spend patterns) — revisit once this ships and real multi-week
  usage data exists, same caveat class as `spec-connector-health.md`'s unvalidated recoverability
  metric.

Both signals reuse data already fetched for the time-series chart (errors from the drill-down
count, spikes from the day-grouped summary) — no separate read path, matching connector-health
Decision 5's "computed from data already fetched" principle.

### 6. Charts (new UI surface, no existing precedent)

Three charts, all built with Recharts per the KnowHow design system's documented (if
not-yet-exercised) chart guidance, themed via `--ds-color-series-1` through `-5`:

- **Time-series** (combo line/bar): cost (line, primary series color) and call volume (bar,
  secondary series color) per day across the selected range. Spike-flagged days (Decision 5) render
  with a visually distinct marker (not color alone — see Accessibility) and are clickable, filtering
  the drill-down table to that day.
- **Call-site breakdown** (horizontal bar, one bar per `CallSite` value present in the range):
  cost and token volume, sorted descending by cost. Clicking a bar filters the drill-down table to
  that `callSite`.
- **Provider/model breakdown** (bar, grouped by provider then model): same interaction as call-site
  breakdown.

**Every chart is paired with the table it visualizes** — this is the accessibility fallback (see
Accessibility below) and also directly serves the "table summaries" the user asked charts to go
*beyond*: the drill-down table is the detail underneath every chart's summary, not a separate,
disconnected feature. A chart never presents information the table can't also show; it's a visual
layer over the same underlying rows.

### 7. Drill-down and export table design

One `Table`/`TableRow`/`TableCell` (reusing `ConflictsPanel`'s primitives, matching
`spec-connector-health.md` Decision 6's exact precedent), columns: timestamp, provider, model, call
site, input tokens, output tokens, cost, latency, status. `status = 'error'` rows render with a
`danger` `Badge` (text "Error" plus `errorType`, never color alone); `success` rows render with a
`neutral` `Badge` ("OK") — deliberately not `success`/green, since a successful LLM call isn't
itself a positive signal worth highlighting the way a *healthy connector* is in the connector-health
precedent; it's the default, unremarkable case.

Filters (provider, model, call site, status) are exposed as `Select` controls above the table,
combinable, and are the same filters a chart click applies programmatically — clicking a chart
element is equivalent to setting these controls manually, not a separate code path. Clearing a
filter is always one click (a "Clear filters" `Button`, visible whenever any filter is active).

Cursor-paginated identically to `ConflictsPanel` (no page numbers, one "Next" control) beyond 50
rows — the same threshold `spec-connector-health.md` Decision established for its own tables (no
new number to justify).

## Licensing

**Added 2026-09-08** (`docs/plans/plan-knowhow-conversion-phase-0-1.md` Phase 1, implementing the
2026-09-07 revision of `docs/adr/0003-open-core-licensing-and-distribution-model.md`): this
screen's four routes are the concrete "usage/cost governance dashboard" Tier 2 capability ADR 0003
names, and are now the *only* code path in the whole system that consults `licensing/`'s
`LicenseStatusProvider` — `mcp-server/` and `wiki/adapters/http` were both de-gated by the same
revision (`spec-licensing.md`'s "Required amendments to other specs" items 2, 3, and 8). This is
Phase 2's implementation target (`docs/plans/plan-knowhow-conversion-phase-0-1.md`), documented
here first so Phase 2 implements a spec that already matches what it builds.

`resolveUsageSessionAndRange` (used by `GetLlmUsageSummary`/`GetLlmTotalCost`/
`ListLlmUsageEntries`) and `ExportLlmUsageCsv`'s own session-resolution step each gain a
`licensingStatusProvider.getStatus(session.tenantId)` call, checked immediately after CASL's
existing `read, "LlmUsage"` check (Decision 2) and before any of Decision 1's `UsageQuery` reads
run:

- **`disabled`, or a caught `getStatus` failure** — the route refuses with `402`
  (`{ error: "license_invalid", reason }`) before any use case executes; no `UsageQuery` call is
  made. A caught failure additionally logs a distinct, greppable `console.error` (matching this
  spec's existing "Observability" posture) before the `402` response, so a licensing-backend
  outage on this route is visibly distinct from an ordinary license lapse.
- **`warning`** — the route executes normally. The three JSON-returning routes (`summary`,
  `total-cost`, `entries`) gain one additional top-level response field,
  `license_warning: { reason, disablesAt }` — the same shape `mcp-server/`'s tool responses used
  to carry before this revision removed it there (`spec-mcp-server.md`'s superseded "Licensing"
  section). `GET /llm-usage/entries/export.csv` cannot carry this in its body (a streamed CSV, not
  JSON), so it carries the same information in an `X-License-Warning` response header instead — a
  small, transport-specific mapping of the one shared outcome onto this route's own vocabulary,
  not a second decision.
- **`valid`** — no change to any route's response.

This does not widen `accounts/`'s dependency list beyond what it already tolerates for
`licensing/` — `accounts/` is already a consumer of `LicenseStatusProvider` (`spec-licensing.md`
Decision 5's `GetLicenseStatus` management-plane read); this is a second, narrower call against
the same injected instance, at these four routes' own request edge, never inside `llm-usage/app`'s
business logic.

## Non-Functional Requirements

**Performance:** the summary/KPI/chart reads (`GetLlmUsageSummary`/`GetLlmTotalCost`) target 2s p95
render for a 90-day range on a tenant with realistic call volume (the existing `idx_llm_usage_tenant_time`
index already covers the query shape — no new index needed). The drill-down table's first page
target 2s p95 as well, matching connector-health's precedent for reads with an existing index behind
them. CSV export has no hard latency target (it's a background download, not a page render) but
must stream its first byte within 2s so the browser shows download progress rather than appearing
hung.

**Security:** every read is tenant-scoped through `llm_usage_log`'s existing RLS policy
(`spec-llm-observability.md`'s "Data model") — CASL-gated server-side (`read, "LlmUsage"`), same
defense-in-depth posture as every other `accounts/adapters/http` route (the UI never rendering a
route a role can't call is a UX convenience, not the enforcement boundary). The CSV export route is
additionally rate-limited per tenant (Decision 3's `LLM_USAGE_EXPORT_TENANT_LIMIT`, capacity 5 / one
token per 60s) against repeated-request resource exhaustion of knowhow's own Postgres instance — a
`429` from an exhausted bucket is treated identically to any other export failure by the UI (the
export button's own error state, not a special case).

**Reliability:** no new failure mode is introduced beyond a normal read timing out or erroring — no
mutation exists to be non-idempotent about. A failed CSV export mid-stream (connection drop, DB
error partway through pagination) truncates the download; the client cannot detect a truncated CSV
from a complete one without a trailing marker, so `ExportLlmUsageCsv` writes a final summary/footer
row only after successfully exhausting the cursor, and a partial download (no footer row present) is
the user-visible signal of a failed export — documented in the UI copy near the export button
("A complete export ends with a summary row; if yours doesn't, retry").

**Observability:** matches `spec-connector-health.md`'s "no monitoring infrastructure exists, so a
failed read logs a structured `console.error`" posture exactly — all four new routes log
`console.error("accounts: llm usage read failed", { tenantId, actorUserId, route, error })` on any
unhandled failure. No post-deploy smoke check beyond what Decision 8 there already established as
this project's precedent is added new here — read-only GET routes carry materially lower
regression risk than connector-health's mutating actions, so this PRD relies on the existing test
suite (Testing / Key Scenarios below) rather than inventing a second smoke-check mechanism for a
lower-risk feature.

**Privacy/compliance:** no new personal/user data — `llm_usage_log` carries operational LLM-call
metadata already covered by the same tenant-RLS boundary every other admin screen uses. Unlike
`last_error` in connector health, nothing here originates from third-party free-text responses that
could carry embedded secrets (provider/model/host are fixed enum-like values knowhow itself sets,
not third-party response bodies) — no sanitization step is needed.

**Rollout & release safety:** no feature-flag mechanism exists anywhere in `packages/admin`/
`packages/accounts` (confirmed, same finding `spec-connector-health.md` already made) — this PRD
doesn't introduce one either. Because every route is read-only and additive (new routes, one new
CASL `read` rule, one new nav entry, one new screen), the rollback path for any unit is a plain
`git revert` — there is no mutating-action kill-switch equivalent to connector-health's CASL-
revocation path to design, because there's nothing here that writes.

## UX & Design

**Flows:**
- *Initial load*: `Skeleton` placeholders for the KPI stats, each chart, and the table while their
  respective fetches are in flight (charts and table load independently, not gated on each other —
  same partial-independence principle as connector-health's dashboard, applied to more than two
  sources this time), replaced by real content within the Non-Functional Requirements' 2s p95
  target — restated here for the same reason `spec-connector-health.md`'s own Flows section
  restates its NFR number: a perceived-performance target that only lives in the NFR section is
  easy for an implementer to miss.
- *Happy path*: user visits `/admin/llm-usage` → sees last-7-days KPIs and charts → widens the date
  range or clicks a chart element to investigate → drill-down table filters in place → exports the
  filtered CSV.
- *Zero usage recorded* (tenant has never made a tracked LLM call in the selected range — either
  genuinely no calls, or `LLM_USAGE_ENABLED` was never turned on deployment-wide): `EmptyState`
  ("No LLM usage recorded in this range") — the screen does not attempt to distinguish "flag is off"
  from "no calls happened," since `accounts/app` has no port to introspect a deployment-wide env var
  and inventing one for this alone is out of proportion to the feature.
- *Filtered-to-zero-rows*: distinct from the above — a filter/date-range combination legitimately
  matches nothing (e.g. `status=error` on a tenant with zero errors). Same `EmptyState` component,
  different copy ("No calls match the current filters") plus a visible "Clear filters" control, same
  pattern `spec-connector-health.md`'s Connectors screen already established for its own
  filtered-to-zero case.
- *Error loading data*: `Alert tone="danger"` + manual "Retry" `Button` per independently-loaded
  section (KPIs, each chart, the table) — a failure in one section never blocks the others from
  rendering their own successfully-fetched data, matching connector-health's dashboard partial-
  failure principle generalized across more sections.
- *Date range exceeds the 90-day cap*: the picker itself prevents selecting a wider range (disabled
  dates beyond the cap from whichever end was picked first) rather than allowing the selection and
  then erroring after a failed fetch — a client-side constraint the user discovers by trying, not a
  server round-trip that fails.
- *CSV export in progress / complete / failed*: clicking "Export CSV" shows a loading state on the
  button until the browser reports the download has started; per the Reliability NFR, a truncated
  export (dropped connection) is only detectable by the missing footer row — the button's own state
  returns to normal once the browser download completes or errors, and export-button copy notes the
  footer-row completeness signal.
- *Permission*: both `admin` and `member` reach every part of this screen identically — there is no
  permission-denied flow to design, unlike connector-health's remediation actions, since nothing here
  is role-gated beyond the shared `read, "LlmUsage"` check both roles already pass.

**Accessibility:**
- Every chart has a text alternative: the drill-down table beneath it conveys the same underlying
  data in a screen-reader-navigable form (Decision 6) — charts are `aria-hidden` decorative overlays
  over data the table already exposes accessibly, not the sole carrier of any information.
- Chart interaction (clicking a bar/point to filter) has a keyboard- and screen-reader-accessible
  equivalent: the same filters are always also settable via the `Select` controls above the table
  (Decision 7) — a chart click is a shortcut to a state that's independently reachable without a
  pointer.
- Spike-flagged days and error-status rows are never color-only — a spike marker carries a visible
  icon/label in addition to color; the error `Badge` carries text ("Error") per the existing
  `Badge`-always-has-text convention this codebase already enforces.
- Filter `Select`s and the date-range picker have programmatically-associated labels (`Field`
  wrapping, matching every existing form control in this codebase).
- Color contrast: reuses `--ds-color-series-*` tokens as specified by the design system; per
  `spec-connector-health.md`'s own flagged gap, the KnowHow `GUIDE.md` documents no WCAG
  contrast-ratio requirement for these tokens today — this PRD states the same explicit bar that
  PRD did (WCAG AA, 4.5:1 normal text / 3:1 large text/UI components) rather than assuming series
  tokens already clear it, and verifies it for whichever series colors are actually used against
  this screen's chart backgrounds.

**Responsive:** charts render at full container width, reflowing to a single column (stacked, not
side-by-side) below the same 768px breakpoint `spec-connector-health.md`'s nav shell already
established as this codebase's one stated breakpoint. The drill-down table scrolls horizontally on
narrow viewports (matches `ConflictsPanel`'s existing table behavior) rather than hiding columns.

**Consistency with KnowHow design system:** reuses `Table`/`TableRow`/`TableCell`, `Badge`, `Alert`,
`Skeleton`, `EmptyState`, `Button`, `Select`, `Field`, `Stat`/`StatLabel`/`StatValue`, `Row`/`Stack`
— every one of these already built and used by `DashboardScreen`/`ConnectorsScreen`. The only new
dependency is Recharts (design-system-sanctioned, not yet exercised anywhere in this codebase) —
flagged here as this PRD's one genuinely new technical surface, same weight `spec-connector-health.md`
gave its own new nav-shell composition.

## Stakeholders & Sign-off

- **Owner (PRD/product):** Andy Beak
- **Engineering sign-off:** owners of `llm-usage`, `accounts`, `packages/admin` — each gains new
  ports/use-cases/routes/UI per Decisions 1–3 and 6–7, reviewed against `docs/rules/architecture.md`
  before implementation.
- **Design sign-off:** no dedicated design function on this project (same as every other spec here);
  the UX & Design section's design-system-conformance requirements serve as the design bar, reviewed
  by engineering sign-off.
- **QA sign-off:** no dedicated QA role; `docs/rules/rule-testing.md`'s pyramid plus this PRD's
  Testing / Key Scenarios section is the checkable substitute, gated by CI.
- **Legal sign-off:** not applicable — no new personal/user data category, see Privacy/compliance.
- **Acceptance criterion, feature-level:** a tenant with a mix of successful and failed LLM calls
  spanning at least 14 days sees accurate KPI totals, a time-series chart reflecting the real
  per-day cost/volume, at least one correctly-flagged spike day (given a fixture with an engineered
  spike), an error count matching the real error-row count, and can drill from any of the above into
  the exact matching rows in the table, then export those rows as a CSV whose contents match the
  table.

## Phasing / Build Units

1. **Read ports** (Decision 1: `ListUsageEntries` port + use case + Postgres adapter) — no
   dependency. **Risk: low** — read-only, extends an already-built, already-tested module along an
   established pattern (`GetUsageSummary` is the direct template).
   - **Unit acceptance criterion:** `ListUsageEntries` returns correctly filtered, cursor-paginated
     rows for the calling tenant only, matching every combination of `provider`/`model`/`callSite`/
     `status` filters, with a real-Postgres integration test proving RLS scoping.
2. **`accounts/app` wrappers, CASL, and HTTP routes** (Decisions 2–4) — depends on Unit 1.
   **Risk: low** — thin wrappers over Unit 1, following `GetConnectorHealth`'s exact template.
   - **Unit acceptance criterion:** all four routes return correct data/status codes for both
     `admin` and `member` sessions; the 90-day range cap is enforced server-side on every route that
     accepts a date range; `ExportLlmUsageCsv` streams valid CSV (parseable, headers present, footer
     row present only on a complete export) for a range wide enough to require multiple internal
     pages.
3. **Dashboard screen: KPIs + time-series chart** (Decision 6's first chart, Decision 5's error/spike
   signals) — depends on Unit 2. **Risk: medium** — first real chart in this codebase; the spike
   formula is new, untested-against-real-data logic.
   - **Unit acceptance criterion:** a tenant with fixture data spanning ≥14 days sees correct KPI
     totals and a time-series chart whose values match `GetLlmUsageSummary`'s own grouped rows; an
     engineered spike day (fixture cost ≥2× its trailing-7-day mean) is flagged, and a day with
     insufficient trailing history is never flagged.
4. **Breakdown charts + drill-down table** (Decisions 6–7) — depends on Unit 3 (reuses its loading/
   error scaffolding). **Risk: low** — same Table primitives as every existing screen; the only new
   piece is chart-click-to-filter wiring.
   - **Unit acceptance criterion:** clicking any chart element (a day, a call-site bar, a
     provider/model bar) filters the drill-down table to exactly the matching rows; the same result
     is reachable by manually setting the equivalent `Select` filters.
5. **CSV export** (Decision 1's export path, Decision 3's route) — depends on Unit 4 (exports the
   table's active filter state). **Risk: low** — read-and-format only, no new data path beyond
   Unit 1's port called repeatedly.
   - **Unit acceptance criterion:** the exported CSV's rows exactly match the drill-down table's
     current filtered/date-ranged view, for both an empty result (headers-only CSV) and a
     multi-page result (cursor-followed correctly, no duplicate/missing rows across the page
     boundary).
6. **Nav entry + screen wiring** (`AppShell`'s `NAV_ITEMS`, `/admin/llm-usage` route) — depends on
   Unit 3 (a nav link needs a real route/component behind it, or it 404s). Listed as its own unit,
   separate from Unit 3's acceptance criterion, only because `NAV_ITEMS` is shared, merge-conflict-
   prone state every prior screen addition has touched — in practice this typically lands in the same
   PR as Unit 3, not a separately-scheduled phase. **Risk: low** — one array entry + one route
   registration, same shape every prior screen addition (SSO, wiki-export, OAuth clients) already
   used.
   - **Unit acceptance criterion:** "LLM Usage" appears in the nav for both `admin` and `member`
     sessions (no `role` restriction on this `NAV_ITEMS` entry, unlike the admin-only "OAuth
     clients"), and `aria-current="page"` applies correctly when active.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s pyramid — unit-heavy, few integration, minimal e2e.

**Unit (majority):**
- `ListUsageEntries` returns only the calling tenant's rows, correctly applying each filter
  individually and in combination. *(llm-usage/app — Unit 1)*
- `ListUsageEntries`'s cursor pagination returns no duplicate/missing rows across a page boundary
  against a faked `UsageQuery`. *(llm-usage/app — Unit 1)*
- The spike-detection formula (Decision 5) flags a day whose cost is ≥2× its trailing-7-day mean,
  does not flag a day within a tenant's first 7 calendar days of any recorded usage, and falls back
  to call-count when trailing cost values are all zero/`null`. *(packages/admin or accounts/app,
  wherever computed — Decision 5 — Unit 3)*
- A trailing-window day with zero calls (no row returned by `GetUsageSummary`, not a row with
  `cost_usd = null`) counts as `cost_usd = 0` in the spike mean, not excluded from the 7-day
  denominator — proven with a fixture where 6 of 7 trailing days have no usage at all. *(packages/admin
  or accounts/app — Decision 5 — Unit 3)*
- The `LLM_USAGE_EXPORT_TENANT_LIMIT` bucket rejects once its capacity (5) is exhausted for a tenant,
  independent of any other route's rate limiting — the underlying `TokenBucketRateLimiter` is already
  unit-tested generically; this proves the export route is actually wired to its own bucket. *(accounts/app
  — Decision 3 rate limiting — Unit 5)*
- `GetLlmUsageSummary`/`GetLlmTotalCost`/`ListLlmUsageEntries`/`ExportLlmUsageCsv` each reject a
  caller without `read, "LlmUsage"`. *(accounts/app — CASL gate — Unit 2)*
- The three date-range-accepting routes reject `to - from > 90 days` with a 400, both server-side
  validators and the client-side picker's own constraint. *(accounts/app, packages/admin — Decision
  4 — Unit 2, 3)*
- CSV formatting (header row, field escaping for commas/quotes/newlines in any string field,
  footer-row-only-on-completion) is correct against a fixture set of `UsageLogEntry` rows, tested as
  a pure function independent of the HTTP streaming mechanics. *(accounts/app — Decision 1/3 — Unit
  2)*
- Chart-data-shaping (raw `UsageSummaryRow[]`/`UsageLogEntry[]` → the series shape each chart
  renders) is correct for the time-series, call-site, and provider/model breakdowns, including the
  zero-rows case. *(packages/admin — Decision 6 — Unit 3, 4)*
- Clicking a chart element updates the drill-down table's filter state identically to setting the
  equivalent `Select` controls manually. *(packages/admin — Decision 7 — Unit 4)*
- `/admin/llm-usage` renders `Skeleton` placeholders per independently-loading section, and a
  failure in one section renders its own `Alert`+Retry without blocking the others. *(packages/admin
  — UX & Design → Flows — Units 3, 4)*
- The zero-usage `EmptyState` and the filtered-to-zero `EmptyState` render with their distinct copy
  and, for the latter, a working "Clear filters" control. *(packages/admin — UX & Design → Flows —
  Unit 4)*
- A `member`-role session renders the full screen identically to `admin` (no hidden sections, no
  disabled controls) — the DOM-level proof of the "no permission-denied flow" statement in UX &
  Design. *(packages/admin — Unit 6)*
- "LLM Usage" nav item renders for both roles with no `role`-gating, unlike the admin-only "OAuth
  clients" entry. *(packages/admin — Unit 6)*

**Integration (few, one per adapter):**
- `pg-usage-query.ts`'s new `listEntries` method against a real Postgres instance returns rows
  correctly scoped by `llm_usage_log`'s existing RLS policy, for a tenant with rows belonging to
  multiple tenants in the same table. *(llm-usage/adapters/postgres — Unit 1)*
- `accounts/adapters/http`'s four new routes return correct status codes (200/400/403) end-to-end
  through the real HTTP server, for both `admin` and `member` sessions, including the 90-day-cap
  400 case. *(accounts/adapters/http — Unit 2)*
- `GET /llm-usage/entries/export.csv` returns `429` once `LLM_USAGE_EXPORT_TENANT_LIMIT` is
  exhausted for a tenant, through the real HTTP server — matching the existing
  `CONNECTOR_ACTION_TENANT_LIMIT` 429-test precedent in this codebase's other rate-limited routes.
  *(accounts/adapters/http — Decision 3 rate limiting — Unit 5)*
- `GET /llm-usage/entries/export.csv` against a real HTTP server and a fixture spanning multiple
  internal pages streams a complete, correctly-ordered CSV with no duplicate/missing rows and a
  trailing footer row. *(accounts/adapters/http — Unit 5)*

**E2E (fewest, critical path only):**
- *Given* a tenant with ≥14 days of fixture `llm_usage_log` data including an engineered spike day
  and several `status = 'error'` rows, *when* an admin visits `/admin/llm-usage`, *then* the KPI
  stats, time-series chart, and both breakdown charts render matching the fixture data, the spike
  day and error count are flagged, *and when* they click the error-count stat, *then* the
  drill-down table filters to exactly those error rows. *(Units 2, 3, 4)*
- *Given* the same fixture, *when* the admin exports the currently-filtered (error-only) table as
  CSV, *then* the downloaded file's rows exactly match the filtered table's rows, headers and
  footer row present. *(Unit 5)*
- *Given* a `member`-role session, *when* they visit `/admin/llm-usage`, *then* they see the
  identical screen (same KPIs, charts, table, export button) an `admin` session would see for the
  same tenant/range — the end-to-end proof of the both-roles-full-visibility decision, not just the
  unit-level DOM check above. *(Unit 6)*

## Required amendments to other specs

- `docs/specs/spec-llm-observability.md`: document the new `ListUsageEntries` method on `UsageQuery`
  and the `UsageEntryFilters`/`UsageLogEntry`/`UsageEntryPage` types (Decision 1) as the first real
  consumer of this module's read side.
- `docs/specs/spec-accounts.md`: document `GetLlmUsageSummary`/`GetLlmTotalCost`/
  `ListLlmUsageEntries`/`ExportLlmUsageCsv`, their four HTTP routes, and the new `LlmUsage` CASL
  subject (`read`, both roles — no `manage` rule).
- `docs/adr/0005-admin-webapp-package.md`: no amendment needed to the ADR's own decision (the nav
  shell already exists per `spec-connector-health.md`'s 2026-08-08 amendment); only `AppShell`'s
  `NAV_ITEMS` array gains one entry, the same kind of change SSO/wiki-export/OAuth-clients already
  made without a further ADR amendment.

## Open items for validation

- The spike-detection threshold (2× trailing-7-day mean, Decision 5) is marked
  assumption-pending-validation — no historical usage data exists anywhere in this system to
  calibrate against. Revisit once this ships and real multi-week tenant data exists, same class of
  open item as `spec-connector-health.md`'s unvalidated recoverability metric.
- The 90-day date-range/export cap (Decision 4) is a judgment call with no usage-volume data to
  size it against. If real tenants routinely need wider historical exports, this is the number to
  revisit first.
- This is the first screen in `packages/admin` to use Recharts. If chart rendering performance or
  bundle-size impact turns out worse than expected at real data volumes, that's a finding for Unit 3
  to surface, not something this PRD can size in advance without a working prototype.

## Decision log

- 2026-08-24: Initial draft. Scope decided via PO interview: problem signals limited to errors +
  cost/volume spikes (not latency outliers or unpriced-cost gaps, both left out of v1); full cost
  visibility for both `admin` and `member` roles, no field-level redaction by role; CSV export
  bounded by a date-range cap (90 days) rather than a row-count cap, enforced both client- and
  server-side.
- 2026-08-24: Revised after `prd-review` pass 1 (Weak on requirement testability, testable-behavior
  handoff) — cut the day-of-week/hour-of-day breakdown chart from Scope entirely (it had no shape
  spec at the same level of detail as every Must-priority chart, and was already lowest-priority);
  restated the 2s p95 initial-load target in UX & Design → Flows, not only the NFR section, matching
  `spec-connector-health.md`'s own precedent for that cross-reference.
- 2026-08-24: Revised after `prd-review` pass 2 (Weak on NFRs — Security sub-check; Weak on
  requirement testability) — added a dedicated `LLM_USAGE_EXPORT_TENANT_LIMIT` rate-limit bucket to
  Decision 3/Security NFR for the CSV export route specifically (a self-inflicted repeated-request
  resource-exhaustion risk the original "no third-party load" rationale for skipping rate-limiting
  didn't actually cover); closed an ambiguity in Decision 5's spike formula (a trailing-window day
  with zero calls has no row at all from `GetUsageSummary`, and now explicitly counts as `cost_usd =
  0` in the mean rather than being silently excluded from the denominator); clarified Unit 6's
  dependency on Unit 3 (a nav link needs a real route behind it) rather than the previous "could land
  alongside it" hedge; added matching test coverage for both fixes.
- 2026-09-08: Amended per `docs/plans/plan-knowhow-conversion-phase-0-1.md` Phase 1, implementing
  the 2026-09-07 revision of `docs/adr/0003-open-core-licensing-and-distribution-model.md` — added
  a new "Licensing" section: `disabled`/a caught `getStatus` failure refuses all four routes with a
  `402` before any use case executes; `warning` adds a `license_warning` field to the three
  JSON-returning routes' responses and an `X-License-Warning` header to the CSV export route;
  `valid` is unchanged. This is the first and, per this revision, the *only* code path in knowhow
  that still consults `licensing/`'s `LicenseStatusProvider` — `mcp-server/`/`wiki/` were de-gated
  by the same revision. No prior Decision (1–7) changed.
