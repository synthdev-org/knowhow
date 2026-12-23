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
    await new RuntimeNotePusher({ execute }, () => new Date("2026-12-23T10:00:00Z")).push(TENANT, { type: "upsert", sourceId: `${UUID}/k`, title: "T", content: "C", format: "markdown", scopes: ["note:r"] });
    expect(execute).toHaveBeenCalledWith(
      TENANT,
      AGENT_NOTES_SOURCE,
      AGENT_NOTES_CONTAINER_REF,
      { type: "upsert", document: { sourceId: `${UUID}/k`, sourceUrl: null, title: "T", content: "C", format: "markdown", assertedAt: "2026-12-23T10:00:00.000Z", metadata: {} } },
      { scopes: ["note:r"] },
    );
  });

  it("sends a delete without scopes", async () => {
    const execute = vi.fn(async () => undefined);
    await new RuntimeNotePusher({ execute }).push(TENANT, { type: "delete", sourceId: `${UUID}/k` });
    expect(execute).toHaveBeenCalledWith(TENANT, AGENT_NOTES_SOURCE, AGENT_NOTES_CONTAINER_REF, { type: "delete", sourceId: `${UUID}/k` });
  });

  it("times out a hung runtime call (rule 12) and propagates a runtime rejection", async () => {
    const hung = new RuntimeNotePusher({ execute: () => new Promise<void>(() => undefined) }, undefined, 10);
    await expect(hung.push(TENANT, { type: "delete", sourceId: "a/k" })).rejects.toThrow(/timed out/);
    const failing = new RuntimeNotePusher({ execute: async () => Promise.reject(new Error("db")) });
    await expect(failing.push(TENANT, { type: "delete", sourceId: "a/k" })).rejects.toThrow("db");
  });

  it("registers the reserved source with the module's scopes allow-list", () => {
    expect(agentNotesSourcedPushSource).toMatchObject({ source: "agent-notes", containerRef: "agent-notes" });
    expect(agentNotesSourcedPushSource.scopesAllowed(["note:repo"])).toBe(true);
    expect(agentNotesSourcedPushSource.scopesAllowed(["global"])).toBe(false);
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

describe("IndexingNoteCatalog", () => {
  const base = () => ({
    count: vi.fn(async () => 3),
    exists: vi.fn(async () => true),
    find: vi.fn(async () => ({ sourceId: "a/k", title: null, updatedAt: "2026-01-01T00:00:00.000Z" })),
    list: vi.fn(async () => ({ items: [{ sourceId: "agent-notes:a/k", title: "T", updatedAt: "u" }], nextCursor: "c" })),
  });

  it("scopes every call to the agent-notes source and turns an author into a literal `uuid/` prefix", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d);
    await c.count(TENANT);
    await c.count(TENANT, UUID);
    await c.exists(TENANT, "a/k");
    expect(d.count).toHaveBeenNthCalledWith(1, TENANT, "agent-notes", undefined);
    expect(d.count).toHaveBeenNthCalledWith(2, TENANT, "agent-notes", `agent-notes:${UUID}/`);
    expect(d.exists).toHaveBeenCalledWith(TENANT, "agent-notes", "agent-notes:a/k");
  });

  it("qualifies ids on the way in (the runtime stores `{containerRef}:{sourceId}`) and unqualifies list items", async () => {
    const d = base();
    const c = new IndexingNoteCatalog(d);
    await c.find(TENANT, "a/k");
    expect(d.find).toHaveBeenCalledWith(TENANT, "agent-notes", "agent-notes:a/k");
    expect((await c.list(TENANT, { order: "newest", limit: 1 })).items[0]!.sourceId).toBe("a/k");
  });

  it("find tolerates a null title and returns null when absent", async () => {
    const d = base();
    expect(await new IndexingNoteCatalog(d).find(TENANT, "a/k")).toEqual({ title: "", updatedAt: "2026-01-01T00:00:00.000Z" });
    d.find.mockResolvedValueOnce(null as never);
    expect(await new IndexingNoteCatalog(d).find(TENANT, "a/k")).toBeNull();
  });

  it("list maps nextCursor to hasMore+cursor and passes the author prefix, order and cursor", async () => {
    const d = base();
    const page = await new IndexingNoteCatalog(d).list(TENANT, { authorUuid: UUID, order: "oldest", limit: 5, cursor: "x" });
    expect(d.list).toHaveBeenCalledWith(TENANT, "agent-notes", { authorPrefix: `agent-notes:${UUID}/`, order: "oldest", limit: 5, cursor: "x" });
    expect(page).toEqual({ items: [{ sourceId: "a/k", title: "T", updatedAt: "u" }], hasMore: true, cursor: "c" });
    d.list.mockResolvedValueOnce({ items: [] } as never);
    expect((await new IndexingNoteCatalog(d).list(TENANT, { order: "newest", limit: 5 })).hasMore).toBe(false);
  });

  it("maps a cursor the catalog did not mint to InvalidNoteCursorError, other errors pass through", async () => {
    const { MalformedDocumentCatalogCursorError } = await import("@knowhow/indexing");
    const d = base();
    d.list.mockRejectedValueOnce(new MalformedDocumentCatalogCursorError());
    await expect(new IndexingNoteCatalog(d).list(TENANT, { order: "newest", limit: 1, cursor: "bad" })).rejects.toBeInstanceOf(InvalidNoteCursorError);
    d.list.mockRejectedValueOnce(new Error("db"));
    await expect(new IndexingNoteCatalog(d).list(TENANT, { order: "newest", limit: 1 })).rejects.toThrow("db");
  });
});

describe("AgentKeyAuthenticator", () => {
  const principal = (subject: string) => ({ ok: true as const, principal: { tenantId: TENANT, accessLevel: "public" as const, subject }, displayName: "Ada" });

  it("offers only the agent_note_key kind and returns tenant, bare uuid author and display name", async () => {
    const resolve = vi.fn(async () => principal(`user:${UUID}`));
    expect(await new AgentKeyAuthenticator({ resolve }).authenticate("knk_x")).toEqual({ ok: true, tenantId: TENANT, authorUuid: UUID, displayName: "Ada" });
    expect(resolve).toHaveBeenCalledWith({ kind: "agent_note_key", token: "knk_x" });
  });

  it("passes the resolver's failure reasons through, and refuses a subject it cannot attribute", async () => {
    expect(await new AgentKeyAuthenticator({ resolve: async () => ({ ok: false, reason: "tenant_unusable" }) }).authenticate("k")).toEqual({ ok: false, reason: "tenant_unusable" });
    expect(await new AgentKeyAuthenticator({ resolve: async () => ({ ok: false, reason: "unauthenticated" }) }).authenticate("k")).toEqual({ ok: false, reason: "unauthenticated" });
    for (const bad of ["apikey:1", `user:${UUID}/x`, "user:not-a-uuid", ""]) {
      expect(await new AgentKeyAuthenticator({ resolve: async () => principal(bad) }).authenticate("k")).toEqual({ ok: false, reason: "unauthenticated" });
    }
  });
});
