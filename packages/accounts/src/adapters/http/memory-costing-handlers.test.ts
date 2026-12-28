// memory-costing routes through the real createAccountsServer dispatch with fake use cases and a fake resolveSession.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import { buildDeps } from "./http-test-support.js";
import { SESSION_COOKIE_NAME } from "./session-cookie.js";

class FakeResponse extends Writable {
  status: number | undefined;
  body = "";
  writeHead(status: number): this {
    this.status = status;
    return this;
  }
  override _write(chunk: Buffer, _e: string, cb: () => void): void {
    this.body += chunk.toString();
    cb();
  }
}

async function dispatch(deps: AccountsServerDeps, opts: { url: string; method?: string; cookie?: boolean; body?: unknown; rawBody?: string }): Promise<FakeResponse> {
  const { server } = createAccountsServer(deps);
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const chunks = opts.rawBody !== undefined ? [Buffer.from(opts.rawBody)] : opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
  const req = Object.assign(Readable.from(chunks), {
    url: opts.url,
    method: opts.method ?? "GET",
    headers: opts.cookie === false ? {} : { cookie: `${SESSION_COOKIE_NAME}=tok` },
    socket: { remoteAddress: "203.0.113.1" },
  }) as unknown as IncomingMessage;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  listener(req, res as unknown as ServerResponse);
  await finished;
  return res;
}

const session = (role: "admin" | "member") => ({ execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role, sessionId: "s1" }) });

const VIEW = {
  observationsEnabled: false,
  spendLimitMicroUsd: null,
  period: "monthly" as const,
  perRunTokenCap: null,
  modelTier: "indexing" as const,
  groupingModelTier: null,
  beliefModelTier: null,
  clusterSizeCap: 20,
  minIntervalMinutes: 1440,
  defaultTtlDays: null,
  llmConcurrency: 1,
  alertPct: null,
  isDefault: true,
  lastRunAt: null,
  lastStopReason: null,
  lastRunNotesProcessed: null,
};

function group(overrides: Partial<NonNullable<AccountsServerDeps["memoryCosting"]>> = {}) {
  return {
    getMemoryCosting: { execute: vi.fn().mockResolvedValue(VIEW) },
    updateMemoryCosting: { execute: vi.fn().mockResolvedValue(VIEW) },
    getMemoryCostingSpend: { execute: vi.fn().mockResolvedValue({ period: "monthly", periodStart: "2026-12-01T00:00:00.000Z", spendUsd: 1.5, unpriced: false, inputTokens: 1, outputTokens: 2, callCount: 3, lastRunAt: null, lastStopReason: null, lastRunNotesProcessed: null }) },
    ...overrides,
  };
}

