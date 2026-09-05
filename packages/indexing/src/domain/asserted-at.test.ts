// Unit tests for parseAssertedAt (plan-phase-2.md "assertedAt parsing"
// testing requirement: "a malformed/unparseable assertedAt makes
// IndexDocument throw... while a valid ISO value maps correctly").

import { describe, expect, it } from "vitest";
import { parseAssertedAt } from "./asserted-at.js";
import { InvalidAssertedAtError } from "./errors.js";

describe("parseAssertedAt", () => {
  it("returns a valid ISO 8601 date-time string unchanged", () => {
    expect(parseAssertedAt("2024-01-15T10:30:00Z")).toBe("2024-01-15T10:30:00Z");
  });

  it("accepts an ISO date-time with an explicit offset", () => {
    expect(parseAssertedAt("2024-01-15T10:30:00+01:00")).toBe("2024-01-15T10:30:00+01:00");
  });

  it("accepts a bare ISO date (no time component)", () => {
    expect(parseAssertedAt("2024-01-15")).toBe("2024-01-15");
  });

  it("throws InvalidAssertedAtError on a non-ISO, ambiguous date format", () => {
    expect(() => parseAssertedAt("January 15, 2024")).toThrow(InvalidAssertedAtError);
  });

  it("throws InvalidAssertedAtError on a completely unparseable string", () => {
    expect(() => parseAssertedAt("not-a-date")).toThrow(InvalidAssertedAtError);
  });

  it("throws InvalidAssertedAtError on an empty string", () => {
    expect(() => parseAssertedAt("")).toThrow(InvalidAssertedAtError);
  });

  it("throws InvalidAssertedAtError on a calendar-invalid ISO-shaped date", () => {
    expect(() => parseAssertedAt("2024-13-45T00:00:00Z")).toThrow(InvalidAssertedAtError);
  });

  it("throws InvalidAssertedAtError on Feb 30 (valid month, invalid day) instead of letting JS Date silently roll it into March", () => {
    expect(() => parseAssertedAt("2024-02-30T00:00:00Z")).toThrow(InvalidAssertedAtError);
  });

  it("throws InvalidAssertedAtError on Feb 29 in a non-leap year", () => {
    expect(() => parseAssertedAt("2023-02-29T00:00:00Z")).toThrow(InvalidAssertedAtError);
  });

  it("accepts Feb 29 in an actual leap year", () => {
    expect(parseAssertedAt("2024-02-29T00:00:00Z")).toBe("2024-02-29T00:00:00Z");
  });

  it("throws InvalidAssertedAtError on April 31 (30-day month)", () => {
    expect(() => parseAssertedAt("2024-04-31")).toThrow(InvalidAssertedAtError);
  });

  it("includes the offending value in the error", () => {
    expect(() => parseAssertedAt("garbage")).toThrow(/garbage/);
  });
});
