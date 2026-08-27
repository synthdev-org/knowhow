// Unit tests for instance-identity.ts (docs/plans/plan-phase-3.md
// "Instance-scoped document identity"; spec-connectors.md "Deletion
// correctness").

import { describe, expect, it } from "vitest";

import { isQualifiedFor, qualifySourceId } from "./instance-identity.js";

describe("qualifySourceId", () => {
  it("joins connectorInstance and sourceId with a colon", () => {
    expect(qualifySourceId("acme-confluence", "12345")).toBe("acme-confluence:12345");
  });

  it("keeps two instances' otherwise-identical bare sourceIds distinct", () => {
    const siteA = qualifySourceId("acme-confluence-site-a", "12345");
    const siteB = qualifySourceId("acme-confluence-site-b", "12345");

    expect(siteA).not.toBe(siteB);
  });
});

describe("isQualifiedFor", () => {
  it("matches a qualified id prefixed with the given connectorInstance", () => {
    const qualified = qualifySourceId("11111111-1111-1111-1111-111111111111", "doc-1");
    expect(isQualifiedFor(qualified, "11111111-1111-1111-1111-111111111111")).toBe(true);
  });

  it("does not match a qualified id belonging to a different connectorInstance", () => {
    const qualified = qualifySourceId("11111111-1111-1111-1111-111111111111", "doc-1");
    expect(isQualifiedFor(qualified, "22222222-2222-2222-2222-222222222222")).toBe(false);
  });

  it("does not match when connectorInstance is only a string-prefix of the qualified id's own instance segment (prefix-collision guard)", () => {
    // "abc" is a literal string-prefix of "abc123", but the qualified id's
    // real owning instance is "abc123", not "abc" — isQualifiedFor must
    // check the full "${connectorInstance}:" delimiter, not a bare
    // startsWith(connectorInstance) substring match.
    const qualified = qualifySourceId("abc123", "doc-1");
    expect(isQualifiedFor(qualified, "abc")).toBe(false);
  });
});
