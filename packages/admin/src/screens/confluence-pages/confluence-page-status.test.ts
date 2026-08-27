import { describe, expect, it } from "vitest";

import { deriveConfluencePageStatus, type ConfluencePageStatusInput } from "./confluence-page-status.js";

function row(overrides: Partial<ConfluencePageStatusInput> = {}): ConfluencePageStatusInput {
  return {
    lastAttemptedAt: "2026-08-20T00:00:00.000Z",
    lastSuccessAt: "2026-08-20T00:00:00.000Z",
    ...overrides,
  };
}

describe("deriveConfluencePageStatus", () => {
  it("classifies a row with no successful attempt as 'never_indexed'", () => {
    expect(deriveConfluencePageStatus(row({ lastSuccessAt: null }))).toBe("never_indexed");
  });

  it("classifies a row whose most recent attempt failed after an earlier success as 'failed', not 'never_indexed'", () => {
    expect(
      deriveConfluencePageStatus(
        row({ lastAttemptedAt: "2026-08-20T00:00:00.000Z", lastSuccessAt: "2026-08-19T00:00:00.000Z" }),
      ),
    ).toBe("failed");
  });

  it("classifies a row whose most recent attempt succeeded as 'ok'", () => {
    // Also stands as the regression guard for the fragility Decision 3's
    // own needsAttentionOnly predicate avoids: a row that failed once, was
    // retried, and succeeded again must read as "ok" even though some
    // earlier attempt's error may still be sitting in `lastError` display
    // data elsewhere — `ConfluencePageStatusInput` never carries
    // `lastError` at all, so this derivation cannot fall back to it by
    // construction, not merely by choosing not to look.
    expect(
      deriveConfluencePageStatus(
        row({ lastAttemptedAt: "2026-08-20T00:00:00.000Z", lastSuccessAt: "2026-08-20T00:00:00.000Z" }),
      ),
    ).toBe("ok");
  });
});
