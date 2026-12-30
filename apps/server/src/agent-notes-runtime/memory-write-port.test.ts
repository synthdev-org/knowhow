// Fakes sit at the use-case seam (the port's collaborators); the adapter is the unit under test.
import type { NoteError, NotesLogger, NotesMetrics } from "@knowhow/agent-notes";
import type { MemoryCaller } from "@knowhow/mcp-server";
import { describe, expect, it, vi } from "vitest";

import { createMemoryWritePort } from "./memory-write-port.js";

const caller: MemoryCaller = { tenantId: "t1", memberId: "m1", displayName: "Ada" };
const ok = <T>(value: T) => ({ ok: true as const, value });
const fail = (error: NoteError) => ({ ok: false as const, error });

function setup() {
  const useCases = {
    remember: { execute: vi.fn() },
    forget: { execute: vi.fn() },
    forgetAll: { execute: vi.fn() },
    listNotes: { execute: vi.fn() },
    share: { execute: vi.fn() },
  };
  const metrics = Object.fromEntries(["accepted", "forgotten", "forgetAll", "rejected", "shared", "rateLimited", "limitReached", "inboxBacklog", "secretRejected", "pushError", "disputesWritten", "anchoredWritten", "tenantSeen", "expirySweepRun", "expirySweepDuration", "expired", "forgetAllRequested", "forgetAllPendingDropped", "ttlApplied", "expiryTick", "expiryTickError", "expiryLastTick", "expiryDeferred", "expiryError"].map((k) => [k, vi.fn()])) as unknown as { [K in keyof NotesMetrics]: ReturnType<typeof vi.fn> };
  const logger = { info: vi.fn(), warn: vi.fn() } satisfies NotesLogger;
  const port = createMemoryWritePort({ useCases: useCases as never, metrics: metrics as unknown as NotesMetrics, logger });
  return { useCases, metrics, logger, port };
}

describe("remember", () => {
  it("maps the DTO to the use case from the caller only (no undefined fields) and acks with replaced", async () => {
    const { useCases, metrics, port } = setup();
    useCases.remember.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: "private", replaced: true }));
    const r = await port.remember(caller, { key: "k", fields: { title: "T", body: "B", paths: ["a.ts"], disputes: ["x"], repo: undefined }, visibility: "private" });
    expect(r).toEqual({ ok: true, value: { status: "accepted", key: "k", visibility: "private", replaced: true } });
    expect(useCases.remember.execute).toHaveBeenCalledWith({
      tenantId: "t1",
      authorUuid: "m1",
      authorDisplayName: "Ada",
      key: "k",
      payload: { title: "T", body: "B", paths: ["a.ts"], disputes: ["x"] },
      visibility: "private",
    });
    expect(metrics.accepted).toHaveBeenCalledWith("private");
    expect(metrics.disputesWritten).toHaveBeenCalled();
    expect(metrics.anchoredWritten).toHaveBeenCalled();
    expect(metrics.tenantSeen).toHaveBeenCalledWith("t1");
  });

  it("passes a per-note ttlDays through to the use case", async () => {
    const { useCases, port } = setup();
    useCases.remember.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: "private", replaced: false }));
    await port.remember(caller, { key: "k", fields: { title: "T", body: "B" }, ttlDays: 9 });
    expect(useCases.remember.execute).toHaveBeenCalledWith(expect.objectContaining({ ttlDays: 9 }));
  });

  it("audits a remember at INFO with replaced and via=mcp, never content", async () => {
    const { useCases, logger, port } = setup();
    useCases.remember.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: "private", replaced: true }));
    await port.remember(caller, { key: "k", fields: { title: "SECRET-T", body: "SECRET-B" } });
    expect(logger.info).toHaveBeenCalledWith("memory.remember", { tenantId: "t1", author: "m1", key: "k", visibility: "private", replaced: true, via: "mcp" });
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain("SECRET");
  });

  it("omits visibility when not given and skips the dispute/anchor counters", async () => {
    const { useCases, metrics, port } = setup();
    useCases.remember.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: "org", replaced: false }));
    await port.remember(caller, { key: "k", fields: { title: "T", body: "B" } });
    expect(useCases.remember.execute.mock.calls[0]![0]).not.toHaveProperty("visibility");
    expect(metrics.disputesWritten).not.toHaveBeenCalled();
    expect(metrics.anchoredWritten).not.toHaveBeenCalled();
  });
});

