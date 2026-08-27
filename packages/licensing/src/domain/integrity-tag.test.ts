import { describe, expect, it } from "vitest";

import { computeIntegrityTag, verifyIntegrityTag } from "./integrity-tag.js";

const SECRET = "test-hmac-secret";
const INPUT = { licenseId: "lic-1", notValidSince: new Date("2026-08-04T00:00:00.000Z"), notValidReason: "expired" as const };

describe("computeIntegrityTag / verifyIntegrityTag", () => {
  it("a freshly computed tag verifies against the same input and secret", () => {
    const tag = computeIntegrityTag(INPUT, SECRET);
    expect(verifyIntegrityTag(INPUT, SECRET, tag)).toBe(true);
  });

  it("detects a mismatch when any protected field is edited (direct DB tampering)", () => {
    const tag = computeIntegrityTag(INPUT, SECRET);
    const tampered = { ...INPUT, notValidReason: "revoked" as const };
    expect(verifyIntegrityTag(tampered, SECRET, tag)).toBe(false);
  });

  it("detects a mismatch when notValidSince is edited", () => {
    const tag = computeIntegrityTag(INPUT, SECRET);
    const tampered = { ...INPUT, notValidSince: new Date("2020-01-01T00:00:00.000Z") };
    expect(verifyIntegrityTag(tampered, SECRET, tag)).toBe(false);
  });

  it("detects a mismatch when the wrong secret is used", () => {
    const tag = computeIntegrityTag(INPUT, SECRET);
    expect(verifyIntegrityTag(INPUT, "wrong-secret", tag)).toBe(false);
  });

  it("rejects a malformed (non-hex) tag rather than throwing", () => {
    expect(verifyIntegrityTag(INPUT, SECRET, "not-hex-!!")).toBe(false);
  });

  it("handles null licenseId/notValidSince/notValidReason (a freshly-provisioned row)", () => {
    const nullInput = { licenseId: null, notValidSince: null, notValidReason: null };
    const tag = computeIntegrityTag(nullInput, SECRET);
    expect(verifyIntegrityTag(nullInput, SECRET, tag)).toBe(true);
  });
});
