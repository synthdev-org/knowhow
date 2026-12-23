// docs/specs/spec-connector-health.md Decision 1/2's two read routes:
// `GET /api/accounts/connectors/health` (WP2, wrapping GetConnectorHealth)
// and `GET /api/accounts/connectors/webhook-health` (WP3, extending this
// file with the same shape, wrapping GetWebhookHealth). D14 (thin adapter,
// same discipline as every other handler file in this directory): the CASL
// check already lives in accounts/app/accounts/domain — each handler only
// maps the resolved session's role to its use case's input and maps the
// returned summaries to the pinned response DTO (contract.ts); no route here
// inspects `session.role` itself.
//
// Mirrors license-handlers.ts's own file shape (the simplest sibling: no
// request body, no bespoke rate-limit bucket) — see that file's header
// comment for the rationale this one doesn't repeat, with ONE deliberate
// deviation: Decision 7/the Observability NFR requires BOTH of this PRD's
// two read routes to log `console.error("accounts: connector health read
// failed", {tenantId, actorUserId, error})` on ANY unhandled failure — not
// only the 503 "use case rejected" case every other handler file's own
// `mapUseCaseError` pattern reserves logging for. In practice this can only
// ever fire for the 503 branch here too (GetConnectorHealth's/
// GetWebhookHealth's `read, "ConnectorHealth"` check is unconditional for
// both roles per Decision 2, so ForbiddenError can never actually be thrown
// by a real session), but the logging call is unconditional in the code
// regardless, per the PRD's own explicit wording ("a broken read path is
// exactly as important to notice as a broken action").
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ConnectorHealthSummary } from "@knowhow/connectors-runtime";
import type { WebhookContainerHealthSummary } from "@knowhow/connectors-webhook";

import { DocumentStatusLimitExceededError, MAX_DOCUMENT_STATUS_LIMIT } from "@knowhow/connectors-runtime";

import type { GetConnectorFailingDocuments } from "../../app/get-connector-failing-documents.js";
import type { GetConnectorHealth } from "../../app/get-connector-health.js";
import type { GetWebhookHealth } from "../../app/get-webhook-health.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { parsePositiveIntParam, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession } from "./auth-handlers.js";
import type {
  ConnectorHealthSummaryDto,
  ErrorResponse,
  ListConnectorHealthResponse,
  ListFailingDocumentsResponse,
  ListWebhookHealthResponse,
  WebhookContainerHealthSummaryDto,
} from "./contract.js";

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface ConnectorHealthHandlerDeps {
  getConnectorHealth: Pick<GetConnectorHealth, "execute">;
  getConnectorFailingDocuments: Pick<GetConnectorFailingDocuments, "execute">;
  getWebhookHealth: Pick<GetWebhookHealth, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

/** No rate limiter/metrics of its own — a read with no request body, same
 * "no bucket needed" treatment `licenseRouteContext`/`conflictRouteContext`
 * get in accounts-http-server.ts. */
export interface ConnectorHealthRouteContext {
  deps: ConnectorHealthHandlerDeps;
}

/** The stored last error is prefixed `<qualifiedSourceId>: `; source ids are admin-only
 *  (read ConnectorDiagnostics), so members get the message without it. */
function stripSourceIdPrefix(summary: ConnectorHealthSummary): string | null {
  const { lastError, connectorInstance } = summary;
  if (lastError === null || !lastError.startsWith(`${connectorInstance}:`)) {
    return lastError;
  }
  const end = lastError.indexOf(": ", connectorInstance.length);
  return end === -1 ? lastError : lastError.slice(end + 2);
}

function toConnectorHealthSummaryDto(summary: ConnectorHealthSummary, isAdmin: boolean): ConnectorHealthSummaryDto {
  return {
    connectorInstance: summary.connectorInstance,
    containerKey: summary.containerKey,
    status: summary.status,
    cursor: summary.cursor,
    lastIncrementalAt: summary.lastIncrementalAt,
    lastSweepAt: summary.lastSweepAt,
    lastError: isAdmin ? summary.lastError : stripSourceIdPrefix(summary),
    consecutiveFailures: summary.consecutiveFailures,
    quarantined: summary.quarantined,
    nextAttemptAt: summary.nextAttemptAt,
    lastRunDocumentsDelivered: summary.lastRunDocumentsDelivered,
    lastRunDocumentsFailed: summary.lastRunDocumentsFailed,
    lastRunOutcome: summary.lastRunOutcome,
    errorClass: summary.errorClass,
    updatedAt: summary.updatedAt,
  };
}

function toWebhookContainerHealthSummaryDto(summary: WebhookContainerHealthSummary): WebhookContainerHealthSummaryDto {
  return {
    containerId: summary.containerId,
    name: summary.name,
    lastReceivedAt: summary.lastReceivedAt,
    lastDeliveredAt: summary.lastDeliveredAt,
    lastError: summary.lastError,
    lastErrorAt: summary.lastErrorAt,
    parkedCount: summary.parkedCount,
  };
}

function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ForbiddenError) {
    return { status: 403, body: { error: "forbidden" } };
  }
  if (error instanceof DocumentStatusLimitExceededError) {
    return { status: 400, body: { error: "invalid_argument", field: "limit" } };
  }
  return { status: 503, body: { error: "unavailable" } };
}