describe("every NoteError kind maps to the port failure and is counted", () => {
  const errors: NoteError[] = [
    { kind: "validation", field: "title", message: "m" },
    { kind: "unknown_field", field: "x" },
    { kind: "too_large", field: "body", message: "m" },
    { kind: "possible_secret", field: "body", pattern: "aws" },
    { kind: "disputed_not_found", field: "disputes", ref: "r" },
    { kind: "limit_reached", code: "author_limit_reached", forgetCandidates: ["a"] },
    { kind: "inbox_backlog", retryAfterS: 5 },
    { kind: "not_found" },
    { kind: "pending", retryAfterS: 5, retryable: true },
    { kind: "unavailable", retryAfterS: 5, retryable: true },
  ];
  it.each(errors)("$kind", async (error) => {
    const { useCases, metrics, port } = setup();
    useCases.remember.execute.mockResolvedValue(fail(error));
    const r = await port.remember(caller, { key: "k", fields: { title: "T", body: "B" } });
    expect(r).toEqual({ ok: false, error });
    expect(metrics.rejected).toHaveBeenCalledTimes(1);
    expect(metrics.accepted).not.toHaveBeenCalled();
  });

  it("secret, limit, backlog and push failures hit their dedicated counters", async () => {
    const { useCases, metrics, port } = setup();
    for (const e of [errors[3]!, errors[5]!, errors[6]!, errors[9]!]) {
      useCases.remember.execute.mockResolvedValueOnce(fail(e));
      await port.remember(caller, { key: "k", fields: { title: "T", body: "B" } });
    }
    expect(metrics.secretRejected).toHaveBeenCalledTimes(1);
    expect(metrics.limitReached).toHaveBeenCalledWith("author");
    expect(metrics.inboxBacklog).toHaveBeenCalledTimes(1);
    expect(metrics.pushError).toHaveBeenCalledTimes(1);
  });
});

describe("share / unshare", () => {
  it.each([
    ["share", "org"],
    ["unshare", "private"],
  ] as const)("%s targets %s from the caller's own id and audits without content", async (direction, target) => {
    const { useCases, logger, port } = setup();
    useCases.share.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: target }));
    const r = await port[direction](caller, { key: "k" });
    expect(r).toEqual({ ok: true, value: { status: "accepted", key: "k", visibility: target } });
    expect(useCases.share.execute).toHaveBeenCalledWith({ tenantId: "t1", authorUuid: "m1", key: "k", target });
    expect(logger.info).toHaveBeenCalledWith(`memory.${direction}`, { tenantId: "t1", author: "m1", key: "k", result: "accepted" });
  });

  it("a noop is audited as such; the share metric is the use case's own (not double counted here)", async () => {
    const { useCases, logger, metrics, port } = setup();
    useCases.share.execute.mockResolvedValue(ok({ status: "noop", key: "k", visibility: "org" }));
    await port.share(caller, { key: "k" });
    expect(logger.info).toHaveBeenCalledWith("memory.share", expect.objectContaining({ result: "noop" }));
    expect(metrics.shared).not.toHaveBeenCalled();
  });

  it("a tripwire refusal logs memory.denied at WARN with the pattern kind only; not_found does not", async () => {
    const { useCases, logger, port } = setup();
    useCases.share.execute.mockResolvedValueOnce(fail({ kind: "possible_secret", field: "body", pattern: "aws" }));
    expect(await port.share(caller, { key: "k" })).toMatchObject({ ok: false, error: { kind: "possible_secret" } });
    expect(logger.warn).toHaveBeenCalledWith("memory.denied", { tenantId: "t1", author: "m1", key: "k", operation: "share", reason: "possible_secret" });
    useCases.share.execute.mockResolvedValueOnce(fail({ kind: "not_found" }));
    await port.unshare(caller, { key: "k" });
    expect(logger.warn.mock.calls.filter(([event]) => event === "memory.denied")).toHaveLength(1);
  });

  it("list counts a member read on the list surface, and a throwing hook never breaks the call", async () => {
    const { useCases, metrics } = setup();
    useCases.listNotes.execute.mockResolvedValue(ok({ items: [], hasMore: false, countMine: 0, capAuthor: 5 }));
    const seen: unknown[][] = [];
    const port = createMemoryWritePort({ useCases: useCases as never, metrics: metrics as unknown as NotesMetrics, logger: { info: vi.fn(), warn: vi.fn() }, onVisibilityRead: (...a) => { seen.push(a); throw new Error("x"); } });
    expect(await port.list(caller, {})).toMatchObject({ ok: true });
    expect(seen).toEqual([["list", "member"]]);
  });

  it("every failure logs one memory.failed with operation, closed reason and severity, and no content", async () => {
    const { useCases, logger, port } = setup();
    useCases.forget.execute.mockResolvedValueOnce(fail({ kind: "not_found" }));
    await port.forget(caller, { key: "k" });
    expect(logger.warn).toHaveBeenCalledWith("memory.failed", { tenantId: "t1", author: "m1", key: "k", operation: "forget", reason: "not_found", severity: "warn" });
    useCases.listNotes.execute.mockResolvedValueOnce(fail({ kind: "unavailable", retryAfterS: 5, retryable: true }));
    await port.list(caller, {});
    expect(logger.warn).toHaveBeenCalledWith("memory.failed", { tenantId: "t1", author: "m1", operation: "list", reason: "unavailable", severity: "error" });
  });
});

