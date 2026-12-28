// Flag-off starts nothing (R17) and the real use cases + real adapters over fake ports on the real listener
// (plan Phase 3 "one real-use-case HTTP test", minus Postgres: the DB-backed adapters have their own integration tests).
import type { AddressInfo } from "node:net";

import type { DocumentCatalog } from "@knowhow/indexing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { composeAgentNotesExpiryScheduler, composeAgentNotesServer, composeAgentNotesUseCases, notesLimitsFrom, startAgentNotesListener, type AgentNotesComposeDeps } from "./compose-agent-notes.js";

const TENANT = "11111111-0000-4000-8000-000000000001";
const ME = "22222222-0000-4000-8000-000000000002";
const noopMetrics = Object.fromEntries(["accepted", "forgotten", "forgetAll", "rejected", "shared", "rateLimited", "limitReached", "inboxBacklog", "secretRejected", "pushError", "disputesWritten", "anchoredWritten", "tenantSeen", "expirySweepRun", "expirySweepDuration", "expired", "forgetAllRequested", "forgetAllPendingDropped", "ttlApplied", "expiryTick", "expiryTickError", "expiryLastTick", "expiryDeferred", "expiryError"].map((k) => [k, vi.fn()])) as unknown as AgentNotesComposeDeps["metrics"];

function deps(over: Partial<AgentNotesComposeDeps> & { enabled?: boolean } = {}) {
  // keys are stored qualified, as the runtime does: `{containerRef}:{sourceId}`
  const docs = new Map<string, { title: string; updatedAt: string }>();
  const ingested: unknown[][] = [];
  const catalog: DocumentCatalog = {
    count: async (_t, _s, _viewer, prefix) => [...docs.keys()].filter((k) => !prefix || k.startsWith(prefix)).length,
    countAll: async (_t, _s, prefix) => [...docs.keys()].filter((k) => !prefix || k.startsWith(prefix)).length,
    listExpired: async () => ({ items: [] }),
    exists: async (_t, _s, id) => docs.has(id),
    find: async (_t, _s, id) => (docs.has(id) ? { sourceId: id, title: docs.get(id)!.title, updatedAt: docs.get(id)!.updatedAt, visibility: "org" as const } : null),
    findContent: async () => null,
    list: async (_t, _s, req) => ({ items: [...docs].filter(([k]) => !req.authorPrefix || k.startsWith(req.authorPrefix)).map(([sourceId, d]) => ({ sourceId, visibility: "org" as const, ...d })).slice(0, req.limit) }),
  };
  const d: AgentNotesComposeDeps = {
    config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: over.enabled === false ? "false" : "true" }), port: 0 },
    ingest: { execute: async (...args: unknown[]) => void ingested.push(args) } as never,
    inboxStatus: { pendingCount: async () => 0, statusOf: async () => ({ state: "none" as const }) },
    documentCatalog: catalog,
    agentKeyResolver: {
      resolve: async (c) =>
        c.kind === "agent_note_key" && c.token === "knk_ok"
          ? { ok: true as const, principal: { tenantId: TENANT, accessLevel: "public" as const, subject: `user:${ME}`, memberId: ME }, displayName: "Ada" }
          : { ok: false as const, reason: "unauthenticated" as const },
    },
    metrics: noopMetrics,
    ...over,
  };
  return { d, docs, ingested };
}

let open: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(open.map((o) => o.close()));
  open = [];
});

