// Unit coverage for webhook-receiver.ts, driven through the real
// `createWebhookReceiverServer` dispatch (fake `ReceiveWebhook`, no TCP
// socket) — mirrors packages/accounts/src/adapters/http/api-key-handlers.test.ts's
// own harness: a fake req/res pair fed directly to the server's "request"
// listener (rule-testing rule 4 — node:http IS the port/SDK boundary here).

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import type { ReceiveWebhookResult } from "../../app/receive-webhook.js";
import { createWebhookReceiverServer, MAX_BODY_BYTES, PayloadTooLargeError, type WebhookReceiverDeps } from "./webhook-receiver.js";
import { DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY } from "./rate-limiter.js";

class FakeResponse extends Writable {
  status: number | undefined;
  headers: Record<string, string> | undefined;
  body = "";
  /** Mirrors real `http.ServerResponse#headersSent` — webhook-receiver.ts's
   *  top-level catch-all checks this before attempting to send a fallback
   *  500, so the fake must track it accurately or that guard is untestable. */
  headersSent = false;

  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.body += chunk.toString();
    callback();
  }
}

interface FakeReqOptions {
  url: string;
  method?: string;
  contentType?: string | null;
  rawBody?: string;
}

function fakeReq(opts: FakeReqOptions): IncomingMessage {
  const chunks = opts.rawBody === undefined ? [] : [Buffer.from(opts.rawBody)];
  const stream = Readable.from(chunks);
  const headers: Record<string, string> = {};
  if (opts.contentType !== null) {
    headers["content-type"] = opts.contentType ?? "application/json";
  }
  return Object.assign(stream, { url: opts.url, method: opts.method ?? "POST", headers }) as unknown as IncomingMessage;
}

async function dispatch(server: ReturnType<typeof createWebhookReceiverServer>["server"], opts: FakeReqOptions): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  listener(fakeReq(opts), res as unknown as ServerResponse);
  await finished;
  return res;
}

/** Bypasses `fakeReq`'s own `method`/`url` defaulting so a test can hand the
 *  listener a request object that's missing those fields entirely — the
 *  `req.url ?? "/"` / `req.method ?? "GET"` defensive fallbacks in
 *  webhook-receiver.ts's `handleRequest` are otherwise never exercised
 *  through `dispatch` (which always supplies both). */
async function dispatchRaw(server: ReturnType<typeof createWebhookReceiverServer>["server"], req: Partial<Pick<IncomingMessage, "url" | "method" | "headers">>): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  const rawReq = Object.assign(Readable.from([]), { headers: {}, ...req }) as unknown as IncomingMessage;
  listener(rawReq, res as unknown as ServerResponse);
  await finished;
  return res;
}

function fakeReceiveWebhook(result: ReceiveWebhookResult): WebhookReceiverDeps["receiveWebhook"] {
  return { execute: vi.fn(async () => result) };
}

const TOKEN_URL = "/webhooks/incoming/abc123";

describe("createWebhookReceiverServer /health, /ready", () => {
  it("answers 200 on /health without touching ReceiveWebhook", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: "/health", method: "GET" });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
    expect(receiveWebhook.execute).not.toHaveBeenCalled();
  });

  it("answers 503 when the injected readinessCheck resolves false", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) }, { readinessCheck: () => Promise.resolve(false) });

    const res = await dispatch(server, { url: "/ready", method: "GET" });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ ready: false });
  });

  it("answers 200 with {ready: true} on /ready using the default always-ready readinessCheck when none is injected", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: "/ready", method: "GET" });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ready: true });
  });

  it("answers 503 when the injected readinessCheck rejects instead of resolving false", async () => {
    const { server } = createWebhookReceiverServer(
      { receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) },
      { readinessCheck: () => Promise.reject(new Error("db down")) },
    );

    const res = await dispatch(server, { url: "/ready", method: "GET" });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ ready: false });
  });

  it("answers a plain 404 for POST /health (route requires GET)", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: "/health", method: "POST" });

    expect(res.status).toBe(404);
  });

  it("answers a plain 404 for POST /ready (route requires GET)", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: "/ready", method: "POST" });

    expect(res.status).toBe(404);
  });

  it("treats a request with no url as the root path (defensive fallback for req.url ?? \"/\")", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatchRaw(server, { url: undefined, method: "GET" });

    expect(res.status).toBe(404);
  });

  it("treats a request with no method as GET (defensive fallback for req.method ?? \"GET\")", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatchRaw(server, { url: "/health", method: undefined });

    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: "ok" });
  });
});

