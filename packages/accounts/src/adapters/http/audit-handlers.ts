// `/api/accounts/audit/*` (docs/tenant-guides/audit-export.md). The host owns HTTP, CSRF posture, rate limits, CASL and the session;
// an installed plugin answers the port calls. With no plugin every route answers 404 `audit_unavailable`. The tenant always comes
// from the session, never from the URL or a body. Plugin failures are 503 `audit_unavailable`; invalid input is a 400 before any port call.
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter, Histogram, UpDownCounter } from "@opentelemetry/api";

import type { AuditAdminPort, AuditSiemTestReason, StoredAuditEvent } from "@knowhow/tier1-ports";

import type { ResolveSession } from "../../app/resolve-session.js";
import { defineAbilityFor } from "../../domain/authorization.js";
import { auditEventWithinBounds, isIsoUtcTimestamp } from "../../domain/audit-event.js";
import { AUDIT_ADMIN_KEYS } from "../../app/audit-admin-guard.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { emitExplicitAuditEvent, type AuditCapture } from "./audit-capture.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  AUDIT_CURSOR_MAX_LENGTH,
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
const SIEM_URL_MAX = 2048;
const isHttpsUrl = (v: string): boolean => {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
};
/**
 * A SIEM view from the plugin is text on its way to a browser. One that is no object is `malformed`; a field of the wrong type or outside what the host accepts
 * is `out_of_bounds` (as for retention's `isDefault`): `url` an https URL of at most 2048 characters with no whitespace or control character (as PUT requires), the flags booleans, both timestamps full ISO 8601 UTC.
 */
function siemFault(c: unknown): "malformed" | "out_of_bounds" | undefined {
  if (typeof c !== "object" || c === null || Array.isArray(c)) return "malformed";
  const { url, enabled, hasSecret, hasBearerToken, createdAt, updatedAt } = c as Record<string, unknown>;
  const ok = typeof url === "string" && url.length <= SIEM_URL_MAX && !/[\u0000-\u0020\u007f]/.test(url) && isHttpsUrl(url) && [enabled, hasSecret, hasBearerToken].every((f) => typeof f === "boolean") && isIsoUtcTimestamp(createdAt) && isIsoUtcTimestamp(updatedAt);
  return ok ? undefined : "out_of_bounds";
}
// The plugin's answer is held to the bounds the host accepts on PUT: null, or a whole number of days from 30 to 3650.
const validDays = (days: unknown): days is number | null => days === null || (Number.isInteger(days) && (days as number) >= AUDIT_RETENTION_MIN_DAYS && (days as number) <= AUDIT_RETENTION_MAX_DAYS);
const EXPORT_PAGE = 1000;
export const AUDIT_EXPORT_MAX_EVENTS = 5_000_000;
export const AUDIT_EXPORT_MAX_MS = 10 * 60 * 1000;
/** How long a connected client may leave a full socket undrained before the export is cut off. */
export const AUDIT_EXPORT_STALL_MS = 60_000;

export interface AuditRouteContext {
  deps: {
    resolveSession: Pick<ResolveSession, "execute">;
    /** Already wrapped fail-closed; undefined when no plugin has an audit facet. `exportList` is the guard's separate allowance for the export's page fetches (absent on an unguarded test port: `list` is used). */
    admin: (AuditAdminPort & { exportList?: AuditAdminPort["list"] }) | undefined;
    /** For the `audit.export` event. */
    capture: AuditCapture | undefined;
    now: () => number;
    /** Overrides for tests. */
    exportLimits?: { maxEvents: number; maxMs: number; stallMs?: number };
  };
  rateLimiters: { auditTenant: RateLimiter; auditExportTenant: RateLimiter; auditReadTenant: RateLimiter; auditSiemDeleteTenant: RateLimiter };
  metrics: { rateLimitRejections?: Counter; auditExportInFlight?: UpDownCounter; auditExport?: Counter; auditExportDuration?: Histogram; auditExportEvents?: Counter; auditReply?: Counter };
}

/**
 * What the host made of one reply from the plugin's admin port (`knowhow.accounts.audit.admin.reply`). Every port call that returns counts exactly once.
 * `ok` includes the answers that are the client's doing and no fault of the plugin (`invalid_cursor`, `invalid`, `not_found`, a failed SIEM probe with a closed reason).
 * A throw or timeout is turned into `unavailable` by the guard before it gets here, so it counts `plugin_unavailable` (and, with its cause, in `knowhow.accounts.audit.admin`).
 */
