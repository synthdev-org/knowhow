import { describe, expect, it } from "vitest";

import { formatProperties, pageTitle, type NotionProperty } from "./format-properties.js";

const text = (s: string) => [{ type: "text", plain_text: s }];

describe("formatProperties", () => {
  it.each<[string, NotionProperty, string]>([
    ["title", { type: "title", title: text("Hello") }, "Hello"],
    ["rich_text", { type: "rich_text", rich_text: text("a\nb") }, "a b"],
    ["number", { type: "number", number: 0 }, "0"],
    ["select", { type: "select", select: { name: "S" } }, "S"],
    ["status", { type: "status", status: { name: "Done" } }, "Done"],
    ["multi_select", { type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] }, "a, b"],
    ["date", { type: "date", date: { start: "2026-01-01", end: "2026-01-02" } }, "2026-01-01 to 2026-01-02"],
    ["people", { type: "people", people: [{ id: "u1", name: "Ann" }, { id: "u2" }] }, "Ann, u2"],
    ["files", { type: "files", files: [{ name: "f.pdf" }] }, "f.pdf"],
    ["checkbox", { type: "checkbox", checkbox: false }, "false"],
    ["url", { type: "url", url: "https://x" }, "https://x"],
    ["formula", { type: "formula", formula: { type: "string", string: "v" } }, "v"],
    ["rollup", { type: "rollup", rollup: { type: "array", array: [{ type: "number", number: 2 }] } }, "2"],
    ["relation", { type: "relation", relation: [{ id: "p1" }] }, "p1"],
    ["unique_id", { type: "unique_id", unique_id: { prefix: "T", number: 4 } }, "T-4"],
    ["created_by", { type: "created_by", created_by: { id: "u", name: "Bo" } }, "Bo"],
    ["created_time", { type: "created_time", created_time: "2026-01-01T00:00:00.000Z" }, "2026-01-01T00:00:00.000Z"],
    ["verification", { type: "verification", verification: { state: "verified" } }, "verified"],
    ["place", { type: "place", place: { lat: 1, lon: 2, name: "HQ" } }, "HQ"],
  ])("renders %s", (_name, property, expected) => {
    expect(formatProperties({ P: property })).toBe(`P: ${expected}`);
  });

  it("omits empty properties", () => {
    expect(
      formatProperties({
        a: { type: "rich_text", rich_text: [] },
        b: { type: "number", number: null },
        c: { type: "select", select: null },
        d: { type: "button", button: {} },
      }),
    ).toBe("");
  });

  it("takes the title from the title property, whatever its name", () => {
    expect(pageTitle({ Name: { type: "title", title: text("T") } })).toBe("T");
    expect(pageTitle({})).toBeNull();
  });
});
