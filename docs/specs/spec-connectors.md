# Connectors — Technical PRD

**Status: decided.** This spec defines the connectors subsystem: the modules that fetch
content from external sources (Confluence, Slack, GitHub, code repositories) and feed it into
`indexing/app`. It implements within the boundaries `spec-modules.md` fixes — it does not
re-decide them — and it resolves that spec's open decision on shared connector scaffolding
(see "Pattern choice" below). `docs/rules/architecture.md` is the normative rulebook; where
this spec and that document conflict, `architecture.md` wins. All four former "Open
decisions" items are now resolved — see that section: one inherited from a cross-cutting
decision (language/runtime), two committed to concrete shipped defaults that remain tunable,
one confirmed as a designed-but-deferred post-MVP extension. Nothing below is an unresolved
design fork.

**Prior art:** the ingestion side of `justos` (`packages/ingestion/`), and — for the SPI
shape — the source-connector protocols of Airbyte, Singer, and Kafka Connect, all of which
converged on the same pattern this spec picks.

## Problem statement

The system needs content from N heterogeneous sources, where N grows over time. Each source
has its own API, auth, pagination, rate limits, delta-detection mechanism, and document
shape — but everything *after* normalization is identical: submit to `IndexDocument`, track
sync position, retry on failure, propagate deletions, attach fact-context defaults.

Without a deliberate structure, each new connector re-implements the identical 80% (drift,
duplicated bugs, N different retry behaviors) or reaches into a sibling connector to reuse
its internals (the rule-7 red flag `spec-modules.md` exists to prevent). The design goal,
stated as a requirement:

> **Adding a new source must touch only: one new connector module, one config block, and one
> registration line at the composition root.** No changes to the runtime, to `indexing/`, or
> to any existing connector. This is "the extension test" — every design decision below is
> judged against it, and it is a normative acceptance criterion for the first implementation.

## Goals

- Pluggable: each source is its own module behind one shared, narrow interface.
- Swappable: a connector can be rewritten (new SDK, new API version) without any change
  outside its own module.
- Extensible: passing the extension test above, indefinitely — connector count is expected
  to grow well past the initial four.
- Incremental by default: after the first full sync, a connector fetches only what changed.
- Deletion-correct: content removed at the source stops being retrievable. This is a
  sensitivity/access concern, not just hygiene — a deleted confidential page must not
  remain searchable.
- Fact-context complete: every ingested document arrives with the per-container defaults
  `spec-fact-context.md` requires (scopes, trust tier, sensitivity, `asserted_at`
  derivation) — from the first shipped version, never retrofitted.
- Tenant-correct: every document and every row of connector state is bound to exactly one
  tenant, per `spec-tenancy.md`.

## Non-goals

- **Webhook/push ingestion.** ~~MVP is pull-based polling; push is listed post-MVP in
  `spec-indexing.md` and the SPI below is shaped so push can be added without breaking
  pull (a webhook handler becomes another producer of the same `SyncEvent`s).~~ **Resolved by
  `spec-webhook-connector.md` (decided):** a fifth connector-family module,
  `connectors/webhook/`, is the decided design — it produces the same `SyncEvent`s via a new
  kernel use case (`IngestPushEvent`) rather than implementing the `Connector` SPI, exactly as
  anticipated here. Still out of scope *for this spec*, which fixes the four pull connectors
  and the kernel machinery push now also depends on.
- **Dynamic plugin loading.** Connectors are compiled in and registered at the composition
  root — no runtime discovery, no plugin marketplace. The microkernel pattern here is about
  module boundaries, not hot-loadable binaries.
- **Content transformation beyond normalization.** Connectors map source shapes to
  `SourceDocument` and nothing more — no summarization, no chunking, no enrichment. Those
  belong to `indexing/` and `enrichment/`.
- **The caller-identity/auth system** for tenant resolution — same open dependency as
  everywhere else (`spec-tenancy.md`, Open questions). Connector *source* credentials are
  in scope (see Configuration); *caller* identity is not.
- **A scheduling infrastructure.** MVP scheduling is a simple interval loop owned by the
  runtime; a real scheduler (cron service, queue) is an adapter swap later.

## Pattern choice

Candidates considered, judged against the extension test and the architecture rules:

| Pattern | Verdict | Why |
|---|---|---|
| **Microkernel (plugin architecture)** — a shared runtime is the kernel; each connector is a plugin implementing one SPI the kernel defines | **Chosen** | The extension test *is* the microkernel promise: common machinery (scheduling, cursor persistence, retry, delivery to indexing) lives once in the kernel; plugins contain only source-specific logic. Industry convergence on exactly this shape for exactly this problem (Kafka Connect sources, Airbyte sources, Singer taps) is strong evidence it's the right fit, not novelty. |
| Strategy-per-source inside one `connectors` module | Rejected | A god-module that grows with every source — violates rule 6 ("new capability = new module first") and makes the extension test fail (every addition edits the shared module). |
| Independent pipeline per connector, no shared core | Rejected | Each connector re-implements retry/cursoring/delivery; N implementations of the hard, correctness-critical parts (at-least-once delivery, deletion sweeps). This is the drift `spec-modules.md`'s open decision worried about. |
| Shared abstract base class (template method) | Rejected | Inheritance across module boundaries — rule 8 red flag. Capability flags + kernel-provided services (composition) give the same reuse without the coupling. |
| Event bus between connectors and indexing | Rejected for MVP | Real decoupling benefit, but infrastructure the modular monolith doesn't need yet; the port boundary already provides the decoupling. If connectors are ever extracted to their own deployable, the runtime→indexing port call becomes the bus edge — a wiring change, per the extraction rules. |

**Resolution of `spec-modules.md`'s open decision** ("connectors/ shared scaffolding —
shared library vs. each reimplements"): shared scaffolding is a proper module,
`connectors/runtime/`, not a copy-paste library and not per-connector reimplementation. It
is the microkernel; it owns the SPI. This adds one module to `spec-modules.md`'s list — see
"Required amendments" at the end.

## Module structure

```
connectors/
  runtime/           the kernel — its own module
    domain/          Connector SPI (port), SourceDocument, SyncEvent, ConnectorDescriptor,
                     ContainerConfig, sync-state entities, retry/backoff policy
    app/             use cases: SyncContainer, RunDueSyncs, TriggerFullSync
    adapters/
      postgres/      connector_sync_state persistence (cursor, sync bookkeeping)
      scheduler/     interval-loop driver calling RunDueSyncs (MVP)
  confluence/        plugin — implements runtime's Connector SPI, owns the Confluence SDK/API
  slack/             plugin — same, for Slack
  github/            plugin — same, for GitHub (issues/PRs/discussions)
  code/              plugin — same, for code repositories (git)
```

