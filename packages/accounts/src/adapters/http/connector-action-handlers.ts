// docs/specs/spec-connector-health.md Decision 3's pull-connector
// remediation routes (plan-deliver-connector-health.md WP5):
// `POST /api/accounts/connectors/{instance}/{container}/retry` (rate-limited
// via CONNECTOR_ACTION_TENANT_LIMIT — the third-party-load risk Decision 3
// names) and `POST /api/accounts/connectors/{instance}/{container}/clear-
// quarantine` (deliberately NOT rate-limited — a single fast idempotent DB
// write with no third-party call). WP6 (this revision) adds the webhook
// family's own remediation route to this SAME file (the plan's own
// instruction: "EXTEND, do not duplicate"), `POST /api/accounts/webhook-
// containers/{id}/redeliver`, sharing the SAME CONNECTOR_ACTION_TENANT_LIMIT
// bucket the retry route already consumes — Decision 3: "one shared bucket
// covers both actions, not a second bucket." Mirrors webhook-handlers.ts's
// own rate-limit-then-usecase POST-mutating-route template line for line
// (D14, thin adapter): every CASL check already lives in accounts/app/
// domain — these handlers only map request-shape -> use-case input and
// typed error -> status code; no route here inspects `session.role` itself.
//
// Observability NFR (Decision 7's extension) — UNLIKE every sibling handler
// file's own `respondForUseCaseError` (which only logs the 503 "use case
// rejected" branch), every route below logs a structured `console.info`/
// `console.error` action line on EVERY success/failure outcome, not only
// the 503 case: "accounts: connector action succeeded" /
// "accounts: connector action failed" — the PRD's own explicit requirement
// that a failed remediation action is always observable, distinct from the
// generic "use case rejected" logging convention.
//
// Error taxonomy: `ForbiddenError` -> 403 (every sibling handler file);
// `ConnectorContainerNotFoundError` (connectors/runtime's own typed error,
// thrown by `RetryConnectorSync` when the given container isn't configured
// for the calling tenant — including a cross-tenant guess, which
// `SyncStateStore`'s own tenant-scoped `get` already prevents from leaking
// another tenant's row) -> 404; `WebhookContainerNotFoundError`
// (connectors/webhook's own typed error, the SAME 404 row for a cross-
// tenant/guessed webhook container id — mirrors webhook-handlers.ts's own
// mapping of this exact error class) -> 404 too.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import { ConnectorContainerNotFoundError } from "@knowhow/connectors-runtime";
import { WebhookContainerNotFoundError } from "@knowhow/connectors-webhook";

import type { ClearAccountConnectorQuarantine } from "../../app/clear-account-connector-quarantine.js";
import type { RedeliverAccountParkedEvents } from "../../app/redeliver-account-parked-events.js";
import type { RetryAccountConnectorSync } from "../../app/retry-account-connector-sync.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { assertCan, CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT, defineAbilityFor } from "../../domain/authorization.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import type { ErrorResponse, RedeliverParkedEventsResponse, RetryConnectorSyncResponse } from "./contract.js";

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface ConnectorActionHandlerDeps {
  retryAccountConnectorSync: Pick<RetryAccountConnectorSync, "execute">;
  clearAccountConnectorQuarantine: Pick<ClearAccountConnectorQuarantine, "execute">;
  /** WP6 — `POST /webhook-containers/{id}/redeliver`. */
  redeliverAccountParkedEvents: Pick<RedeliverAccountParkedEvents, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface ConnectorActionHandlerMetrics {
  /** The SAME `meter.createCounter("knowhow.accounts.rate_limit.rejections")`
   * instance every other handler file's own `*Metrics` carries — one
   * counter, every 429 site increments it, not a per-file duplicate. */
  rateLimitRejections?: Counter;
}

export interface ConnectorActionRateLimiters {
  /** ONE shared bucket covers BOTH `retry` and `redeliver` (this file) —
   * Decision 3: "Both routes are gated by a new tenant-scoped bucket," not
   * two separate ones. `clear-quarantine` deliberately never consumes it. */
  connectorActionTenant: RateLimiter;
}

export interface ConnectorActionRouteContext {
  deps: ConnectorActionHandlerDeps;
  rateLimiters: ConnectorActionRateLimiters;
  metrics: ConnectorActionHandlerMetrics;
}

function rejectRateLimited(res: ServerResponse, ctx: ConnectorActionRouteContext, route: string, key: string): void {
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
}

// Authorizes BEFORE the caller consumes any rate-limit budget (fix for a
// prior ordering bug: `handleRetryConnectorSync`/`handleRedeliverParkedEvents`
// used to call `ctx.rateLimiters.connectorActionTenant.tryConsume` before
// their use case's own internal `assertCan` check ever ran, letting a
// non-admin `member` — who will always be rejected — burn the shared
// tenant-wide rate-limit bucket the ADMIN needs for legitimate remediation).
// This calls the SAME canonical `assertCan(defineAbilityFor(role), 'manage',
// 'ConnectorHealth')` check the use case itself runs as its own first
// statement (authorization.ts's "the ONE call site" — copied here, not
// reimplemented, so this stays in sync with the domain's single source of
// truth) — D14's "no route inspects session.role itself" is about handlers
// hand-rolling bespoke role logic, not about calling this canonical domain
// function early. The use case's own internal check still runs too (a
// direct, non-HTTP caller must remain self-protecting on its own) — this is
// deliberately redundant defense-in-depth, not a replacement for it.
function isAuthorizedForConnectorAction(role: AuthenticatedSession["role"]): boolean {
  try {
    assertCan(defineAbilityFor(role), CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT);
    return true;
  } catch (error) {
    if (error instanceof ForbiddenError) {
      return false;
    }
    throw error;
  }
}

function rejectForbidden(res: ServerResponse, session: AuthenticatedSession, route: string): void {
  // eslint-disable-next-line no-console
  console.error("accounts: connector action failed", {
    tenantId: session.tenantId,
    actorUserId: session.userId,
    action: route,
    error: new ForbiddenError(CONNECTOR_HEALTH_ACTION, CONNECTOR_HEALTH_SUBJECT),
  });
  sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
}

function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ForbiddenError) {
    return { status: 403, body: { error: "forbidden" } };
  }
  if (error instanceof ConnectorContainerNotFoundError) {
    return { status: 404, body: { error: "not_found" } };
  }
  if (error instanceof WebhookContainerNotFoundError) {
    return { status: 404, body: { error: "not_found" } };
  }
  return { status: 503, body: { error: "unavailable" } };
}

