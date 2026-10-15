import { describe, expect, it } from "vitest";
import { InvalidRefError } from "./errors.js";
import { parseAggregateRef, parseDetailRef, parseEntitySelector } from "./ref-codec.js";

describe("parseDetailRef", () => {
  it.each([
    ["doc:11111111-1111-1111-1111-111111111111", "document", "11111111-1111-1111-1111-111111111111"],
    ["chunk:22222222-2222-2222-2222-222222222222", "chunk", "22222222-2222-2222-2222-222222222222"],
    ["prop:33333333-3333-3333-3333-333333333333", "proposition", "33333333-3333-3333-3333-333333333333"],
  ] as const)("parses %s into {type: %s, id: %s}", (ref, type, id) => {
    expect(parseDetailRef(ref)).toEqual({ type, id });
  });

  it("throws InvalidRefError for an entity: ref (entities resolve only via GetRelated)", () => {
    expect(() => parseDetailRef("entity:11111111-1111-1111-1111-111111111111")).toThrow(InvalidRefError);
  });

  it("throws InvalidRefError for an unrecognized prefix", () => {
    expect(() => parseDetailRef("summary:abc")).toThrow(InvalidRefError);
  });

  it("throws InvalidRefError for a ref with no colon", () => {
    expect(() => parseDetailRef("not-a-ref")).toThrow(InvalidRefError);
  });

  it("throws InvalidRefError for a ref with an empty id", () => {
    expect(() => parseDetailRef("chunk:")).toThrow(InvalidRefError);
  });

  it("throws InvalidRefError for a ref with an empty prefix", () => {
    expect(() => parseDetailRef(":abc")).toThrow(InvalidRefError);
  });
});

describe("parseEntitySelector", () => {
  it("parses an entity:<uuid> ref into an id selector", () => {
    expect(parseEntitySelector("entity:11111111-1111-1111-1111-111111111111", undefined)).toEqual({
      id: "11111111-1111-1111-1111-111111111111",
    });
  });

  it("throws InvalidRefError for an entity: ref with an empty id", () => {
    expect(() => parseEntitySelector("entity:", undefined)).toThrow(InvalidRefError);
  });

  it("treats a bare name with no entityType as a name-only selector", () => {
    expect(parseEntitySelector("Acme Corp", undefined)).toEqual({ name: "Acme Corp" });
  });

  it("threads entityType through as the disambiguating type", () => {
    expect(parseEntitySelector("Acme Corp", "organization")).toEqual({ name: "Acme Corp", type: "organization" });
  });
});

const UUID = "3fa85f64-5717-4562-b3fc-2c963f66afa6";

describe("parseAggregateRef", () => {
  it("returns undefined for a non-summary ref so the caller falls through to parseDetailRef", () => {
    expect(parseAggregateRef(`chunk:${UUID}`)).toBeUndefined();
  });

  it("parses summary:<uuid> and lower-cases the id it will bind", () => {
    expect(parseAggregateRef(`summary:${UUID.toUpperCase()}`)).toEqual({ type: "summary", id: UUID });
  });

  it.each([
    ["empty id", "summary:"],
    ["path-ish", "summary:../x"],
    ["non-uuid", "summary:not-a-uuid"],
    ["trailing newline", `summary:${UUID}\n`],
    ["leading space", `summary: ${UUID}`],
    ["10 KB string", `summary:${"a".repeat(10_240)}`],
  ])("throws InvalidRefError for %s", (_label, ref) => {
    expect(() => parseAggregateRef(ref)).toThrow(InvalidRefError);
  });
});

describe("parseEntitySelector aggregate guard (R-10)", () => {
  it.each([`summary:${UUID}`, `community:${UUID}`, `summary:${UUID.toUpperCase()}`])(
    "rejects uuid-shaped %s as InvalidRefError",
    (ref) => {
      expect(() => parseEntitySelector(ref, undefined)).toThrow(InvalidRefError);
    },
  );

  it.each([
    "summary report",
    "summary:x",
    `Summary:${UUID}`,
    ` summary:${UUID}`,
    `summary%3A${UUID}`,
    `summary:${UUID}\n`,
  ])("still resolves %j as a bare name", (ref) => {
    expect(parseEntitySelector(ref, undefined)).toEqual({ name: ref });
  });
});
