// Contract tier (rule-testing rule 7: unit, nothing real behind it): the real `node:http` listener with the REAL
// use cases over in-memory fakes at the ports. Covers the spec's status -> error_code table (D10), uniform 401,
// the failure limiter running before the key lookup, client-IP derivation, strict parsing and the edge metrics.
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_NOTES_LIMITS } from "../../app/config.js";
import { ForgetAllNotes } from "../../app/forget-all-notes.js";
import { ForgetNote } from "../../app/forget-note.js";
import { GetNote } from "../../app/get-note.js";
import { ListNotes } from "../../app/list-notes.js";
import { RememberNote } from "../../app/remember-note.js";
import { FakeNotes, ME, OTHER, TENANT } from "../../app/test-support.js";
import { InvalidNoteCursorError } from "../../domain/ports.js";
import type { NotesAuthResult } from "../identity/agent-key-authenticator.js";
import { FailureLimiter } from "./failure-limiter.js";
import type { NotesMetrics } from "../../domain/notes-metrics.js";
import { createNotesServer, EXPECTED_SEARCHABLE_WITHIN_S, type NotesServerOptions } from "./notes-server.js";
import { TokenBucketRateLimiter } from "./rate-limiter.js";

const GOOD = "knk_good";
const tokens: Record<string, NotesAuthResult> = {
  [GOOD]: { ok: true, tenantId: TENANT, authorUuid: ME, displayName: "Ada" },
  knk_other: { ok: true, tenantId: TENANT, authorUuid: OTHER, displayName: "Bo" },
  knk_unusable: { ok: false, reason: "tenant_unusable" },
};

function metricsSpy() {
  const m = {
    accepted: vi.fn(), forgotten: vi.fn(), rejected: vi.fn(), rateLimited: vi.fn(), limitReached: vi.fn(), inboxBacklog: vi.fn(),
    shared: vi.fn(), secretRejected: vi.fn(), captureAccepted: vi.fn(), captureSettingFailed: vi.fn(), pushError: vi.fn(), disputesWritten: vi.fn(), anchoredWritten: vi.fn(), tenantSeen: vi.fn(),
    forgetAll: vi.fn(), expirySweepRun: vi.fn(), expirySweepDuration: vi.fn(), expired: vi.fn(),
    forgetAllRequested: vi.fn(), forgetAllPendingDropped: vi.fn(), ttlApplied: vi.fn(), ttlFallback: vi.fn(), expiryTick: vi.fn(), expiryTickError: vi.fn(), expiryLastTick: vi.fn(), expiryDeferred: vi.fn(), expiryError: vi.fn(),
  };
  return m satisfies NotesMetrics;
}

let closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.map((c) => c()));
  closers = [];
});

async function start(opts: { fake?: FakeNotes; options?: NotesServerOptions; credential?: { capacity: number }; tenant?: { capacity: number }; failure?: { capacity: number }; now?: () => number} = {}) {
  const fake = opts.fake ?? new FakeNotes();
  const metrics = metricsSpy();
  const authenticate = vi.fn(async (token: string): Promise<NotesAuthResult> => tokens[token] ?? { ok: false, reason: "unauthenticated" });
  const now = opts.now ?? (() => 0);
  const deps = {
    authenticator: { authenticate },
    remember: new RememberNote({ pusher: fake, catalog: fake, inbox: fake }),
    forget: new ForgetNote({ pusher: fake, catalog: fake }),
    forgetAll: new ForgetAllNotes({ pusher: fake, pending: fake, catalog: fake, inbox: fake, metrics }),
    getNote: new GetNote({ catalog: fake, inbox: fake }),
    listNotes: new ListNotes({ catalog: fake }),
    credentialLimiter: new TokenBucketRateLimiter({ capacity: opts.credential?.capacity ?? 100, refillPerSecond: 1 }, now),
    tenantLimiter: new TokenBucketRateLimiter({ capacity: opts.tenant?.capacity ?? 100, refillPerSecond: 1 }, now),
    failureLimiter: new FailureLimiter({ capacity: opts.failure?.capacity ?? 10, refillPerSecond: 1 }, now),
    metrics,
  };
  const { server, close } = createNotesServer(deps, opts.options);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(close);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, init: { token?: string | null; body?: string | Buffer; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(init.body !== undefined && { "content-type": "application/json" }), ...init.headers };
    if (init.token !== null) headers.authorization = `Bearer ${init.token ?? GOOD}`;
    const res = await fetch(`${base}${path}`, { method, headers, ...(init.body !== undefined && { body: new Uint8Array(typeof init.body === "string" ? Buffer.from(init.body) : init.body) }) });
    return { status: res.status, headers: res.headers, json: (await res.json()) as Record<string, any> };
  };
  return { fake, metrics, authenticate, call, server };
}

