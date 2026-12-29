// Unit tests for DeliverPushEvents' sourced-push behaviour (spec-agent-notes.md
// D3, R22, plan A14): drain cap, per-row timeout, scopes merge, delivery-time
// scopes check that parks, and the purge hook. Faked ports only.

import type { ContextDefaults } from "@knowhow/indexing";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IntervalScheduler } from "../adapters/scheduler/interval-scheduler.js";
import { PARKED_NEXT_ATTEMPT_AT } from "../domain/push-inbox-store.js";
import type { SourcedPushSource } from "../domain/sourced-push-source.js";
import type { SyncEvent } from "../domain/spi.js";
import { DeliverPushEvents, GROUP_REJECTED_ERROR, SCOPES_REJECTED_ERROR, VISIBILITY_REJECTED_ERROR } from "./deliver-push-events.js";
import { IngestSourcedPushEvent } from "./ingest-sourced-push-event.js";
import { fakeDocumentIngest, fakePushInboxStore, fixedRandomSource, makePushInboxRow } from "./test-support.js";

const NOTES_TENANT = "11111111-1111-1111-1111-111111111111";
const OTHER_TENANT = "22222222-2222-2222-2222-222222222222";
const REF = "agent-notes";
const DEFAULTS: ContextDefaults = { scopes: ["note:_"], trustTier: 3, sensitivity: "internal" };

const NOTES: SourcedPushSource = {
  source: "agent-notes",
  containerRef: REF,
  scopesAllowed: (s) => s.length === 1 && /^note:[a-z0-9_-]+$/.test(s[0]!),
};

const upsert = (sourceId: string): SyncEvent => ({
  type: "upsert",
  document: { sourceId, sourceUrl: "", title: "t", content: "c", format: "markdown", assertedAt: "2026-01-01T00:00:00.000Z", metadata: {} },
});

const noteRow = (n: number, o: Partial<Parameters<typeof makePushInboxRow>[0]> = {}) =>
  makePushInboxRow({
    id: `n${n}`, tenantId: NOTES_TENANT, containerRef: REF, source: "agent-notes", event: upsert(`a/${n}`),
    scopes: ["note:repo"], receivedAt: new Date(1000 + n).toISOString(), ...o,
  });

function build(rows: ReturnType<typeof makePushInboxRow>[], extra: Record<string, unknown> = {}, now = () => new Date("2026-01-02T00:00:00.000Z")) {
  const inbox = fakePushInboxStore(rows);
  const documentIngest = fakeDocumentIngest();
  const onRowParked = vi.fn();
  const deliver = new DeliverPushEvents({
    pushInboxStore: inbox.store,
    documentIngest,
    resolveContextDefaults: async () => DEFAULTS,
    clock: { now },
    randomSource: fixedRandomSource(),
    onInboxDrainTick: vi.fn(),
    onRowParked,
    sourcedSources: [NOTES],
    ...extra,
  });
  return { ...inbox, documentIngest, onRowParked, deliver };
}

afterEach(() => vi.useRealTimers());

