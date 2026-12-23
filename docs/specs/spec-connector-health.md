# Connector & Ingestion Health Visibility (Admin) — Technical PRD

**Status:** Decided, implemented (2026-08-09) · **Owner:** Andy Beak · **Last updated:** 2026-08-09

**Implemented**: `connectors/runtime`'s `listByTenant`/`unparkContainer`, `connectors/webhook`'s
`RedeliverParkedEvents`, `accounts/`'s six management-plane wrappers + `adapters/http` routes +
two new CASL abilities, and `packages/admin`'s dashboard shell + Connectors screen (health
panels, retry/clear-quarantine/redeliver actions) are all built, typechecked, unit-tested, and
pass real-Postgres integration/E2E runs. Its delivery plan, `docs/plans/plan-deliver-connector-
health.md`, sequenced the build and has been removed now that it's complete — the same pattern
`plan-management-plane.md`/`plan-deliver-webhook-connector.md` set.

Amends `docs/adr/0005-admin-webapp-package.md` (introduces a persistent nav/dashboard shell that
ADR 0005 did not anticipate), `docs/specs/spec-connectors.md` (new read/write use cases over
`connector_sync_state`), `docs/specs/spec-webhook-connector.md` (new read/write use cases over
`WebhookContainerHealth`/`connector_push_inbox`), and `docs/specs/spec-accounts.md` (new
management-plane wrapper use cases, HTTP routes, and CASL abilities).

**Prior art in this repo:** `ConflictsPanel.tsx`
(`packages/admin/src/screens/`) is the existing "operational status" screen and sets the UI
conventions this PRD follows (loading/error/retry pattern, badge-always-has-text a11y rule,
cursor pagination). `connectors/runtime`'s `connector_sync_state` table and
`connectors/webhook`'s `WebhookContainerHealth` type are the two existing data sources this
feature surfaces — no new tracking data needs to be captured, only exposed and acted on.

## Problem

Today, nothing in `packages/admin` shows whether a tenant's connectors (Confluence, Slack,
GitHub, code, webhook) are actually keeping the knowledge base up to date. `connector_sync_state`
already tracks `last_incremental_at`, `last_error`, `consecutive_failures`, and `quarantined` per
container, and `connectors/webhook` already tracks `lastReceivedAt`/`lastDeliveredAt`/
`parkedCount`/`lastError` per webhook container — but none of it is exposed through any port an
admin can reach. A tenant admin has no way to know:

1. **Whether a connector has silently stopped working** (quarantined after repeated auth/permanent
   errors, or accumulating transient failures) — the KB quietly goes stale with no signal.
2. **Whether webhook events are backing up undelivered** (`parkedCount > 0`) — a Zapier/Make
   integration can fail indefinitely with the sender believing it's working.
3. **How to recover** without filing a support ticket or waiting for the next scheduled sync
   attempt — there is no "retry now" or "clear this quarantine" path available to a tenant.

This matters to the end user (the tenant admin, and by extension every member who searches/asks
the KB and gets stale or missing answers) because the product's core value — "the KB reflects our
current state" — silently degrades with zero visibility and zero recourse today.

## Goals

- **Detectability**: an admin or member can tell, within one page load, whether any connector
  needs attention — without contacting support or asking an engineer to query the database.
  - *Success metric*: 100% of quarantined pull-connector containers and webhook containers with
    `parkedCount > 0` are visible in the admin UI's health views (dashboard summary + Connectors
    screen), verified by test fixtures covering both connector families.
- **Recoverability**: an admin can attempt recovery from a transient failure themselves, without
  engineering involvement, for the common recoverable cases (rotated credential, transient network
  blip, temporarily-down webhook consumer).
  - *Success metric (assumption pending validation — no historical support-ticket data was
    available to calibrate this)*: for connectors quarantined due to `transient` errors (not
    `auth`/`permanent`), an admin can clear the quarantine and trigger a retry entirely from the
    UI, with the next sync attempt visible as successful or failed within the UI without needing
    to reload outside the existing polling-free/manual-refresh pattern.
- **One home for admin operations**: replace "no landing page, five disconnected URLs" with a
  coherent app shell, so a health issue surfaced on login is the first thing an admin sees, not
  something they'd only find by knowing to visit `/admin/connectors` directly.

## Non-goals

- **Proactive alerting/notifications** (email, Slack, webhook-out) when a connector is quarantined
  — this PRD is scoped to the admin UI surface only. Worth a future PRD once usage data shows
  admins aren't checking the dashboard often enough for passive visibility to be sufficient.
- **Configurable staleness thresholds** ("alert me if no sync in N hours") — no expected-cadence
  concept exists anywhere in the system today; "needs attention" is defined purely from existing
  fields (see Decision 6). Revisit if quarantine/error signals prove insufficient in practice.
- **Cross-tenant or platform-operator views** — this is a tenant-admin-facing feature, scoped by
  the same RLS/tenant boundary as every other `packages/admin` screen.
- **New generic audit-log module** — action logging follows `accounts/`'s existing structured
  `console.info`-after-mutation convention (Decision 7), not a new persisted audit trail. Building
  a `fact_conflicts`-style dedicated audit table for this feature would be scope well beyond what
  detectability/recoverability require.
- **Changing Members/API keys/Conflicts screens' internal behavior.** They gain a
  surrounding nav shell (Decision 4); their existing logic, routes-as-fetched-data, and tests are
  unchanged.

## Scope, in priority order

| Priority | Item |
|---|---|
| Must | Nav/dashboard shell wrapping all five existing screens + new `/admin` home |
| Must | Pull-connector health list (Confluence/Slack/GitHub/code), both roles can view |
| Must | Webhook-connector health list, both roles can view, shown as a separate section |
| Must | Dashboard "needs attention" summary count, admin and member visible |
| Must | Admin-only "Retry sync now" and "Clear quarantine" actions (pull connectors) |
| Must | Admin-only "Redeliver parked events" action (webhook connectors) |
| Should | Filter/sort the connector tables by "needs attention only" |
| Could | Per-container drill-down detail view beyond the table row (deferred — no existing
  disclosure/accordion component in the KnowHow design system; a table row already carries all
  fields that exist, so a drill-down adds UI complexity without new data to show) |

Cut under time pressure, in this order (least user-visible-impact first): the "needs attention
only" filter, then the dashboard summary count (fall back to "visit Connectors screen to check"),
never the underlying health visibility or the nav shell — those are the point of the feature.

## Decisions

### 1. Health read ports, owned by the producing module (architecture rule 3/11)

Following the established pattern (`GetWebhookContainerHealth` in `connectors/webhook/app`) — the module that owns the table owns the
use case:

- `connectors/runtime/app` gains `ListConnectorHealth(tenantId): ConnectorHealthSummary[]`,
  reading `connector_sync_state` via the existing `SyncStateStore`, one row per
  `(connector_instance, container_key)`. No new table, no new store method beyond a
  tenant-scoped `listAll` (today's `listByInstance` is scoped to one instance; this needs every
  instance for a tenant).
- `connectors/webhook/app` gains `ListWebhookContainerHealth(tenantId): WebhookContainerHealth[]`,
  extending the existing single-container `GetWebhookContainerHealth` use case to a tenant-wide
  list, reusing `WebhookContainerStore.getHealthFields()` and `PushInboxStore.countParked()` per
  container.
- Neither port returns ORM types or DB cursors — both return plain DTOs (rule 10).

### 2. `accounts/app` thin wrappers + CASL abilities

Matching the `GetAccountWebhookContainerHealth` precedent exactly:
`accounts/app` adds `GetConnectorHealth` and `GetWebhookHealth`, each a thin
authorize-then-delegate wrapper (`assertCan(ability, "read", "ConnectorHealth")`) around the two
ports from Decision 1 — no re-implementation of the read logic in `accounts/`.

New CASL abilities:
- `read, "ConnectorHealth"` — granted to both `admin` and `member` roles (visibility decision).
- `manage, "ConnectorHealth"` — granted to `admin` only, gates the three mutating use cases below.

