import { describe, expect, it } from "vitest";
import { InvalidRefError } from "./errors.js";
import { parseDetailRef, parseEntitySelector } from "./ref-codec.js";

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