describe("memory-costing routes", () => {
  it("404s on all three routes when the group is not wired", async () => {
    const deps = buildDeps({ resolveSession: session("admin") });
    for (const [method, url] of [["GET", "/api/accounts/memory-costing"], ["PUT", "/api/accounts/memory-costing"], ["GET", "/api/accounts/memory-costing/spend"]] as const) {
      expect((await dispatch(deps, { url, method, body: {} })).status).toBe(404);
    }
  });

  it("401s without a session on each route", async () => {
    const deps = buildDeps({ memoryCosting: group() });
    for (const [method, url] of [["GET", "/api/accounts/memory-costing"], ["PUT", "/api/accounts/memory-costing"], ["GET", "/api/accounts/memory-costing/spend"]] as const) {
      expect((await dispatch(deps, { url, method, cookie: false, body: {} })).status).toBe(401);
    }
  });

  it("GET returns the view for a member, tenant and role from the session", async () => {
    const g = group();
    const res = await dispatch(buildDeps({ memoryCosting: g, resolveSession: session("member") }), { url: "/api/accounts/memory-costing" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ memoryCosting: VIEW });
    expect(g.getMemoryCosting.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-1" });
  });

  it("GET spend returns the readout", async () => {
    const g = group();
    const res = await dispatch(buildDeps({ memoryCosting: g, resolveSession: session("member") }), { url: "/api/accounts/memory-costing/spend" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).spend.spendUsd).toBe(1.5);
    expect(g.getMemoryCostingSpend.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-1" });
  });

  it("PUT passes the patch with the session's role, user and tenant", async () => {
    const g = group();
    const res = await dispatch(buildDeps({ memoryCosting: g, resolveSession: session("admin") }), { url: "/api/accounts/memory-costing", method: "PUT", body: { observationsEnabled: true, alertPct: null } });
    expect(res.status).toBe(200);
    expect(g.updateMemoryCosting.execute).toHaveBeenCalledWith({ actingRole: "admin", actingUserId: "user-1", tenantId: "tenant-1", patch: { observationsEnabled: true, alertPct: null } });
  });

  it("PUT by a member is 403", async () => {
    const g = group({ updateMemoryCosting: { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "MemoryCosting")) } });
    const res = await dispatch(buildDeps({ memoryCosting: g, resolveSession: session("member") }), { url: "/api/accounts/memory-costing", method: "PUT", body: { observationsEnabled: true } });
    expect(res.status).toBe(403);
  });

  it("PUT maps a use-case ValidationError to 400 with the field", async () => {
    const g = group({ updateMemoryCosting: { execute: vi.fn().mockRejectedValue(new ValidationError("clusterSizeCap", "out of range")) } });
    const res = await dispatch(buildDeps({ memoryCosting: g, resolveSession: session("admin") }), { url: "/api/accounts/memory-costing", method: "PUT", body: { clusterSizeCap: 1 } });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "validation_failed", field: "clusterSizeCap" });
  });

  it.each([
    ["unknown key", { nope: 1 }],
    ["tenant id", { tenantId: "tenant-2", observationsEnabled: true }],
    ["wrong type", { observationsEnabled: "yes" }],
    ["bad enum", { period: "weekly" }],
  ])("PUT rejects %s with 400 before the use case", async (_n, body) => {
    const g = group();
    const res = await dispatch(buildDeps({ memoryCosting: g, resolveSession: session("admin") }), { url: "/api/accounts/memory-costing", method: "PUT", body });
    expect(res.status).toBe(400);
    expect(g.updateMemoryCosting.execute).not.toHaveBeenCalled();
  });

  it("PUT with malformed JSON is 400 and an unexpected failure is 503", async () => {
    const g = group({ updateMemoryCosting: { execute: vi.fn().mockRejectedValue(new Error("db down")) } });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = buildDeps({ memoryCosting: g, resolveSession: session("admin") });
    expect((await dispatch(deps, { url: "/api/accounts/memory-costing", method: "PUT", rawBody: "{" })).status).toBe(400);
    expect((await dispatch(deps, { url: "/api/accounts/memory-costing", method: "PUT", body: { observationsEnabled: true } })).status).toBe(503);
  });

  it("counts every response by route and outcome, and logs a denial with tenant and user but no values", async () => {
    const requests: string[] = [];
    const warns: Array<[string, Record<string, unknown>]> = [];
    const metrics = { request: (r: string, o: string) => void requests.push(`${r}:${o}`) };
    const logger = { warn: (e: string, f: Record<string, unknown>) => void warns.push([e, f]) };
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const g = group({
      metrics,
      logger,
      updateMemoryCosting: { execute: vi.fn().mockRejectedValueOnce(new ForbiddenError("manage", "MemoryCosting")).mockRejectedValueOnce(new ValidationError("alertPct", "bad")).mockRejectedValueOnce(new Error("db")).mockResolvedValue(VIEW) },
      getMemoryCostingSpend: { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "MemoryCosting")) },
    });
    const deps = buildDeps({ memoryCosting: g, resolveSession: session("member") });
    const put = { url: "/api/accounts/memory-costing", method: "PUT", body: { alertPct: 5 } };
    for (let i = 0; i < 4; i++) await dispatch(deps, put);
    await dispatch(deps, { url: "/api/accounts/memory-costing" });
    await dispatch(deps, { url: "/api/accounts/memory-costing/spend" });
    await dispatch(deps, { url: "/api/accounts/memory-costing", cookie: false });
    await dispatch(deps, { ...put, rawBody: "{" });
    expect(requests).toEqual(["put:forbidden", "put:validation", "put:unavailable", "put:ok", "get:ok", "spend:forbidden", "get:unauthenticated", "put:validation"]);
    expect(warns).toContainEqual(["accounts.memory_costing_denied", { action: "update", tenantId: "tenant-1", actingUserId: "user-1" }]);
    expect(warns).toContainEqual(["accounts.memory_costing_rejected", { route: "put", field: "alertPct", tenantId: "tenant-1", actingUserId: "user-1" }]);
    expect(JSON.stringify(warns)).not.toContain('"bad"');
  });

  it("GET /session reports observationsEnabled from the group's presence", async () => {
    const on = await dispatch(buildDeps({ memoryCosting: group(), resolveSession: session("admin") }), { url: "/api/accounts/session" });
    const off = await dispatch(buildDeps({ resolveSession: session("admin") }), { url: "/api/accounts/session" });
    expect(JSON.parse(on.body).observationsEnabled).toBe(true);
    expect(JSON.parse(off.body).observationsEnabled).toBe(false);
  });
});
