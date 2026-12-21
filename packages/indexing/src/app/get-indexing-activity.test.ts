import { describe, expect, it, vi } from "vitest";

import { GetIndexingActivity } from "./get-indexing-activity.js";

const now = new Date("2026-01-02T12:00:00Z");

describe("GetIndexingActivity", () => {
  it("delegates to the reader for a usable tenant", async () => {
    const countRecentChunks = vi.fn(async () => ({ chunksLastHour: 1, chunksLast24h: 2 }));
    const uc = new GetIndexingActivity({ tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) }, reader: { countRecentChunks } });
    await expect(uc.execute("t1", now)).resolves.toEqual({ chunksLastHour: 1, chunksLast24h: 2 });
    expect(countRecentChunks).toHaveBeenCalledWith("t1", now);
  });

  it("throws and never reads for an unusable tenant", async () => {
    const countRecentChunks = vi.fn();
    const uc = new GetIndexingActivity({ tenantResolver: { resolve: async () => ({ ok: false, reason: "suspended" }) as never }, reader: { countRecentChunks } });
    await expect(uc.execute("t1", now)).rejects.toThrow();
    expect(countRecentChunks).not.toHaveBeenCalled();
  });
});
