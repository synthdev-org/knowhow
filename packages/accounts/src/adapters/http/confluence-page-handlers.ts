// docs/specs/spec-manage-confluence-index.md Decision 3's read route:
// `GET /api/accounts/confluence-pages` (docs/plans/plan-manage-confluence-
// index.md WP3). Copies connector-health-handlers.ts's exact template
// (D14, thin adapter): the CASL check already lives in
// GetConfluencePageReport (accounts/app/accounts/domain) — this handler
// only maps the resolved session + query params -> use-case input and the
// returned page -> the pinned response DTO (contract.ts); no route here
// inspects `session.role` itself.
//
// Logs `console.error("accounts: confluence page report read failed",
// {tenantId, actorUserId, error})` on ANY unhandled failure, matching this
// codebase's established convention for every read-only accounts route.
import type { IncomingMessage, ServerResponse } from "node:http";

import { DocumentStatusLimitExceededError, MalformedDocumentStatusCursorError, MAX_DOCUMENT_STATUS_LIMIT } from "@knowhow/connectors-runtime";

import type { ConfluencePageReportRow, GetConfluencePageReport } from "../../app/get-confluence-page-report.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { emptyToUndefined, parsePositiveIntParam, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession } from "./auth-handlers.js";
import type { ConfluencePageReportRowDto, ErrorResponse, ListConfluencePagesResponse } from "./contract.js";

/** Only the use-case ports this file's handler touches — see header comment. */
export interface ConfluencePageHandlerDeps {
  getConfluencePageReport: Pick<GetConfluencePageReport, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

/** No rate limiter/metrics of its own — a read with no request body, same
 * "no bucket needed" treatment `connectorHealthRouteContext` gets in
 * accounts-http-server.ts. */
export interface ConfluencePageRouteContext {
  deps: ConfluencePageHandlerDeps;
}

function toConfluencePageReportRowDto(row: ConfluencePageReportRow): ConfluencePageReportRowDto {
  return {
    sourceId: row.sourceId,
    containerKey: row.containerKey,
    spaceKey: row.spaceKey,
    title: row.title,
    sourceUrl: row.sourceUrl,
    lastAttemptedAt: row.lastAttemptedAt,
    lastSuccessAt: row.lastSuccessAt,
    lastError: row.lastError,
  };
}

/** Exported (not just used internally) so its branches — including the
 * `MalformedDocumentStatusCursorError` -> 400/"cursor" case, which no
 * fixture/fake in the integration test ever triggers (only the real
 * Postgres cursor decoder can throw it) — get direct unit coverage at the
 * cheapest layer (rule-testing.md rule 9), see confluence-page-handlers.test.ts. */
export function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ForbiddenError) {
    return { status: 403, body: { error: "forbidden" } };
  }
  if (error instanceof DocumentStatusLimitExceededError) {
    return { status: 400, body: { error: "invalid_argument", field: "limit" } };
  }
  if (error instanceof MalformedDocumentStatusCursorError) {
    return { status: 400, body: { error: "invalid_argument", field: "cursor" } };
  }
  // Includes a GetDocumentSummaries failure (accounts/app's
  // GetConfluencePageReport lets it propagate as-is, per Decision 3's own
  // no-partial-result rule) — an indexing/ dependency failure is exactly as
  // "unavailable" as a connectors/runtime one from this route's caller's
  // point of view.
  return { status: 503, body: { error: "unavailable" } };
}

// --- GET /api/accounts/confluence-pages -------------------------------------

interface ReportQuery {
  cursor: string | undefined;
  limit: number;
  needsAttentionOnly: true | undefined;
  search: string | undefined;
}

/** Returns null when `limit` is present but not a positive integer. */
function parseReportQuery(req: IncomingMessage): ReportQuery | null {
  const params = new URL(req.url ?? "/", "https://internal").searchParams;
  const limitParam = params.get("limit");
  const limit = limitParam === null ? MAX_DOCUMENT_STATUS_LIMIT : parsePositiveIntParam(limitParam);
  if (limit === null) return null;
  return {
    cursor: emptyToUndefined(params.get("cursor")),
    limit,
    needsAttentionOnly: params.get("needsAttentionOnly") === "true" ? true : undefined,
    search: emptyToUndefined(params.get("search")),
  };
}

export async function handleGetConfluencePageReport(req: IncomingMessage, res: ServerResponse, ctx: ConfluencePageRouteContext): Promise<void> {
  let session;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }
    // No resolved tenantId/actorUserId yet at this point (session
    // resolution itself failed) — still logged, with whatever identity was
    // available, same convention as connector-health-handlers.ts.
    // eslint-disable-next-line no-console
    console.error("accounts: confluence page report read failed", { error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
    return;
  }

  const query = parseReportQuery(req);
  if (query === null) {
    sendJson(res, 400, { error: "invalid_argument", field: "limit" } satisfies ErrorResponse);
    return;
  }

  try {
    const page = await ctx.deps.getConfluencePageReport.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      cursor: query.cursor,
      limit: query.limit,
      filter: { needsAttentionOnly: query.needsAttentionOnly, search: query.search },
    });
    const responseBody: ListConfluencePagesResponse = {
      pages: page.rows.map(toConfluencePageReportRowDto),
      nextCursor: page.nextCursor ?? null,
    };
    sendJson(res, 200, responseBody);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: confluence page report read failed", { tenantId: session.tenantId, actorUserId: session.userId, error });
    const mapped = mapUseCaseError(error);
    sendJson(res, mapped.status, mapped.body);
  }
}
