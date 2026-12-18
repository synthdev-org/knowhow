import { describe, expect, it } from "vitest";

import { ForgetContainerSyncState } from "./forget-container-sync-state.js";
import { fakeSyncStateStore, makeSyncState } from "./test-support.js";

const row = (tenantId: string, connectorInstance: string, containerKey: string) => makeSyncState({ tenantId, connectorInstance, containerKey });

describe("ForgetContainerSyncState", () => {
  it("removes only the named container's state", async () => {
    const { store, rows } = fakeSyncStateStore([row("t1", "i1", "a"), row("t1", "i1", "b"), row("t1", "i2", "a"), row("t2", "i1", "a")]);
    await new ForgetContainerSyncState({ syncStateStore: store }).execute("t1", "i1", "a");
    expect([...rows.keys()].sort()).toEqual(["t1|i1|b", "t1|i2|a", "t2|i1|a"]);
  });

  it("is a no-op for an absent container and safe to repeat", async () => {
    const { store, rows } = fakeSyncStateStore([row("t1", "i1", "a")]);
    const forget = new ForgetContainerSyncState({ syncStateStore: store });
    await forget.execute("t1", "i1", "zzz");
    await forget.execute("t1", "i1", "a");
    await forget.execute("t1", "i1", "a");
    expect(rows.size).toBe(0);
  });
});
