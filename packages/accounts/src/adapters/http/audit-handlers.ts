// `/api/accounts/audit/*` (docs/tenant-guides/audit-export.md). The host owns HTTP, CSRF posture, rate limits, CASL and the session;
// an installed plugin answers the port calls. With no plugin every route answers 404 `audit_unavailable`. The tenant always comes
// from the session, never from the URL or a body. Plugin failures are 503 `audit_unavailable`; invalid input is a 400 before any port call.
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import type { AuditAdminPort, AuditSiemTestReason, StoredAuditEvent } from "@knowhow/tier1-ports";

import type { ResolveSession } from "../../app/resolve-session.js";
import { defineAbilityFor } from "../../domain/authorization.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { emitExplicitAuditEvent, type AuditCapture } from "./audit-capture.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  AUDIT_RETENTION_MAX_DAYS,
  AUDIT_RETENTION_MIN_DAYS,
  auditEventsQuerySchema,
  auditRetentionRequestSchema,
  auditSiemRequestSchema,
  type AuditEventDto,
  type AuditRetentionResponse,
  type AuditStatusResponse,
  type ErrorResponse,
  type GetAuditSiemResponse,
  type ListAuditEventsResponse,
  type TestAuditSiemResponse,
} from "./contract.js";
import { logSafeKey } from "./rate-limit-log.js";

const PREFIX = "/api/accounts/audit/";
const TEST_REASONS: ReadonlySet<string> = new Set(["not_configured", "ssrf_blocked", "timeout", "rejected", "unreachable", "unavailable"] satisfies AuditSiemTestReason[]);
const LAST_ERROR_MAX = 64;
// The plugin's answer is held to the bounds the host accepts on PUT: null, or a whole number of days from 30 to 3650.
const validDays = (days: unknown): days is number | null => days === null || (Number.isInteger(days) && (days as number) >= AUDIT_RETENTION_MIN_DAYS && (days as number) <= AUDIT_RETENTION_MAX_DAYS);
const EXPORT_PAGE = 1000;
export const AUDIT_EXPORT_MAX_EVENTS = 5_000_000;
export const AUDIT_EXPORT_MAX_MS = 10 * 60 * 1000;

export interface AuditRouteContext {
  deps: {
    resolveSession: Pick<ResolveSession, "execute">;
    /** Already wrapped fail-closed; undefined when no plugin has an audit facet. */
    admin: AuditAdminPort | undefined;
    /** For the `audit.export` event. */
    capture: AuditCapture | undefined;
    now: () => number;
    /** Overrides for tests. */
    exportLimits?: { maxEvents: number; maxMs: number };
  };
  rateLimiters: { auditTenant: RateLimiter };
  metrics: { rateLimitRejections?: Counter; auditExport?: Counter };
}

const unavailable = (res: ServerResponse): void => sendJson(res, 503, { error: "audit_unavailable" } satisfies ErrorResponse);
const invalid = (res: ServerResponse): void => sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);

async function requireAdmin(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<{ session: AuthenticatedSession; admin: AuditAdminPort } | undefined> {
  let session: AuthenticatedSession;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    throw error;
  }
  if (!defineAbilityFor(session.role).can("manage", "AuditExport")) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return undefined;
  }
  // The dispatcher answers 404 itself when there is no plugin, so this branch only satisfies the type.
  if (ctx.deps.admin === undefined) {
    sendJson(res, 404, { error: "audit_unavailable" } satisfies ErrorResponse);
    return undefined;
  }
  return { session, admin: ctx.deps.admin };
}

/** Draws from the per-tenant bucket: after the role check and after the input is validated, just before the port call, so refused or malformed requests cannot drain an admin's tokens. */
function admit(res: ServerResponse, ctx: AuditRouteContext, session: AuthenticatedSession): boolean {
  const key = `tenant:${session.tenantId}`;
  if (ctx.rateLimiters.auditTenant.tryConsume(key)) return true;
  ctx.metrics.rateLimitRejections?.add(1, { route: "audit" });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route: "audit", key: logSafeKey(key) });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
  return false;
}

async function readJson(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    return (await readBoundedJsonBody(req)) ?? null;
  } catch (error) {
    if (error instanceof PayloadTooLargeError) sendJson(res, 413, { error: "payload_too_large" } satisfies ErrorResponse);
    else invalid(res);
    return undefined;
  }
}

