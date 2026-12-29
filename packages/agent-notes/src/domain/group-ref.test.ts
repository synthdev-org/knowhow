import { describe, expect, it } from "vitest";

import { resolveGroupRef } from "./group-ref.js";

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const own = [{ id: G1, name: "Platform-Infra" }, { id: G2, name: "Billing" }];

describe("resolveGroupRef", () => {
  it("matches an id exactly, case-insensitively on the hex, only among the caller's own groups", () => {
    expect(resolveGroupRef(own, G1)).toBe(G1);
    expect(resolveGroupRef(own, G1.toUpperCase())).toBe(G1);
    expect(resolveGroupRef(own, "33333333-3333-4333-8333-333333333333")).toBeNull();
  });
  it("matches a name case-insensitively and trims it", () => {
    expect(resolveGroupRef(own, "  platform-infra ")).toBe(G1);
    expect(resolveGroupRef(own, "BILLING")).toBe(G2);
  });
  it("answers null for empty, unknown and ambiguous references alike (no existence oracle)", () => {
    expect(resolveGroupRef(own, "")).toBeNull();
    expect(resolveGroupRef(own, "   ")).toBeNull();
    expect(resolveGroupRef(own, "nope")).toBeNull();
    expect(resolveGroupRef([{ id: G1, name: "dup" }, { id: G2, name: "DUP" }], "dup")).toBeNull();
  });
  it("never resolves a name that merely looks like another group's id", () => {
    expect(resolveGroupRef([{ id: G1, name: G2 }], G2)).toBeNull();
  });
});
