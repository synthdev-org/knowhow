# Plan: Gate expensive code-indexing enrichment layers behind an admin-configurable, default-off toggle

**Status: Proposed.** Sequences four changes the user asked for after a live-data cost/value
review of this deployment's indexing pipeline (this session, 2026-09-05): (1) Layer 2
(proposition extraction) and Layer 4 (LLM entity/relationship extraction) default to **off** for
`source = 'code'` documents; (2) a new admin-panel settings page lets an admin override that
per tenant, with an explanation of what each toggle does; (3) the code connector gains
include/exclude path filtering (`packages/connectors/code/README.md`'s own documented "no
include/exclude/path-filtering knob" gap); (4) the other cost issues raised in that review are
either resolved as a byproduct of (1) or explicitly named as deferred follow-up, not silently
folded in or silently dropped.

## Why this plan exists — read this before touching code

Live measurement against this deployment's real corpus (8,737 `code` documents / 39,011 chunks,
vs. 16 `confluence` documents / 213 chunks — code is ~99.4% of everything indexed by chunk
count) showed `spec-indexing.md`'s five-layer enrichment pipeline applies uniformly to every
document regardless of source, with no per-source-type awareness anywhere in the code
(`packages/indexing/src/app/ingest-pipeline.ts` calls `enricher.enrichChunk`/
`extractPropositions`/`extractEntities` unconditionally for every chunk; the only kill switch is
one global `ENRICHMENT_ENABLED`, `apps/server/src/config/enrichment.config.ts`). Querying
`llm_usage_log` in this environment showed Layer 2 (`layer2_propositions`) and Layer 4
(`layer4_entity_extraction`) are the two largest LLM-token consumers in the whole system
(~56.8k and ~52.3k calls respectively, ~10.3M and ~8.7M tokens), and sampling their actual
output against `source = 'code'` documents showed low signal for the cost:

- Layer 2 propositions extracted from code were mostly translation strings and message literals
  ("The message for password reset via SMS is '...'") — technically atomic facts, but not what
  a code-search user is looking for, and not worth the largest single LLM-token bill in the
  system.
- Layer 4 entities extracted from code included `file: node_modules`, `concept: .git`,
  `symbol: *.csv` — junk pulled from non-code/config files the connector has no way to exclude
  today (`packages/connectors/code/src/domain/data-file-filter.ts`'s own header comment:
  "Known gap: the connector has no include/exclude/path-filtering knob").

Layer 1 (prefix-fusion) and embeddings are comparatively cheap and demonstrably useful for code
search (closes the vocabulary gap between a natural-language query and a function body) and are
**not** touched by this plan. Layer 3 (RAPTOR) and the Layer 4 batch community-detection job are
also not directly touched — see Scope below for why, and what happens to their cost as a
byproduct of this plan.

## Scope

**In scope:**
- Layer 2 and Layer 4 (the two most expensive, lowest-signal-for-code layers) default to
  **disabled** for `source = 'code'` — for every other source, behavior is unchanged (both
  remain enabled by default, exactly as today).
- A per-tenant, per-source-type override, settable only by a tenant admin, so a tenant that
  *does* want deep code enrichment can turn it back on (or a tenant that wants to turn it off
  for e.g. `confluence` too, later — the mechanism is source-agnostic even though this plan only
  ships a UI control for `code`).
