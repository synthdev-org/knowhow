import { describe, expect, it } from "vitest";

import { MAX_QUERY_REWRITES } from "./index.js";

describe("enrichment barrel", () => {
  it("exports MAX_QUERY_REWRITES === 3", () => {
    expect(MAX_QUERY_REWRITES).toBe(3);
  });
});