const note = (extra: Record<string, unknown> = {}) => JSON.stringify({ title: "Retry policy", body: "Use jittered backoff.", ...extra });

describe("PUT /v1/notes/{key}", () => {
  it("accepts a note: 202 with the documented body, one push, metrics", async () => {
    const t = await start();
    const r = await t.call("PUT", "/v1/notes/payments/retry-policy", { body: note({ repo: "acme/pay", paths: ["src/a.ts"], disputes: [] }) });
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ status: "accepted", key: "payments/retry-policy", expected_searchable_within_s: EXPECTED_SEARCHABLE_WITHIN_S, visibility: "private", visibility_floor: "internal" });
    expect(r.json.next).toContain("knowhow-axi forget payments/retry-policy");
    expect(t.fake.pushed).toHaveLength(1);
    expect(t.fake.pushed[0]!.event).toMatchObject({ type: "upsert", sourceId: `${ME}/payments/retry-policy`, scopes: ["note:acme/pay"] });
    expect(t.metrics.accepted).toHaveBeenCalledWith("private");
    expect(t.metrics.anchoredWritten).toHaveBeenCalledTimes(1);
    expect(t.metrics.disputesWritten).not.toHaveBeenCalled();
    expect(t.metrics.tenantSeen).toHaveBeenCalledWith(TENANT);
  });

  it("ttl_days in the body is a per-note lifetime, not a note field: it reaches RememberNote and a bad value is a 422", async () => {
    const t = await start();
    const ok = await t.call("PUT", "/v1/notes/life/ttl", { body: note({ ttl_days: 7 }) });
    expect(ok.status).toBe(202);
    expect(t.fake.pushed).toHaveLength(1);
    expect(t.fake.pushed[0]!.event).toMatchObject({ expiresAt: expect.any(String) });
    const bad = await t.call("PUT", "/v1/notes/life/bad", { body: note({ ttl_days: 0 }) });
    expect(bad.status).toBe(422);
    expect(t.fake.pushed).toHaveLength(1);
  });

  it("202 reports private and counts it as private; owner comes from the credential, not the body", async () => {
    const t = await start();
    const r = await t.call("PUT", "/v1/notes/k", { token: "knk_other", body: note() });
    expect(r).toMatchObject({ status: 202, json: { visibility: "private" } });
    expect(t.fake.pushed[0]!.event).toMatchObject({ visibility: "private", ownerSubject: `user:${OTHER}` });
    expect(t.metrics.accepted).toHaveBeenCalledWith("private");
    const spoof = await t.call("PUT", "/v1/notes/k2", { body: note({ visibility: "org" }) });
    expect(spoof).toMatchObject({ status: 422, json: { error_code: "unknown_field", field: "visibility" } });
    expect(t.fake.pushed).toHaveLength(1);
  });

  it("counts a dispute and decodes a percent-encoded key", async () => {
    const t = await start();
    t.fake.seed(TENANT, `${OTHER}/theirs`);
    const r = await t.call("PUT", "/v1/notes/team%2Fmine", { body: note({ repo: "a", disputes: [`${OTHER}/theirs`] }) });
    expect(r.status).toBe(202);
    expect(r.json.key).toBe("team/mine");
    expect(t.metrics.disputesWritten).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a bad key", "/v1/notes/Bad%20Key", note(), 422, "validation", "key"],
    ["a body key", "/v1/notes/k", note({ key: "x" }), 422, "unknown_field", "key"],
    ["an unknown field", "/v1/notes/k", note({ supersedes: ["a"] }), 422, "unknown_field", "supersedes"],
    ["a title with a newline", "/v1/notes/k", note({ title: "a\nb" }), 422, "validation", "title"],
    ["paths without repo", "/v1/notes/k", note({ paths: ["a.ts"] }), 422, "validation", "paths"],
    ["a secret", "/v1/notes/k", note({ body: "AKIAABCDEFGHIJKLMNOP is mine" }), 422, "possible_secret", "body"],
    ["a missing dispute", "/v1/notes/k", note({ repo: "a", disputes: [`${OTHER}/nope`] }), 422, "disputed_not_found", "disputes"],
    ["an over-cap body", "/v1/notes/k", note({ body: "x ".repeat(5000) }), 413, "too_large", "body"],
  ])("%s -> %i %s with the field, retryable false", async (_n, path, body, status, code, field) => {
    const t = await start();
    const r = await t.call("PUT", path, { body });
    expect(r.status).toBe(status);
    expect(r.json).toMatchObject({ error_code: code, field, retryable: false });
    expect(Array.isArray(r.json.suggested_next)).toBe(true);
    expect(t.fake.pushed).toHaveLength(0);
    expect(t.metrics.rejected).toHaveBeenCalledTimes(1);
  });

  it("never echoes the secret text and names only the pattern", async () => {
    const t = await start();
    const r = await t.call("PUT", "/v1/notes/k", { body: note({ body: "token AKIAABCDEFGHIJKLMNOP end" }) });
    expect(JSON.stringify(r.json)).not.toContain("AKIAABCDEFGH");
    expect(r.json.pattern).toEqual(expect.any(String));
    expect(t.metrics.secretRejected).toHaveBeenCalledTimes(1);
  });

  it("413 for a body over the 64 KiB request cap, and for an over-budget rendered note", async () => {
    const t = await start();
    const big = await t.call("PUT", "/v1/notes/k", { body: JSON.stringify({ title: "t", body: "a".repeat(70 * 1024) }) });
    expect(big.status).toBe(413);
    expect(big.json.error_code).toBe("too_large");
    expect(t.fake.pushed).toHaveLength(0);
  });

  it("413 is enforced while streaming when content-length is absent or lies", async () => {
    const t = await start({ options: { maxBodyBytes: 100 } });
    const r = await t.call("PUT", "/v1/notes/k", { body: JSON.stringify({ title: "t", body: "a".repeat(500) }) });
    expect(r.status).toBe(413);
  });

  it("415 for a non-JSON content type, accepts a utf-8 charset parameter", async () => {
    const t = await start();
    const bad = await t.call("PUT", "/v1/notes/k", { body: note(), headers: { "content-type": "text/plain" } });
    expect(bad).toMatchObject({ status: 415, json: { error_code: "unsupported_media_type", retryable: false } });
    const ok = await t.call("PUT", "/v1/notes/k", { body: note(), headers: { "content-type": "application/json; charset=utf-8" } });
    expect(ok.status).toBe(202);
    const latin = await t.call("PUT", "/v1/notes/k2", { body: note(), headers: { "content-type": "application/json; charset=iso-8859-1" } });
    expect(latin.status).toBe(415);
  });

  it.each([
    ["not json", "{nope"],
    ["empty", ""],
    ["a BOM-prefixed document", "\uFEFF" + '{"title":"t","body":"b"}'],
  ])("400 invalid_json for %s", async (_n, body) => {
    const t = await start();
    const r = await t.call("PUT", "/v1/notes/k", { body });
    expect(r).toMatchObject({ status: 400, json: { error_code: "invalid_json", retryable: false } });
  });

  it("400 invalid_json for invalid UTF-8 bytes", async () => {
    const t = await start();
    const r = await t.call("PUT", "/v1/notes/k", { body: Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]) });
    expect(r.status).toBe(400);
  });

  it("a JSON array or scalar body is a 422, never a crash", async () => {
    const t = await start();
    for (const body of ["[]", "7", "null", '"x"']) expect((await t.call("PUT", "/v1/notes/k", { body })).status).toBe(422);
  });

  it("409 note_limit_reached for a NEW key at the cap, with forget_candidates and the exact forget commands", async () => {
    const t = await start();
    const limits = DEFAULT_NOTES_LIMITS;
    t.fake.seedMany(TENANT, ME, limits.authorCap);
    const r = await t.call("PUT", "/v1/notes/brand-new", { body: note() });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ error_code: "author_limit_reached", retryable: false });
    expect(r.json.forget_candidates).toHaveLength(5);
    expect(r.json.suggested_next[0]).toBe(`knowhow-axi forget ${r.json.forget_candidates[0]}`);
    expect(t.metrics.limitReached).toHaveBeenCalledWith("author");
    // an existing key at the cap still succeeds
    const existing = await t.call("PUT", "/v1/notes/k0000", { body: note() });
    expect(existing.status).toBe(202);
  });

  it("429 inbox_backlog is retryable with Retry-After", async () => {
    const fake = new FakeNotes();
    fake.pending.set(TENANT, DEFAULT_NOTES_LIMITS.inboxMax);
    const t = await start({ fake });
    const r = await t.call("PUT", "/v1/notes/k", { body: note() });
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ error_code: "inbox_backlog", retryable: true, retry_after_s: expect.any(Number) });
    expect(r.headers.get("retry-after")).toBe(String(r.json.retry_after_s));
    expect(t.metrics.inboxBacklog).toHaveBeenCalledTimes(1);
  });

  it("503 unavailable when the runtime call fails, retryable, and an identical retry converges", async () => {
    const fake = new FakeNotes();
    fake.failPush = true;
    const t = await start({ fake });
    const r = await t.call("PUT", "/v1/notes/k", { body: note() });
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ error_code: "unavailable", retryable: true, retry_after_s: expect.any(Number) });
    expect(r.json.suggested_next.length).toBeGreaterThan(0);
    expect(t.metrics.pushError).toHaveBeenCalledTimes(1);
    fake.failPush = false;
    expect((await t.call("PUT", "/v1/notes/k", { body: note() })).status).toBe(202);
  });
});