async function requireSession(
  req: IncomingMessage,
  res: ServerResponse,
  resolveSession: Pick<ResolveSession, "execute">,
): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    // eslint-disable-next-line no-console
    console.error("accounts: connector action failed", { error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
    return undefined;
  }
}

async function requireRateLimitedSession(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ConnectorActionRouteContext,
  action: string,
  rateRoute: string,
): Promise<AuthenticatedSession | undefined> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return undefined;
  }
  if (!isAuthorizedForConnectorAction(session.role)) {
    rejectForbidden(res, session, action);
    return undefined;
  }
  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.connectorActionTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, rateRoute, tenantKey);
    return undefined;
  }
  return session;
}

// --- POST /api/accounts/connectors/{instance}/{container}/retry -------------

export async function handleRetryConnectorSync(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ConnectorActionRouteContext,
  connectorInstance: string,
  containerKey: string,
): Promise<void> {
  const session = await requireRateLimitedSession(req, res, ctx, "retry", "connectors/retry");
  if (session === undefined) {
    return;
  }

  try {
    const result = await ctx.deps.retryAccountConnectorSync.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      connectorInstance,
      containerKey,
    });

    // eslint-disable-next-line no-console
    console.info("accounts: connector action succeeded", {
      tenantId: session.tenantId,
      actorUserId: session.userId,
      connectorInstance,
      containerKey,
      action: "retry",
    });

    const responseBody: RetryConnectorSyncResponse = { status: result.status };
    sendJson(res, 200, responseBody);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: connector action failed", {
      tenantId: session.tenantId,
      actorUserId: session.userId,
      connectorInstance,
      containerKey,
      action: "retry",
      error,
    });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}

// --- POST /api/accounts/connectors/{instance}/{container}/clear-quarantine --
// Deliberately NOT rate-limited (Decision 3) — see this file's header
// comment. Still runs the SAME early `isAuthorizedForConnectorAction` check
// as retry/redeliver above (code-review finding — connectors/health WP7):
// this route consumes no rate-limit budget today, so the check has no
// budget to protect yet, but keeping all three handlers structurally
// identical means a future rate limiter added here (Decision 3 already
// treats all three as one "connector remediation actions" family) inherits
// the correct ordering automatically instead of depending on whoever adds
// it remembering to also copy this check.

export async function handleClearConnectorQuarantine(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ConnectorActionRouteContext,
  connectorInstance: string,
  containerKey: string,
): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return;
  }

  if (!isAuthorizedForConnectorAction(session.role)) {
    rejectForbidden(res, session, "clear-quarantine");
    return;
  }

  try {
    await ctx.deps.clearAccountConnectorQuarantine.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      connectorInstance,
      containerKey,
    });

    // eslint-disable-next-line no-console
    console.info("accounts: connector action succeeded", {
      tenantId: session.tenantId,
      actorUserId: session.userId,
      connectorInstance,
      containerKey,
      action: "clear-quarantine",
    });

    res.writeHead(204);
    res.end();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: connector action failed", {
      tenantId: session.tenantId,
      actorUserId: session.userId,
      connectorInstance,
      containerKey,
      action: "clear-quarantine",
      error,
    });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}

// --- POST /api/accounts/webhook-containers/{id}/redeliver (plan-deliver-
// connector-health.md WP6) — rate-limited via the SAME
// CONNECTOR_ACTION_TENANT_LIMIT bucket as handleRetryConnectorSync above
// (Decision 3: one shared bucket, not a second one).

export async function handleRedeliverParkedEvents(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ConnectorActionRouteContext,
  containerId: string,
): Promise<void> {
  const session = await requireRateLimitedSession(req, res, ctx, "redeliver", "connectors/webhook-containers/redeliver");
  if (session === undefined) {
    return;
  }

  try {
    const result = await ctx.deps.redeliverAccountParkedEvents.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      id: containerId,
    });

    // eslint-disable-next-line no-console
    console.info("accounts: connector action succeeded", {
      tenantId: session.tenantId,
      actorUserId: session.userId,
      containerKey: containerId,
      action: "redeliver",
    });

    const responseBody: RedeliverParkedEventsResponse = { status: result.status };
    sendJson(res, 200, responseBody);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: connector action failed", {
      tenantId: session.tenantId,
      actorUserId: session.userId,
      containerKey: containerId,
      action: "redeliver",
      error,
    });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}
