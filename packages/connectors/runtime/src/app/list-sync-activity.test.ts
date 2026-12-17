import { expect, it } from "vitest";

import { InMemorySyncActivity } from "../adapters/memory/in-memory-sync-activity.js";
import { ListSyncActivity } from "./list-sync-activity.js";

it("returns the reader's entries for the given tenant only", () => {
  const reg = new InMemorySyncActivity(() => "x");
  const t = "2026-07-24T00:00:00.000Z";
  reg.begin({ tenantId: "a", connectorInstance: "i", containerKey: "k", source: "s", mode: "full", cadence: "sweep", startedAt: t });
  const uc = new ListSyncActivity(reg);
  expect(uc.execute("a", new Date(t))).toHaveLength(1);
  expect(uc.execute("b", new Date(t))).toEqual([]);
});
