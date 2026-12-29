/* eslint-disable @typescript-eslint/no-confusing-void-expression, no-unused-vars, security-node/detect-possible-timing-attacks, security/detect-possible-timing-attacks, xss/no-mixed-html -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// #lizard forgives global
// The notes HTTP listener (spec-agent-notes.md "HTTP and CLI surface", D9, D10, R6, R9c, R17, R18, R23, R24).
// Plain `node:http`, bearer auth, TLS terminated at the reverse proxy (this listener never speaks TLS).
// Request order is deliberate: route -> failure-limiter check (BEFORE any key lookup) -> authenticate -> per-credential
// and per-tenant buckets -> content-type -> bounded body -> strict JSON -> use case. Every error is
// `{error_code, message, field?, retryable, retry_after_s?, suggested_next}` with the status of the spec's table.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { ForgetAllNotes } from "../../app/forget-all-notes.js";
import type { ForgetNote } from "../../app/forget-note.js";
import type { GetNote } from "../../app/get-note.js";
import type { ListNotes } from "../../app/list-notes.js";
import type { RememberNote } from "../../app/remember-note.js";
import { noopLogger, type NotesLogger } from "../../app/config.js";
import type { NoteError } from "../../domain/types.js";
import type { NotesAuthenticator } from "../identity/agent-key-authenticator.js";
import { clientIpFrom } from "./client-ip.js";
import type { FailureLimiter } from "./failure-limiter.js";
import { noopNotesMetrics, type NotesMetrics, type RejectedReason } from "../../domain/notes-metrics.js";

export const NOTES_PATH_PREFIX = "/v1/notes";
/** R3: request body at most 64 KiB. */
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
/** R22: drain tick 60 s, searchable within 2 minutes at p95. */
export const EXPECTED_SEARCHABLE_WITHIN_S = 120;

export interface NotesServerDeps {
  authenticator: NotesAuthenticator;
  remember: Pick<RememberNote, "execute">;
  forget: Pick<ForgetNote, "execute">;
  /** `DELETE /v1/notes?confirm=true`: bulk-forget the caller's own notes (spec-shared-memory.md Phase 3, D12). */
  forgetAll: Pick<ForgetAllNotes, "execute">;
  getNote: Pick<GetNote, "execute">;
  listNotes: Pick<ListNotes, "execute">;
  /** Per credential (R18). */
  credentialLimiter: { tryConsume(key: string): boolean };
  /** Per tenant (R18). */
  tenantLimiter: { tryConsume(key: string): boolean };
  failureLimiter: Pick<FailureLimiter, "isBlocked" | "recordFailure" | "retryAfterS">;
  metrics?: NotesMetrics;
  logger?: NotesLogger;
}

export interface NotesServerOptions {
  /** Proxies between the internet and this process; 0 (default) = socket address, fails closed (D9). */
  trustedProxyCount?: number;
  maxBodyBytes?: number;
  headersTimeoutMs?: number;
  requestTimeoutMs?: number;
  keepAliveTimeoutMs?: number;
}

const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
const RATE_LIMIT_RETRY_AFTER_S = 1;
const BEARER = /^Bearer ([^\s]+)$/;

interface Failure {
  status: number;
  code: string;
  message: string;
  field?: string;
  retryAfterS?: number;
  suggestedNext?: string[];
  extra?: Record<string, unknown>;
  reason: RejectedReason;
}

class HttpFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.code);
  }
}

const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store", ...headers });
  res.end(text);
};

function sendFailure(res: ServerResponse, f: Failure): void {
  const retryable = f.retryAfterS !== undefined;
  const headers: Record<string, string> = {};
  if (retryable) headers["retry-after"] = String(f.retryAfterS);
  if (f.status === 401) headers["www-authenticate"] = "Bearer";
  sendJson(
    res,
    f.status,
    {
      error_code: f.code,
      message: f.message,
      ...(f.field !== undefined && { field: f.field }),
      retryable,
      ...(retryable && { retry_after_s: f.retryAfterS }),
      suggested_next: f.suggestedNext ?? [],
      ...f.extra,
    },
    headers,
  );
}

