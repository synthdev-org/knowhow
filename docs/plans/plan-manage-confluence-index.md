# Confluence Index Scoping & Page-Level Reporting — Implementation Plan

**Status: Proposed.** Sequences `docs/specs/spec-manage-confluence-index.md` (Status: draft) into 5
work packages (WP1–WP5), one per PRD Unit. This plan decides nothing the PRD,
`docs/rules/architecture.md`, or `docs/rules/rule-testing.md` already decided — where this plan
and the PRD disagree, the PRD wins; where any document and the two rules docs disagree, the rules
win. Two gaps in the PRD's own illustrative schema (Decision 2's DDL) are corrected here, flagged
explicitly below, not silently patched.

**What this builds.** A `page_subtree` Confluence container-selection mode alongside today's only
`space` mode (Unit 1); a new `connector_document_status` table, owned by `connectors/runtime`,
persisting per-document sync outcomes on every Confluence delivery attempt, written from the one
shared per-document delivery loop every source's sync runs through but gated to `source ===
"confluence"` (Unit 2 — see Assumption A2; the PRD's own Out of Scope section reserves
generalizing this to other sources for a future PRD, so this plan does not silently ship it for
them); a cross-module report read composing `connectors/runtime`'s new per-document data with
`indexing/app`'s existing document metadata (Unit 3); and a new "Confluence Pages" admin screen
(Unit 4). Unit 5 (per-page fact counts) is Could-priority and cut first under time pressure, per
the PRD's own stated cut order.

**Revision note (post plan-review pass 1):** this revision fixes 8 blocking findings — a CQL
injection gap in the `page_subtree` branch (rootPageId now escaped, §WP1), WP2's tracking write
scoped to `source === "confluence"` only rather than silently covering all four connector sources
(§WP2, Assumption A2), an ambiguous success/failure code shape in `sync-container.ts` that could
mislabel a successful index as failed or let a write failure abort a sync page (§WP2, now an
explicit nested-try/catch shape), a silent-misconfiguration gap for an invalid `rootPageId`
(§WP1, now logged), an underspecified rollback sequence that could drop a live-depended-on table
(§5, now ordered explicitly), 4 test files that construct `ConfluenceInstanceConfig` directly and
would break un-mentioned (§WP1, now listed), and two missing tests (a write-failure-resilience
unit test and a real-Postgres filter integration test, both §WP2).

## 0. Instructions to the implementing agent

Read these before writing any code, in this order:

1. `docs/rules/architecture.md` and `docs/rules/rule-testing.md` — binding on this repo.
2. `docs/specs/spec-manage-confluence-index.md` in full — this plan sequences it, it does not
   restate its rationale. Decision numbers (`Decision 1`–`Decision 4`) referenced below are its
   sections.
3. `docs/specs/spec-connectors.md` and `docs/specs/spec-connector-health.md` — the two specs this
   PRD extends without re-deciding.

Reference implementations — mirror these, not invented shapes:

- `apps/server/src/config/connectors.config.ts:236-238` (`ValidatedSlackContainer extends
  ValidatedContainerBase`) and its inline per-container extension at lines 400-407
  (`parseSlackInstances`'s `containers: requireContainers(...).map(...)` block) — the exact
  precedent WP1's `ValidatedConfluenceContainer` (a new `mode`/`rootPageId` per-container
  extension) copies. Do **not** widen `ValidatedContainerBase` itself (lines 197-202) — every
  other source's containers stay untouched, per architecture rule 14 (narrow, purpose-built
  shapes, not a widened shared one).
- `apps/server/src/config/connectors.config.ts:138-143` (`requireScopes`'s fail-fast error
  message shape: `"a container without scopes is a config error"`) — the exact error-message
  convention a new `rootPageId`-required-when-`page_subtree` check copies.
- `packages/connectors/confluence/src/domain/cursor.ts:85-99` (`buildCql`) — the function WP1
  adds a `page_subtree` branch to; the existing `space` branch must stay byte-identical
  (regression requirement, R1). The existing `space` branch escapes its interpolated value via
  `escapeCqlLiteral(containerKey)` (line 86) before building the CQL string — the new
  `page_subtree` branch **must** apply the same `escapeCqlLiteral` to `rootPageId` before
  interpolating it. `rootPageId` is deploy-time operator config, but so is `containerKey`, and
  the existing code already treats that as worth escaping — an unescaped `rootPageId` would let a
  crafted config value (or a compromised config source) break out of the CQL literal and alter
  the query's logic (e.g. pulling in an unintended space). This was found in plan-review's
  security pass, not stated in the PRD, whose own illustrative CQL template also omits it.
- `packages/connectors/confluence/src/domain/map-page.ts:58` (`metadata: { spaceKey: page.space
  ?.key ?? null, ... }`) — confirms the PRD's claim that `space.key` is already extracted from
  every Confluence API response; it lives in `SourceDocument.metadata` (untyped), not as a
  first-class SPI field — WP2's extraction from this bag is a plain inline expression at the one
  Confluence-gated call site (`(event.document.metadata?.spaceKey as string | undefined) ??
  null`), not a new exported cross-source utility (see Assumption A2 — a generic helper would be
  speculative generality for what is, after Assumption A2's `source === "confluence"` gate,
  exactly one real caller).
- `packages/connectors/runtime/src/app/sync-container.ts:229-257` — the per-document
  success/`catch` loop every one of the four connector sources' syncs already runs through.
  This is WP2's exact extension point, but the new `connector_document_status` write must be
  gated `if (config.source === "confluence")` at this call site (Assumption A2) — the PRD's own
  Out of Scope section reserves generalizing per-document tracking to Slack/GitHub/Code for a
  future PRD ("the selection-mode and reporting patterns it establishes may generalize later, but
  that's not decided here"), so this plan does not silently ship that generalization as a side
  effect of where the extension point happens to live. The write must also be wrapped in its own
  nested `try`/`catch`, independent of the existing indexing `try`/`catch` around it — see WP2's
  exact code shape below; a naive reading of "call it after success, call it in the catch" risks
  either mislabeling a successful index as failed (if placed inside the existing catch) or letting
  a status-write failure propagate out of the loop and abort the rest of that page's deliveries
  (found in plan-review's observability pass).
- `packages/connectors/runtime/src/app/list-connector-health.ts:45-67` (`toConnectorHealthSummary`
  applying `sanitizeLastError`, then `ListConnectorHealth.execute`) — the read-boundary
  sanitization shape `ListDocumentStatus` (WP2) copies. Note it is **not** cursor-paginated
  (returns a plain array) — `ListDocumentStatus` needs genuinely new pagination plumbing via
  `cursor-codec`, it is not a straight copy of this file's shape.
- `packages/connectors/runtime/src/domain/sanitize-last-error.ts:78-133` (`sanitizeLastError`) —
  reuse this exported function verbatim; do not reimplement redaction.
- `packages/cursor-codec/src/composite-cursor.ts:35-68` (`encodeCompositeCursor`/
  `decodeCompositeCursor`) and its real usage at `packages/llm-usage/src/adapters/postgres/
  pg-usage-query.ts:100,112-114` — the exact cursor shape `PgDocumentStatusStore` (WP2) copies.
  This is `connectors/runtime`'s first use of `cursor-codec` — new wiring, not existing.
- `packages/indexing/src/app/list-document-refs.ts:23-30` — the exact
  `tenantResolver`-check-then-delegate shape `GetDocumentSummaries` (WP3) copies. `GetDocumentSummaries`
  needs a **new** `DocumentStore` method (batched by `sourceIds[]`) — no existing method takes an
  id-array batch parameter (`packages/indexing/src/domain/ports.ts:69-90`).
- `packages/accounts/src/app/get-connector-health.ts:26-33` — the exact
  `assertCan(defineAbilityFor(...), "read", "<Subject>")`-then-delegate shape every accounts/app
  wrapper in this PRD copies. **Note**: no existing `accounts/app` file composes *two*
  cross-module ports in one use case today (`get-connector-health.ts` and `get-webhook-health.ts`
  are each single-port) — `GetConfluencePageReport`'s two-port merge (WP3) is new territory for
  this module, not a literal copy of an existing file, even though the *pattern* (read two
  module-owned ports, compose at the boundary) is well established at the `packages/admin`
  layer (`DashboardScreen.tsx`/`ConnectorsScreen.tsx`).
- `packages/accounts/src/domain/authorization.ts:141` (`can("read", "ConnectorHealth")`,
  inside `defineAbilityFor`'s unconditional block) — reused directly, no new CASL subject.
- `packages/accounts/src/adapters/http/connector-health-handlers.ts:86-126` — the literal
  GET-route handler template (resolve session → try/catch → structured `console.error` on
  failure → `execute()` → map DTO → `sendJson`) the new `handleGetConfluencePageReport` copies.
- `packages/accounts/src/adapters/http/accounts-http-server.ts:834-842` — the exact route
  registration block (flat sequential `if (url.pathname === ... && method === "GET")`) a new
  `/api/accounts/confluence-pages` route appends immediately after. **`tools/module-graph.json`
  needs zero changes** — `"accounts"` already lists both `"connectors-runtime"` and `"indexing"`
  as dependencies (line 6) — unlike prior plans that had to add a new edge.
- `packages/admin/src/screens/connectors/ConnectorsPanel.tsx` — Skeleton loading (lines 329-335),
  Alert+Retry error (337-346), zero-configured `EmptyState` (348-353), needs-attention `Switch`
  (355-363), `SortableHeader<C>` generic component (135-170) and its `aria-sort`-on-`TableCellHead`
  pattern (doc comment 143-154), Badge tone records (`STATUS_BADGE`, 92-97) — never `primary`.
- `packages/admin/src/screens/connectors/connector-health-rules.ts` (whole file, 28 lines) — the
  pure-predicate-module pattern (`connectorNeedsAttention`) a new `confluence-page-status.ts`
  (WP4) copies for row-level status classification (Never indexed / Failed / OK) — note R10's
  actual "needs attention only" *filtering* happens server-side (WP3's `ListDocumentStatus`
  `filter.needsAttentionOnly`), so this module is for badge/label derivation on already-fetched
  rows, not the filter's source of truth.
- `packages/admin/src/screens/conflicts/ConflictsPanel.tsx:246-267` — the cursor-based,
  Next-only `Pagination`/`PaginationItem` pattern (gated on `nextCursor: string | undefined`) —
  the correct precedent for WP4's table, **not** `ConnectorsPanel.tsx`'s client-side
  `hasNextPage`/windowing, since this report's filters are server-side per Decision 3.
- `packages/admin/src/screens/llm-usage/UsageEntriesTable.tsx:170-202` (`FilterSelect`: `Field` +
  `FieldLabel id={labelId}` + `Select aria-labelledby={labelId}`) — the `Select`-filter wiring
  shape WP4's provider-agnostic filters would copy if any `Select` filter is added; **the
  title/space text-search `Input` (R11) has no existing precedent in this codebase** — every
  existing `Input` use is a form field, never a live table search box (confirmed by direct
  search). WP4 must design this labeling/wiring fresh, following the PRD's own accessibility
  requirements (a visible, programmatically associated label) rather than copying a file that
  doesn't exist yet.
- `packages/admin/src/shell/AppShell.tsx:59-70` (`NAV_ITEMS`) and `:185` (`visibleNavItems`
  filter) — append a role-less `{ label: "Confluence Pages", href: "/admin/confluence-pages" }`
  entry; no filter-logic change needed since both roles see it.
- `packages/admin/src/api/client.ts:524-534` (`listLlmUsageEntries`'s `URLSearchParams`-building
  shape) — the template for a new `listConfluencePages` client call (cursor + `needsAttentionOnly`
  + `search` query params), not the simpler no-param `getConnectorHealth` (lines 311-313).
- `apps/server/src/__tests__/connectors.config.test.ts:221-228` (`"fails fast when a container
  has no scopes"`) — the exact `describe`/`it` block a new `rootPageId`-missing fail-fast test
  (WP1) joins, same file, same `describe("confluence instances", ...)` (line 108).