### 3. Remediation use cases (admin-only, mutating)

- `connectors/runtime/app` gains `RetryConnectorSync(tenantId, connectorInstance, containerKey)`
  — enqueues/executes one immediate incremental-sync attempt for that container, **outside** its
  normal schedule but through the *exact same* execution path (same `ConnectorError` handling,
  same `retry-policy.ts` backoff/rate-limit logic) as a scheduled run. This is not a bypass of
  existing safety logic — a manual retry that immediately re-quarantines because the credential is
  still broken must behave identically to a scheduled one. **Asynchronous by design:** a sync can
  take anywhere from seconds to minutes depending on container size, and this SPA has zero polling
  anywhere (established precedent) — so the HTTP call *enqueues* the attempt and acknowledges
  immediately; it does not block for the sync's actual outcome. The UI reflects this as a
  "requested," not "succeeded," state (see UX & Design).
- `connectors/runtime/app` gains `ClearConnectorQuarantine(tenantId, connectorInstance,
  containerKey)` — sets `quarantined = false`, `consecutive_failures = 0`,
  `consecutive_error_runs = 0`. Does **not** touch `cursor` (no reason to force a full re-fetch)
  or `consecutive_reschedules` (a distinct backoff-delay counter, unrelated to quarantine state
  per `packages/connectors/runtime/src/domain/sync-state.ts`). **Synchronous:** this is a single
  fast idempotent field write, not a network call to a third-party source — it completes within
  the HTTP response, so (unlike Retry) the UI can show its final outcome immediately.
- `connectors/webhook/app` gains `RedeliverParkedEvents(tenantId, containerKey)` — attempts
  delivery of every currently-parked event for that container, reusing the existing
  `DeliverPushEvents` machinery rather than a new delivery code path. **Asynchronous by design**,
  for the same reason as `RetryConnectorSync`: parked-event count can be large enough that
  delivery takes longer than an HTTP request should reasonably block for.
- **`last_error` sanitization:** `last_error` strings originate from third-party connector API
  clients (Confluence/Slack/GitHub/webhook senders) and can embed request URLs, tokens, or auth
  headers from the failing call. `ListConnectorHealth`/`ListWebhookContainerHealth` redact common
  secret patterns (`Bearer <token>`, `token=...`, `apikey=...`, `Authorization: ...` and similar)
  from `last_error` **at the read boundary**, before returning it to any caller — the raw string
  stays in the database/engineering logs for debugging, only the sanitized form crosses into the
  admin-visible port. This is a new requirement introduced by this feature specifically because
  it's the first surface making `last_error` visible outside engineering.
- All three are wrapped by thin `accounts/app` use cases gated on `manage, "ConnectorHealth"`,
  exposed as `accounts/adapters/http` `POST` routes, matching the Conflicts dismiss/revert
  pattern.
- **Rate limiting (third-party load / abuse protection):** `RetryConnectorSync` and
  `RedeliverParkedEvents` each place outbound load on a system outside knowhow's own
  infrastructure (the connector's source API, or a tenant's own webhook consumer) — a risk
  idempotency alone doesn't bound, since idempotency only stops two concurrent attempts on the
  *same* container, not a hijacked or overzealous admin session sequentially retrying many
  distinct containers, or the same container repeatedly once each prior attempt has resolved.
  Both routes are gated by a new tenant-scoped bucket, `CONNECTOR_ACTION_TENANT_LIMIT` (capacity
  20, refilling one token every 30 seconds) — reusing `accounts/adapters/http/rate-limiter.ts`'s
  existing `TokenBucketRateLimiter` and per-tenant `tenant:<id>` keying convention, the same shape
  already applied to `INVITE_TENANT_LIMIT`/`APIKEY_ISSUE_TENANT_LIMIT`/
  `WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT` for exactly this "hijacked admin session" threat model — not
  a new mechanism. An exhausted bucket returns `429` before the underlying use case is invoked,
  same as every other tenant-scoped mutation route in `accounts/adapters/http`.
  `ClearConnectorQuarantine` is deliberately not included: it's a single synchronous DB field
  write with no third-party call, the same class of action `accounts/`'s existing unlimited
  routes already treat this way.
- **Idempotency (architecture rule 12):** retrying an already-in-progress sync for the same
  container, or clearing quarantine on a container that isn't quarantined, must be safe no-ops,
  not errors — a double-click or a stale UI state must not corrupt `consecutive_failures`
  bookkeeping or trigger two concurrent syncs of the same container.

### 4. Admin nav/dashboard shell

`packages/admin/src/App.tsx` gains a persistent layout component wrapping every route, built from
`@knowhow/ui`'s existing `Topbar` + `Navbar`/`NavbarItem` primitives (verified:
`packages/ui/src/components/{topbar,navbar}/`, both built — `Topbar` is a bare top-bar
container; `NavbarItem` already accepts an `active` prop for current-route styling) — **not** a
new design-system component, and not the invented "no reusable component exists" premise an
earlier draft of this PRD wrongly asserted. `Topbar` holds the brand/actions row; `Navbar` inside
it holds one `NavbarItem` per link (Home, Members, API keys, Conflicts, Connectors). At
and below the 768px breakpoint (UX & Design → Responsive) this collapses into `@knowhow/ui`'s
existing `Sheet`/`SheetOverlay`/`SheetPanel` off-canvas drawer (already the Responsive section's
stated mobile-nav mechanism — Decision 4 and Responsive were previously inconsistent about
whether the shell was bespoke or component-built; they now agree). What *is* new composition,
because none of these primitives implement it out of the box, is: wiring `aria-current="page"`
onto the active `NavbarItem` from the router (the `active` prop only drives styling, not the ARIA
attribute), the skip-to-content link, and the open/close state driving `Sheet` at the 768px
breakpoint — this app-specific wiring is what Unit 1 actually builds, not a from-scratch nav
component. `/admin` becomes a new route, the post-login landing page. `LoginScreen` redirects to
`/admin` instead of `/admin/members` on success. The four existing screens' internal components
(`MembersScreen`, `ApiKeysScreen`, `ConflictsScreen`) are unchanged — only
wrapped.

### 5. "Needs attention" definition

A pull-connector container needs attention if `quarantined = true` OR `last_error IS NOT NULL`
(i.e. its most recent sync attempt failed, even if not yet quarantined). A webhook container
needs attention if `parkedCount > 0` OR `lastError IS NOT NULL`. The dashboard summary count is
the total count of containers meeting either definition, tenant-wide, shown as one number with a
breakdown of pull vs. webhook counts (two numbers can both be zero, or either non-zero) — never a
single conflated total that hides which family has the problem.

### 6. Table design (two sections, per connector family)

The `/admin/connectors` screen has two sections, "Data sources" (pull connectors) and "Webhook
connectors" (push), each its own flat, sortable `Table`/`TableRow`/`TableCell` (reusing
`ConflictsPanel`'s exact table primitives), one row per container, with a "needs attention only"
toggle filter per section. No grouping/drill-down (see Scope: Could-have, deferred). Status is a
`Badge` — never color-only — using three of `@knowhow/ui`'s four actual `Badge` tones (verified:
`packages/ui/src/components/badge/badge.tsx` accepts only `danger`/`neutral`/`primary`/`success` —
there is no `warning` tone on `Badge`, only on `Alert`, confirmed against both prior-art screens'
usage): `success` ("Healthy"), `neutral` ("Recent error" — failed but not yet quarantined, a
lesser severity than the states below), `danger` ("Quarantined" / "Events parked").

### 7. Action logging

Matches `accounts/`'s existing convention exactly (`member-handlers.ts`'s
`console.info("accounts: member role changed", {...})`): each remediation action logs a structured
`console.info` line on success (`{ tenantId, actorUserId, connectorInstance, containerKey, action
}`) — no new persisted audit table (see Non-goals). This applies to all five new routes, not just
the three mutating ones: the two read routes (`GetConnectorHealth`/`GetWebhookHealth`) log a
`console.error("accounts: connector health read failed", { tenantId, actorUserId, error })` on any
unhandled failure, matching the same shape as the mutating actions' failure logging — a broken
read path is exactly as important to notice as a broken action, and Unit 2/3 are otherwise the
least-instrumented parts of the feature.

