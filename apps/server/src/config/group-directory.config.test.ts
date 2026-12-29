import { describe, expect, it } from "vitest";

import { loadGroupDirectoryConfig } from "./group-directory.config.js";

const N = "KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS";

describe("loadGroupDirectoryConfig", () => {
  it("defaults to 24 hours when unset or blank, whatever the host's own env says", () => {
    expect(loadGroupDirectoryConfig({}).maxStalenessMs).toBe(24 * 3600_000);
    expect(loadGroupDirectoryConfig({ [N]: "  " }).maxStalenessMs).toBe(24 * 3600_000);
  });
  it("reads hours and converts to milliseconds", () => {
    expect(loadGroupDirectoryConfig({ [N]: "1" }).maxStalenessMs).toBe(3600_000);
    expect(loadGroupDirectoryConfig({ [N]: "72" }).maxStalenessMs).toBe(72 * 3600_000);
  });
  it("0 disables expiry (maxStalenessMs 0 means no staleness check downstream)", () => {
    expect(loadGroupDirectoryConfig({ [N]: "0" }).maxStalenessMs).toBe(0);
  });
  it.each(["-1", "1.5", "abc", "NaN", "Infinity", "8761"])("rejects %j at boot rather than guessing", (v) => {
    expect(() => loadGroupDirectoryConfig({ [N]: v })).toThrow(N);
  });
});
