// Sync-state value object + the `SyncStateStore` port (docs/plans/plan-phase-3.md
// "Sync-state persistence"; schema in that plan and spec-connectors.md's
// "Sync-state schema", reproduced verbatim as `connector_sync_state`). Owned
// by `connectors/runtime/domain` per architecture rule 3 — a later
// adapters/postgres/ stage implements this port against the real table; this
// slice declares the port only, no Postgres.
//
// JUDGMENT CALL (documented per this stage's brief, since a later app-layer
// stage builds directly against this shape): the port is deliberately
// MINIMAL — `get`/`upsert` per `(tenant, connector_instance, container_key)`
// row, plus one bulk-read convenience (`listByInstance`). It does NOT expose
// a "list containers due for sync" query, because "due-ness" is not
// something the store can answer on its own: it needs `sync_interval`/
// `sweep_interval`, which live in per-instance/per-container CONFIG
// (composition-root, `connectors.instances[].defaults`/`.containers[]`), not
// in this table. `connector_sync_state` doesn't even know which containers
// are *configured* — only which ones have EVER synced (a freshly-configured
// container has no row at all until its first sync). Baking a "due" query
// into the store would force it to depend on config shapes it has no
// business knowing, and would smuggle a second copy of the cadence rule past
// the one true owner: `RunDueSyncs` (a later `connectors/runtime/app` use
// case), which already has both the config AND (via this port) the observed
// sync-state, and applies the pure due-ness check itself. `listByInstance`
// is what that use case (and the whole-source sweep, which needs to inspect
// `lastSweepAt` across every container of every instance of a source) uses
// to avoid N individual `get` calls per configured instance.

/**
 * The full persisted shape of one `(tenant_id, connector_instance,
 * container_key)` row, as read back from storage. `updatedAt` is
 * database-stamped (the adapter sets it, mirroring `DEFAULT now()` /
 * `ON CONFLICT ... SET updated_at = now()`) — callers never construct it, so
 * it is absent from `SyncStateWrite` below.
 */
export interface SyncState {
  readonly tenantId: string;
  /** Config-declared instance key (e.g. `acme-confluence`). */
  readonly connectorInstance: string;
  readonly containerKey: string;
  /** Opaque, connector-defined. `null` = this container has never
   *  completed a sync (first sync will be a `fetchAll` with `cursor: null`). */
  readonly cursor: string | null;
  /** ISO-8601, or `null` if no incremental sync has ever completed. */
  readonly lastIncrementalAt: string | null;
  /** ISO-8601, or `null` if this container has never contributed to a
   *  whole-source sweep. */
  readonly lastSweepAt: string | null;
  readonly lastError: string | null;
  readonly consecutiveFailures: number;
  /** Backoff-DELAY escalation counter — DISTINCT from `consecutiveFailures`
   *  above. `retry-policy.ts`'s `decideOutcomeForError` increments this on
   *  every outcome whose delay comes from OUR exponential-backoff formula
   *  (`'retry'`, or a hint-less `'reschedule'`) so
   *  `computeNextAttemptDelayMs`'s exponential-backoff-fallback branch can
   *  escalate the delay even for a hint-less `rate_limited` reschedule,
   *  which deliberately never moves `consecutiveFailures` (that field is
   *  reserved for the quarantine-ceiling signal — see
   *  `decideOutcomeForError`'s "JUDGMENT CALL" doc comment). A HINTED
   *  `rate_limited` reschedule leaves it unchanged — honoring an explicit
   *  `Retry-After` must not inflate the exponent applied to a later
   *  hint-less failure (see `RetryOutcome.consecutiveReschedules`).
   *  Reset to `0` by `decideOutcomeForSuccess` alongside `consecutiveFailures`. */
  readonly consecutiveReschedules: number;
  /** Chronic-quarantine escalation counter — DISTINCT from both
   *  `consecutiveFailures` and `consecutiveReschedules` above, and
   *  deliberately NOT reset by a run's partial progress. Counts consecutive
   *  runs that did NOT end in a fully completed (terminal-page) sync,
   *  incremented on every `connector-error` outcome regardless of
   *  `madeProgress`. `consecutiveFailures`/`consecutiveReschedules` both
   *  reset to 0 whenever a run delivers at least one page before failing
   *  (sync-state-transition.ts's progress-aware failure counting) — a
   *  deliberate design choice so a healthy, slowly-progressing container
   *  never gets punished with an escalating backoff/quarantine. But without
   *  a counter that survives THAT reset, a container that reliably makes
   *  partial progress and then errors on every single run would retry
   *  forever at base backoff, never distinguished from one that recovered.
   *  `retry-policy.ts`'s `CHRONIC_PARTIAL_PROGRESS_QUARANTINE_CEILING`
   *  forces quarantine once this counter crosses it, independent of the
   *  progress-reset counters. Reset to `0` by `decideOutcomeForSuccess`
   *  alongside the other two — a genuinely completed sync is unambiguous
   *  evidence the container recovered. */
  readonly consecutiveErrorRuns: number;
  /** Terminal until an operator intervenes — see `retry-policy.ts`. A
   *  quarantined container is never auto-resumed by a successful sync
   *  (`decideOutcomeForSuccess` deliberately never sets this back to
   *  `false`; nothing in this phase un-quarantines automatically). */
  readonly quarantined: boolean;
  /** ISO-8601, or `null` when there is no pending backoff delay — either the
   *  container has never failed, or its most recent sync completed
   *  successfully (a success always clears this; see
   *  `decideOutcomeForSuccess`/`SyncContainer`'s success branch). Set by
   *  `retry-policy.ts`'s `computeNextAttemptDelayMs` on a `ConnectorError`
   *  outcome; consulted by `RunDueSyncs`'s per-container due-ness check
   *  (`run-due-syncs.ts`) alongside `syncIntervalMs` — a container is never
   *  due while `nextAttemptAt` is still in the future, even if
   *  `syncIntervalMs` has separately elapsed.
   *
   *  INVARIANT: always `null` when `quarantined` is `true` (quarantine is
   *  terminal, not a scheduled retry). Not type-enforced, but enforced by
   *  construction in `sync-state-transition.ts`'s `nextSyncState` — the one
   *  transition function every runtime persistence site routes through
   *  (its `enforceQuarantineInvariant` constructor pairs the two fields on
   *  every write it produces, including carried-forward prior rows). Any
   *  future code path that persists a `SyncState` WITHOUT going through
   *  `nextSyncState` re-opens the silent-violation risk — route it through
   *  the transition instead of hand-assembling a row. */
  readonly nextAttemptAt: string | null;
  /** Documents delivered / failed by the most recent run (so far, for a run still paging). */
  readonly lastRunDocumentsDelivered: number;
  readonly lastRunDocumentsFailed: number;
  /** Where `lastError` came from: the run itself (`'run'`, a ConnectorError) or only individual
   *  documents of an otherwise-completed run (`'documents'`). `null` with no error, or a legacy row. */
  readonly lastErrorOrigin: "run" | "documents" | null;
  readonly updatedAt: string;
}