describe("DELETE /v1/notes?confirm=true (forget all)", () => {
  it("202 queues deletes for the caller's own notes only; another member's and tenant's notes are untouched", async () => {
    const t = await start();
    t.fake.seed(TENANT, `${ME}/a`);
    t.fake.seed(TENANT, `${ME}/b`);
    t.fake.seed(TENANT, `${OTHER}/c`);
    t.fake.seed("tenant-b", `${ME}/d`);
    const r = await t.call("DELETE", "/v1/notes?confirm=true");
    expect(r).toMatchObject({ status: 202, json: { status: "accepted", requested: 2, pending_dropped: 0 } });
    expect(r.json.remaining).toBeUndefined();
    expect(t.fake.pushed.map((p) => `${p.tenantId}|${(p.event as { sourceId: string }).sourceId}`).sort()).toEqual([`${TENANT}|${ME}/a`, `${TENANT}|${ME}/b`]);
    expect(t.metrics.forgetAll).toHaveBeenCalledWith("ok", "user");
  });

  it("a second credential only reaches its own namespace (cross-credential isolation)", async () => {
    const t = await start();
    t.fake.seed(TENANT, `${ME}/a`);
    t.fake.seed(TENANT, `${OTHER}/c`);
    const r = await t.call("DELETE", "/v1/notes?confirm=true", { token: "knk_other" });
    expect(r.json.requested).toBe(1);
    expect(t.fake.pushed.map((p) => (p.event as { sourceId: string }).sourceId)).toEqual([`${OTHER}/c`]);
  });

  it.each(["", "?confirm=false", "?confirm=1", "?confirm=TRUE", "?confirm="])("400 confirm_required for %j, nothing touched", async (qs) => {
    const t = await start();
    t.fake.seed(TENANT, `${ME}/a`);
    const r = await t.call("DELETE", `/v1/notes${qs}`);
    expect(r).toMatchObject({ status: 400, json: { error_code: "confirm_required", field: "confirm", retryable: false } });
    expect(t.fake.pushed).toHaveLength(0);
    expect(t.fake.dropCalls).toHaveLength(0);
    expect(t.metrics.forgetAll).toHaveBeenCalledWith("denied", "user");
  });

  it("reports remaining and a retry hint when the inbox guard stops the run", async () => {
    const t = await start();
    t.fake.seedMany(TENANT, ME, 3);
    t.fake.pending.set(TENANT, DEFAULT_NOTES_LIMITS.inboxMax - 1);
    const r = await t.call("DELETE", "/v1/notes?confirm=true");
    expect(r).toMatchObject({ status: 202, json: { requested: 1, remaining: true } });
    expect(r.json.retry_after_s).toBeGreaterThan(0);
  });

  it("503 unavailable when nothing could be queued", async () => {
    const t = await start();
    t.fake.failDrop = true;
    const r = await t.call("DELETE", "/v1/notes?confirm=true");
    expect(r).toMatchObject({ status: 503, json: { error_code: "unavailable", retryable: true } });
  });

  it("keeps the request order: an unauthenticated call is 401 and touches nothing; a blocked IP is refused before the key lookup", async () => {
    const t = await start({ failure: { capacity: 1 } });
    t.fake.seed(TENANT, `${ME}/a`);
    expect((await t.call("DELETE", "/v1/notes?confirm=true", { token: "knk_bad" })).status).toBe(401);
    const blocked = await t.call("DELETE", "/v1/notes?confirm=true", { token: GOOD });
    expect(blocked.status).toBe(429);
    expect(t.authenticate).toHaveBeenCalledTimes(1);
    expect(t.fake.pushed).toHaveLength(0);
  });

  it("is rate limited per credential and per tenant like every other route", async () => {
    const c = await start({ credential: { capacity: 1 } });
    expect((await c.call("DELETE", "/v1/notes?confirm=true")).status).toBe(202);
    expect((await c.call("DELETE", "/v1/notes?confirm=true")).status).toBe(429);
    const t = await start({ tenant: { capacity: 1 } });
    expect((await t.call("DELETE", "/v1/notes?confirm=true")).status).toBe(202);
    expect((await t.call("DELETE", "/v1/notes?confirm=true", { token: "knk_other" })).status).toBe(429);
  });
});

