import { describe, expect, it } from "vitest";

import { suggestedNextFor } from "./suggested-next.js";

describe("suggestedNextFor", () => {
  it("includes a fetch hint iff contentTruncated is true", () => {
    const hints = suggestedNextFor({ ref: "chunk:c1", contentTruncated: true, hasRelatedEntities: false });
    expect(hints).toEqual([
      { action: "fetch", ref: "chunk:c1", reason: expect.any(String) },
    ]);
  });

  it("includes a related hint iff hasRelatedEntities is true", () => {
    const hints = suggestedNextFor({ ref: "chunk:c1", contentTruncated: false, hasRelatedEntities: true });
    expect(hints).toEqual([
      { action: "related", ref: "chunk:c1", reason: expect.any(String) },
    ]);
  });

  it("includes BOTH hints when content is truncated AND related entities are present", () => {
    const hints = suggestedNextFor({ ref: "chunk:c1", contentTruncated: true, hasRelatedEntities: true });
    expect(hints).toEqual([
      { action: "fetch", ref: "chunk:c1", reason: expect.any(String) },
      { action: "related", ref: "chunk:c1", reason: expect.any(String) },
    ]);
  });

  it("returns an empty array (never omitted) when neither condition holds", () => {
    const hints = suggestedNextFor({ ref: "chunk:c1", contentTruncated: false, hasRelatedEntities: false });
    expect(hints).toEqual([]);
  });

  it("carries the given ref verbatim onto every hint produced", () => {
    const hints = suggestedNextFor({ ref: "entity:e9", contentTruncated: true, hasRelatedEntities: true });
    expect(hints.every((hint) => hint.ref === "entity:e9")).toBe(true);
  });
});
