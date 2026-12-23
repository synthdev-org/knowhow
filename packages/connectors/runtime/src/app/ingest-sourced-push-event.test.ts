// Unit tests for IngestSourcedPushEvent (spec-agent-notes.md D1/D3, R20c).
// Faked PushInboxStore only (rule-testing rule 4).

import { describe, expect, it } from "vitest";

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
});
