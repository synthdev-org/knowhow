// Unit coverage for suggestedNextLines (docs/plans/plan-deliver-axi-cli.md
// Phase 2; docs/specs/spec-knowhow-axi.md R9.1/R9.2).
import { describe, expect, it } from "vitest";

import { suggestedNextLines } from "./suggested-next.js";

describe("suggestedNextLines — search-result hints (R9.1)", () => {
  it("includes a fetch hint iff content was truncated", () => {
    const truncated = suggestedNextLines({
      resultKind: "search-result",
      ref: "chunk:1",
      contentTruncated: true,
      hasRelatedEntities: false,
    });
    expect(truncated).toContain("Run 'knowhow-axi fetch chunk:1' for full content");

    const notTruncated = suggestedNextLines({
      resultKind: "search-result",
      ref: "chunk:1",
      contentTruncated: false,
      hasRelatedEntities: false,
    });
    expect(notTruncated).not.toContain("Run 'knowhow-axi fetch chunk:1' for full content");
  });

  it("includes a related hint iff related_entities is present", () => {
    const withRelated = suggestedNextLines({
      resultKind: "search-result",
      ref: "entity:1",
      contentTruncated: false,
      hasRelatedEntities: true,
    });
    expect(withRelated).toContain("Run 'knowhow-axi related entity:1' to see connections");

    const withoutRelated = suggestedNextLines({
      resultKind: "search-result",
      ref: "entity:1",
      contentTruncated: false,
      hasRelatedEntities: false,
    });
    expect(withoutRelated).not.toContain("Run 'knowhow-axi related entity:1' to see connections");
  });

  it("includes both lines when both conditions hold, independently", () => {
    const lines = suggestedNextLines({
      resultKind: "search-result",
      ref: "chunk:1",
      contentTruncated: true,
      hasRelatedEntities: true,
    });
    expect(lines).toEqual([
      "Run 'knowhow-axi fetch chunk:1' for full content",
      "Run 'knowhow-axi related chunk:1' to see connections",
    ]);
  });

  it("returns an empty array, not undefined, when neither condition holds", () => {
    const lines = suggestedNextLines({
      resultKind: "search-result",
      ref: "chunk:1",
      contentTruncated: false,
      hasRelatedEntities: false,
    });
    expect(lines).toEqual([]);
  });
});

describe("suggestedNextLines — fetch-detail omission (R9.2)", () => {
  it("returns undefined, not an empty array, for a fetch-shaped single-object result even when both conditions hold", () => {
    const lines = suggestedNextLines({
      resultKind: "fetch-detail",
      ref: "chunk:1",
      contentTruncated: true,
      hasRelatedEntities: true,
    });
    expect(lines).toBeUndefined();
  });
});