### 8. Post-deploy verification (in lieu of monitoring infrastructure)

No log aggregation, metrics, or alerting exists anywhere in this codebase (verified) — building
that is out of scope (see Non-goals). Absent that, this feature still needs *some* way to confirm
the five new routes work after deploy, not just a hope that `console.error` gets read. The
concrete mechanism: a post-deploy smoke check — one script (or a step in whatever deploy process
already exists) that calls all five routes against a known fixture tenant/container and asserts
200s, run once per deploy. This is deliberately minimal (no new always-on infrastructure, no
dashboard) but it converts "we'll notice via a user report" into an actual pass/fail gate at the
one moment risk is highest — right after shipping — which is a real, buildable requirement rather
than an accepted gap.

## Non-Functional Requirements

**Performance:** health lists render without pagination for tenants with ≤50 containers per
family (covers all real connector plugin modules today: confluence/slack/github/code/webhook);
beyond that, cursor-paginate identically to `ConflictsPanel` (no page numbers, one "Next" control).
Quantified targets: `/admin` and `/admin/connectors` render their fetched data within 2s p95 for
tenants under the pagination threshold; a remediation action's button shows its loading/disabled
state within 100ms of click (a client-side state change, not network-dependent, so it isn't
blocked on the request itself).

**Security:** every read/write is tenant-scoped through existing RLS (`connector_sync_state`,
`webhook_container`, `connector_push_inbox` already carry `tenant_id`); mutating actions are
CASL-gated server-side (`manage, "ConnectorHealth"`) — the UI hiding action buttons from `member`
viewers is a UX convenience, not the enforcement boundary. `RetryConnectorSync` and
`RedeliverParkedEvents` are additionally rate-limited per tenant (Decision 3's
`CONNECTOR_ACTION_TENANT_LIMIT`, capacity 20 / one token per 30s) since — unlike every other
mutating action this feature introduces — they place load on third-party systems outside
knowhow's own infrastructure; a `429` from an exhausted bucket is treated identically to any
other action failure by the UI (inline row-level error, button re-enables, per UX & Design →
Flows), not a special case.

**Reliability:** manual actions must be safe to retry/double-click (Decision 3's idempotency
requirement); the triggering button is disabled while its request is in flight to reduce (not
rely on, per the above) accidental duplicate submissions. Concrete targets: the accepting HTTP
call for every one of the five new routes (both the two async-enqueue actions and the synchronous
`ClearConnectorQuarantine`) responds within 500ms p95 — none of them block on third-party API
calls or large delivery batches (Decision 3's async-by-design split is what makes this bound
achievable for Retry/Redeliver). A request that fails outright (network error, 5xx) is always
safely re-triggerable — there's no partial-completion state a repeated call could corrupt, per the
idempotency requirement above.

**Observability:** this feature's stated purpose (Problem/Goals) is to move ingestion-health
observability into the tenant admin's own hands — an admin checking the dashboard *is* the primary
detection mechanism for connector-level problems, not a platform-side alert. What's still needed
is engineering's ability to notice a regression in *this feature's own* routes (as opposed to the
connectors it reports on): Decision 7's action logging is extended to the failure path on *all
five* routes, reads and mutations alike, not just the three mutating ones — a failed remediation
action logs a structured `console.error("accounts: connector action failed", { tenantId,
actorUserId, connectorInstance, containerKey, action, error })`, and a failed read logs
`console.error("accounts: connector health read failed", { tenantId, actorUserId, error })`. No
project-wide HTTP request logging, log aggregation, or alerting exists today (verified:
`accounts/adapters/http/accounts-http-server.ts` is a bespoke `node:http` server with only a
catch-all `console.error` on unhandled dispatch errors) — introducing that infrastructure is out
of scope (see Non-goals) and would be its own cross-cutting PRD. What this PRD *does* add in lieu
of it is Decision 8's post-deploy smoke check — a concrete, buildable verification step at the one
moment regressions are most likely, rather than leaving "notice a regression" entirely to chance
log inspection or a user report.

