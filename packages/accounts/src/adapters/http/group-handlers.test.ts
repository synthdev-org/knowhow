// /api/accounts/groups* through the real createAccountsServer dispatch, with fake use cases and a fake resolveSession.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, GroupConflictError, GroupNotFoundError, ValidationError } from "../../domain/errors.js";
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

async function dispatch(deps: AccountsServerDeps, opts: { url: string; method?: string; cookie?: boolean; body?: unknown }): Promise<FakeResponse> {
  const { server } = createAccountsServer(deps);
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const chunks = opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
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
const G = "11111111-1111-4111-8111-111111111111";
const U = "22222222-2222-4222-8222-222222222222";
const GROUP = { id: G, tenantId: "tenant-1", name: "Platform", source: "local" as const, externalId: null, createdBy: "user-1", createdAt: "2026-12-29T00:00:00.000Z", updatedAt: "2026-12-29T00:00:00.000Z" };

function groups(overrides: Partial<NonNullable<AccountsServerDeps["groups"]>> = {}): NonNullable<AccountsServerDeps["groups"]> {
  return {
    listGroups: { execute: vi.fn().mockResolvedValue([{ ...GROUP, memberCount: 2 }]) },
    createGroup: { execute: vi.fn().mockResolvedValue(GROUP) },
    renameGroup: { execute: vi.fn().mockResolvedValue(GROUP) },
    deleteGroup: { execute: vi.fn().mockResolvedValue(undefined) },
    listGroupMembers: { execute: vi.fn().mockResolvedValue([{ groupId: G, userId: U, email: "a@b.c", source: "local", addedAt: "2026-12-29T00:00:00.000Z" }]) },
    addGroupMember: { execute: vi.fn().mockResolvedValue("added") },
    removeGroupMember: { execute: vi.fn().mockResolvedValue(true) },
    ...overrides,
  };
}

const ROUTES = [
  ["GET", "/api/accounts/groups"],
  ["POST", "/api/accounts/groups"],
  ["GET", "/api/accounts/groups/mine"],
  ["PATCH", `/api/accounts/groups/${G}`],
  ["DELETE", `/api/accounts/groups/${G}`],
  ["GET", `/api/accounts/groups/${G}/members`],
  ["POST", `/api/accounts/groups/${G}/members`],
  ["DELETE", `/api/accounts/groups/${G}/members/${U}`],
] as const;

describe("group routes", () => {
  it.each(ROUTES)("%s %s answers 404 when the group routes are not wired", async (method, url) => {
    expect((await dispatch(buildDeps({ resolveSession: session("admin") }), { url, method, body: {} })).status).toBe(404);
  });

  it.each(ROUTES)("%s %s answers 401 with no session cookie", async (method, url) => {
    const deps = buildDeps({ resolveSession: session("admin"), groups: groups() });
    expect((await dispatch(deps, { url, method, cookie: false, body: {} })).status).toBe(401);
  });

  it("reports groupsEnabled on GET /session only when wired", async () => {
    const on = await dispatch(buildDeps({ resolveSession: session("admin"), groups: groups() }), { url: "/api/accounts/session" });
    const off = await dispatch(buildDeps({ resolveSession: session("admin") }), { url: "/api/accounts/session" });
    expect(JSON.parse(on.body).groupsEnabled).toBe(true);
    expect(JSON.parse(off.body).groupsEnabled).toBe(false);
  });

  it("passes the session's tenant, user and role to the use case, never a body-supplied tenant", async () => {
    const g = groups();
    const res = await dispatch(buildDeps({ resolveSession: session("admin"), groups: g }), { url: "/api/accounts/groups", method: "POST", body: { name: "Platform" } });
    expect(res.status).toBe(201);
    expect(g.createGroup.execute).toHaveBeenCalledWith({ actingRole: "admin", actingUserId: "user-1", tenantId: "tenant-1", name: "Platform" });
    expect(JSON.parse(res.body)).toEqual({ group: { id: G, name: "Platform", source: "local", memberCount: 0, createdAt: GROUP.createdAt, updatedAt: GROUP.updatedAt } });
  });

  it.each([{ name: "x", tenantId: "other" }, { name: 5 }, {}])("rejects the bad body %j with 400", async (body) => {
    const g = groups();
    const res = await dispatch(buildDeps({ resolveSession: session("admin"), groups: g }), { url: "/api/accounts/groups", method: "POST", body });
    expect(res.status).toBe(400);
    expect(g.createGroup.execute).not.toHaveBeenCalled();
  });

  it("maps ForbiddenError to 403, conflict reasons to 409, not found to 404, validation to 400 with the field", async () => {
    const forbidden = groups({ createGroup: { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "Group")) } });
    expect((await dispatch(buildDeps({ resolveSession: session("member"), groups: forbidden }), { url: "/api/accounts/groups", method: "POST", body: { name: "x" } })).status).toBe(403);

    const taken = groups({ createGroup: { execute: vi.fn().mockRejectedValue(new GroupConflictError("name_taken")) } });
    const r = await dispatch(buildDeps({ resolveSession: session("admin"), groups: taken }), { url: "/api/accounts/groups", method: "POST", body: { name: "x" } });
    expect([r.status, JSON.parse(r.body)]).toEqual([409, { error: "name_taken" }]);

    const gone = groups({ deleteGroup: { execute: vi.fn().mockRejectedValue(new GroupNotFoundError()) } });
    expect((await dispatch(buildDeps({ resolveSession: session("admin"), groups: gone }), { url: `/api/accounts/groups/${G}`, method: "DELETE" })).status).toBe(404);

    const bad = groups({ createGroup: { execute: vi.fn().mockRejectedValue(new ValidationError("name", "empty")) } });
    const v = await dispatch(buildDeps({ resolveSession: session("admin"), groups: bad }), { url: "/api/accounts/groups", method: "POST", body: { name: " " } });
    expect([v.status, JSON.parse(v.body)]).toEqual([400, { error: "validation_failed", field: "name" }]);
  });

  it("answers an unexpected use-case failure with 503, not a stack", async () => {
    const down = groups({ listGroups: { execute: vi.fn().mockRejectedValue(new Error("pg down")) } });
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = await dispatch(buildDeps({ resolveSession: session("admin"), groups: down }), { url: "/api/accounts/groups" });
    errors.mockRestore();
    expect([res.status, JSON.parse(res.body)]).toEqual([503, { error: "unavailable" }]);
  });

  it("a non-uuid path id is 404, identical to an absent group, and never reaches the use case", async () => {
    const g = groups();
    const deps = buildDeps({ resolveSession: session("admin"), groups: g });
    for (const [method, url] of [["DELETE", "/api/accounts/groups/not-a-uuid"], ["GET", "/api/accounts/groups/not-a-uuid/members"], ["DELETE", `/api/accounts/groups/${G}/members/not-a-uuid`]] as const) {
      expect((await dispatch(deps, { url, method })).status).toBe(404);
    }
    expect(g.deleteGroup.execute).not.toHaveBeenCalled();
    expect(g.listGroupMembers.execute).not.toHaveBeenCalled();
    expect(g.removeGroupMember.execute).not.toHaveBeenCalled();
  });

  it("add member answers 201 when added and 200 when already a member; remove answers 204", async () => {
    const g = groups();
    const deps = buildDeps({ resolveSession: session("admin"), groups: g });
    expect((await dispatch(deps, { url: `/api/accounts/groups/${G}/members`, method: "POST", body: { userId: U } })).status).toBe(201);
    (g.addGroupMember.execute as ReturnType<typeof vi.fn>).mockResolvedValue("exists");
    expect((await dispatch(deps, { url: `/api/accounts/groups/${G}/members`, method: "POST", body: { userId: U } })).status).toBe(200);
    expect((await dispatch(deps, { url: `/api/accounts/groups/${G}/members/${U}`, method: "DELETE" })).status).toBe(204);
  });

  it("GET /groups/mine narrows to the caller's own groups", async () => {
    const g = groups();
    await dispatch(buildDeps({ resolveSession: session("admin"), groups: g }), { url: "/api/accounts/groups/mine" });
    expect(g.listGroups.execute).toHaveBeenCalledWith(expect.objectContaining({ mineOnly: true }));
  });

  it("emits closed-enum request metrics with route and outcome only", async () => {
    const request = vi.fn();
    const g = groups({ metrics: { request } });
    const deps = buildDeps({ resolveSession: session("admin"), groups: g });
    await dispatch(deps, { url: "/api/accounts/groups" });
    await dispatch(deps, { url: "/api/accounts/groups", method: "POST", body: {} });
    expect(request.mock.calls).toEqual([["list", "ok"], ["create", "validation"]]);
  });

  it("counts the 204 routes (delete, member_remove) as ok and a missing group as not_found", async () => {
    const request = vi.fn();
    const g = groups({ metrics: { request }, deleteGroup: { execute: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new GroupNotFoundError()) } });
    const deps = buildDeps({ resolveSession: session("admin"), groups: g });
    await dispatch(deps, { url: `/api/accounts/groups/${G}`, method: "DELETE" });
    await dispatch(deps, { url: `/api/accounts/groups/${G}`, method: "DELETE" });
    await dispatch(deps, { url: `/api/accounts/groups/${G}/members/${U}`, method: "DELETE" });
    expect(request.mock.calls).toEqual([["delete", "ok"], ["delete", "not_found"], ["member_remove", "ok"]]);
  });
});