describe("expiry scheduler flags", () => {
  const cfg = (env: NodeJS.ProcessEnv) => ({ ...loadAgentNotesConfig(env), port: 0 });
  it.each([{}, { AGENT_NOTES_ENABLED: "true" }, { AGENT_NOTES_EXPIRY_ENABLED: "true" }])("constructs nothing and starts no timer for %j", (env) => {
    const touched = vi.fn();
    const trap = new Proxy({}, { get: (_t, p) => (touched(String(p)), undefined) });
    const scheduleTick = vi.fn();
    const listActiveTenantIds = vi.fn();
    const { d } = deps();
    expect(composeAgentNotesExpiryScheduler({ ...d, config: cfg(env), ingest: trap as never, inboxStatus: trap as never, scheduleTick, listActiveTenantIds })).toBeUndefined();
    expect(touched).not.toHaveBeenCalled();
    expect(scheduleTick).not.toHaveBeenCalled();
    expect(listActiveTenantIds).not.toHaveBeenCalled();
  });

  it("both flags on: a scheduler that starts exactly one injected timer at the configured interval", () => {
    const scheduleTick = vi.fn(() => ({ cancel: () => undefined }));
    const { d } = deps();
    const s = composeAgentNotesExpiryScheduler({ ...d, config: cfg({ AGENT_NOTES_ENABLED: "true", AGENT_NOTES_EXPIRY_ENABLED: "true", AGENT_NOTES_EXPIRY_INTERVAL_MS: "1234" }), scheduleTick, listActiveTenantIds: async () => [] });
    expect(s).toBeDefined();
    s!.start();
    expect(scheduleTick).toHaveBeenCalledOnce();
    expect(scheduleTick).toHaveBeenCalledWith(expect.any(Function), 1234);
  });
});

describe("flag off (R17)", () => {
  it("composeAgentNotesServer builds nothing: no dependency is touched", () => {
    const touched = vi.fn();
    const trap = new Proxy({}, { get: (_t, p) => (touched(String(p)), undefined) });
    const { d } = deps({ enabled: false, ingest: trap as never, inboxStatus: trap as never, agentKeyResolver: trap as never });
    expect(composeAgentNotesServer(d)).toBeUndefined();
    expect(touched).not.toHaveBeenCalled();
  });

  it("startAgentNotesListener starts no listener and does not throw", () => {
    expect(startAgentNotesListener(deps({ enabled: false }).d)).toBeUndefined();
  });
});