describe("DeliverPushEvents sourced rows: visibility and owner", () => {
  const VIS_NOTES: SourcedPushSource = { ...NOTES, visibilityAllowed: (v, o) => (v === "org" || v === "private") && !!o };

  it("passes the pushed visibility and owner into indexDocument, never into metadata", async () => {
    const { deliver, documentIngest } = build([noteRow(1, { visibility: "private", ownerSubject: "user:u1" })], { sourcedSources: [VIS_NOTES] });
    await deliver.execute();
    expect(documentIngest.indexDocumentCalls).toHaveLength(1);
    expect(documentIngest.indexDocumentCalls[0]).toMatchObject({ visibility: "private", ownerSubject: "user:u1", metadata: {} });
  });

  it.each([
    ["null visibility", { visibility: null, ownerSubject: "user:u1" }],
    ["invalid visibility", { visibility: "team" as never, ownerSubject: "user:u1" }],
    ["missing owner", { visibility: "private" as const, ownerSubject: null }],
  ])("parks a row with %s and never indexes it", async (_l, o) => {
    const { deliver, documentIngest, rows, onRowParked } = build([noteRow(1, o)], { sourcedSources: [VIS_NOTES] });
    await deliver.execute();
    expect(documentIngest.indexDocumentCalls).toHaveLength(0);
    expect(rows.get("n1")).toMatchObject({ nextAttemptAt: PARKED_NEXT_ATTEMPT_AT, lastError: VISIBILITY_REJECTED_ERROR });
    expect(onRowParked).toHaveBeenCalledWith(NOTES_TENANT, REF, "visibility_missing");
  });

  it("passes the share stamp into indexDocument and hands sharedBy to the validator", async () => {
    const visibilityAllowed = vi.fn(() => true);
    const sharedAt = "2026-12-27T10:00:00.000Z";
    const { deliver, documentIngest } = build([noteRow(1, { visibility: "org", ownerSubject: "user:u1", sharedBy: "user:u1", sharedAt })], { sourcedSources: [{ ...NOTES, visibilityAllowed }] });
    await deliver.execute();
    expect(documentIngest.indexDocumentCalls[0]).toMatchObject({ sharedBy: "user:u1", sharedAt });
    expect(visibilityAllowed).toHaveBeenCalledWith("org", "user:u1", "a/1", "user:u1", null);
  });

  describe("group rows (plan-memory-groups.md D5): membership is re-checked at delivery", () => {
    const G = "33333333-3333-3333-3333-333333333333";
    const GROUP_NOTES = (groupAllowed?: SourcedPushSource["groupAllowed"]): SourcedPushSource => ({
      ...NOTES,
      visibilityAllowed: (v, o, _s, _by, g) => (v === "group" ? !!o && !!g : (v === "org" || v === "private") && !!o && !g),
      ...(groupAllowed && { groupAllowed }),
    });
    const row = () => noteRow(1, { visibility: "group", ownerSubject: "user:u1", groupId: G });

    it("delivers a group row to indexing with its group id when the owner is still a member", async () => {
      const groupAllowed = vi.fn(async () => true);
      const { deliver, documentIngest } = build([row()], { sourcedSources: [GROUP_NOTES(groupAllowed)] });
      await deliver.execute();
      expect(groupAllowed).toHaveBeenCalledWith(NOTES_TENANT, "user:u1", G);
      expect(documentIngest.indexDocumentCalls[0]).toMatchObject({ visibility: "group", ownerSubject: "user:u1", groupId: G });
    });

    it.each([
      ["the author left the group, or the group is gone", async () => false],
      ["the membership check throws", async () => { throw new Error("db"); }],
      ["no membership checker is registered", undefined],
    ])("parks the row with group_invalid and never indexes it when %s", async (_l, check) => {
      const { deliver, documentIngest, rows, onRowParked } = build([row()], { sourcedSources: [GROUP_NOTES(check)] });
      await deliver.execute();
      expect(documentIngest.indexDocumentCalls).toHaveLength(0);
      expect(rows.get("n1")).toMatchObject({ nextAttemptAt: PARKED_NEXT_ATTEMPT_AT, lastError: GROUP_REJECTED_ERROR });
      expect(onRowParked).toHaveBeenCalledWith(NOTES_TENANT, REF, "group_invalid");
    });

    it("a group row with no group id parks as a visibility rejection, before any membership call", async () => {
      const groupAllowed = vi.fn(async () => true);
      const { deliver, documentIngest, rows } = build([noteRow(1, { visibility: "group", ownerSubject: "user:u1", groupId: null })], { sourcedSources: [GROUP_NOTES(groupAllowed)] });
      await deliver.execute();
      expect(documentIngest.indexDocumentCalls).toHaveLength(0);
      expect(groupAllowed).not.toHaveBeenCalled();
      expect(rows.get("n1")).toMatchObject({ lastError: VISIBILITY_REJECTED_ERROR });
    });
  });

  it("passes expiresAt into indexDocument, and omits it when the row has none", async () => {
    const expiresAt = "2027-01-01T00:00:00.000Z";
    const { deliver, documentIngest } = build([noteRow(1, { visibility: "org", ownerSubject: "user:u1", expiresAt }), noteRow(2, { visibility: "org", ownerSubject: "user:u1" })], { sourcedSources: [VIS_NOTES] });
    await deliver.execute();
    expect(documentIngest.indexDocumentCalls[0]).toMatchObject({ expiresAt });
    expect(documentIngest.indexDocumentCalls[1]).not.toHaveProperty("expiresAt");
  });

  it("parks a row whose validator rejects the share stamp", async () => {
    const { deliver, documentIngest, rows } = build([noteRow(1, { visibility: "org", ownerSubject: "user:u1", sharedBy: "user:u2", sharedAt: "2026-12-27T10:00:00.000Z" })], {
      sourcedSources: [{ ...NOTES, visibilityAllowed: (_v: string, o: string | null, _s: string, by?: string | null) => by == null || by === o }],
    });
    await deliver.execute();
    expect(documentIngest.indexDocumentCalls).toHaveLength(0);
    expect(rows.get("n1")).toMatchObject({ lastError: VISIBILITY_REJECTED_ERROR });
  });

  it("fires the lag callback once per delivered upsert with source and visibility, and not on failure or park", async () => {
    const onDeliverLag = vi.fn();
    const now = () => new Date(1000 + 1 + 90_000);
    const ok = build([noteRow(1, { visibility: "org", ownerSubject: "user:u1" })], { sourcedSources: [VIS_NOTES], onDeliverLag }, now);
    await ok.deliver.execute();
    expect(onDeliverLag).toHaveBeenCalledTimes(1);
    expect(onDeliverLag).toHaveBeenCalledWith(90, "agent-notes", "org");

    onDeliverLag.mockClear();
    const parked = build([noteRow(2, { visibility: null })], { sourcedSources: [VIS_NOTES], onDeliverLag }, now);
    await parked.deliver.execute();
    const documentIngest = fakeDocumentIngest({ indexDocumentImpl: async () => { throw new Error("boom"); } });
    const failing = build([noteRow(3, { visibility: "org", ownerSubject: "user:u1" })], { sourcedSources: [VIS_NOTES], onDeliverLag, documentIngest }, now);
    await failing.deliver.execute();
    expect(onDeliverLag).not.toHaveBeenCalled();
  });
});