Dependency directions (nothing points sideways into another module's internals):

```
connectors/confluence ─┐
connectors/slack      ─┤  implement   connectors/runtime's Connector SPI
connectors/github     ─┤  (registered at the composition root, never imported by runtime)
connectors/code       ─┘

connectors/runtime  ──calls──▶  indexing/app   (IndexDocument, DeleteDocument, ListDocumentRefs)
connectors/runtime  ──uses───▶  tenancy/       (TenantResolver — for its own sync-state storage)
```

Two deliberate inversions, both per the architecture rules:

1. **The SPI is owned by `connectors/runtime/domain`** — the consumer of connector behavior —
   and each connector *implements* it, exactly as adapters implement domain-owned ports
   (rule 3). The runtime never imports a concrete connector; the composition root passes it
   a registry (`source name → Connector`) at wiring time (rule 5).
2. **The runtime, not each connector, calls `indexing/app`.** `spec-modules.md` draws the
   arrow `connectors/* → indexing/app`; interposing the runtime preserves the intent (all
   content flows through `IndexDocument`, nothing writes indexing's tables) and strengthens
   it — a connector *cannot* bypass the use case even by accident, because delivering to
   indexing isn't its job. Connectors return normalized events; the runtime delivers them.
   `spec-modules.md`'s dependency graph should be amended to show this (see amendments).

## The Connector SPI

Owned by `connectors/runtime/domain`. Everything crossing it is plain data (rule 10) — the
request/response shapes below would survive JSON serialization over a network, which is what
keeps "extract connectors into their own deployable" (or "run a connector as a separate
process") a wiring change.

```typescript
interface Connector {
  readonly descriptor: ConnectorDescriptor
  // One page of changes for one container. The runtime loops until hasMore is false,
  // delivering events and persisting the returned cursor after each page.
  fetchChanges(req: FetchRequest): Promise<FetchResponse>
  // Full enumeration of everything currently in the container — used for first sync and
  // for periodic deletion sweeps (see "Deletion correctness"). Paginated the same way.
  fetchAll(req: FetchRequest): Promise<FetchResponse>
}

interface ConnectorDescriptor {
  source: string                       // 'confluence' | 'slack' | 'github' | 'code' | ...
  supportsIncremental: boolean         // false ⇒ every sync is a fetchAll sweep
  supportsDeletionEvents: boolean      // false ⇒ deletions detected only by sweep diffing
  containerNoun: string                // 'space' | 'channel' | 'repository' — for config/UX
}

interface FetchRequest {
  tenantId: string
  containerKey: string                 // which space/channel/repo, from config
  cursor: string | null                // opaque to the runtime; null = start from the beginning
  limit: number                        // max events per page — backpressure control
}

interface FetchResponse {
  events: SyncEvent[]
  cursor: string                       // position after this page; persisted by the runtime
  hasMore: boolean
}

type SyncEvent =
  | { type: 'upsert'; document: SourceDocument }
  | { type: 'delete'; sourceId: string }

interface SourceDocument {
  sourceId: string                     // stable per source document — upsert key in indexing
  sourceUrl: string | null
  title: string | null
  content: string                      // normalized text — see "Normalization contract"
  format: DocumentFormat               // drives indexing's chunking strategy selection
  assertedAt: string                   // ISO timestamp — per the connector's declared rule
  metadata: Record<string, unknown>    // source-specific extras; nothing load-bearing
}

type DocumentFormat = 'markdown' | 'plaintext' | 'html' | 'code' | 'thread'
```

Error contract: connectors throw a typed `ConnectorError` with `kind: 'auth' |
'rate_limited' | 'transient' | 'permanent'` and optional `retryAfterSeconds`. The runtime —
never the connector — decides what to do about each kind (backoff, reschedule, quarantine,
alert). A connector that catches-and-retries internally is duplicating kernel machinery;
don't.

### Semantics the runtime guarantees (and connectors may assume)

- **Paging loop:** `fetchChanges`/`fetchAll` is called repeatedly until `hasMore: false`.
  The cursor from page N is passed into page N+1. Between pages the runtime delivers the
  events to indexing and durably persists the cursor — **cursor first delivered-then-saved,
  so delivery is at-least-once**. `IndexDocument`'s `ON CONFLICT` upsert and `DeleteDocument`'s
  idempotence (deleting an absent document is a no-op) make redelivery harmless, which is the
  rule-12 requirement ("calls that mutate state through a port should be idempotent") applied
  end to end.
- **Serialization:** at most one sync runs per `(tenant, connector instance, container)` at a
  time — matches `spec-indexing.md`'s "serialize writes per source document" scalability note
  and means connectors never need internal locking.
- **Ordering:** events within a container are delivered in the order the connector emitted
  them. No cross-container ordering is guaranteed or needed.
- **Cursor opacity:** the cursor is connector-defined (a timestamp, an API delta token, a
  commit SHA) and the runtime treats it as an opaque string. Changing a connector's cursor
  encoding is internal to that connector — it must tolerate receiving `null` (re-sync from
  scratch) and should version its encoding if it ever changes shape.

## The runtime (kernel) responsibilities

`connectors/runtime/app` owns, once, for every connector:

1. **Scheduling — two independently-evaluated cadences.** `RunDueSyncs` drives:
   - **Per-container fetch**, evaluated per `(tenant, connector instance, container)`: a
     container whose `sync_interval` has elapsed gets an incremental `fetchChanges` sync (or a
     first-sync `fetchAll` when its cursor is `NULL`).
   - **Per-source deletion sweep**, evaluated per `(tenant, source)` — the sweep is a
     whole-source operation, not per container (see "Deletion correctness"), driven off a
     **source-level sweep cadence taken as the tightest (minimum) `sweep_interval` across that
     source's configured containers**, evaluated independently of the per-container fetch
     cadence.

   MVP driver is a plain interval loop in `adapters/scheduler/`; swapping in a real scheduler
   later is an adapter change.
2. **Cursor & sync-state persistence** — the one table this subsystem owns (below).
3. **Delivery to indexing.** Maps each `SyncEvent` to the corresponding `indexing/app` use
   case, treating every call as a remote call (rule 12): explicit error handling, retry with
   exponential backoff + jitter, never assuming in-process success.
4. **Fact-context default attachment.** Resolves the container's configured defaults
   (scopes, trust tier, sensitivity) and passes them with each `IndexDocument` call —
   `spec-indexing.md`'s "Population at ingest" contract. **Amended 2026-11-24
   (`docs/plans/plan-container-indexing-policy.md` Phase 2):** the runtime also passes the
   container's `containerKey` as `IndexDocumentInput.containerKey` (optional, additive):
   `SyncContainer`'s page delivery passes the container `key` it is syncing, and
   `DeliverPushEvents` passes the inbox row's `containerRef` (the `webhook_container.id` UUID
   string). `indexing/` matches it exactly against per-container indexing policy
   (`spec-indexing.md`, "Container indexing policy") and stamps it on `documents.container_key`.
   The `Connector` SPI is unchanged; connectors never see the key's policy. `assertedAt` comes from the
   connector (it needs source knowledge); the rest comes from config (it must *not* depend
   on connector code, per `spec-fact-context.md` axis 4: trust is "never LLM-assigned" and
   never code-assigned either — it's configuration).
5. **Retry/backoff/rate-limit handling**, keyed off the typed `ConnectorError` kinds. A
   `rate_limited` error reschedules the sync at `retryAfterSeconds`; `transient` retries
   with backoff; `auth` and `permanent` quarantine the container (skip + surface in sync
   state) rather than hot-looping — a failing container must never starve other containers
   or tenants. A perpetually-`transient` container is not retried forever: once its
   `consecutive_failures` reaches a configured ceiling (**default 10**) it is quarantined on
   the same terminal footing as `auth`/`permanent`, so a container that never recovers stops
   consuming schedule slots. This complements the immediate quarantine on `auth`/`permanent`.
   Any successful sync resets `consecutive_failures` to 0.
6. **Per-document failure isolation.** One document failing to index (oversized, malformed)
   is recorded in sync state and skipped; it must not abort the page or the container's
   sync. No document failure is silent — the sync-state row carries the last error and a
   failure count.
7. **Tenant gating.** Sync state is tenant-scoped, so the runtime's Postgres adapter runs
   `spec-tenancy.md`'s resolve-then-acquire sequence (`TenantResolver` → pool →
   `SET LOCAL app.tenant_id`). A useful property falls out for free: a `suspended` or
   `offboarding` tenant fails resolution, so its scheduled syncs stop without any
   connector-level check — exactly the "enforced once, at the port" behavior
   `spec-tenancy.md` decision 5 intends.
8. **Push ingestion (`spec-webhook-connector.md`, decided).** `IngestPushEvent(tenantId,
   containerRef, event)` is the push analogue of the paging loop above: it durably persists
   the already-mapped `SyncEvent` to a new kernel-owned table, `connector_push_inbox`, before
   returning — a `202` from `connectors/webhook/adapters/http` means this write has committed.
   A separate use case, `DeliverPushEvents`, drains the inbox on the same
   `adapters/scheduler/` interval-loop driver as `RunDueSyncs`, delivering to `indexing/app`
   with the identical retry/backoff (item 5) and per-document failure isolation (item 6) —
   serialized per `(tenant, container_ref)` rather than per `(tenant, instance, container)`,
   since a push container has no instance concept. `connector_sync_state` (item 2) is
   untouched by push: a webhook container never gets a row there, and `cursor`/
   `sync_interval`/`sweep_interval` semantics never apply to it — its health lives entirely in
   the inbox plus `connectors/webhook/`'s own `webhook_container` table. Fact-context defaults
   (item 4) are re-resolved from `webhook_container` at delivery time, not snapshotted into the
   inbox row, so a config fix reaches already-queued events.
   **Amended (2026-12-23, `spec-agent-notes.md`):** a sibling use case,
   `IngestSourcedPushEvent(tenantId, source, containerRef, event, options?: { scopes? })`, lets a
   second push producer (`agent-notes`) use the same inbox and drain without touching the
   frozen three-argument `IngestPushEvent`. The runtime honours `options.scopes` only for
   sources registered at the composition root with an allow-list predicate (checked at ingest
   and again at delivery; a failed delivery-time check parks the row and never falls back to
   container defaults), carried through a new nullable `scopes` column on `connector_push_inbox`
   (`0011_push_inbox_scopes.sql`, expand-only; every webhook row stays NULL). The drain gains an
   optional per-container row cap on `claimDue` (default 20, registered sourced containers only;
   webhook calls stay uncapped) and a per-row timeout around `documentIngest` for sourced rows.
   Delivered rows are already deleted at once; parked rows of source `agent-notes` are purged
   after 7 days by the existing scheduler tick (counter `push_inbox_parked_purged_total{source}`),
   and a `forget` also deletes any parked or pending upsert for that key. A narrow read port
   `PushInboxStatus` (`pendingCount(tenant)`, `statusOf(tenant, sourceId)`,
   `oldestPendingAgeSeconds(tenant)`) serves the notes module's caps and state reads.

### Sync-state schema (owned by `connectors/runtime/`, rule 11)

```sql
CREATE TABLE connector_sync_state (
  tenant_id            UUID NOT NULL,   -- +RLS, same pattern as spec-indexing.md's tables
  connector_instance   TEXT NOT NULL,   -- config-declared instance key
  container_key        TEXT NOT NULL,
  cursor               TEXT,            -- opaque, connector-defined; NULL = never synced
  last_incremental_at  TIMESTAMPTZ,
  last_sweep_at        TIMESTAMPTZ,
  last_error           TEXT,
  consecutive_failures INT NOT NULL DEFAULT 0,
  quarantined          BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, connector_instance, container_key)
);
```

`ALTER TABLE ... ENABLE/FORCE ROW LEVEL SECURITY` + the `tenant_isolation` policy, verbatim
per `spec-tenancy.md` decision 1. No other module reads or writes this table; connectors see
cursors only via `FetchRequest`/`FetchResponse`.

### App use cases and entry-point status

`connectors/runtime/app` originally exposed three use cases; `docs/specs/spec-connector-health.md`
(Decision 1/3, applied 2026-08-08 — see this spec's own Decision log #1) added three more, all
admin-triggered. Classifying every use case's entry-point status settles what an E2E is allowed to
drive (`rule-testing.md` rule 8):

- **`SyncContainer(tenantID, connectorInstance, containerKey, mode)`** — the internal work unit:
  runs one container's paging loop (`mode: 'incremental' | 'full'`), delivers events, persists
  the cursor. **Not** a public entry point; called only by the two below.
- **`RunDueSyncs()`** — the scheduler's autonomous tick: evaluates both cadences (above) and
  drives `SyncContainer` / the whole-source sweep for whatever is due. Its only caller is
  `adapters/scheduler/`.
- **`TriggerFullSync(tenantID, source, containerKey?)`** — the **ops/scheduler-triggered public
  entry point** for a full re-sync now instead of waiting for the interval: one container when
  `containerKey` is supplied, otherwise every container of `(tenant, source)`, followed by the
  whole-source sweep. It re-upserts through `IndexDocument` (it does **not** call `indexing/`'s
  `ReindexDocument`, which is operator/model-swap tooling). This is the public entry point the
  first-sync/ingest system E2E drives (a real instance config plus a `TriggerFullSync` call,
  equivalent to a scheduler tick); it reaches into no module's internals, satisfying
  `rule-testing.md` rule 8.
- **`ListConnectorHealth(tenantID)`** *(`spec-connector-health.md` Decision 1)* — reads every
  `connector_sync_state` row for the tenant via `SyncStateStore.listByTenant`, mapping each into a
  plain `ConnectorHealthSummary` DTO (status derived per that spec's Decision 5; `last_error`
  sanitized at the read boundary before it crosses the port). **Not** a public HTTP entry point
  itself — reached only via `accounts/app`'s `GetConnectorHealth` thin wrapper
  (`GET /api/accounts/connectors/health`, gated `read "ConnectorHealth"`, both roles).
- **`RetryConnectorSync(tenantID, connectorInstance, containerKey)`** *(`spec-connector-health.md`
  Decision 3)* — the admin-triggered analogue of `TriggerFullSync`, but asynchronous
  (acknowledges immediately, executes in the background) and idempotent per in-flight container
  (a duplicate request for a container already retrying is a safe no-op). Runs the exact same
  `SyncContainer` execution path — same `ConnectorError` handling, same `retry-policy.ts`
  backoff/quarantine logic — as a scheduled run; not a bypass. **Not** a public HTTP entry point
  itself — reached only via `accounts/app`'s `RetryAccountConnectorSync` wrapper
  (`POST /api/accounts/connectors/{instance}/{container}/retry`, gated `manage "ConnectorHealth"`,
  admin-only, rate-limited).
- **`ClearConnectorQuarantine(tenantID, connectorInstance, containerKey)`** *(`spec-connector-
  health.md` Decision 3)* — a synchronous, idempotent reset of exactly `quarantined`,
  `consecutive_failures`, and `consecutive_error_runs` (leaving `cursor` and
  `consecutive_reschedules` untouched); a no-op if the container isn't currently quarantined.
  **Not** a public HTTP entry point itself — reached only via `accounts/app`'s
  `ClearAccountConnectorQuarantine` wrapper
  (`POST /api/accounts/connectors/{instance}/{container}/clear-quarantine`, gated `manage
  "ConnectorHealth"`, admin-only).

## Deletion correctness

Two mechanisms, because sources vary (that's what `supportsDeletionEvents` declares):

1. **Delta deletions:** connectors whose source reports removals (git: a file deleted in a
   commit; Confluence: trashed-page status) emit `{ type: 'delete', sourceId }` from
   `fetchChanges`. The runtime calls `indexing/app.DeleteDocument(tenantId, source,
   sourceId)`, which triggers the real cascade `spec-indexing.md` describes for
   connector-driven removal.
2. **Whole-source sweep diffing (the backstop for everything else):** the deletion sweep is a
   **whole-source operation, not per container**. On the source-level sweep cadence the runtime
   runs a single sweep per `(tenant, source)`: it calls `fetchAll` for **every configured
   container across every instance** of that source, **unions** their live `sourceId` sets into
   one whole-source live set, asks indexing for the currently-indexed set via
   `ListDocumentRefs(tenantId, source)` (a narrow read use case — see amendments), and issues
   `DeleteDocument` for the difference. The sweep also heals any missed upserts, since
   `fetchAll` events flow through the normal upsert path. This whole-source scope is required
   because `ListDocumentRefs(tenantId, source)` returns every indexed ref for `(tenant, source)`
   spanning all containers and instances, while `fetchAll` enumerates one container — diffing a
   single container's live set against the whole-source indexed set would delete other
   containers' documents (a `confluence` page id encodes no space, so a per-container sweep
   would delete other spaces' pages).

Two correctness properties the sweep must enforce, not assume:

- **Instance-scoped effective document identity (multi-instance collision guard).** A
  `SourceDocument`'s effective identity is qualified by its `connector_instance`: the `sourceID`
  the runtime delivers to `indexing/` is `{connector_instance}:{sourceId}` (or an equivalent
  instance-qualification). This keeps document identity, the sweep-diff live set, and indexing's
  `(tenant, source, source_id)` upsert key collision-free when one source has multiple instances
  (two Confluence sites, two Slack workspaces) — a bare page id is unique only within one site,
  so two instances could otherwise emit the same `sourceId` for different documents and collide
  in both the union sweep and the upsert key. The connector still emits a **bare** `sourceId`;
  the qualification is the runtime's key composition, invisible to `indexing/`. `sourceId`
  remains opaque and the frozen SPI signatures and `listDocumentRefs` are unchanged (`source_id`
  stays an opaque `TEXT`). The union live set and the `ListDocumentRefs` set are both keyed on
  these instance-qualified ids.
- **Incomplete-live-set skip guard.** The sweep may issue deletes only if it holds a *complete*
  live enumeration for the whole `(tenant, source)` set — i.e. **every** contributing container
  across **every** instance completed its `fetchAll` cleanly. If **any** contributing container
  is quarantined or its `fetchAll` errors, the whole-source **delete phase is skipped** that
  cycle (healing upserts from the containers that did enumerate may still proceed) — otherwise
  the sweep would delete documents it merely failed to enumerate. The guard is over the union,
  not per container: one unreachable container suppresses deletes for the entire source.

The per-container backfill budget (`backfill_max_pages_per_hour`) stays per
`(tenant, instance, container)` and is **not** aggregated across the source-level sweep: each
contributing container's `fetchAll` draws on its own budget, so a source with many containers is
paced container-by-container rather than bursting its entire live enumeration at once.

Every connector gets sweep diffing for free from the kernel; `supportsDeletionEvents`
merely shortens the staleness window between sweeps. `sweep_interval` stays per-container config
(defaulting to daily), but the sweep runs on a **source-level cadence taken as the tightest
(minimum) `sweep_interval` across the source's containers**, evaluated independently of the
per-container fetch cadence — so deletion staleness is bounded at source granularity, and that
bound should be stated in each tenant-facing description of the system's behavior.

## Configuration

Per architecture rule 13, each connector instance is configured under its own namespace at
the composition root — credentials, containers, and fact-context defaults together, so a
connector's config lifts wholesale if it's ever extracted. An **instance** binds one
connector type to one tenant with one credential set; a tenant with two Slack workspaces
runs two instances.

**Amended (2026-12-17, `spec-projects.md` "Phasing" Phase 1):** the runtime no longer holds a
boot-time instance array. Configuration reaches it through a `ConnectorInstanceSource` port
(`connectors/runtime/domain`, `list(): Promise<readonly ConnectorInstanceConfig[]>`), read once per
use-case call by `SyncContainer`, `RunDueSyncs`, `TriggerFullSync`, `RetryConnectorSync` and the
whole-source sweep. **Env remains a source**: `StaticConnectorInstanceSource` wraps the env-derived
list unchanged, so today's behavior is identical. A failing `list()` keeps the last good list
(architecture rule 12), counted by `connectors_runtime_instance_source_errors_total`; before any
success the runtime runs on the env instances only (never an empty list). `connectors/code` likewise
resolves containers per call through a `CodeContainerResolver` port; its static implementation keeps
the duplicate-`(tenant, containerKey)` startup throw. The `Connector` SPI is unchanged.

**Write-time fence (2026-12-18, spec-projects D11).** `SyncContainer` re-resolves its container at the start of each page and
every 50 events after that (a cached read; a per-document read would scale with the project count). If the container
is gone or now belongs to another tenant, the run aborts with `ContainerRemovedMidRunError`: nothing further is
written and no sync state is persisted. `RunDueSyncs` logs it at info and does not count it as a failure streak. Reads still follow rule 12, so an
instance-source outage with a last-good list keeps syncing.

**Amended (2026-12-18, `spec-projects.md` "Phasing" Phase 2) — local repos named by admins.** Once an
admin can name a repo (Projects UI), `connectors/code` runs git on repositories the app did not create:
(1) *Git hardening (S2):* every real `git` call carries `-c core.fsmonitor=false -c core.hooksPath=/dev/null
-c core.pager=cat -c core.gitProxy= -c protocol.allow=never` (command line outranks a repo's own config) and
`GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0`; operator global/system config is left alone (it may carry
`safe.directory`). (2) *Ref injection (S10):* `GitCli.resolveRef` refuses a ref beginning with `-`, and the
projects/ descriptor validates branches (`git check-ref-format --branch` rules plus the leading-dash rule) and
only accepts a branch the repo has. (3) *Discovery:* `CodeGitRepoDiscovery` lists/inspects repos for the
wizard (depth, count and time capped, never follows symlinks); it structurally satisfies `projects/`'s
`GitRepoDiscovery` port. (4) *Operator config:* `CONNECTORS_CODE_ROOTS` (JSON `{"<tenantId>": ["/abs/root"]}`,
`apps/server/src/config/code-roots.config.ts`) lists the roots a tenant may add local repos under; a tenant
without an entry cannot, and roots identical or nested across different tenants fail boot (S3).

**Amended (2026-12-21, `plan-projects-phase8.md`) — per-call credential resolver.** As Phase 1 did for `CodeConnector`,
`ConfluenceConnector`, `SlackConnector` and `GitHubConnector` accept either the env array (unchanged, byte-compatible) or a
resolver `(tenantId, containerKey) -> credential | null`, so a project-built instance reads its sealed secret per call and the
connector holds no credential map. A null answer is a permanent per-container error, never a fallback to another credential. The
Confluence resolver result also carries `restricted`: such an instance must use the connector's separately configured guarded fetch
and fails permanently without one. `GitHubConnector` validates the container key as `owner/repo` at its edge for both forms. The
frozen `FetchRequest` is unchanged. Default off behind `PROJECTS_CREDENTIALED_SOURCES_ENABLED`; not verified against live services.

**Amended (2026-12-18, `spec-projects.md` "Phasing" Phase 3) — DB-backed instances.** With `PROJECTS_ENABLED=true`
the runtime's `ConnectorInstanceSource` is a composite of the env source and a `projects/` adapter. Each active
project source becomes a `ConnectorInstanceConfig` keyed `project-<projectId>-<source>` (one instance per project and
source type, one container per source, default schedule 15 min / 24 h / 60 pages per hour, per-container scopes, trust
tier and sensitivity from the source). The adapter caches for `PROJECTS_INSTANCE_CACHE_TTL_MS` (default 30 s) and is
invalidated in-process on project writes; other replicas converge by TTL. **Env wins** on a
`(tenant, source, containerKey)` collision, including a container of a disabled env source (its connector still
resolves it); a shadowed project source is logged once and reported with status `shadowed`. A failing project read
serves the last cached read (counted by `projects_instance_source_refresh_failures_total`), and before any success the
runtime runs on env instances only. `CodeConnector` resolves containers through a composite `CodeContainerResolver`
(env first, then project sources), so a repo added in the UI is fetchable on the next tick; the stored repo path is
revalidated against the tenant's current `CONNECTORS_CODE_ROOTS` on every resolve (TOCTOU, S1). With the flag off
the runtime receives the env source and env resolver unchanged. The SPI is unchanged.

**Amended (2026-12-18, `spec-projects.md` "Phasing" Phase 6) — forgetting a deleted container.** `SyncStateStore` gains
`delete(tenantId, connectorInstance, containerKey)` (idempotent; tenant-scoped; one row), and a new narrow use case
`ForgetContainerSyncState` wraps it, so a deleted project source does not linger as a stale or failing row in
`ListConnectorHealth`. The composition root hands it to `projects/` as its `SyncStateForgetter` port.

```yaml
connectors:
  instances:
    - key: acme-confluence            # instance key — appears in sync state
      source: confluence
      tenant: acme                    # tenancy.tenant.key
      auth:
        base_url: https://acme.atlassian.net/wiki
        api_token_ref: env:ACME_CONFLUENCE_TOKEN     # reference, never a literal secret
      defaults:                       # instance-wide fallbacks
        sync_interval: 15m
        sweep_interval: 24h
        trust_tier: 2
        sensitivity: internal
        backfill_max_pages_per_hour: 60   # politeness budget for fetchAll backfill/sweeps
      containers:
        - key: ARCH                   # a Confluence space
          scopes: [global]
          trust_tier: 1               # official architecture space — per-container override
        - key: PRICING
          scopes: ["project:pricing"]
```

Required per container (directly implementing `spec-fact-context.md`'s config surface and
`spec-indexing.md`'s "every connector spec must declare" clause): `scopes`, `trust_tier`,
`sensitivity` — with instance-level defaults and per-container overrides. `asserted_at`
derivation is fixed per connector *type* (table below), not configurable — it's a property
of what the source's timestamps mean, not a preference. `backfill_max_pages_per_hour`
(default `60`, see "Open decisions") is instance-level with per-container override, same
pattern. `slack/` instances additionally accept `digest_granularity: day | hour | week`
(default `day`, per-container overridable) — omitted from the example above since it's
meaningless for non-Slack sources.

**Amended (2026-09-05, `docs/plans/plan-improve-code-indexing.md`):** `code/` containers
additionally accept `include?: string[]` and `exclude?: string[]` — glob pattern arrays
evaluated against each candidate file's repository-relative path, closing
`packages/connectors/code/src/domain/data-file-filter.ts`'s own documented gap ("no
include/exclude/path-filtering knob"). Both fields are optional and per-container only (no
instance-level default, unlike `scopes`/`trust_tier`/`sensitivity`); omitted means no
filtering, byte-for-byte today's behavior. Semantics when present: a path is skipped
(never fetched into the pipeline, not fetched-then-discarded) if `include` is non-empty and
the path matches none of its patterns, or if `exclude` is non-empty and the path matches any
of its patterns — `exclude` wins over `include` for a path matching both. This mechanism is
generic and opt-in: it ships with no hardcoded default exclude list, so an already-deployed
`code/` instance with neither field set keeps indexing every file it does today. An operator
who wants to stop common non-source trees from being indexed adds them explicitly, e.g.:

```yaml
containers:
  - key: acme/monorepo
    scopes: [global]
    exclude:
      - "vendor/**"
      - "node_modules/**"
      - "dist/**"
      - "build/**"
      - ".git/**"
```

**Amended (2026-10-16):** the "no hardcoded default exclude list" statement above is superseded.
`code/` containers now apply a built-in never-index list (`domain/default-exclude.ts`: build
output (`dist`, `target`, `.next`, ...), package-manager dirs (`node_modules`, `.venv`, `Pods`), binaries, lockfiles, generated code; generic dirs such as `build`, `out`, `bin`, `vendor` are deliberately not excluded) before `include`/`exclude`; set `default_excludes: false` per container to opt out.
Credential files (`.env`, `*.pem`, `id_rsa*`, `*.tfstate`, ...) are excluded unconditionally, even with
`default_excludes: false`.
Blobs containing a NUL byte are skipped as `binary`, and blobs exceeding git's read buffer
as `too_large`, rather than failing the page.
Incremental syncs only visit changed paths, so documents indexed before an exclude applied (e.g. a
previously indexed `.env`) are removed by the next periodic sweep or a manual full re-sync, not
immediately.

Fields are meaningless for non-`code` sources and are omitted from other connectors' config
surface, same convention as `slack/`'s `digest_granularity` above. Patterns are validated at
composition-root startup (an invalid glob is a config error → fail fast at boot, same
convention as a missing `scopes`/`root_page_id`), not deferred to first sync.

Config is validated at composition-root startup (unknown source name, missing required
defaults, a container without scopes → fail fast at boot, not at first sync).

## The four v1 connectors

Each is its own module; the table fixes the per-source decisions this spec owes
`spec-indexing.md` (container concept, delta mechanism, `asserted_at` derivation, chunking
input) and `spec-fact-context.md` (type-level trust default). Deeper per-source detail
(API endpoints, pagination specifics) is implementation, not spec.

| | `confluence/` | `slack/` | `github/` | `code/` |
|---|---|---|---|---|
| Container | space | channel | repository | repository+branch |
| Document | page (current version) | thread (root + replies); unthreaded messages roll up into per-day digest documents | issue / PR / discussion, incl. comments | source file at branch head |
| `sourceId` | page id | `channel:thread_ts` (digests: `channel:date`) | `repo#type/number` | `repo:branch:path` |
| Delta mechanism | CQL `lastModified >= cursor`; cursor = high-water timestamp | `conversations.history` `oldest=cursor`; cursor = last seen `ts` | `updated_since` filters; cursor = high-water timestamp | `git diff cursor..HEAD`; cursor = commit SHA |
| Deletion events | partial (trashed status) → sweep backstop | no → sweep backstop | no → sweep backstop | **yes** — deletions are first-class in a git diff |
| `asserted_at` | page version created-at | message/thread `ts` | item's `updated_at` | last commit touching the file (author date) |
| `format` | `html` (storage format → normalized) | `thread` | `markdown` | `code` (language in metadata) |
| Trust default | 2 (standard) | 3 (informal) | 2 (standard) | 2 (standard) |
| Incremental | yes | yes | yes | yes |

All trust defaults are overridable per container in config (an official architecture space
→ 1; a well-maintained decisions channel → 2), per `spec-fact-context.md` axis 4.
Sensitivity defaults to `internal` everywhere; a container holding public docs or
confidential material overrides it in config — safe by construction, never inferred.

**Amended (2026-09-07, `spec-code-ast-analysis.md`):** no change to this row — `metadata.language`
is already populated by the `code/` connector today (`map-file.ts`'s `inferLanguage`); see
`spec-indexing.md`'s "Chunking" and "Layer 4" sections for how indexing now *consumes* that
existing field (AST-based chunking, static entity/relationship extraction).

**Confluence container-selection mode** (`spec-manage-confluence-index.md`, applied): a
Confluence container carries an additional `mode: 'space' | 'page_subtree'` field (default
`'space'`, so every existing config behaves byte-for-byte identically). A `'page_subtree'`
container additionally requires `root_page_id` (fail-fast at composition-root startup if
absent, same "config error" convention as a missing `scopes`). `containerKey` continues to
mean "a Confluence space" for `'space'` mode; for `'page_subtree'` mode it is simply an
opaque per-container identifier, and the container's actual scope is the subtree rooted at
`root_page_id`. This is a `buildCql` branch, not a new `Connector` SPI field — `FetchRequest`
still only ever carries a plain `containerKey: string` (rule 10); the mode/root-page
association lives entirely inside `connectors/confluence`'s own instance config, resolved by
`containerKey` at fetch time. The CQL query itself: `(ancestor = "<root_page_id>" or id =
"<root_page_id>") and type = "page" and status in (...)`, evaluated fresh on every sync (so a
page added under the root appears on the next incremental sync with no config change), with
`root_page_id` passed through the same CQL-literal escaping the `space` branch already applies
to `containerKey`.

### Normalization contract

`SourceDocument.content` is clean text in the declared `format`: Confluence storage-format
HTML stripped of macros/layout noise (or converted to Markdown — the connector's choice,
declared via `format`); Slack threads rendered as a speaker-attributed transcript; code
files passed through verbatim. The `format` field is the handshake with `indexing/`'s
`Chunker` (chunking strategy is selected per format, honoring `spec-indexing.md`'s
constraint that every chunk fits the embedding window) — adding a new format value is a
coordinated change with indexing's chunker and should be rare; the five values above cover
the v1 sources.

## Testing plan

Per `docs/rules/rule-testing.md`, the pyramid applies per module:

- **Unit (majority).**
  - Runtime: cursor advance/persistence ordering (cursor never saved before its page is
    delivered), retry/backoff policy per `ConnectorError` kind, quarantine transitions,
    sweep diffing (live set vs indexed set → correct delete calls), config validation,
    fact-context default resolution (instance default vs container override) — all against
    a faked `Connector`, faked `indexing/app` ports, faked `TenantResolver`.
  - Each connector: fixture-driven mapping tests — recorded source API payloads in, expected
    `SourceDocument`s/`SyncEvent`s out. This is where per-source logic lives, so this is
    where its tests live: pagination edges, deletion detection, `asserted_at` derivation,
    normalization (macro stripping, thread transcript assembly).
- **Integration (few, one per adapter).**
  - Runtime's Postgres adapter against a real Postgres: sync-state upserts, and the
    RLS-actually-blocks-cross-tenant-reads case `spec-tenancy.md` requires of every
    tenant-owning module.
  - Per connector, one contract test against its real source API. Live external SaaS in
    every CI run isn't tenable, so mirror `spec-indexing.md`'s Bedrock/Vertex precedent:
    a recorded-response contract test runs routinely (catches request/response-shape
    regressions); the live version runs gated (nightly/pre-release) against a sandbox
    space/channel/repo. The `code/` connector is the exception — a real local git repo is
    cheap, so its integration test always runs real.
- **E2E (fewest).** No new E2E: `spec-modules.md` already specifies the one that covers this
  subsystem (ingest via a connector → retrieve via an MCP tool call), and duplicating it
  per connector would be a pyramid violation.

## Required amendments to other specs — APPLIED

1. **`spec-modules.md`** — added `connectors/runtime/` to the module list (the shared kernel;
   owns the Connector SPI and `connector_sync_state`); amended the dependency graph:
   `connectors/<source> → connectors/runtime → indexing/app`, plus
   `connectors/runtime → tenancy/`. The "connectors/ shared scaffolding" open decision is
   marked resolved (shared scaffolding is a module, decided here). The data-ownership section
   now names `connectors/runtime` as owner of `connector_sync_state` (supersedes the earlier
   phrasing "any per-connector state is connector-local" — state is runtime-owned on
   connectors' behalf; connectors themselves stay stateless).
2. **`spec-indexing.md`** — `indexing/app` gains two use cases this spec calls:
   `DeleteDocument(tenantID, source, sourceID)` (already implied by "connector-driven
   removal" in the cleanup section; now explicit, and idempotent — deleting an absent
   document is a no-op) and `ListDocumentRefs(tenantID, source) → {sourceID}[]` (narrow
   read use case for sweep diffing — a purpose-built port per rule 14, not a widening of
   the search read port). `IndexDocument`'s input is confirmed to carry the per-container
   context defaults DTO (scopes, trust_tier, sensitivity) alongside the document payload.
3. **`spec-tenancy.md`** — the "potentially future `connectors/*`" hedge in decision 3 is now
   concrete: `connectors/runtime/` is named as a tenant-data-owning module depending on
   `TenantResolver`, alongside `indexing/` and `wiki/`.

## Open decisions

- ~~**Language/runtime**~~ **Resolved:** TypeScript, one package per module, in a single
  pnpm-workspace monorepo — a cross-cutting decision made once for the whole system (alongside
  the separate cross-cutting identity/auth decision that produced `spec-identity.md`) and
  applied here directly. This resolves the open item inherited from
  `spec-indexing.md`'s "Embedding runtime/language" question for this spec; `spec-indexing.md`
  itself carries the equivalent amendment separately. Local embeddings are
  `@xenova/transformers` (384-dim), run in-process by whichever module needs them —
  `connectors/*` never embeds directly, only `indexing/` does, so this mainly fixes what each
  connector module and the runtime are *written in*, not a new dependency for connectors
  themselves. The Connector SPI (see above) was already deliberately designed SDK- and
  language-agnostic — plain data in, plain data out, no language-specific types cross it — so
  this decision doesn't touch the SPI shape at all, only which concrete SDK each plugin module
  uses internally: `confluence/` and `github/` against their official TS/JS clients (or a
  typed REST wrapper), `slack/` against `@slack/web-api`, `code/` against `isomorphic-git` or a
  `simple-git` wrapper over the system git binary. Each of those is an internal implementation
  detail of its own module per rule 14 (no deep imports) — swapping one SDK for another later
  is invisible outside that module.
- ~~**Slack digest granularity**~~ **Resolved:** per-day digest documents for unthreaded
  messages ships as the v1 default (already the table's call above — this closes it out
  rather than leaving it a live fork). Concretely: `slack/`'s per-instance `defaults` gains a
  `digest_granularity: day | hour | week` field (default `day`), overridable per container the
  same way `trust_tier`/`sensitivity` already are. The `sourceId` scheme (`channel:date` today,
  becoming `channel:date` / `channel:date-hour` / `channel:date-week` as granularity varies)
  was deliberately chosen to make this a config-only change per container — no redesign, no
  migration of the SPI or the runtime, only a reindex of the affected channel's digests when an
  operator flips the knob. **Revisit with real corpus noise data** once v1 channels are
  indexed: a channel with sustained high volume is the signal to override to `hour`, not a
  guess made before ingestion exists.
- ~~**Backfill throttling**~~ **Resolved:** ship a concrete default politeness budget rather
  than leaving it connector-implementation tuning with no shipped number. Default:
  **60 pages/hour per `(tenant, connector instance, container)`**, i.e. the same key
  `connector_sync_state` is keyed on — conservative enough to stay under typical SaaS API tier
  ceilings (Slack's `conversations.history` and Confluence Cloud's CQL search are the tightest
  of the four v1 sources) without a source-specific table nobody can validate before real
  traffic exists. Mechanism: a new instance-level config field,
  `defaults.backfill_max_pages_per_hour` (shown in the config example below), consumed by the
  runtime's scheduler alongside the existing `limit` field (page size) and `rate_limited`
  `ConnectorError` handling (reactive backoff) — the budget is the *proactive* half of the same
  throttle, the error handling is the *reactive* half. Only `fetchAll` backfill/sweep traffic is
  throttled this way; steady-state `fetchChanges` incremental syncs are far lower volume and
  already bounded by `sync_interval`. Overridable per instance and per container, same pattern
  as every other default in "Configuration." **Tuning, not a fork:** the number is a starting
  point to revisit per source once real rate-limit headroom is observed in production, not a
  design decision that blocks implementation.
- ~~**Webhook ingestion design**~~ **Resolved and decided (`spec-webhook-connector.md`,
  2026-08-03):** what this bullet anticipated as a deferred shape is now a built-out fifth
  connector-family module, `connectors/webhook/`, with its own generic HTTP receiver
  (`connectors/webhook/adapters/http`, keyed by an `identity/`-resolved `webhook_token`
  credential rather than a source-specific adapter) and a source-generic kernel extension —
  `IngestPushEvent`/`DeliverPushEvents` plus `connector_push_inbox` (see "The runtime (kernel)
  responsibilities," item 8) — rather than the source-specific
  `connectors/<source>/adapters/webhook/` variant this bullet also considered. Polling is
  retained permanently as the consistency backstop, exactly as anticipated; the durable inbox
  is the one addition beyond what this bullet foresaw, closing a gap the earlier draft left
  open (an acked-but-undelivered event had nowhere durable to live). As predicted, nothing in
  the `Connector` SPI, the runtime's scheduling, or `connector_sync_state` changed to add it.

## The extension test, restated as acceptance criteria

Adding connector N+1 (e.g. Notion, Jira, Google Drive) is done when:

1. A new module `connectors/<source>/` exists, implementing `Connector`, with fixture-driven
   unit tests and one (recorded + gated-live) contract test.
2. Its config block exists under `connectors.instances`, declaring auth refs, containers,
   and fact-context defaults.
3. One registration line is added at the composition root.
4. `git diff` shows **zero changes** to `connectors/runtime/`, `indexing/`, or any other
   connector module. If it doesn't, the SPI is missing something — fix the SPI (a
   deliberate, versioned contract change), don't special-case the kernel.

## Decision log

This spec had no running decision log before this entry — the design questions above were all
resolved inline (see "Pattern choice" and "Open decisions"). The first entry is an incoming
amendment from another spec, recorded here per this repo's established convention
(`spec-webhook-connector.md`/`spec-accounts.md`) for marking amendments applied in the target
document itself:

**Amended by `spec-connector-health.md` (decided, applied 2026-08-08):**

| # | Question | Decision |
|---|---|---|
| 1 | Does `connectors/runtime/app` gain any use cases beyond the original three (`SyncContainer`/`RunDueSyncs`/`TriggerFullSync`)? | Yes — three new admin-triggered use cases: `ListConnectorHealth(tenantID)` (Decision 1, admin-visibility read over `connector_sync_state`, `last_error` sanitized at the read boundary), `RetryConnectorSync(tenantID, connectorInstance, containerKey)` (Decision 3, asynchronous manual retry via the same execution path as a scheduled sync), and `ClearConnectorQuarantine(tenantID, connectorInstance, containerKey)` (Decision 3, synchronous idempotent reset of `quarantined`/`consecutive_failures`/`consecutive_error_runs`). All three are reached only through `accounts/app`'s thin management-plane wrappers — see "App use cases and entry-point status" (updated) for the full detail this spec doesn't restate |

**Amended by `spec-manage-confluence-index.md` (decided, applied 2026-08-27):**

| # | Question | Decision |
|---|---|---|
| 1 | Does the Confluence connector gain a second container-selection mode, and does it touch the `Connector` SPI? | Yes to the first, no to the second. A Confluence container gains `mode: 'space' \| 'page_subtree'` (default `'space'`) plus, for `'page_subtree'`, a required `root_page_id` — see "The four v1 connectors" (updated) for the field shapes and CQL branch. The `Connector` SPI's `FetchRequest.containerKey` is unchanged; the mode/root-page association is resolved entirely inside `connectors/confluence`'s own instance config by `containerKey` at fetch time, preserving this spec's "the SPI is language/source-agnostic, plain data only" design and the extension test's "zero changes to `connectors/runtime/`" acceptance criterion. |
| 2 | Does per-document sync-outcome tracking (`connector_document_status`, keyed `(tenant_id, source, source_id)`) apply to all four v1 connectors or just Confluence? | Confluence only, for now. The write is gated `if (config.source === "confluence")` at `sync-container.ts`'s existing per-document delivery loop (the same loop all four sources share) — the other three sources' Out of Scope status from `spec-manage-confluence-index.md` is preserved; generalizing this tracking to Slack/GitHub/Code is reserved for a future spec, not silently shipped as a side effect of where the extension point happens to live. |

**Amended (2026-12-18, `spec-projects.md` "Phasing" Phase 7C) — GitHub repos through a mirror.** `connectors/code` gains
a `RepoMirror` port (`domain/repo-mirror.ts`: `ensureUpToDate(request) -> { path, fetchedAt, stale, staleReason? }` and
`remove(tenantId, mirrorId)`), implemented by `GitRepoMirror`; the `CodeContainerResolver` calls it before each sync, so
the `Connector` SPI stays unchanged and the connector reads a plain local path. (1) *Shape and location:* a bare,
single-branch clone at `<PROJECTS_MIRROR_ROOT>/<tenantId>/<sourceId>.git`, in a server-owned volume outside
`CONNECTORS_CODE_ROOTS`; the path is built from validated ids only. (2) *Origin:* `https://github.com/<owner>/<repo>`
built from validated parts; no redirects, submodules or LFS; the S2 git hardening above applies. (3) *Credential:* the
token reaches the single git child through `GIT_CONFIG_COUNT/KEY/VALUE` as `http.https://github.com/.extraheader`, with
`GIT_TERMINAL_PROMPT=0`; it is never in the URL, argv, `.git/config` or any log or error. (4) *Failure:* a failed fetch
keeps the last good copy and the source status shows its age; a refusal of access (`auth`) fails that source with a
plain reason rather than serving old content as current. (5) *Limits:* per-repo size cap, per-tenant quota, clone
timeout, bounded concurrency and a minimum interval between fetches (`PROJECTS_MIRROR_*`). Removing a source deletes its
mirror. Counters: `projects_mirror_fetch_total{outcome}`, gauge `projects_mirror_bytes{tenant}`. Tested with real git
against a local `git http-backend` standing in for github.com; real GitHub is unverified (`spec-projects.md`).

**Amended (2026-12-23, `spec-agent-notes.md` D1/D3/D7, `docs/plans/plan-agent-notes.md` Phase 0).**
`connectors/runtime` gains, additively (nothing here is built yet): (1) the `IngestSourcedPushEvent`
sibling use case and the per-source scopes allow-list registry (see "The runtime (kernel)
responsibilities" item 8); (2) a nullable `scopes` column on `connector_push_inbox` carried into
`DeliverPushEvents`, with the allow-list re-checked at delivery; (3) an optional row-limit argument
to `claimDue` (the drain cap) used only for registered sourced containers, so webhook ordering,
backoff and parking are unchanged; (4) a parked-row purge for source `agent-notes` (7 days) on the
existing scheduler tick; (5) the `PushInboxStatus` read port. `connector_sync_state` is untouched.
The `Connector` SPI is unchanged. The `source` column's closed telemetry set is widened with
`agent-notes`.