describe("createWebhookReceiverServer — routing", () => {
  it("answers a plain 404 for a path that isn't the webhook route, without any receiver-taxonomy shape", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: "/webhooks/incoming/" });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("answers 404 (not the webhook route) for a path with an extra segment after the token — proves the $ anchor is required", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: `${TOKEN_URL}/extra`, method: "GET" });

    expect(res.status).toBe(404);
  });

  it("answers 404 (not the webhook route) for a path with an extra segment before the token — proves the ^ anchor is required", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: `/prefix${TOKEN_URL}`, method: "GET" });

    expect(res.status).toBe(404);
  });

  it("answers 405 for a non-POST method on the webhook route", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: TOKEN_URL, method: "GET" });

    expect(res.status).toBe(405);
    expect(JSON.parse(res.body)).toEqual({ error: "method_not_allowed" });
  });

  it("answers 415 when Content-Type is not application/json", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: TOKEN_URL, contentType: "text/plain", rawBody: "hi" });

    expect(res.status).toBe(415);
    expect(JSON.parse(res.body)).toEqual({ error: "unsupported_media_type" });
  });

  it("answers 415 when the Content-Type header is missing entirely", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: TOKEN_URL, contentType: null, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(415);
  });

  it("accepts an uppercase/mixed-case Content-Type (case-insensitive match)", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, contentType: "Application/JSON", rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(202);
  });

  it("accepts a Content-Type with a charset suffix (prefix match, not exact equality)", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, contentType: "application/json; charset=utf-8", rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(202);
  });

  it("answers 413 when the body exceeds MAX_BODY_BYTES", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });
    const oversized = "x".repeat(MAX_BODY_BYTES + 1);

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: oversized });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
  });

  it("accepts a body whose size is exactly maxBodyBytes (boundary, not just under it)", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const body = JSON.stringify({ data: {} });
    const { server } = createWebhookReceiverServer({ receiveWebhook }, { maxBodyBytes: body.length });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: body });

    expect(res.status).toBe(202);
  });

  it("treats an empty request body as undefined rather than attempting to JSON.parse it", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: "" });

    expect(res.status).toBe(202);
    expect(receiveWebhook.execute).toHaveBeenCalledWith({ kind: "webhook_token", token: "abc123" }, undefined, "", { "content-type": "application/json" });
  });

  it("sends content-type: application/json and an accurate content-length header on every response", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.headers?.["content-type"]).toBe("application/json");
    expect(res.headers?.["content-length"]).toBe(Buffer.byteLength(res.body));
  });

  it("enforces a smaller injected maxBodyBytes instead of the MAX_BODY_BYTES default", async () => {
    const customCap = 16;
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook }, { maxBodyBytes: customCap });
    const body = JSON.stringify({ data: { id: "1" } });
    expect(body.length).toBeGreaterThan(customCap);
    expect(body.length).toBeLessThan(MAX_BODY_BYTES);

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: body });

    expect(res.status).toBe(413);
    expect(receiveWebhook.execute).not.toHaveBeenCalled();
  });

  it("still accepts that same body at the default MAX_BODY_BYTES cap when no override is supplied", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });
    const body = JSON.stringify({ data: { id: "1" } });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: body });

    expect(res.status).toBe(202);
  });

  it("answers 422 for a body that isn't valid JSON", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: "{not json" });

    expect(res.status).toBe(422);
    expect(JSON.parse(res.body).problems).toEqual([{ field: "body", path: "", problem: "invalid_json" }]);
    expect(receiveWebhook.execute).not.toHaveBeenCalled();
  });

  it("preserves a source id larger than Number.MAX_SAFE_INTEGER exactly, as a string, instead of losing precision to float rounding", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });
    // 9007199254740993 (2^53 + 1) is not representable as a float64 — plain
    // JSON.parse would silently round it down to 9007199254740992, the same
    // value a *different* record's id (9007199254740992 itself) would parse
    // to, causing one webhook-ingested document to overwrite the other.
    const rawBody = '{"id":9007199254740993,"other":9007199254740992}';

    const res = await dispatch(server, { url: TOKEN_URL, rawBody });

    expect(res.status).toBe(202);
    expect(receiveWebhook.execute).toHaveBeenCalledWith(
      { kind: "webhook_token", token: "abc123" },
      { id: "9007199254740993", other: "9007199254740992" },
      rawBody,
      { "content-type": "application/json" },
    );
  });

  it("leaves ordinary small numbers and string content untouched", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });
    const rawBody = '{"id":42,"price":19.99,"note":"call 9007199254740993 for support"}';

    const res = await dispatch(server, { url: TOKEN_URL, rawBody });

    expect(res.status).toBe(202);
    expect(receiveWebhook.execute).toHaveBeenCalledWith(
      { kind: "webhook_token", token: "abc123" },
      { id: 42, price: 19.99, note: "call 9007199254740993 for support" },
      rawBody,
      { "content-type": "application/json" },
    );
  });

  it("accepts a legitimate float whose fractional digits alone exceed Number.MAX_SAFE_INTEGER", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });
    // The fractional part "987654321987654321" read as a bare integer is
    // larger than Number.MAX_SAFE_INTEGER — preserveUnsafeIntegerLiterals
    // must not mistake it for a bare integer literal and re-quote it, since
    // doing so splices a stray `"` into the middle of a valid JSON number
    // and makes the whole body fail to parse.
    const rawBody = '{"value":3.987654321987654321,"id":"abc"}';

    const res = await dispatch(server, { url: TOKEN_URL, rawBody });

    expect(res.status).toBe(202);
    expect(receiveWebhook.execute).toHaveBeenCalledWith(
      { kind: "webhook_token", token: "abc123" },
      { value: 3.987654321987654321, id: "abc" },
      rawBody,
      { "content-type": "application/json" },
    );
  });
});

