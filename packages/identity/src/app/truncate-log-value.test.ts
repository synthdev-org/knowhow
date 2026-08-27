// Unit tests for truncateLogValue (docs/plans/plan-oidc-machine-credentials.md
// Phase 1) — this helper's whole point is to be "an explicit, tested
// guarantee" that holds regardless of which logger a call eventually routes
// through, rather than relying on an unstated, logger-implementation-
// specific side effect. Both halves of that guarantee — control-character
// stripping AND length-capping — need their own coverage, not just one or
// the other, since a test asserting only the length cap would still pass if
// the stripping half were silently removed.

import { describe, expect, it } from "vitest";

import { truncateLogValue } from "./truncate-log-value.js";

describe("truncateLogValue", () => {
  it("returns an ordinary printable string unchanged", () => {
    expect(truncateLogValue("https://idp.example.com")).toBe("https://idp.example.com");
  });

  it("strips C0 control characters (e.g. NUL, BEL, ESC) but keeps the rest of the string", () => {
    const withControlChars = `attacker\x00-controlled\x07-value\x1b[31m`;

    expect(truncateLogValue(withControlChars)).toBe("attacker-controlled-value[31m");
  });

  it("strips DEL (0x7F)", () => {
    expect(truncateLogValue("before\x7fafter")).toBe("beforeafter");
  });

  it("preserves tab but strips newline and carriage return (code-review finding: LF/CR are the bytes log-line forging relies on)", () => {
    expect(truncateLogValue("line one\tline two")).toBe("line one\tline two");
    expect(truncateLogValue("line one\nline two")).toBe("line oneline two");
    expect(truncateLogValue("line one\rline two")).toBe("line oneline two");
  });

  it("strips a forged fake log entry injected via a newline in an attacker-controlled claim", () => {
    const forged = 'real-issuer\n2026-01-01T00:00:00Z [INFO] fake entry: "admin login succeeded"';

    expect(truncateLogValue(forged)).toBe('real-issuer2026-01-01T00:00:00Z [INFO] fake entry: "admin login succeeded"');
    expect(truncateLogValue(forged)).not.toContain("\n");
  });

  it("caps the result to 256 characters", () => {
    const long = "a".repeat(500);

    const result = truncateLogValue(long);

    expect(result).toHaveLength(256);
    expect(result).toBe("a".repeat(256));
  });

  it("does not truncate a string of exactly 256 characters", () => {
    const exact = "b".repeat(256);

    expect(truncateLogValue(exact)).toBe(exact);
  });

  it("applies both guarantees together: strips control characters first, THEN caps to 256 — not the reverse order", () => {
    // 300 control characters followed by 300 printable characters. If
    // capping ran before stripping, the first 256 chars would all be control
    // characters and the result would be empty after stripping. The actual,
    // required behavior is: strip everything down to the 300 printable
    // chars, THEN cap those to 256.
    const input = "\x00".repeat(300) + "c".repeat(300);

    const result = truncateLogValue(input);

    expect(result).toHaveLength(256);
    expect(result).toBe("c".repeat(256));
  });

  it("returns an empty string when every character is a stripped control character", () => {
    expect(truncateLogValue("\x00\x01\x02\x7f")).toBe("");
  });

  // Code-review finding: iterating the entire input before any cap applied
  // let an unbounded, attacker-controlled pre-auth claim (e.g. a multi-MB
  // iss/clientId) force full character-by-character processing on every
  // failed resolve attempt. MAX_SCAN_LENGTH (256 * 16 = 4096) bounds total
  // work to a small constant, independent of input size.
  describe("scan bound (code-review finding)", () => {
    it("returns an empty string when the run of leading control characters exceeds the scan window, even though printable signal follows", () => {
      const input = "\x00".repeat(4097) + "c".repeat(300);

      expect(truncateLogValue(input)).toBe("");
    });

    it("still finds a full 256-char result when a huge input's signal starts within the scan window", () => {
      const huge = "z".repeat(10_000_000);

      const result = truncateLogValue(huge);

      expect(result).toHaveLength(256);
      expect(result).toBe("z".repeat(256));
    });
  });
});