export type AuditReplyResult = "ok" | "plugin_unavailable" | "malformed" | "foreign_tenant" | "out_of_bounds";
export const AUDIT_REPLY_RESULTS: readonly AuditReplyResult[] = ["ok", "plugin_unavailable", "malformed", "foreign_tenant", "out_of_bounds"];
/** Closed outcome set of the export counter and its duration histogram. */
export const AUDIT_EXPORT_OUTCOMES = ["ok", "truncated_events", "truncated_time", "aborted", "failed_first_page", "failed_midstream", "rejected", "rate_limited"] as const;
type AuditMethod = (typeof AUDIT_ADMIN_KEYS)[number];

// A request whose reply is already counted: the catch in `routeAuditRoutes` must not count it a second time.
const replyCounted = new WeakSet<IncomingMessage>();
// A request that passed the admin check, so any throw after it comes from a port call or from reading its reply (not from the session lookup).
const authorised = new WeakSet<IncomingMessage>();
function noteReply(ctx: AuditRouteContext, req: IncomingMessage, method: AuditMethod, result: AuditReplyResult): void {
  replyCounted.add(req);
  try {
    ctx.metrics.auditReply?.add(1, { method, result });
  } catch {
    // A broken meter must not change the answer.
  }
}

const unavailable = (res: ServerResponse): void => sendJson(res, 503, { error: "audit_unavailable" } satisfies ErrorResponse);
const invalid = (res: ServerResponse): void => sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);

/** A refused audit request is worth a line (a probe, or an admin whose role changed), but no metric: the tenant and user would be labels. Route class, method and role only. */
function denied(req: IncomingMessage, status: number, role?: string): void {
  // eslint-disable-next-line no-console
  console.info("accounts: audit route denied", { route: "audit", method: req.method, status, ...(role === undefined ? {} : { role }) });
}

async function requireAdmin(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<{ session: AuthenticatedSession; admin: NonNullable<AuditRouteContext["deps"]["admin"]> } | undefined> {
  let session: AuthenticatedSession;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      denied(req, error.httpStatus);
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    throw error;
  }
  if (!defineAbilityFor(session.role).can("manage", "AuditExport")) {
    denied(req, 403, session.role);
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return undefined;
  }
  // The dispatcher answers 404 itself when there is no plugin, so this branch only satisfies the type.
  if (ctx.deps.admin === undefined) {
    denied(req, 404, session.role);
    sendJson(res, 404, { error: "audit_unavailable" } satisfies ErrorResponse);
    return undefined;
  }
  authorised.add(req);
  return { session, admin: ctx.deps.admin };
}

/**
 * Draws from one of the per-tenant buckets: `write` (config writes, SIEM test), `export`, `read` and `siem_delete` are separate, so neither a run of exports nor 20 other writes can lock an admin out of disabling a SIEM target
 * and reads cannot spend the write or export tokens. After the role check and after the input is validated, just before the port call, so refused or malformed requests cannot drain an admin's tokens.
 */
type Bucket = "write" | "export" | "read" | "siem_delete";
const BUCKET: Record<Bucket, { limiter: "auditTenant" | "auditExportTenant" | "auditReadTenant" | "auditSiemDeleteTenant"; route: string }> = {
  write: { limiter: "auditTenant", route: "audit" },
  export: { limiter: "auditExportTenant", route: "audit_export" },
  read: { limiter: "auditReadTenant", route: "audit_read" },
  siem_delete: { limiter: "auditSiemDeleteTenant", route: "audit_siem_delete" },
};
function admit(res: ServerResponse, ctx: AuditRouteContext, session: AuthenticatedSession, bucket: Bucket = "write"): boolean {
  const key = `tenant:${session.tenantId}`;
  const { limiter, route } = BUCKET[bucket];
  if (ctx.rateLimiters[limiter].tryConsume(key)) return true;
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key: logSafeKey(key) });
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

type PageFault = "invalid_cursor" | "plugin_unavailable" | "malformed" | "foreign_tenant" | "out_of_bounds";

