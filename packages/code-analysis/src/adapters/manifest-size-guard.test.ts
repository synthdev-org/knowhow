import { describe, expect, it } from "vitest";

import { checkManifestSizeCap, manifestByteLength } from "./manifest-size-guard.js";

describe("checkManifestSizeCap", () => {
  it("returns withinCap: true for content strictly under the cap", () => {
    expect(checkManifestSizeCap("a".repeat(10), 100)).toEqual({ withinCap: true, byteLength: 10 });
  });

  it("returns withinCap: true exactly AT the cap (inclusive boundary)", () => {
    expect(checkManifestSizeCap("a".repeat(100), 100)).toEqual({ withinCap: true, byteLength: 100 });
  });

  it("returns withinCap: false one byte OVER the cap", () => {
    expect(checkManifestSizeCap("a".repeat(101), 100)).toEqual({ withinCap: false, byteLength: 101 });
  });

  it("reports the real UTF-8 byte length of multi-byte characters, not String.length", () => {
    // "é" is one UTF-16 code unit (String.length === 1) but two UTF-8 bytes.
    const content = "é".repeat(10);
    expect(content.length).toBe(10);
    expect(manifestByteLength(content)).toBe(20);
    expect(checkManifestSizeCap(content, 15)).toEqual({ withinCap: false, byteLength: 20 });
    expect(checkManifestSizeCap(content, 20)).toEqual({ withinCap: true, byteLength: 20 });
  });

  it("treats empty content as within any non-negative cap", () => {
    expect(checkManifestSizeCap("", 0)).toEqual({ withinCap: true, byteLength: 0 });
  });
});
