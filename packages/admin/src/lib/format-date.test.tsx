// Unit test for the shared date/time formatters (rule-testing rule 1 — new
// logic requires a unit test in the same change). File is `.test.tsx` (not
// `.test.ts`) so packages/admin's own vitest config (`include:
// ["src/**/*.test.tsx"]`) picks it up, even though this file has no JSX.

import { describe, expect, it } from "vitest";

import { formatDate, formatDateTime, formatTime } from "./format-date.js";

describe("formatDate", () => {
  it("formats a valid ISO date deterministically in en-US, long form", () => {
    expect(formatDate("2026-09-12T00:00:00.000Z")).toBe("September 12, 2026");
  });

  it("returns the raw string verbatim for an unparseable input", () => {
    expect(formatDate("not-a-date")).toBe("not-a-date");
  });

  it("renders the UTC calendar day, not the host's local day, for a UTC-midnight instant", () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      // Without an explicit UTC timeZone, this instant renders as
      // "September 11, 2026" for any viewer west of UTC.
      expect(formatDate("2026-09-12T00:00:00.000Z")).toBe("September 12, 2026");
    } finally {
      process.env.TZ = originalTz;
    }
  });
});

describe("formatDateTime", () => {
  it("formats a valid ISO date deterministically in en-US, short form with time", () => {
    expect(formatDateTime("2026-09-12T15:45:00.000Z")).toMatch(/^Sep 12, 2026, \d{2}:\d{2} (AM|PM)$/);
  });

  it("returns the raw string verbatim for an unparseable input", () => {
    expect(formatDateTime("not-a-date")).toBe("not-a-date");
  });

  it("renders the UTC calendar day, not the host's local day, for a UTC-midnight instant", () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(formatDateTime("2026-09-12T00:15:00.000Z")).toMatch(/^Sep 12, 2026, \d{2}:\d{2} (AM|PM)$/);
    } finally {
      process.env.TZ = originalTz;
    }
  });
});

describe("formatTime", () => {
  it("formats a valid ISO date as 24-hour HH:MM:SS", () => {
    expect(formatTime("2026-09-12T15:45:00.000Z")).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  });

  it("returns the raw string verbatim for an unparseable input", () => {
    expect(formatTime("not-a-date")).toBe("not-a-date");
  });
});