/** The plugin is a remote caller: a reply of the wrong shape is "unavailable", and is found out before any response byte goes out. Counts the reply once. */
function readPage(method: AuditMethod, reply: ListReply, tenantId: string, limit: number, requestedCursor: string | undefined, ctx: AuditRouteContext, req: IncomingMessage): Page | PageFault {
  const fault = ((): Page | PageFault => {
    try {
      if (typeof reply !== "object" || reply === null) return "malformed";
      if (!reply.ok) return reply.reason === "invalid_cursor" ? "invalid_cursor" : "plugin_unavailable";
      if (!Array.isArray(reply.events)) return "malformed";
      if (reply.nextCursor !== undefined && (typeof reply.nextCursor !== "string" || reply.nextCursor === "" || reply.nextCursor.length > AUDIT_CURSOR_MAX_LENGTH)) return "malformed";
      // A page longer than asked, an empty page that promises more, or a cursor that does not move would make an export loop or flood: a plugin bug.
      if (reply.events.length > limit) return "malformed";
      if (reply.nextCursor !== undefined && (reply.events.length === 0 || reply.nextCursor === requestedCursor)) return "malformed";
      // The tenant is the session's alone: an event of another tenant must never leave, whatever the plugin returned.
      if (reply.events.some((e) => e.tenantId !== tenantId)) return "foreign_tenant";
      if (!reply.events.every((e) => auditEventWithinBounds(e))) return "out_of_bounds";
      return { events: reply.events.map(toDto), ...(reply.nextCursor === undefined ? {} : { nextCursor: reply.nextCursor }) };
    } catch {
      return "malformed";
    }
  })();
  noteReply(ctx, req, method, typeof fault === "string" ? (fault === "invalid_cursor" ? "ok" : fault) : "ok");
  return fault;
}

