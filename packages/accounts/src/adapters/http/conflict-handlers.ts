// spec-reconciliation.md decision 7's three accounts/ management-plane
// routes: `GET /api/accounts/conflicts` (any active member, visibility
// only), `POST /api/accounts/conflicts/{id}/dismiss` and
// `POST /api/accounts/conflicts/{id}/revert` (admin-only mutations).
// Mirrors license-handlers.ts's/webhook-handlers.ts's exact structure (D14,
// thin adapter): every CASL check already lives in accounts/app/domain —
// these handlers only map request-shape -> use-case input and typed error ->
// status code; no route here inspects `session.role` itself.
//
// Error taxonomy: `ForbiddenError` -> 403 (same as every sibling handler
// file). `@knowhow/indexing`'s `ConflictAlreadyResolvedError` (thrown by
// `PgConflictAdmin.dismissConflict`/`revertResolution` when the target row
// isn't in the expected active/matching-disposition state — "already
// resolved", spec-reconciliation.md's "Race/already-acted-on" UX rule) ->
// 409 — a row this file's own `mapUseCaseError` adds that no sibling handler
// file needs, since no other management-plane write in this package has a
// "someone else already acted on this" failure mode.
import type { IncomingMessage, ServerResponse } from "node:http";

import { ConflictAlreadyResolvedError, MalformedConflictCursorError } from "@knowhow/indexing";
import type { ConflictDisposition, ConflictStatus, ConflictSummary } from "@knowhow/indexing";

import type { DismissConflict } from "../../app/dismiss-conflict.js";
import type { ListConflicts } from "../../app/list-conflicts.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { RevertResolution } from "../../app/revert-resolution.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { parsePositiveIntParam, PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  dismissConflictRequestSchema,
  revertResolutionRequestSchema,
  type ConflictSummaryDto,
  type ErrorResponse,
  type ListConflictsResponse,
} from "./contract.js";

/** `GET /conflicts`'s own pagination defaults — no existing convention to
 * mirror elsewhere in this package (every other `GET` list route in
 * accounts/adapters/http returns its whole roster unpaged); mirrors
 * `ConflictAdmin.listConflicts`'s own `limit: number` (required, no
 * built-in default) by fixing one at this one transport boundary. */
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;

const DISPOSITIONS: readonly ConflictDisposition[] = ["supersede", "split_scope", "unresolved"];
const STATUSES: readonly ConflictStatus[] = ["active", "dismissed", "reverted"];

function isConflictDisposition(value: string): value is ConflictDisposition {
  return (DISPOSITIONS as readonly string[]).includes(value);
}

function isConflictStatus(value: string): value is ConflictStatus {
  return (STATUSES as readonly string[]).includes(value);
}

function toConflictSummaryDto(summary: ConflictSummary): ConflictSummaryDto {
  return {
    id: summary.id,
    factA: { ref: { ...summary.factA.ref }, excerpt: summary.factA.excerpt },
    factB: { ref: { ...summary.factB.ref }, excerpt: summary.factB.excerpt },
    disposition: summary.disposition,
    reasoning: summary.reasoning,
    detectedAt: summary.detectedAt,
    status: summary.status,
    resolvedAt: summary.resolvedAt,
  };
}

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface ConflictHandlerDeps {
  listConflicts: Pick<ListConflicts, "execute">;
  dismissConflict: Pick<DismissConflict, "execute">;
  revertResolution: Pick<RevertResolution, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

/** No rate limiter/metrics of its own — a management-plane read/writes with
 * no bulk-issuance shape, same "no bucket needed" treatment
 * `licenseRouteContext` gets in accounts-http-server.ts. */
export interface ConflictRouteContext {
  deps: ConflictHandlerDeps;
}

// --- shared helpers (mirrors webhook-handlers.ts's own — see header comment) --

type BodyParseResult = { raw: unknown } | { failure: { status: number; body: ErrorResponse } };

async function readBodyOrFail(req: IncomingMessage): Promise<BodyParseResult> {
  try {
    const raw = await readBoundedJsonBody(req);
    return { raw };
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { failure: { status: 413, body: { error: "payload_too_large" } } };
    }
    return { failure: { status: 400, body: { error: "invalid_argument" } } };
  }
}