**Privacy/compliance:** `last_error` values are sanitized before crossing the admin-visible port
(Decision 3's `last_error` sanitization requirement) since they originate from third-party API
responses and can otherwise leak tokens/credentials into the admin UI. No other new user/personal
data is introduced — this feature surfaces existing connector *operational* metadata under the
same tenant-RLS boundary every other admin screen already uses.

**Rollout & release safety:** Decision 4 (nav shell) touches every existing admin screen's
surrounding chrome and is Unit 1's stated "Risk: medium." No feature-flag mechanism exists
anywhere in `packages/admin` (verified) or `packages/accounts`, so this PRD does not introduce
one for a single feature — instead, Unit 1 gets a rollback path from sequencing itself, not a
flag: it merges and deploys to production **on its own**, verified against every existing
Members/API keys/Conflicts test with zero behavioral diff, and is left running alone
(observed for regressions via Decision 8's smoke check plus normal usage) before any Unit 2–6 work
begins. Because nothing later depends on Unit 1 being merged until Unit 2 starts, a regression
found during that window is a plain `git revert` of one self-contained change — not a rollback
entangled with any connector-health code, since none exists yet at that point. The kill-switch for
the mutating actions specifically (Units 5–6) is separate and coarser but real: revoking the
`manage, "ConnectorHealth"` CASL grant is a data/config change, not a redeploy, and immediately
removes the ability to trigger Retry/Clear-quarantine/Redeliver tenant-wide while leaving read
visibility intact — the rollback path if those actions misbehave post-release, distinct from
Unit 1's revert-based rollback and from reverting the read-only Units 2–4.

## UX & Design

**Flows:**
- *Initial load*: both `/admin` and `/admin/connectors` show `Skeleton` placeholders (matching
  `ConflictsPanel`'s existing loading pattern) while data fetches, replaced by
  real content within the Non-Functional Requirements' 2s p95 target — restated here because a
  perceived-performance target that only lives in the NFR section is easy for an implementer to
  miss; this is the flow it governs.
- *Happy path*: admin logs in → lands on `/admin` → sees "0 connectors need attention" → optionally
  visits `/admin/connectors` to see all-healthy rows.
- *First use / empty*: tenant has connectors configured but none have ever synced (`cursor IS
  NULL`, no `last_incremental_at`) → row shows an explicit "Never synced" state, not blank cells or
  a false-positive "needs attention" flag (never-synced ≠ quarantined ≠ errored).
- *Zero connectors configured*: `EmptyState`/`EmptyStateTitle`/`EmptyStateDescription` (matching
  `ConflictsPanel`'s pattern), pointing at connector setup (out of scope to build setup UI here —
  today connectors are configured at the composition root, per `spec-connectors.md`; this PRD
  only surfaces health for what's already configured).
- *"Needs attention only" filter yields zero rows*: distinct from the empty state above — the
  tenant has containers configured and they're all healthy, the toggle is just on. Shows the same
  `EmptyState` component but with different copy ("No connectors need attention right now") plus
  a visible way to clear the filter (not a dead end requiring the admin to guess the toggle is
  still on).
- *Error loading health data*: `Alert tone="danger"` + manual "Retry" `Button`, matching
  `ConflictsPanel`'s existing pattern exactly — no auto-retry, no polling (matches this SPA's
  app-wide precedent of zero polling anywhere). On `/admin` specifically, Unit 4's summary depends
  on *two* independent reads (Units 2 and 3) — if only one fails, the dashboard shows the
  succeeding family's real count plus an inline `Alert` for the failed family's count (e.g. "Pull
  connectors: 1 needs attention · Webhook connectors: unable to load — Retry"), never silently
  substituting zero for the failed side or blocking the whole summary on one source's failure.
- *Offline / slow network / request timeout*: identical treatment to any other load failure —
  `Alert tone="danger"` + manual "Retry" for the initial page load; for an in-flight remediation
  action that times out or the connection drops, the action button re-enables and shows the same
  inline row-level error as any other action failure (see below) rather than leaving the button
  stuck in a permanent loading state.
- *Permission-denied*: a `member` who somehow reaches a mutating endpoint gets a 403 from the
  CASL gate (Decision 2); the UI never renders the action button for that role, so this is a
  defense-in-depth case, not a primary flow.
- *Action in-flight / success / failure*: button shows a loading state and disables. Behavior
  diverges by action per Decision 3's sync/async split:
  - **Clear quarantine** (synchronous): on success, the row's fields refresh in place with the
    final cleared state **and** a success `Toast` confirms it (e.g. "Quarantine cleared for
    confluence-space-eng") — matching `ConflictsPanel`'s existing dismiss/revert `Toast` pattern.
  - **Retry sync now / Redeliver parked events** (asynchronous): on the enqueue call succeeding,
    a `Toast` confirms *request accepted* (e.g. "Sync retry requested for confluence-space-eng").
    The row's status `Badge` is left showing its last-known state (it hasn't changed yet) —
    the "requested" state is a separate transient `Text` line under the row's existing fields
    (e.g. "Retry requested at HH:MM:SS"), not a fourth `Badge` tone, since Decision 6 deliberately
    keeps the status `Badge` to the three tones `@knowhow/ui` actually supports. This is not a
    success/failure outcome — the actual sync/delivery hasn't completed yet. The admin sees the
    real outcome (healthy, still-errored, re-quarantined) only on their next visit/reload of the
    screen — no polling is introduced, consistent with this SPA's existing zero-polling precedent.
  - On failure (the enqueue/write call itself fails, not the downstream sync), an inline error
    appears on the row (not a full-page error, not a toast) since the rest of the table is still
    valid data, and the button re-enables for another attempt.
  - Every `Toast` used above (success or request-accepted) is announced to assistive tech via
    `role="status"`/`aria-live="polite"` — a screen-reader user must not depend on visually
    noticing a toast to learn an action was accepted or completed.

**Accessibility:**
- Badges always carry text, never color alone (existing `ConflictsPanel` convention, rule quoted
  directly in its own header comment). Action buttons have accessible labels including the
  container name, not just "Retry" repeated identically down a column.
- Decision 4's nav shell is new composition with no existing accessibility precedent to inherit
  (verified: no other screen has a persistent nav), so it carries its own explicit requirements:
  every nav link is keyboard-reachable in DOM order, the active route's link carries
  `aria-current="page"`, focus outlines are visible (not suppressed) on every interactive nav
  element, and a "skip to main content" link precedes the nav for keyboard/screen-reader users
  landing on any page.
- **Sortable/filterable table controls** (Decision 6) are the other new interactive surface beyond
  nav links and action buttons, and need the same explicit treatment rather than being left to
  "the `Table` component probably handles it": each sortable column header is a real, focusable
  `<button>` (not a `<div onClick>`) carrying `aria-sort` (`ascending`/`descending`/`none`)
  reflecting current state; the "needs attention only" filter is a real checkbox/switch with a
  visible, programmatically-associated label, not a bare clickable pill.
- **Color contrast:** the new nav's text/icons against their background, and every `Badge` tone
  used for connector status (success/neutral/danger, per Decision 6), must meet WCAG AA (4.5:1 for normal
  text, 3:1 for large text/UI components) — verified, no such requirement is documented anywhere
  in the KnowHow design system's `GUIDE.md` today, so this feature states it explicitly rather
  than assuming the existing semantic color tokens already clear that bar. This applies to a
  remediation button's *loading* state too (spinner + label remain meaningfully communicating
  state to the user, so they must stay legible) — genuinely-`disabled` controls are exempt from
  WCAG contrast requirements per the WCAG 2.1 Understanding docs for 1.4.3/1.4.11, so that
  distinction doesn't need separate contrast work, only the loading state does. Worth raising the
  missing tokens as a shared design-system gap (alongside the `Modal` focus-trap gap noted below)
  rather than something to silently re-verify per feature going forward.
- The "Clear quarantine" confirm `Modal` needs its own focus-trap/return handling as part of this
  feature's implementation: verified that `@knowhow/ui`'s `Modal` component
  (`packages/ui/src/components/modal/modal.tsx`) does not implement focus-trap or focus-return
  today (no existing screen's Modal usage relies on it either). This PRD's Modal usage must trap
  focus while open and return it to the triggering button on close — implemented locally to this
  feature, not by modifying the shared component. Flag the shared-component gap separately
  (outside this PRD's scope) since every other `Modal` consumer has the same latent gap.

**Responsive:** tables scroll horizontally on narrow viewports rather than reflow/hide columns —
matches `ConflictsPanel`'s existing table behavior. The nav shell renders as `Topbar` +
`Navbar`/`NavbarItem` (Decision 4) at desktop/tablet widths; **below 768px** (a standard
tablet/mobile breakpoint — verified no breakpoint token exists in the KnowHow `GUIDE.md` today, so
this feature states a concrete value rather than a vague "narrow viewport") it collapses into the
KnowHow design system's existing `Sheet`/`SheetOverlay`/`SheetPanel` off-canvas drawer (manifest
slug `ds-sheet`: "Off-canvas panel (drawer) for mobile nav and side detail";
`packages/ui/src/components/sheet/`), triggered by a menu button in the top bar — reusing an
existing component built for exactly this case rather than inventing a bespoke mobile nav pattern.
At and below that breakpoint,
every tappable control (the menu trigger, sortable column headers, remediation action buttons, the
filter toggle) meets a 44×44px minimum touch-target size — the standard mobile-web baseline (WCAG
2.5.5 / iOS HIG) — beyond just the desktop click-target sizing `ConflictsPanel`'s existing buttons
already use.

**Consistency with KnowHow design system:** reuses `Table`/`TableRow`/`TableCell`/`TableCellHead`,
`Badge`, `Alert`, `Skeleton`, `EmptyState`, `Button`, `Modal`, `Toast`, `Topbar`, `Navbar`/
`NavbarItem`, and `Sheet`/`SheetOverlay`/`SheetPanel` (the last three per Decision 4's nav shell,
with `Sheet` as the mobile nav drawer per Responsive above). "Clear quarantine" uses the confirm
`Modal` since it resets failure-tracking state — "Retry sync now" and "Redeliver parked events"
need no confirmation; both are non-destructive and idempotent (Decision 3). The nav shell
(Decision 4) is app-specific *composition* of four existing `@knowhow/ui` primitives (`Topbar`,
`Navbar`/`NavbarItem`, `Sheet`), not a new `@knowhow/ui` component and not a from-scratch build —
flagged here because assembling them into a persistent app-wide shell, plus the
`aria-current`/skip-link/breakpoint-toggle wiring none of the primitives provide, is still a
deliberate introduction per the design-system rule ("if the answer to 'could this be swapped or
extended later' is yes, define the boundary now").

## Stakeholders & Sign-off

- **Owner (PRD/product):** Andy Beak
- **Engineering sign-off:** owners of `connectors/runtime`, `connectors/webhook`, `accounts`,
  `packages/admin` — each module gains new use cases/ports per Decisions 1–4 and must review
  those against `docs/rules/architecture.md` before implementation.
- **Design sign-off:** no dedicated design function exists on this project (single-owner PRD, no
  design role distinct from the PRD owner, same as every other spec in this repo — none names a
  separate design sign-off either); the design-system conformance requirements in UX & Design
  serve as the design bar instead, checked against `@knowhow/ui`'s `GUIDE.md` and its component
  manifest, and reviewed by the same engineering sign-off above rather than a separate reviewer.
- **QA sign-off:** no dedicated QA role exists on this project; `docs/rules/rule-testing.md`'s
  pyramid plus this PRD's own Testing / Key Scenarios section (amended below) are the checkable
  substitute — a reviewer runs that scenario list against the shipped feature per unit, and CI
  passing is the gate, not a separate QA signature.
- **Legal sign-off:** not applicable — this feature surfaces existing connector *operational*
  metadata already covered by every other admin screen's tenant-RLS boundary (Privacy/compliance,
  Non-Functional Requirements) and introduces no new category of user/personal data; no new legal
  review is triggered beyond what `spec-accounts.md`'s existing tenant-data handling already
  covers.
- **Acceptance criterion, feature-level:** a tenant with at least one quarantined pull connector
  and at least one webhook container with parked events sees both reflected correctly (dashboard
  count + Connectors screen sections), and an admin can clear/retry/redeliver each from the UI
  with the underlying `connector_sync_state`/`webhook_container`/`connector_push_inbox` rows
  updated accordingly.

## Phasing / Build Units

Single planned release (per scope decision — ship together), sequenced internally by dependency,
not split into separate user-facing phases:

1. **Nav/dashboard shell** (Decision 4) — no dependency. **Risk: medium** — touches every existing
   screen's surrounding chrome; regression risk across all four existing screens. Decided, not an
   assumption.
   - **Unit acceptance criterion:** every existing screen (Members/API keys/Conflicts)
     renders and behaves identically to today when reached through the new nav shell, verified by
     their existing test suites passing unmodified; the nav is keyboard-navigable with
     `aria-current` on the active link; at a narrow viewport the nav collapses into the `ds-sheet`
     drawer per UX & Design → Responsive.
2. **Pull-connector health read path** (Decision 1's `ListConnectorHealth`, Decision 2's
   `GetConnectorHealth`, Connectors-screen "Data sources" section) — depends on Unit 1 for a page
   to live in. **Risk: low** — read-only, existing data.
   - **Unit acceptance criterion:** a tenant admin or member visiting `/admin/connectors` sees one
     row per configured pull-connector container, correctly reflecting `connector_sync_state`
     (including the "Never synced" and "needs attention" states per Decision 5), tenant-scoped and
     visible to both roles.
3. **Webhook health read path** (Decision 1's `ListWebhookContainerHealth`, Decision 2's
   `GetWebhookHealth`, Connectors-screen "Webhook connectors" section) — depends on Unit 1. **Risk:
   low** — read-only, existing data, mirrors Unit 2's shape.
   - **Unit acceptance criterion:** the same visiting user sees a second, separate section listing
     one row per webhook container with `lastReceivedAt`/`lastDeliveredAt`/`parkedCount`/
     `lastError`, and Decision 5's webhook "needs attention" definition applied correctly.
4. **Dashboard summary indicator** (Decision 5) — depends on Units 2 and 3 (needs both families'
   data to compute the breakdown). **Risk: low.**
   - **Unit acceptance criterion:** `/admin`'s summary shows the correct pull-count/webhook-count
     breakdown (including the zero/zero case) for a tenant with a mix of healthy, errored, and
     quarantined containers across both families, computed from Units 2 and 3's data without a
     separate read path.
5. **Pull-connector remediation actions** ("Retry sync now," "Clear quarantine," Decision 3) —
   depends on Unit 2. **Risk: high** — new mutating use cases, idempotency/concurrency
   correctness matters (Decision 3), interacts with `retry-policy.ts`'s existing backoff logic.
   - **Unit acceptance criterion:** an admin can trigger both actions from a container's row; a
     `member` never sees the buttons; concurrent/duplicate triggers (double-click, stale UI) for
     the same container never produce two simultaneous syncs or corrupt `consecutive_failures`/
     `consecutive_error_runs` bookkeeping; both success and failure are logged per the
     Observability NFR; "Clear quarantine" resolves synchronously within the response, "Retry
     sync now" acknowledges asynchronously within 500ms p95 without claiming a sync outcome it
     hasn't observed yet (Decision 3).
6. **Webhook remediation action** ("Redeliver parked events," Decision 3) — depends on Unit 3.
   **Risk: medium** — mutating, but reuses existing `DeliverPushEvents` rather than new delivery
   logic.
   - **Unit acceptance criterion:** an admin can trigger redelivery for one webhook container's
     parked events without affecting other containers' parked events; a duplicate trigger while
     one redelivery is in flight for the same container is a safe no-op, not a second concurrent
     delivery attempt.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s pyramid — unit-heavy, few integration, minimal e2e. Each
scenario is tagged with the Build Unit (per Phasing / Build Units) it gates, so a phase boundary
maps directly to a checkable subset of this list. Revised after a `prd-review` pass flagged gaps:
several UX & Design flows/edge-cases had no scenario mapped to them, Unit 6 had no dedicated
happy-path proof, and the E2E count (6) exceeded integration (2), inverting the pyramid's
expected narrowing — the additions below close the coverage gaps at the *cheapest* level that can
actually exercise them (mostly unit, per rule-testing.md rule 9), and Integration grows to match
E2E rather than E2E growing further, per the same rule's "fix the ratio, not just the count."

**Unit (majority):**
- `ListConnectorHealth` returns one entry per `(connector_instance, container_key)` for the
  calling tenant only, with correct `quarantined`/`consecutive_failures`/`last_error` mapping.
  *(connectors/runtime/app — Unit 2)*
- A container with `cursor IS NULL` and no timestamps maps to "Never synced," not "needs
  attention." *(connectors/runtime/app — Decision 5 logic — Unit 2)*
- `RetryConnectorSync` on a container already mid-sync is a safe no-op, not a duplicate execution.
  *(connectors/runtime/app — Decision 3 idempotency — Unit 5)*
- `ClearConnectorQuarantine` resets exactly `quarantined`/`consecutive_failures`/
  `consecutive_error_runs`, leaving `cursor` and `consecutive_reschedules` untouched.
  *(connectors/runtime/app — Unit 5)*
- `ClearConnectorQuarantine` on a container that is not currently quarantined is a safe no-op
  (fields unchanged, no error thrown) — the second named idempotency case from Decision 3, not
  just the reset-when-quarantined path above. *(connectors/runtime/app — Decision 3 idempotency —
  Unit 5)*
- `RedeliverParkedEvents` attempts every parked event for one container, not other containers'
  parked events. *(connectors/webhook/app — Unit 6)*
- `RedeliverParkedEvents` triggered a second time while the first redelivery for the same
  container is still in flight is a safe no-op, not a second concurrent delivery attempt.
  *(connectors/webhook/app — Decision 3 idempotency — Unit 6)*
- `GetConnectorHealth`/`GetWebhookHealth` (accounts/app) reject a caller without `read,
  "ConnectorHealth"`; the three mutating wrappers reject a caller without `manage,
  "ConnectorHealth"`. *(accounts/app — CASL gate — Units 2, 3, 5, 6)*
- Dashboard "needs attention" count correctly sums pull + webhook counts computed via Decision 5's
  definition, including the zero/zero case. *(packages/admin or accounts/app, wherever the
  aggregation is implemented — Unit 4)*
- A failed remediation action logs the structured `console.error` shape from the Observability
  NFR, distinct from the success `console.info` line. *(accounts/app — Units 5, 6)*
- `ListConnectorHealth`/`ListWebhookContainerHealth` redact secret-shaped substrings (bearer
  tokens, `token=`/`apikey=` query params, `Authorization:` headers) from `last_error` before
  returning it, while the raw value remains unchanged in the underlying table. *(connectors/
  runtime/app, connectors/webhook/app — Decision 3 sanitization — Units 2, 3)*
- `RetryConnectorSync`'s and `RedeliverParkedEvents`' HTTP handlers return their "requested"
  acknowledgment without waiting on the underlying sync/delivery to complete (asserted via a fake
  clock or a deliberately slow fake connector in the test double) — proving the async-by-design
  contract, not just documenting it. *(connectors/runtime/app, connectors/webhook/app — Decision
  3 — Units 5, 6)*
- The `CONNECTOR_ACTION_TENANT_LIMIT` bucket used by `RetryConnectorSync`/`RedeliverParkedEvents`
  rejects once its capacity (20) is exhausted for a tenant, independent of the per-container
  idempotency check above — the underlying `TokenBucketRateLimiter` itself is already
  unit-tested generically (`accounts/adapters/http/rate-limiter.test.ts`); this proves the two
  new routes are actually wired to it, not just documented as rate-limited. *(accounts/app —
  Decision 3 rate limiting — Units 5, 6)*
- `GetConnectorHealth`/`GetWebhookHealth` log the structured `console.error` failure shape from
  the Observability NFR when the underlying port throws, matching the mutating actions' failure
  logging rather than going unlogged. *(accounts/app — Units 2, 3)*
- A sortable column header renders as a focusable element exposing `aria-sort`, and toggling sort
  updates that attribute; the "needs attention only" filter exposes an accessible name via its
  associated `Field`/label. *(packages/admin — Decision 6 accessibility — Units 2, 3)*
- Success and request-accepted `Toast`s render with `role="status"`/`aria-live="polite"`.
  *(packages/admin — Decision 6 accessibility — Unit 5, 6)*
- `/admin` and `/admin/connectors` render `Skeleton` placeholders while their fetch is pending,
  replaced by real content once it resolves (mocked read port, no real dependencies needed).
  *(packages/admin — UX & Design → Flows, initial load — Units 1, 2, 3, 4)*
- A tenant with connectors configured but none ever synced renders and a tenant with zero
  connectors configured renders `EmptyState`/`EmptyStateTitle`/`EmptyStateDescription` pointed at
  connector setup — distinct from the "needs attention only" filter's zero-rows state below.
  *(packages/admin — UX & Design → Flows, zero connectors — Units 2, 3)*
- The "needs attention only" filter toggled on with zero matching rows renders a distinct
  `EmptyState` ("No connectors need attention right now") plus a visible, clickable control that
  clears the filter — not the same copy as the zero-connectors-configured state above, and not a
  dead end. *(packages/admin — UX & Design → Flows, filtered-to-zero — Units 2, 3)*
- A single failed health read (mocked rejected fetch, e.g. only the webhook family) renders that
  family's section as an inline `Alert` with a "unable to load" message while the other family's
  real count/rows still render — never silently substituting zero for the failed side, and never
  blocking the whole dashboard/screen on one source's failure. *(packages/admin — UX & Design →
  Flows, partial failure — Unit 4)*
- A single failed health read on initial page load (mocked rejected fetch, both families) renders
  `Alert tone="danger"` plus a manual "Retry" `Button` with no auto-retry/polling; clicking Retry
  re-issues the fetch. *(packages/admin — UX & Design → Flows, load failure — Units 2, 3)*
- A `member` role viewing `/admin/connectors` renders health data with no remediation action
  buttons present in the DOM (not just visually hidden) — the UI-rendering half of the
  permission-denied flow; the CASL-gate rejection itself is proven server-side by the unit test
  above and the integration test below. *(packages/admin — UX & Design → Flows, permission-denied
  — Units 2, 3, 5, 6)*
- The "Clear quarantine" confirm `Modal` traps focus while open (Tab/Shift+Tab cycle stays inside
  the dialog) and returns focus to the triggering row's button on close (confirm, cancel, or
  Escape) — `@knowhow/ui`'s `Modal` provides neither today, so this is this feature's own
  behavior to prove, not the shared component's. *(packages/admin — UX & Design → Accessibility,
  Modal focus-trap — Unit 5)*
- An automated contrast check (e.g. `jest-axe` or equivalent) asserts WCAG AA contrast
  (4.5:1 normal text / 3:1 large text/UI components) for the nav's text/icons and for each
  `Badge` tone used for connector status, including a remediation button's *loading* state — not
  its genuinely-`disabled` state, which WCAG 2.1 §1.4.3/1.4.11 exempt. *(packages/admin — UX &
  Design → Accessibility, color contrast — Units 1, 5, 6)*
- The skip-to-main-content link is the first focusable element on any `/admin` page and moves
  focus to the main content region on activation. *(packages/admin — UX & Design → Accessibility,
  skip link — Unit 1)*
- At and below the 768px breakpoint, every tappable control (menu trigger, sortable column
  headers, remediation action buttons, filter toggle) renders at or above a 44×44px hit target.
  *(packages/admin — UX & Design → Responsive, touch targets — Units 1, 2, 3, 5, 6)*

**Integration (few, one per adapter):**
- `SyncStateStore`'s new tenant-wide `listAll` against a real Postgres instance returns rows
  scoped correctly by RLS. *(connectors/runtime/adapters/postgres — Unit 2)*
- `WebhookContainerStore.getHealthFields()` and `PushInboxStore.countParked()` against a real
  Postgres instance return rows scoped correctly by RLS — the same adapter-honors-its-port proof
  Unit 2 already has, previously missing for Unit 3's own store methods. *(connectors/webhook/
  adapters/postgres — Unit 3)*
