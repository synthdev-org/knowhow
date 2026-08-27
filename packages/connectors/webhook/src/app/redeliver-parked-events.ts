// RedeliverParkedEvents — connectors/webhook/app's admin-triggered
// "Redeliver parked events" remediation action (docs/specs/spec-connector-
// health.md Decision 3; plan-deliver-connector-health.md WP6). Mirrors
// connectors/runtime's RetryConnectorSync's exact fire-and-forget/
// in-progress-guard shape (Assumption A7/A8), but for the webhook family:
// un-parks every row currently PARKED for one `(tenant, containerKey)`, then
// hands off to connectors/runtime's own `DeliverPushEvents` drain tick —
// UNMODIFIED — to actually attempt delivery. Reuses the EXISTING delivery
// machinery (Decision 3: "reusing the existing DeliverPushEvents machinery
// rather than a new delivery code path"), never a parallel delivery loop.
//
// Cross-module consumption (architecture rule 7/11): depends on
// `Pick<PushInboxStore, 'unparkContainer'>` and `Pick<DeliverPushEvents,
// 'execute'>`, both owned by connectors/runtime and injected at the
// composition root — mirrors how this module already consumes
// connectors/runtime's `IngestPushEvent` in receive-webhook.ts (never a raw
// query against `connector_push_inbox`, which this module does not own).
//
// Existence check (this file's own addition, mirroring connectors/runtime's
// RetryConnectorSync's own `resolveContainerConfig`/
// `ConnectorContainerNotFoundError` check — see that file's header comment):
// before starting the guarded background work, this validates the
// `(tenantId, containerKey)` pair actually names a container this module's
// own `WebhookContainerStore.findById` can find for the CALLING tenant — the
// SAME existence/ownership check `UpdateWebhookContainer`/
// `DisableWebhookContainer` already perform via their own store calls, just
// via `findById` instead of `update`/`disable`. Without this, `unparkContainer`
// (a raw UPDATE ... WHERE tenant_id = $1 AND container_ref = $2) silently
// affects zero rows for a nonexistent or cross-tenant container and this
// use case would still ack `{status: 'requested'}` — never surfacing the
// `404` spec-connector-health.md's Security NFR requires ("a guessed
// container key belonging to another tenant returns null/404, never another
// tenant's data"). Thrown as `WebhookContainerNotFoundError` — the SAME typed
// error `UpdateWebhookContainer`/`DisableWebhookContainer` already throw, and
// `connector-action-handlers.ts`'s `mapUseCaseError` already maps to `404` —
// reused here rather than inventing a second not-found error type.
//
// Calls `DeliverPushEvents.drainContainer(tenantId, containerKey)` — the
// SCOPED, single-container entry point (code-review finding — connectors/
// health WP7: this used to call the parameterless, tenant-wide `execute()`
// tick, meaning a single admin's single-container "redeliver" click
// triggered a full sweep of EVERY pending container across EVERY tenant,
// holding that class's shared drain guard for the duration). `drainContainer`
// touches only the one `(tenantId, containerKey)` this action just
// unparked — every other tenant/container is completely unaffected, never
// blocked behind one container's redelivery.
//
// Concurrency guard + fire-and-forget dispatch (Assumption A7/A8): the SAME
// shared `runGuardedRemediation` (connectors/runtime/domain/guarded-
// remediation.ts, built on SingleFlightGuard) `RetryConnectorSync` uses —
// extracted (code review finding — connectors/health WP7) after both files
// carried their own near-identical copy of this skeleton. Keyed by
// `JSON.stringify([tenantId, containerKey])` (only two components here — no
// `connectorInstance` equivalent for a webhook container). A request for a
// key already held returns the SAME `{status: 'requested'}` ack as a no-op,
// and logs the same distinct `console.info` line `RetryConnectorSync` uses
// so an operator can tell a suppressed duplicate from two independent
// triggers. The guard is released whenever the call exits without having
// handed off to the background work (not-found, or the store lookup
// throwing) and, once handed off, on both success and failure of the
// underlying work — a rejecting `unparkContainer`/`drainContainer` must
// never leave the key stuck (proven by redeliver-parked-events.test.ts's
// guard-cleanup-on-failure case). The guard also self-heals a claim whose
// underlying work never settles at all — see SingleFlightGuard's own
// header comment.
//
// Existence/ownership check (this file's own addition, mirroring
// connectors/runtime's RetryConnectorSync's own `resolveContainerConfig`/
// `ConnectorContainerNotFoundError` check) — validates the `(tenantId,
// containerKey)` pair actually names a container this module's own
// `WebhookContainerStore.findById` can find for the CALLING tenant — the
// SAME existence/ownership check `UpdateWebhookContainer`/
// `DisableWebhookContainer` already perform via their own store calls, just
// via `findById` instead of `update`/`disable`. Without this, `unparkContainer`
// (a raw UPDATE ... WHERE tenant_id = $1 AND container_ref = $2) silently
// affects zero rows for a nonexistent or cross-tenant container and this
// use case would still ack `{status: 'requested'}` — never surfacing the
// `404` spec-connector-health.md's Security NFR requires ("a guessed
// container key belonging to another tenant returns null/404, never another
// tenant's data"). Thrown as `WebhookContainerNotFoundError` — the SAME typed
// error `UpdateWebhookContainer`/`DisableWebhookContainer` already throw, and
// `connector-action-handlers.ts`'s `mapUseCaseError` already maps to `404` —
// reused here rather than inventing a second not-found error type.
// `runGuardedRemediation` releases the guard and rethrows if this check
// itself throws, and calls it BEFORE any background work starts — this is
// what closes the TOCTOU window a prior revision here once had (checking
// `inProgress.has(key)` synchronously but only claiming AFTER awaiting
// `findById`, letting two concurrent calls both pass the check before
// either claimed it).