/** `ignoreLimit`: the export pages itself and ignores `limit`, so a `limit` it would reject (or never use) is not an error there. */
function parseQuery(req: IncomingMessage, res: ServerResponse, ignoreLimit = false) {
  const params = new URL(req.url ?? "/", "https://internal").searchParams;
  const parsed = auditEventsQuerySchema.safeParse({
    from: params.get("from") ?? undefined,
    to: params.get("to") ?? undefined,
    cursor: params.get("cursor") ?? undefined,
    limit: ignoreLimit ? undefined : (params.get("limit") ?? undefined),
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
  if (q === undefined || !admit(res, ctx, auth.session, "read")) return;
  const result = readPage("list", await auth.admin.list({ tenantId: auth.session.tenantId, limit: q.limit, ...(q.cursor && { cursor: q.cursor }), ...(q.from && { from: q.from }), ...(q.to && { to: q.to }) }), auth.session.tenantId, q.limit, q.cursor, ctx, req);
  if (typeof result === "string") {
    if (result === "invalid_cursor") sendJson(res, 400, { error: "invalid_cursor" } satisfies ErrorResponse);
    else unavailable(res);
    return;
  }
  sendJson(res, 200, result satisfies ListAuditEventsResponse, { "cache-control": "no-store" });
}

// --- GET events/export.ndjson -------------------------------------------------------------------------------------

/**
 * Writes one line, waiting for `drain` when the socket is full; false when the client has gone. A client that stays connected but stops reading is given
 * `stallMs` to drain, then cut off (and counted `aborted`), so it cannot hold the handler, its buffer and its in-flight count past the 10 minute export limit.
 */
async function writeLine(res: ServerResponse, line: string, closed: () => boolean, stallMs: number): Promise<boolean> {
  if (closed()) return false;
  if (res.write(line)) return true;
  // The abort removes whichever listener lost the race, so a long export under backpressure does not pile them up.
  const stop = new AbortController();
  let stalled = false;
  const timer = setTimeout(() => {
    stalled = true;
    stop.abort();
  }, stallMs);
  try {
    await Promise.race([once(res, "drain", { signal: stop.signal }), once(res, "close", { signal: stop.signal })]);
  } catch (error) {
    if (!stalled) throw error;
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
  if (stalled) {
    res.destroy();
    return false;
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
  // Exports past the admin check that have not finished: an export streams for up to 10 minutes, so a stuck or piled-up export shows here.
  const inFlight = ctx.metrics.auditExportInFlight;
  try {
    inFlight?.add(1);
  } catch {
    // A broken meter must not change the answer.
  }
  try {
    await runExport(req, res, ctx, auth, () => gone);
  } finally {
    try {
      inFlight?.add(-1);
    } catch {
      // A broken meter must not change the answer.
    }
  }
}

async function runExport(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext, auth: { session: AuthenticatedSession; admin: NonNullable<AuditRouteContext["deps"]["admin"]> }, isGone: () => boolean): Promise<void> {
  const startedMs = ctx.deps.now();
  let sent = 0;
  // The duration histogram measures streams only: a request refused before the 200 went out (rejected, rate_limited, failed_first_page, aborted before the headers) would drown the p95 in near-zero samples.
  let streamStarted = false;
  const count = (outcome: (typeof AUDIT_EXPORT_OUTCOMES)[number]): void => {
    try {
      ctx.metrics.auditExport?.add(1, { outcome });
      if (streamStarted) ctx.metrics.auditExportDuration?.record(Math.max(0, ctx.deps.now() - startedMs) / 1000, { outcome });
      if (sent > 0) ctx.metrics.auditExportEvents?.add(sent);
    } catch {
      // A broken meter must not change the answer.
    }
  };
  // A SameSite=Lax session cookie rides along on a cross-site top-level GET, so another site could start (and spend a rate-limit token on) an export for a signed-in admin.
  // Browsers say where the request came from; `same-origin`, `same-site`, `none` (typed address, bookmark) and an absent header (non-browser clients) are allowed. The other audit GETs draw only from the separate read bucket and their answer is unreadable cross-site.
  if (req.headers["sec-fetch-site"] === "cross-site") {
    denied(req, 403, auth.session.role);
    count("rejected");
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return;
  }
  const q = parseQuery(req, res, true);
  if (q === undefined) {
    count("rejected");
    return;
  }
  // Gone during the session lookup: no token is drawn and the plugin is not called.
  if (isGone()) {
    count("aborted");
    return;
  }
  if (!admit(res, ctx, auth.session, "export")) {
    count("rate_limited");
    return;
  }
  const { tenantId } = auth.session;
  const limits = ctx.deps.exportLimits ?? { maxEvents: AUDIT_EXPORT_MAX_EVENTS, maxMs: AUDIT_EXPORT_MAX_MS };
  const stallMs = limits.stallMs ?? AUDIT_EXPORT_STALL_MS;
  const range = { ...(q.from && { from: q.from }), ...(q.to && { to: q.to }) };

  // The first page is read before any header goes out, so a store that is down is a clean 503 rather than a half-written 200.
  const exportList = (args: Parameters<AuditAdminPort["list"]>[0]): ReturnType<AuditAdminPort["list"]> => (auth.admin.exportList ?? auth.admin.list).call(auth.admin, args);
  const first = readPage("exportList", await exportList({ tenantId, limit: EXPORT_PAGE, ...(q.cursor && { cursor: q.cursor }), ...range }), tenantId, EXPORT_PAGE, q.cursor, ctx, req);
  if (typeof first === "string") {
    // A cursor the client made up is the client's mistake, not a failure of the store.
    count(first === "invalid_cursor" ? "rejected" : "failed_first_page");
    if (first === "invalid_cursor") sendJson(res, 400, { error: "invalid_cursor" } satisfies ErrorResponse);
    else unavailable(res);
    return;
  }
  if (isGone()) {
    count("aborted");
    return;
  }
  streamStarted = true;

  // From here the export is counted exactly once whatever happens: an exception that escapes (a throwing writeHead or write, a throwing plugin reply) is a failure midstream.
  let counted = false;
  const countOnce = (outcome: (typeof AUDIT_EXPORT_OUTCOMES)[number]): void => {
    if (counted) return;
    counted = true;
    count(outcome);
  };
  try {
    res.writeHead(200, { "content-type": "application/x-ndjson", "content-disposition": 'attachment; filename="audit-events.ndjson"', "cache-control": "no-store" });
    // The export is the one GET that reads sensitive data, so it is the one GET that is recorded: after the headers are committed, so a failed writeHead records no export that never left.
    emitExplicitAuditEvent(ctx.deps.capture, req, auth.session, "audit.export", 200);
    const startedAt = ctx.deps.now();
    let page = first;
    for (;;) {
      for (const event of page.events) {
        if (!(await writeLine(res, `${JSON.stringify(event)}\n`, isGone, stallMs))) {
          countOnce("aborted");
          return;
        }
        sent += 1;
      }
      const next = page.nextCursor;
      if (next === undefined) break;
      const byEvents = sent >= limits.maxEvents;
      if (byEvents || ctx.deps.now() - startedAt >= limits.maxMs) {
        // A client that left before the marker could be written is an abort, not a truncation it saw.
        const marked = await writeLine(res, `${JSON.stringify({ truncated: true, nextCursor: next })}\n`, isGone, stallMs);
        countOnce(!marked ? "aborted" : byEvents ? "truncated_events" : "truncated_time");
        res.end();
        return;
      }
      const more = readPage("exportList", await exportList({ tenantId, limit: EXPORT_PAGE, cursor: next, ...range }), tenantId, EXPORT_PAGE, next, ctx, req);
      if (typeof more === "string") {
        // eslint-disable-next-line no-console
        console.warn("accounts: audit export cut short", { tenantId, sent });
        await writeLine(res, `${JSON.stringify({ error: "unavailable" })}\n`, isGone, stallMs);
        countOnce("failed_midstream");
        res.end();
        return;
      }
      page = more;
    }
    // A client that left during the last list call (an empty final page writes nothing, so no write noticed) did not receive the whole export.
    if (isGone()) {
      countOnce("aborted");
      return;
    }
    countOnce("ok");
    res.end();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn("accounts: audit export failed after the headers", { tenantId, sent, error: error instanceof Error ? error.name : "unknown" });
    countOnce("failed_midstream");
    res.destroy();
  }
}

// --- siem ---------------------------------------------------------------------------------------------------------

async function handleGetSiem(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined || !admit(res, ctx, auth.session, "read")) return;
  const result = await auth.admin.getSiem(auth.session.tenantId);
  if (!result.ok) {
    noteReply(ctx, req, "getSiem", "plugin_unavailable");
    return unavailable(res);
  }
  const c = result.config;
  const fault = c === null ? undefined : siemFault(c);
  if (fault !== undefined) {
    noteReply(ctx, req, "getSiem", fault);
    return unavailable(res);
  }
  const body: GetAuditSiemResponse = { config: c === null ? null : { url: c.url, enabled: c.enabled, hasSecret: c.hasSecret, hasBearerToken: c.hasBearerToken, createdAt: c.createdAt, updatedAt: c.updatedAt } };
  noteReply(ctx, req, "getSiem", "ok");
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
    noteReply(ctx, req, "putSiem", result.reason === "invalid" ? "ok" : "plugin_unavailable");
    if (result.reason === "invalid") invalid(res);
    else unavailable(res);
    return;
  }
  const c = result.config;
  const fault = siemFault(c);
  if (fault !== undefined) {
    noteReply(ctx, req, "putSiem", fault);
    return unavailable(res);
  }
  const dto: GetAuditSiemResponse = { config: { url: c.url, enabled: c.enabled, hasSecret: c.hasSecret, hasBearerToken: c.hasBearerToken, createdAt: c.createdAt, updatedAt: c.updatedAt } };
  noteReply(ctx, req, "putSiem", "ok");
  sendJson(res, 200, dto);
}

async function handleDeleteSiem(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined || !admit(res, ctx, auth.session, "siem_delete")) return;
  const result = await auth.admin.deleteSiem(auth.session.tenantId);
  noteReply(ctx, req, "deleteSiem", !result.ok && result.reason !== "not_found" ? "plugin_unavailable" : "ok");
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
    noteReply(ctx, req, "testSiem", "ok");
    sendJson(res, 200, { ok: true, ...status } satisfies TestAuditSiemResponse);
  } else if (result?.ok === false && TEST_REASONS.has(result.reason) && result.reason !== "unavailable") {
    // A failed probe is an answer, not a server fault: the closed reason tells the admin why.
    noteReply(ctx, req, "testSiem", "ok");
    sendJson(res, 200, { ok: false, reason: result.reason, ...status } satisfies TestAuditSiemResponse);
  } else {
    // `unavailable` is what the guard answers for a throw or timeout; anything else outside the closed set is the plugin's own bad shape.
    noteReply(ctx, req, "testSiem", result?.ok === false && result.reason === "unavailable" ? "plugin_unavailable" : "malformed");
    unavailable(res);
  }
}

