// Unit majority for DispatchingIdentityResolver
// (docs/plans/plan-oidc-machine-credentials.md Phase 2 "Tests"):
// DispatchingIdentityResolver.resolve() with both resolvers faked at the
// IdentityResolver port (rule-testing rule 4) — proves pass-through is exact
// and unmodified for both credential kinds, which IS the backward-
// compatibility proof the PRD's Rollout NFR promises.

import { describe, expect, it } from "vitest";

import type { Credential } from "../domain/credential.js";
import type { IdentityResolver, Resolved } from "../domain/identity-resolver.js";
import { DispatchingIdentityResolver } from "./dispatching-identity-resolver.js";

function fakeResolver(result: Resolved): IdentityResolver & { calls: Credential[] } {
  const calls: Credential[] = [];
  return {
    calls,
    resolve: async (credential) => {
      calls.push(credential);
      return result;
    },
  };
}

describe("DispatchingIdentityResolver.resolve", () => {
  it("passes an api_key credential through to the registered api_key resolver unchanged, verbatim result", async () => {
    const principal = { tenantId: "t1", accessLevel: "internal" as const, subject: "key-1" };
    const apiKeyResolver = fakeResolver({ ok: true, principal });
    const oauthResolver = fakeResolver({ ok: false, reason: "unauthenticated" });
    const dispatcher = new DispatchingIdentityResolver({ api_key: apiKeyResolver, oauth: oauthResolver });

    const credential: Credential = { kind: "api_key", token: "tok-123" };
    await expect(dispatcher.resolve(credential)).resolves.toEqual({ ok: true, principal });

    expect(apiKeyResolver.calls).toEqual([credential]);
    expect(oauthResolver.calls).toHaveLength(0);
  });

  it("passes an oauth credential through to the registered oauth resolver unchanged, verbatim result", async () => {
    const principal = { tenantId: "t2", accessLevel: "confidential" as const, subject: "svc-a" };
    const apiKeyResolver = fakeResolver({ ok: false, reason: "unauthenticated" });
    const oauthResolver = fakeResolver({ ok: true, principal });
    const dispatcher = new DispatchingIdentityResolver({ api_key: apiKeyResolver, oauth: oauthResolver });

    const credential: Credential = { kind: "oauth", token: "header.payload.signature" };
    await expect(dispatcher.resolve(credential)).resolves.toEqual({ ok: true, principal });

    expect(oauthResolver.calls).toEqual([credential]);
    expect(apiKeyResolver.calls).toHaveLength(0);
  });

  it("passes through a failing (tenant_unusable) result unmodified rather than mapping it to a different reason", async () => {
    const apiKeyResolver = fakeResolver({ ok: false, reason: "tenant_unusable" });
    const dispatcher = new DispatchingIdentityResolver({ api_key: apiKeyResolver });

    const credential: Credential = { kind: "api_key", token: "tok-456" };
    await expect(dispatcher.resolve(credential)).resolves.toEqual({ ok: false, reason: "tenant_unusable" });
  });

  it("reports unauthenticated, without calling any resolver, when no resolver is registered for the credential's kind (e.g. IDENTITY_OAUTH_ENABLED=false)", async () => {
    const apiKeyResolver = fakeResolver({ ok: false, reason: "unauthenticated" });
    // Deliberately no `oauth` entry — mirrors main.ts's dispatch map when
    // identityConfig.oauthEnabled is false.
    const dispatcher = new DispatchingIdentityResolver({ api_key: apiKeyResolver });

    const credential: Credential = { kind: "oauth", token: "header.payload.signature" };
    await expect(dispatcher.resolve(credential)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(apiKeyResolver.calls).toHaveLength(0);
  });

  it("reports unauthenticated, without calling any resolver, for a wiki_request credential when nothing is registered for that kind either", async () => {
    const dispatcher = new DispatchingIdentityResolver({});

    const credential: Credential = { kind: "wiki_request", ingressKey: "key-1", fixedAccessLevel: "internal" };
    await expect(dispatcher.resolve(credential)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });
});
