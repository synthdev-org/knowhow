import { describe, expect, it } from "vitest";

import { ValidationError } from "./errors.js";
import { isValidDotPath, validateFieldMapping, type FieldMapping } from "./field-mapping.js";

const VALID_MAPPING: FieldMapping = {
  sourceId: "data.id",
  content: "data.body",
  title: "data.subject",
  sourceUrl: "data.permalink",
  assertedAt: "data.updated_at",
  eventTypePath: "event",
};

describe("isValidDotPath", () => {
  it("accepts a single segment", () => {
    expect(isValidDotPath("event")).toBe(true);
  });

  it("accepts a multi-segment path with an array index segment", () => {
    expect(isValidDotPath("data.items.0.body")).toBe(true);
  });

  it("rejects an empty path", () => {
    expect(isValidDotPath("")).toBe(false);
  });

  it("rejects a path with a leading dot", () => {
    expect(isValidDotPath(".data")).toBe(false);
  });

  it("rejects a path with a trailing dot", () => {
    expect(isValidDotPath("data.")).toBe(false);
  });

  it("rejects a path with consecutive dots", () => {
    expect(isValidDotPath("data..id")).toBe(false);
  });
});

describe("validateFieldMapping", () => {
  it("accepts a fully-specified valid mapping", () => {
    expect(() => validateFieldMapping(VALID_MAPPING)).not.toThrow();
  });

  it("accepts a mapping with only the required fields", () => {
    expect(() => validateFieldMapping({ sourceId: "id", content: "body" })).not.toThrow();
  });

  it("rejects an empty sourceId path", () => {
    expect(() => validateFieldMapping({ ...VALID_MAPPING, sourceId: "" })).toThrow(ValidationError);
  });

  it("names the offending field for an invalid sourceId path", () => {
    try {
      validateFieldMapping({ ...VALID_MAPPING, sourceId: "a..b" });
      expect.fail("expected validateFieldMapping to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).field).toBe("fieldMapping.sourceId");
    }
  });

  it("rejects an empty content path", () => {
    expect(() => validateFieldMapping({ ...VALID_MAPPING, content: "" })).toThrow(ValidationError);
  });

  it("rejects a malformed optional title path", () => {
    expect(() => validateFieldMapping({ ...VALID_MAPPING, title: ".bad" })).toThrow(ValidationError);
  });

  it("rejects a malformed optional eventTypePath", () => {
    try {
      validateFieldMapping({ ...VALID_MAPPING, eventTypePath: "" });
      expect.fail("expected validateFieldMapping to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).field).toBe("fieldMapping.eventTypePath");
    }
  });
});