- A new admin-panel settings page exposing that override, with an inline explanation of what
  each toggle does and why it defaults the way it does — reusing this codebase's existing
  `ds-switch` + `Tooltip`/`FieldHint` pattern (`packages/admin/src/screens/sso/
  SsoSettingsPanel.tsx`'s `SsoEnforcementSwitch`, `packages/admin/src/screens/wiki-export/
  WikiExportSettingsPanel.tsx`'s `FieldHint` usage), not a new UI primitive.
- Include/exclude path filtering for the code connector (composition-root YAML config, per
  container — same place `scopes`/`trust_tier`/`sensitivity` already live per
  `spec-connectors.md`'s "Configuration" section), so an operator can stop `vendor/`,
  `node_modules/`, `.git`-adjacent files, and similar from being indexed at all, not just
  enriched less.

**Out of scope (explicitly deferred, not rejected):**
- **Replacing Layer 4's LLM-based entity/relationship extraction with real AST/static-analysis-
  derived call graphs** (the improvement `spec-indexing.md`'s own "Apache AGE graph" section
  anticipates: "AST call graphs, if a code connector feeds this subsystem"). This is a large,
  separate, multi-language engineering effort (a real parser per language the code connector
  encounters), and it is materially less urgent once this plan ships — Layer 4 defaults off for
  code, so most tenants stop paying for the low-fidelity LLM version entirely; only a tenant that
  explicitly opts back in via this plan's new toggle keeps using today's LLM-based extraction,
  unchanged. Revisit as its own PRD if that opt-in usage turns out to be common and its quality
  matters enough to justify the investment.
- **Layer 3 (RAPTOR) and the Layer 4 community-detection batch job's own cost.** RAPTOR clusters
  *every* chunk embedding regardless of Layer 2/4 state (`packages/indexing/src/app/
  build-raptor-tree.ts`) — this plan does not add a per-source toggle or a cadence change for it.
  Community detection's cost, by contrast, **shrinks automatically** as a byproduct of this plan:
  it only processes `entities`/`links` rows, and once Layer 4 defaults off for code, new code
  documents stop contributing any (existing rows from before this ships are unaffected — see
  Compatibility below). RAPTOR's own full-corpus-every-6-hours cost is a real, separate,
  known concern, named here so it isn't lost, not solved here.
- **Retroactive backfill/purge of already-extracted code propositions/entities/links.** This plan
  changes what happens on the *next* ingest of a document; it does not add a bulk "purge existing
  Layer 2/4 artifacts for source X" or "reindex every document of source X" admin action. A
  tenant that disables Layer 2/4 keeps its existing propositions/entities until the underlying
  document is next re-ingested with a real content change (or an operator manually triggers
  `ReindexDocument` for it).
- **Per-container/per-repository granularity for the new toggle.** It is tenant + source-type
  (e.g. "all of this tenant's `code` containers"), not per-repository. Flagged in Assumptions
  below as a deliberate, cheap-to-revisit scope call, not an oversight.
- **A toggle UI for sources other than `code`.** The schema/port support any `source` value; only
  `code` gets a settings-page control in this plan (mirrors the user's own ask).

## Assumptions this plan makes (flagged, not decided)

- **Override granularity is tenant + source-type**, not per-repository/per-container. The user's
  own phrasing ("off by default for CODE type connectors", "a settings page" — singular) already
  points this way, and it matches every existing tenant-level admin toggle in this codebase (SSO
  enforcement, licensing status, wiki Confluence-export config) — none of them are
  per-connector-instance. Cheap to widen later (add a `container_key` column) if it turns out
  tenants need per-repo control.
- **Mint a new, dedicated `EnrichmentLayerConfig` CASL subject** (`read`/`manage
  EnrichmentLayerConfig`) rather than reusing `TenantSettings`. An earlier draft of this plan
  assumed `TenantSettings` was already shared across multiple modules' settings (license status,
  Confluence-export config) — checking `packages/accounts/src/domain/authorization.ts` directly
  shows that's wrong: `manage TenantSettings` currently has **zero** real consumers, and every
  comparable tenant-level setting (SSO's `OidcConfig`, the webhook connector's
  `WebhookContainer`/`WebhookToken`, wiki's `WikiConfluenceExportConfig`, `OAuthClient`,
  `ConnectorHealth`, `FactConflict`) gets its **own** dedicated subject. This plan follows that
  actual, consistent convention instead.
- **`picomatch` for glob matching** (path filtering) — `picomatch@4.0.5` is already resolved in
  this workspace's `pnpm-lock.yaml`, but only as a **dev-tooling transitive** (via `vite`/
  `vitest`/`tinyglobby`/`dependency-cruiser`, all devDependencies) — it has never shipped in any
  runtime bundle. Adding it as a direct runtime dependency of `packages/connectors/code` is
  therefore its first appearance in shipped code, not the "zero new supply-chain surface" the
  earlier draft claimed by analogy to `eventsource-parser` (which really was already a *runtime*
  dependency, of `packages/mcp-server`, before `docs/plans/plan-update-feihoa.md` reused it). The
  more accurate framing: it's a small, single-purpose, already-vetted-by-this-toolchain library
  with no existing glob-matching code anywhere under `packages/connectors/*` to reuse instead —
  still the right choice, just not a zero-cost one.
- **No new global kill switch for the pipeline-gating change.** The existing `ENRICHMENT_ENABLED`
  (disables all enrichment) is already sufficient defense-in-depth; this plan's own admin
  toggle *is* the fine-grained control, so a second env-var-level switch would be redundant.
- **The admin settings page follows the "show to all, disable mutating controls for non-admin"
  convention** (`SsoSettingsPanel`/`WikiExportSettingsPanel`'s `isAdmin` prop pattern) rather than
  the "hide the nav entry entirely" convention (`OAuth clients`' `role: "admin"` nav filter) —
  because `read EnrichmentLayerConfig` (Phase 3's new subject) is granted to both roles, exactly
  like the `read`-tier subjects backing the SSO and wiki-export screens it mirrors. Consistent
  with that shared shape, not a new pattern.

## Phase 1 — Spec amendments

**Why first:** every later phase implements a documented contract; landing the contract first
means Phase 2's schema/port cite an accurate spec, not one this plan is simultaneously
contradicting — same ordering rationale `plan-update-feihoa.md`'s own Phase 1 used.

- `spec-indexing.md`: add an "Amended" note under "Indexing layers" documenting (a) the new
  per-tenant, per-source `layer2Enabled`/`layer4Enabled` override with its source-type default
  table (`code` → both `false`; every other source → both `true`, matching today's behavior
  exactly), (b) that `IndexDocument`/`ReindexDocument` resolve this once per call and skip
  calling `Enricher.extractPropositions`/`extractEntities` entirely when disabled (not
  call-then-discard — the whole point is avoiding the LLM call), and (c) the new
  `EnrichmentLayerConfigResolver`/`EnrichmentLayerConfigAdmin` port split (see Phase 2), citing
  `ReconciliationSource`/`ConflictAdmin`'s existing "different consumer relationship, different
  port" split as the precedent this mirrors.
- `spec-connectors.md`: add `include`/`exclude` (glob pattern arrays) to the per-container config
  fields in "Configuration", scoped to `code` containers only (the `data-file-filter.ts` gap this
  closes is code-connector-specific), with a documented example showing common patterns an
  operator would add (`vendor/**`, `node_modules/**`, `dist/**`, `build/**`, `.git/**`) — the
  mechanism ships generic and opt-in; this plan does not bake in a hardcoded default exclude list
  (that would silently change already-deployed tenants' indexed content without their input).

**Tests:** N/A — documentation only.

**Observability & rollback:** N/A — no runtime behavior changes in this phase.

**Acceptance:** `spec-indexing.md` and `spec-connectors.md` carry dated amendment notes matching
what Phases 2–6 actually build.

## Phase 2 — `indexing/`: enrichment-layer-config schema, domain default table, and two ports

**Why second:** every later phase (pipeline gating, management-plane wrapper, admin UI) depends
on this table/port existing; nothing in this phase is wired to anything yet, so it ships inert
and safely reviewable/testable in isolation — same "build the adapter before composition-root
wiring touches it" ordering `plan-update-feihoa.md`'s Phase 2 used.

- New migration `packages/indexing/src/adapters/postgres/migrations/0016_create_enrichment_layer_config.sql`:
  ```sql
  -- indexing/ owns this table (architecture rule 11). One row per tenant+source
  -- ONLY when an admin has explicitly saved an override — absence means
  -- "inherit the source-type default" (defaultEnrichmentLayerConfig below),
  -- not "explicitly disabled". This lets a future "reset to default" action
  -- be a plain DELETE, and keeps the resolver a two-step lookup (row exists?
  -- use it : compute the default).
  CREATE TABLE enrichment_layer_config (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id      UUID NOT NULL,
    source         TEXT NOT NULL,          -- opaque, same as documents.source — no CHECK/enum
    layer2_enabled BOOLEAN NOT NULL,
    layer4_enabled BOOLEAN NOT NULL,
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, source)
  );

  ALTER TABLE enrichment_layer_config ENABLE ROW LEVEL SECURITY;
  ALTER TABLE enrichment_layer_config FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON enrichment_layer_config
    USING (tenant_id = current_setting('app.tenant_id')::uuid);

  CREATE INDEX idx_enrichment_layer_config_tenant ON enrichment_layer_config (tenant_id);
  ```
- New pure domain function `packages/indexing/src/domain/enrichment-layer-defaults.ts`:
  ```typescript
  export interface EnrichmentLayerDefaults { layer2Enabled: boolean; layer4Enabled: boolean }

  /** source-type default table (spec-indexing.md Amended, Phase 1 above).
   * `code` is the only source that defaults to disabled — every other
   * source keeps today's always-on behavior unchanged. */
  export function defaultEnrichmentLayerConfig(source: string): EnrichmentLayerDefaults {
    if (source === "code") {
      return { layer2Enabled: false, layer4Enabled: false };
    }
    return { layer2Enabled: true, layer4Enabled: true };
  }
  ```
- Two new ports in `packages/indexing/src/domain/ports.ts`, mirroring `ReconciliationSource`/
  `ConflictAdmin`'s existing split (different consumer relationship → different port, even
  though both read/write the same table — architecture rule 14):
  ```typescript
  // Consumed only by indexing/app's IndexDocument/ReindexDocument (Phase 5).
  export interface EnrichmentLayerConfigResolver {
    resolve(tenantId: string, source: string): Promise<EnrichmentLayerDefaults>;
  }

  // Consumed only by accounts/app's management-plane wrapper (Phase 3).
  export interface EnrichmentLayerConfigView extends EnrichmentLayerDefaults {
    source: string;
    layer2IsDefault: boolean; // true when no override row exists for layer2
    layer4IsDefault: boolean;
  }
  export interface EnrichmentLayerConfigAdmin {
    get(tenantId: string, source: string): Promise<EnrichmentLayerConfigView>;
    set(
      tenantId: string,
      source: string,
      input: { layer2Enabled?: boolean; layer4Enabled?: boolean },
    ): Promise<EnrichmentLayerConfigView>;
  }
  ```
  `set`'s partial input upserts only the provided field(s) via a **single atomic statement** —
  `INSERT ... ON CONFLICT (tenant_id, source) DO UPDATE SET layer2_enabled = COALESCE($layer2,
  enrichment_layer_config.layer2_enabled, $layer2Default), layer4_enabled = COALESCE($layer4,
  ...)`, not a read-then-write — so two concurrent admin `set()` calls updating different fields
  can never clobber each other (a plain read-modify-write would have this race; Postgres's own
  `ON CONFLICT DO UPDATE` makes the whole thing one statement instead).
- New adapter `packages/indexing/src/adapters/postgres/pg-enrichment-layer-config-store.ts`,
  one class implementing both ports (same DB access, two narrow interfaces — same shape as
  `AgeGraphStore` implementing both `GraphStore` consumer views would, if that were ever split).
- Export both new port types and `defaultEnrichmentLayerConfig` from `packages/indexing/src/
  index.ts`'s barrel (architecture rule 14 — the only way another module reaches these).

**Tests:** Unit tests for `defaultEnrichmentLayerConfig` (every declared source value plus an
unrecognized one, proving the `code`-only branch). Integration test for
`PgEnrichmentLayerConfigStore` against a real Postgres container (rule-testing rule 7): `resolve`
returns the default when no row exists; `set` then `resolve`/`get` round-trips an override;
`set` with only `layer2Enabled` leaves an existing `layer4Enabled` override untouched (proves the
`COALESCE`-based upsert, not just its intent); two concurrent `set()` calls for different fields
against the same `(tenantId, source)` both land (no lost update — proves the atomic-statement
choice actually closes the race, not just that it reads well); RLS proven by asserting a second
tenant's `resolve`/`get` never sees the first tenant's row.

**Observability & rollback:** N/A — nothing calls this code yet. Rollback is dropping the
migration; safe, since nothing depends on the table existing until Phase 5.

**Acceptance:** Migration applies cleanly; both adapter methods pass their integration tests
including the RLS isolation case; `defaultEnrichmentLayerConfig("code")` returns
`{ layer2Enabled: false, layer4Enabled: false }` and every other input returns both `true`.

## Phase 3 — `accounts/`: management-plane wrapper (Get/UpdateEnrichmentLayerConfig)

**Why third:** gives the setting a real, callable surface (API-reachable, even before the UI
ships) before Phase 5 flips the actual default — so there is never a window where the default
changes with no way for an admin to opt back in except raw SQL. Mirrors `wiki-export-handlers.ts`
wrapping `wiki/`'s `ConfluenceExportConfig` exactly (owning module ≠ transport module; accounts/
is the transport for every tenant-facing admin setting in this codebase, regardless of which
module actually owns the data).

- New CASL subject in `packages/accounts/src/domain/authorization.ts`: `can("read",
  "EnrichmentLayerConfig")` granted unconditionally (both roles — an admin's toggle choice is
  something a member should be able to see, same as every other `read`-tier subject in this
  file), `can("manage", "EnrichmentLayerConfig")` granted admin-only, following the exact
  same-file pattern every other subject above it already uses (see Assumptions above for why this
  is a new subject, not a reuse of `TenantSettings`).
- Two new `accounts/app` use cases, `get-enrichment-layer-config.ts` / `update-enrichment-layer-
  config.ts`, depending on `indexing/`'s `EnrichmentLayerConfigAdmin` port (injected at the
  composition root — `accounts/` never imports `indexing/`'s adapters directly, architecture
  rule 5):
  - `GetEnrichmentLayerConfig`: `assertCan(ability, "read", "EnrichmentLayerConfig")`, then
    `admin.get(tenantId, source)`.
  - `UpdateEnrichmentLayerConfig`: `assertCan(ability, "manage", "EnrichmentLayerConfig")`, then
    `admin.set(tenantId, source, input)`. No route ever accepts a caller-supplied `tenantId` —
    both use cases take it from the resolved session, exactly like every other accounts/ use
    case (`wiki-export-handlers.ts`'s own header comment: "No route here inspects `session.role`
    itself... no route ever accepts a caller-supplied `tenantId`").
- New handler file `packages/accounts/src/adapters/http/enrichment-config-handlers.ts`, mirroring
  `wiki-export-handlers.ts`'s handler-shape conventions (Zod-validated request, typed-error →
  status-code mapping, no business logic in the handler itself — see Tests below for which file
  actually models the *wire-level* test shape this needs):
  - `GET /api/accounts/enrichment-config?source=code` → `EnrichmentConfigDto` (same shape as
    `EnrichmentLayerConfigView`).
  - `PUT /api/accounts/enrichment-config` body `{ source: string; layer2Enabled?: boolean;
    layer4Enabled?: boolean }` → `EnrichmentConfigDto`.
- Add both routes' Zod request/response shapes to `packages/accounts/src/adapters/http/
  contract.ts`. `source` gets an explicit `.min(1).max(64)` bound (unlike a free-form value, this
  feeds a unique index and a `GET` query parameter — every comparable field in this file is
  already length- or enum-bounded; `source` stays a plain bounded string rather than a hard
  `z.enum(...)`, since indexing treats `source` as opaque, same as `documents.source` itself has
  no CHECK). The `PUT` body schema requires at least one of `layer2Enabled`/`layer4Enabled` to be
  present (Zod `.refine(...)`) — an empty `{}` body is a `400`, not a silent no-op write.
- Wire the two new handlers into `accounts-http-server.ts`'s routing switch (same
  `isBasePath`-style pathname check the wiki-export routes use).
- Wire `PgEnrichmentLayerConfigStore` (Phase 2) as the `EnrichmentLayerConfigAdmin` implementation
  at `apps/server/src/main.ts`'s composition root, injected into the two new use cases.

**Tests:** Unit tests for both use cases (member forbidden to `manage`, allowed to `read`;
`set`'s partial-update behavior verified through the use case, not just the adapter; the
empty-body rejection). Integration test in a new
`enrichment-config-handlers.integration.test.ts` — mirroring
`connector-health-handlers.integration.test.ts`'s shape, **not** `wiki-export-handlers.test.ts`'s
(that file dispatches directly against exported handler functions with fake req/res and is never
wired into a real `accounts-http-server` instance — `connector-health-handlers.integration.test.ts`
is the actual precedent in this codebase for a real-socket, real-server 401/200/403 contract
test): unauthenticated → 401; member `GET` → 200; member `PUT` → 403; admin `PUT` then `GET`
round-trips; invalid/empty `source` → 400; empty `PUT` body (neither field set) → 400.

**Observability & rollback:** No runtime behavior change yet (Phase 5 is what makes the resolved
value matter to ingestion) — this phase only makes the setting reachable. Rollback is reverting
the route/use-case files; nothing else depends on them yet.

**Acceptance:** `PUT /api/accounts/enrichment-config` (as an admin session) followed by `GET`
round-trips correctly; a member session gets `403` on `PUT`, `200` on `GET`. (Cross-tenant data
isolation itself is Phase 2's adapter integration test's job, against a real Postgres/RLS — this
phase's transport-level suite fakes the use cases, per its `connector-health-handlers.
integration.test.ts` precedent, so it proves routing/authz/contract shape, not RLS.)

## Phase 4 — Admin UI: Enrichment settings page

**Why fourth:** depends on Phase 3's API existing; still lands before Phase 5 flips the default,
so admins have a real UI control (not just an API call) from the moment the behavior change goes
live.

- New screen pair, mirroring the `SsoSettingsScreen`/`SsoSettingsPanel` split exactly (fetch/
  mutation state in the Screen, every render decision from plain props in the Panel):
  `packages/admin/src/screens/enrichment/EnrichmentSettingsScreen.tsx` and
  `EnrichmentSettingsPanel.tsx`.
- The panel renders two `ds-switch` rows for `source = "code"` (the only source this plan ships a
  UI control for — see Scope):
  - **"Extract detailed facts from code (propositions)"** — checked reflects `layer2Enabled`;
    paired with a `FieldHint` (reusing `WikiExportSettingsPanel.tsx`'s `FieldHint` pattern, a
    small muted/italic explanation directly under the control — exactly the "italic explanation"
    the user asked for) reading approximately: *"Breaks each code chunk into individual factual
    statements for more precise search. Off by default for code — in this system's own
    measurements, this was the single largest driver of indexing LLM cost, and mostly surfaced
    string literals and messages rather than useful code facts. Turning it on will noticeably
    increase LLM usage for every code file indexed."*
  - **"Build a code entity/relationship graph (GraphRAG)"** — checked reflects `layer4Enabled`;
    paired with a `FieldHint` reading approximately: *"Uses an LLM to guess at symbols and
    relationships in each code chunk, for corpus-wide questions like 'what are the major
    subsystems here?' Off by default for code — without path filtering (see your connector
    config) this can extract junk from non-source files, and it is the second-largest driver of
    indexing LLM cost. Turning it on will noticeably increase LLM usage for every code file
    indexed."*
  - Each switch also shows a small "Default" vs. "Custom" badge/label sourced from
    `layer2IsDefault`/`layer4IsDefault`, so an admin can tell at a glance whether they're looking
    at the built-in default or a previously-saved override.
  - Both switches follow `SsoSettingsPanel`'s `isAdmin`-disables-controls convention (Assumptions
    above) — visible and readable to a `member` session, disabled (not hidden) for mutation.
- Add the route to `packages/admin/src/App.tsx`'s path switch (mirroring the `/admin/sso` /
  `/admin/wiki-export` cases exactly) and a `{ label: "Indexing", href: "/admin/indexing" }` entry
  to `packages/admin/src/shell/AppShell.tsx`'s `NAV_ITEMS` (no `role: "admin"` filter, per the
  Assumptions note — visible to both roles, same as SSO/Confluence export).

**Tests:** Panel unit tests (mirroring `SsoSettingsScreen.test.tsx`/`WikiExportSettingsScreen.test.tsx`):
loading/error/retry states; both switches render checked/unchecked from props; both disabled for
a non-admin session; saving calls the mutation with the right payload; the Default/Custom badge
reflects `layer2IsDefault`/`layer4IsDefault`. `AppShell.test.tsx` gains the same "real `<a href>`"
assertion the existing nav-item test loops over, for the new entry.

**Observability & rollback:** No runtime indexing-behavior change yet (Phase 5 below). Rollback
is reverting the screen/route/nav files; the API (Phase 3) is unaffected.

**Acceptance:** `/admin/indexing` renders both toggles with their explanations for an admin
session; a member session sees the same page with both switches disabled; saving a change is
reflected on reload.

## Phase 5 — Wire `indexing/app`'s ingest pipeline to the resolved config (default flip goes live)

**Why fifth, last of the behavior-changing phases:** this is the phase that actually changes what
happens to new/re-ingested code documents — deliberately sequenced after Phases 2–4 so the
opt-back-in path (API + admin UI) already exists end-to-end before any tenant's default
observably changes. Matches this plan's own rollout-safety framing (Compatibility & rollout,
below).

- `IndexDocumentDeps` (`index-document.ts`) and `ReindexDocumentDeps` (`reindex-document.ts`)
  each gain `enrichmentLayerConfigResolver: EnrichmentLayerConfigResolver` (Phase 2's port).
  `DocumentIngestServiceDeps` gains the same field and threads it to both use cases (mirrors how
  every other cross-module dependency is already threaded through this same three-file chain).
  **This is a required field on a plain TypeScript interface, which is a compile-time break, not
  a silent/free addition** — every existing object literal satisfying these three interfaces
  needs the new field added before anything compiles again. This phase's own work therefore
  explicitly includes updating every one of these call sites (found by searching for
  constructors of `IndexDocumentDeps`/`ReindexDocumentDeps`/`DocumentIngestServiceDeps`, not an
  exhaustive-at-plan-time list — treat the list below as the known set at plan-writing time, and
  the compiler as the actual completeness check): `index-document.test.ts`,
  `reindex-document.test.ts`, `document-ingest-service.test.ts`, `apps/server/src/main.ts`'s
  composition root, and every e2e fixture that builds one of these deps objects directly
  (`m1-walking-skeleton`, `m2-mvp-retrieval`, `m3-wiki-live-view`, `m6-webhook-ingestion-
  retrieval`, `m7-reconciliation-sweep`, `m8-context-intelligence`,
  `indexing-exit-demonstration.integration.test.ts`). Every one of these gets a fixture/wiring
  value that resolves to today's always-on default (a fake resolver returning
  `{ layer2Enabled: true, layer4Enabled: true }`, or the real `PgEnrichmentLayerConfigStore` at
  the composition root) — this is mechanical, compiler-enforced work, not a design decision, but
  it is real work this phase must budget for, not an incidental side effect.
- Both `IndexDocument.execute` and `ReindexDocument.execute` resolve the config **once**, right
  after `mapInputToDocument`/`mapStoredDocumentToDomain` (so `document.source` is known) and
  before calling `buildDocumentWrite`/`buildEntityExtractionWrite`. A resolver failure (DB
  hiccup, RLS misconfiguration) is caught and **degrades to the pure `defaultEnrichmentLayerConfig`**
  rather than propagating and failing the whole ingest — this is the one point in the pipeline
  new to this plan that sits in the compute phase alongside the existing Enricher/Embedder calls,
  and this codebase's stated philosophy for that phase is "layers are additive, never blocking"
  (`spec-indexing.md` "Failure handling"); a config-resolution hiccup shouldn't be a harder
  failure than an enrichment-provider hiccup already degrades from today.
  **Not** a call to `ingest-pipeline.ts`'s existing `logEnrichmentFailure` — that function is
  module-private to `ingest-pipeline.ts` (not exported, so `index-document.ts`/
  `reindex-document.ts` can't call it at all), and its signature is closed to the three existing
  layer names with a required non-nullable `chunkId: string`, neither of which fits a
  once-per-document, pre-chunking failure. Instead, `index-document.ts`/`reindex-document.ts`
  each log this failure with their own small, local, structured line — same field discipline
  (tenantId, documentId, error name/message, never the raw error object), no shared-function
  reuse implied or required:
  ```typescript
  let layerConfig: EnrichmentLayerDefaults;
  try {
    layerConfig = await this.deps.enrichmentLayerConfigResolver.resolve(input.tenantId, document.source);
  } catch (error) {
    console.error("indexing: resolveEnrichmentLayerConfig failed, falling back to source-type default", {
      tenantId: input.tenantId, documentId: document.sourceID, source: document.source,
      error: error instanceof Error ? { name: error.name, message: error.message } : { name: "UnknownError", message: String(error) },
    });
    layerConfig = defaultEnrichmentLayerConfig(document.source);
  }
  // Always logged, success or fallback — see this phase's Observability note: a call that
  // never fires (skipped by config) writes zero llm_usage_log rows, so this is the only signal
  // distinguishing "correctly disabled" from "resolver silently returned the wrong thing."
  console.log("indexing: resolved enrichment layer config", {
    tenantId: input.tenantId, source: document.source,
    layer2Enabled: layerConfig.layer2Enabled, layer4Enabled: layerConfig.layer4Enabled,
  });
  const write = await buildDocumentWrite(document, input.contextDefaults, this.deps, layerConfig);
  const entityExtraction = layerConfig.layer4Enabled
    ? await buildEntityExtractionWrite(write.chunks, document, this.deps)
    : { entities: [], relationships: [] };
  ```
- `ingest-pipeline.ts`'s `buildDocumentWrite`/`buildChunkWrite` take the resolved `layerConfig` as
  a new parameter and `buildPropositionWrites` is **not called at all** (not called-then-discarded
  — the LLM call itself must never fire) when `layerConfig.layer2Enabled` is `false`; returns `[]`
  directly, same shape as today's degrade-on-failure path, so no downstream caller needs to
  distinguish "disabled" from "extraction failed."
  `buildEntityExtractionWrite` is skipped by the `layerConfig.layer4Enabled` check shown above,
  at the call site in `index-document.ts`/`reindex-document.ts` rather than inside
  `ingest-pipeline.ts` itself, since it already needs `write.chunks` from the prior step either
  way and this keeps the skip visible at the same call site as the existing
  `entityExtraction.entities.length > 0` no-op check right below it.
- Wire `PgEnrichmentLayerConfigStore` (Phase 2) as the `EnrichmentLayerConfigResolver`
  implementation at `apps/server/src/main.ts`'s composition root, alongside the existing
  chunker/enricher/embedder/documentStore/graphStore wiring for `DocumentIngestService`.

**Tests:** Unit tests in `ingest-pipeline.test.ts` proving, for a `layerConfig` with
`layer2Enabled: false`, `enricher.extractPropositions` is **never called** (a spy assertion —
legitimate here per rule-testing rule 2, since "the call never happens at all" is the actual
contract being tested, not an implementation detail) and the resulting `ChunkWrite.propositions`
is `[]`. Equivalent test for `layer4Enabled: false` in `index-document.test.ts`/
`reindex-document.test.ts` proving `enricher.extractEntities` is never called and
`graphStore.upsertEntities` is never called either (since the aggregate is empty). A test in
**both** `index-document.test.ts` and `reindex-document.test.ts` (the try/catch degrade logic is
independently duplicated in each class, not shared — see the code sketch above) proving a failed
`resolve()` call degrades to `defaultEnrichmentLayerConfig(document.source)` rather than
throwing, and still logs the failure. Regression tests proving a `code` document with an explicit
override (`layer2Enabled: true`) still calls both layers exactly as today, and every non-`code`
source is **behaviorally** unaffected (`defaultEnrichmentLayerConfig` keeps them at `true`/
`true`). This is distinct from — and doesn't replace — the **compile-time** fixture updates named
above: every existing test file (`code` or not) that directly constructs `IndexDocumentDeps`/
`ReindexDocumentDeps`/`DocumentIngestServiceDeps` needs a resolver fixture added purely to keep
compiling, regardless of whether the source it exercises changes behavior.

**Observability & rollback:** `llm_usage_log`'s existing `layer2_propositions`/
`layer4_entity_extraction` call counts are expected to drop sharply for new `code` ingestion
volume after this ships — but a **skipped** call, by construction, never reaches
`InstrumentedChatModel`, so it writes zero rows there, which is indistinguishable from "correctly
disabled by config" vs. "resolver bug" vs. "resolver silently returning the wrong default" from
that signal alone. The `console.log` line in this phase's code sketch above is the thing that
actually closes that gap (an operator can grep for `resolved enrichment layer config` and see
the real resolved value per document) — this mirrors Phase 6's own `path_filtered`
counter/log-line precedent for its analogous "correctly skipped, not silently broken" case, so
both phases now handle their skip paths the same way instead of inconsistently.
Rollback has two levers, for two different blast radii: (1) **one tenant's behavior** — an admin
(or, before Phase 4's UI exists in an earlier partial rollout, an operator via `UPDATE
enrichment_layer_config SET layer2_enabled = true, layer4_enabled = true ...`) restores the old
behavior for that tenant with no redeploy; (2) **the default itself, for every tenant with no
override row** — a plain code revert of `defaultEnrichmentLayerConfig` (Phase 2, a pure function
with zero I/O) and a redeploy is the cheap, correct lever here, not per-tenant SQL across every
tenant. The existing global `ENRICHMENT_ENABLED` remains the blunt full-stop for enrichment
generally, unchanged by this plan.

**Acceptance:** A freshly-ingested `code` document with no override row produces zero
`propositions` rows and contributes no `entities`/`links`; the same document under an admin
override with both flags `true` behaves exactly as this pipeline did before this plan; a
freshly-ingested `confluence`/`slack`/`github`/`webhook` document is byte-for-byte unaffected.

## Phase 6 — Connector path filtering (`connectors/code`)

**Why last:** fully independent of Phases 1–5 (a different module, no shared code) — sequenced
last only because it's the smallest, most self-contained piece, not because anything blocks it.

- Add `picomatch` as a direct dependency of `packages/connectors/code/package.json` (already
  resolved in the workspace lockfile — see Assumptions above).
- New pure domain function `packages/connectors/code/src/domain/path-filter.ts`:
  ```typescript
  export function shouldSkipPath(path: string, include?: readonly string[], exclude?: readonly string[]): boolean {
    if (include && include.length > 0 && !include.some((pattern) => picomatch.isMatch(path, pattern))) {
      return true;
    }
    if (exclude && exclude.some((pattern) => picomatch.isMatch(path, pattern))) {
      return true;
    }
    return false;
  }
  ```
  (Exact implementation detail — using `picomatch(pattern)` compiled matchers instead of
  `picomatch.isMatch` per call is a legitimate, smaller-scope perf choice left to the
  implementer; the include-then-exclude semantics and pure-function/no-I/O shape are the
  normative part.)
- `CodeContainerConfig` (`code-connector.ts`) gains `include?: readonly string[]` and
  `exclude?: readonly string[]`, both optional — omitted means no filtering, byte-for-byte
  today's behavior, matching `spec-connectors.md`'s existing "every existing config behaves
  identically" convention for additive per-container fields (the `page_subtree` mode field used
  the same convention).
- `connectors.config.ts`'s `parseCodeInstances`/its per-container mapping reads `cr.include`/
  `cr.exclude` (JSON string arrays) and validates each pattern compiles under `picomatch`
  eagerly at startup (an invalid glob is a config error → fail fast at boot, same convention
  `spec-connectors.md`'s "Configuration" section already documents for a missing `scopes`/
  `root_page_id`).
- `code-connector.ts`'s `fetch()` method: alongside the existing `dataFileSkipReason` check
  (right before it, so a path-filtered file never even reaches the byte-length/data-extension
  check), add a `shouldSkipPath` check with its own skip reason. Extend
  `dataFileSkipReason`'s return union (or add a sibling function/counter dimension — implementer's
  call which is cleaner given the final shape of both checks) with `"path_filtered"`, reusing the
  exact same skip/emit-delete-on-modify/counter/log pattern the existing data-file check already
  established (`this.skippedDataFiles?.add(1, { reason: skipReason })`, the `console.log` line,
  the "status M → emit delete" rule for a file that becomes newly excluded).

**Tests:** Unit tests for `shouldSkipPath` (empty include+exclude → never skip; include-only;
exclude-only; both, exclude winning over a path that also matches include; an invalid pattern
input, if validation is exercised at this layer rather than only at config-parse time). A
`code-connector.test.ts` case proving a path matching a configured `exclude` pattern emits no
upsert on an "A" status and emits a `delete` on an "M" status for a path that newly matches
`exclude` — mirroring the existing data-file-filter test shape exactly. A `connectors.config.ts`
test proving an invalid glob pattern in `CONNECTORS_CODE_INSTANCES` fails config validation at
load time, not silently at first sync.

**Observability & rollback:** The existing `knowhow.connectors_code.data_file_skipped_total`-style
counter gains a `path_filtered` value for its `reason` dimension — no new metric needed. Rollback
is removing the `include`/`exclude` fields from an instance's config (redeploy) or clearing them
to `undefined`; harmless either way since the check is a pure pre-filter with no persisted state
of its own.

**Acceptance:** A configured container with `exclude: ["node_modules/**", "vendor/**"]` produces
zero indexed documents for paths under those trees on the next sync, and the skip is visible in
both the log line and the counter; an instance with no `include`/`exclude` configured indexes
exactly as it did before this phase.

## Security review

- **New table (`enrichment_layer_config`) follows this schema's existing tenant-isolation
  pattern exactly**: `FORCE ROW LEVEL SECURITY` + a `tenant_isolation` policy identical in shape
  to every other table in `spec-indexing.md`'s Data model — Phase 2's integration test explicitly
  proves cross-tenant isolation, not just schema shape. `PgEnrichmentLayerConfigStore` must reuse
  the same tenant-scoped `SET LOCAL app.tenant_id` connection-acquisition wrapper every other
  `indexing/adapters/postgres` class already uses (not a fresh, ad hoc connection path) — stated
  explicitly here so it isn't left implicit and missed; Phase 2's RLS-isolation integration test
  is what actually catches a miss, but the wiring itself should follow the existing helper, not
  reimplement it.
- **Authorization is admin-gated via a new, dedicated CASL subject, not a weakened or repurposed
  one.** `manage EnrichmentLayerConfig` (Phase 3) is admin-only from the moment it's added,
  following the exact pattern of every comparable subject already in
  `packages/accounts/src/domain/authorization.ts`; `read EnrichmentLayerConfig` is granted to
  both roles, matching this plan's read endpoint and the same-shape precedent those other
  subjects already establish.
- **No caller-supplied `tenantId` anywhere in the new HTTP surface** — both new routes resolve it
  exclusively from the authenticated session, the same convention every existing accounts/ route
  already follows (verified by pattern-matching `wiki-export-handlers.ts`'s own stated invariant).
- **`source` is length-bounded (`.min(1).max(64)`) in both the `PUT` body and the `GET` query
  parameter**, closing a gap an earlier draft of this plan left open: an unbounded string feeding
  a unique btree index and a query string is an easy, low-value way for even an admin session to
  produce ugly Postgres/HTTP-layer errors instead of a clean `400`. Bounded to admin-only
  mutation either way (`manage EnrichmentLayerConfig`), so this is a robustness fix, not an
  authz gap.
- **`set()`'s concurrent-write race is closed by construction**, not by convention: the single
  atomic `INSERT ... ON CONFLICT DO UPDATE` (Phase 2) means two admins (or one admin double-
  clicking) racing a `PUT` can't lose an update the way a read-then-write implementation could.
- **Path-filter glob patterns are trusted, operator-supplied composition-root config, not
  tenant/end-user input** — there is no route or tenant-facing surface that accepts a glob
  pattern; only an operator editing `CONNECTORS_CODE_INSTANCES` can set one, and it is validated
  (fails fast) at process startup like every other config error in this file. `picomatch`
  patterns are matched against connector-internal file paths, never used to construct a
  dynamically-built regex from untrusted runtime input, so this introduces no new ReDoS-style
  attack surface beyond what a misconfigured operator could already do to themselves.
- **No new sensitive-data exposure.** The new admin API/UI surfaces only two booleans and a
  source name per tenant — no document content, no credentials, no PII. Disabling Layer 2/4 does
  not touch `fact_context`'s existing scope/trust/sensitivity hard-filtering (that's Layer-1/
  config-derived, untouched by this plan) — this is a retrieval-richness tradeoff, not an
  access-control change.

## Compatibility & rollout

- **This is a deliberate, user-requested default-behavior change, not a bug fix** — new/
  re-ingested `code` documents will, after Phase 5 ships, stop producing propositions/entities by
  default. This is the explicit point of the plan and should be called out plainly wherever this
  landing gets recorded (this repo's own convention, per `docs/documentation_index.md`'s "most
  recent landing" narrative style), not treated as a silent behavior change.
- **Phase ordering is the rollout safety mechanism**: Phases 2–4 (schema, API, UI) land fully
  before Phase 5 (the actual default flip), so every tenant has a working opt-back-in path — API
  at minimum, full UI in practice — before any tenant's indexing behavior actually changes.
- **No backward-incompatible schema or runtime-behavior change** — the new table is purely
  additive, and `CodeContainerConfig`'s new `include`/`exclude` fields are optional, so every
  existing connector config behaves byte-for-byte unchanged. `IndexDocumentDeps`/
  `ReindexDocumentDeps`/`DocumentIngestServiceDeps` gaining a **required**
  `enrichmentLayerConfigResolver` field is a different kind of change: it's a compile-time break,
  not a runtime one — every existing object literal satisfying these interfaces needs the new
  field added before anything compiles, which is exactly why Phase 5 enumerates the known call
  sites (test fixtures, `main.ts`, e2e fixtures) as its own explicit work item rather than
  treating it as a side effect. Once updated to compile, every one of those call sites behaves
  unchanged (a fixture wired to the always-on default, or the real resolver at the composition
  root) — "compiles unchanged" and "behaves unchanged" are two different claims, and only the
  second one is free.
- **Existing code propositions/entities/links are not retroactively touched** (see Scope's
  Out-of-scope note) — a tenant will see their code-search results gradually "thin out" toward
  chunk-level-only as documents naturally re-ingest over time, not all at once. If the user wants
  a faster, more visible transition, a follow-up bulk-reindex admin action is the natural next
  ask — not built here.
- **Dependency failure containment**: `EnrichmentLayerConfigResolver.resolve` is a single indexed
  Postgres read on the same connection pool `IndexDocument`/`ReindexDocument` already use for
  every other tenant-scoped read in this pipeline. Unlike `assertTenantUsable`'s existing
  tenant-usability gate (which legitimately must throw — an unusable tenant should stop the whole
  ingest), a resolver hiccup degrades to `defaultEnrichmentLayerConfig(document.source)` rather
  than propagating (Phase 5) — this is a new gating read sitting in the same compute phase as the
  existing cross-module Enricher/Embedder calls, and this pipeline's stated philosophy for that
  phase is "layers are additive, never blocking"; a config-resolution hiccup failing an entire
  document ingest would be a strictly worse failure mode than today's enrichment-provider
  failures already degrade from, for no real benefit (the fallback is a zero-I/O pure function,
  always available). The failure is still logged (not silently swallowed), so it remains
  visible without being blocking.