// Pins the check ordering itself (spec "Request flow": method -> content-type
// -> rate limit -> size -> JSON parse -> ReceiveWebhook, all before the ack),
// each case violating TWO preconditions at once so only the earlier one's
// status can win — a reordering regression would flip these.
describe("createWebhookReceiverServer — precondition check ordering (spec Request flow)", () => {
  it("answers 405, not 415, for a non-POST method that also has a bad Content-Type", async () => {
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });

    const res = await dispatch(server, { url: TOKEN_URL, method: "GET", contentType: "text/plain" });

    expect(res.status).toBe(405);
  });

  it("answers 415, not 429, for a bad Content-Type even when the rate limiter is already exhausted", async () => {
    const rateLimiter = { tryConsume: () => false };
    const { server } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }), rateLimiter });

    const res = await dispatch(server, { url: TOKEN_URL, contentType: "text/plain", rawBody: "hi" });

    expect(res.status).toBe(415);
  });

  it("answers 429, not 413, for an oversized body once the rate limiter is exhausted (rate limit checked before the body is even read)", async () => {
    const rateLimiter = { tryConsume: () => false };
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook, rateLimiter });
    const oversized = "x".repeat(MAX_BODY_BYTES + 1);

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: oversized });

    expect(res.status).toBe(429);
    expect(receiveWebhook.execute).not.toHaveBeenCalled();
  });
});

describe("createWebhookReceiverServer — ReceiveWebhook outcome mapping", () => {
  it("answers 202 on a durably-accepted event, passing the raw token, parsed body, raw body text, and headers through", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });
    const rawBody = JSON.stringify({ data: { id: "1", body: "hi" } });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody });

    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ status: "accepted" });
    expect(receiveWebhook.execute).toHaveBeenCalledWith(
      { kind: "webhook_token", token: "abc123" },
      { data: { id: "1", body: "hi" } },
      rawBody,
      { "content-type": "application/json" },
    );
  });

  // Phase 2 (plan-webhook-completion.md) — signature verification outcome.
  it("answers 422 with a singular problem on a signature_rejected outcome", async () => {
    const receiveWebhook = fakeReceiveWebhook({
      ok: false,
      reason: "signature_rejected",
      problem: "signature_missing",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(422);
    expect(JSON.parse(res.body)).toEqual({ problem: "signature_missing" });
  });

  it("answers 401 uniformly for an unauthenticated outcome", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: false, reason: "unauthenticated" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("answers 422 with the mapping problems on a mapping_error outcome", async () => {
    const receiveWebhook = fakeReceiveWebhook({
      ok: false,
      reason: "mapping_error",
      problems: [{ field: "sourceId", path: "data.id", problem: "missing" }],
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(422);
    expect(JSON.parse(res.body)).toEqual({ problems: [{ field: "sourceId", path: "data.id", problem: "missing" }] });
  });

  // Phase 1 (plan-webhook-completion.md) — batch payloads.
  it("includes the upserted count in the 202 body on a batch outcome", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "tenant-1", containerRef: "container-1", upserted: 5 });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify([{ data: { id: "1" } }]) });

    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ status: "accepted", upserted: 5 });
  });

  it("omits upserted from the 202 body on a single-object outcome (unchanged pre-Phase-1 shape)", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ status: "accepted" });
  });

  it("answers 422 with a singular problem (not a problems list) on a batch_rejected outcome", async () => {
    const receiveWebhook = fakeReceiveWebhook({
      ok: false,
      reason: "batch_rejected",
      problem: "empty_batch",
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify([]) });

    expect(res.status).toBe(422);
    expect(JSON.parse(res.body)).toEqual({ problem: "empty_batch" });
  });
});