- `apps/server/src/__tests__/m12-llm-usage-dashboard.e2e.test.ts` — the real-Postgres,
  ephemeral-port E2E boot pattern (rule-testing rule 8) a new `m13-confluence-page-subtree-
  report.e2e.test.ts` (WP4) copies. `m13` is confirmed the next free slot (`m1`…`m12` all exist).

Rules of engagement:

- **Do not re-decide anything in "Decisions carried forward from the PRD" or "Assumptions this
  plan makes" below.** If you believe one is wrong, stop and raise it — do not silently deviate.
- **Work the packages in order, WP1 → WP4.** Per the PRD's own Rollout & Release Safety NFR, WP2
  does not begin until WP1 has shipped and been observed, even though there is no *technical*
  dependency between them. WP5 is optional and independent-at-the-margin (depends on WP4 shipping,
  cut first under time pressure).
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
| `buildCql` | Exists, `space`-only | `packages/connectors/confluence/src/domain/cursor.ts:85-99`. No `mode` concept exists; `containerKey` is always treated as a space key. |
| `ConfluenceInstanceConfig` | Exists, flat `containerKeys: string[]` | `packages/connectors/confluence/src/adapters/confluence-connector.ts:22-28`. No per-container object crosses into the connector adapter's own constructor config today — WP1 must widen this, not just add fields. |
| Composition-root container validation | Exists, generic across sources | `apps/server/src/config/connectors.config.ts`: `ValidatedContainerBase` (197-202), `resolveContainer` (292-305), `requireScopes` (138-143), `requireContainers` (315-320), `parseConfluenceInstances` (324-346), `toConfluenceInstanceConfigs` (468-476, flattens `containers` to bare `containerKeys`). Two source-specific extensions of `ValidatedContainerBase` already exist — `ValidatedSlackContainer` (236-238, `digestGranularity`) and `ValidatedCodeContainer` (251-254, `repo`/`repoPath`/`branch`) — the direct, already-twice-accepted precedent for adding a third, `ValidatedConfluenceContainer`. A generic `ValidatedContainerBase & TExtra` factoring was considered and rejected: each extension's field(s) and parsing logic are source-specific one-liners with no shared shape to factor, unlike `cursor-codec`/`sanitize-last-error`-style extractions where the *entire* implementation was duplicated byte-for-byte. |
| `Connector` SPI / `SourceDocument` | Exists, source-agnostic | `packages/connectors/runtime/src/domain/spi.ts`: `FetchRequest` (54-63), `FetchResponse` (96-103), `Connector` (111-120), `SourceDocument` (76-90, has first-class `title: string \| null`, no first-class space/container-label field — only untyped `metadata: Record<string, unknown>`, doc comment line 88: "nothing in here is load-bearing for indexing"). |
| `space.key` extraction | Already happens, untyped | `packages/connectors/confluence/src/domain/map-page.ts:58` — `metadata: { spaceKey: page.space?.key ?? null, ... }`. Confirms the PRD's factual claim; it is not yet a first-class, source-agnostic SPI field. |
| `connector_sync_state` | Exists, container-granularity only | `packages/connectors/runtime/src/adapters/postgres/migrations/0001_create_connector_sync_state.sql:26-43`. No per-document column. Next migration slot: `0008_create_connector_document_status.sql` (0001–0007 exist). |
| Per-document failure isolation (count-only) | Exists, extension point identified | `packages/connectors/runtime/src/app/sync-container.ts:229-257` — the `for (const event of page.events)` loop, success branches at 238/252, `catch (documentError)` at 254-256 feeding only `lastDocumentError` into the container-level `page-success` transition. **This loop is shared by all four connector sources**, not Confluence-specific. |
| `ListConnectorHealth` | Exists, not cursor-paginated | `packages/connectors/runtime/src/app/list-connector-health.ts:27-67`. `sanitizeLastError` applied at line 53 inside `toConnectorHealthSummary` (45-58). Returns a plain array — `ListDocumentStatus` needs new pagination plumbing, not a copy of this shape. |
| `sanitizeLastError` | Exists, exported | `packages/connectors/runtime/src/domain/sanitize-last-error.ts:78-133`. Already reused by `connectors/webhook`. |
| `cursor-codec` | Exists, 2 consumers, not `connectors/runtime` | `packages/cursor-codec/src/composite-cursor.ts:23-68` (`encodeCompositeCursor`/`decodeCompositeCursor`/`CompositeCursorFields`/`MalformedCompositeCursorError`). Real usage: `packages/llm-usage/src/adapters/postgres/pg-usage-query.ts:100,112-114`; second consumer `packages/indexing/src/adapters/postgres/pg-conflict-admin.ts`. `connectors/runtime` would be a **new**, third consumer. |
| Whole-source deletion sweep | Exists, source-agnostic | `packages/connectors/runtime/src/app/whole-source-sweep.ts:61-139` (`runWholeSourceSweep`), `fetchAll` call at 106-109, diff-and-delete at 127-136. Operates purely on `containerKey`/`fetchAll` results with zero knowledge of what a container's key "means" — confirms R5 needs no special-casing. |
| `documents` table | Exists, no status/error column | `packages/indexing/src/adapters/postgres/migrations/0001_create_documents.sql:30-42` — `id, tenant_id, source, source_id, source_url, title, content, metadata, created_at, updated_at` only. Confirms PRD's claim exactly. |
| `GetDocumentSummaries` | Does not exist | `grep -rn "GetDocumentSummaries" packages/` → zero hits. Net-new, per PRD Decision 3. Needs a new `DocumentStore` method (batch by `sourceIds[]`) — no existing method takes an id-array. |
| `DocumentIngest` port (contrast) | Exists, connector-facing only | `packages/indexing/src/domain/ports.ts:52-57`. `GetDocumentSummaries` must **not** be added here — it's report-facing, a different consumer relationship (architecture rule 14). |
| `list-document-refs.ts` | Exists, shape template | `packages/indexing/src/app/list-document-refs.ts:23-30` — `tenantResolver` check then delegate. Consumed today by `whole-source-sweep.ts:127` via `DocumentIngest`. |
| `get-connector-health.ts` | Exists, single-port only | `packages/accounts/src/app/get-connector-health.ts:26-33`. No existing `accounts/app` file composes two cross-module ports — `GetConfluencePageReport` (WP3) is new territory for this module. |
| CASL `read "ConnectorHealth"` | Exists | `packages/accounts/src/domain/authorization.ts:141`, inside `defineAbilityFor`'s unconditional block (127-…). Reusable as-is per PRD Decision 3/Security NFR. |
| Route handler template | Exists | `packages/accounts/src/adapters/http/connector-health-handlers.ts:86-126`. |
| Route registration | Exists, flat sequential | `packages/accounts/src/adapters/http/accounts-http-server.ts:834-842` (connector-health block); LLM-usage's 4 routes registered immediately after (comment at 844), confirming that plan has already shipped in this snapshot. |
| `tools/module-graph.json` | `accounts` already has both needed edges | Line 6: `"accounts": ["tenancy", "identity", "licensing", "connectors-webhook", "connectors-runtime", "indexing", "wiki", "llm-usage"]`. **Zero module-graph changes needed** for this PRD. |
| `packages/admin` dashboard/table patterns | All exist | `ConnectorsPanel.tsx` (Skeleton/Alert+Retry/EmptyState/Switch/SortableHeader/Badge), `ConflictsPanel.tsx` (cursor Pagination), `connector-health-rules.ts` (pure predicate pattern). |
| Search/filter `Input` in `packages/admin` | **Does not exist anywhere** | Every existing `Input` use (`LoginScreen`, `MembersScreen`'s invite modal, `ApiKeysScreen`, `OAuthClientsScreen`, `SsoSettingsPanel`, `WikiExportSettingsPanel`, `LlmUsageScreen`'s date pickers) is a form field, never a live table search box. R11's text search is genuinely new UI composition. |
| `NAV_ITEMS` | Exists, supports role-less entries | `packages/admin/src/shell/AppShell.tsx:59-70` (array), `:185` (`visibleNavItems` filter: `item.role === undefined \|\| item.role === viewerRole`). |
| `@knowhow/ui` components | All exist, no new component needed | `Table`/`Badge`/`Alert`/`Skeleton`/`EmptyState`/`Pagination`/`Input`/`Switch`, all in `packages/ui/src/components/*`, re-exported from `packages/ui/src/index.ts`. Confirms PRD's own claim. |
| Admin API client | Exists | `packages/admin/src/api/client.ts:179-181` (`apiGet`), `:524-534` (`listLlmUsageEntries`, the closer template for a paginated/filtered endpoint than the simpler `getConnectorHealth`). |
| Test/verification conventions | Confirmed | Root `package.json`: `typecheck`/`test:unit`/`test:integration`/`lint:boundary` scripts. E2E files `m1`…`m12` exist; next free slot `m13`. `packages/admin` tests are co-located `*.test.tsx` next to source, with local factory functions, no shared fixtures directory. |