/** The shape callers construct to persist a new/updated row — everything in
 *  `SyncState` except the database-stamped `updatedAt`. */
export type SyncStateWrite = Omit<SyncState, "updatedAt">;

/**
 * Port owned by `connectors/runtime/domain` (rule 3). A later
 * `adapters/postgres/` stage implements this against the real
 * `connector_sync_state` table, running the resolve-then-acquire sequence
 * (`TenantResolver` -> pool -> `SET LOCAL app.tenant_id`) the same way
 * llm-usage's and indexing's own Postgres adapters already do.
 */
export interface SyncStateStore {
  /** `null` when this container has never synced (no row exists yet) — not
   *  an error; callers treat this as "first sync" (cursor `null`, use
   *  `fetchAll`). */
  get(tenantId: string, connectorInstance: string, containerKey: string): Promise<SyncState | null>;

  /** Full-row upsert on `(tenant_id, connector_instance, container_key)` —
   *  callers always pass the complete resulting state (computed from the
   *  prior state plus a retry-policy outcome, a successful sync's new
   *  cursor, etc.), never a partial patch, so there is exactly one place
   *  (the caller) that decides what the next row looks like. */
  upsert(state: SyncStateWrite): Promise<void>;

  /** Every known row for one connector instance, across all its containers.
   *  Used by `RunDueSyncs` (evaluating per-container fetch cadence for every
   *  configured container of an instance) and by the whole-source sweep
   *  (reading `lastSweepAt` across every container of every instance of a
   *  source, to compute the source-level sweep cadence as the tightest
   *  configured `sweep_interval`). */
  listByInstance(tenantId: string, connectorInstance: string): Promise<SyncState[]>;

  /** Every known row for a tenant, across every connector instance and
   *  container (docs/specs/spec-connector-health.md Decision 1's
   *  `ListConnectorHealth`; naming follows `WebhookContainerStore.
   *  listByTenant`/`ApiKeyLister.list({tenantId})`'s established
   *  "every row a tenant owns" convention — plan-deliver-connector-health.md
   *  Assumption A1 — rather than the PRD's own informal "listAll" phrasing).
   *  Like `listByInstance`, this only ever returns rows for containers that
   *  have completed at least one sync attempt (successful or not) — a
   *  freshly-configured container with no row yet is invisible to this
   *  query, same caveat as this file's own header comment already states
   *  for the store as a whole. */
  listByTenant(tenantId: string): Promise<SyncState[]>;

  /** Removes one container's row (a deleted project source, plan-project-onboarding.md Phase 6). Idempotent: an absent row
   *  is a no-op, as is another tenant's. Touches no other container. */
  delete(tenantId: string, connectorInstance: string, containerKey: string): Promise<void>;
}
