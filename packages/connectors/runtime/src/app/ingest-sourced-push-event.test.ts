// Unit tests for IngestSourcedPushEvent (spec-agent-notes.md D1/D3, R20c).
// Faked PushInboxStore only (rule-testing rule 4).

import { describe, expect, it, vi } from "vitest";

import type { SourcedPushSource } from "../domain/sourced-push-source.js";
import type { SyncEvent } from "../domain/spi.js";
import { IngestPushEvent } from "./ingest-push-event.js";
import { IngestSourcedPushEvent, SourcedPushRejectedError } from "./ingest-sourced-push-event.js";
import { fakePushInboxStore, makePushInboxRow } from "./test-support.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const REF = "agent-notes";

const NOTES: SourcedPushSource = {
  source: "agent-notes",
  containerRef: REF,
  scopesAllowed: (scopes) => scopes.length === 1 && /^note:[a-z0-9_-]+$/.test(scopes[0]!),
};

const upsert = (sourceId: string): SyncEvent => ({
  type: "upsert",
  document: {
    sourceId,
    sourceUrl: "",
    title: "t",
    content: "c",
    format: "markdown",
    assertedAt: "2026-01-01T00:00:00.000Z",
    metadata: {},
  },
});
const del = (sourceId: string): SyncEvent => ({ type: "delete", sourceId });

function setup(initial = fakePushInboxStore()) {
  return { ...initial, useCase: new IngestSourcedPushEvent({ pushInboxStore: initial.store, sources: [NOTES] }) };
}

