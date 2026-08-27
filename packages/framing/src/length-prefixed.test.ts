import { describe, expect, it } from "vitest";

import { lengthPrefixed } from "./length-prefixed.js";

describe("lengthPrefixed", () => {
  it("prefixes the buffer with its own byte length, big-endian, over 4 bytes", () => {
    const framed = lengthPrefixed(Buffer.from("hi", "utf8"));
    expect(framed.readUInt32BE(0)).toBe(2);
    expect(framed.subarray(4).toString("utf8")).toBe("hi");
    expect(framed.length).toBe(6);
  });

  it("frames an empty buffer as just the 4-byte zero length prefix", () => {
    const framed = lengthPrefixed(Buffer.alloc(0));
    expect(framed.length).toBe(4);
    expect(framed.readUInt32BE(0)).toBe(0);
  });

  it("makes two different splits of the same concatenated bytes decode unambiguously", () => {
    // ["x y", "z"] and ["x", "y z"] both join to "x y z" under plain
    // concatenation — length-prefixing must keep them distinguishable.
    const split1 = Buffer.concat([lengthPrefixed(Buffer.from("x y")), lengthPrefixed(Buffer.from("z"))]);
    const split2 = Buffer.concat([lengthPrefixed(Buffer.from("x")), lengthPrefixed(Buffer.from("y z"))]);
    expect(split1.equals(split2)).toBe(false);
  });
});
