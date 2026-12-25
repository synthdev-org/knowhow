import { describe, expect, it, vi } from "vitest";

import { ResolveLoginMethod } from "./resolve-login-method.js";

const INPUT = { email: "a@acme.test", redirectUri: "https://x/api/accounts/sso/callback" };

describe("ResolveLoginMethod", () => {
  it("answers password when no SSO port is wired", async () => {
    await expect(new ResolveLoginMethod().execute(INPUT)).resolves.toEqual({ method: "password" });
  });

  it("returns the port's answer, binding included, unchanged", async () => {
    const answer = { method: "sso" as const, startUrl: "https://idp/authorize", passwordAllowed: false, browserBinding: { stateHash: "ab", secret: "s" } };
    const resolveLoginMethod = vi.fn(async () => answer);

    const result = await new ResolveLoginMethod({ sso: { resolveLoginMethod } }).execute(INPUT);

    expect(result).toBe(answer);
    expect(resolveLoginMethod).toHaveBeenCalledWith(INPUT);
  });
});
