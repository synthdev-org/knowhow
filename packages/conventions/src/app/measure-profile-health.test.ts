import { describe, expect, it } from "vitest";

import { InMemoryRunStore } from "../testing/in-memory.js";
import { measureProfileHealth } from "./measure-profile-health.js";

const NOW = new Date("2026-12-18T12:00:00Z");

describe("measureProfileHealth", () => {
  it("counts only published profiles and measures age from the last successful check, not the publish", async () => {
    const store = new InMemoryRunStore();
    await store.upsert("t", { profileId: "p1", repo: "a", branch: "main", status: "published", publishedAt: "2026-12-01T00:00:00Z", lastCheckedAt: "2026-12-18T11:00:00Z" });
    await store.upsert("t", { profileId: "p2", repo: "b", branch: "main", status: "published", publishedAt: "2026-12-18T11:59:00Z" });
    await store.upsert("t", { profileId: "p3", repo: "c", branch: "main", status: "purged" });
    await store.upsert("other", { profileId: "p4", repo: "d", branch: "main", status: "published", publishedAt: "2020-01-01T00:00:00Z" });
    expect(await measureProfileHealth(store, "t", NOW)).toEqual({ profiles: 2, oldestAgeSeconds: 3600 });
  });

  it("is zero for a tenant with no profiles", async () => {
    expect(await measureProfileHealth(new InMemoryRunStore(), "t", NOW)).toEqual({ profiles: 0, oldestAgeSeconds: 0 });
  });
});