type InputError = Extract<NoteError, { kind: "validation" | "unknown_field" | "too_large" | "possible_secret" | "disputed_not_found" }>;

function inputFailure(error: InputError): Failure {
  switch (error.kind) {
    case "validation":
      return { status: 422, code: "validation", message: error.message, field: error.field, reason: "validation" };
    case "unknown_field":
      return { status: 422, code: "unknown_field", message: `unknown field "${error.field}"`, field: error.field, reason: "unknown_field" };
    case "too_large":
      return { status: 413, code: "too_large", message: error.message, field: error.field, reason: "too_large" };
    case "possible_secret":
      // Pattern NAME only, never the matched text (R20b).
      return { status: 422, code: "possible_secret", message: `${error.field} looks like it contains a secret (${error.pattern}); remove it and retry`, field: error.field, extra: { pattern: error.pattern }, reason: "possible_secret" };
    case "disputed_not_found":
      return { status: 422, code: "disputed_not_found", message: `disputed note ${error.ref} does not exist`, field: "disputes", reason: "disputed_not_found" };
  }
}

/** Maps the use cases' typed errors onto the spec's status/error-code table (D10). */
export function failureFromNoteError(error: NoteError, key?: string): Failure {
  switch (error.kind) {
    case "capture_disabled":
      return { status: 403, code: "capture_disabled", message: "capture notes (key prefix capture/) are turned off for this organisation by an admin", reason: "capture_disabled" };
    case "limit_reached":
      return {
        status: 409,
        code: error.code,
        message: error.code === "note_limit_reached" ? "the team has reached its note limit" : "you have reached your note limit",
        extra: { forget_candidates: error.forgetCandidates },
        suggestedNext: error.forgetCandidates.map((k) => `knowhow-axi forget ${k}`),
        reason: "limit_reached",
      };
    case "inbox_backlog":
      return { status: 429, code: "inbox_backlog", message: "too many notes are waiting to be indexed; retry shortly", retryAfterS: error.retryAfterS, reason: "inbox_backlog" };
    case "confirm_required":
      return { status: 422, code: "validation", message: "confirm must be true", field: "confirm", reason: "validation" };
    case "not_found":
      return { status: 404, code: "not_found", message: "no such note", reason: "not_found" };
    case "pending":
      return { status: 503, code: "pending", message: "the note is still being indexed; retry shortly", retryAfterS: error.retryAfterS, reason: "pending" };
    case "unavailable":
      return {
        status: 503,
        code: "unavailable",
        message: "the note could not be queued; repeat the same command",
        retryAfterS: error.retryAfterS,
        // The identical command, verbatim (R15).
        suggestedNext: key === undefined ? [] : [`repeat the identical request for key ${key}`],
        reason: "unavailable",
      };
    default:
      return inputFailure(error);
  }
}

/** The metric side of a failed use case (shared by the HTTP edge and the MCP memory adapter). */
export function recordNoteError(metrics: NotesMetrics, error: NoteError): void {
  metrics.rejected(failureFromNoteError(error).reason);
  if (error.kind === "possible_secret") metrics.secretRejected();
  else if (error.kind === "limit_reached") metrics.limitReached(error.code === "note_limit_reached" ? "tenant" : "author");
  else if (error.kind === "inbox_backlog") metrics.inboxBacklog();
  else if (error.kind === "unavailable") metrics.pushError();
}

async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) throw new HttpFailure(tooLarge(max));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > max) throw new HttpFailure(tooLarge(max));
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const tooLarge = (max: number): Failure => ({ status: 413, code: "too_large", message: `request body exceeds ${max} bytes`, reason: "too_large" });

/** Strict: valid UTF-8 (no BOM), valid JSON, and the top level must be an object. */
function parseStrictJson(raw: Buffer): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    throw new HttpFailure({ status: 400, code: "invalid_json", message: "body is not valid UTF-8", reason: "invalid_json" });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpFailure({ status: 400, code: "invalid_json", message: "body is not valid JSON", reason: "invalid_json" });
  }
}