describe("forget", () => {
  it("forgets by key for the caller, counts the visibility and audits", async () => {
    const { useCases, metrics, logger, port } = setup();
    useCases.forget.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: "unknown" }));
    expect(await port.forget(caller, { key: "k" })).toEqual({ ok: true, value: { status: "accepted", key: "k", visibility: "unknown" } });
    expect(useCases.forget.execute).toHaveBeenCalledWith({ tenantId: "t1", authorUuid: "m1", key: "k" });
    expect(metrics.forgotten).toHaveBeenCalledWith("unknown");
    expect(logger.info).toHaveBeenCalledWith("memory.forget", { tenantId: "t1", author: "m1", key: "k", visibility: "unknown" });
  });

  it("an unavailable push is a typed failure, not counted as forgotten", async () => {
    const { useCases, metrics, port } = setup();
    useCases.forget.execute.mockResolvedValue(fail({ kind: "unavailable", retryAfterS: 5, retryable: true }));
    expect(await port.forget(caller, { key: "k" })).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    expect(metrics.forgotten).not.toHaveBeenCalled();
  });
});

describe("forgetAll", () => {
  it("calls the use case with the caller only and confirm, maps the ack, and leaves the outcome metric to the use case", async () => {
    const { useCases, metrics, port } = setup();
    useCases.forgetAll.execute.mockResolvedValue(ok({ status: "accepted", requested: 4, pendingDropped: 2 }));
    expect(await port.forgetAll(caller, { confirm: true })).toEqual({ ok: true, value: { status: "accepted", requested: 4, pendingDropped: 2 } });
    expect(useCases.forgetAll.execute).toHaveBeenCalledWith({ tenantId: "t1", authorUuid: "m1", confirm: true, via: "mcp" });
    expect(metrics.forgetAll).not.toHaveBeenCalled();
    expect(metrics.tenantSeen).toHaveBeenCalledWith("t1");
  });

  it("carries remaining with a retry hint", async () => {
    const { useCases, port } = setup();
    useCases.forgetAll.execute.mockResolvedValue(ok({ status: "accepted", requested: 1, pendingDropped: 0, remaining: true, retryAfterS: 7 }));
    expect(await port.forgetAll(caller, { confirm: true })).toMatchObject({ ok: true, value: { remaining: true, retryAfterS: 7 } });
  });

  it("an unavailable run is a typed failure, logged with operation forget_all and no key", async () => {
    const { useCases, logger, port } = setup();
    useCases.forgetAll.execute.mockResolvedValue(fail({ kind: "unavailable", retryAfterS: 5, retryable: true }));
    expect(await port.forgetAll(caller, { confirm: true })).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    expect(logger.warn).toHaveBeenCalledWith("memory.failed", { tenantId: "t1", author: "m1", operation: "forget_all", reason: "unavailable", severity: "error" });
  });
});

describe("list", () => {
  it("lists the caller's own namespace only and maps items", async () => {
    const { useCases, port } = setup();
    useCases.listNotes.execute.mockResolvedValue(
      ok({ countTotal: 9, countMine: 1, capTenant: 5, capAuthor: 3, items: [{ id: "m1/k", key: "k", title: "T", author: "m1", updatedAt: "2026-01-01T00:00:00.000Z", visibility: "private" }], hasMore: true, cursor: "c", visibilityFloor: "internal" }),
    );
    const r = await port.list(caller, { limit: 5, cursor: "x" });
    expect(useCases.listNotes.execute).toHaveBeenCalledWith({ tenantId: "t1", authorUuid: "m1", scope: "mine", limit: 5, cursor: "x" });
    expect(r).toEqual({ ok: true, value: { items: [{ key: "k", title: "T", visibility: "private", state: "indexed", updatedAt: "2026-01-01T00:00:00.000Z" }], hasMore: true, cursor: "c", countMine: 1, capAuthor: 3 } });
  });

  it("an invalid cursor surfaces as a validation failure", async () => {
    const { useCases, port } = setup();
    useCases.listNotes.execute.mockResolvedValue(fail({ kind: "validation", field: "cursor", message: "cursor is not valid" }));
    expect(await port.list(caller, {})).toMatchObject({ ok: false, error: { kind: "validation", field: "cursor" } });
  });
});