// --- GET /api/accounts/connectors/health --------------------------------------

export async function handleGetConnectorHealth(req: IncomingMessage, res: ServerResponse, ctx: ConnectorHealthRouteContext): Promise<void> {
  let session;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }
    // No resolved tenantId/actorUserId yet at this point (session
    // resolution itself failed) — still logged per Decision 7, with
    // whatever identity was available.
    // eslint-disable-next-line no-console
    console.error("accounts: connector health read failed", { error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
    return;
  }

  try {
    const summaries = await ctx.deps.getConnectorHealth.execute({ actingRole: session.role, tenantId: session.tenantId });
    const responseBody: ListConnectorHealthResponse = { connectorHealth: summaries.map((summary) => toConnectorHealthSummaryDto(summary, session.role === "admin")) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    // Decision 7/Observability NFR: unconditional, unlike every sibling
    // handler file's own `respondForUseCaseError` (which only logs the 503
    // branch) — see this file's header comment.
    // eslint-disable-next-line no-console
    console.error("accounts: connector health read failed", { tenantId: session.tenantId, actorUserId: session.userId, error });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}

// --- GET /api/accounts/connectors/webhook-health -----------------------------
// docs/specs/spec-connector-health.md Decision 1/2/3's webhook read route
// (plan-deliver-connector-health.md WP3) — same shape as
// handleGetConnectorHealth immediately above, wrapping GetWebhookHealth
// instead.

export async function handleGetWebhookHealth(req: IncomingMessage, res: ServerResponse, ctx: ConnectorHealthRouteContext): Promise<void> {
  let session;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }
    // No resolved tenantId/actorUserId yet at this point (session
    // resolution itself failed) — still logged per Decision 7, with
    // whatever identity was available.
    // eslint-disable-next-line no-console
    console.error("accounts: connector health read failed", { error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
    return;
  }

  try {
    const summaries = await ctx.deps.getWebhookHealth.execute({ actingRole: session.role, tenantId: session.tenantId });
    const responseBody: ListWebhookHealthResponse = { webhookHealth: summaries.map(toWebhookContainerHealthSummaryDto) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    // Decision 7/Observability NFR: unconditional — see this file's header
    // comment.
    // eslint-disable-next-line no-console
    console.error("accounts: connector health read failed", { tenantId: session.tenantId, actorUserId: session.userId, error });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}

// --- GET /api/accounts/connectors/failing-documents ---------------------------
// Admin-only (`read ConnectorDiagnostics`, enforced in GetConnectorFailingDocuments). Query:
// `connectorInstance` and `containerKey` (required), `limit` (optional, default 10, max 50).

const DEFAULT_FAILING_DOCUMENTS_LIMIT = 10;

type FailingDocumentsQuery = { connectorInstance: string; containerKey: string; limit: number } | { invalidField: string };

function parseFailingDocumentsQuery(rawUrl: string | undefined): FailingDocumentsQuery {
  const params = new URL(rawUrl ?? "/", "https://internal").searchParams;
  const connectorInstance = params.get("connectorInstance");
  if (!connectorInstance) return { invalidField: "connectorInstance" };
  const containerKey = params.get("containerKey");
  if (!containerKey) return { invalidField: "containerKey" };
  const limitParam = params.get("limit");
  if (limitParam === null) return { connectorInstance, containerKey, limit: DEFAULT_FAILING_DOCUMENTS_LIMIT };
  const parsed = parsePositiveIntParam(limitParam);
  if (parsed === null) return { invalidField: "limit" };
  return { connectorInstance, containerKey, limit: Math.min(parsed, MAX_DOCUMENT_STATUS_LIMIT) };
}

export async function handleGetConnectorFailingDocuments(req: IncomingMessage, res: ServerResponse, ctx: ConnectorHealthRouteContext): Promise<void> {
  let session;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }
    // eslint-disable-next-line no-console
    console.error("accounts: connector failing documents read failed", { error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
    return;
  }

  const query = parseFailingDocumentsQuery(req.url);
  if ("invalidField" in query) {
    sendJson(res, 400, { error: "invalid_argument", field: query.invalidField } satisfies ErrorResponse);
    return;
  }
  const { connectorInstance, containerKey, limit } = query;

  try {
    const result = await ctx.deps.getConnectorFailingDocuments.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      connectorInstance,
      containerKey,
      limit,
    });
    const responseBody: ListFailingDocumentsResponse = {
      total: result.total,
      documents: result.documents.map((d) => ({
        sourceId: d.sourceId,
        title: d.title,
        lastAttemptedAt: d.lastAttemptedAt,
        lastError: d.lastError,
        errorClass: d.errorClass,
      })),
    };
    sendJson(res, 200, responseBody);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: connector failing documents read failed", { tenantId: session.tenantId, actorUserId: session.userId, error });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}
