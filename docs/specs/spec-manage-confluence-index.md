# Confluence Index Scoping & Page-Level Reporting — PRD

Status: draft · Owner: Andy Beak · Last updated: 2026-08-26

Extends `spec-connectors.md` (the Confluence connector's container-selection model) and
`spec-connector-health.md` (the admin dashboard's health-reporting pattern) rather than
re-deciding either. Implements within `docs/rules/architecture.md`'s module boundaries.

**Prior art in this repo:** `spec-connector-health.md`'s Connectors screen
(`packages/admin/src/screens/connectors/`) is the closest precedent for the reporting half of
this PRD — its loading/error/retry pattern, badge-always-has-text rule, and (for containers)
health-list shape are reused directly. `spec-webhook-connector.md`'s durable-inbox and
per-document-failure-isolation machinery is the closest precedent for the new per-page status
tracking this PRD introduces. Unlike `spec-connector-health.md`, which surfaced *existing*
tracking data with no new tables, this PRD's reporting half **does** require new schema — no
per-document (per-page) outcome is tracked anywhere in the system today (verified: `documents`
carries no status/error field, and `connector_sync_state` tracks failures only at container
granularity, per `spec-connectors.md`'s "per-document failure isolation" item, which records a
failure into container-level `last_error` and moves on, not into any per-document record).

## Problem & Goal

**Problem.** The Confluence connector's only selection mechanism today is "index every current
page in this space" (`spec-connectors.md`'s `containerKeys` = space keys, resolved via CQL
`space = "X" and type = "page"`). An operator configuring a tenant's Confluence integration has
no way to scope narrower than a whole space — if only one team's subtree of a large, noisy space
is relevant, the operator's only choice is "index everything in the space" or "index nothing in
the space." This directly harms the end user who searches/asks the knowledge base: an
over-broad space pulls in irrelevant pages that dilute retrieval quality and extracted facts,
and there is no way to fix that without either restructuring the tenant's actual Confluence
space (not knowhow's to control) or accepting the noise.

Separately, once pages *are* indexed, nothing in the product shows which pages are actually in
scope, whether each one is successfully staying up to date, or why a given page might be
missing from search results. `ListConnectorHealth` (`spec-connector-health.md`) reports at
*container* (space) granularity only — a tenant admin can see "the ARCH space synced 4 minutes
ago with no error," which says nothing about whether a specific page inside that space actually
indexed successfully. Today, diagnosing "why isn't this specific page showing up in search"
requires an engineer with direct database access. This harms both personas this PRD serves:

- **The operator** who configures Confluence containers at deploy time
  (`CONNECTORS_CONFLUENCE_INSTANCES`) — needs a finer-grained selection primitive than "whole
  space" so they can scope ingestion to what's actually relevant.
- **The tenant admin/member** using `packages/admin` — needs to see, without engineering
  involvement, exactly which Confluence pages are in scope, when each was last indexed
  successfully, and whether any are currently failing — the same self-service detectability
  goal `spec-connector-health.md` established for connectors, extended to individual pages.

**Goal / success metrics** (structural and directly verifiable, no usage data required):

1. An operator can scope a Confluence container to a single page and its descendants, in
   addition to the existing whole-space mode, **without any change to `connectors/runtime` or
   `indexing/app`** — the same "extension test" discipline `spec-connectors.md` applies to new
   sources, applied here to a new *selection granularity* within an existing source.
2. 100% of Confluence pages currently in indexing scope for a tenant appear in the new report,
   each with a last-attempt timestamp and a success/failure status, verified against a fixture
   tenant with a mix of successfully indexed, never-attempted, and failing pages.

## Scope

### In scope

- A second Confluence container selection mode, **page + descendants**, alongside the existing
  **whole space** mode.
- Dynamic descendant resolution: a page added under a page-subtree container's root after initial
  configuration is picked up automatically on that container's next sync.
- Defined behavior when containers overlap (a whole-space and a page-subtree container both
  covering the same space): both sync independently; the overlapping page is indexed once
  (idempotent upsert) and reported once.
- A new page-level report in the admin dashboard: every Confluence page currently in indexing
  scope, its space, its last successful/failed indexing attempt, and — on failure — a
  sanitized, human-readable reason.
- **Stretch, conditional:** a per-page count of extracted facts, included only if it can be
  built as a read-side aggregation without new enrichment-pipeline work (see Decisions and Unit
  5 — confirmed feasible via a join, but real new query work, not "free").

### Out of scope

- **Any UI or self-serve mechanism for editing container selection.** Space keys and
  page-subtree roots remain deploy-time config
  (`CONNECTORS_CONFLUENCE_INSTANCES`), exactly as every container field does today. Making this
  operator-editable at runtime (the API-key/`webhook_container` model
  `spec-webhook-connector.md` uses) is a real, separate product decision — different
  authorization surface, different config-validation timing — explicitly deferred to a
  follow-up PRD, not bundled in here.
- Slack, GitHub, and code connectors. This PRD is Confluence-only; the selection-mode and
  reporting patterns it establishes may generalize later, but that's not decided here.
- Mirroring Confluence's own page-level restrictions/permissions. This is a pre-existing gap
  (the connector indexes every page in scope regardless of who Confluence itself would let view
  it) that this PRD does not address — noted because it's adjacent, not because it's in scope.
- Any new mutating/remediation action (retry, re-index a single page, exclude a single page from
  the report). This PRD is visibility-only for pages; container-level remediation already exists
  (`spec-connector-health.md`) and is unchanged.
- Proactive alerting/notifications on page-level failures — same non-goal
  `spec-connector-health.md` already carries, extended here for consistency.

### Priority

| Priority | Item |
|---|---|
| Must | Page-subtree selection mode for Confluence containers |
| Must | Dynamic descendant resolution on every sync |
| Must | Defined, non-destructive overlap behavior between containers |
| Must | Per-page report: title, space, last-attempt time, status, sanitized error |
| Must | Report reachable from the existing admin nav/dashboard shell |
| Should | Filter the report to "needs attention only" (failed / never indexed) |
| Should | Search/filter the report by page title or space |
| Could | Per-page extracted-fact count (see Unit 5 — cut first under time pressure; **deferred, not built — see Decision 4's 2026-08-27 status update**) |

Cut under time pressure, in this order (least user-visible-impact first): fact count (Unit 5),
then search/filter (Should), then the "needs attention only" toggle — never the underlying
page list or the page-subtree selection mode itself, since those are the point of the feature.

## Requirements

Atomic, individually testable. Grouped by the two halves of the feature.

**Selection**

- **R1.** An operator can configure a Confluence container in `mode: space` (today's only mode,
  now explicit), indexing every current page in the named space.
- **R2.** An operator can configure a Confluence container in `mode: page_subtree` with a root
  page identifier, indexing that page and every page nested under it in Confluence's page tree.
- **R3.** A `page_subtree` container's set of in-scope pages is re-resolved on every sync (both
  incremental and full); a page created under the root after initial configuration is indexed on
  that container's next sync without any config change.
- **R4.** When more than one configured container (any combination of `space`/`page_subtree`)
  would sync the same page, each container syncs independently and the page is indexed once
  (idempotent upsert, per `spec-connectors.md`'s existing rule-12 guarantee); the report shows
  one row for that page reflecting its most recent sync attempt, regardless of which container
  produced it.
- **R5.** A `page_subtree` container's `fetchAll` full enumeration participates in the
  whole-source deletion sweep (`spec-connectors.md`, "Deletion correctness") exactly as a
  `space` container's does today — a page removed from the subtree (deleted, or moved out from
  under the root) is detected and de-indexed on the next sweep, with no special-casing.

**Reporting**

- **R6.** An admin or member can view a list of every Confluence page currently in indexing
  scope for their tenant, showing at minimum: page title, space, and the Confluence page URL.
- **R7.** Each listed page shows the timestamp of its most recent successful indexing attempt,
  or an explicit "never indexed" state if it has never succeeded.
- **R8.** Each listed page shows whether its most recent indexing attempt succeeded or failed;
  a failed attempt shows a human-readable reason with any credential/token-shaped substrings
  redacted (same sanitization rule `spec-connector-health.md` applies to `last_error`).
- **R9.** The report is reachable from the existing admin nav/dashboard shell
  (`spec-connector-health.md`'s Decision 4), as a new nav destination alongside "Connectors."
- **R10 (Should).** An admin or member can filter the report to pages whose most recent attempt
  failed or that have never been indexed ("needs attention only").
- **R11 (Should).** An admin or member can filter/search the report by page title or space.
- **R12 (Could, stretch).** Where it can be built as a read-side aggregation with no new
  enrichment-pipeline work, each report row additionally shows a count of facts extracted from
  that page.

## Non-Functional Requirements

### Performance, Reliability, Scale

- The report list is **server-side, cursor-paginated from day one** — unlike
  `spec-connector-health.md`'s container list (bounded at ≤50 rows per tenant, client-side
  windowing was acceptable there), a tenant's Confluence page count can reach into the
  thousands, so this feature reuses `packages/cursor-codec/`'s existing composite
  `(sortKey, id)` keyset-cursor primitive (the same shared leaf `llm-usage/`'s and `indexing/`'s
  Postgres adapters already use) rather than inventing a new pagination scheme or deferring
  pagination until a row-count threshold is crossed.
- Quantified targets: the report's first page renders within **2s p95** for a tenant with up to
  5,000 in-scope pages; each subsequent page (default page size 50) responds within **500ms
  p95**.
- The report reflects best-effort, near-real-time state — there is no requirement for the report
  to update live while open (no polling, matching every other `packages/admin` screen's existing
  precedent); a page's row updates on the admin's next visit/reload after that page's next sync.
- A container that is currently quarantined (`spec-connector-health.md`) still shows its
  last-known page rows in the report, not blank/missing rows — quarantine is a sync-scheduling
  state, not a reason to hide previously-collected page history.

### Security

- Every read is tenant-scoped through existing RLS, following `spec-tenancy.md`'s
  resolve-then-acquire pattern, identically to every other tenant-owned table in this system.
- `last_error` is sanitized at the read boundary (redacting `Bearer <token>`, `token=`,
  `apikey=`, `Authorization:`-shaped substrings) before crossing into the admin-visible port —
  the same rule and the same reason `spec-connector-health.md` applies to container-level
  `last_error`, now also applied to the new per-page error field, since it originates from the
  same class of third-party API failure responses.
- This feature introduces no new mutating routes (Requirements are read-only) — no new CASL
  `manage` ability is needed, only `read` visibility, consistent with the "both admin and
  member" decision above.

### Observability

- Per-document sync outcomes (Decision 2, below) are recorded on every attempt, not just
  failures — matching `spec-connectors.md`'s existing "no document failure is silent" rule,
  extended from "recorded in container-level sync state" to "recorded per document."
- A failed report read logs a structured `console.error` on the same convention
  `spec-connector-health.md`'s existing routes use (`{ tenantId, actorUserId, error }`) — this
  feature adds one more read route to an already-established pattern, not a new one.

### Privacy / Compliance

- No new category of personal data is introduced. Page titles/URLs/errors are the same class of
  *operational* metadata `spec-connector-health.md` already surfaces for containers, now at
  page granularity, under the same tenant-RLS boundary.

### Rollout & Release Safety

- The `mode` field defaults to `'space'` for any container that doesn't specify it, so existing
  deploy configs behave byte-for-byte identically after this ships — no config migration
  required for current tenants.
- No feature-flag mechanism exists anywhere in `packages/admin`/`packages/accounts`/
  `packages/connectors` (confirmed by `spec-connector-health.md`'s own prior verification, still
  true) — this PRD does not introduce one. Units (below) are sequenced so each is independently
  revertable: the connector-side selection mode (Unit 1) ships and is observed before the
  reporting units (2–4) begin, matching `spec-connector-health.md`'s own Unit-1-first sequencing
  rationale.

## UX & Design

**Where it lives:** a new admin nav destination, "Confluence Pages," alongside the existing
"Connectors" item in the nav shell `spec-connector-health.md` built. This is deliberately a
*new route*, not an expandable drill-down inside the existing Connectors screen's container
rows — `spec-connector-health.md` explicitly deferred a per-container drill-down as a Could-have
because "no existing disclosure/accordion component" exists in the KnowHow design system and,
at the time, a table row already carried all the data that existed. Both conditions have
changed here (new per-page data exists, and a full route sidesteps the missing-component gap
entirely), so a route is the right shape rather than reopening that deferred item as-is.

**Flows:**
- *Initial load*: `Skeleton` placeholders (matching `ConnectorsPanel`'s existing pattern) while
  the first page of results fetches.
- *Happy path*: admin navigates to "Confluence Pages" → sees a paginated, sortable table of
  pages with title, space, last-indexed time, and status.
- *First use / never indexed*: a page whose container has been configured but which has never
  completed a successful attempt shows an explicit "Never indexed" state, distinct from
  "Failed" — mirroring `spec-connector-health.md`'s existing "Never synced" vs. "needs
  attention" distinction at container granularity.
- *Zero pages in scope*: `EmptyState`/`EmptyStateTitle`/`EmptyStateDescription` (matching
  `ConflictsPanel`/`ConnectorsPanel`'s pattern), noting that container selection is configured
  at deployment time (consistent with the existing Connectors screen's equivalent copy).
- *"Needs attention only" filter yields zero rows*: a distinct `EmptyState` ("No pages need
  attention right now") with a visible way to clear the filter — not the same copy as the
  zero-pages-configured state.
- *Error loading a page*: `Alert tone="danger"` + manual "Retry" `Button`, no auto-retry/polling
  — identical to every other `packages/admin` read failure.
- *Search/filter*: a text `Input` filters by title/space; an empty result set from a search shows
  the same zero-rows treatment as the "needs attention" filter, with copy naming the active
  search term.

**Accessibility:**
- Status is a `Badge`, never color alone (`success`/`neutral`/`danger`, matching
  `ConnectorsPanel`'s existing tone usage — no invented fourth tone).
- Sortable column headers are real, focusable `<button>` elements exposing `aria-sort`, matching
  `spec-connector-health.md`'s established pattern for this exact control.
- The "needs attention only" filter and the search input each have a visible, programmatically
  associated label.
- Pagination controls follow `ConflictsPanel`'s existing cursor-pagination pattern (no page
  numbers, one "Next"/"Previous" control), which is already accessible per that screen's
  existing implementation.

**Responsive:** table scrolls horizontally on narrow viewports, matching every other
`packages/admin` table.

**Consistency with KnowHow design system:** reuses `Table`/`TableRow`/`TableCell`/
`TableCellHead`, `Badge`, `Alert`, `Skeleton`, `EmptyState`, `Pagination`/`PaginationItem`,
`Input`, `Switch` (for the needs-attention toggle, matching `ConnectorsPanel`'s existing
control). No new `@knowhow/ui` component is required.

## Stakeholders & Sign-off

- **Owner (PRD/product):** Andy Beak
- **Engineering sign-off:** owners of `connectors/confluence`, `connectors/runtime`, `indexing`
  (for the read-side join in Unit 3), `accounts` (thin wrapper), `packages/admin` — each gains
  new logic/ports per the Decisions below and must review against `docs/rules/architecture.md`
  before implementation.
- **Design sign-off:** no dedicated design function exists on this project (matches every other
  spec in this repo); the UX & Design section's design-system conformance requirements serve as
  the design bar, reviewed by the engineering sign-off above.
- **QA sign-off:** no dedicated QA role exists; `docs/rules/rule-testing.md`'s pyramid plus this
  PRD's Testing / Key Scenarios section is the checkable substitute, run per unit, gated by CI.
- **Legal sign-off:** not applicable — no new category of user/personal data (Privacy/
  Compliance above).
- **Acceptance criterion, feature-level:** an operator configures a `page_subtree` container;
  the resulting report shows exactly that page and its descendants (and no other pages from the
  same space) with correct last-indexed/status; a page whose most recent attempt failed shows a
  sanitized error; a page added under the subtree's root after initial config appears in the
  report after its next sync with no config change.

## Decisions

### 1. Selection mode is a new container field, not a new SPI concept

`ConfluenceInstanceConfig`'s per-container config gains `mode: 'space' | 'page_subtree'`
(default `'space'`) and, for `page_subtree`, a `rootPageId`. The `Connector` SPI itself
(`FetchRequest.containerKey`) is unchanged — for a `page_subtree` container, `containerKey` is
the root page id, exactly as it's the space key for a `space` container today. This is what
makes Goal #1 ("no change to `connectors/runtime` or `indexing/app`") achievable: the mode only
changes what `buildCql` produces inside `connectors/confluence`, nothing crossing the SPI.

Concretely, `buildCql` gains a `page_subtree` branch. Confluence's CQL supports an `ancestor`
operator for exactly this ("every page whose ancestor is X"); since `ancestor` returns
descendants but not the root page itself, the subtree query is `(ancestor = "<rootPageId>" or
id = "<rootPageId>") and type = "page" and status in (...)`, evaluated fresh on every sync
(satisfying R3's dynamic-resolution requirement for free — there is no separate "resolve
children" step to keep in sync, the CQL query itself is always current). This is stated here for
feasibility confidence, not as a locked implementation detail engineering must follow verbatim.

### 2. Per-document sync-outcome tracking is new, owned by `connectors/runtime`

Confirmed (both by document review and direct schema inspection) that no per-document ingestion
outcome exists anywhere today: `documents.updated_at` (indexing-owned) reflects the last
*successful* write only, and `connector_sync_state.last_error` (runtime-owned) is a single
string per *container*, not per document — a page-level failure is "recorded in sync state and
skipped" per `spec-connectors.md`'s existing per-document-failure-isolation item, but that
record has never been persisted per document, only counted at the container level.

**Decision:** `connectors/runtime` — which already owns per-document failure isolation
(`spec-connectors.md`, kernel responsibility item 6) and already treats delivery to
`indexing/app` as a remote call it must handle errors from (rule 12) — gains a new table it
owns outright (rule 11):

```sql
CREATE TABLE connector_document_status (
  tenant_id         UUID NOT NULL,   -- +RLS, same pattern as connector_sync_state
  source            TEXT NOT NULL,
  source_id         TEXT NOT NULL,   -- same opaque, instance-qualified id documents.source_id uses
  container_key     TEXT NOT NULL,   -- most recent container that attempted this document
  space_key         TEXT NOT NULL,   -- the page's actual Confluence space key (see below)
  title             TEXT NOT NULL,   -- the page's title as of the most recent attempt (see below)
  last_attempted_at TIMESTAMPTZ NOT NULL,
  last_success_at   TIMESTAMPTZ,
  last_error        TEXT,
  PRIMARY KEY (tenant_id, source, source_id)
);
```

This DDL is illustrative, stated for feasibility confidence — like Decision 1's CQL branch, not
a locked schema engineering must reproduce verbatim, as long as the resulting table is runtime-
owned, keyed as below, and carries the same fields.

Keyed on `(tenant_id, source, source_id)` — the same identity `documents` upserts on — rather
than including `container_key` in the key, so R4's dedup requirement (a page covered by two
containers gets one report row) falls out of the schema directly: whichever container attempts
the page most recently overwrites the row, `container_key` becomes "last container to touch
this page" (display-only, not identity-bearing). Written on **every** delivery attempt the
runtime makes to `indexing/app` for a document, success or failure — extending the existing
per-document-failure-isolation code path to persist instead of only count. On a successful
attempt, `last_attempted_at` and `last_success_at` are set to the same timestamp and `last_error`
is cleared to `NULL` — R8's "most recent attempt succeeded" state must never display a stale
error from an earlier failed attempt.

**`space_key` is populated from the Confluence page payload itself, not derived from
`container_key`.** Every Confluence CQL response (`space`-mode or `page_subtree`-mode alike)
includes the page's own `space.key` — Confluence pages always belong to exactly one space
regardless of which container query found them. `connectors/confluence` passes this through on
every `FetchResult` item; `connectors/runtime` persists it as `space_key` on every delivery
attempt, independent of `container_key`. This is what makes R6/R11's "space" column and
space-search work correctly for pages surfaced only by a `page_subtree` container, where
`container_key` holds a root page id rather than a space key and so cannot serve as the report's
"space" value.

**`title` is denormalized the same way, for the same reason.** The Confluence page payload
`connectors/confluence` already receives on every fetch also carries the page's current title;
`connectors/runtime` persists it as a `title` column on `connector_document_status` alongside
`space_key`, refreshed on every delivery attempt (not just successful ones — a page whose most
recent attempt failed still shows its last-known title, not a blank one). This is what makes
R10/R11 (below) implementable as filters on a single runtime-owned table instead of a cross-module
search. `GetDocumentSummaries` (indexing-owned) is retained solely for `source_url`, which has no
filtering/search requirement and stays indexing-owned as the canonical link.

### 3. The report's read port joins two module-owned reads, not a live SQL join

Per architecture rule 9 (no cross-module DB transactions/shared connections) and rule 11 (one
data owner per table), the report cannot query `documents` (indexing-owned) and
`connector_document_status` (runtime-owned) in one SQL statement. Instead:

- `connectors/runtime/app` gains `ListDocumentStatus(tenantId, source, cursor, limit,
  filter?: { needsAttentionOnly?: boolean, search?: string }) → {source_id, container_key,
  space_key, title, last_attempted_at, last_success_at, last_error, cursor, hasMore}`,
  cursor-paginated via `cursor-codec/`, sanitizing `last_error` at the read boundary (same rule
  as `ListConnectorHealth`). `limit` is server-clamped to a maximum of 50 (the default and only
  page size this report offers — matching the Performance NFR's "default page size 50", not
  merely assumed by convention) regardless of what a caller requests, which is what makes
  `GetDocumentSummaries`'s own bounded-batch assumption below hold structurally. `filter.search`
  matches against `title` or `space_key` (both present on this table per Decision 2);
  `filter.needsAttentionOnly` matches rows where `last_success_at IS NULL OR last_success_at <
  last_attempted_at` (never succeeded, or the most recent attempt was a failure) — deliberately
  not a `last_error IS NOT NULL` check, since Decision 2 clears `last_error` on success but a
  predicate resting on that alone would be fragile. Because `title` and `space_key` are
  denormalized onto this runtime-owned table (Decision 2), R10/R11's filtering resolves entirely
  within this one port — no cross-module search is needed.
- `indexing/app` gains a narrow batch read, `GetDocumentSummaries(tenantId, source,
  sourceIds[]) → {source_id, source_url}[]` — bounded to one page's worth of ids (≤50, enforced
  by `ListDocumentStatus`'s own clamp above), not a second full list query. It carries no
  filterable fields, so it plays no role in R10/R11.
- `accounts/app` gains a thin `GetConfluencePageReport` wrapper that calls the first port
  (passing through cursor, limit, and any filter), then the second with that page's `source_id`s,
  and merges the two in application code — the same "read two module-owned ports, compose at the
  boundary" shape `spec-connector-health.md`'s dashboard summary (Decision 5) already establishes
  for combining pull- and webhook-connector health, applied here to combining runtime- and
  indexing-owned data instead.

### 4. Fact count (R12) is a separate, explicitly optional unit

Confirmed via direct schema inspection: a fact is traceable to a document via
`fact_context.subject_id → chunks.id → chunks.document_id`, or via `propositions.document_id`
directly — but no existing query aggregates this per document, and no per-document rollup
column exists. This is real new work (a `COUNT(...) GROUP BY document_id` query, or a
maintained rollup), not a free read of existing data, matching the "only if free" condition this
PRD's requirement carries. It is scoped as its own unit (Unit 5, Could-priority) specifically so
it can be cut without blocking R6–R9's Must-priority delivery.

**Status update (2026-08-27): R12 / Unit 5 is explicitly deferred, not built.** Per this PRD's own
"Open items for validation" and `plan-manage-confluence-index.md` WP5's stated cut condition
("if the measured aggregation latency threatens the Performance NFR's 2s p95 target, it should be
cut per the stated priority order rather than force-fit" / "STOP and report it as explicitly
deferred"), implementation was attempted and stopped for two compounding reasons, either
individually sufficient:

1. **The Performance NFR cannot be measured or confirmed in this environment.** The 2s p95
   acceptance target is stated against "a tenant with up to 5,000 in-scope pages" — no such corpus
   exists or can be responsibly synthesized as a side effect of this optional unit. A correctness
   check against a handful of fixture rows says nothing about whether a `GROUP BY`-style
   aggregation joined through `chunks`/`propositions`/`fact_context` stays within the stated
   latency budget at that scale, and shipping the aggregation without that confirmation would be
   exactly the "force it in" outcome this unit's acceptance criterion was written to prevent.
2. **"A count of extracted facts" is underspecified at the schema level in a way this PRD's own
   Decision 4 does not resolve.** `fact_context` rows exist at two different subject
   granularities today: one `subject_type='chunk'` row per chunk (Phase 1's zero-LLM-cost
   fallback carrier, not itself a meaningfully "extracted" fact) and, separately,
   `subject_type='proposition'` rows attached to Layer 2's atomic extracted statements. Decision
   4's own phrasing — "via `fact_context.subject_id → chunks.id → chunks.document_id`, **or** via
   `propositions.document_id` directly" — offers these as alternative implementation paths without
   settling whether a page's displayed count should be `propositions` rows only (the semantically
   meaningful "facts extracted from this page" reading) or the sum of both subject-type rows
   attached to the document (a literal reading of "count of `fact_context` rows"). These produce
   materially different numbers for any document that has been through both Phase 1 (every
   document) and Layer 2 (documents that have run proposition extraction) — a reasonable engineer
   could defensibly build either, and picking one silently risks shipping a number the product
   owner didn't actually mean.

No code was added for this unit. Both points are resolvable — a corpus-scale perf measurement pass
and a one-line product-owner decision on which count R12 means — but neither is free, and forcing
a guess on either would violate this PRD's own "only if free"/"cut first" framing for R12. Revisit
as a follow-up unit once (a) a realistic-scale tenant corpus exists to measure against, and (b)
the chunk-vs-proposition fact-count semantics are confirmed.

## Phasing / Units

1. **Confluence page-subtree selection mode** (R1–R5, Decision 1) — no dependency. **Risk:
   medium** — new CQL branch and config validation; regression risk against the existing
   `space` mode's behavior, which must stay byte-identical.
   - **Unit acceptance criterion:** a `space`-mode container's fetched page set and CQL query
     are unchanged from before this unit (regression check); a `page_subtree`-mode container
     indexes exactly its root page and current descendants; a page added under the root between
     syncs appears after the next incremental sync with no config change; a page removed from the
     subtree — either deleted outright or moved to a location no longer under the root — is
     absent from the container's next full `fetchAll` enumeration and is de-indexed by the
     existing whole-source deletion sweep with no `page_subtree`-specific handling (R5).

2. **Per-document status tracking** (R6–R8's data foundation, Decision 2) — no *technical*
   dependency on Unit 1 (independent schema/code path), but per Rollout & Release Safety, work on
   Units 2–4 does not begin until Unit 1 has shipped and been observed; Unit 2 is itself a
   prerequisite for Unit 3. **Risk: medium** — new schema, and it changes an existing code path
   (per-document failure isolation) from count-only to persist-per-document.
   - **Unit acceptance criterion:** every document delivery attempt made by the runtime for a
     Confluence container — success or failure — produces or updates exactly one
     `connector_document_status` row for that document; a failure's `last_error` is retrievable
     unsanitized in the raw table and sanitized when read through the port from Unit 3.

3. **Report read port** (Decision 3) — depends on Unit 2 (and reads, unmodified, from
   `indexing/app`'s existing document data). **Risk: low-medium** — cross-module read
   composition, bounded batch size.
   - **Unit acceptance criterion:** `GetConfluencePageReport` returns one paginated page of
     report rows per request, each correctly joining status and document-metadata fields for
     the same `source_id`, cursor-paginated via `cursor-codec/`, tenant-scoped; passing
     `needsAttentionOnly` or `search` narrows results against the full tenant dataset before
     pagination, not only the current page.

4. **Admin report screen** (R6–R11) — depends on Unit 3 and the existing nav shell. **Risk:
   low** — read-only screen, established patterns to copy from `ConnectorsPanel`.
   - **Unit acceptance criterion:** an admin or member visiting "Confluence Pages" sees the
     paginated list with correct title/space/last-indexed/status per Unit 3's data, the
     "needs attention only" filter and title/space search both work, and all states in UX &
     Design → Flows render correctly against fixture data.

5. **Fact count per page** (R12, Decision 4) — depends on Unit 4 shipping. **Risk: medium** —
   new aggregation query, cost/latency not yet measured against a real corpus; explicitly
   Could-priority and cut first under time pressure.
   - **Unit acceptance criterion, if built:** each report row's fact count matches a fixture
     with known chunk/proposition/fact counts for a given document, and the aggregation's added
     latency to the report's page-load time is measured and stays within the Performance NFR's
     2s p95 target; if not built, this requirement is recorded as explicitly deferred in this
     spec's status, not silently dropped.

## Testing / Key Scenarios

Per `docs/rules/rule-testing.md`'s pyramid — unit-heavy, few integration, minimal E2E. Each
scenario is tagged with the Unit it gates.

**Unit (majority):**
- `buildCql` produces the existing space query unchanged for `mode: 'space'` containers
  (regression). *(connectors/confluence — Unit 1)*
- `buildCql` produces the `ancestor`-plus-root query for `mode: 'page_subtree'` containers, for
  both incremental (`since` applied) and full (`since` ignored) fetches. *(connectors/confluence
  — Unit 1)*
- Config validation rejects a `page_subtree` container missing `rootPageId`, mirroring the
  existing "container without scopes" fail-fast rule. *(connectors/confluence — Unit 1)*
- A page previously indexed under a `page_subtree` container's root is absent from that
  container's next `fetchAll` full enumeration once deleted, and separately once moved to a
  location no longer under the root; both cases are detected and de-indexed by the existing
  whole-source deletion sweep with no `page_subtree`-specific branch. *(connectors/confluence,
  connectors/runtime — R5 — Unit 1)*
- Two containers (one `space`, one `page_subtree`) covering the same page each independently
  deliver an upsert for it; the runtime's delivery path treats the second as a harmless
  redelivery (existing idempotent-upsert behavior, exercised against the new mode combination).
  *(connectors/runtime — Decision 1/R4 — Unit 1)*
- A document delivery attempt (success and, separately, failure) writes/updates exactly one
  `connector_document_status` row keyed by `(tenant_id, source, source_id)`, overwriting
  `container_key` to the most recent attempting container while `space_key` is set from the
  page's own space regardless of which container attempted it. *(connectors/runtime — Decision 2
  — Unit 2)*
- A page surfaced only by a `page_subtree` container (never by a `space` container) still
  produces a correct, non-null `space_key` in its `connector_document_status` row — the
  regression case Decision 2 exists to prevent, since `container_key` for that row holds a root
  page id, not a space key. *(connectors/runtime — Decision 2 — Unit 2)*
- `ListDocumentStatus` sanitizes secret-shaped substrings from `last_error` at the read
  boundary while the raw table value is unchanged, same pattern as
  `ListConnectorHealth`. *(connectors/runtime — Decision 2/3 — Unit 2)*
- `GetDocumentSummaries` returns `source_url` for exactly the requested `source_id`s, tenant-
  scoped, and is never called with more ids than one report page's size. *(indexing/app —
  Decision 3 — Unit 3)*
- `ListDocumentStatus` clamps a caller-supplied `limit` above 50 down to 50, and correctly
  applies `filter.needsAttentionOnly` and `filter.search` (matching `title` or `space_key`)
  server-side against the full tenant dataset, not just the current page. *(connectors/runtime —
  Decision 3 — Unit 2/3)*
- `GetConfluencePageReport` correctly merges a `ListDocumentStatus` page with the matching
  `GetDocumentSummaries` batch, including the case where a status row's document was deleted
  from `indexing/` between the two reads (row omitted, not erroring). *(accounts/app — Decision
  3 — Unit 3)*
- A page never attempted (no `connector_document_status` row) renders "Never indexed," distinct
  from a page with a row but `last_success_at IS NULL`. *(packages/admin — R7 — Unit 4)*
- The "needs attention only" filter and the title/space search controls each correctly pass their
  state through to `GetConfluencePageReport`'s server-side `filter` parameter (not client-side
  row-hiding) and render the narrowed result set, including the empty-result state.
  *(packages/admin — R10, R11 — Unit 4)*
- Sortable column headers expose `aria-sort` and toggle correctly; the filter/search controls
  have accessible labels. *(packages/admin — UX & Design → Accessibility — Unit 4)*
- (If Unit 5 is built) the fact-count aggregation returns the correct count for a fixture
  document with known chunk/proposition/fact rows. *(indexing/app — Decision 4 — Unit 5)*

**Integration (few, one per adapter):**
- `connectors/confluence`'s `page_subtree` CQL query against a recorded/contract Confluence API
  response returns the expected page set, per `spec-connectors.md`'s existing per-connector
  contract-test convention. *(connectors/confluence — Unit 1)*
- `connector_document_status`'s Postgres adapter, against a real Postgres instance, correctly
  upserts on repeated writes for the same `(tenant_id, source, source_id)` and is scoped by RLS.
  *(connectors/runtime/adapters/postgres — Unit 2)*
- `GetConfluencePageReport`'s HTTP route, against the real `accounts/adapters/http` server,
  returns correct paginated results and enforces `read "ConnectorHealth"` (reusing the existing
  ability rather than introducing a new one, since this is the same read-visibility class of
  data) for both roles. *(accounts/adapters/http — Unit 3/4)*

**E2E (fewest, critical path only):**
- *Given* a tenant with one `page_subtree` container configured, *when* a page is added under
  its root and the container syncs, *then* the admin report shows that new page with a
  successful status after reload, and pages outside the subtree (elsewhere in the same space)
  never appear. *(Units 1–4)*
- *Given* a tenant with a page whose most recent sync attempt failed, *when* an admin visits the
  report, *then* that page shows "Failed" with a sanitized error message, and toggling "needs
  attention only" isolates it. *(Units 2–4)*

## Open items for validation

- Unit 5 (fact count) is explicitly conditional — its cost against a real corpus is unmeasured
  until built; if the measured aggregation latency threatens the Performance NFR's 2s p95
  target, it should be cut per the stated priority order rather than force-fit.
- This PRD deliberately leaves container-selection configuration as deploy-time-only (Out of
  scope). If real usage shows operators need to iterate on subtree scoping frequently, that's
  the signal to open the follow-up PRD moving Confluence container config to the
  `webhook_container`-style runtime-managed model.

## Required amendments to other specs — APPLIED

- `docs/specs/spec-connectors.md`: documents the Confluence connector's `mode`/`rootPageId`
  container fields and the `page_subtree` CQL branch (new "Confluence container-selection mode"
  paragraph under "The four v1 connectors," plus a Decision log "Amended by
  `spec-manage-confluence-index.md`" entry).
- `docs/specs/spec-connector-health.md`: notes the "Confluence Pages" nav destination alongside
  "Connectors" in the admin shell (Decision log "Amended by `spec-manage-confluence-index.md`"
  entry).
- `docs/specs/spec-accounts.md`: documents `GetConfluencePageReport` as a new thin wrapper use
  case and its HTTP route, reusing the existing `read "ConnectorHealth"` CASL ability (new
  "Amended by `spec-manage-confluence-index.md`" block near "Position and dependencies," the
  `ConnectorHealth` CASL comment, the HTTP endpoint table, and Decision log #31 — all updated in
  place).

## Decision log

- 2026-08-26: Initial draft, scope decided via PO interview — both admin and member can view the
  report; page-subtree containers dynamically pick up new children; overlapping containers dedup
  silently rather than failing config validation; success metrics are structural/visibility-based
  rather than tied to unavailable usage data.
- 2026-08-27: R12 / Unit 5 (per-page fact count) attempted and explicitly deferred, not built —
  see Decision 4's status update. No corpus exists in the implementation environment to confirm
  the Performance NFR's 2s p95 target, and the PRD's own two documented count paths (chunk-level
  vs. proposition-level `fact_context` rows) resolve to different numbers without a product
  decision this PRD doesn't make. WP1–WP4 (R1–R11) are unaffected and remain built.
- 2026-08-27: applied the three "Required amendments to other specs" (found outstanding during a
  `plan-audit` pass — WP1–WP4's code had shipped but the target specs still didn't reflect it):
  `spec-connectors.md` now documents the `mode`/`rootPageId` container fields and `page_subtree`
  CQL branch; `spec-connector-health.md` now cross-references the "Confluence Pages" nav
  destination; `spec-accounts.md` now documents `GetConfluencePageReport`, its route, and its
  reuse of the `read "ConnectorHealth"` ability. See "Required amendments to other specs" above.
