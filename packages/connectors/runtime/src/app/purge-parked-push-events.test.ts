import { describe, expect, it, vi } from "vitest";

import { PARKED_NEXT_ATTEMPT_AT } from "../domain/push-inbox-store.js";
import type { SyncEvent } from "../domain/spi.js";
import { PARKED_PUSH_RETENTION_MS, PurgeParkedPushEvents } from "./purge-parked-push-events.js";
import { fakePushInboxStore, fixedClock, makePushInboxRow } from "./test-support.js";

const T = "11111111-1111-1111-1111-111111111111";
const NOW = new Date("2026-02-01T00:00:00.000Z");
const ev: SyncEvent = { type: "delete", sourceId: "x" };
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

const parked = (id: string, source: string, receivedAt: string) =>
  makePushInboxRow({ id, tenantId: T, containerRef: "c", source, event: ev, nextAttemptAt: PARKED_NEXT_ATTEMPT_AT, receivedAt });

describe("PurgeParkedPushEvents", () => {
  it("deletes parked rows of the policy source older than the age, keeps the rest, and counts what it deleted", async () => {
    const { store, rows } = fakePushInboxStore([
      parked("old", "agent-notes", ago(7 * DAY + 1000)),
      parked("exactly7d", "agent-notes", ago(7 * DAY)),
      parked("young", "agent-notes", ago(DAY)),
      parked("webhook-old", "webhook", ago(30 * DAY)),
      makePushInboxRow({ id: "pending-old", tenantId: T, containerRef: "c", source: "agent-notes", event: ev, receivedAt: ago(30 * DAY) }),
    ]);
    const onPurged = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await new PurgeParkedPushEvents({
      pushInboxStore: store,
      clock: fixedClock(NOW.toISOString()),
      policies: [{ source: "agent-notes", maxAgeMs: PARKED_PUSH_RETENTION_MS }],
      onPurged,
    }).execute();

    expect([...rows.keys()].sort()).toEqual(["exactly7d", "pending-old", "webhook-old", "young"]);
    expect(onPurged).toHaveBeenCalledExactlyOnceWith("agent-notes", 1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("does not count or log when nothing was purged, and survives a failing store", async () => {
    const { store } = fakePushInboxStore();
    const onPurged = vi.fn();
    const failing = { purgeParked: vi.fn().mockRejectedValue(new Error("db down")) };
    const onPurgeFailed = vi.fn();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await new PurgeParkedPushEvents({ pushInboxStore: store, clock: fixedClock(NOW.toISOString()), policies: [{ source: "agent-notes", maxAgeMs: DAY }], onPurged, onPurgeFailed }).execute();
    expect(onPurgeFailed).not.toHaveBeenCalled();
    await expect(
      new PurgeParkedPushEvents({ pushInboxStore: failing, clock: fixedClock(NOW.toISOString()), policies: [{ source: "agent-notes", maxAgeMs: DAY }], onPurged, onPurgeFailed }).execute(),
    ).resolves.toBeUndefined();

    expect(onPurged).not.toHaveBeenCalled();
    expect(onPurgeFailed).toHaveBeenCalledExactlyOnceWith("agent-notes");
    error.mockRestore();
  });
});
