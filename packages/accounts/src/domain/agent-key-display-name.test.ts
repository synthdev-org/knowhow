import { describe, expect, it } from "vitest";

import { defaultAgentKeyDisplayName, validateAgentKeyDisplayName } from "./agent-key-display-name.js";
import { ValidationError } from "./errors.js";

describe("validateAgentKeyDisplayName", () => {
  it("accepts an ordinary name and NFC-normalises it", () => {
    expect(validateAgentKeyDisplayName("Ada Lovelace")).toBe("Ada Lovelace");
    expect(validateAgentKeyDisplayName("Cafe\u0301")).toBe("Caf\u00e9");
  });

  it("accepts exactly 100 characters (counted as code points) and rejects 101", () => {
    expect(validateAgentKeyDisplayName("a".repeat(100))).toHaveLength(100);
    expect(validateAgentKeyDisplayName("\u{1F600}".repeat(100))).toBeTruthy();
    expect(() => validateAgentKeyDisplayName("a".repeat(101))).toThrow(ValidationError);
  });

  it.each([["empty", ""], ["blank", "   "], ["newline", "Ada\nAuthor: root"], ["carriage return", "Ada\rX"], ["tab", "Ada\tX"], ["zero-width format char", "Ada\u200bX"], ["line separator", "Ada\u2028X"], ["paragraph separator", "Ada\u2029X"], ["NUL", "Ada\0X"]])("rejects %s", (_label, value) => {
    expect(() => validateAgentKeyDisplayName(value)).toThrow(ValidationError);
  });

  it("reports the offending field", () => {
    expect(() => validateAgentKeyDisplayName("")).toThrow(expect.objectContaining({ field: "displayName" }));
  });
});

describe("defaultAgentKeyDisplayName", () => {
  it("uses the email local part, capped at 100 characters", () => {
    expect(defaultAgentKeyDisplayName("ada@acme.test")).toBe("ada");
    expect(defaultAgentKeyDisplayName("a".repeat(150) + "@x.test")).toHaveLength(100);
  });
});