const toDto = (e: StoredAuditEvent): AuditEventDto => ({
  schemaVersion: 1,
  eventId: e.eventId,
  occurredAt: e.occurredAt,
  recordedAt: e.recordedAt,
  tenantId: e.tenantId,
  actor: { userId: e.actor.userId, role: e.actor.role },
  action: e.action,
  outcome: e.outcome,
  status: e.status,
  targetIds: [...e.targetIds],
  ...(e.clientIp === undefined ? {} : { clientIp: e.clientIp }),
  ...(e.detail === undefined ? {} : { detail: { ...e.detail } }),
});

type ListReply = Awaited<ReturnType<AuditAdminPort["list"]>>;
type Page = { events: AuditEventDto[]; nextCursor?: string };

/** The plugin is a remote caller: a reply of the wrong shape is "unavailable", and is found out before any response byte goes out. */
function readPage(reply: ListReply, tenantId: string): Page | "invalid_cursor" | "unavailable" {
  try {
    if (typeof reply !== "object" || reply === null) return "unavailable";
    if (!reply.ok) return reply.reason === "invalid_cursor" ? "invalid_cursor" : "unavailable";
    if (!Array.isArray(reply.events)) return "unavailable";
    if (reply.nextCursor !== undefined && (typeof reply.nextCursor !== "string" || reply.nextCursor === "")) return "unavailable";
    // The tenant is the session's alone: an event of another tenant must never leave, whatever the plugin returned.
    if (reply.events.some((e) => e.tenantId !== tenantId)) return "unavailable";
    return { events: reply.events.map(toDto), ...(reply.nextCursor === undefined ? {} : { nextCursor: reply.nextCursor }) };
  } catch {
    return "unavailable";
  }
}

function parseQuery(req: IncomingMessage, res: ServerResponse) {
  const params = new URL(req.url ?? "/", "https://internal").searchParams;
  const parsed = auditEventsQuerySchema.safeParse({
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
    cursor: params.get("cursor") ?? undefined,
    limit: params.get("limit") ?? undefined,
  });
  if (!parsed.success) {
    invalid(res);
    return undefined;
  }
  return parsed.data;
}

// --- GET events ---------------------------------------------------------------------------------------------------

async function handleListEvents(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined) return;
  const q = parseQuery(req, res);
  if (q === undefined) return;
  const result = readPage(await auth.admin.list({ tenantId: auth.session.tenantId, limit: q.limit, ...(q.cursor && { cursor: q.cursor }), ...(q.from && { from: q.from }), ...(q.to && { to: q.to }) }), auth.session.tenantId);
  if (typeof result === "string") {
    if (result === "invalid_cursor") sendJson(res, 400, { error: "invalid_cursor" } satisfies ErrorResponse);
    else unavailable(res);
    return;
  }
  sendJson(res, 200, result satisfies ListAuditEventsResponse, { "cache-control": "no-store" });
}

// --- GET events/export.ndjson -------------------------------------------------------------------------------------

/** Writes one line, waiting for `drain` when the socket is full; false when the client has gone. */
async function writeLine(res: ServerResponse, line: string, closed: () => boolean): Promise<boolean> {
  if (closed()) return false;
  if (res.write(line)) return true;
  // The abort removes whichever listener lost the race, so a long export under backpressure does not pile them up.
  const stop = new AbortController();
  try {
    await Promise.race([once(res, "drain", { signal: stop.signal }), once(res, "close", { signal: stop.signal })]);
  } finally {
    stop.abort();
  }
  return !closed();
}

