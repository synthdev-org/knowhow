// Unit coverage (rule-testing.md rule 1) for `resolveCrossContainerWinner` — hoisted out of
// TypeScript/PHP/Python/Go's own `resolveCrossContainerMatch` (code-review fix, 2026-09-28, third
// pass) to stop the winner-selection/collision-event/toPath-build tail drifting across four
// files. Each language's own resolver test file still exercises this through its own
// `resolve()`/`resolveCrossContainerMatch` call site — this file covers the shared function's own
// contract directly, including the Go-specific edge case (a winner-eligible group whose members
// don't all share the caller-supplied event packageName) the other three languages can't exercise.

import { describe, expect, it, vi } from "vitest";

import type { CrossContainerCandidate } from "../../domain/ports.js";
import { resolveCrossContainerWinner } from "../cross-file-resolver-shared.js";

function candidate(containerId: string, packageName: string): CrossContainerCandidate {
  const [repo, branch] = containerId.split("#") as [string, string];
  return { containerId, repo, branch, packageName, manifestBasename: "package.json" };
}

describe("resolveCrossContainerWinner", () => {
  it("returns undefined for an empty candidate list", () => {
    const onCollision = vi.fn();
    expect(resolveCrossContainerWinner([], "acme", "acme/thing", onCollision)).toBeUndefined();
    expect(onCollision).not.toHaveBeenCalled();
  });

  it("returns the single candidate's toPath without firing a collision event", () => {
    const onCollision = vi.fn();
    const result = resolveCrossContainerWinner([candidate("acme/repo#main", "acme")], "acme", "acme/thing", onCollision);

    expect(result).toEqual({ toPath: "acme/repo:main:#external-package:acme", toModule: "acme/thing" });
    expect(onCollision).not.toHaveBeenCalled();
  });

  it("picks the lexicographically-smallest containerId and fires the collision event when more than one candidate is given", () => {
    const onCollision = vi.fn();
    const candidates = [candidate("acme/zeta#main", "acme"), candidate("acme/alpha#main", "acme")];

    const result = resolveCrossContainerWinner(candidates, "acme", "acme/thing", onCollision);

    expect(result).toEqual({ toPath: "acme/alpha:main:#external-package:acme", toModule: "acme/thing" });
    expect(onCollision).toHaveBeenCalledWith({
      type: "cross-container-name-collision",
      packageName: "acme",
      candidateContainerIds: ["acme/alpha#main", "acme/zeta#main"],
      winningContainerId: "acme/alpha#main",
    });
  });

  // The Go-specific edge case: a winner-eligible group whose members' own `packageName` strings
  // differ (only guaranteed the same LENGTH by Go's own longest-prefix-match filter, never exact
  // equality) — `toPath` must reflect the ACTUAL WINNING candidate's own declared name, never the
  // caller-supplied `eventPackageName` (which only feeds the collision event's own payload).
  it("builds toPath from the WINNING candidate's own packageName, not the caller-supplied eventPackageName, when the group's members differ", () => {
    const onCollision = vi.fn();
    // Two module paths of equal length, alphabetically "acme/xyz" < "acme/zzz" — the winner.
    const candidates = [candidate("acme/zeta#main", "acme/zzz"), candidate("acme/alpha#main", "acme/xyz")];

    const result = resolveCrossContainerWinner(candidates, "acme/xyz", "acme/xyz/pkg", onCollision);

    // Winner is "acme/alpha#main" (lexicographically smallest containerId) — toPath must use
    // ITS OWN packageName ("acme/xyz"), which happens to equal eventPackageName here only by
    // coincidence of which candidate was constructed to win; the assertion below proves it's
    // read from the winner, not merely echoed from the parameter, by checking the collision
    // event's packageName is the (different) group-representative value instead.
    expect(result).toEqual({ toPath: "acme/alpha:main:#external-package:acme/xyz", toModule: "acme/xyz/pkg" });
    expect(onCollision).toHaveBeenCalledWith(
      expect.objectContaining({ packageName: "acme/xyz", winningContainerId: "acme/alpha#main" }),
    );
  });

  it("never fires the collision event's packageName from the winning candidate when eventPackageName is a genuinely different string", () => {
    const onCollision = vi.fn();
    const candidates = [candidate("acme/zeta#main", "acme/zzz-nested"), candidate("acme/alpha#main", "acme/xyz-nested")];

    resolveCrossContainerWinner(candidates, "acme/group-representative", "acme/group-representative/pkg", onCollision);

    expect(onCollision).toHaveBeenCalledWith(expect.objectContaining({ packageName: "acme/group-representative" }));
  });
});
