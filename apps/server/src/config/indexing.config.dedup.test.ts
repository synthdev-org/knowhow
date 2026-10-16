// INDEXING_SKIP_UNCHANGED / INDEXING_DEDUP_SALT parsing (docs/plans/plan-workstream-7.md D2/D6, Phase 3).
import { afterEach, describe, expect, it } from "vitest";

import { loadIndexingConfig } from "./indexing.config.js";

afterEach(() => {
  delete process.env.INDEXING_SKIP_UNCHANGED;
  delete process.env.INDEXING_DEDUP_SALT;
});

describe("loadIndexingConfig skipUnchangedShadow", () => {
  it("is off when unset", () => {
    expect(loadIndexingConfig().skipUnchangedShadow).toBe(false);
  });

  it("is on only for the literal shadow", () => {
    process.env.INDEXING_SKIP_UNCHANGED = "shadow";
    expect(loadIndexingConfig().skipUnchangedShadow).toBe(true);
  });

  it.each(["true", "SHADOW", "1", "on", ""])("is off for %j (enforce arrives in Phase 4b)", (raw) => {
    process.env.INDEXING_SKIP_UNCHANGED = raw;
    expect(loadIndexingConfig().skipUnchangedShadow).toBe(false);
  });
});

describe("loadIndexingConfig dedupSalt", () => {
  it("defaults to empty", () => {
    expect(loadIndexingConfig().dedupSalt).toBe("");
  });

  it("trims", () => {
    process.env.INDEXING_DEDUP_SALT = "  v2 ";
    expect(loadIndexingConfig().dedupSalt).toBe("v2");
  });

  it("accepts 128 chars and rejects 129 at startup", () => {
    process.env.INDEXING_DEDUP_SALT = "x".repeat(128);
    expect(loadIndexingConfig().dedupSalt).toHaveLength(128);
    process.env.INDEXING_DEDUP_SALT = "x".repeat(129);
    expect(() => loadIndexingConfig()).toThrow(/INDEXING_DEDUP_SALT/);
  });
});