describe("DELETE, GET", () => {
  it("DELETE is 202 even for an absent key and only ever targets the caller's namespace", async () => {
    const t = await start();
    const r = await t.call("DELETE", "/v1/notes/payments/nope");
    expect(r).toMatchObject({ status: 202, json: { status: "accepted", key: "payments/nope" } });
    expect(t.fake.pushed[0]!.event).toEqual({ type: "delete", sourceId: `${ME}/payments/nope` });
    expect(t.metrics.forgotten).toHaveBeenCalledWith("unknown");
    const other = await t.call("DELETE", "/v1/notes/payments/nope", { token: "knk_other" });
    expect(other.status).toBe(202);
    expect(t.fake.pushed[1]!.event).toEqual({ type: "delete", sourceId: `${OTHER}/payments/nope` });
  });

  it("GET /v1/notes/{key} reports indexed, pending, parked and absent for the caller's own note", async () => {
    const fake = new FakeNotes();
    fake.seed(TENANT, `${ME}/a`, "Title A", "2026-01-01T00:00:00Z");
    fake.pendingIds.add(`${ME}/b`);
    fake.parked.set(`${ME}/c`, "delivery_failed");
    fake.seed(TENANT, `${OTHER}/d`);
    const t = await start({ fake });
    expect((await t.call("GET", "/v1/notes/a")).json).toEqual({ key: "a", state: "indexed", title: "Title A", updated_at: "2026-01-01T00:00:00Z", visibility: "org" });
    expect((await t.call("GET", "/v1/notes/b")).json).toEqual({ key: "b", state: "pending" });
    expect((await t.call("GET", "/v1/notes/c")).json).toEqual({ key: "c", state: "parked", reason: "delivery_failed" });
    const absent = await t.call("GET", "/v1/notes/d");
    expect(absent).toMatchObject({ status: 200, json: { key: "d", state: "absent" } });
  });

  it("list and get expose a group note's id (and name only when supplied); a REST body can still not choose a group (visibility is an unknown field)", async () => {
    const G = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const fake = new FakeNotes();
    fake.seed(TENANT, `${ME}/gk`, "G", "2026-01-01T00:00:00Z", "group", "x", undefined, G);
    const t = await start({ fake });
    const list = await t.call("GET", "/v1/notes");
    expect(list.json.items[0]).toMatchObject({ visibility: "group", group_id: G });
    expect(list.json.items[0]).not.toHaveProperty("group_name");
    expect((await t.call("GET", "/v1/notes/gk")).json).toMatchObject({ state: "indexed", visibility: "group", group_id: G });
    expect(await t.call("PUT", "/v1/notes/k9", { body: note({ visibility: "group", group: G }) })).toMatchObject({ status: 422, json: { error_code: "unknown_field" } });
    expect(t.fake.pushed).toHaveLength(0);
  });

  it("GET /v1/notes lists mine by default, team on request, with counts, caps, floor and has_more", async () => {
    const fake = new FakeNotes();
    fake.seedMany(TENANT, ME, 3);
    fake.seedMany(TENANT, OTHER, 2);
    const t = await start({ fake });
    const mine = await t.call("GET", "/v1/notes?limit=2");
    expect(mine.status).toBe(200);
    expect(mine.json).toMatchObject({ count_total: 5, count_mine: 3, cap_tenant: 5000, cap_author: 500, has_more: true, visibility_floor: "internal" });
    expect(mine.json.items).toHaveLength(2);
    expect(mine.json.items[0]).toEqual({ id: expect.stringContaining(ME), key: expect.any(String), title: expect.any(String), author: ME, updated_at: expect.any(String), visibility: "org" });
    const next = await t.call("GET", `/v1/notes?limit=2&cursor=${mine.json.cursor}`);
    expect(next.json.items).toHaveLength(1);
    const team = await t.call("GET", "/v1/notes?scope=team&limit=100");
    expect(team.json.items).toHaveLength(5);
  });

  it("team list and count_total never include another member's private note; each item shows its visibility", async () => {
    const fake = new FakeNotes();
    fake.seed(TENANT, `${ME}/mine`, "mine", "2026-01-01T00:00:00Z", "private");
    fake.seed(TENANT, `${OTHER}/hers`, "hers", "2026-01-02T00:00:00Z", "private");
    fake.seed(TENANT, `${OTHER}/shared`, "shared", "2026-01-03T00:00:00Z", "org");
    const t = await start({ fake });
    const team = await t.call("GET", "/v1/notes?scope=team");
    expect(team.json.count_total).toBe(2);
    expect(team.json.items.map((i: { id: string; visibility: string }) => [i.id, i.visibility])).toEqual([[`${OTHER}/shared`, "org"], [`${ME}/mine`, "private"]]);
    expect(await t.call("GET", `/v1/notes/${"hers"}`)).toMatchObject({ json: { state: "absent" } });
    const hers = await t.call("GET", "/v1/notes?scope=team", { token: "knk_other" });
    expect(hers.json.items.map((i: { id: string }) => i.id)).toEqual([`${OTHER}/shared`, `${OTHER}/hers`]);
    // A's cursor is a 422 for B
    const page = await t.call("GET", "/v1/notes?scope=team&limit=1");
    expect(await t.call("GET", `/v1/notes?scope=team&limit=1&cursor=${encodeURIComponent(page.json.cursor)}`, { token: "knk_other" })).toMatchObject({ status: 422, json: { field: "cursor" } });
  });

  it("an empty listing is a definitive empty state with a suggested remember", async () => {
    const t = await start();
    const r = await t.call("GET", "/v1/notes");
    expect(r.json).toMatchObject({ items: [], count_total: 0, count_mine: 0, has_more: false });
    expect(r.json.suggested_next[0]).toContain("knowhow-axi remember");
  });

  it.each(["/v1/notes?scope=all", "/v1/notes?limit=abc", "/v1/notes?limit=0", "/v1/notes?limit=101", "/v1/notes?limit=-1"])("422 for a bad query: %s", async (path) => {
    const t = await start();
    const r = await t.call("GET", path);
    expect(r.status).toBe(422);
    expect(r.json.error_code).toBe("validation");
  });

  it("422 on cursor when the catalog rejects a cursor it did not mint", async () => {
    const fake = new FakeNotes();
    fake.list = async () => {
      throw new InvalidNoteCursorError();
    };
    const t = await start({ fake });
    expect(await t.call("GET", "/v1/notes?cursor=zzz")).toMatchObject({ status: 422, json: { error_code: "validation", field: "cursor" } });
  });

  it("503 when the catalog is down", async () => {
    const fake = new FakeNotes();
    fake.failCatalog = true;
    const t = await start({ fake });
    expect((await t.call("GET", "/v1/notes")).status).toBe(503);
  });
});