- `RetryConnectorSync` against a real `SyncStateStore` (fake-clocked connector double) correctly
  updates `consecutive_failures`/quarantine bookkeeping end-to-end through `retry-policy.ts`'s
  real backoff logic — Unit 5 is this PRD's own highest-risk unit and previously had unit + E2E
  coverage but no integration-level proof that the real adapter and the real retry-policy code
  interact correctly. *(connectors/runtime/adapters/postgres — Unit 5)*
- `ListConnectorHealth`/`ListWebhookContainerHealth` read a real Postgres row whose `last_error`
  contains a secret-shaped substring and return it redacted — proving the sanitization boundary
  holds through the real adapter, not only against the pure function in isolation. *(connectors/
  runtime/adapters/postgres, connectors/webhook/adapters/postgres — Decision 3 sanitization —
  Units 2, 3)*
- `accounts/adapters/http`'s new routes (`GET /connectors/health`, `GET
  /connectors/webhook-health`, `POST /connectors/{instance}/{container}/retry`, `POST
  .../clear-quarantine`, `POST /webhook-containers/{id}/redeliver`) return correct status codes
  (200/403/404) end-to-end through the real HTTP server, for both `admin` and `member` sessions on
  every route; the two rate-limited routes (`retry`, `redeliver`) additionally return `429` once
  `CONNECTOR_ACTION_TENANT_LIMIT` is exhausted for that tenant, matching the existing
  `WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT` 429-test precedent in `webhook-handlers.test.ts`.
  *(accounts/adapters/http — Decision 3 rate limiting — Units 5, 6)*
- `RedeliverParkedEvents` against the real `DeliverPushEvents` machinery and a real Postgres
  `connector_push_inbox` fixture delivers every parked event for one container without touching
  another container's parked events — proving Unit 6 reuses the existing delivery path correctly
  at the adapter level, independent of the UI. *(connectors/webhook/app — Unit 6)*

**E2E (fewest, critical path only):**

Six scenarios, matched by Integration's six additions above — no longer inverted (previously 6
E2E vs. 2 integration). The former "member sees no action buttons" E2E is now the unit-level
DOM-rendering test above (it needed no real backend); this list keeps only what genuinely
requires the full real stack, and each async-remediation scenario's job is proving the
*reload-reflects-real-outcome* behavior specifically — the ack-without-waiting timing contract
itself is already proven at unit level and isn't re-asserted here.

- *Given* a tenant admin with one quarantined Confluence container, *when* they log in, *then*
  the dashboard shows "1 connector needs attention," and *when* they navigate to Connectors and
  click "Clear quarantine," *then* the row updates in place to the cleared state with a success
  `Toast` — a fully-resolved, synchronous outcome, per Decision 3's sync/async split. *(Units 1,
  2, 4, 5)*
- *Given* the same admin then clicks "Retry sync now" on the now-unquarantined container, *when*
  the enqueue call succeeds, *then* a "Sync retry requested" `Toast` appears and the row shows a
  transient "Retry requested at HH:MM:SS" state, and *when* the admin reloads the screen later,
  *then* the row reflects whatever the actual sync attempt resolved to against the real connector
  double and real backoff logic. *(Unit 5)*
- *Given* a tenant admin with parked events on a webhook container, *when* they click "Redeliver
  parked events" and the enqueue call succeeds, *then* a request-accepted `Toast` appears, and
  *when* they reload the screen after the real drain loop runs, *then* `parkedCount` reflects the
  real delivery outcome — Unit 6's own dedicated happy-path proof, previously only exercised
  indirectly via another unit's scenario. *(Unit 6)*
- *Given* an admin on a quarantined container's row, *when* they click "Clear quarantine" twice in
  quick succession (double-click), *then* exactly one clear-quarantine request's effect is
  observed (the row settles into the cleared state once, not toggling or erroring from a
  duplicate) — the user-observable proof of Decision 3's idempotency requirement and Unit 5's
  stated risk, not just the unit-level no-op test above. *(Unit 5 — highest-risk unit, requires an
  end-to-end proof point per its Risk: high tag)*
- *Given* an admin on the Connectors screen at a narrow (mobile-width) viewport, *when* they open
  the nav, *then* it renders as the `Sheet` drawer per UX & Design → Responsive, every nav link
  remains reachable by keyboard with visible focus and correct `aria-current`, the skip-to-content
  link is reachable first and functions, and every tappable control meets the 44×44px touch-target
  minimum — one combined mobile/accessibility pass rather than separate E2E scenarios for each
  sub-requirement already covered individually at unit level. *(Unit 1)*
- *Given* an admin triggering "Retry sync now" while the network request times out, *when* the
  request fails, *then* the button re-enables and an inline row-level error appears — the
  offline/slow-network flow named in UX & Design. *(Unit 5)*

**Post-deploy verification (Decision 8, not a pyramid level):** after each deploy, a smoke check
calls all five new routes against a fixture tenant/container and asserts 200s — the rollout
verification gate described in the Observability NFR, run once per deploy rather than continuously.
*(All units, run after Unit 1 lands and again after Units 2–6 land per the Rollout & release
safety sequencing.)*

## Required amendments to other specs

- `docs/specs/spec-connectors.md`: document `ListConnectorHealth`, `RetryConnectorSync`,
  `ClearConnectorQuarantine` as new `connectors/runtime/app` use cases/ports.
- `docs/specs/spec-webhook-connector.md`: document `ListWebhookContainerHealth` and
  `RedeliverParkedEvents` as new `connectors/webhook/app` use cases, extending the existing
  single-container `GetWebhookContainerHealth`.
- `docs/specs/spec-accounts.md`: document the five new management-plane wrapper use cases, HTTP
  routes, and the `ConnectorHealth` CASL subject (`read` both roles, `manage` admin-only).
- `docs/adr/0005-admin-webapp-package.md`: note the nav/dashboard shell as an evolution of the
  "no nav pattern existed" statement recorded when the Conflicts screen was added — this PRD is
  where that changes.

## Open items for validation

- The "recoverability" success metric (Goals) is marked assumption-pending-validation — no
  support-ticket history was available to set a harder target. Revisit once the feature ships and
  real usage data exists.
- No feature-flag mechanism was found anywhere in `packages/admin` or `packages/accounts`; this
  PRD assumes direct release, sequenced per Phasing / Build Units, with CASL-ability revocation as
  the mutating-action kill-switch (see Non-Functional Requirements → Rollout & release safety).
  Flag to the user if a harder flagging mechanism is expected before this ships.
- The shared `@knowhow/ui` `Modal` component has no focus-trap/focus-return behavior today (a
  pre-existing gap affecting every current Modal consumer, not introduced by this feature). This
  PRD implements that behavior locally to its own Modal usage; fixing it at the shared-component
  level is a separate, unscoped piece of work worth its own ticket.
- The KnowHow design system's `GUIDE.md` documents no responsive breakpoint tokens
  (`--ds-breakpoint-*` or equivalent) and no WCAG contrast-ratio requirement for its semantic
  color tokens (verified — neither exists today, affecting every screen in `packages/admin`, not
  just this feature). This PRD states its own concrete values instead of waiting on the shared
  system (768px breakpoint per UX & Design → Responsive; WCAG AA 4.5:1/3:1 per UX & Design →
  Accessibility), but those values live in this feature's code, not as reusable tokens — the next
  feature needing a breakpoint or contrast check will face the same gap. Worth its own ticket to
  promote both into the design system itself, alongside the `Modal` focus-trap fix above.

## Decision log

- 2026-08-07: Initial draft, scope decided via PO interview — dashboard shell (not just a
  standalone screen), both-roles visibility, remediation actions included in v1, health families
  shown as separate sections, single release covering all of the above.
- 2026-08-07: Revised after `prd-review` pass 1 (Weak on NFRs, UX, plannability, testable-behavior
  handoff) — added quantified performance/perceived-performance targets, failure-path logging,
  the CASL-revocation kill-switch, explicit accessibility/responsive/offline requirements for the
  new nav shell, a success `Toast` (matching `ConflictsPanel`), per-unit acceptance criteria for
  all 6 Build Units, and mapped every Testing / Key Scenarios entry to its Build Unit including
  new idempotency and accessibility/responsive/offline scenarios.
- 2026-08-07: Revised after `prd-review` pass 2 (Weak on NFRs, UX; plannability now Strong) —
  split `RetryConnectorSync`/`RedeliverParkedEvents` (async, 500ms-ack) from
  `ClearConnectorQuarantine` (synchronous) since this SPA has zero polling and the earlier draft
  implied an outcome it couldn't actually observe without one; added `last_error` sanitization
  (privacy gap: raw third-party error strings could leak tokens/credentials into the admin UI);
  added WCAG AA contrast and a concrete 768px breakpoint (neither exists as a design-system token
  today — flagged as shared-system gaps alongside the `Modal` focus-trap gap); reframed
  Observability around the feature's actual purpose (admin self-service, not platform alerting)
  rather than gesturing at monitoring infrastructure that doesn't exist and is out of scope.
- 2026-08-07: Revised after `prd-review` pass 3 (NFRs and UX still Weak on narrower points; all
  gate dimensions Strong) — added Decision 8 (post-deploy smoke check) as a concrete, buildable
  verification step in lieu of monitoring infrastructure; extended failure-path logging to the two
  read routes, not just the three mutating ones; gave Unit 1 (nav shell) an explicit revert-based
  rollback path tied to its own isolated deploy step rather than only a "verify tests pass"
  statement; added accessibility requirements for the new table's sort controls and filter toggle,
  `aria-live`/`role="status"` on toasts, and scoped the contrast requirement to cover a button's
  loading state while correctly exempting genuinely-disabled controls per WCAG 2.1; surfaced the
  perceived-performance target as an explicit Flows entry (initial-load skeleton), not only an NFR
  number; added corresponding test coverage for all of the above.
- 2026-08-07: Revised after `prd-review` pass 4 (NFRs now Strong; UX still Weak on three narrow
  points) — added the filtered-to-zero-rows empty state (distinct from the zero-connectors-
  configured empty state), a partial-failure flow for the dashboard's two-source aggregation
  (Units 2/3 can fail independently), and a 44×44px minimum touch-target requirement for mobile
  viewports.
- 2026-08-07: Revised after `prd-review` pass 5 — corrected Decision 6's status-badge tone scheme
  after verifying `@knowhow/ui`'s actual `Badge` component has no `warning` tone (only `danger`/
  `neutral`/`primary`/`success` exist); changed "Recent error" from an invented `warning` tone to
  `neutral`, and resolved the "Retry requested" transient state as separate `Text`, not a fourth
  `Badge` tone, so the async-action flow no longer depends on a tone that doesn't exist.
- 2026-08-07: Added the missing-breakpoint/contrast-tokens shared design-system gap to Open items
  for validation as its own tracked item, alongside the existing `Modal` focus-trap and
  recoverability-metric items — previously only mentioned inline in UX & Design, not tracked.
- 2026-08-08: Revised after `prd-review` pass 6 (Weak on UX, stakeholder traceability,
  testable-behavior handoff) — corrected Decision 4's false claim that `@knowhow/ui` has no
  reusable nav/app-shell component: it actually ships `Topbar`, `Navbar`/`NavbarItem`, and
  `Sheet`/`SheetOverlay`/`SheetPanel` (all built, verified against source), so the nav shell is
  now specified as composition of those existing primitives plus this feature's own
  `aria-current`/skip-link/breakpoint wiring, not a from-scratch build — corrected in Decision 4,
  its Responsive restatement, and its Consistency-with-design-system restatement, all three of
  which previously repeated the same error; added explicit design/QA/legal sign-off statements to
  Stakeholders & Sign-off (none exist as separate functions on this project, so the design-system
  conformance requirements and the Testing / Key Scenarios list serve as their respective
  substitutes, stated explicitly rather than left silent); closed ten Testing / Key Scenarios gaps
  with no mapped scenario (partial dashboard failure, Modal focus-trap/return, single- and
  initial-load failure states, both empty states, initial-load skeleton, touch targets, skip link,
  color contrast including loading state) at unit level per rule-testing.md's cheapest-level rule;
  gave Unit 6 its own dedicated happy-path E2E instead of only appearing bundled into another
  unit's scenario; and rebalanced Integration from 2 to 6 scenarios (matching E2E's 6, previously
  inverted) by adding real-adapter proofs for Unit 3's store methods, Unit 5's retry-policy
  interaction, the sanitization boundary, and Unit 6's redelivery path — while demoting the
  UI-only member-view scenario from E2E to unit level, since it needed no real backend; also fixed
  a stray cross-reference in Non-goals that cited Decision 5 for the nav shell (actually Decision
  4).
- 2026-08-08: Revised after `prd-review` pass 7 (Weak on NFRs — Security sub-check only; all gate
  dimensions Strong) — added a rate-limiting requirement to Decision 3 for `RetryConnectorSync`
  and `RedeliverParkedEvents`, the only two remediation actions that place load on third-party
  systems (idempotency alone bounds concurrent same-container retries, not a hijacked session
  sequentially hitting many containers). Reuses `accounts/adapters/http/rate-limiter.ts`'s
  existing per-tenant `TokenBucketRateLimiter` convention (a new `CONNECTOR_ACTION_TENANT_LIMIT`
  bucket, same shape as `INVITE_TENANT_LIMIT`/`APIKEY_ISSUE_TENANT_LIMIT`/
  `WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT`) rather than introducing a new mechanism; restated in the
  Security NFR, and added matching unit (bucket-wiring) and integration (429-through-real-HTTP)
  test coverage.

**Amended by `spec-manage-confluence-index.md` (decided, applied 2026-08-27):** the nav shell
this spec built (Decision 4, `packages/admin/src/shell/AppShell.tsx`'s `NAV_ITEMS`) gains a new
role-less destination, "Confluence Pages" (`/admin/confluence-pages`), alongside the existing
"Connectors" entry — a per-page sync-status report scoped to Confluence, complementing this
spec's own per-container `ListConnectorHealth` dashboard rather than replacing any part of it.
No change to `visibleNavItems`'s role-filter logic (both admin and member see it, same as every
other unconditional entry) and no change to any of this spec's own Build Units.

## Amendment: diagnostic detail for admins (decided, backend applied 2026-12-21)

**Problem.** An admin who saw "1 connector needs attention" (`Recent error: Entity failed to be
updated: 3`, an Apache AGE concurrent-update error) could not tell which connector, which document
failed, whether the run was progressing, or whether it would clear by itself. Causes: `last_error`
held only the LAST document error with no document id; a run that finished with failed documents
looked the same as a run that failed; the in-flight activity view counted pages (100 documents each,
indexed one by one with LLM enrichment), so a slow page looked like a hang; and
`connector_document_status` was written for Confluence only. This amendment changes the backend
only; the admin screens (dashboard list, row states, "Running now", detail sheet, "Copy
diagnostics") are a separate slice that builds on the contract below.

**Decisions.**

- **A1 - the stored document error names the document.** `SyncContainer` stores `lastDocumentError`
  as `{qualifiedSourceId}: {message}` (`{connectorInstance}:{sourceId}`). The raw message is still
  what `connector_document_status.last_error` holds.
- **A2 - last-run counts and error origin on `connector_sync_state`** (migration
  `connectors/runtime` `0010_connector_sync_state_run_counts.sql`): `last_run_documents_delivered`
  and `last_run_documents_failed` (`INT NOT NULL DEFAULT 0`, counts of the most recent run so far,
  written on every page and on a connector error through the existing `nextSyncState` transition;
  a budget-exhausted reschedule carries them forward) and `last_error_origin`
  (`'run' | 'documents' | NULL`: a `ConnectorError` ended the run, or the run completed and only
  documents failed). Existing rows read as 0 / 0 / NULL.
- **A3 - activity registry.** `SyncActivityRecorder.documentProcessed(runId, 'delivered' | 'failed')`
  is called per document; `SyncActivityEntry` gains `documentsDelivered`, `documentsFailed` and
  `lastProgressAt` (any page or document moves it). Surfaced unchanged through `ListSyncActivity`
  and `GET /api/accounts/activity`. The registry stays in-memory and best-effort.
- **A4 - per-document status for every source, failures only.** Confluence behaviour is unchanged
  (every attempt). For other sources a failure upserts the `connector_document_status` row and a
  later success runs `recordSuccessIfFailing`, a plain `UPDATE ... WHERE last_error IS NOT NULL`
  that never inserts; so volume is bounded by failures, plus one cheap keyed UPDATE per successful
  document (a known cost; if it matters, gate it on "this container has a failure row").
- **A5 - failed run vs completed with errors, without a new status.** `ConnectorHealthSummary` keeps
  `status` (`healthy | recent_error | quarantined | never_synced`) and its meaning, so the
  "needs attention" predicate and quarantine semantics are untouched. A derived `lastRunOutcome`
  (`'failed' | 'completed_with_errors' | null`, from `last_error_origin`; a legacy row with an error
  and no origin reads `'failed'`) tells the two apart.
- **A6 - one server-side error classifier.** `connectors/runtime/src/domain/error-class.ts`
  (`classifyError`) is the only place that decides `errorClass: 'transient' | 'persistent' | null`.
  Transient: the AGE family (`Entity failed to be updated`, `tuple concurrently updated`). Everything
  else with an error is persistent. It runs on the RAW message; the exposed text is sanitized.
- **A7 - failing-documents read.** New `ListConnectorFailingDocuments` use case over a new
  `DocumentStatusStore.listFailingByContainer` (documents of one `{connectorInstance, containerKey}`
  whose latest attempt failed, newest first, capped, plus `total`). Wrapped by accounts'
  `GetConnectorFailingDocuments` behind a new admin-only CASL ability `read ConnectorDiagnostics`
  (no member grant) and exposed as `GET /api/accounts/connectors/failing-documents`. Tenant
  isolation is the existing RLS on `connector_document_status`.

**HTTP contract additions** (full field list in `packages/accounts/src/adapters/http/contract.ts`):
`ConnectorHealthSummaryDto` gains `nextAttemptAt`, `lastRunDocumentsDelivered`,
`lastRunDocumentsFailed`, `lastRunOutcome`, `errorClass`; `ActivitySyncDto` gains
`documentsDelivered`, `documentsFailed`, `lastProgressAt`; new `GET
/api/accounts/connectors/failing-documents?connectorInstance=&containerKey=&limit=` returning
`{ documents: FailingDocumentDto[], total }` (default limit 10, max 50; 400 `invalid_argument` with
`field` for a missing/invalid parameter; 403 for a member).

**Amends** `spec-connectors.md` (sync-container delivery bookkeeping, `connector_sync_state`
columns), `spec-accounts.md` (one more admin-only wrapper, route and CASL subject) and
`spec-activity.md` (three more fields per in-flight run).
