import { describe, expect, it } from "vitest";

import { PARKED_NEXT_ATTEMPT_AT } from "../domain/push-inbox-store.js";
import type { SyncEvent } from "../domain/spi.js";
import { PushInboxStatusReader } from "./push-inbox-status-reader.js";
import { fakePushInboxStore, fixedClock, makePushInboxRow } from "./test-support.js";

const T1 = "11111111-1111-1111-1111-111111111111";
const T2 = "22222222-2222-2222-2222-222222222222";
const upsert = (sourceId: string): SyncEvent => ({
  type: "upsert",
  document: { sourceId, sourceUrl: "", title: "t", content: "c", format: "markdown", assertedAt: "2026-01-01T00:00:00.000Z", metadata: {} },
});
const row = (o: Parameters<typeof makePushInboxRow>[0]) => makePushInboxRow({ source: "agent-notes", ...o });

function reader(rows: ReturnType<typeof makePushInboxRow>[]) {
  return new PushInboxStatusReader({
    pushInboxStore: fakePushInboxStore(rows).store,
    source: "agent-notes",
    containerRef: "agent-notes",
    clock: fixedClock("2026-01-01T00:10:00.000Z"),
  });
}

describe("PushInboxStatusReader", () => {
  const rows = [
    row({ tenantId: T1, containerRef: "agent-notes", event: upsert("a/one"), receivedAt: "2026-01-01T00:00:00.000Z" }),
    row({ tenantId: T1, containerRef: "agent-notes", event: upsert("a/two"), receivedAt: "2026-01-01T00:05:00.000Z" }),
    row({ tenantId: T1, containerRef: "agent-notes", event: upsert("a/parked"), nextAttemptAt: PARKED_NEXT_ATTEMPT_AT, lastError: "scopes_rejected" }),
    row({ tenantId: T1, containerRef: "agent-notes", event: upsert("a/raw"), nextAttemptAt: PARKED_NEXT_ATTEMPT_AT, lastError: "ECONNRESET to https://x?token=abc" }),
    row({ tenantId: T2, containerRef: "agent-notes", event: upsert("b/other") }),
    makePushInboxRow({ tenantId: T1, containerRef: "c", event: upsert("w") }),
  ];

  it("counts only this tenant's waiting rows of the source, not parked ones", async () => {
    expect(await reader(rows).pendingCount(T1)).toBe(2);
  });

  it("counts only waiting rows under a source id prefix, matching literally", async () => {
    expect(await reader(rows).pendingCount(T1, "a/")).toBe(2);
    expect(await reader(rows).pendingCount(T1, "a/o")).toBe(1);
    expect(await reader(rows).pendingCount(T1, "b/")).toBe(0);
    expect(await reader(rows).pendingCount(T1, "a%")).toBe(0);
  });

  it("reports the age in seconds of the oldest waiting row, and 0 when none wait", async () => {
    expect(await reader(rows).oldestPendingAgeSeconds(T1)).toBe(600);
    expect(await reader([]).oldestPendingAgeSeconds(T1)).toBe(0);
  });

  it("maps a document to pending, parked with a reason code, or none", async () => {
    const r = reader(rows);
    expect(await r.statusOf(T1, "a/one")).toEqual({ state: "pending" });
    expect(await r.statusOf(T1, "a/parked")).toEqual({ state: "parked", reason: "scopes_rejected" });
    expect(await r.statusOf(T1, "a/missing")).toEqual({ state: "none" });
    expect(await r.statusOf(T2, "a/one")).toEqual({ state: "none" });
  });

  it("never surfaces raw error text as the reason", async () => {
    expect(await reader(rows).statusOf(T1, "a/raw")).toEqual({ state: "parked", reason: "delivery_failed" });
  });
});
