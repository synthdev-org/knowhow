// Adapter tests at the three bridges to other modules' ports (rule 4: fakes only at the port).
import { describe, expect, it, vi } from "vitest";

import { InvalidNoteCursorError } from "../domain/ports.js";
import { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE } from "../domain/scope.js";
import { AgentKeyAuthenticator } from "./identity/agent-key-authenticator.js";
import { IndexingNoteCatalog } from "./indexing/indexing-note-catalog.js";
import { agentNotesSourcedPushSource, RuntimeNoteInboxStatus, RuntimeNotePusher } from "./runtime/runtime-adapters.js";

const TENANT = "t1";
const UUID = "11111111-1111-4111-8111-111111111111";

describe("RuntimeNotePusher", () => {
  it("sends an upsert to the reserved source and container with receipt-time assertedAt and the scopes override", async () => {
    const execute = vi.fn(async () => undefined);
    await new RuntimeNotePusher({ execute, dropUpsertsForPrefix: vi.fn() }, () => new Date("2026-12-23T10:00:00Z")).push(TENANT, { type: "upsert", sourceId: `${UUID}/k`, title: "T", content: "C", format: "markdown", scopes: ["note:r"], visibility: "private", ownerSubject: `user:${UUID}` });
    expect(execute).toHaveBeenCalledWith(
      TENANT,
      AGENT_NOTES_SOURCE,
      AGENT_NOTES_CONTAINER_REF,
      { type: "upsert", document: { sourceId: `${UUID}/k`, sourceUrl: null, title: "T", content: "C", format: "markdown", assertedAt: "2026-12-23T10:00:00.000Z", metadata: {} } },
      // Owner and visibility ride as options (own columns); `metadata` stays empty so a body cannot carry the owner.
      { scopes: ["note:r"], visibility: "private", ownerSubject: `user:${UUID}` },
    );
  });

  it("passes the share stamps as options only when present", async () => {
    const execute = vi.fn(async (..._args: unknown[]) => undefined);
    const ev = { type: "upsert" as const, sourceId: `${UUID}/k`, title: "T", content: "C", format: "markdown" as const, scopes: ["note:_"], visibility: "org" as const, ownerSubject: `user:${UUID}` };
    await new RuntimeNotePusher({ execute, dropUpsertsForPrefix: vi.fn() }).push(TENANT, { ...ev, sharedBy: `user:${UUID}`, sharedAt: "2026-12-27T00:00:00.000Z" });
    expect(execute.mock.calls[0]![4]).toEqual({ scopes: ["note:_"], visibility: "org", ownerSubject: `user:${UUID}`, sharedBy: `user:${UUID}`, sharedAt: "2026-12-27T00:00:00.000Z" });
    await new RuntimeNotePusher({ execute, dropUpsertsForPrefix: vi.fn() }).push(TENANT, ev);
    expect(execute.mock.calls[1]![4]).not.toHaveProperty("sharedBy");
  });

  it("sends a delete without scopes", async () => {
    const execute = vi.fn(async () => undefined);
    await new RuntimeNotePusher({ execute, dropUpsertsForPrefix: vi.fn() }).push(TENANT, { type: "delete", sourceId: `${UUID}/k` });
    expect(execute).toHaveBeenCalledWith(TENANT, AGENT_NOTES_SOURCE, AGENT_NOTES_CONTAINER_REF, { type: "delete", sourceId: `${UUID}/k` });
  });

  it("times out a hung runtime call (rule 12) and propagates a runtime rejection", async () => {
    const hung = new RuntimeNotePusher({ execute: () => new Promise<void>(() => undefined), dropUpsertsForPrefix: vi.fn() }, undefined, 10);
    await expect(hung.push(TENANT, { type: "delete", sourceId: "a/k" })).rejects.toThrow(/timed out/);
    const failing = new RuntimeNotePusher({ execute: async () => Promise.reject(new Error("db")), dropUpsertsForPrefix: vi.fn() });
    await expect(failing.push(TENANT, { type: "delete", sourceId: "a/k" })).rejects.toThrow("db");
  });

  it("drops pending upserts under the caller's literal uuid prefix in the reserved source and container", async () => {
    const dropUpsertsForPrefix = vi.fn(async () => 3);
    expect(await new RuntimeNotePusher({ execute: vi.fn(), dropUpsertsForPrefix }).dropUpsertsForAuthor(TENANT, UUID)).toBe(3);
    expect(dropUpsertsForPrefix).toHaveBeenCalledWith(TENANT, AGENT_NOTES_SOURCE, AGENT_NOTES_CONTAINER_REF, `${UUID}/`, undefined);
    await new RuntimeNotePusher({ execute: vi.fn(), dropUpsertsForPrefix }).dropUpsertsForAuthor(TENANT, UUID, "private");
    expect(dropUpsertsForPrefix).toHaveBeenLastCalledWith(TENANT, AGENT_NOTES_SOURCE, AGENT_NOTES_CONTAINER_REF, `${UUID}/`, "private");
  });

  it("registers the reserved source with the module's scopes allow-list", () => {
    expect(agentNotesSourcedPushSource).toMatchObject({ source: "agent-notes", containerRef: "agent-notes" });
    expect(agentNotesSourcedPushSource.scopesAllowed(["note:repo"])).toBe(true);
    expect(agentNotesSourcedPushSource.scopesAllowed(["global"])).toBe(false);
    const allowed = agentNotesSourcedPushSource.visibilityAllowed!;
    expect(allowed("private", `user:${UUID}`, `${UUID}/k`)).toBe(true);
    expect(allowed("org", `user:${UUID}`, `${UUID}/k`)).toBe(true);
    for (const [v, o] of [["private", null], ["private", "apikey:1"], ["shared", `user:${UUID}`], ["", `user:${UUID}`]] as const) expect(allowed(v, o, `${UUID}/k`)).toBe(false);
    // F6: an owner that is not the source id's author prefix is rejected.
    expect(allowed("private", `user:${UUID}`, "22222222-2222-4222-8222-222222222222/k")).toBe(false);
    expect(allowed("private", `user:${UUID}`, `${UUID}x/k`)).toBe(false);
  });
});

