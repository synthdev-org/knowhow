import { describe, expect, it } from "vitest";

import { optionalReleaseAssetName, releaseAssetName } from "./release-target.js";

describe("releaseAssetName", () => {
  it.each([
    ["linux", "x64", "knowhow-axi-linux-x64"],
    ["linux", "arm64", "knowhow-axi-linux-arm64"],
    ["darwin", "x64", "knowhow-axi-darwin-x64"],
    ["darwin", "arm64", "knowhow-axi-darwin-arm64"],
  ])("maps %s/%s", (p, a, name) => expect(releaseAssetName(p, a)).toBe(name));

  it.each([["win32", "x64"], ["linux", "ia32"]])("rejects %s/%s", (p, a) => {
    expect(() => releaseAssetName(p, a)).toThrow(/unsupported build target/);
  });
});

describe("optionalReleaseAssetName", () => {
  it("returns the name for a target and null otherwise", () => {
    expect(optionalReleaseAssetName("linux", "x64")).toBe("knowhow-axi-linux-x64");
    expect(optionalReleaseAssetName("win32", "x64")).toBeNull();
  });
});