describe("IngestSourcedPushEvent", () => {
  it("enqueues the same row shape as the webhook path plus the scopes", async () => {
    const { useCase, enqueueCalls } = setup();

    await useCase.execute(TENANT, "agent-notes", REF, upsert("a/k"), { scopes: ["note:repo"] });

    expect(enqueueCalls).toEqual([
      { tenantId: TENANT, source: "agent-notes", containerRef: REF, event: upsert("a/k"), scopes: ["note:repo"] },
    ]);
  });

  it("accepts a registered source and rejects an unregistered one, even with no scopes", async () => {
    const { useCase, enqueueCalls } = setup();

    await expect(useCase.execute(TENANT, "webhook", REF, upsert("x"), { scopes: ["note:_"] })).rejects.toMatchObject({
      reason: "unregistered_source",
    });
    expect(enqueueCalls).toHaveLength(0);
  });

  it("rejects a registered source writing to another container ref", async () => {
    const { useCase } = setup();

    await expect(useCase.execute(TENANT, "agent-notes", "other", upsert("x"), { scopes: ["note:_"] })).rejects.toBeInstanceOf(
      SourcedPushRejectedError,
    );
  });

  it.each([
    ["missing", undefined],
    ["disallowed kind", ["global"]],
    ["two entries", ["note:a", "note:b"]],
  ])("rejects an upsert whose scopes are %s", async (_label, scopes) => {
    const { useCase, enqueueCalls } = setup();

    await expect(
      useCase.execute(TENANT, "agent-notes", REF, upsert("x"), scopes ? { scopes } : undefined),
    ).rejects.toMatchObject({ reason: "scopes_rejected" });
    expect(enqueueCalls).toHaveLength(0);
  });

  describe("visibility (spec-shared-memory.md finding 10)", () => {
    const WITH_VIS: SourcedPushSource = { ...NOTES, visibilityAllowed: (v, o) => (v === "org" || v === "private") && !!o };
    const withVis = () => {
      const s = fakePushInboxStore();
      return { ...s, useCase: new IngestSourcedPushEvent({ pushInboxStore: s.store, sources: [WITH_VIS] }) };
    };

    it("enqueues a valid upsert with visibility and owner", async () => {
      const { useCase, enqueueCalls } = withVis();
      await useCase.execute(TENANT, "agent-notes", REF, upsert("a/k"), { scopes: ["note:repo"], visibility: "private", ownerSubject: "user:u1" });
      expect(enqueueCalls).toEqual([
        { tenantId: TENANT, source: "agent-notes", containerRef: REF, event: upsert("a/k"), scopes: ["note:repo"], visibility: "private", ownerSubject: "user:u1", groupId: null, sharedBy: null, sharedAt: null },
      ]);
    });

    it.each([
      ["missing visibility", { scopes: ["note:repo"], ownerSubject: "user:u1" }],
      ["missing owner", { scopes: ["note:repo"], visibility: "org" as const }],
      ["unknown visibility", { scopes: ["note:repo"], visibility: "team" as never, ownerSubject: "user:u1" }],
    ])("rejects an upsert with %s and enqueues nothing", async (_l, opts) => {
      const { useCase, enqueueCalls } = withVis();
      await expect(useCase.execute(TENANT, "agent-notes", REF, upsert("a/k"), opts)).rejects.toMatchObject({ reason: "visibility_missing" });
      expect(enqueueCalls).toHaveLength(0);
    });

    describe("group visibility (plan-memory-groups.md D5)", () => {
      const G = "33333333-3333-3333-3333-333333333333";
      const WITH_GROUPS = (groupAllowed?: SourcedPushSource["groupAllowed"]): SourcedPushSource => ({
        ...NOTES,
        visibilityAllowed: (v, o, _s, _by, g) => (v === "group" ? !!o && !!g : (v === "org" || v === "private") && !!o && !g),
        ...(groupAllowed && { groupAllowed }),
      });
      const run = (src: SourcedPushSource, opts: Record<string, unknown>) => {
        const s = fakePushInboxStore();
        const onRejected = vi.fn();
        return { ...s, onRejected, run: () => new IngestSourcedPushEvent({ pushInboxStore: s.store, sources: [src], onRejected }).execute(TENANT, "agent-notes", REF, upsert("a/k"), { scopes: ["note:repo"], ownerSubject: "user:u1", ...opts } as never) };
      };

      it("enqueues a group upsert carrying the group id once the live membership check passes", async () => {
        const groupAllowed = vi.fn(async () => true);
        const r = run(WITH_GROUPS(groupAllowed), { visibility: "group", groupId: G });
        await r.run();
        expect(groupAllowed).toHaveBeenCalledWith(TENANT, "user:u1", G);
        expect(r.enqueueCalls[0]).toMatchObject({ visibility: "group", ownerSubject: "user:u1", groupId: G });
      });

      it.each([
        ["not a member / group gone", async () => false],
        ["the check throws", async () => { throw new Error("db"); }],
      ])("rejects with group_invalid, enqueues nothing and counts it when %s", async (_l, check) => {
        const r = run(WITH_GROUPS(check), { visibility: "group", groupId: G });
        await expect(r.run()).rejects.toMatchObject({ reason: "group_invalid" });
        expect(r.enqueueCalls).toHaveLength(0);
        expect(r.onRejected).toHaveBeenCalledWith("agent-notes", "group_invalid");
      });

      it("a source with no groupAllowed registered rejects every group row (fail closed)", async () => {
        const r = run(WITH_GROUPS(), { visibility: "group", groupId: G });
        await expect(r.run()).rejects.toMatchObject({ reason: "group_invalid" });
      });

      it("a group row without a group id is a visibility rejection before any membership call", async () => {
        const groupAllowed = vi.fn(async () => true);
        const r = run(WITH_GROUPS(groupAllowed), { visibility: "group" });
        await expect(r.run()).rejects.toMatchObject({ reason: "visibility_missing" });
        expect(groupAllowed).not.toHaveBeenCalled();
      });

      it("a group id on a non-group row is rejected", async () => {
        const r = run(WITH_GROUPS(async () => true), { visibility: "org", groupId: G });
        await expect(r.run()).rejects.toMatchObject({ reason: "visibility_missing" });
      });
    });

    it("a delete needs no visibility", async () => {
      const { useCase, enqueueCalls } = withVis();
      await useCase.execute(TENANT, "agent-notes", REF, del("a/k"));
      expect(enqueueCalls).toHaveLength(1);
      expect(enqueueCalls[0]!.visibility).toBeUndefined();
    });

    it("a source without a visibilityAllowed validator pushes no visibility (legacy)", async () => {
      const { useCase, enqueueCalls } = setup();
      await useCase.execute(TENANT, "agent-notes", REF, upsert("a/k"), { scopes: ["note:repo"] });
      expect(enqueueCalls[0]!.visibility).toBeUndefined();
    });
  });

  it("the frozen IngestPushEvent can carry no scopes: its rows always have scopes null", async () => {
    const { store, rows } = fakePushInboxStore();

    await new IngestPushEvent({ pushInboxStore: store }).execute(TENANT, "c1", upsert("x"));

    expect([...rows.values()][0]!.scopes).toBeNull();
  });

  it("a delete needs no scopes, is enqueued, and drops pending and parked upserts of the same key at once", async () => {
    const pendingUpsert = makePushInboxRow({
      id: "u1", tenantId: TENANT, containerRef: REF, source: "agent-notes", event: upsert("a/k"), scopes: ["note:_"],
    });
    const parkedUpsert = makePushInboxRow({
      id: "u2", tenantId: TENANT, containerRef: REF, source: "agent-notes", event: upsert("a/k"),
      nextAttemptAt: "9999-12-31T23:59:59.999Z",
    });
    const otherKey = makePushInboxRow({
      id: "u3", tenantId: TENANT, containerRef: REF, source: "agent-notes", event: upsert("a/other"),
    });
    const { useCase, rows } = setup(fakePushInboxStore([pendingUpsert, parkedUpsert, otherKey]));

    await useCase.execute(TENANT, "agent-notes", REF, del("a/k"));

    const remaining = [...rows.values()];
    expect(remaining.map((r) => r.id).sort()).toEqual(expect.arrayContaining(["u3"]));
    expect(remaining.some((r) => r.id === "u1" || r.id === "u2")).toBe(false);
    expect(remaining.some((r) => r.event.type === "delete" && r.scopes === null)).toBe(true);
  });

  it("dropUpsertsForPrefix removes only that prefix's pending upserts and refuses an unregistered source or foreign container", async () => {
    const { useCase, rows } = setup();
    await useCase.execute(TENANT, "agent-notes", REF, upsert("a/k1"), { scopes: ["note:x"] });
    await useCase.execute(TENANT, "agent-notes", REF, upsert("b/k1"), { scopes: ["note:x"] });
    expect(await useCase.dropUpsertsForPrefix(TENANT, "agent-notes", REF, "a/")).toBe(1);
    expect(await useCase.dropUpsertsForPrefix(TENANT, "agent-notes", REF, "a/")).toBe(0);
    expect([...rows.values()].map((r) => (r.event.type === "upsert" ? r.event.document.sourceId : ""))).toEqual(["b/k1"]);
    await expect(useCase.dropUpsertsForPrefix(TENANT, "evil", REF, "a/")).rejects.toThrow(SourcedPushRejectedError);
    await expect(useCase.dropUpsertsForPrefix(TENANT, "agent-notes", "other", "a/")).rejects.toThrow(SourcedPushRejectedError);
  });

  it("dropUpsertsForPrefix with a visibility drops only that visibility's pending upserts", async () => {
    const { useCase, rows } = setup();
    await useCase.execute(TENANT, "agent-notes", REF, upsert("a/priv"), { scopes: ["note:x"], visibility: "private" });
    await useCase.execute(TENANT, "agent-notes", REF, upsert("a/org"), { scopes: ["note:x"], visibility: "org" });
    expect(await useCase.dropUpsertsForPrefix(TENANT, "agent-notes", REF, "a/", "private")).toBe(1);
    expect([...rows.values()].map((r) => (r.event.type === "upsert" ? r.event.document.sourceId : ""))).toEqual(["a/org"]);
  });

  it("reports each rejection reason once, with `unknown` for an unregistered source, and swallows a throwing callback", async () => {
    const seen: Array<[string, string]> = [];
    const init = fakePushInboxStore();
    const useCase = new IngestSourcedPushEvent({
      pushInboxStore: init.store,
      sources: [NOTES],
      onRejected: (source, reason) => seen.push([source, reason]),
    });

    await expect(useCase.execute(TENANT, "evil", REF, upsert("a/k"), { scopes: ["note:x"] })).rejects.toThrow(SourcedPushRejectedError);
    await expect(useCase.execute(TENANT, "agent-notes", "other", upsert("a/k"), { scopes: ["note:x"] })).rejects.toThrow(SourcedPushRejectedError);
    await expect(useCase.execute(TENANT, "agent-notes", REF, upsert("a/k"), { scopes: ["bad"] })).rejects.toThrow(SourcedPushRejectedError);
    expect(seen).toEqual([
      ["unknown", "unregistered_source"],
      ["agent-notes", "container_mismatch"],
      ["agent-notes", "scopes_rejected"],
    ]);

    const throwing = new IngestSourcedPushEvent({ pushInboxStore: init.store, sources: [NOTES], onRejected: () => { throw new Error("boom"); } });
    await expect(throwing.execute(TENANT, "evil", REF, upsert("a/k"))).rejects.toThrow(SourcedPushRejectedError);
  });
});
