import { describe, expect, it } from "vitest";

import { MirrorStatusBoard, mirrorReasonText } from "./mirror-status-board.js";

describe("MirrorStatusBoard", () => {
  it("records a fresh fetch, then a stale one carrying the age of the last good copy and a plain reason", () => {
    const board = new MirrorStatusBoard();
    board.ok("s1", "2026-01-01T00:00:00.000Z");
    expect(board.get("s1")).toEqual({ fetchedAt: "2026-01-01T00:00:00.000Z", stale: false });
    board.stale("s1", "2026-01-01T00:00:00.000Z", "network");
    expect(board.get("s1")).toEqual({ fetchedAt: "2026-01-01T00:00:00.000Z", stale: true, reason: "GitHub could not be reached" });
  });

  it("a failure with no copy keeps the last known fetch time and names the reason", () => {
    const board = new MirrorStatusBoard();
    expect(board.get("s1")).toBeUndefined();
    board.failed("s1", "not_found");
    expect(board.get("s1")).toEqual({ stale: true, reason: "GitHub could not find the repository or branch" });
    board.ok("s1", "2026-01-02T00:00:00.000Z");
    board.failed("s1", "revoked");
    expect(board.get("s1")).toMatchObject({ fetchedAt: "2026-01-02T00:00:00.000Z", reason: "the GitHub connection was removed or uninstalled" });
  });

  it("forgets a removed source", () => {
    const board = new MirrorStatusBoard();
    board.ok("s1", "x");
    board.forget("s1");
    expect(board.get("s1")).toBeUndefined();
  });

  it("has a sentence for every failure reason and none of them carries a url or a credential", () => {
    for (const reason of ["auth", "not_found", "network", "timeout", "too_large", "quota", "invalid"] as const) {
      expect(mirrorReasonText(reason)).toMatch(/^[a-zA-Z]/);
      expect(mirrorReasonText(reason)).not.toMatch(/https?:|ghs_|github_pat_/i);
    }
  });
});