describe("createWebhookReceiverServer — rate limiting", () => {
  it("answers 429 with Retry-After once the injected rate limiter is exhausted, never calling ReceiveWebhook", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const rateLimiter = { tryConsume: () => false };
    const { server } = createWebhookReceiverServer({ receiveWebhook, rateLimiter });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(429);
    expect(res.headers?.["retry-after"]).toBe("1");
    expect(JSON.parse(res.body)).toEqual({ error: "rate_limited" });
    expect(receiveWebhook.execute).not.toHaveBeenCalled();
  });

  it("constructs a default TokenBucketRateLimiter (spec default capacity/refill) driven by the injected now() clock when no rateLimiter is supplied", async () => {
    let currentTime = 0;
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const { server } = createWebhookReceiverServer({ receiveWebhook, now: () => currentTime });

    let lastStatus: number | undefined = 0;
    for (let i = 0; i < DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY; i++) {
      const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(202);

    const exhausted = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    expect(exhausted.status).toBe(429);

    // Advance the injected clock (not real time) far enough to fully refill —
    // proves the default limiter is actually driven by deps.now(), not
    // Date.now(), and that its capacity/refill match the spec constants
    // rather than some other hardcoded values.
    currentTime += 1_000_000;
    const afterRefill = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    expect(afterRefill.status).toBe(202);
  });

  it("calls recordRateLimited with an opaque reference, never the raw token", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const rateLimiter = { tryConsume: () => false };
    const recordRateLimited = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, rateLimiter, metrics: { recordRateLimited } });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(recordRateLimited).toHaveBeenCalledTimes(1);
    const [reference] = recordRateLimited.mock.calls[0] as [string];
    expect(reference).not.toContain("abc123");
  });

  it("keys the rate limiter bucket on an opaque per-token hash, never the raw token or the source connection", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const tryConsume = vi.fn((_key: string) => true);
    const { server } = createWebhookReceiverServer({ receiveWebhook, rateLimiter: { tryConsume } });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(tryConsume).toHaveBeenCalledTimes(1);
    const [key] = tryConsume.mock.calls[0] as [string];
    expect(key).not.toContain("abc123");
    // sha256("abc123") — the exact digest webhook-receiver.ts's tokenRef()
    // computes, proving the key is a deterministic per-token hash rather
    // than some other opaque value (e.g. a per-connection random id).
    expect(key).toBe("6ca13d52ca70c883e0f0bb101e425a89e8624de51db2d2392593af6a84118090");
  });
});

describe("PayloadTooLargeError", () => {
  it("carries a descriptive name and a message referencing MAX_BODY_BYTES", () => {
    const error = new PayloadTooLargeError();

    expect(error.name).toBe("PayloadTooLargeError");
    expect(error.message).toContain(String(MAX_BODY_BYTES));
    expect(error).toBeInstanceOf(Error);
  });
});

describe("createWebhookReceiverServer — close()", () => {
  it("close() resolves and actually stops the server from listening", async () => {
    const { server, close } = createWebhookReceiverServer({ receiveWebhook: fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" }) });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    expect(server.listening).toBe(true);

    await expect(close()).resolves.toBeUndefined();

    expect(server.listening).toBe(false);
  });
});

describe("createWebhookReceiverServer — top-level catch-all (unhandled error reaching the request handler)", () => {
  it("does not attempt to re-send a response when headers were already sent before the error (headersSent guard)", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    const metrics = {
      recordRequest: vi.fn(() => {
        throw new Error("metrics boom");
      }),
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { server } = createWebhookReceiverServer({ receiveWebhook, metrics });

    // respond() calls sendJson() (writing the real 202) BEFORE calling
    // deps.metrics.recordRequest(), so by the time that throws, headers are
    // already sent — the 202 response must survive untouched, not be
    // clobbered by a second, conflicting 500 write.
    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ status: "accepted" });

    errorSpy.mockRestore();
  });

  it("does not throw when deps.metrics is entirely unset and the catch-all runs", async () => {
    const receiveWebhook: WebhookReceiverDeps["receiveWebhook"] = {
      execute: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: "internal_error" });

    errorSpy.mockRestore();
  });

  it("logs the unhandled-error console line with the failure cause", async () => {
    const cause = new Error("boom");
    const receiveWebhook: WebhookReceiverDeps["receiveWebhook"] = { execute: vi.fn(async () => { throw cause; }) };
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { server } = createWebhookReceiverServer({ receiveWebhook });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(errorSpy).toHaveBeenCalledWith("connectors/webhook: unhandled error handling request", cause);

    errorSpy.mockRestore();
  });
});

