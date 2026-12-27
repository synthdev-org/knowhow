import { describe, expect, it } from "vitest";

import { codesign } from "./codesign.js";

describe("codesign", () => {
  it("passes the arguments to codesign and returns on success", () => {
    const calls: Array<[string, string[]]> = [];
    codesign(["--sign", "-", "bin"], (c, a) => (calls.push([c, a]), { status: 0 }));
    expect(calls).toEqual([["codesign", ["--sign", "-", "bin"]]]);
  });

  it.each([1, null])("throws when codesign exits with %s", (status) => {
    expect(() => codesign(["--remove-signature", "bin"], () => ({ status }))).toThrow(`codesign --remove-signature failed with status ${status}`);
  });
});