// --- retention, status --------------------------------------------------------------------------------------------

async function handleGetRetention(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined || !admit(res, ctx, auth.session, "read")) return;
  const result = await auth.admin.getRetention(auth.session.tenantId);
  if (!result.ok || !validDays(result.days) || typeof result.isDefault !== "boolean") {
    noteReply(ctx, req, "getRetention", result.ok ? "out_of_bounds" : "plugin_unavailable");
    return unavailable(res);
  }
  noteReply(ctx, req, "getRetention", "ok");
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
    noteReply(ctx, req, "putRetention", result.reason === "invalid" ? "ok" : "plugin_unavailable");
    if (result.reason === "invalid") invalid(res);
    else unavailable(res);
    return;
  }
  if (!validDays(result.days)) {
    noteReply(ctx, req, "putRetention", "out_of_bounds");
    return unavailable(res);
  }
  noteReply(ctx, req, "putRetention", "ok");
  sendJson(res, 200, { days: result.days } satisfies AuditRetentionResponse);
}

async function handleStatus(req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext): Promise<void> {
  const auth = await requireAdmin(req, res, ctx);
  if (auth === undefined || !admit(res, ctx, auth.session, "read")) return;
  const result = await auth.admin.status(auth.session.tenantId);
  if (!result.ok) {
    noteReply(ctx, req, "status", "plugin_unavailable");
    return unavailable(res);
  }
  const s = result.status;
  // A count is a whole number of at least 0: a negative, fractional, NaN or infinite one is a plugin bug, not something to relay.
  if (!Number.isInteger(s.backlog) || s.backlog < 0 || !Number.isInteger(s.parkedRanges) || s.parkedRanges < 0) {
    noteReply(ctx, req, "status", "out_of_bounds");
    return unavailable(res);
  }
  // `lastDeliveredAt` is relayed to a browser: absent, or a full ISO 8601 UTC instant.
  if (s.lastDeliveredAt !== undefined && !isIsoUtcTimestamp(s.lastDeliveredAt)) {
    noteReply(ctx, req, "status", "out_of_bounds");
    return unavailable(res);
  }
  noteReply(ctx, req, "status", "ok");
  // The port says a closed code; the host holds the plugin to it: short and made of code characters only.
  const lastError = typeof s.lastError === "string" ? s.lastError.slice(0, LAST_ERROR_MAX).replace(/[^A-Za-z0-9_.:-]/g, "_") : undefined;
  sendJson(res, 200, { backlog: s.backlog, parkedRanges: s.parkedRanges, ...(s.lastDeliveredAt === undefined ? {} : { lastDeliveredAt: s.lastDeliveredAt }), ...(lastError === undefined || lastError === "" ? {} : { lastError }) } satisfies AuditStatusResponse, { "cache-control": "no-store" });
}