---

## 2. Decisions carried forward from the PRD (not re-decided here)

Verbatim references — implement exactly as decided, do not vary:

- **Decision 1**: `mode: 'space' | 'page_subtree'` (default `'space'`) plus, for `page_subtree`, a
  `rootPageId`, added as a new per-container field. The `Connector` SPI (`FetchRequest.containerKey`)
  is unchanged. `buildCql` gains a `page_subtree` branch: `(ancestor = "<rootPageId>" or id =
  "<rootPageId>") and type = "page" and status in (...)`, evaluated fresh on every sync.
- **Decision 2**: `connectors/runtime` gains a new table it owns outright,
  `connector_document_status`, keyed `(tenant_id, source, source_id)` (not including
  `container_key` in the key, so R4's dedup falls out of the schema directly). Written on every
  delivery attempt, success or failure; on success, `last_attempted_at`/`last_success_at` are set
  identically and `last_error` is cleared to `NULL`. `space_key` and `title` are denormalized onto
  this table from the Confluence page payload itself (not derived from `container_key`), so
  R6/R11's space/title columns and search work correctly for a page surfaced only by a
  `page_subtree` container. **This plan corrects the PRD's illustrative DDL** — see Assumption A1.
- **Decision 3**: `connectors/runtime/app` gains `ListDocumentStatus(tenantId, source, cursor,
  limit, filter?: {needsAttentionOnly?, search?})`, cursor-paginated via `cursor-codec`,
  sanitizing `last_error` at the read boundary, server-clamping `limit` to ≤50.
  `indexing/app` gains `GetDocumentSummaries(tenantId, source, sourceIds[]) → {source_id,
  source_url}[]`, bounded to one page's worth of ids. `accounts/app` gains a thin
  `GetConfluencePageReport` wrapper composing both at the application boundary (not a live SQL
  join — architecture rules 9/11).
- **Decision 4**: Fact count (R12) is a separate, explicitly optional unit (WP5), cut first under
  time pressure per the PRD's stated priority order.

---

## 3. Assumptions this plan makes (flagged, not decided by the PRD)

Each is small, reversible, and either directly mirrors an existing accepted pattern in this exact
codebase or corrects a verified gap in the PRD's own illustrative (non-binding) schema. None are
architecturally significant enough to warrant an ADR. Challenge any of these before the relevant
WP if they seem wrong.

- **A1 — Corrected schema: `space_key` and `title` are nullable, not `NOT NULL`.** The PRD's
  illustrative DDL (Decision 2) declares both `NOT NULL`. `SourceDocument.title` is itself typed
  `string | null` (`spi.ts:76-90`) — a `NOT NULL` title column would reject a legitimately
  titleless Confluence page, so `title TEXT` (nullable) is needed regardless of any other
  decision. `space_key` is more defensive than strictly load-bearing after Assumption A2's
  `source === "confluence"` gate (below) — since only Confluence ever writes a row today, every
  written row's `space_key` is in practice always populated per `map-page.ts:58`. It stays
  nullable anyway as a deliberately generic table shape: `connector_document_status` is a
  `connectors/runtime`-owned table, not a Confluence-only one, and a future source enabling this
  same tracking (per A2's "extract/generalize on the second real consumer" norm) shouldn't require
  a schema migration just because today's only writer happens to always populate the column.
  `container_key` stays `NOT NULL` (always present from `FetchRequest.containerKey`, every
  source).
- **A2 — Per-document status tracking is gated to `source === "confluence"`, and `space_key`
  extraction is a plain inline read, not a new exported kernel utility.** The PRD is explicitly
  Confluence-only (Out of Scope: "Slack, GitHub, and code connectors... may generalize later, but
  that's not decided here"), but Decision 2's extension point — `sync-container.ts`'s per-document
  loop — is shared by all four sources (Ground truth). Writing to `connector_document_status`
  unconditionally would silently ship new write load, storage growth, and behavior change for
  three sources this PRD never asked to touch (found in plan-review's scope-discipline pass).
  This plan instead gates the write: `if (config.source === "confluence") { ... }` around the
  `recordAttempt` calls (WP2's exact shape below). Because the gate already gives this code a
  Confluence-specific branch at the call site, the `metadata.spaceKey` read is a plain inline
  expression at that same call site (`(event.document.metadata?.spaceKey as string | undefined)
  ?? null`) — not a new exported `connectors/runtime/domain` utility. A generic, source-agnostic
  metadata accessor would be speculative generality today (exactly one real caller); if a second
  source ever needs the same kind of read, that's the trigger to extract one, per this repo's own
  "extract on the second real consumer" norm (`crypto`/`net-guards`/`lazy-load`/`framing`) — not
  before. This still preserves the SPI's own design comment (`spi.ts:88`, "nothing in here is
  load-bearing for indexing") since the kernel's generic loop gains only one small,
  clearly-labeled Confluence-specific branch, not a permanent cross-source contract.
- **A3 — `ConfluenceInstanceConfig` widens from `containerKeys: string[]` to a richer per-container
  shape, and `ConfluenceConnector` gains an internal `containerKey → config` lookup.** Because the
  `Connector` SPI's `FetchRequest` only ever carries a plain `containerKey: string` (architecture
  rule 10 — only plain data crosses a port), `mode`/`rootPageId` cannot travel through
  `fetchChanges`/`fetchAll`'s request shape. Instead, `ConfluenceInstanceConfig` (constructor-time
  config, entirely internal to `connectors/confluence` plus its composition-root wiring — not a
  cross-module port) changes from `containerKeys: readonly string[]` to `containers: readonly
  { containerKey: string; mode: 'space' | 'page_subtree'; rootPageId?: string }[]`, and
  `fetch()`'s per-call lookup of a container's `{mode, rootPageId}` by `containerKey` — via a
  plain `config.containers.find((c) => c.containerKey === containerKey)` against the
  already-resolved instance config `resolved.config` (`confluence-connector.ts:112`, where
  `fetch()` already resolves `{ config, client }` from its `byTenantAndContainer` map before
  calling `buildCql`) — is a plain array scan, not a new `Map`: a `Map` is unnecessary ceremony
  given expected container counts are single digits to low tens per tenant (found in
  plan-review's scope-discipline pass), and there is no existing per-connector `containers` field
  to attach one to anyway (corrected in plan-review's architecture pass, pass 2 — the connector's
  own `byTenantAndContainer` map is for a different resolution step). This is the only way to
  satisfy Goal #1 ("no change to `connectors/runtime`") while still letting `buildCql` branch on
  mode — the mode/rootPageId
  association must live inside the one module that already knows what a `containerKey` means for
  this source.
- **A4 — `GetDocumentSummaries` lives in `indexing/app`, consumed only by `accounts/app`'s
  `GetConfluencePageReport`.** Per architecture rule 14 (narrow, purpose-built ports per real
  consumer), this is a new, separate port from `DocumentIngest` (connector-facing) — not a
  widening of it. `DocumentStore` (indexing-internal) gains a new method, e.g.
  `getSummariesByIds(tenantId, source, sourceIds[])`, following `listDocumentRefs`'s existing
  narrow-read style (`ports.ts:83-85`'s "no join, no context fields" discipline).
- **A5 — Row-level status classification lives in `packages/admin`, not the server.** Mirroring
  `connector-health-rules.ts`'s precedent, a new pure module (e.g.
  `packages/admin/src/screens/confluence-pages/confluence-page-status.ts`) derives "Never
  indexed" / "Failed" / "OK" per row from `lastSuccessAt`/`lastAttemptedAt`/`lastError` already
  present in the fetched DTO — no new server field, no I/O, exactly the case architecture rule 6
  says to skip port/adapter ceremony for. This is distinct from R10's "needs attention only"
  *filter*, which is server-side (WP3's `ListDocumentStatus filter.needsAttentionOnly`) — this
  module only derives what badge/label to render for a row already on the page.

---

## WP1 — Confluence page-subtree selection mode

**PRD Unit 1 (R1–R5, Decision 1). Risk: medium (stated). No dependency.**

**Why first:** every later unit reads data this unit's sync produces; Decision 2/3/4 all assume a
`page_subtree` container can already exist and sync correctly.

- `apps/server/src/config/connectors.config.ts`: add `ValidatedConfluenceContainer extends
  ValidatedContainerBase { readonly mode: 'space' | 'page_subtree'; readonly rootPageId?: string
  }`, mirroring `ValidatedSlackContainer` (lines 236-238) exactly. Change
  `ValidatedConfluenceInstance.containers` from `readonly ValidatedContainerBase[]` to `readonly
  ValidatedConfluenceContainer[]` (line 222). In `parseConfluenceInstances` (324-346), extend the
  container-mapping step the same way `parseSlackInstances` does (400-407): parse `mode` (default
  `'space'` if absent — Rollout NFR), and when `mode === 'page_subtree'`, require `rootPageId` via
  a new `requireString`-based check that fails fast with a message mirroring `requireScopes`'s
  convention (138-143) — e.g. `"${path}.root_page_id: required when mode is 'page_subtree' (a
  page_subtree container without a root page is a config error)"`.
- `toConfluenceInstanceConfigs` (468-476): change from flattening `containers.map((c) =>
  c.containerKey)` to mapping the richer per-container shape through (Assumption A3). **This
  breaks an existing assertion at `apps/server/src/__tests__/connectors.config.test.ts:893-920`
  ("toConfluenceInstanceConfigs collapses containers to bare containerKeys"), which asserts the
  old flattened output — update it to assert the new `containers: [...]` shape instead** (found
  in plan-review's compatibility pass, pass 2 — this one doesn't construct `ConfluenceInstanceConfig`
  via a literal, so a grep for that pattern alone would miss it; it breaks because it asserts
  this function's *output* shape).
- `packages/connectors/confluence/src/adapters/confluence-connector.ts`: change
  `ConfluenceInstanceConfig.containerKeys: readonly string[]` (lines 22-28) to `containers:
  readonly ConfluenceContainerConfig[]` where `ConfluenceContainerConfig = { containerKey: string;
  mode: 'space' | 'page_subtree'; rootPageId?: string }`. `buildCql`'s caller (`fetch()`, around
  line 112, where `const { config, client } = resolved;` already resolves the instance-level
  config) looks a container up via `config.containers.find((c) => c.containerKey ===
  containerKey)` (Assumption A3) — no `Map` needed at this scale, and no new field on the
  connector class itself; the lookup happens per-`fetch()`-call against the already-resolved
  instance config, not at construction time (corrected in plan-review's architecture pass, pass 2
  — the connector class's existing `byTenantAndContainer` map is for tenant/container →
  config+client resolution, unrelated to this lookup).
- **Six additional files construct `ConfluenceInstanceConfig` directly with the old
  `containerKeys: [...]` field and must be updated to the new `containers: [...]` shape, or
  `pnpm run typecheck`/`test:integration` fails** (found in plan-review's compatibility pass —
  these are easy to miss since none are named in the PRD):
  `packages/connectors/confluence/src/adapters/confluence-connector.test.ts` (the `INSTANCE`
  constant, lines 16-22, reused across ~15 call sites including two `{...INSTANCE, ...}` spreads
  at lines 184/190 — every call site inherits the fix once `INSTANCE` itself is updated),
  `packages/connectors/confluence/src/adapters/confluence-connector.integration.test.ts` (**two
  independent construction sites, not one**: the `instance()` helper at lines 70-79, and a
  separate inline literal inside the gated live-Confluence-API test at line 124 — both need
  updating), `packages/connectors/confluence/src/adapters/confluence-connector.conformance.test.ts:17-22`,
  `apps/server/src/__tests__/m1-walking-skeleton.e2e.test.ts:337-342`,
  `apps/server/src/__tests__/m2-mvp-retrieval.e2e.test.ts:353-358`,
  `apps/server/src/__tests__/m3-wiki-live-view.e2e.test.ts:413-418`. (Found via a full repo grep
  for `ConfluenceInstanceConfig`/`containerKeys` construction sites in pass 2, after pass 1's list
  of four turned out incomplete — the GitHub connector's own unrelated `containerKeys` field on a
  different type is not affected and needs no change.) Each construction site just needs its
  literal `containerKeys: ["X"]` replaced with `containers: [{ containerKey: "X", mode: "space" }]`
  — no behavior change intended for any of these tests. Update every site in a file (the
  `confluence-connector.test.ts` `INSTANCE` constant is one site whose fix propagates to its ~15
  call sites automatically via reuse; the `.integration.test.ts` file has two independent sites
  that each need their own edit).
- `packages/connectors/confluence/src/domain/cursor.ts`: `buildCql` (85-99) gains a `mode`/
  `rootPageId` parameter (or a `ConfluenceContainerConfig` parameter) and a `page_subtree` branch:
  `(ancestor = "${escapeCqlLiteral(rootPageId)}" or id = "${escapeCqlLiteral(rootPageId)}") and
  type = "page" and ${statusClause}`, `order by lastModified asc` unchanged. **`rootPageId` must
  be passed through `escapeCqlLiteral` exactly as `containerKey` already is on the existing
  `space` branch (line 86)** — an unescaped `rootPageId` would let a crafted or compromised config
  value break out of the CQL literal and alter the query's logic (found in plan-review's security
  pass; the PRD's own illustrative CQL template has this same gap, uncorrected). The existing
  `space` branch (lines 86-88) must produce byte-identical output to before this change
  (regression, R1).
- `packages/connectors/confluence/src/adapters/confluence-connector.ts:112`: pass the looked-up
  container's `mode`/`rootPageId` into `buildCql`.
- **Misconfiguration signal for an invalid `rootPageId`, in `ConfluenceConnector.fetch()`
  (`confluence-connector.ts`, the same method WP1 already changes to look up `mode`/`rootPageId`).**
  A `rootPageId` that doesn't exist (or isn't visible to the connector's credentials) in Confluence
  produces a CQL query that returns zero results, not an error — indistinguishable from "correctly
  configured, genuinely empty subtree" or "not yet synced" (found in plan-review's observability
  pass; neither this plan nor the PRD otherwise addresses it). Mitigate cheaply, not by inventing
  new validation this PRD doesn't ask for, and not as sweep-level aggregated state in
  `whole-source-sweep.ts` (that module is source-agnostic by design — see Ground truth — and must
  stay that way): because the `page_subtree` CQL branch always includes `id = rootPageId`
  (Decision 1), the check needs no cross-call aggregation — a single `fetch()` call whose response
  has zero `events` **and** `hasMore: false` (i.e. the *first* call of a `cadence: "sweep"`
  `fetchAll` invocation returns nothing at all) is sufficient to mean "this subtree, as currently
  configured, matches nothing." On that condition, and only for `mode: "page_subtree"` containers,
  log `console.warn("connectors/confluence: page_subtree container matched zero pages — check
  rootPageId is correct and visible to this connector's credentials", {tenantId: req.tenantId,
  connectorInstance: config.connectorInstance, containerKey: req.containerKey, rootPageId})` —
  referencing `fetch()`'s actual in-scope identifiers (`req: FetchRequest` and the already-resolved
  `config` from `resolved.config`, per `confluence-connector.ts:112`'s existing
  `const { config, client } = resolved;`), not bare shorthand that doesn't exist in this method's
  scope (the same class of literal-copy bug independently found and fixed in WP2's code sample —
  corrected here by the same review pass for consistency). This logs once per sweep for as long as the
  misconfiguration persists (no dedup/backoff) — consistent with this codebase's existing
  unthrottled-logging convention elsewhere, and full sweeps run far less often than incremental
  syncs, so log-fatigue risk is low; not addressed further since fixing it would mean building new
  log-suppression infrastructure this PRD doesn't call for.

**Tests:**
- Unit: `cursor.test.ts` — `buildCql` produces the existing `space` query unchanged for `mode:
  'space'` (regression, exact string match against a pre-recorded fixture), and produces the
  `ancestor`-plus-root query for `mode: 'page_subtree'`, for both incremental (`since` applied)
  and full (`since` ignored) fetches. **A `rootPageId` containing a `"` character produces a query
  where the quote is escaped and cannot break out of the CQL literal** — the direct regression
  test for the injection fix above. *(connectors/confluence)*
- Unit: `connectors.config.test.ts` — a `page_subtree` container missing `rootPageId` fails fast
  with the documented message, joining the existing `describe("confluence instances", ...)` block
  (line 108) alongside the "no scopes" test (line 221). A `page_subtree` container with
  `rootPageId` present parses correctly; a `space`-mode container (explicit or defaulted) parses
  identically to today. *(apps/server config)*
- Unit: `confluence-connector.test.ts` — the connector correctly looks up a container's
  `mode`/`rootPageId` by `containerKey` and passes it to `buildCql`; two containers (one `space`,
  one `page_subtree`) covering the same page each independently deliver an upsert for it, and the
  runtime's existing idempotent-upsert behavior absorbs the redelivery as harmless (R4); a
  `page_subtree` container whose full sweep returns zero pages logs the documented
  `console.warn`, and a `page_subtree` container that returns at least one page does not.
  *(connectors/confluence, connectors/runtime)*
- Integration: `confluence-connector.integration.test.ts` — the `page_subtree` CQL query against
  a recorded/contract Confluence API response returns the expected page set (the connector's one
  contract test, per `spec-connectors.md`'s convention). *(connectors/confluence)*
- Unit: `whole-source-sweep.test.ts` (existing file, against a faked `Connector`) — a page
  previously indexed under a `page_subtree` container's root is absent from that container's next
  `fetchAll` full enumeration once deleted, and separately once moved to a location no longer
  under the root; both cases are detected and de-indexed by the existing sweep-diff logic with no
  `page_subtree`-specific branch (R5) — committed to the unit level since the sweep's diff logic
  is itself source-agnostic and doesn't need a real Confluence fixture to exercise (cheapest layer
  that can prove it, per rule-testing rule 9). *(connectors/runtime)*

**Observability & rollback:** no new failure mode for a well-configured container — `buildCql`'s
output is still a plain CQL string handled by the existing HTTP client/error path. A
misconfigured `rootPageId` now logs a `console.warn` (above) instead of failing silently.
Rollback is `git revert` — additive fields with a defaulted `mode`, no migration, no change to
any container that doesn't opt in.

**Acceptance:** a `space`-mode container's fetched page set and CQL query are unchanged from
before this unit; a `page_subtree`-mode container indexes exactly its root page and current
descendants; a page added under the root between syncs appears after the next incremental sync
with no config change (R3 — true "for free" per Decision 1, since the CQL query itself is always
current, no separate resolution step); a page removed from the subtree is de-indexed by the
existing sweep with no special-casing (R5).

---

## WP2 — Per-document status tracking (`connectors/runtime`)

**PRD Unit 2 (R6–R8's data foundation, Decision 2). Risk: medium (stated). No *technical*
dependency on WP1, but per the Rollout NFR, work does not begin until WP1 has shipped and been
observed.**

- New migration `packages/connectors/runtime/src/adapters/postgres/migrations/
  0008_create_connector_document_status.sql`:
  ```sql
  CREATE TABLE connector_document_status (
    tenant_id         UUID NOT NULL,
    source            TEXT NOT NULL,
    source_id         TEXT NOT NULL,
    container_key     TEXT NOT NULL,
    space_key         TEXT,              -- nullable (Assumption A1)
    title             TEXT,              -- nullable (Assumption A1)
    last_attempted_at TIMESTAMPTZ NOT NULL,
    last_success_at   TIMESTAMPTZ,
    last_error        TEXT,
    PRIMARY KEY (tenant_id, source, source_id)
  );

  ALTER TABLE connector_document_status ENABLE ROW LEVEL SECURITY;
  ALTER TABLE connector_document_status FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON connector_document_status
    USING (tenant_id = current_setting('app.tenant_id')::uuid);
  ```
  All four statements (table + the three RLS statements) written inline here, matching
  `0001_create_connector_sync_state.sql:40-43`'s exact statements verbatim, so nothing is left to
  a cross-reference — a plan-review pass-2 finding noted the first revision only inlined the
  `ENABLE`/`FORCE` statements and left `CREATE POLICY` as a comment, which an implementer copying
  the code block literally would have missed even though `pnpm run lint:schema` would have caught
  the omission in CI regardless (per that same check's existing FORCE-RLS assertion).
- `packages/connectors/runtime/src/domain/ports.ts` (or wherever `SyncStateStore` is declared):
  add a new `DocumentStatusStore` port — `recordAttempt(input: {tenantId, source, sourceId,
  containerKey, spaceKey: string | null, title: string | null, attemptedAt: string, success:
  boolean, error: string | null}): Promise<void>` and `listByTenant(tenantId, source, opts:
  {cursor?, limit, filter?}): Promise<{rows, nextCursor}>`.
- `packages/connectors/runtime/src/app/sync-container.ts:229-257`: the new write is gated to
  Confluence (Assumption A2) and wrapped in its own `try`/`catch`, independent of the existing
  indexing `try`/`catch` around it, on **both** the success and failure paths — a naive "call it
  after success, call it in the catch" placement risks either mislabeling a successful index as
  failed (if the success-path call's own error fell into the existing failure `catch`) or letting
  a status-write failure propagate out of the loop and abort the rest of that page's deliveries
  (found in plan-review's observability pass). Concretely:
  ```ts
  // Original shape (sync-container.ts:236-256) wraps BOTH event types in one shared
  // try/catch: `try { if (upsert) {...} else { await deleteDocument(...) } } catch
  // (documentError) { lastDocumentError = ...; }`. That existing shape, including the
  // delete branch's error handling, is preserved byte-for-byte below — the only change is
  // the new, independently-isolated `recordAttempt` calls added around the upsert branch.
  try {
    if (event.type === "upsert") {
      await this.deps.documentIngest.indexDocument({ ... });
      qualifiedSourceIdsUpserted.push(qualifiedSourceId);
      if (config.source === "confluence") {
        try {
          await this.deps.documentStatusStore.recordAttempt({
            tenantId: tenantID, source: config.source, sourceId: bareSourceId, containerKey,
            spaceKey: (event.document.metadata?.spaceKey as string | undefined) ?? null,
            title: event.document.title, attemptedAt: this.deps.clock.now(), success: true, error: null,
          });
        } catch (statusError) {
          console.error("connectors: document status write failed", { tenantId: tenantID, source: config.source, sourceId: bareSourceId, error: statusError });
        }
      }
    } else {
      await this.deps.documentIngest.deleteDocument(tenantID, config.source, qualifiedSourceId); // unchanged by this WP
    }
  } catch (documentError) {
    // unchanged: this catch already covers both branches today (line 254-256) — a delete
    // failure lands here exactly as it did before this WP, with no recordAttempt call.
    lastDocumentError = documentError instanceof Error ? documentError.message : String(documentError);
    if (event.type === "upsert" && config.source === "confluence") {
      try {
        await this.deps.documentStatusStore.recordAttempt({
          tenantId: tenantID, source: config.source, sourceId: bareSourceId, containerKey,
          spaceKey: (event.document.metadata?.spaceKey as string | undefined) ?? null,
          title: event.document.title, attemptedAt: this.deps.clock.now(), success: false, error: lastDocumentError,
        });
      } catch (statusError) {
        console.error("connectors: document status write failed", { tenantId: tenantID, source: config.source, sourceId: bareSourceId, error: statusError });
      }
    }
  }
  ```
  **`attemptedAt` reuses the already-injected `this.deps.clock.now()`** (`sync-container.ts`'s
  existing `RuntimeClock` port, already used elsewhere in this same method, e.g. line 161) rather
  than a bare `now`/`new Date()` — this is what keeps the new code path deterministically testable
  per `docs/rules/rule-testing.md` rule 6 (no ad-hoc wall-clock reads), not a new time source.
  `tenantId: tenantID` mirrors the file's own existing shorthand convention for this exact
  parameter (e.g. line 239's `indexDocument` call). `containerKey` (bare, no longer
  `config.containerKey`) is the plain method parameter already in scope (`sync-container.ts:105`)
  — `ResolvedContainerConfig` (the type `config` actually is, `container-config.ts:13-20`) has no
  `containerKey` field of its own. All three corrected here after independent plan-review passes
  found the original snippet referenced undefined `now`/`tenantId` identifiers and a nonexistent
  `config.containerKey` field — literal-copy bugs in the plan's own sample, not a design change.

  **Deletes never get a `recordAttempt` call, by design** (found in plan-review's compatibility,
  architecture, and code-reuse passes, all independently — the original single-`try` code block
  had made this ambiguous): a delete means the page is no longer in scope, not a "sync outcome" to
  track, and a stale `connector_document_status` row for a deleted page is already harmless —
  WP3's `GetConfluencePageReport` merge step omits any status row whose document no longer exists
  in `indexing/`, so a deleted page's old row (if any) simply never surfaces in the report, with
  no explicit cleanup needed here. On success, `last_attempted_at`/`last_success_at` set
  identically and `last_error: null`; on failure, `last_attempted_at` set, `last_success_at` left
  untouched (upsert semantics — `ON CONFLICT (tenant_id, source, source_id) DO UPDATE`),
  `last_error` set to the caught error's message. A `DocumentStatusStore` write failure (either
  path) never affects `qualifiedSourceIdsUpserted`/`lastDocumentError`/the container-level
  sync-state transition that already existed before this WP — it is purely additive telemetry,
  isolated by its own try/catch. `SyncContainerDeps` (the constructor-injected dependency bag,
  `sync-container.ts:44-60`) gains a `documentStatusStore: DocumentStatusStore` field, wired at
  the composition root the same way `documentIngest`/`syncStateStore` already are (architecture
  rule 5 — noted explicitly per plan-review's architecture pass, since this is exactly the kind of
  wiring that rule requires happen at the edge).
- `packages/connectors/runtime/src/adapters/postgres/pg-document-status-store.ts` (new): the
  Postgres adapter, `listByTenant` cursor-paginated via `cursor-codec`'s `encodeCompositeCursor`/
  `decodeCompositeCursor` (sort key: `last_attempted_at`), following `pg-usage-query.ts:100,
  112-114`'s exact usage shape (Ground truth). Applies `filter.search` as a parameterized `title
  ILIKE $1` / `space_key ILIKE $1` condition (never string interpolation — standard SQL-injection
  discipline, same pattern as every other filter clause in this codebase),
  `filter.needsAttentionOnly` as `last_success_at IS NULL OR last_success_at <
  last_attempted_at` (never a `last_error IS NOT NULL` check, per PRD Decision 3 — a
  cleared-then-re-failed row must still count as needing attention).
- `packages/connectors/runtime/src/app/list-document-status.ts` (new): `ListDocumentStatus` use
  case, clamping `limit` to ≤50 server-side (reject `> 50` with a typed error, mirroring the
  llm-usage plan's Assumption A9 precedent for this exact kind of cap), applying
  `sanitizeLastError` (Ground truth: `sanitize-last-error.ts:78-133`) to every row's `lastError`
  at the read boundary before returning.

**Tests:**
- Unit: `sync-container.test.ts` — a Confluence document delivery attempt (success and,
  separately, failure) writes/updates exactly one `connector_document_status` row keyed by
  `(tenant_id, source, source_id)`, overwriting `container_key` to the most recent attempting
  container while `space_key` is set from the page's own space regardless of which container
  attempted it; a non-Confluence source's delivery (e.g. a faked Slack or GitHub event) writes
  **no** `connector_document_status` row at all, proving the `source === "confluence"` gate
  actually gates (not just that nullable columns tolerate missing data — Assumption A2); **a
  delete event (any source, including Confluence) writes no `connector_document_status` row and
  a `deleteDocument` failure still sets `lastDocumentError` exactly as it did before this WP**
  (proving the delete branch's original error handling survived this WP's restructuring —
  found in plan-review's compatibility pass, pass 2). **Resilience (found in plan-review's
  testing pass): a `DocumentStatusStore.recordAttempt` that
  throws on the success path still leaves `qualifiedSourceIdsUpserted` containing that document
  and `lastDocumentError` unset** (the indexing outcome is unaffected), and a `recordAttempt` that
  throws on the failure path does not itself abort the `for` loop or affect processing of the
  remaining events on that page — both paths log the documented `console.error` and continue.
  *(connectors/runtime)*
- Unit: `list-document-status.test.ts` — clamps `limit > 50` to a rejection; `filter.search`
  matches `title` or `space_key` case-insensitively; `filter.needsAttentionOnly` matches "never
  succeeded" and "most recent attempt failed" rows but not a row whose most recent attempt
  succeeded after an earlier failure (proving the `last_success_at < last_attempted_at` predicate,
  not a stale `last_error` check); `sanitizeLastError` redacts secret-shaped substrings from
  `lastError` while a faked raw store value is unchanged. *(connectors/runtime)*
- Integration: `pg-document-status-store.integration.test.ts` (new, alongside the existing
  `connector_sync_state` integration test) — against a real Postgres instance: upserts correctly
  on repeated writes for the same `(tenant_id, source, source_id)`; is RLS-scoped across two
  tenants; cursor-pagination returns no duplicate/missing rows across a page boundary; **a
  successful `recordAttempt` followed by a later failed `recordAttempt` for the same
  `(tenant_id, source, source_id)` leaves `last_success_at` at its original value while
  `last_attempted_at`/`last_error` update to the failure — proving the real `ON CONFLICT ...
  DO UPDATE` clause does not null out `last_success_at` on a subsequent failure (found in
  plan-review's testing pass, pass 2 — this is the specific real-SQL regression direction WP2's
  own prose promises ["on failure, `last_success_at` left untouched"] and that
  `filter.needsAttentionOnly`'s correctness depends on; no faked-store unit test can catch a wrong
  `SET`/`EXCLUDED` clause here)**; and, against real rows (found in plan-review's testing pass,
  since this predicate logic lives in the SQL adapter, not just the use-case layer):
  `filter.search` matches `title`/`space_key` via real `ILIKE` (case-insensitivity, partial
  match), and `filter.needsAttentionOnly` correctly includes a row with `last_success_at IS NULL`
  and a row where `last_success_at < last_attempted_at`, while excluding a row where they're
  equal. *(connectors/runtime/adapters/postgres)*

**Observability & rollback:** every `DocumentStatusStore` write is isolated in its own try/catch
on both the success and failure paths (code shape above) — a write failure never affects the
document's own indexing outcome, logged via `console.error("connectors: document status write
failed", {tenantId, source, sourceId, error})`. Purely additive table + code path for rollback of
WP2's *code*: `git revert` disables the write with no other effect. **Do not drop the
`connector_document_status` migration as part of a rollback once WP3/WP4 have shipped** — see §5
for the full rollback ordering; nothing before WP3 exists to read this table, so a WP2-only
rollback before WP3 ships is safe to include the migration.

**Acceptance:** every document delivery attempt made by the runtime for a Confluence container —
success or failure — produces or updates exactly one `connector_document_status` row for that
document, and no row is produced for a non-Confluence source's delivery; a failure's `last_error`
is retrievable unsanitized in the raw table and sanitized when
read through `ListDocumentStatus`.

---

## WP3 — Report read port (`indexing/app`, `accounts/app`)

**PRD Unit 3 (Decision 3). Risk: low-medium (stated). Depends on WP2.**

- `packages/indexing/src/domain/ports.ts`: add a new, separate, **exported cross-module port**
  `DocumentSummaryReader` (per Assumption A4 — not a widening of the existing, indexing-internal-
  only `DocumentStore`) — `getSummariesByIds(tenantId: string, source: string, sourceIds: readonly
  string[]): Promise<{sourceId: string; sourceUrl: string | null}[]>`, bounded to
  `sourceIds.length <= 50` (enforced by the caller, WP3's `GetConfluencePageReport`, not by this
  method itself — mirrors `ListDocumentStatus`'s own clamp pattern one layer up). This port's own
  implementation delegates internally to a new `DocumentStore.getSummariesByIds` method
  (indexing-internal plumbing, never itself exported or imported from outside `indexing/`) —
  `accounts/app` only ever imports `DocumentSummaryReader`/`GetDocumentSummaries`, never
  `DocumentStore` directly (architecture rules 3/11/14; ambiguity flagged in plan-review's
  architecture pass).
- `packages/indexing/src/app/get-document-summaries.ts` (new): `GetDocumentSummaries` use case,
  copying `list-document-refs.ts:23-30`'s `tenantResolver`-check-then-delegate shape exactly.
- `packages/accounts/src/app/get-confluence-page-report.ts` (new): `GetConfluencePageReport`,
  `assertCan(defineAbilityFor(input.actingRole), "read", "ConnectorHealth")` (reusing the existing
  ability rather than introducing a new `read "ConfluencePages"` subject — accepted tradeoff, not
  an oversight: both subjects are granted unconditionally to both roles today so behavior is
  identical either way, and this PRD's Security NFR explicitly calls for reuse; if `ConnectorHealth`
  visibility is ever tightened independently of Confluence-page visibility, that's the trigger to
  split them, not before) then: (1) call `ListDocumentStatus` with `source: "confluence"` and the
  passed-through cursor/limit/filter, (2) call `GetDocumentSummaries` with that page's `sourceId`s,
  (3) merge in application code by `sourceId`, omitting (not erroring on) a status row whose
  matching document was deleted from `indexing/` between the two reads. **If `GetDocumentSummaries`
  itself throws or times out** (a dependency failure per architecture rule 12 — the two ports must
  be handled as if they could each fail independently), `GetConfluencePageReport` lets the error
  propagate to the existing handler-level catch-all (`confluence-page-handlers.ts`, mapped to a
  503), discarding the already-successful `ListDocumentStatus` page rather than returning a
  partial result — an explicit, stated choice (not silent), consistent with `get-connector-health`
  wrapper's own single-port failure handling and simpler than partial-response semantics this PRD
  doesn't ask for.
- `packages/accounts/src/adapters/http/confluence-page-handlers.ts` (new):
  `handleGetConfluencePageReport`, copying `connector-health-handlers.ts:86-126`'s template
  exactly (resolve session → try/catch → `console.error("accounts: confluence page report read
  failed", {tenantId, actorUserId, error})` on failure → `execute()` → map DTO → `sendJson`).
- `packages/accounts/src/adapters/http/accounts-http-server.ts`: register `GET
  /api/accounts/confluence-pages` immediately after the connector-health block (lines 834-842),
  parsing `cursor`/`limit`/`needsAttentionOnly`/`search` query params. No module-graph change
  needed (Ground truth).

**Tests:**
- Unit: `get-document-summaries.test.ts` — returns `sourceUrl` for exactly the requested
  `sourceId`s, tenant-scoped. *(indexing/app)*
- Unit: `get-confluence-page-report.test.ts` — rejects a caller without `read, "ConnectorHealth"`;
  correctly merges a faked `ListDocumentStatus` page with the matching faked
  `GetDocumentSummaries` batch, including the case where a status row's document is missing from
  the summaries batch (row omitted, not erroring); passes `cursor`/`limit`/`filter` through to
  `ListDocumentStatus` unmodified; **calls `GetDocumentSummaries` with at most 50 `sourceId`s even
  when `ListDocumentStatus`'s clamp is somehow bypassed** (asserted directly here, since this is
  the actual call site enforcing the cap — not left as an unverified claim about `ListDocumentStatus`
  alone); **a `GetDocumentSummaries` rejection propagates as a rejection from
  `GetConfluencePageReport`** (proving the stated no-partial-result degradation behavior above),
  not a partial or empty success. *(accounts/app)*
- Integration: `confluence-page-handlers.integration.test.ts` (new, mirroring
  `connector-health-handlers.integration.test.ts`'s real-`node:http`-socket, real-`fetch`,
  faked-use-case pattern) — the route returns correct paginated results and enforces `read
  "ConnectorHealth"` for both `admin` and `member` sessions. *(accounts/adapters/http)*

**Observability & rollback:** logs `console.error("accounts: confluence page report read failed",
{tenantId, actorUserId, error})` on any unhandled failure, matching the established convention.
Rollback is `git revert` — one additive route, one additive `accounts/app` use case, one additive
`indexing/app` use case; nothing existing changes.

**Acceptance:** `GetConfluencePageReport` returns one paginated page of report rows per request,
each correctly joining status and document-metadata fields for the same `source_id`,
cursor-paginated, tenant-scoped; passing `needsAttentionOnly` or `search` narrows results against
the full tenant dataset before pagination, not only the current page.

---

## WP4 — Admin report screen (`packages/admin`)

**PRD Unit 4 (R6–R11). Risk: low (stated). Depends on WP3 and the existing nav shell.**

- `packages/admin/src/api/client.ts`: add `listConfluencePages(params: {cursor?, needsAttentionOnly?,
  search?}, deps): Promise<ListConfluencePagesResponse>`, copying `listLlmUsageEntries`'s
  `URLSearchParams`-building shape (524-534).
- `packages/admin/src/screens/confluence-pages/confluence-page-status.ts` (new, Assumption A5):
  pure predicate/derivation module (`deriveConfluencePageStatus(row): 'never_indexed' | 'failed' |
  'ok'`), mirroring `connector-health-rules.ts`'s single-responsibility shape.
- `packages/admin/src/screens/confluence-pages/ConfluencePagesPanel.tsx` (new): Table/TableRow/
  TableCell/TableCellHead (mirroring `ConflictsPanel.tsx`'s primitives), Badge tones
  `success`/`neutral`/`danger` only (never `primary`, per `ConnectorsPanel.tsx`'s established
  restriction) for OK/Never-indexed/Failed, `SortableHeader<C>` for sortable columns (Should —
  cut second per PRD priority order), a `Switch`-based "needs attention only" toggle (mirroring
  `ConnectorsPanel.tsx:355-363`) driving WP3's server-side filter, and a new title/space search
  `Input` with a visible, programmatically associated `FieldLabel` (no existing precedent — new
  composition, not a copy). Cursor `Pagination`/`PaginationItem` mirroring `ConflictsPanel.tsx:
  246-267` exactly (server cursor, Next-only, no page numbers).
- Empty states: zero-pages-configured `EmptyState` (copy `ConnectorsPanel.tsx`'s zero-configured
  copy/shape, noting container selection is deployment-time config); a distinct "needs attention
  filter yields zero rows" `EmptyState` with a "Clear filter" action (mirroring
  `ConnectorsPanel.tsx:365-373`); a distinct zero-rows-from-search `EmptyState` naming the active
  search term (new copy, per spec).
- `packages/admin/src/screens/confluence-pages/ConfluencePagesScreen.tsx` (new): top-level screen
  component wiring `listConfluencePages` + `Skeleton`/`Alert tone="danger"`+Retry, mirroring
  `DashboardScreen.tsx`'s independent per-section load pattern.
- `packages/admin/src/shell/AppShell.tsx`: append `{ label: "Confluence Pages", href:
  "/admin/confluence-pages" }` to `NAV_ITEMS` (59-70), adjacent to the existing "Connectors"
  (line 65) or "Confluence export" (line 67) entries. No `role` field (both admin and member see
  it) — no change to `visibleNavItems` (line 185).
- Route wiring: register `ConfluencePagesScreen` at `/admin/confluence-pages` alongside the
  existing screen-router registrations (wherever `AppShell`'s sibling screens are routed today).

**Tests:**
- Unit/component: `ConfluencePagesPanel.test.tsx` (co-located, following `ConnectorsPanel.test.tsx`'s
  local-factory-function convention) — a page never attempted renders "Never indexed", distinct
  from a page with a row but `last_success_at IS NULL` treated the same way (both map to
  `never_indexed` per Assumption A5) versus a page whose most recent attempt failed (`failed`);
  the needs-attention `Switch` and search `Input` each correctly pass state through to the
  screen's fetch call (not client-side row-hiding), including the empty-result state for each;
  `SortableHeader` toggles `aria-sort` correctly; **the zero-pages-configured `EmptyState`
  (no containers at all, distinct from the filtered/searched-to-zero states) renders correctly**
  (added in plan-review's testing pass, pass 2 — the plan's own implementation section declares
  this state but the original test list only covered the other two).
- Unit: `confluence-page-status.test.ts` — the three-way status derivation against fixture rows.
- Component/a11y: sortable column headers expose `aria-sort` on the `TableCellHead`, not the
  inner `<button>` (mirroring `ConnectorsPanel.tsx`'s documented rationale); the search input and
  needs-attention toggle each have an accessible name via label association, not `aria-label`
  alone if a visible label is feasible (per `ConnectorsPanel.tsx:356-362`'s existing pattern).
- Integration/E2E: `apps/server/src/__tests__/m13-confluence-page-subtree-report.e2e.test.ts`
  (new, `m13` confirmed the next free slot) — *Given* a tenant with one `page_subtree` container
  configured, *when* a page is added under its root and the container syncs, *then* the admin
  report shows that new page with a successful status after reload, and pages outside the subtree
  never appear; *and*, in the same or a paired E2E, *given* a page whose most recent sync attempt
  failed, *when* an admin visits the report, *then* that page shows "Failed" with a sanitized
  error message, and toggling "needs attention only" isolates it.

**Observability & rollback:** no new failure mode beyond a normal fetch error (existing
`Alert`+Retry pattern) — a repeated read failure only ever surfaces as a manual per-visit retry,
with no aggregate signal feeding any alerting; this mirrors the existing Connectors screen's own
read path exactly (same gap, not a regression introduced here) and is an accepted tradeoff
consistent with §4's metrics-gap note, not an oversight (found in plan-review's observability
pass). Rollback is `git revert` — new screen, new nav entry, no schema/route removal needed
elsewhere.

**Acceptance:** an admin or member visiting "Confluence Pages" sees the paginated list with
correct title/space/last-indexed/status per WP3's data; the "needs attention only" filter and
title/space search both work server-side; all states in the PRD's UX & Design → Flows section
render correctly against fixture data.

---

## WP5 — Fact count per page (optional, Could-priority)

**PRD Unit 5 (R12, Decision 4). Risk: medium (stated). Depends on WP4 shipping. Cut first under
time pressure, per the PRD's own stated priority order — do not force this in if WP1–WP4 run
long.**

- `packages/indexing/src/app/` — a new aggregation read (e.g. extending `GetDocumentSummaries` or
  a sibling `GetDocumentFactCounts`) joining `fact_context.subject_id → chunks.id →
  chunks.document_id` (or `propositions.document_id` directly, per the PRD's own two documented
  paths) with a `COUNT(...) GROUP BY document_id`, bounded to the same ≤50 `sourceIds` batch WP3
  already enforces.
- `ConfluencePagesPanel.tsx`: an additional column, populated only if this unit is built —
  otherwise the column is omitted entirely (not rendered as a placeholder/zero), per the PRD's
  "if not built, this requirement is recorded as explicitly deferred... not silently dropped."

**Tests:**
- Unit: the fact-count aggregation query-building logic returns the correct count for a fixture
  document with known chunk/proposition/fact rows, against a faked store. *(indexing/app)*
- Integration: the same aggregation against a real Postgres instance with real
  `chunks`/`propositions`/`fact_context` rows, proving the actual multi-table
  join/`GROUP BY` is correct (a faked-store unit test alone can't validate real SQL join
  semantics — found in plan-review's testing pass). *(indexing/adapters/postgres)*

**Observability & rollback:** measure the aggregation's added latency against the Performance
NFR's 2s p95 target before enabling by default; if it threatens that target, this unit is cut
(git revert of this WP alone, nothing else depends on it).

**Acceptance, if built:** each report row's fact count matches a fixture with known counts, and
the added latency stays within the 2s p95 target. If not built: this row is recorded as
explicitly deferred in `spec-manage-confluence-index.md`'s own status, not silently dropped.

**Outcome (2026-08-27): deferred, not built.** Attempted per this WP's own instructions, then
stopped for two compounding reasons: (1) the 2s p95 target is stated against a 5,000-page corpus
that does not exist in the implementation environment and cannot be responsibly synthesized as a
side effect of an optional unit — a fixture-scale correctness check cannot confirm a real-corpus
latency budget; (2) the PRD's Decision 4 offers two different, not-reconciled count semantics
(`fact_context` rows via chunks vs. `propositions.document_id` directly), which produce different
numbers for the same document and amount to a real product decision this plan is not positioned
to make unilaterally. Recorded in `spec-manage-confluence-index.md`'s Decision 4 status update and
Decision log, per this WP's own "if not built" acceptance clause. No code changed for this WP;
WP1–WP4 are unaffected.

---

## 4. Security review

- Every new read (`ListDocumentStatus`, `GetDocumentSummaries`, `GetConfluencePageReport`, the new
  HTTP route) is tenant-scoped: `connector_document_status` carries `tenant_id` + RLS identically
  to `connector_sync_state` (Ground truth); `GetDocumentSummaries` delegates to
  `indexing/app`'s existing `tenantResolver`-checked path; `GetConfluencePageReport` requires
  `read "ConnectorHealth"`, granted to both roles unconditionally (no privilege escalation surface
  — this PRD introduces no `manage` ability).
- `last_error` is sanitized at the `ListDocumentStatus` read boundary via the existing
  `sanitizeLastError`, before crossing into `accounts/app`/the HTTP response — never the raw
  column value.
- No new mutating routes anywhere in this PRD — every new route is `GET`. No CSRF/rate-limit
  surface beyond what session-cookie auth already provides for every other read-only
  `packages/admin` route (Ground truth: none of the existing read-only connector-health routes
  carry a rate limiter either).
- The new `page_subtree` `rootPageId` is operator-supplied, deploy-time config (same trust level
  as an existing `space` key), but — unlike `containerKey` — was not originally escaped before
  crossing into the new CQL branch. **WP1 corrects this**: `rootPageId` is now passed through the
  same `escapeCqlLiteral` the existing `space` branch already applies to `containerKey`, closing a
  CQL-injection gap found in plan-review's security pass (the PRD's own illustrative CQL template
  has the same gap, uncorrected there).
- `filter.search`'s `ILIKE` construction (WP2) must use parameterized queries, not string
  interpolation, identically to every other filter clause in `pg-document-status-store.ts` and
  `pg-usage-query.ts` — standard SQL-injection discipline, no new pattern introduced. A caller can
  still submit `%`/`_` wildcards to broaden their own match set, and neither this route nor any
  existing read-only `packages/admin` route carries a rate limiter (Ground truth) — a
  tenant-scoped, non-worsening resource-exhaustion surface consistent with existing precedent
  (`ListConnectorHealth`, `ListLlmUsageEntries`), not a regression this PRD introduces; not
  addressed further here since fixing it would mean also fixing every existing unlimited
  read-only route, out of this PRD's scope.
- `GetConfluencePageReport` reuses the existing `read "ConnectorHealth"` CASL ability rather than
  introducing a new `read "ConfluencePages"` subject — an accepted tradeoff (see WP3), not an
  oversight: identical behavior today since both are unconditional for both roles, revisited only
  if the two resources' visibility ever needs to diverge.
- No new metrics/counters are added for `connector_document_status` writes or report-read
  failures — only `console.error` logging, matching this codebase's existing convention for
  every comparable feature (`ListConnectorHealth`, LLM usage dashboard) rather than a regression
  introduced here. Noted as an accepted gap consistent with precedent, not silently unconsidered.

---

## 5. Compatibility & rollout

- `mode` defaults to `'space'` for any container that doesn't specify it — every existing
  `CONNECTORS_CONFLUENCE_INSTANCES` config behaves byte-for-byte identically after WP1 ships
  (Rollout NFR, confirmed buildable per Ground truth's `resolveContainer`/`parseConfluenceInstances`
  structure).
- No feature-flag mechanism exists anywhere in `packages/admin`/`packages/accounts`/
  `packages/connectors` (confirmed, same finding the llm-usage and connector-health plans already
  made) — this plan doesn't introduce one. Each WP is independently revertable via `git revert`;
  WP2 through WP4 is a strict dependency chain (WP4 needs WP3's route, WP3 needs WP2's table).
  **Rollback ordering, made explicit (found underspecified in plan-review's observability pass):**
  if WP3/WP4 have already shipped, roll back in reverse dependency order — WP4's screen/route
  registration first, then WP3's `accounts/app`/`indexing/app` read ports, then (only last) WP2's
  `sync-container.ts` write. **Never drop the `connector_document_status` migration while WP3 or
  WP4 code is still deployed** — `GetConfluencePageReport`/`ListDocumentStatus` would then hit a
  missing table at runtime, a strictly worse operational outcome than the bug being rolled back.
  If a full rollback including the migration is genuinely needed, it is only safe once WP3/WP4's
  code has already been reverted (or was never deployed).
- No existing API/schema/config contract is broken — every schema change is a new table
  (`connector_document_status`) or new nullable/defaulted fields; every new route is additive.

---

## 6. Required amendments to other specs (carried forward from the PRD, unchanged)

- `docs/specs/spec-connectors.md`: document the Confluence connector's `mode`/`rootPageId`
  container fields and the `page_subtree` CQL branch.
- `docs/specs/spec-connector-health.md` or a new cross-reference: note the "Confluence Pages" nav
  destination alongside "Connectors" in the admin shell.
- `docs/specs/spec-accounts.md`: document `GetConfluencePageReport` as a new thin wrapper use case
  and its HTTP route, reusing the existing `read "ConnectorHealth"` CASL ability.
