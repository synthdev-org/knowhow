import { describe, expect, it } from "vitest";

import { McpAuthError, resolvePrincipal } from "./auth-error.js";

describe("resolvePrincipal", () => {
  it("returns the resolved principal on success", async () => {
    const principal = { tenantId: "t1", accessLevel: "public" as const, subject: "key-1" };
    const fakeResolver = { resolve: async () => ({ ok: true as const, principal }) };

    const result = await resolvePrincipal(fakeResolver, { kind: "api_key", token: "tok" });

    expect(result).toBe(principal);
  });

  it("throws McpAuthError('unauthenticated') and never returns a principal on an unknown credential", async () => {
    const fakeResolver = { resolve: async () => ({ ok: false as const, reason: "unauthenticated" as const }) };

    await expect(resolvePrincipal(fakeResolver, { kind: "api_key", token: "bad" })).rejects.toThrow(McpAuthError);
    await expect(resolvePrincipal(fakeResolver, { kind: "api_key", token: "bad" })).rejects.toMatchObject({
      reason: "unauthenticated",
      httpStatus: 401,
    });
  });

  it("throws McpAuthError('tenant_unusable') mapping to a 403-equivalent", async () => {
    const fakeResolver = { resolve: async () => ({ ok: false as const, reason: "tenant_unusable" as const }) };

    await expect(resolvePrincipal(fakeResolver, { kind: "api_key", token: "tok" })).rejects.toMatchObject({
      reason: "tenant_unusable",
      httpStatus: 403,
    });
  });
});