async function handleExport(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  // Registered before the first await (the session lookup): a client that leaves during any await below would otherwise never be noticed, and
  // `writeLine` would wait for a `drain` or `close` that has already happened, holding the handler forever.
  let gone = res.destroyed;
  res.on("close", () => {
    gone = true;
  });
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined) return;
  const q = parseQuery(req, res);
  if (q === undefined) return;
  const count = (outcome: string): void => ctx.metrics.auditExport?.add(1, { outcome });
  // Gone during the session lookup: no token is drawn and the plugin is not called.
  if (gone) {
    count("aborted");
    return;
  }
  if (!admit(res, ctx, auth.session)) return;
  const { tenantId } = auth.session;
  const limits = ctx.deps.exportLimits ?? { maxEvents: AUDIT_EXPORT_MAX_EVENTS, maxMs: AUDIT_EXPORT_MAX_MS };
  const range = { ...(q.from && { from: q.from }), ...(q.to && { to: q.to }) };

  // The first page is read before any header goes out, so a store that is down is a clean 503 rather than a half-written 200.
  const first = readPage(await auth.admin.list({ tenantId, limit: EXPORT_PAGE, ...(q.cursor && { cursor: q.cursor }), ...range }), tenantId);
  if (typeof first === "string") {
    count("failed");
    if (first === "invalid_cursor") sendJson(res, 400, { error: "invalid_cursor" } satisfies ErrorResponse);
    else unavailable(res);
    return;
  }
  if (gone) {
    count("aborted");
    return;
  }
  // The export is the one GET that reads sensitive data, so it is the one GET that is recorded.
  emitExplicitAuditEvent(ctx.deps.capture, req, auth.session, "audit.export", 200);
  res.writeHead(200, { "content-type": "application/x-ndjson", "content-disposition": 'attachment; filename="audit-events.ndjson"', "cache-control": "no-store" });

  const startedAt = ctx.deps.now();
  let sent = 0;
  let page = first;
  for (;;) {
    for (const event of page.events) {
      if (!(await writeLine(res, `${JSON.stringify(event)}\n`, () => gone))) {
        count("aborted");
        return;
      }
      sent += 1;
    }
    const next = page.nextCursor;
    if (next === undefined) break;
    if (sent >= limits.maxEvents || ctx.deps.now() - startedAt >= limits.maxMs) {
      await writeLine(res, `${JSON.stringify({ truncated: true, nextCursor: next })}\n`, () => gone);
      count("truncated");
      res.end();
      return;
    }
    const more = readPage(await auth.admin.list({ tenantId, limit: EXPORT_PAGE, cursor: next, ...range }), tenantId);
    if (typeof more === "string") {
      // eslint-disable-next-line no-console
      console.warn("accounts: audit export cut short", { tenantId, sent });
      await writeLine(res, `${JSON.stringify({ error: "unavailable" })}\n`, () => gone);
      count("failed");
      res.end();
      return;
    }
    page = more;
  }
  count("ok");
  res.end();
}

// --- siem ---------------------------------------------------------------------------------------------------------

async function handleGetSiem(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined) return;
  const result = await auth.admin.getSiem(auth.session.tenantId);
  if (!result.ok) return unavailable(res);
  const c = result.config;
  const body: GetAuditSiemResponse = { config: c === null ? null : { url: c.url, enabled: c.enabled, hasSecret: c.hasSecret, hasBearerToken: c.hasBearerToken, createdAt: c.createdAt, updatedAt: c.updatedAt } };
  sendJson(res, 200, body, { "cache-control": "no-store" });
}

async function handlePutSiem(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined) return;
  const raw = await readJson(req, res);
  if (raw === undefined) return;
  const parsed = auditSiemRequestSchema.safeParse(raw);
  if (!parsed.success) return invalid(res);
  // The token is drawn once the request is known to be well formed, so a 400 or 413 costs nothing.
  if (!admit(res, ctx, auth.session)) return;
  const result = await auth.admin.putSiem({ tenantId: auth.session.tenantId, ...parsed.data });
  if (!result.ok) {
    if (result.reason === "invalid") invalid(res);
    else unavailable(res);
    return;
  }
  const c = result.config;
  sendJson(res, 200, { config: { url: c.url, enabled: c.enabled, hasSecret: c.hasSecret, hasBearerToken: c.hasBearerToken, createdAt: c.createdAt, updatedAt: c.updatedAt } } satisfies GetAuditSiemResponse);
}

async function handleDeleteSiem(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined || !admit(res, ctx, auth.session)) return;
  const result = await auth.admin.deleteSiem(auth.session.tenantId);
  if (!result.ok) {
    if (result.reason === "not_found") sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
    else unavailable(res);
    return;
  }
  res.writeHead(204);
  res.end();
}