describe("RuntimeNoteInboxStatus", () => {
  it("delegates and drops an undefined reason", async () => {
    const status = { pendingCount: vi.fn(async () => 4), statusOf: vi.fn(async () => ({ state: "parked" as const, reason: "x" })) };
    const a = new RuntimeNoteInboxStatus(status);
    expect(await a.pendingCount(TENANT)).toBe(4);
    expect(await a.statusOf(TENANT, "a/k")).toEqual({ state: "parked", reason: "x" });
    status.statusOf.mockResolvedValueOnce({ state: "none" } as never);
    expect(await a.statusOf(TENANT, "a/k")).toEqual({ state: "none" });
  });
});

const NO_GROUPS = { groupIdsFor: vi.fn(async () => [] as string[]), isMember: vi.fn(async () => false), groupsOf: vi.fn(async () => [] as { id: string; name: string }[]) };

describe("IndexingNoteCatalog", () => {
  const entry = (visibility: "org" | "private" = "org") => ({ sourceId: "agent-notes:a/k", title: "T", visibility, updatedAt: "u" });
  const base = () => ({
    count: vi.fn(async () => 2),
    countAll: vi.fn(async () => 3),
    countByVisibility: vi.fn(async () => ({ org: 0, private: 0, group: 0 })),
    listExpired: vi.fn(async () => ({ items: [] })),
    listGroupNotes: vi.fn(async () => ({ items: [] })),
    exists: vi.fn(async () => true),
    find: vi.fn(async () => ({ sourceId: "a/k", title: null, visibility: "private" as const, updatedAt: "2026-01-01T00:00:00.000Z" })),
    findContent: vi.fn(async () => null),
    list: vi.fn(async () => ({ items: [entry("private")], nextCursor: "c" })),
  });
  const V = `user:${UUID}`;

  it("the cap count is writer-side (every note through countAll, never the viewer-scoped count) and a literal `uuid/` prefix scopes an author", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d, NO_GROUPS);
    await c.count(TENANT);
    await c.count(TENANT, UUID);
    expect(d.countAll).toHaveBeenNthCalledWith(1, TENANT, "agent-notes", undefined);
    expect(d.countAll).toHaveBeenNthCalledWith(2, TENANT, "agent-notes", `agent-notes:${UUID}/`);
    expect(d.count).not.toHaveBeenCalled();
  });

  it("countVisible is the viewer-scoped count; a null viewer counts org only", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d, NO_GROUPS);
    expect(await c.countVisible(TENANT, UUID, UUID)).toBe(2);
    await c.countVisible(TENANT, null);
    expect(d.count).toHaveBeenNthCalledWith(1, TENANT, "agent-notes", V, [], `agent-notes:${UUID}/`);
    expect(d.count).toHaveBeenNthCalledWith(2, TENANT, "agent-notes", null, [], undefined);
    expect(d.countAll).not.toHaveBeenCalled();
  });

  it("qualifies ids on the way in (the runtime stores `{containerRef}:{sourceId}`) and unqualifies list items", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d, NO_GROUPS);
    await c.find(TENANT, "a/k", null);
    expect(d.find).toHaveBeenCalledWith(TENANT, "agent-notes", "agent-notes:a/k", null, []);
    expect((await c.list(TENANT, { viewer: null, order: "newest", limit: 1 })).items[0]!.sourceId).toBe("a/k");
  });

  it("readBody qualifies the id, reads as the caller, and maps a null title to empty", async () => {
    const d = base();
    d.findContent.mockResolvedValueOnce({ title: null, content: "C", visibility: "private" } as never);
    expect(await new IndexingNoteCatalog(d, NO_GROUPS).readBody(TENANT, "a/k", UUID)).toEqual({ title: "", content: "C", visibility: "private" });
    expect(d.findContent).toHaveBeenCalledWith(TENANT, "agent-notes", "agent-notes:a/k", V, []);
    expect(await new IndexingNoteCatalog(d, NO_GROUPS).readBody(TENANT, "a/k", null)).toBeNull();
    expect(d.findContent).toHaveBeenLastCalledWith(TENANT, "agent-notes", "agent-notes:a/k", null, []);
  });

  it("exists and find read as the caller's member id (user:<uuid>), a null viewer as nobody", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d, NO_GROUPS);
    await c.exists(TENANT, "a/k", UUID);
    await c.find(TENANT, "a/k", UUID);
    await c.exists(TENANT, "a/k", null);
    expect(d.exists).toHaveBeenNthCalledWith(1, TENANT, "agent-notes", "agent-notes:a/k", V, []);
    expect(d.find).toHaveBeenCalledWith(TENANT, "agent-notes", "agent-notes:a/k", V, []);
    expect(d.exists).toHaveBeenNthCalledWith(2, TENANT, "agent-notes", "agent-notes:a/k", null, []);
  });

  it("the team list passes the caller as viewer without an author prefix (org plus the caller's own private)", async () => {
    const d = base();
    await new IndexingNoteCatalog(d, NO_GROUPS).list(TENANT, { viewer: UUID, order: "newest", limit: 1 });
    const req = (d.list.mock.calls[0] as unknown as [string, string, Record<string, unknown>])[2];
    expect(req).toEqual({ viewer: V, viewerGroups: [], order: "newest", limit: 1 });
  });

  it("find and readBody carry expiresAt when the row has one", async () => {
    const d = base();
    d.find.mockResolvedValueOnce({ sourceId: "a/k", title: "T", visibility: "org", updatedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-02-01T00:00:00.000Z" } as never);
    expect(await new IndexingNoteCatalog(d, NO_GROUPS).find(TENANT, "a/k", null)).toMatchObject({ expiresAt: "2026-02-01T00:00:00.000Z" });
    d.findContent.mockResolvedValueOnce({ title: "T", content: "C", visibility: "org", expiresAt: "2026-02-01T00:00:00.000Z" } as never);
    expect(await new IndexingNoteCatalog(d, NO_GROUPS).readBody(TENANT, "a/k", null)).toMatchObject({ expiresAt: "2026-02-01T00:00:00.000Z" });
  });
  it("listExpired reads writer-side for the notes source, unqualifies ids and maps nextCursor to hasMore+cursor", async () => {
    const d = base();
    d.listExpired.mockResolvedValueOnce({ items: [{ sourceId: "agent-notes:a/k", visibility: "private", expiresAt: "e" }], nextCursor: "n" } as never);
    const page = await new IndexingNoteCatalog(d, NO_GROUPS).listExpired(TENANT, { now: "2027-01-01T00:00:00Z", limit: 5, cursor: "c" });
    expect(d.listExpired).toHaveBeenCalledWith(TENANT, "agent-notes", { now: "2027-01-01T00:00:00Z", limit: 5, cursor: "c" });
    expect(page).toEqual({ items: [{ sourceId: "a/k", visibility: "private", expiresAt: "e" }], hasMore: true, cursor: "n" });
    expect(await new IndexingNoteCatalog(base(), NO_GROUPS).listExpired(TENANT, { now: "x", limit: 1 })).toEqual({ items: [], hasMore: false });
  });

  it("find tolerates a null title, carries visibility and returns null when absent", async () => {
    const d = base();
    expect(await new IndexingNoteCatalog(d, NO_GROUPS).find(TENANT, "a/k", null)).toEqual({ title: "", updatedAt: "2026-01-01T00:00:00.000Z", visibility: "private" });
    d.find.mockResolvedValueOnce(null as never);
    expect(await new IndexingNoteCatalog(d, NO_GROUPS).find(TENANT, "a/k", null)).toBeNull();
  });

  it("list maps nextCursor to hasMore+cursor, carries visibility, and passes the author prefix and order", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d, NO_GROUPS);
    const page = await c.list(TENANT, { viewer: UUID, authorUuid: UUID, order: "oldest", limit: 5 });
    expect(d.list).toHaveBeenCalledWith(TENANT, "agent-notes", { viewer: V, viewerGroups: [], authorPrefix: `agent-notes:${UUID}/`, order: "oldest", limit: 5 });
    expect(page.items).toEqual([{ sourceId: "a/k", title: "T", updatedAt: "u", visibility: "private" }]);
    expect(page.hasMore).toBe(true);
    // The cursor handed on is bound to the viewer; the inner one is stripped before the catalog sees it.
    await c.list(TENANT, { viewer: UUID, authorUuid: UUID, order: "oldest", limit: 5, cursor: page.cursor! });
    expect(d.list).toHaveBeenLastCalledWith(TENANT, "agent-notes", expect.objectContaining({ cursor: "c" }));
    d.list.mockResolvedValueOnce({ items: [] } as never);
    expect((await c.list(TENANT, { viewer: null, order: "newest", limit: 5 })).hasMore).toBe(false);
  });

  it("a cursor minted for one viewer (or author, or order) is refused for another before the catalog is called", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d, NO_GROUPS);
    const a = await c.list(TENANT, { viewer: UUID, order: "newest", limit: 1 });
    d.list.mockClear();
    for (const other of [{ viewer: "22222222-2222-4222-8222-222222222222" }, { viewer: null }, { viewer: UUID, authorUuid: UUID }, { viewer: UUID, order: "oldest" as const }]) {
      await expect(c.list(TENANT, { order: "newest", limit: 1, ...other, cursor: a.cursor! })).rejects.toBeInstanceOf(InvalidNoteCursorError);
    }
    await expect(c.list(TENANT, { viewer: UUID, order: "newest", limit: 1, cursor: "no-dot" })).rejects.toBeInstanceOf(InvalidNoteCursorError);
    expect(d.list).not.toHaveBeenCalled();
  });

  it("maps a cursor the catalog did not mint to InvalidNoteCursorError, other errors pass through", async () => {
    const { MalformedDocumentCatalogCursorError } = await import("@knowhow/indexing");
    const d = base();
    const c = new IndexingNoteCatalog(d, NO_GROUPS);
    const { cursor } = await c.list(TENANT, { viewer: null, order: "newest", limit: 1 });
    d.list.mockRejectedValueOnce(new MalformedDocumentCatalogCursorError());
    await expect(c.list(TENANT, { viewer: null, order: "newest", limit: 1, cursor: cursor! })).rejects.toBeInstanceOf(InvalidNoteCursorError);
    d.list.mockRejectedValueOnce(new Error("db"));
    await expect(c.list(TENANT, { viewer: null, order: "newest", limit: 1 })).rejects.toThrow("db");
  });

  describe("group set (plan-memory-groups.md D1/D3)", () => {
    const G1 = "11111111-1111-1111-1111-111111111111";
    const G2 = "22222222-2222-2222-2222-222222222222";
    const withGroups = (ids: readonly string[] | Error | "hang") => ({
      groupIdsFor: vi.fn(async () => {
        if (ids === "hang") return new Promise<string[]>(() => undefined);
        if (ids instanceof Error) throw ids;
        return ids as string[];
      }),
      isMember: vi.fn(async () => false), groupsOf: vi.fn(async () => [] as { id: string; name: string }[]),
    });

    it("warns once a minute on a failed lookup with tenant and error class only", async () => {
      const warn = vi.fn();
      let now = 0;
      const c = new IndexingNoteCatalog(base(), withGroups(new TypeError("secret detail")), 20, { warn, info: vi.fn() }, () => now);
      for (let i = 0; i < 3; i++) await c.exists(TENANT, "a/k", UUID);
      expect(warn.mock.calls).toEqual([["identity.group_lookup_failed", { tenantId: TENANT, outcome: "error", error_class: "TypeError" }]]);
      now = 61_000;
      await c.exists(TENANT, "a/k", UUID);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it("resolves the caller's live groups on EVERY call (never cached) and hands them to each member-facing read", async () => {
      const d = base();
      const g = withGroups([G1]);
      const c = new IndexingNoteCatalog(d, g);
      await c.countVisible(TENANT, UUID);
      await c.exists(TENANT, "a/k", UUID);
      await c.find(TENANT, "a/k", UUID);
      await c.readBody(TENANT, "a/k", UUID);
      await c.list(TENANT, { viewer: UUID, order: "newest", limit: 1 });
      expect(g.groupIdsFor).toHaveBeenCalledTimes(5);
      expect(g.groupIdsFor).toHaveBeenCalledWith(TENANT, UUID);
      expect((d.count.mock.calls[0] as unknown[])[3]).toEqual([G1]);
      expect((d.exists.mock.calls[0] as unknown[])[4]).toEqual([G1]);
      expect((d.find.mock.calls[0] as unknown[])[4]).toEqual([G1]);
      expect((d.findContent.mock.calls[0] as unknown[])[4]).toEqual([G1]);
      expect((d.list.mock.calls[0] as unknown as [string, string, { viewerGroups: string[] }])[2].viewerGroups).toEqual([G1]);
    });

    it.each([
      ["a throwing lookup", new Error("db down")],
      ["a hung lookup (timeout)", "hang" as const],
    ])("%s narrows to no groups, never widens", async (_name, failure) => {
      const d = base();
      const c = new IndexingNoteCatalog(d, withGroups(failure), 20);
      await c.exists(TENANT, "a/k", UUID);
      expect((d.exists.mock.calls[0] as unknown[])[4]).toEqual([]);
    });

    it("no viewer means no lookup at all", async () => {
      const d = base();
      const g = withGroups([G1]);
      await new IndexingNoteCatalog(d, g).exists(TENANT, "a/k", null);
      expect(g.groupIdsFor).not.toHaveBeenCalled();
      expect((d.exists.mock.calls[0] as unknown[])[4]).toEqual([]);
    });

    it("a page cursor minted under one group set is refused under another (membership change revokes), and groupless cursors keep their old binding", async () => {
      const d = base();
      const first = await new IndexingNoteCatalog(d, withGroups([G1])).list(TENANT, { viewer: UUID, order: "newest", limit: 1 });
      expect(first.cursor).toBeDefined();
      await expect(new IndexingNoteCatalog(d, withGroups([G1, G2])).list(TENANT, { viewer: UUID, order: "newest", limit: 1, cursor: first.cursor! })).rejects.toThrow("invalid note cursor");
      await expect(new IndexingNoteCatalog(d, NO_GROUPS).list(TENANT, { viewer: UUID, order: "newest", limit: 1, cursor: first.cursor! })).rejects.toThrow("invalid note cursor");
      const same = await new IndexingNoteCatalog(d, withGroups([G1])).list(TENANT, { viewer: UUID, order: "newest", limit: 1, cursor: first.cursor! });
      expect(same.items).toHaveLength(1);
      // order of the set does not matter
      const ab = await new IndexingNoteCatalog(d, withGroups([G1, G2])).list(TENANT, { viewer: UUID, order: "newest", limit: 1 });
      await expect(new IndexingNoteCatalog(d, withGroups([G2, G1])).list(TENANT, { viewer: UUID, order: "newest", limit: 1, cursor: ab.cursor! })).resolves.toBeDefined();
    });
  });
});

