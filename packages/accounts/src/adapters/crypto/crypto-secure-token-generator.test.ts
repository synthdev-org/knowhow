import { describe, expect, it } from "vitest";

import { CryptoSecureTokenGenerator } from "./crypto-secure-token-generator.js";

const BASE64URL_SAFE = /^[A-Za-z0-9_-]+$/;

describe("CryptoSecureTokenGenerator", () => {
  it("never returns the same value across many calls (entropy shape)", () => {
    const generator = new CryptoSecureTokenGenerator();
    const tokens = new Set(Array.from({ length: 1000 }, () => generator.next()));

    expect(tokens.size).toBe(1000);
  });

  it("returns only base64url-safe characters", () => {
    const generator = new CryptoSecureTokenGenerator();

    for (let i = 0; i < 50; i++) {
      expect(generator.next()).toMatch(BASE64URL_SAFE);
    }
  });
});