async function handleTestSiem(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined || !admit(res, ctx, auth.session)) return;
  const result = await auth.admin.testSiem(auth.session.tenantId);
  // The plugin's reply is untrusted text on its way to a browser: the reason must be one of the closed codes and the status an HTTP status.
  const status = typeof result?.status === "number" && Number.isInteger(result.status) && result.status >= 100 && result.status <= 599 ? { status: result.status } : {};
  if (result?.ok === true) {
    sendJson(res, 200, { ok: true, ...status } satisfies TestAuditSiemResponse);
  } else if (result?.ok === false && TEST_REASONS.has(result.reason) && result.reason !== "unavailable") {
    // A failed probe is an answer, not a server fault: the closed reason tells the admin why.
    sendJson(res, 200, { ok: false, reason: result.reason, ...status } satisfies TestAuditSiemResponse);
  } else {
    unavailable(res);
  }
}

// --- retention, status --------------------------------------------------------------------------------------------

async function handleGetRetention(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined) return;
  const result = await auth.admin.getRetention(auth.session.tenantId);
  if (!result.ok || !validDays(result.days) || typeof result.isDefault !== "boolean") return unavailable(res);
  sendJson(res, 200, { days: result.days, isDefault: result.isDefault } satisfies AuditRetentionResponse, { "cache-control": "no-store" });
}

async function handlePutRetention(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined) return;
  const raw = await readJson(req, res);
  if (raw === undefined) return;
  const parsed = auditRetentionRequestSchema.safeParse(raw);
  if (!parsed.success) return invalid(res);
  if (!admit(res, ctx, auth.session)) return;
  const result = await auth.admin.putRetention({ tenantId: auth.session.tenantId, days: parsed.data.days });
  if (!result.ok) {
    if (result.reason === "invalid") invalid(res);
    else unavailable(res);
    return;
  }
  if (!validDays(result.days)) return unavailable(res);
  sendJson(res, 200, { days: result.days } satisfies AuditRetentionResponse);
}

async function handleStatus(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined) return;
  const result = await auth.admin.status(auth.session.tenantId);
  if (!result.ok) return unavailable(res);
  const s = result.status;
  // A count is a whole number of at least 0: a negative, fractional, NaN or infinite one is a plugin bug, not something to relay.
  if (!Number.isInteger(s.backlog) || s.backlog < 0 || !Number.isInteger(s.parkedRanges) || s.parkedRanges < 0) return unavailable(res);
  // The port says a closed code; the host holds the plugin to it: short and made of code characters only.
  const lastError = typeof s.lastError === "string" ? s.lastError.slice(0, LAST_ERROR_MAX).replace(/[^A-Za-z0-9_.:-]/g, "_") : undefined;
  sendJson(res, 200, { backlog: s.backlog, parkedRanges: s.parkedRanges, ...(s.lastDeliveredAt === undefined ? {} : { lastDeliveredAt: s.lastDeliveredAt }), ...(lastError === undefined || lastError === "" ? {} : { lastError }) } satisfies AuditStatusResponse, { "cache-control": "no-store" });
}

// --- dispatch -----------------------------------------------------------------------------------------------------

// eslint-disable-next-line no-unused-vars -- parameter names in a function type
type Handler = (req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext) => Promise<void>;

const ROUTES: ReadonlyMap<string, Handler> = new Map([
  ["GET events", handleListEvents],
  ["GET events/export.ndjson", handleExport],
  ["GET siem", handleGetSiem],
  ["PUT siem", handlePutSiem],
  ["DELETE siem", handleDeleteSiem],
  ["POST siem/test", handleTestSiem],
  ["GET retention", handleGetRetention],
  ["PUT retention", handlePutRetention],
  ["GET status", handleStatus],
]);

/** Returns true when the path is under `/api/accounts/audit/` (a response was sent). */
export async function routeAuditRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: AuditRouteContext): Promise<boolean> {
  if (!url.pathname.startsWith(PREFIX)) return false;
  if (ctx.deps.admin === undefined) {
    // Before authentication, like a missing route: with no plugin there is nothing to protect and nothing to learn.
    sendJson(res, 404, { error: "audit_unavailable" } satisfies ErrorResponse);
    return true;
  }
  const handler = ROUTES.get(`${method} ${url.pathname.slice(PREFIX.length)}`);
  if (handler === undefined) return false;
  try {
    await handler(req, res, ctx);
  } catch (error) {
    // A reply of the wrong shape from the plugin must not become a 500, or (after export headers) a response that never ends.
    // eslint-disable-next-line no-console
    console.warn("accounts: audit route failed", { error: error instanceof Error ? error.name : "unknown" });
    if (!res.headersSent) unavailable(res);
    else res.destroy();
  }
  return true;
}
