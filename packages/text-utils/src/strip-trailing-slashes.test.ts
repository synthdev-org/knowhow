import { describe, expect, it } from "vitest";

import { stripTrailingSlashes } from "./strip-trailing-slashes.js";

describe("stripTrailingSlashes", () => {
  it("removes a single trailing slash", () => {
    expect(stripTrailingSlashes("/foo/bar/")).toBe("/foo/bar");
  });

  it("removes multiple consecutive trailing slashes", () => {
    expect(stripTrailingSlashes("/foo/bar///")).toBe("/foo/bar");
  });

  it("leaves a string with no trailing slash unchanged", () => {
    expect(stripTrailingSlashes("/foo/bar")).toBe("/foo/bar");
  });

  it("returns an empty string when the input is all slashes", () => {
    expect(stripTrailingSlashes("///")).toBe("");
  });

  it("returns an empty string unchanged", () => {
    expect(stripTrailingSlashes("")).toBe("");
  });

  it("does not touch interior slashes", () => {
    expect(stripTrailingSlashes("/a/b/c/")).toBe("/a/b/c");
  });
});