describe("createWebhookReceiverServer — default request logger (console-based)", () => {
  it("uses console.log below 500 and console.error at/above 500, without a custom logger injected", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const okReceiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    const { server: okServer } = createWebhookReceiverServer({ receiveWebhook: okReceiveWebhook });
    const okRes = await dispatch(okServer, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    expect(okRes.status).toBe(202);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0]?.[0]).toContain('"responseCode":202');
    expect(errorSpy).not.toHaveBeenCalled();

    const failingReceiveWebhook: WebhookReceiverDeps["receiveWebhook"] = {
      execute: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const { server: failingServer } = createWebhookReceiverServer({ receiveWebhook: failingReceiveWebhook });
    const errRes = await dispatch(failingServer, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    expect(errRes.status).toBe(500);
    const outcomeErrorCall = errorSpy.mock.calls.find((call) => typeof call[0] === "string" && call[0].includes("request outcome"));
    expect(outcomeErrorCall?.[0]).toContain('"responseCode":500');

    errorSpy.mockRestore();
    logSpy.mockRestore();
  });
});

describe("createWebhookReceiverServer — metrics/logging never carry the raw token", () => {
  it("recordRequest is called with the response-code class on every outcome", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    const recordRequest = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, metrics: { recordRequest } });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(recordRequest).toHaveBeenCalledWith(202);
  });

  // Covers the full taxonomy (spec "Response codes") — the test above only
  // proved the 202 case despite its own name claiming "every outcome"; each
  // of the other 7 codes gets its own case here so a regression removing
  // recordRequest from any single response path is caught.
  it.each([
    { name: "401 unauthenticated", expectedStatus: 401, opts: { rawBody: JSON.stringify({ data: {} }) }, receiveResult: { ok: false, reason: "unauthenticated" } as const },
    { name: "405 method not allowed", expectedStatus: 405, opts: { method: "GET" } },
    { name: "413 payload too large", expectedStatus: 413, opts: { rawBody: "x".repeat(MAX_BODY_BYTES + 1) } },
    { name: "415 unsupported media type", expectedStatus: 415, opts: { contentType: "text/plain", rawBody: "hi" } },
    { name: "422 invalid JSON", expectedStatus: 422, opts: { rawBody: "{not json" } },
    { name: "429 rate limited", expectedStatus: 429, opts: { rawBody: JSON.stringify({ data: {} }) }, rateLimiter: { tryConsume: () => false } },
    { name: "500 unhandled error", expectedStatus: 500, opts: { rawBody: JSON.stringify({ data: {} }) }, throws: true },
  ])("recordRequest is called with $expectedStatus for $name", async ({ expectedStatus, opts, receiveResult, rateLimiter, throws }) => {
    const receiveWebhook: WebhookReceiverDeps["receiveWebhook"] = throws
      ? { execute: vi.fn(async () => { throw new Error("boom"); }) }
      : fakeReceiveWebhook(receiveResult ?? { ok: true, tenantId: "t", containerRef: "c" });
    const recordRequest = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, rateLimiter, metrics: { recordRequest } });

    const res = await dispatch(server, { url: TOKEN_URL, ...opts });

    expect(res.status).toBe(expectedStatus);
    expect(recordRequest).toHaveBeenCalledWith(expectedStatus);
  });

  it("the injected logger never receives the raw token in its entry", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "tenant-1", containerRef: "container-1" });
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(log).toHaveBeenCalledWith({ responseCode: 202, containerRef: "container-1", tenantId: "tenant-1" });
    expect(JSON.stringify(log.mock.calls[0])).not.toContain("abc123");
  });

  it.each([
    { name: "401 unauthenticated", receiveResult: { ok: false, reason: "unauthenticated" } as const, expectedStatus: 401 },
    {
      name: "422 mapping_error",
      receiveResult: { ok: false, reason: "mapping_error", problems: [], tenantId: "tenant-1", containerRef: "container-1" } as const,
      expectedStatus: 422,
    },
  ])("logs $name without the raw token, through the same shared respond() call site as the 202 path", async ({ receiveResult, expectedStatus }) => {
    const receiveWebhook = fakeReceiveWebhook(receiveResult);
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(expectedStatus);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls[0])).not.toContain("abc123");
  });

  it("logs a 422 mapping_error outcome with containerRef/tenantId context, even though the client-facing body only has problems", async () => {
    const receiveWebhook = fakeReceiveWebhook({
      ok: false,
      reason: "mapping_error",
      problems: [{ field: "sourceId", path: "data.id", problem: "missing" }],
      tenantId: "tenant-1",
      containerRef: "container-1",
    });
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(422);
    expect(JSON.parse(res.body)).toEqual({ problems: [{ field: "sourceId", path: "data.id", problem: "missing" }] });
    expect(log).toHaveBeenCalledWith({ responseCode: 422, containerRef: "container-1", tenantId: "tenant-1" });
  });

  it("logs a 429 rate-limited outcome without the raw token (short-circuits before ReceiveWebhook is ever called)", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const rateLimiter = { tryConsume: () => false };
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, rateLimiter, logger: { log } });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(429);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls[0])).not.toContain("abc123");
  });

  it("logs a 415 unsupported-media-type outcome without the raw token (short-circuits before the token is even parsed off the path)", async () => {
    const receiveWebhook = fakeReceiveWebhook({ ok: true, tenantId: "t", containerRef: "c" });
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    const res = await dispatch(server, { url: TOKEN_URL, contentType: "text/plain", rawBody: "hi" });

    expect(res.status).toBe(415);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls[0])).not.toContain("abc123");
  });
});

