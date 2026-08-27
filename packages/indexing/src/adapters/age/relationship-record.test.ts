// Unit tests for the `relationships: unknown[]` runtime validator (this
// adapter's own judgment call on the frozen port's loose input type — see
// age-graph-store.ts's header comment).

import { describe, expect, it } from "vitest";

import type { FactContextWrite } from "../../domain/dtos.js";
import { InvalidRelationshipRecordError, parseRelationshipRecord } from "./relationship-record.js";

const VALID_FACT_CONTEXT: FactContextWrite = {
  scopes: ["global"],
  scopeSource: "inherited",
  assertedAt: "2026-01-01T00:00:00Z",
  trustTier: 2,
  sensitivity: "internal",
  epistemicStatus: "stated",
  components: [],
};

const VALID_RECORD = {
  fromEntity: { type: "service", name: "billing-api" },
  toEntity: { type: "service", name: "payments-api" },
  rel: "calls",
  factContext: VALID_FACT_CONTEXT,
};

describe("parseRelationshipRecord", () => {
  it("accepts a well-formed record and returns it narrowed", () => {
    const parsed = parseRelationshipRecord(VALID_RECORD, 0);
    expect(parsed).toEqual({
      fromEntity: { type: "service", name: "billing-api" },
      toEntity: { type: "service", name: "payments-api" },
      rel: "calls",
      weight: undefined,
      metadata: undefined,
      factContext: VALID_FACT_CONTEXT,
    });
  });

  it("carries an optional weight and metadata through when present", () => {
    const parsed = parseRelationshipRecord({ ...VALID_RECORD, weight: 2.5, metadata: { note: "x" } }, 0);
    expect(parsed.weight).toBe(2.5);
    expect(parsed.metadata).toEqual({ note: "x" });
  });

  it("carries an optional supersedesRef through when present, and omits it when absent", () => {
    const withSupersedesRef = parseRelationshipRecord(
      { ...VALID_RECORD, supersedesRef: "the old integration doc" },
      0,
    );
    expect(withSupersedesRef.supersedesRef).toBe("the old integration doc");

    const withoutSupersedesRef = parseRelationshipRecord(VALID_RECORD, 0);
    expect(withoutSupersedesRef.supersedesRef).toBeUndefined();
  });

  it("rejects a non-string supersedesRef", () => {
    expect(() => parseRelationshipRecord({ ...VALID_RECORD, supersedesRef: 123 }, 3)).toThrow(
      InvalidRelationshipRecordError,
    );
  });

  it.each([
    [null, "expected an object"],
    ["not an object", "expected an object"],
    [{ ...VALID_RECORD, fromEntity: undefined }, "fromEntity"],
    [{ ...VALID_RECORD, fromEntity: { type: "service" } }, "fromEntity"],
    [{ ...VALID_RECORD, toEntity: { name: "x" } }, "toEntity"],
    [{ ...VALID_RECORD, rel: "" }, "rel"],
    [{ ...VALID_RECORD, rel: undefined }, "rel"],
    [{ ...VALID_RECORD, factContext: undefined }, "factContext"],
    [{ ...VALID_RECORD, weight: "not-a-number" }, "weight"],
  ])("rejects a malformed record: %#", (malformed, expectedMessageFragment) => {
    expect(() => parseRelationshipRecord(malformed, 3)).toThrow(InvalidRelationshipRecordError);
    try {
      parseRelationshipRecord(malformed, 3);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidRelationshipRecordError);
      expect((error as InvalidRelationshipRecordError).index).toBe(3);
      expect((error as Error).message).toContain(expectedMessageFragment);
    }
  });
});
