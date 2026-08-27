// Unit test for the property spec-licensing.md's Testing implications names
// explicitly: "SelfHostedTokenSource ignores its tenantId argument"
// (rule-testing rule 4 — fakes only `getCachedRawEntitlement`, the one
// method SelfHostedTokenSource actually depends on).

import { describe, expect, it } from "vitest";

import type { RawEntitlement } from "../domain/raw-entitlement.js";
import { SelfHostedTokenSource } from "./self-hosted-token-source.js";

describe("SelfHostedTokenSource.resolve", () => {
  it("ignores its tenantId argument and always returns the cached raw entitlement", async () => {
    const fixedRaw: RawEntitlement = { notValidSince: new Date("2026-01-01T00:00:00Z"), notValidReason: "expired" };
    const source = new SelfHostedTokenSource({ getCachedRawEntitlement: () => fixedRaw });

    const [a, b, c] = await Promise.all([source.resolve("tenant-a"), source.resolve("tenant-b"), source.resolve("")]);

    expect(a).toBe(fixedRaw);
    expect(b).toBe(fixedRaw);
    expect(c).toBe(fixedRaw);
  });
});