describe("AgentKeyAuthenticator", () => {
  const principal = (subject: string, memberId?: string) => ({
    ok: true as const,
    principal: { tenantId: TENANT, accessLevel: "public" as const, subject, ...(memberId === undefined ? {} : { memberId }) },
    displayName: "Ada",
  });

  it("offers only the agent_note_key kind and returns tenant, bare uuid author and display name", async () => {
    const resolve = vi.fn(async () => principal(`user:${UUID}`, UUID));
    expect(await new AgentKeyAuthenticator({ resolve }).authenticate("knk_x")).toEqual({ ok: true, tenantId: TENANT, authorUuid: UUID, displayName: "Ada" });
    expect(resolve).toHaveBeenCalledWith({ kind: "agent_note_key", token: "knk_x" });
  });

  it("passes the resolver's failure reasons through, and refuses a subject it cannot attribute", async () => {
    expect(await new AgentKeyAuthenticator({ resolve: async () => ({ ok: false, reason: "tenant_unusable" }) }).authenticate("k")).toEqual({ ok: false, reason: "tenant_unusable" });
    expect(await new AgentKeyAuthenticator({ resolve: async () => ({ ok: false, reason: "unauthenticated" }) }).authenticate("k")).toEqual({ ok: false, reason: "unauthenticated" });
    for (const bad of ["apikey:1", `${UUID}/x`, "not-a-uuid", ""]) {
      const missing = vi.fn();
      expect(await new AgentKeyAuthenticator({ resolve: async () => principal(`user:${UUID}`, bad) }, missing).authenticate("k")).toEqual({ ok: false, reason: "unauthenticated" });
      expect(missing).toHaveBeenCalledTimes(1);
    }
  });

  it("fails closed on a principal without memberId, even when the subject looks like user:<uuid>", async () => {
    expect(await new AgentKeyAuthenticator({ resolve: async () => principal(`user:${UUID}`) }).authenticate("k")).toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("uses memberId, not the subject, as the author", async () => {
    const other = "22222222-2222-4222-8222-222222222222";
    expect(await new AgentKeyAuthenticator({ resolve: async () => principal(`user:${other}`, UUID) }).authenticate("k")).toMatchObject({ ok: true, authorUuid: UUID });
  });
});
