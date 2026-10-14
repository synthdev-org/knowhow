import { describe, expect, it } from "vitest";

import { renderEntityRef, renderRef } from "./refs.js";

describe("renderRef", () => {
  it.each([
    ["document", "doc"],
    ["chunk", "chunk"],
    ["proposition", "prop"],
    ["summary", "summary"],
  ] as const)("renders a %s ref with the %s: prefix", (type, prefix) => {
    expect(renderRef({ type, id: "abc-123" })).toBe(`${prefix}:abc-123`);
  });

  it("throws on an unrecognized ref type", () => {
    expect(() => renderRef({ type: "community", id: "x" })).toThrow(/unrecognized ref type/);
  });
});

describe("renderEntityRef", () => {
  it("renders with the entity: prefix", () => {
    expect(renderEntityRef("abc-123")).toBe("entity:abc-123");
  });
});
