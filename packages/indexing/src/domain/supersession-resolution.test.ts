// Unit tests for resolveSupersessionTarget (plan-phase-5.md "Layer 2 —
// Propositions" testing requirements: "in-text supersession resolution to a
// fact id (found and not-found cases)").

import { describe, expect, it } from "vitest";

import { resolveSupersessionTarget, type SupersessionCandidate } from "./supersession-resolution.js";

describe("resolveSupersessionTarget — found case", () => {
  it("resolves to the factContextId of the candidate whose content contains the reference phrase", () => {
    const candidates: SupersessionCandidate[] = [
      { factContextId: "fc-1", content: "The December 2025 policy sets a flat rate." },
      { factContextId: "fc-2", content: "Unrelated fact about parking." },
    ];

    const result = resolveSupersessionTarget("the December 2025 policy", candidates);

    expect(result).toBe("fc-1");
  });

  it("matches case-insensitively", () => {
    const candidates: SupersessionCandidate[] = [{ factContextId: "fc-1", content: "THE DECEMBER 2025 POLICY applies." }];

    const result = resolveSupersessionTarget("the december 2025 policy", candidates);

    expect(result).toBe("fc-1");
  });

  it("returns the FIRST matching candidate when more than one matches (callers pass most-recent-first)", () => {
    const candidates: SupersessionCandidate[] = [
      { factContextId: "fc-newest", content: "the pricing policy from last year" },
      { factContextId: "fc-oldest", content: "the pricing policy from two years ago" },
    ];

    const result = resolveSupersessionTarget("the pricing policy", candidates);

    expect(result).toBe("fc-newest");
  });
});

describe("resolveSupersessionTarget — not-found case", () => {
  it("returns null when no candidate's content contains the reference phrase", () => {
    const candidates: SupersessionCandidate[] = [{ factContextId: "fc-1", content: "an unrelated fact" }];

    const result = resolveSupersessionTarget("the December 2025 policy", candidates);

    expect(result).toBeNull();
  });

  it("returns null when there are no candidates at all", () => {
    expect(resolveSupersessionTarget("the December 2025 policy", [])).toBeNull();
  });

  it("returns null for a blank/whitespace-only reference phrase, never matching everything", () => {
    const candidates: SupersessionCandidate[] = [{ factContextId: "fc-1", content: "any content at all" }];

    expect(resolveSupersessionTarget("   ", candidates)).toBeNull();
  });
});
