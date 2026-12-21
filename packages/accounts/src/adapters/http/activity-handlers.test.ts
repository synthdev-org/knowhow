// Unit tests for `GET /api/accounts/activity` (docs/specs/spec-activity.md),
// driven through the real createAccountsServer dispatch with fake use cases.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ForbiddenError } from "../../domain/errors.js";
import { createAccountsServer, type AccountsServerDeps } from "./accounts-http-server.js";
import type { GetActivityResponse } from "./contract.js";
import { SESSION_COOKIE_NAME } from "./session-cookie.js";

class FakeResponse extends Writable {
  status: number | undefined;
  headers: Record<string, string> | undefined;
  body = "";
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

async function get(deps: Partial<AccountsServerDeps>, cookie = true): Promise<FakeResponse> {
  const { server } = createAccountsServer({ publicSignupEnabled: true, sessionTtlMs: 3_600_000, trustedProxyHops: 1, ...deps } as AccountsServerDeps);
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const req = Object.assign(Readable.from([]), {
    url: "/api/accounts/activity",
    method: "GET",
    headers: cookie ? { cookie: `${SESSION_COOKIE_NAME}=tok` } : {},
    socket: { remoteAddress: "203.0.113.1" },
  }) as unknown as IncomingMessage;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  listener(req, res as unknown as ServerResponse);
  await finished;
  return res;
}

const session = (role: "admin" | "member" = "member", tenantId = "tenant-7") => ({
  execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId, role, sessionId: "s" }),
});

const BODY: GetActivityResponse = {
  generatedAt: "2026-12-17T00:00:00.000Z",
  syncsInFlight: [],
  queries: null,
  indexing: { chunksLastHour: 1, chunksLast24h: 2 },
  llm: { callsLastHour: 0, totalTokensLastHour: 0, costLastHour: 0 },
};

describe("GET /api/accounts/activity", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns 404 when the feature is not wired", async () => {
    const res = await get({ resolveSession: session() });
    expect(res.status).toBe(404);
  });

  it("returns 401 without a session cookie", async () => {
    const res = await get({ resolveSession: session(), getActivity: { execute: vi.fn() } }, false);
    expect(res.status).toBe(401);
  });

  it("passes the session role and tenant through, returns the body with no-store", async () => {
    const getActivity = { execute: vi.fn().mockResolvedValue(BODY) };
    const res = await get({ resolveSession: session("member", "tenant-7"), getActivity });
    expect(getActivity.execute).toHaveBeenCalledWith({ actingRole: "member", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    expect(res.headers?.["cache-control"]).toBe("no-store");
    expect(JSON.parse(res.body)).toEqual(BODY);
  });

  it("maps ForbiddenError to 403", async () => {
    const getActivity = { execute: vi.fn().mockRejectedValue(new ForbiddenError("read", "Activity")) };
    const res = await get({ resolveSession: session(), getActivity });
    expect(res.status).toBe(403);
  });

  it("maps an unexpected failure to 503 and logs it", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("boom");
    const res = await get({ resolveSession: session(), getActivity: { execute: vi.fn().mockRejectedValue(failure) } });
    expect(res.status).toBe(503);
    expect(spy).toHaveBeenCalledWith("accounts: activity read failed", expect.objectContaining({ error: failure }));
  });

  it("maps a session-resolution crash to 503", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await get({ resolveSession: { execute: vi.fn().mockRejectedValue(new Error("db down")) }, getActivity: { execute: vi.fn() } });
    expect(res.status).toBe(503);
  });
});
