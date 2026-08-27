import { describe, expect, it } from "vitest";

import { hashOpaqueToken } from "./hash-token.js";

describe("hashOpaqueToken", () => {
  it("is deterministic for the same token", () => {
    expect(hashOpaqueToken("my-opaque-token")).toEqual(hashOpaqueToken("my-opaque-token"));
  });

  it("produces different hashes for different tokens", () => {
    expect(hashOpaqueToken("token-a").equals(hashOpaqueToken("token-b"))).toBe(false);
  });

  it("produces a 32-byte (SHA-256) digest", () => {
    expect(hashOpaqueToken("any-token").length).toBe(32);
  });

  it("never returns the plaintext token itself", () => {
    const token = "plaintext-token";
    expect(hashOpaqueToken(token).toString("utf8")).not.toBe(token);
  });
});
