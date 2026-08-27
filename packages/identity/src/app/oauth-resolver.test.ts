// Unit majority for OAuthResolver (docs/plans/plan-oidc-machine-
// credentials.md Phase 1 "Tests"): OAuthResolver.resolve() against faked
// OAuthTokenVerifier/OAuthClientStore/TenantResolver ports (rule-testing
// rule 4) — this subset proves OAuthResolver's OWN branching logic; real
// cryptographic correctness (decodeUnverified/verify's actual claim
// matching) is proven separately in
// adapters/http/jwks-oauth-token-verifier.test.ts against real jose.

import { describe, expect, it, vi } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { Credential } from "../domain/credential.js";
import type { OAuthClientRecord } from "../domain/oauth-client.js";
import type { OAuthClientStore } from "../domain/oauth-client-store.js";
import type { OAuthTokenVerifier, VerifiedOAuthToken } from "../domain/oauth-token-verifier.js";
import type { Counter } from "./metrics-counter.js";
import { OAuthResolver } from "./oauth-resolver.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const ISSUER = "https://idp.example.com";
const CLIENT_ID = "client-abc";

function activeRecord(overrides: Partial<OAuthClientRecord> = {}): OAuthClientRecord {
  return {
    id: "record-1",
    tenantId: TENANT_ID,
    issuer: ISSUER,
    clientId: CLIENT_ID,
    accessLevel: "internal",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function fakeStore(
  record: OAuthClientRecord | null,
  opts: { recordVerificationFailure?: (id: string, tenantId: string, error: string) => Promise<void> } = {},
): OAuthClientStore & { findCalls: Array<{ issuer: string; clientId: string }> } {
  const findCalls: Array<{ issuer: string; clientId: string }> = [];
  return {
    findCalls,
    findByIssuerAndClientId: async (issuer, clientId) => {
      findCalls.push({ issuer, clientId });
      return record;
    },
    recordVerificationFailure: opts.recordVerificationFailure ?? (async () => undefined),
  };
}

function fakeVerifier(
  decoded: { iss: string; clientId: string } | null,
  verified: VerifiedOAuthToken | null,
): OAuthTokenVerifier & { verifyCalls: number } {
  const calls = { verifyCalls: 0 };
  return {
    get verifyCalls() {
      return calls.verifyCalls;
    },
    decodeUnverified: () => decoded,
    verify: async () => {
      calls.verifyCalls += 1;
      return verified;
    },
  };
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

function fakeCounter(): Counter & { calls: Array<{ value: number; attributes?: Record<string, string> }> } {
  const calls: Array<{ value: number; attributes?: Record<string, string> }> = [];
  return {
    calls,
    add: (value, attributes) => {
      calls.push({ value, attributes });
    },
  };
}

const OAUTH_CREDENTIAL: Credential = { kind: "oauth", token: "header.payload.signature" };

describe("OAuthResolver.resolve", () => {
  it("resolves a valid token against a usable tenant to a Principal carrying the registered accessLevel and the verified subject", async () => {
    const store = fakeStore(activeRecord({ accessLevel: "confidential" }));
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, { subject: "svc-a" });
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "confidential", subject: "svc-a" },
    });
  });

  it("reports unauthenticated for an expired token (verify returns null)", async () => {
    const store = fakeStore(activeRecord());
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, null);
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated when the token's real (verified) iss does not match the registered issuer (verify returns null)", async () => {
    // Modeled at this fake-port tier as: the store lookup by the UNVERIFIED
    // iss succeeds (a registration happens to exist for that lookup key),
    // but signature verification against the REGISTERED issuer's JWKS fails
    // — real cryptographic iss-mismatch rejection is proven against real
    // jose in jwks-oauth-token-verifier.test.ts/.integration.test.ts.
    const store = fakeStore(activeRecord());
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, null);
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated when the token's aud/azp does not match the registered clientId (verify returns null)", async () => {
    const store = fakeStore(activeRecord());
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, null);
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated for an unregistered (issuer, client_id) pair, and NEVER attempts a JWKS fetch (verify is not called) — Decision 5 ordering", async () => {
    const store = fakeStore(null);
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, { subject: "should-not-be-reached" });
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(verifier.verifyCalls).toBe(0);
  });

  it("reports unauthenticated for a revoked registration, and NEVER attempts a JWKS fetch (verify is not called)", async () => {
    const store = fakeStore(activeRecord({ status: "revoked" }));
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, { subject: "should-not-be-reached" });
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(verifier.verifyCalls).toBe(0);
  });

  it("reports tenant_unusable when a token verifies successfully but TenantResolver reports the tenant not usable", async () => {
    const store = fakeStore(activeRecord());
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, { subject: "svc-a" });
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: false, reason: "suspended" }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "tenant_unusable" });
  });

  it("reports unauthenticated (wiring-bug guard) for a credential of a kind this resolver does not handle, and logs+counts it", async () => {
    const store = fakeStore(activeRecord());
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, { subject: "svc-a" });
    const counter = fakeCounter();
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), counter);

    await expect(resolver.resolve({ kind: "api_key", token: "some-api-key" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
    expect(store.findCalls).toHaveLength(0);
    expect(counter.calls).toEqual([{ value: 1, attributes: { reason: "wrong_credential_kind" } }]);
  });

  it("reports unauthenticated for an alg:none/unsigned token (verify returns null)", async () => {
    const store = fakeStore(activeRecord());
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, null);
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated and logs+counts reason malformed_token when decodeUnverified cannot extract a lookup key", async () => {
    const store = fakeStore(activeRecord());
    const verifier = fakeVerifier(null, { subject: "should-not-be-reached" });
    const counter = fakeCounter();
    const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), counter);

    await expect(resolver.resolve(OAUTH_CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(store.findCalls).toHaveLength(0);
    expect(counter.calls).toEqual([{ value: 1, attributes: { reason: "malformed_token" } }]);
  });

  it("never throws out of resolve(), and never alters the returned outcome, when the fire-and-forget recordVerificationFailure write itself rejects", async () => {
    const rejectingRecordVerificationFailure = vi.fn(async () => {
      throw new Error("db unavailable");
    });
    const store = fakeStore(activeRecord(), { recordVerificationFailure: rejectingRecordVerificationFailure });
    const verifier = fakeVerifier({ iss: ISSUER, clientId: CLIENT_ID }, null);
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      const resolver = new OAuthResolver(store, verifier, fakeTenantResolver({ ok: true, dbTarget: null }), fakeCounter());

      const result = await resolver.resolve(OAUTH_CREDENTIAL);
      expect(result).toEqual({ ok: false, reason: "unauthenticated" });

      // Deterministically wait for the fire-and-forget write to settle
      // (rule-testing rule 6 — no sleep-based waits) instead of a fixed
      // `setTimeout(resolve, 0)`: resolve() calls recordVerificationFailure
      // without awaiting it, so the mock's own returned promise is already
      // in flight — awaiting it here (registered after resolve()'s own
      // `.catch()`, so it settles strictly after that handler runs) proves
      // the fire-and-forget write actually settled, not just that a fixed
      // number of microtask turns elapsed.
      await rejectingRecordVerificationFailure.mock.results[0]?.value.catch(() => undefined);
      expect(rejectingRecordVerificationFailure).toHaveBeenCalledWith("record-1", TENANT_ID, "verification_failed");
      expect(consoleWarnSpy).toHaveBeenCalled();
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });
});
