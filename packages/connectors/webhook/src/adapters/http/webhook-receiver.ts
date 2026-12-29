// The webhook receiver (spec-webhook-connector.md "Request flow" / "Response
// codes"): `POST /webhooks/incoming/{webhookToken}`. Mirrors
// packages/accounts/src/adapters/http/accounts-http-server.ts's
// `createAccountsServer(deps, options)` factory shape line for line: a
// dedicated `node:http` `createServer(...)`, returned for the caller to
// `.listen(port)` on — NOT mounted as a sub-route on a shared server. This
// file does NOT itself start a listener (a later composition-root phase
// mounts the returned `server` on its own dedicated port, per
// spec-modules.md's "HTTP surface topology").
//
// Enforces every synchronous, caller-actionable check (method/content-type/
// size caps, per-token rate limit, JSON well-formedness, the array-body
// non-goal) BEFORE calling `ReceiveWebhook` — "Everything actionable by the
// caller ... fails synchronously, before the ack" (spec "Request flow").
// `ReceiveWebhook` itself never sees a raw request or produces an HTTP
// status (rule 4) — this file is the ONLY place that maps its plain result
// to the exact status/body table in "Response codes".

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";

import type { MappingProblem } from "../../domain/payload-mapper.js";
import type { ReceiveWebhook } from "../../app/receive-webhook.js";
import { DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY, DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND, TokenBucketRateLimiter } from "./rate-limiter.js";

/** spec-webhook-connector.md "Rate limiting / abuse": "Body size cap: default
 *  1 MiB (413)". */
export const MAX_BODY_BYTES = 1_048_576;

/** Thrown by {@link readBoundedBody} once the accumulated body exceeds
 *  {@link MAX_BODY_BYTES} — a typed signal, never an HTTP status itself
 *  (architecture rule 4), mirroring `accounts/adapters/http`'s own
 *  `PayloadTooLargeError`. */
export class PayloadTooLargeError extends Error {
  constructor() {
    super(`connectors/webhook adapters/http: request body exceeds MAX_BODY_BYTES (${MAX_BODY_BYTES})`);
    this.name = "PayloadTooLargeError";
  }
}