// --- dispatch -----------------------------------------------------------------------------------------------------

// eslint-disable-next-line no-unused-vars -- parameter names in a function type
type Handler = (req: IncomingMessage, res: ServerResponse, ctx: AuditRouteContext) => Promise<void>;

// Each route and the port method it calls, which is the `method` label of `audit.admin.reply`.
const ROUTES: ReadonlyMap<string, { handler: Handler; method: AuditMethod }> = new Map([
  ["GET events", { handler: handleListEvents, method: "list" }],
  ["GET events/export.ndjson", { handler: handleExport, method: "exportList" }],
  ["GET siem", { handler: handleGetSiem, method: "getSiem" }],
  ["PUT siem", { handler: handlePutSiem, method: "putSiem" }],
  ["DELETE siem", { handler: handleDeleteSiem, method: "deleteSiem" }],
  ["POST siem/test", { handler: handleTestSiem, method: "testSiem" }],
  ["GET retention", { handler: handleGetRetention, method: "getRetention" }],
  ["PUT retention", { handler: handlePutRetention, method: "putRetention" }],
  ["GET status", { handler: handleStatus, method: "status" }],
]);

/** Returns true when the path is under `/api/accounts/audit/` (a response was sent). */
export async function routeAuditRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: AuditRouteContext): Promise<boolean> {
  if (!url.pathname.startsWith(PREFIX)) return false;
  if (ctx.deps.admin === undefined) {
    // Before authentication, like a missing route: with no plugin there is nothing to protect. (With a plugin an unknown path answers `not_found` and a known one 401, so this does tell an anonymous caller that no audit plugin is installed.)
    sendJson(res, 404, { error: "audit_unavailable" } satisfies ErrorResponse);
    return true;
  }
  const route = ROUTES.get(`${method} ${url.pathname.slice(PREFIX.length)}`);
  if (route === undefined) return false;
  try {
    await route.handler(req, res, ctx);
  } catch (error) {
    // Thrown before any reply was counted: the plugin's reply could not be read (a null where an object belongs, a missing field).
    if (authorised.has(req) && !replyCounted.has(req)) noteReply(ctx, req, route.method, "malformed");
    // A reply of the wrong shape from the plugin must not become a 500, or (after export headers) a response that never ends.
    // eslint-disable-next-line no-console
    console.warn("accounts: audit route failed", { error: error instanceof Error ? error.name : "unknown" });
    if (!res.headersSent) unavailable(res);
    else res.destroy();
  }
  return true;
}
