import { describe, expect, it } from "vitest";

import { HashWasmPasswordHasher } from "./hash-wasm-password-hasher.js";

describe("HashWasmPasswordHasher", () => {
  it("round-trips hash-then-verify to true for the correct plaintext", async () => {
    const hasher = new HashWasmPasswordHasher();
    const hash = await hasher.hash("correct horse battery staple");

    await expect(hasher.verify("correct horse battery staple", hash)).resolves.toBe(true);
  });

  it("returns false for a wrong plaintext", async () => {
    const hasher = new HashWasmPasswordHasher();
    const hash = await hasher.hash("correct horse battery staple");

    await expect(hasher.verify("wrong password", hash)).resolves.toBe(false);
  });

  it("returns false, never throws, for a malformed stored hash", async () => {
    const hasher = new HashWasmPasswordHasher();

    await expect(hasher.verify("anything", "not-a-real-argon2-hash")).resolves.toBe(false);
  });

  it("produces different hashes for two hashes of the same plaintext (per-call random salt)", async () => {
    const hasher = new HashWasmPasswordHasher();
    const [first, second] = await Promise.all([
      hasher.hash("same plaintext"),
      hasher.hash("same plaintext"),
    ]);

    expect(first).not.toEqual(second);
  });
});