async function readBoundedBody(req: IncomingMessage, maxBodyBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    totalBytes += buf.length;
    if (totalBytes > maxBodyBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** `POST /webhooks/incoming/{webhookToken}` — the token is a URL path
 *  segment, the lowest common denominator every candidate tool supports
 *  (spec "Auth"). Returns `null` for anything else, including a bare
 *  `/webhooks/incoming/` with no token segment. */
function extractWebhookToken(pathname: string): string | null {
  const match = /^\/webhooks\/incoming\/([^/]+)$/.exec(pathname);
  const token = match?.[1];
  return token !== undefined && token.length > 0 ? decodeURIComponent(token) : null;
}

/** Never the raw token, anywhere a value derived from it might reach a log
 *  line or a metrics label (spec "Security posture": "the receiver must
 *  redact the path segment in access/error logs"; "Observability": the
 *  `_rate_limited_total` counter is "labeled by token") — this opaque,
 *  one-way digest is what both the rate-limiter bucket key and the
 *  rate-limited metric's token label actually use. */
function tokenRef(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The exact response-code taxonomy this receiver ever answers with (spec
 *  "Response codes") — used as the label for `recordRequest` below, so a
 *  dashboard panel maps 1:1 onto that table with no separate mapping to
 *  maintain (spec "Observability"). */
export type WebhookResponseCode = 202 | 401 | 405 | 413 | 415 | 422 | 429 | 500;

/** Injected, plain callbacks (this repo's established composition-root-owned
 *  OTel convention — see `packages/llm-usage`'s `InstrumentedChatModel` and
 *  `accounts-http-server.ts`'s own `Meter`-backed counters) — this module
 *  never imports `@opentelemetry/api` itself; a later composition-root phase
 *  supplies the real `Counter`-backed callbacks. */
export interface WebhookReceiverMetrics {
  /** One call per request outcome, per spec's
   *  `connectors_webhook_requests_total` counter. */
  recordRequest?(responseCodeClass: WebhookResponseCode): void;
  /** One call per `429`, per spec's `connectors_webhook_rate_limited_total`
   *  counter — labeled by an opaque, non-secret token reference (see
   *  `tokenRef` above), never the raw token. */
  recordRateLimited?(tokenReference: string): void;
}

/** One structured log line per request outcome (spec "Observability" —
 *  "Logging"): response code, `containerRef` (only once known — `undefined`
 *  for outcomes that never reach container lookup), `tenantId` (likewise),
 *  attempt count for 5xx paths — how many consecutive `500`s this same
 *  token has produced in a row, i.e. what number retry-on-5xx attempt this
 *  is (spec: "attempt count for 5xx-retried requests"); `undefined` for
 *  every non-500 outcome, and for a 500 whose token couldn't even be parsed
 *  off the path. NEVER the raw token. Injected so a composition-root phase
 *  can route this through its real structured-logging setup instead of
 *  `console.log`; defaults to `console.log`/`console.error` (5xx) when
 *  omitted, so this module is still fully usable/testable standalone. */
export interface WebhookRequestLogger {
  log(entry: { responseCode: WebhookResponseCode; containerRef?: string; tenantId?: string; attemptCount?: number }): void;
}

/** Per-server-instance, in-memory, keyed by the same opaque `tokenRef` the
 *  rate limiter and `_rate_limited_total` metric already use — never the raw
 *  token. Same v1 judgment call as `TokenBucketRateLimiter`'s own bucket map
 *  (this file's rate-limiter.ts header comment): single-process, no
 *  eviction, unbounded key growth is an accepted risk already taken for the
 *  rate-limiter's bucket map. Counts consecutive `500`s for a token; reset to
 *  0 (deleted) the moment that token produces a `202`, so a transient blip
 *  followed by recovery doesn't inflate the count forever. */
function bumpConsecutive5xx(counts: Map<string, number>, ref: string): number {
  const next = (counts.get(ref) ?? 0) + 1;
  counts.set(ref, next);
  return next;
}

function resetConsecutive5xx(counts: Map<string, number>, ref: string | undefined): void {
  if (ref !== undefined) {
    counts.delete(ref);
  }
}

const defaultLogger: WebhookRequestLogger = {
  log(entry) {
    const line = JSON.stringify(entry);
    if (entry.responseCode >= 500) {
      // eslint-disable-next-line no-console
      console.error(`connectors/webhook: request outcome ${line}`);
    } else {
      // eslint-disable-next-line no-console
      console.log(`connectors/webhook: request outcome ${line}`);
    }
  },
};

export interface WebhookReceiverDeps {
  receiveWebhook: Pick<ReceiveWebhook, "execute">;
  /** Defaults to a real `TokenBucketRateLimiter` at spec defaults when
   *  omitted — never a no-op stub (mirrors `createAccountsServer`'s own
   *  convention). */
  rateLimiter?: { tryConsume(key: string): boolean };
  metrics?: WebhookReceiverMetrics;
  logger?: WebhookRequestLogger;
  /** Clock seam for the default rate limiter's construction (rule-testing
   *  rule 6) — irrelevant if `rateLimiter` is supplied directly. */
  now?: () => number;
}

export interface WebhookReceiverServerOptions {
  /** `GET /ready` returns 200 only once this resolves `true` — mirrors every
   *  other dedicated-listener surface in this repo (`createAccountsServer`,
   *  `createWikiServer`). Defaults to always-ready. */
  readinessCheck?: () => Promise<boolean>;
  /** Overrides {@link MAX_BODY_BYTES} for this server instance — e.g. wired
   *  from `CONNECTORS_WEBHOOK_BODY_SIZE_CAP_BYTES` at the composition root.
   *  Defaults to {@link MAX_BODY_BYTES} when omitted. */
  maxBodyBytes?: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

const INVALID_JSON_PROBLEM: MappingProblem = { field: "body", path: "", problem: "invalid_json" };

/** Matches either a complete JSON string literal (left untouched, so nothing
 *  inside quotes is ever considered) or a bare integer literal neither
 *  preceded by a decimal point nor followed by a decimal point/exponent
 *  character (so floats/exponents, which are already inexact, are never
 *  touched — this includes the fractional digits *after* a `.`, which are
 *  themselves a bare digit run with nothing after them but are not a bare
 *  integer literal). Used only to decide which bare integers
 *  `preserveUnsafeIntegerLiterals` re-quotes. */
const JSON_STRING_OR_BARE_INTEGER_REGEX = /"(?:[^"\\]|\\.)*"|(?<![.\d])-?\d+(?![.eE\d])/g;

/**
 * `payload-mapper.ts`'s `sourceId`/`title`/`sourceUrl` mapping accepts a
 * number and stringifies it (spec "Field mapping": "numbers are stringified
 * — no-code tools routinely emit numeric ids"). Plain `JSON.parse` decodes
 * every bare numeric literal as an IEEE-754 double, which silently loses
 * precision beyond `Number.MAX_SAFE_INTEGER` (2^53) — two distinct large
 * source ids (e.g. 64-bit/snowflake-style ids a no-code tool emits
 * unquoted) can round to the identical double, so `String(raw)` for both
 * produces the same `sourceId`, and one caller's document silently
 * overwrites another's via `indexing/`'s `(tenant, source, source_id)`
 * upsert key. Re-quoting the literal in the raw text before `JSON.parse`
 * preserves the exact original digits losslessly as a string instead —
 * exactly the shape `payload-mapper.ts` already accepts, so no downstream
 * change is needed. Values legitimately used as JSON string content are
 * skipped by the same regex pass (see `JSON_STRING_OR_BARE_INTEGER_REGEX`).
 */
export function preserveUnsafeIntegerLiterals(rawText: string): string {
  return rawText.replace(JSON_STRING_OR_BARE_INTEGER_REGEX, (match) => {
    if (match.startsWith('"')) {
      return match;
    }
    return Number.isSafeInteger(Number(match)) ? match : `"${match}"`;
  });
}

export function createWebhookReceiverServer(deps: WebhookReceiverDeps, options: WebhookReceiverServerOptions = {}): { server: Server; close: () => Promise<void> } {
  const readinessCheck = options.readinessCheck ?? (() => Promise.resolve(true));
  const maxBodyBytes = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const clock = deps.now ?? (() => Date.now());
  const rateLimiter =
    deps.rateLimiter ??
    new TokenBucketRateLimiter({ capacity: DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY, refillPerSecond: DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SECOND }, clock);
  const logger = deps.logger ?? defaultLogger;
  const consecutive5xxByToken = new Map<string, number>();

  const httpServer = createServer((req, res) => {
    handleRequest(req, res, deps, { rateLimiter, logger, readinessCheck, maxBodyBytes, consecutive5xxByToken }).catch((cause: unknown) => {
      // This is the last-resort handler — a failure inside it (e.g. an
      // injected metrics/logger callback throwing) must never itself become
      // an unhandled rejection that could take the process down; that's
      // exactly the failure mode this handler exists to guard against.
      try {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "internal_error" });
        }
        const token = extractWebhookToken(new URL(req.url ?? "/", "https://internal").pathname);
        const ref = token === null ? undefined : tokenRef(token);
        const attemptCount = ref === undefined ? undefined : bumpConsecutive5xx(consecutive5xxByToken, ref);
        deps.metrics?.recordRequest?.(500);
        logger.log({ responseCode: 500, attemptCount });
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: unhandled error handling request", cause);
      } catch (secondaryCause) {
        // eslint-disable-next-line no-console
        console.error("connectors/webhook: error while handling an unhandled error", secondaryCause);
      }
    });
  });

  return {
    server: httpServer,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface RequestHandlingConfig {
  rateLimiter: { tryConsume(key: string): boolean };
  logger: WebhookRequestLogger;
  readinessCheck: () => Promise<boolean>;
  maxBodyBytes: number;
  consecutive5xxByToken: Map<string, number>;
}

/** Extracted from `handleRequest` (S3776): reads the bounded request body
 *  and parses it as JSON, sending the appropriate error response itself and
 *  returning `null` for either failure mode (body too large, invalid JSON)
 *  so the caller just returns on `null`. */
async function readAndParseBody(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WebhookReceiverDeps,
  logger: WebhookRequestLogger,
  maxBodyBytes: number,
): Promise<{ body: unknown; rawText: string } | null> {
  let rawText: string;
  try {
    rawText = await readBoundedBody(req, maxBodyBytes);
  } catch (cause) {
    if (cause instanceof PayloadTooLargeError) {
      respond(res, deps, logger, 413, { error: "payload_too_large" });
      return null;
    }
    throw cause;
  }

  let body: unknown;
  try {
    body = rawText.length === 0 ? undefined : JSON.parse(preserveUnsafeIntegerLiterals(rawText));
  } catch {
    respond(res, deps, logger, 422, { problems: [INVALID_JSON_PROBLEM] });
    return null;
  }
  return { body, rawText };
}

/** Extracted from `handleRequest` (S3776): maps a `ReceiveWebhook.execute`
 *  result to the exact status/body table in spec "Response codes" and sends
 *  it — the only place outside `handleRequest` itself that calls `respond`
 *  for the post-`ReceiveWebhook` outcomes. */
function respondToReceiveResult(
  res: ServerResponse,
  deps: WebhookReceiverDeps,
  logger: WebhookRequestLogger,
  consecutive5xxByToken: Map<string, number>,
  ref: string,
  result: Awaited<ReturnType<ReceiveWebhook["execute"]>>,
): void {
  if (result.ok) {
    resetConsecutive5xx(consecutive5xxByToken, ref);
    // `upserted` grows the 202 body additively (plan-webhook-completion.md
    // Phase 1) — only present on a batch/manifest outcome, omitted (not
    // `undefined`) for a single-object body, matching the pre-Phase-1
    // response shape. `reconciliation` (Phase 4) is additive again — present
    // ONLY on a manifest outcome (`{"status":"accepted","upserted":N,
    // "reconciliation":"scheduled"}`), never on a batch/single-object one.
    const body: Record<string, unknown> = { status: "accepted" };
    if (result.upserted !== undefined) {
      body.upserted = result.upserted;
    }
    if (result.reconciliation !== undefined) {
      body.reconciliation = result.reconciliation;
    }
    respond(res, deps, logger, 202, body, undefined, { containerRef: result.containerRef, tenantId: result.tenantId });
    return;
  }
  if (result.reason === "unauthenticated") {
    respond(res, deps, logger, 401, { error: "unauthenticated" });
    return;
  }
  if (result.reason === "batch_rejected" || result.reason === "signature_rejected" || result.reason === "manifest_rejected") {
    respond(res, deps, logger, 422, { problem: result.problem }, undefined, { containerRef: result.containerRef, tenantId: result.tenantId });
    return;
  }
  respond(res, deps, logger, 422, { problems: result.problems }, undefined, { containerRef: result.containerRef, tenantId: result.tenantId });
}

/** Answers GET /health and /ready; returns true when it did. */
async function answerProbe(res: ServerResponse, pathname: string, method: string, readinessCheck: () => Promise<boolean>): Promise<boolean> {
  if (method !== "GET") {
    return false;
  }
  if (pathname === "/health") {
    sendJson(res, 200, { status: "ok" });
    return true;
  }
  if (pathname === "/ready") {
    const ready = await readinessCheck().catch(() => false);
    sendJson(res, ready ? 200 : 503, { ready });
    return true;
  }
  return false;
}

/** Returns the webhook token when the request should proceed, else null after responding. */
async function routeRequest(req: IncomingMessage, res: ServerResponse, deps: WebhookReceiverDeps, config: RequestHandlingConfig): Promise<string | null> {
  const { logger, readinessCheck } = config;
  const url = new URL(req.url ?? "/", "https://internal");
  const method = req.method ?? "GET";

  if (await answerProbe(res, url.pathname, method, readinessCheck)) {
    return null;
  }

  const token = extractWebhookToken(url.pathname);
  if (token === null) {
    // Not this route at all — a plain 404, never one of the receiver's own
    // taxonomy codes (no metrics/logging emitted), same posture as the
    // CONNECTORS_WEBHOOK_ENABLED kill switch's "never registered -> plain 404".
    sendJson(res, 404, { error: "not_found" });
    return null;
  }

  // Step 1 (spec "Request flow"): method/content-type caps, BEFORE any
  // Credential/ReceiveWebhook call.
  if (method !== "POST") {
    respond(res, deps, logger, 405, { error: "method_not_allowed" });
    return null;
  }
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string" || !contentType.toLowerCase().startsWith("application/json")) {
    respond(res, deps, logger, 415, { error: "unsupported_media_type" });
    return null;
  }
  return token;
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, deps: WebhookReceiverDeps, config: RequestHandlingConfig): Promise<void> {
  const { rateLimiter, logger, maxBodyBytes, consecutive5xxByToken } = config;
  const token = await routeRequest(req, res, deps, config);
  if (token === null) {
    return;
  }

  const ref = tokenRef(token);
  if (!rateLimiter.tryConsume(ref)) {
    deps.metrics?.recordRateLimited?.(ref);
    respond(res, deps, logger, 429, { error: "rate_limited" }, { "retry-after": "1" });
    return;
  }

  const parsed = await readAndParseBody(req, res, deps, logger, maxBodyBytes);
  if (parsed === null) {
    return;
  }
  const { body, rawText } = parsed;

  // Steps 2-5 (spec "Request flow"): Credential normalization ->
  // IdentityResolver -> container lookup -> [Phase 2: signature verification]
  // -> PayloadMapper -> IngestPushEvent. `rawText`/`req.headers` are threaded
  // through here (plan-webhook-completion.md Phase 2) — `rawText` is the
  // ORIGINAL unparsed body `readBoundedBody` already produced above, distinct
  // from `body` (parsed just above for the JSON-well-formedness check); never
  // logged verbatim anywhere in this file, same "never the raw token" rule
  // this file already applies to the path token.
  const result = await deps.receiveWebhook.execute({ kind: "webhook_token", token }, body, rawText, req.headers);
  respondToReceiveResult(res, deps, logger, consecutive5xxByToken, ref, result);
}

function respond(
  res: ServerResponse,
  deps: WebhookReceiverDeps,
  logger: WebhookRequestLogger,
  status: WebhookResponseCode,
  body: unknown,
  extraHeaders?: Record<string, string>,
  logContext?: { containerRef?: string; tenantId?: string },
): void {
  sendJson(res, status, body, extraHeaders);
  deps.metrics?.recordRequest?.(status);
  logger.log({ responseCode: status, containerRef: logContext?.containerRef, tenantId: logContext?.tenantId });
}