describe("rate limits (R19 parity, S2)", () => {
  const withLimiters = (credential: boolean, tenant: boolean) => {
    const base = setup();
    const credentialKeys: string[] = [];
    const port = createMemoryWritePort({
      useCases: base.useCases as never,
      metrics: base.metrics as unknown as NotesMetrics,
      logger: base.logger,
      rateLimitRetryAfterS: 3,
      limiters: { credential: { tryConsume: (k) => (credentialKeys.push(k), credential) }, tenant: { tryConsume: () => tenant } },
    });
    return { ...base, port, credentialKeys };
  };

  it("refuses every operation with rate_limited and a retry hint, touching no use case", async () => {
    const { useCases, metrics, port, credentialKeys } = withLimiters(false, true);
    const results = [
      await port.remember(caller, { key: "k", fields: { title: "T", body: "B" } }),
      await port.share(caller, { key: "k" }),
      await port.unshare(caller, { key: "k" }),
      await port.forget(caller, { key: "k" }),
      await port.forgetAll(caller, { confirm: true }),
      await port.list(caller, {}),
    ];
    for (const r of results) expect(r).toEqual({ ok: false, error: { kind: "rate_limited", retryAfterS: 3 } });
    for (const uc of Object.values(useCases)) expect(uc.execute).not.toHaveBeenCalled();
    expect(metrics.rateLimited).toHaveBeenCalledWith("member");
    expect(credentialKeys[0]).toBe("member:m1");
  });

  it("a spent tenant bucket refuses with the tenant scope", async () => {
    const { metrics, port } = withLimiters(true, false);
    expect(await port.forget(caller, { key: "k" })).toMatchObject({ ok: false, error: { kind: "rate_limited" } });
    expect(metrics.rateLimited).toHaveBeenCalledWith("tenant");
  });
});

describe("failure log never carries a rejected key (S3)", () => {
  it.each([
    [{ kind: "possible_secret", field: "key", pattern: "hex-token" } as NoteError, false],
    [{ kind: "validation", field: "key", message: "bad" } as NoteError, false],
    [{ kind: "not_found" } as NoteError, true],
  ])("%j", async (error, keyLogged) => {
    const { useCases, logger, port } = setup();
    useCases.forget.execute.mockResolvedValue(fail(error));
    await port.forget(caller, { key: "abcdef0123456789abcdef0123456789" });
    const line = logger.warn.mock.calls.find((c) => c[0] === "memory.failed")![1] as Record<string, unknown>;
    expect("key" in line).toBe(keyLogged);
  });
});

describe("groups", () => {
  const G = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  it("remember passes the group ref through and acks the group id", async () => {
    const { useCases, port } = setup();
    useCases.remember.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: "group", groupId: G, replaced: false }));
    const r = await port.remember(caller, { key: "k", fields: { title: "T", body: "B" }, visibility: "group", group: "platform" });
    expect(useCases.remember.execute).toHaveBeenCalledWith(expect.objectContaining({ visibility: "group", group: "platform" }));
    expect(r).toEqual({ ok: true, value: { status: "accepted", key: "k", visibility: "group", groupId: G, replaced: false } });
  });

  it("share with a group targets {group} (never org), unshare still targets private, and the ack carries the group id", async () => {
    const { useCases, port } = setup();
    useCases.share.execute.mockResolvedValue(ok({ status: "accepted", key: "k", visibility: "group", groupId: G }));
    expect(await port.share(caller, { key: "k", group: "platform" })).toEqual({ ok: true, value: { status: "accepted", key: "k", visibility: "group", groupId: G } });
    expect(useCases.share.execute).toHaveBeenCalledWith({ tenantId: "t1", authorUuid: "m1", key: "k", target: { group: "platform" } });
    await port.unshare(caller, { key: "k" });
    expect(useCases.share.execute).toHaveBeenLastCalledWith({ tenantId: "t1", authorUuid: "m1", key: "k", target: "private" });
  });

  it("a group not found surfaces as not_found like any unknown key", async () => {
    const { useCases, port } = setup();
    useCases.share.execute.mockResolvedValue(fail({ kind: "not_found" }));
    expect(await port.share(caller, { key: "k", group: "nope" })).toMatchObject({ ok: false });
  });

  it("list maps a group item to {id, name?}; the name only when the use case supplied one", async () => {
    const { useCases, port } = setup();
    const item = (key: string, extra: object) => ({ id: `m1/${key}`, key, title: key, author: "m1", updatedAt: "2026-01-01T00:00:00.000Z", visibility: "group", groupId: G, ...extra });
    useCases.listNotes.execute.mockResolvedValue(ok({ countTotal: 2, countMine: 2, capTenant: 5, capAuthor: 3, items: [item("a", { groupName: "platform" }), item("b", {})], hasMore: false, visibilityFloor: "internal" }));
    const r = await port.list(caller, {});
    expect(r.ok && r.value.items.map((i) => i.group)).toEqual([{ id: G, name: "platform" }, { id: G }]);
  });
});

