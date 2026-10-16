import { describe, expect, it } from "vitest";

import { FIXTURES } from "./provider-contract-fixtures.js";

describe("provider-contract fixtures", () => {
  it("includes a layer5-expand fixture requesting 3 rewrites", () => {
    const f = FIXTURES.find((x) => x.kind === "layer5-expand");
    expect(f).toBeDefined();
    expect(f).toMatchObject({ kind: "layer5-expand", expand: 3 });
    expect((f as { question: string }).question.length).toBeGreaterThan(0);
  });
});
