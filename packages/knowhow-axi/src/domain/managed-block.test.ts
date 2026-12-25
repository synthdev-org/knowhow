import { describe, expect, it } from "vitest";

import { BLOCK_END, hasBlock, InvalidBlockError, removeBlock, upsertBlock } from "./managed-block.js";

describe("managed block", () => {
  it("appends to existing content and leaves it intact", () => {
    const out = upsertBlock("# mine\nrule one", "body");
    expect(out.startsWith("# mine\nrule one\n\n")).toBe(true);
    expect(hasBlock(out)).toBe(true);
  });
  it("is idempotent and replaces the body in place", () => {
    const once = upsertBlock("top\n", "v1");
    expect(upsertBlock(once, "v1")).toBe(once);
    const v2 = upsertBlock(`${once}\nafter\n`, "v2");
    expect(v2).toContain("v2");
    expect(v2).not.toContain("v1");
    expect(v2.endsWith("after\n")).toBe(true);
  });
  it("remove restores the original text, and empties a file it created", () => {
    const original = "top\n\nbottom\n";
    expect(removeBlock(upsertBlock(original, "b"))).toBe(original);
    expect(removeBlock(upsertBlock("", "b")).trim()).toBe("");
    expect(removeBlock("no block\n")).toBe("no block\n");
  });
  it("refuses an unpaired marker for writes and reports no block for reads", () => {
    expect(() => upsertBlock(`x\n${BLOCK_END}\n`, "b")).toThrow(InvalidBlockError);
    expect(() => removeBlock(`<!-- knowhow-axi:begin\nx`)).toThrow(InvalidBlockError);
    expect(hasBlock(`${BLOCK_END}`)).toBe(false);
  });
});