/** Splits the optional per-note `ttl_days` off a remember body; the value is validated by RememberNote (integer 1..MAX_TTL_DAYS). */
function splitTtl(raw: unknown): { payload: unknown; ttlDays?: unknown } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("ttl_days" in raw)) return { payload: raw };
  const { ttl_days: ttlDays, ...payload } = raw as Record<string, unknown>;
  return { payload, ttlDays };
}

function requireJsonContentType(req: IncomingMessage): void {
  const header = req.headers["content-type"];
  const [type, ...params] = (typeof header === "string" ? header : "").split(";").map((p) => p.trim().toLowerCase());
  const charsetOk = params.every((p) => !p.startsWith("charset=") || p === "charset=utf-8");
  if (type !== "application/json" || !charsetOk) {
    throw new HttpFailure({ status: 415, code: "unsupported_media_type", message: "Content-Type must be application/json", reason: "unsupported_media_type" });
  }
}

type Route =
  | { kind: "list" }
  | { kind: "forget_all" }
  | { kind: "note"; key: string }
  | { kind: "health" }
  | { kind: "unknown" };

// The collection path is the GET-only list route; only a DELETE on it is the bulk-forget route kind.
function route(pathname: string, method: string): Route {
  if (pathname === "/health") return { kind: "health" };
  if (pathname === NOTES_PATH_PREFIX) return method === "DELETE" ? { kind: "forget_all" } : { kind: "list" };
  if (pathname.startsWith(`${NOTES_PATH_PREFIX}/`)) {
    try {
      return { kind: "note", key: decodeURIComponent(pathname.slice(NOTES_PATH_PREFIX.length + 1)) };
    } catch {
      // A malformed escape cannot be a valid key; hand the raw text to key validation (422 on `key`).
      return { kind: "note", key: pathname.slice(NOTES_PATH_PREFIX.length + 1) };
    }
  }
  return { kind: "unknown" };
}

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

interface Caller {
  tenantId: string;
  authorUuid: string;
  displayName: string;
}

function parseListQuery(url: URL): { scope: "mine" | "team"; limit?: number; cursor?: string } {
  const scope = url.searchParams.get("scope") ?? "mine";
  if (scope !== "mine" && scope !== "team") {
    throw new HttpFailure({ status: 422, code: "validation", message: "scope must be mine or team", field: "scope", reason: "validation" });
  }
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null && !/^\d{1,6}$/.test(rawLimit)) {
    throw new HttpFailure({ status: 422, code: "validation", message: "limit must be an integer", field: "limit", reason: "validation" });
  }
  const cursor = url.searchParams.get("cursor");
  return { scope, ...(rawLimit !== null && { limit: Number(rawLimit) }), ...(cursor !== null && { cursor }) };
}