function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ForbiddenError) {
    return { status: 403, body: { error: "forbidden" } };
  }
  if (error instanceof ConflictAlreadyResolvedError) {
    return { status: 409, body: { error: "already_resolved" } };
  }
  // A malformed `cursor` query param is caller input error, not a service
  // outage — mirrors `llm-usage-handlers.ts`'s `MalformedCursorError` branch
  // (code-review finding: previously fell through to the generic 503 below,
  // indistinguishable from a real dependency failure).
  if (error instanceof MalformedConflictCursorError) {
    return { status: 400, body: { error: "invalid_argument", field: "cursor" } };
  }
  return { status: 503, body: { error: "unavailable" } };
}

function respondForUseCaseError(res: ServerResponse, route: string, error: unknown): void {
  const mapped = mapUseCaseError(error);
  if (mapped.status === 503) {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed — use case rejected`, error);
  }
  sendJson(res, mapped.status, mapped.body);
}

async function requireSession(req: IncomingMessage, res: ServerResponse, resolveSession: Pick<ResolveSession, "execute">, route: string): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForUseCaseError(res, route, error);
    return undefined;
  }
}

// --- GET /api/accounts/conflicts ---------------------------------------------

type ListQuery =
  | { disposition?: ConflictDisposition; status?: ConflictStatus; limit: number; cursor?: string }
  | { invalidField: string };

type Parsed<T> = { ok: true; value: T } | { ok: false };

function parseLimit(raw: string | null): number | null {
  const limit = raw === null ? DEFAULT_LIST_LIMIT : parsePositiveIntParam(raw);
  return limit === null || limit > MAX_LIST_LIMIT ? null : limit;
}

function parseOptionalEnum<T extends string>(raw: string | null, guard: (v: string) => v is T): Parsed<T | undefined> {
  if (raw === null) {
    return { ok: true, value: undefined };
  }
  return guard(raw) ? { ok: true, value: raw } : { ok: false };
}

// `limit` uses the shared strict positive-integer grammar (parsePositiveIntParam), like llm-usage-handlers.ts.
function parseListQuery(req: IncomingMessage): ListQuery {
  const params = new URL(req.url ?? "/", "https://internal").searchParams;
  const disposition = parseOptionalEnum(params.get("disposition"), isConflictDisposition);
  if (!disposition.ok) {
    return { invalidField: "disposition" };
  }
  const status = parseOptionalEnum(params.get("status"), isConflictStatus);
  if (!status.ok) {
    return { invalidField: "status" };
  }
  const limit = parseLimit(params.get("limit"));
  if (limit === null) {
    return { invalidField: "limit" };
  }
  return { disposition: disposition.value, status: status.value, limit, cursor: params.get("cursor") ?? undefined };
}

export async function handleListConflicts(req: IncomingMessage, res: ServerResponse, ctx: ConflictRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "conflicts");
  if (session === undefined) {
    return;
  }

  const query = parseListQuery(req);
  if ("invalidField" in query) {
    sendJson(res, 400, { error: "invalid_argument", field: query.invalidField } satisfies ErrorResponse);
    return;
  }
  const { disposition, status, limit, cursor } = query;

  try {
    const result = await ctx.deps.listConflicts.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      disposition,
      status,
      limit,
      cursor,
    });

    const responseBody: ListConflictsResponse = { conflicts: result.items.map(toConflictSummaryDto) };
    if (result.nextCursor !== undefined) {
      responseBody.nextCursor = result.nextCursor;
    }
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "conflicts", error);
  }
}

// --- POST /api/accounts/conflicts/{id}/dismiss --------------------------------

export async function handleDismissConflict(req: IncomingMessage, res: ServerResponse, ctx: ConflictRouteContext, conflictId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "conflicts");
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = dismissConflictRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument", field: "note" } satisfies ErrorResponse);
    return;
  }

  try {
    await ctx.deps.dismissConflict.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      conflictId,
      note: validation.data.note,
    });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "conflicts", error);
  }
}

// --- POST /api/accounts/conflicts/{id}/revert ---------------------------------

export async function handleRevertResolution(req: IncomingMessage, res: ServerResponse, ctx: ConflictRouteContext, conflictId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "conflicts");
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = revertResolutionRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument", field: "note" } satisfies ErrorResponse);
    return;
  }

  try {
    await ctx.deps.revertResolution.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      conflictId,
      note: validation.data.note,
    });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "conflicts", error);
  }
}