import { runGuardedRemediation, SingleFlightGuard, type DeliverPushEvents, type PushInboxStore, type RuntimeClock } from "@knowhow/connectors-runtime";

import { WebhookContainerNotFoundError } from "../domain/errors.js";
import type { WebhookContainer } from "../domain/webhook-container.js";
import type { WebhookContainerStore } from "../domain/webhook-container-store.js";

export interface RedeliverParkedEventsDeps {
  readonly pushInboxStore: Pick<PushInboxStore, "unparkContainer">;
  readonly deliverPushEvents: Pick<DeliverPushEvents, "drainContainer">;
  readonly webhookContainerStore: Pick<WebhookContainerStore, "findById">;
  readonly clock: RuntimeClock;
}

export interface RedeliverParkedEventsResult {
  readonly status: "requested";
}

export class RedeliverParkedEvents {
  private readonly guard = new SingleFlightGuard();

  constructor(private readonly deps: RedeliverParkedEventsDeps) {}

  async execute(tenantId: string, containerKey: string): Promise<RedeliverParkedEventsResult> {
    const key = JSON.stringify([tenantId, containerKey]);

    return runGuardedRemediation<WebhookContainer>({
      guard: this.guard,
      key,
      now: this.deps.clock.now(),
      action: "redeliver",
      logFields: { tenantId, containerKey },
      checkExists: async () => {
        const container = await this.deps.webhookContainerStore.findById(tenantId, containerKey);
        if (container === null) {
          throw new WebhookContainerNotFoundError(containerKey);
        }
        return container;
      },
      // Un-parks this ONE container's rows, then drains exactly that
      // container (see this file's header comment on why `drainContainer`,
      // not the tenant-wide `execute()`). `asOf` is the SAME app-injected
      // clock this class already uses for its own guard (code-review
      // finding — connectors/health WP7: unparkContainer previously used
      // the database's own now(), inconsistent with claimDue's app-injected
      // `asOf`).
      work: () => {
        const now = this.deps.clock.now();
        return this.deps.pushInboxStore
          .unparkContainer(tenantId, containerKey, now)
          .then(() => this.deps.deliverPushEvents.drainContainer(tenantId, containerKey));
      },
      onBackgroundError: (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: background redelivery failed after ack", {
          tenantId,
          containerKey,
          error,
        });
      },
    });
  }
}