describe("createWebhookReceiverServer — 500 logging carries an attempt count (spec Observability: \"attempt count for 5xx-retried requests\")", () => {
  it("logs attemptCount: 1 on the first 500 for a token, without the raw token", async () => {
    const receiveWebhook: WebhookReceiverDeps["receiveWebhook"] = {
      execute: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(500);
    expect(log).toHaveBeenCalledWith({ responseCode: 500, attemptCount: 1 });
    expect(JSON.stringify(log.mock.calls[0])).not.toContain("abc123");
  });

  it("increments attemptCount on successive 500s for the same token", async () => {
    const receiveWebhook: WebhookReceiverDeps["receiveWebhook"] = {
      execute: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(500);
    expect(log).toHaveBeenNthCalledWith(1, { responseCode: 500, attemptCount: 1 });
    expect(log).toHaveBeenNthCalledWith(2, { responseCode: 500, attemptCount: 2 });
    expect(log).toHaveBeenNthCalledWith(3, { responseCode: 500, attemptCount: 3 });
  });

  it("resets the attempt count once the token goes on to succeed with a 202", async () => {
    let shouldFail = true;
    const receiveWebhook: WebhookReceiverDeps["receiveWebhook"] = {
      execute: vi.fn(async () => {
        if (shouldFail) {
          throw new Error("boom");
        }
        return { ok: true, tenantId: "tenant-1", containerRef: "container-1" } as const;
      }),
    };
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    expect(log).toHaveBeenNthCalledWith(1, { responseCode: 500, attemptCount: 1 });

    shouldFail = false;
    const successRes = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    expect(successRes.status).toBe(202);

    shouldFail = true;
    const res = await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });

    expect(res.status).toBe(500);
    expect(log).toHaveBeenNthCalledWith(3, { responseCode: 500, attemptCount: 1 });
  });

  it("keeps separate attempt counts per token", async () => {
    const receiveWebhook: WebhookReceiverDeps["receiveWebhook"] = {
      execute: vi.fn(async () => {
        throw new Error("boom");
      }),
    };
    const log = vi.fn();
    const { server } = createWebhookReceiverServer({ receiveWebhook, logger: { log } });

    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    await dispatch(server, { url: TOKEN_URL, rawBody: JSON.stringify({ data: {} }) });
    const otherTokenRes = await dispatch(server, { url: "/webhooks/incoming/xyz789", rawBody: JSON.stringify({ data: {} }) });

    expect(otherTokenRes.status).toBe(500);
    expect(log).toHaveBeenNthCalledWith(3, { responseCode: 500, attemptCount: 1 });
  });
});
