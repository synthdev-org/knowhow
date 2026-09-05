import { describe, expect, it } from "vitest";

import { compareTs, decodeCursor, encodeCursor, maxTs, tsToIso } from "./cursor.js";

describe("decodeCursor", () => {
  it("decodes a null cursor (never-synced) to the initial state", () => {
    expect(decodeCursor(null)).toEqual({ sinceTs: null, historyCursor: null, openThreads: [], runMaxTs: null });
  });

  it("round-trips a sinceTs+historyCursor+openThreads+runMaxTs cursor through encode/decode", () => {
    const original = {
      sinceTs: "1753315200.000100",
      historyCursor: "abc123",
      openThreads: [{ rootTs: "1753315100.000100", replyCount: 3 }],
      runMaxTs: "1753315250.000100",
    };

    expect(decodeCursor(encodeCursor(original))).toEqual(original);
  });

  it("round-trips a sinceTs:null, in-progress-run cursor (mid-pagination first sync)", () => {
    const original = { sinceTs: null, historyCursor: "abc123", openThreads: [], runMaxTs: "1753315150.000100" };

    expect(decodeCursor(encodeCursor(original))).toEqual(original);
  });

  it("round-trips a cursor where both sinceTs and historyCursor are null (post-completed-run reset)", () => {
    const original = { sinceTs: null, historyCursor: null, openThreads: [], runMaxTs: null };

    expect(decodeCursor(encodeCursor(original))).toEqual(original);
  });

  it("defaults openThreads and runMaxTs for a pre-existing persisted cursor that predates both fields", () => {
    const legacyCursor = JSON.stringify({ sinceTs: "1753315200.000100", historyCursor: null });

    expect(decodeCursor(legacyCursor)).toEqual({
      sinceTs: "1753315200.000100",
      historyCursor: null,
      openThreads: [],
      runMaxTs: null,
    });
  });

  it("defaults openThreads to an empty array when the persisted value is malformed", () => {
    const corrupted = JSON.stringify({ sinceTs: "1753315200.000100", historyCursor: null, openThreads: [{ rootTs: 123 }] });

    expect(decodeCursor(corrupted)).toEqual({ sinceTs: "1753315200.000100", historyCursor: null, openThreads: [], runMaxTs: null });
  });

  it("defaults runMaxTs to null when the persisted value has the wrong type", () => {
    const corrupted = JSON.stringify({ sinceTs: "1753315200.000100", historyCursor: null, runMaxTs: 12345 });

    expect(decodeCursor(corrupted)).toEqual({ sinceTs: "1753315200.000100", historyCursor: null, openThreads: [], runMaxTs: null });
  });

  it("throws a clear error for an unparseable cursor string", () => {
    expect(() => decodeCursor("not-json")).toThrow(/unparseable cursor/);
  });

  it("throws a clear error for a well-formed JSON value that isn't a cursor shape", () => {
    expect(() => decodeCursor(JSON.stringify({ foo: "bar" }))).toThrow(/malformed cursor/);
  });

  it("throws a clear malformed-cursor error (not a raw TypeError) when the parsed JSON is null", () => {
    expect(() => decodeCursor("null")).toThrow(/malformed cursor/);
  });

  it("throws a clear error when the parsed JSON is a bare number, not an object", () => {
    expect(() => decodeCursor("42")).toThrow(/malformed cursor/);
  });

  it("throws a clear error when the parsed JSON is a bare string, not an object", () => {
    expect(() => decodeCursor(JSON.stringify("hello"))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when historyCursor is present but sinceTs is missing entirely", () => {
    expect(() => decodeCursor(JSON.stringify({ historyCursor: "abc123" }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when sinceTs is present but historyCursor is missing entirely", () => {
    expect(() => decodeCursor(JSON.stringify({ sinceTs: "1753315200.000100" }))).toThrow(/malformed cursor/);
  });

  it("throws a clear error when sinceTs is present but has the wrong type (not string or null)", () => {
    expect(() => decodeCursor(JSON.stringify({ sinceTs: 1753315200, historyCursor: "abc123" }))).toThrow(
      /malformed cursor/,
    );
  });

  it("throws a clear error when historyCursor is present but has the wrong type (not string or null)", () => {
    expect(() => decodeCursor(JSON.stringify({ sinceTs: "1753315200.000100", historyCursor: 123 }))).toThrow(
      /malformed cursor/,
    );
  });
});

describe("compareTs", () => {
  it("compares Slack ts values numerically, not lexicographically", () => {
    expect(compareTs("999999999.000000", "1000000000.000000")).toBeLessThan(0);
  });

  it("returns 0 for equal ts values", () => {
    expect(compareTs("1753315200.000100", "1753315200.000100")).toBe(0);
  });
});

describe("maxTs", () => {
  it("returns the candidate when the current max is null", () => {
    expect(maxTs(null, "1753315200.000100")).toBe("1753315200.000100");
  });

  it("returns the later of two ts values", () => {
    expect(maxTs("1753315200.000100", "1753315300.000100")).toBe("1753315300.000100");
  });

  it("keeps the current max when the candidate is earlier", () => {
    expect(maxTs("1753315300.000100", "1753315200.000100")).toBe("1753315300.000100");
  });

  it("returns the candidate as-is when the current max is null, even if the candidate ts is zero-valued", () => {
    // Guards against a mutant that collapses the `a === null` check: with no current max,
    // the candidate must win unconditionally, not just when it numerically compares > 0.
    expect(maxTs(null, "0.000000")).toBe("0.000000");
  });

  it("keeps the current max (does not swap to the candidate) when the two ts values are numerically equal", () => {
    // "0001000" vs "000100" trailing-zero forms are numerically equal but textually distinct,
    // so this distinguishes a strict `> 0` boundary from a `>= 0` mutant.
    expect(maxTs("1753315200.000100", "1753315200.0001000")).toBe("1753315200.000100");
  });
});

describe("tsToIso", () => {
  it("converts a Slack ts to an ISO-8601 instant", () => {
    expect(tsToIso("1753315200.000100")).toBe(new Date(1753315200000).toISOString());
  });
});