describe("flag on: real use cases and adapters over fake ports", () => {
  async function up(over: Parameters<typeof deps>[0] = {}) {
    const x = deps(over);
    const server = startAgentNotesListener(x.d)!;
    expect(server).toBeDefined();
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    open.push({ close: () => new Promise<void>((r) => server.close(() => r())) });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown, token = "knk_ok") => {
      const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined && { "content-type": "application/json" }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
    return { ...x, call };
  }

  it("write goes to the runtime once: reserved source and container, author-namespaced id, rendered header, note scope, receipt time", async () => {
    const t = await up();
    const r = await t.call("PUT", "/v1/notes/payments/retry", { title: "Retry", body: "Use backoff.", repo: "acme/pay" });
    expect(r.status).toBe(202);
    expect(t.ingested).toHaveLength(1);
    const [tenant, source, container, event, options] = t.ingested[0] as [string, string, string, any, any];
    expect([tenant, source, container]).toEqual([TENANT, "agent-notes", "agent-notes"]);
    expect(event.type).toBe("upsert");
    expect(event.document.sourceId).toBe(`${ME}/payments/retry`);
    expect(event.document.content).toContain("Author: Ada (user:" + ME + ")");
    expect(event.document.content).toContain("Repo: acme/pay");
    expect(options).toEqual({ scopes: ["note:acme/pay"], visibility: "org", ownerSubject: `user:${ME}` });
  });

  it("AGENT_NOTES_PRIVATE_ENABLED reaches the write path: the same request is stamped private, owner unchanged", async () => {
    const config = { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true", AGENT_NOTES_PRIVATE_ENABLED: "true" }), port: 0 };
    const t = await up({ config });
    expect((await t.call("PUT", "/v1/notes/payments/retry", { title: "Retry", body: "Use backoff." })).status).toBe(202);
    expect((t.ingested[0] as unknown[])[4]).toMatchObject({ visibility: "private", ownerSubject: `user:${ME}` });
  });

  it("an api_key-shaped token is the wrong kind: uniform 401 and nothing is ingested", async () => {
    const t = await up();
    const r = await t.call("PUT", "/v1/notes/k", { title: "t", body: "b" }, "an_api_key_token");
    expect(r.status).toBe(401);
    expect(t.ingested).toHaveLength(0);
  });

  it("forget sends a delete for the caller's own id; list and state read through the catalog adapter", async () => {
    const t = await up();
    t.docs.set(`agent-notes:${ME}/a`, { title: "Title A", updatedAt: "2026-01-01T00:00:00.000Z" });
    expect((await t.call("GET", "/v1/notes/a")).json).toEqual({ key: "a", state: "indexed", title: "Title A", updated_at: "2026-01-01T00:00:00.000Z", visibility: "org" });
    const list = await t.call("GET", "/v1/notes");
    expect(list.json).toMatchObject({ count_total: 1, count_mine: 1, items: [{ key: "a", author: ME }] });
    expect((await t.call("DELETE", "/v1/notes/a")).status).toBe(202);
    expect(t.ingested[0]).toEqual([TENANT, "agent-notes", "agent-notes", { type: "delete", sourceId: `${ME}/a` }]);
  });

  it("configured caps are applied: a new key over the author cap is refused with 409", async () => {
    const t = await up({ config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true", AGENT_NOTES_AUTHOR_CAP: "1" }), port: 0 } });
    t.docs.set(`agent-notes:${ME}/one`, { title: "x", updatedAt: "2026-01-01T00:00:00.000Z" });
    const r = await t.call("PUT", "/v1/notes/two", { title: "t", body: "b" });
    expect(r.status).toBe(409);
    expect(r.json.error_code).toBe("author_limit_reached");
  });

  it("notesLimitsFrom carries the configured caps and lowered body cap", () => {
    const c = loadAgentNotesConfig({ AGENT_NOTES_TENANT_CAP: "9", AGENT_NOTES_AUTHOR_CAP: "3", AGENT_NOTES_INBOX_MAX: "5", AGENT_NOTES_BODY_MAX_CHARS: "400" });
    expect(notesLimitsFrom(c)).toMatchObject({ tenantCap: 9, authorCap: 3, inboxMax: 5, caps: { bodyMaxChars: 400, bodyMaxBytes: 32768 } });
  });

  it("notesLimitsFrom maps the default ttl, and leaves it unset by default", () => {
    expect(notesLimitsFrom(loadAgentNotesConfig({ AGENT_NOTES_DEFAULT_TTL_DAYS: "30", AGENT_NOTES_EXPIRY_ENABLED: "true" })).defaultTtlDays).toBe(30);
    expect(notesLimitsFrom(loadAgentNotesConfig({}))).not.toHaveProperty("defaultTtlDays");
  });

  it("composeAgentNotesUseCases passes the tenant settings through to remember (tenant ttl stamps expiresAt)", async () => {
    const { d, ingested } = deps();
    const useCases = composeAgentNotesUseCases({ ...d, tenantSettings: { defaultTtlDays: async () => 3 } });
    const r = await useCases.remember.execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "Ada", key: "k", payload: { title: "t", body: "b" } });
    expect(r.ok && r.value.expiresAt).toBeTruthy();
    expect(ingested).toHaveLength(1);
  });

  it("composeAgentNotesUseCases returns one instance per use case, and the listener uses the injected set (shared count cache, R19 parity)", async () => {
    const { d, ingested } = deps();
    const useCases = composeAgentNotesUseCases(d);
    expect(Object.keys(useCases).sort()).toEqual(["forget", "forgetAll", "getNote", "listNotes", "remember", "share"]);
    const spy = vi.spyOn(useCases.remember, "execute");
    const composed = composeAgentNotesServer({ ...d, useCases })!;
    open.push(composed);
    await new Promise<void>((r) => composed.server.listen(0, r));
    const port = (composed.server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/v1/notes/k`, { method: "PUT", headers: { authorization: "Bearer knk_ok", "content-type": "application/json" }, body: JSON.stringify({ title: "t", body: "b" }) });
    expect(res.status).toBe(202);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(ingested).toHaveLength(1);
  });

  it("the use cases carry the configured limits and the metrics: a share through the shared set records the transition", async () => {
    const shared = vi.fn();
    const { d } = deps({ metrics: { ...noopMetrics, shared } as never });
    const { share } = composeAgentNotesUseCases(d);
    const r = await share.execute({ tenantId: TENANT, authorUuid: ME, key: "missing", target: "org" });
    expect(r).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(shared).toHaveBeenCalledWith("share", "not_found");
  });
});