export function createNotesServer(deps: NotesServerDeps, options: NotesServerOptions = {}): { server: Server; close: () => Promise<void> } {
  const metrics = deps.metrics ?? noopNotesMetrics;
  const logger = deps.logger ?? noopLogger;
  const trustedProxyCount = options.trustedProxyCount ?? 0;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_REQUEST_BODY_BYTES;

  async function authenticate(req: IncomingMessage, ip: string): Promise<{ caller: Caller; credentialKey: string }> {
    // R9c: a client that keeps failing is refused before the token-hash lookup is ever reached.
    if (deps.failureLimiter.isBlocked(ip)) {
      metrics.rateLimited("ip");
      throw new HttpFailure({ status: 429, code: "rate_limited", message: "too many failed attempts", retryAfterS: deps.failureLimiter.retryAfterS(ip), reason: "rate_limited" });
    }
    const header = req.headers.authorization;
    const token = typeof header === "string" ? BEARER.exec(header)?.[1] : undefined;
    const unauthenticated = (): HttpFailure => new HttpFailure({ status: 401, code: "unauthenticated", message: "missing, invalid or expired credential", reason: "unauthenticated" });
    if (token === undefined) {
      deps.failureLimiter.recordFailure(ip);
      throw unauthenticated();
    }
    const auth = await deps.authenticator.authenticate(token);
    if (!auth.ok) {
      if (auth.reason === "tenant_unusable") {
        throw new HttpFailure({ status: 403, code: "tenant_unusable", message: "this tenant cannot use notes", reason: "tenant_unusable" });
      }
      deps.failureLimiter.recordFailure(ip);
      throw unauthenticated();
    }
    return { caller: { tenantId: auth.tenantId, authorUuid: auth.authorUuid, displayName: auth.displayName }, credentialKey: hashToken(token) };
  }

  function limitRates(caller: Caller, credentialKey: string): void {
    const limited = (scope: "credential" | "tenant"): HttpFailure => {
      metrics.rateLimited(scope);
      return new HttpFailure({ status: 429, code: "rate_limited", message: "rate limit exceeded", retryAfterS: RATE_LIMIT_RETRY_AFTER_S, reason: "rate_limited" });
    };
    if (!deps.credentialLimiter.tryConsume(credentialKey)) throw limited("credential");
    if (!deps.tenantLimiter.tryConsume(caller.tenantId)) throw limited("tenant");
  }

  const respondResult = <T>(res: ServerResponse, result: { ok: true; value: T } | { ok: false; error: NoteError }, key: string | undefined, onOk: (value: T) => void): void => {
    if (result.ok) {
      onOk(result.value);
      return;
    }
    const f = failureFromNoteError(result.error, key);
    recordNoteError(metrics, result.error);
    sendFailure(res, f);
  };

  interface Scope {
    tenantId: string;
    authorUuid: string;
  }

  async function handleForgetAll(url: URL, res: ServerResponse, caller: Caller, scopeIds: Scope): Promise<void> {
    // Only the literal `confirm=true` confirms; anything else touches nothing (400 before the use case runs).
    const confirm = url.searchParams.get("confirm") === "true";
    if (!confirm) {
      metrics.forgetAll("denied", "user");
      logger.warn("agent_notes.forget_all_denied", { tenantId: caller.tenantId, author: caller.authorUuid, reason: "confirm_required", via: "http" });
      throw new HttpFailure({ status: 400, code: "confirm_required", message: "pass ?confirm=true to forget all your notes", field: "confirm", reason: "validation" });
    }
    respondResult(res, await deps.forgetAll.execute({ ...scopeIds, confirm, via: "http" }), undefined, (v) =>
      sendJson(res, 202, {
        status: v.status,
        requested: v.requested,
        pending_dropped: v.pendingDropped,
        ...(v.remaining && { remaining: true, retry_after_s: v.retryAfterS }),
        suggested_next: v.remaining ? ["repeat the identical command to finish"] : ["knowhow-axi notes"],
      }),
    );
    return;
  }

  async function handleList(url: URL, res: ServerResponse, scopeIds: Scope): Promise<void> {
    const q = parseListQuery(url);
    respondResult(res, await deps.listNotes.execute({ ...scopeIds, ...q }), undefined, (l) =>
      sendJson(res, 200, {
        count_total: l.countTotal,
        count_mine: l.countMine,
        cap_tenant: l.capTenant,
        cap_author: l.capAuthor,
        items: l.items.map((i) => ({ id: i.id, key: i.key, title: i.title, author: i.author, updated_at: i.updatedAt, visibility: i.visibility, ...(i.groupId !== undefined && { group_id: i.groupId }), ...(i.groupName !== undefined && { group_name: i.groupName }) })),
        has_more: l.hasMore,
        ...(l.cursor !== undefined && { cursor: l.cursor }),
        visibility_floor: l.visibilityFloor,
        ...(l.countTotal === 0 && { suggested_next: ["knowhow-axi remember <key> --title <title> --body <text>"] }),
      }),
    );
  }

  async function handleKeyed(req: IncomingMessage, res: ServerResponse, caller: Caller, scopeIds: Scope, key: string): Promise<void> {
    const method = req.method ?? "GET";
    if (method === "GET") {
      respondResult(res, await deps.getNote.execute({ ...scopeIds, key }), key, (s) =>
        sendJson(res, 200, {
          key,
          state: s.state,
          ...(s.state === "indexed" && { title: s.title, updated_at: s.updatedAt, visibility: s.visibility, ...(s.groupId !== undefined && { group_id: s.groupId }) }),
          ...(s.state === "parked" && s.reason !== undefined && { reason: s.reason }),
        }),
      );
      return;
    }
    if (method === "DELETE") {
      respondResult(res, await deps.forget.execute({ ...scopeIds, key }), key, (v) => {
        metrics.forgotten(v.visibility);
        sendJson(res, 202, { status: v.status, key: v.key });
      });
      return;
    }

    // PUT
    requireJsonContentType(req);
    const raw = parseStrictJson(await readBody(req, maxBodyBytes));
    // Per-note lifetime (review F4): `ttl_days` is metadata, not a note field, so it is split off before the strict field grammar.
    // visibility and group are deliberately NOT accepted here: promotion (org or group) is MCP-only, behind the memory_write capability (R20); a body `visibility` stays unknown_field.
    const { payload, ttlDays } = splitTtl(raw);
    respondResult(res, await deps.remember.execute({ ...scopeIds, authorDisplayName: caller.displayName, key, payload, ...(ttlDays !== undefined && { ttlDays: ttlDays as number }) }), key, (v) => {
      metrics.accepted(v.visibility);
      const p = (payload ?? {}) as { disputes?: unknown; paths?: unknown };
      if (Array.isArray(p.disputes) && p.disputes.length > 0) metrics.disputesWritten();
      if (Array.isArray(p.paths) && p.paths.length > 0) metrics.anchoredWritten();
      sendJson(res, 202, {
        status: v.status,
        key: v.key,
        visibility: v.visibility,
        ...(v.groupId !== undefined && { group_id: v.groupId }),
        expected_searchable_within_s: EXPECTED_SEARCHABLE_WITHIN_S,
        visibility_floor: "internal",
        // nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format
        next: [`knowhow-axi notes ${v.key}`, "knowhow-axi search <query> --repo <repo>", `knowhow-axi forget ${v.key}`],
      });
    });
  }

  /** Type guard: when false the response (health, 404 or 405) has already been sent. */
  function isRoutable(res: ServerResponse, r: ReturnType<typeof route>, method: string): r is Exclude<ReturnType<typeof route>, { kind: "health" | "unknown" }> {
    if (r.kind === "health") {
      sendJson(res, 200, { status: "ok" });
      return false;
    }
    if (r.kind === "unknown") {
      sendJson(res, 404, { error_code: "not_found", message: "unknown route", retryable: false, suggested_next: [] });
      return false;
    }
    const allowed = r.kind === "list" ? ["GET"] : r.kind === "forget_all" ? ["DELETE"] : ["GET", "PUT", "DELETE"];
    if (!allowed.includes(method)) {
      metrics.rejected("method_not_allowed");
      sendJson(res, 405, { error_code: "method_not_allowed", message: `use ${allowed.join(", ")}`, retryable: false, suggested_next: [] }, { allow: allowed.join(", ") });
      return false;
    }

    return true;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://internal");
    const method = req.method ?? "GET";
    const r = route(url.pathname, method);

    if (!isRoutable(res, r, method)) return;

    const ip = clientIpFrom(req, trustedProxyCount);
    const { caller, credentialKey } = await authenticate(req, ip);
    limitRates(caller, credentialKey);
    metrics.tenantSeen(caller.tenantId);
    const scopeIds = { tenantId: caller.tenantId, authorUuid: caller.authorUuid };

    if (r.kind === "forget_all") return handleForgetAll(url, res, caller, scopeIds);
    if (r.kind === "list") return handleList(url, res, scopeIds);
    return handleKeyed(req, res, caller, scopeIds, r.key);
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((cause: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (cause instanceof HttpFailure) {
        metrics.rejected(cause.failure.reason);
        sendFailure(res, cause.failure);
        return;
      }
      // Never echo the cause (it could carry request text); the log has the operator-side detail.
      logger.warn("agent_notes.internal_error", { error: cause instanceof Error ? cause.name : "unknown" });
      sendFailure(res, { status: 500, code: "internal", message: "internal error", reason: "internal" });
    });
  });
  // Explicit, never Node defaults (D9). requestTimeout >= headersTimeout is a Node requirement.
  server.headersTimeout = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = Math.max(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, server.headersTimeout);
  server.keepAliveTimeout = options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;

  // eslint-disable-next-line @typescript-eslint/no-confusing-void-expression -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  return { server, close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))) };
}