describe("authentication (R6, R9c)", () => {
  it("401 is byte-identical for missing, malformed, unknown and wrong-scheme credentials", async () => {
    const t = await start();
    const bodies = await Promise.all([
      t.call("GET", "/v1/notes", { token: null }),
      t.call("GET", "/v1/notes", { token: "knk_nope" }),
      t.call("GET", "/v1/notes", { token: null, headers: { authorization: "Basic abc" } }),
      t.call("GET", "/v1/notes", { token: null, headers: { authorization: "Bearer" } }),
      t.call("GET", "/v1/notes", { token: "an_api_key" }),
    ]);
    for (const r of bodies) {
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect(new Set(bodies.map((r) => JSON.stringify(r.json))).size).toBe(1);
    expect(bodies[0]!.json).toMatchObject({ error_code: "unauthenticated", retryable: false });
  });

  it("403 tenant_unusable", async () => {
    const t = await start();
    const r = await t.call("GET", "/v1/notes", { token: "knk_unusable" });
    expect(r).toMatchObject({ status: 403, json: { error_code: "tenant_unusable", retryable: false } });
  });

  it("the failure limiter runs BEFORE the key lookup: after the burst, the resolver is not called at all", async () => {
    const t = await start({ failure: { capacity: 3 } });
    for (let i = 0; i < 3; i++) expect((await t.call("GET", "/v1/notes", { token: "knk_bad" })).status).toBe(401);
    expect(t.authenticate).toHaveBeenCalledTimes(3);
    const blocked = await t.call("GET", "/v1/notes", { token: "knk_bad" });
    expect(blocked.status).toBe(429);
    expect(blocked.json).toMatchObject({ error_code: "rate_limited", retryable: true });
    expect(t.authenticate).toHaveBeenCalledTimes(3);
    // even a valid key from a blocked address is refused before lookup
    expect((await t.call("GET", "/v1/notes")).status).toBe(429);
    expect(t.authenticate).toHaveBeenCalledTimes(3);
    expect(t.metrics.rateLimited).toHaveBeenCalledWith("ip");
  });

  it("successful requests do not consume the failure allowance", async () => {
    const t = await start({ failure: { capacity: 2 } });
    for (let i = 0; i < 6; i++) expect((await t.call("GET", "/v1/notes")).status).toBe(200);
  });

  it("recovers after refill (fake clock)", async () => {
    let now = 0;
    const t = await start({ failure: { capacity: 1 }, now: () => now });
    expect((await t.call("GET", "/v1/notes", { token: "knk_bad" })).status).toBe(401);
    expect((await t.call("GET", "/v1/notes")).status).toBe(429);
    now = 1500;
    expect((await t.call("GET", "/v1/notes")).status).toBe(200);
  });

  it("ignores a spoofed X-Forwarded-For by default (count 0 = socket address)", async () => {
    const t = await start({ failure: { capacity: 2 } });
    for (let i = 0; i < 2; i++) await t.call("GET", "/v1/notes", { token: "knk_bad", headers: { "x-forwarded-for": `203.0.113.${i}` } });
    const r = await t.call("GET", "/v1/notes", { token: "knk_bad", headers: { "x-forwarded-for": "198.51.100.77" } });
    expect(r.status).toBe(429);
  });

  it("with one trusted proxy, buckets by the entry the proxy appended (rightmost), not the spoofed left side", async () => {
    const t = await start({ failure: { capacity: 1 }, options: { trustedProxyCount: 1 } });
    expect((await t.call("GET", "/v1/notes", { token: "knk_bad", headers: { "x-forwarded-for": "evil-1, 203.0.113.9" } })).status).toBe(401);
    expect((await t.call("GET", "/v1/notes", { token: "knk_bad", headers: { "x-forwarded-for": "evil-2, 203.0.113.9" } })).status).toBe(429);
    expect((await t.call("GET", "/v1/notes", { token: "knk_bad", headers: { "x-forwarded-for": "evil-2, 203.0.113.10" } })).status).toBe(401);
  });
});

describe("rate limits (R18) and routing", () => {
  it("per-credential bucket: 429 with Retry-After, another credential unaffected", async () => {
    const t = await start({ credential: { capacity: 2 } });
    expect((await t.call("GET", "/v1/notes")).status).toBe(200);
    expect((await t.call("GET", "/v1/notes")).status).toBe(200);
    const limited = await t.call("GET", "/v1/notes");
    expect(limited).toMatchObject({ status: 429, json: { error_code: "rate_limited", retryable: true, retry_after_s: 1 } });
    expect(limited.headers.get("retry-after")).toBe("1");
    expect((await t.call("GET", "/v1/notes", { token: "knk_other" })).status).toBe(200);
    expect(t.metrics.rateLimited).toHaveBeenCalledWith("credential");
  });

  it("per-tenant bucket applies across credentials", async () => {
    const t = await start({ tenant: { capacity: 2 } });
    await t.call("GET", "/v1/notes");
    await t.call("GET", "/v1/notes", { token: "knk_other" });
    expect((await t.call("GET", "/v1/notes")).status).toBe(429);
    expect(t.metrics.rateLimited).toHaveBeenCalledWith("tenant");
  });

  it("404 for unknown routes (no auth needed), 405 with Allow for a wrong method, /health is open", async () => {
    const t = await start();
    expect(await t.call("GET", "/v2/notes", { token: null })).toMatchObject({ status: 404, json: { error_code: "not_found" } });
    const m = await t.call("PUT", "/v1/notes", { body: note() });
    expect(m.status).toBe(405);
    expect(m.headers.get("allow")).toBe("GET");
    expect((await t.call("POST", "/v1/notes", { body: "{}" })).status).toBe(405);
    expect((await t.call("PATCH", "/v1/notes/k", { body: note() })).status).toBe(405);
    expect(await t.call("GET", "/health", { token: null })).toMatchObject({ status: 200, json: { status: "ok" } });
  });

  it("500 internal never echoes the cause", async () => {
    const t = await start();
    t.authenticate.mockRejectedValueOnce(new Error("db password=hunter2"));
    const r = await t.call("GET", "/v1/notes");
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.json)).not.toContain("hunter2");
    expect(r.json).toMatchObject({ error_code: "internal", retryable: false });
  });
});

describe("listener hardening (D9)", () => {
  it("sets headersTimeout and requestTimeout explicitly, requestTimeout never below headersTimeout", async () => {
    const t = await start({ options: { headersTimeoutMs: 7000, requestTimeoutMs: 20000, keepAliveTimeoutMs: 3000 } });
    expect(t.server.headersTimeout).toBe(7000);
    expect(t.server.requestTimeout).toBe(20000);
    expect(t.server.keepAliveTimeout).toBe(3000);
    const d = await start();
    expect(d.server.headersTimeout).toBeGreaterThan(0);
    expect(d.server.requestTimeout).toBeGreaterThanOrEqual(d.server.headersTimeout);
    const clamped = await start({ options: { headersTimeoutMs: 9000, requestTimeoutMs: 1000 } });
    expect(clamped.server.requestTimeout).toBe(9000);
  });
});
