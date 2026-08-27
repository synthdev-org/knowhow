// Typed domain errors for connectors/runtime (architecture rule 12 — port/
// use-case failures are handled explicitly, never as raw/opaque errors).
// Mirrors connectors/webhook's own domain/errors.ts's
// `WebhookContainerNotFoundError` shape exactly: a plain `extends Error`
// class with a fixed `name`, so callers/tests can discriminate via
// `instanceof`.

/**
 * Thrown by `RetryConnectorSync` (docs/specs/spec-connector-health.md
 * Decision 3; plan-deliver-connector-health.md WP5) when the given
 * `(connectorInstance, containerKey)` pair is not a container configured for
 * the calling tenant — either it isn't configured at all, or it belongs to a
 * DIFFERENT tenant (the same "instance configured for tenant X, not Y" check
 * `SyncContainer.execute` itself already performs, `app/sync-container.ts`).
 * A later HTTP boundary (`accounts/adapters/http/connector-action-
 * handlers.ts`) maps this to `404 not_found` — never leaking whether a
 * guessed container belongs to another tenant vs. not existing at all.
 */
export class ConnectorContainerNotFoundError extends Error {
  constructor(
    readonly connectorInstance: string,
    readonly containerKey: string,
  ) {
    super(`No configured container "${containerKey}" for connector instance "${connectorInstance}"`);
    this.name = "ConnectorContainerNotFoundError";
  }
}
