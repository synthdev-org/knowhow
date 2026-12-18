// RetryConnectorSync — connectors/runtime/app's admin-triggered "retry sync
// now" remediation action (docs/specs/spec-connector-health.md Decision 3;
// plan-deliver-connector-health.md WP5). Constructs a `SyncContainer` the
// SAME way `TriggerFullSync` does (same deps bag — trigger-full-sync.ts) —
// but unlike `TriggerFullSync` (a fully-awaited, scheduler-triggered forced
// FULL sync + whole-source sweep), this is a single-container INCREMENTAL
// sync, and it is FIRE-AND-FORGET: the caller gets an immediate
// `{status: 'requested'}` acknowledgment without waiting for the sync's
// actual outcome (Decision 3's async-by-design split — a sync can take
// seconds to minutes, and this SPA has zero polling anywhere).
//
// Runs through the EXACT SAME execution path a scheduled run does
// (`SyncContainer.execute(..., 'incremental')`) — no bypass of retry-
// policy.ts's backoff/quarantine logic. Ground truth (plan-deliver-
// connector-health.md §1): `SyncContainer` never inspects
// `priorState.quarantined` itself, so a manual retry on an already-
// quarantined container still runs and can immediately re-quarantine if the
// credential is still broken — matching Decision 3's stated intent exactly
// ("a manual retry that immediately re-quarantines because the credential is
// still broken must behave identically to a scheduled one").
//
// Concurrency guard + fire-and-forget dispatch (Assumption A7/A8): shared
// `runGuardedRemediation` (domain/guarded-remediation.ts, built on
// SingleFlightGuard) — the SAME skeleton `RedeliverParkedEvents` uses,
// extracted (code review finding — connectors/health WP7) after both files
// carried their own near-identical copy of it. Keyed by
// `JSON.stringify([tenantId, connectorInstance, containerKey])` — NOT naive
// string concatenation with a separator, since a container key containing
// that separator could otherwise collide across containers in the same
// tenant. A request for a key already held returns the SAME
// `{status: 'requested'}` ack as a no-op (idempotent double-click/duplicate-
// trigger protection) rather than starting a second concurrent execution,
// and logs a distinct `console.info` line so an operator can tell a
// suppressed duplicate from two independent triggers. The guard is released
// on both success and failure of the underlying `execute()` call — a
// rejected/thrown execute must never leave the key stuck (proven by
// retry-connector-sync.test.ts's guard-cleanup-on-failure case) — and also
// self-heals a claim whose underlying `execute()` never settles at all (a
// connector fetch that hangs forever — nothing in the fetch stack sets a
// timeout) instead of wedging the key for the rest of the process's life;
// see SingleFlightGuard's own header comment.
//
// Existence check (this file's own addition, not literally named by
// Decision 3): before starting the guarded background work, this validates
// the `(connectorInstance, containerKey)` pair is actually configured for
// the CALLING tenant — the same check `SyncContainer.execute` performs
// inline, but done HERE, synchronously, before the fire-and-forget dispatch,
// so an invalid/cross-tenant container key fails FAST (a typed
// `ConnectorContainerNotFoundError`, mapped to 404 at the HTTP boundary)
// instead of silently acknowledging a request that can never do anything.
// This is a config lookup (`resolveContainerConfig` over `readInstances`) — checking
// it before returning does not violate Decision 3's "ack without waiting for
// the sync's actual outcome," since nothing about the sync itself is waited
// on here.

import { ConnectorContainerNotFoundError } from "../domain/errors.js";
import { runGuardedRemediation } from "../domain/guarded-remediation.js";
import { SingleFlightGuard } from "../domain/single-flight-guard.js";
import { resolveContainerConfig, type ResolvedContainerConfig } from "./container-config.js";
import { readInstances } from "./read-instances.js";
import { SyncContainer, type SyncContainerDeps } from "./sync-container.js";

export type RetryConnectorSyncDeps = SyncContainerDeps;

export interface RetryConnectorSyncResult {
  readonly status: "requested";
}

export class RetryConnectorSync {
  private readonly syncContainer: SyncContainer;
  private readonly guard = new SingleFlightGuard();

  constructor(private readonly deps: RetryConnectorSyncDeps) {
    this.syncContainer = new SyncContainer(deps);
  }

  async execute(tenantId: string, connectorInstance: string, containerKey: string): Promise<RetryConnectorSyncResult> {
    const key = JSON.stringify([tenantId, connectorInstance, containerKey]);

    return runGuardedRemediation<ResolvedContainerConfig>({
      guard: this.guard,
      key,
      now: this.deps.clock.now(),
      action: "retry",
      logFields: { tenantId, connectorInstance, containerKey },
      checkExists: async () => {
        const config = resolveContainerConfig(await readInstances(this.deps), connectorInstance, containerKey);
        if (!config || config.tenantId !== tenantId) {
          throw new ConnectorContainerNotFoundError(connectorInstance, containerKey);
        }
        return config;
      },
      work: () => this.syncContainer.execute(tenantId, connectorInstance, containerKey, "incremental"),
      onBackgroundError: (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error("connectors/runtime: background sync failed after ack", {
          tenantId,
          connectorInstance,
          containerKey,
          error,
        });
      },
    });
  }
}