describe("DeliverPushEvents delete delivery metric", () => {
  it("fires onDeleteDelivered (not the upsert lag) once per delivered delete, and not when the delete fails", async () => {
    const onDeleteDelivered = vi.fn();
    const onDeliverLag = vi.fn();
    const now = () => new Date(1000 + 1 + 45_000);
    const del = noteRow(1, { event: { type: "delete", sourceId: "a/1" }, visibility: "private", scopes: null });
    const ok = build([del], { sourcedSources: [NOTES], onDeleteDelivered, onDeliverLag }, now);
    await ok.deliver.execute();
    expect(ok.documentIngest.deleteDocumentCalls).toHaveLength(1);
    expect(onDeleteDelivered).toHaveBeenCalledWith(45, "agent-notes", "private");
    expect(onDeliverLag).not.toHaveBeenCalled();

    onDeleteDelivered.mockClear();
    const documentIngest = fakeDocumentIngest();
    documentIngest.deleteDocument = async () => { throw new Error("boom"); };
    const failing = build([del], { sourcedSources: [NOTES], onDeleteDelivered, documentIngest }, now);
    await failing.deliver.execute();
    expect(onDeleteDelivered).not.toHaveBeenCalled();
  });
});

describe("DeliverPushEvents sourced rows", () => {
  it("claims at most 20 notes rows per tick and still delivers another tenant's webhook row", async () => {
    const notes = Array.from({ length: 50 }, (_, i) => noteRow(i));
    const webhook = makePushInboxRow({ id: "w", tenantId: OTHER_TENANT, containerRef: "uuid-container", event: upsert("w1") });
    const { deliver, store, documentIngest, rows } = build([...notes, webhook]);

    await deliver.execute();

    expect(documentIngest.indexDocumentCalls.filter((c) => c.source === "agent-notes")).toHaveLength(20);
    expect(documentIngest.indexDocumentCalls.some((c) => c.source === "webhook")).toBe(true);
    expect(rows.size).toBe(30);
    expect(store.claimDue).toHaveBeenCalledWith(NOTES_TENANT, REF, expect.any(Date), { limit: 20 });
    expect(store.claimDue).toHaveBeenCalledWith(OTHER_TENANT, "uuid-container", expect.any(Date));
  });

  it("reports a capped tick only when a sourced container claimed its whole cap", async () => {
    const onTickCapped = vi.fn();
    await build(Array.from({ length: 20 }, (_, i) => noteRow(i)), { onTickCapped }).deliver.execute();
    expect(onTickCapped).toHaveBeenCalledWith(NOTES_TENANT, REF);
    onTickCapped.mockClear();
    await build(Array.from({ length: 19 }, (_, i) => noteRow(i)), { onTickCapped }).deliver.execute();
    expect(onTickCapped).not.toHaveBeenCalled();
  });

  it("a second tick takes the next batch of the backlog", async () => {
    let t = Date.parse("2026-01-02T00:00:00.000Z");
    const { deliver, rows } = build(Array.from({ length: 30 }, (_, i) => noteRow(i)), {}, () => new Date(t));

    await deliver.execute();
    t += 60_000;
    await deliver.execute();

    expect(rows.size).toBe(0);
  });

  it("uses the row's scopes in place of the container defaults and keeps the rest of the defaults", async () => {
    const { deliver, documentIngest } = build([noteRow(1, { scopes: ["note:repo"] })]);

    await deliver.execute();

    expect(documentIngest.indexDocumentCalls[0]!.contextDefaults).toEqual({ ...DEFAULTS, scopes: ["note:repo"] });
  });

  it.each([
    ["NULL scopes", null],
    ["a disallowed scope", ["global"]],
    ["two scopes", ["note:a", "note:b"]],
  ])("parks an upsert row with %s at delivery and never indexes it with defaults", async (_l, scopes) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { deliver, documentIngest, rows, onRowParked } = build([noteRow(1, { scopes })]);

    await deliver.execute();

    expect(documentIngest.indexDocumentCalls).toHaveLength(0);
    expect(rows.get("n1")).toMatchObject({ nextAttemptAt: PARKED_NEXT_ATTEMPT_AT, lastError: SCOPES_REJECTED_ERROR });
    expect(onRowParked).toHaveBeenCalledWith(NOTES_TENANT, REF, "scopes_rejected");
    warn.mockRestore();
  });

  it("delivers a delete row of a sourced source without scopes", async () => {
    const del = noteRow(1, { event: { type: "delete", sourceId: "a/1" }, scopes: null });
    const { deliver, documentIngest, rows } = build([del]);

    await deliver.execute();

    expect(documentIngest.deleteDocumentCalls).toEqual([{ tenantID: NOTES_TENANT, source: "agent-notes", sourceID: `${REF}:a/1` }]);
    expect(rows.size).toBe(0);
  });

  it("never reads scopes of a webhook row: a stray value is ignored and container defaults apply", async () => {
    const webhook = makePushInboxRow({ tenantId: OTHER_TENANT, containerRef: "uuid", event: upsert("w"), scopes: ["note:evil"] });
    const { deliver, documentIngest } = build([webhook]);

    await deliver.execute();

    expect(documentIngest.indexDocumentCalls[0]!.contextDefaults).toEqual(DEFAULTS);
  });

  it("a hung documentIngest call times out and takes the retry path instead of wedging the tick", async () => {
    vi.useFakeTimers();
    const documentIngest = fakeDocumentIngest({ indexDocumentImpl: () => new Promise(() => {}) });
    const inbox = fakePushInboxStore([noteRow(1)]);
    const onDeliveryTimeout = vi.fn();
    const deliver = new DeliverPushEvents({
      pushInboxStore: inbox.store,
      documentIngest,
      resolveContextDefaults: async () => DEFAULTS,
      clock: { now: () => new Date("2026-01-02T00:00:00.000Z") },
      randomSource: fixedRandomSource(),
      onInboxDrainTick: vi.fn(),
      onRowParked: vi.fn(),
      onDeliveryTimeout,
      sourcedSources: [{ ...NOTES, rowTimeoutMs: 5_000 }],
    });

    const tick = deliver.execute();
    await vi.advanceTimersByTimeAsync(5_000);
    await tick;

    expect(inbox.rows.get("n1")).toMatchObject({ attempts: 1 });
    expect(inbox.rows.get("n1")!.lastError).toContain("timed out after 5000ms");
    expect(onDeliveryTimeout).toHaveBeenCalledWith("agent-notes");
  });

  it("reports one delivery outcome per row attempt: delivered, retried, parked", async () => {
    const onDeliveryOutcome = vi.fn();
    await build([noteRow(1)], { onDeliveryOutcome }).deliver.execute();
    expect(onDeliveryOutcome).toHaveBeenCalledExactlyOnceWith("agent-notes", "delivered");

    onDeliveryOutcome.mockClear();
    const failing = fakeDocumentIngest({ indexDocumentImpl: () => Promise.reject(new Error("age down")) });
    const retry = build([noteRow(1)], { onDeliveryOutcome, documentIngest: failing });
    await retry.deliver.execute();
    expect(onDeliveryOutcome).toHaveBeenCalledExactlyOnceWith("agent-notes", "retried");

    onDeliveryOutcome.mockClear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await build([noteRow(1, { scopes: null })], { onDeliveryOutcome }).deliver.execute();
    warn.mockRestore();
    expect(onDeliveryOutcome).toHaveBeenCalledExactlyOnceWith("agent-notes", "parked");

    onDeliveryOutcome.mockClear();
    await build([noteRow(1, { attempts: 9 })], { onDeliveryOutcome, documentIngest: failing }).deliver.execute();
    expect(onDeliveryOutcome).toHaveBeenCalledExactlyOnceWith("agent-notes", "parked");
  });

  it("delivers a pending notes row with only runtime wiring (no module flag exists here), so queued notes drain after the flag is off", async () => {
    const { deliver, rows } = build([noteRow(1)]);

    await deliver.execute();

    expect(rows.size).toBe(0);
  });

  it("an upsert enqueued after one 60 s tick is delivered by the next tick (R22)", async () => {
    let t = Date.parse("2026-01-02T00:00:00.000Z");
    const { deliver, store, rows } = build([], {}, () => new Date(t));
    const ingest = new IngestSourcedPushEvent({ pushInboxStore: store, sources: [NOTES] });
    const scheduler = new IntervalScheduler({ intervalMs: 60_000, runDueSyncs: () => deliver.execute(), clock: { now: () => new Date(t) } });

    await scheduler.tick();
    t += 10_000;
    await ingest.execute(NOTES_TENANT, "agent-notes", REF, upsert("a/1"), { scopes: ["note:repo"] });
    expect(rows.size).toBe(1);
    t += 50_000;
    await scheduler.tick();

    expect(rows.size).toBe(0);
  });

  it("runs the purge hook on every tick even with an empty inbox, and a throwing hook never aborts the tick", async () => {
    const execute = vi.fn().mockRejectedValue(new Error("boom"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { deliver } = build([], { purgeParked: { execute } });

    await expect(deliver.execute()).resolves.toBeUndefined();

    expect(execute).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});
