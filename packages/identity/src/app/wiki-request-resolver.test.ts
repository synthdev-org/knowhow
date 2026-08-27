// Unit majority for identity/'s WikiRequestResolver (docs/plans/plan-phase-6.md
// "YOUR SLICE" tests list): resolve() against a faked WikiIngressStore and a
// faked TenantResolver — both port boundaries (rule-testing rule 4) — never a
// real Postgres connection. Covers every reachable `Resolved` outcome through
// the wiki-request path (no match, revoked, wrong/missing shared secret,
// correct shared secret, the ungated null-secretHash case, each
// tenant_unusable sub-reason, full success) plus a dedicated property test
// that the returned Principal's accessLevel is ALWAYS exactly what the
// Credential supplied, never anything this resolver itself decided or looked
// up (spec-identity.md decision 5). Mirrors api-key-resolver.test.ts.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { AccessLevel } from "../domain/principal.js";
import { hashWikiSharedSecret } from "../domain/hash-token.js";
import type { Credential } from "../domain/credential.js";
import type { WikiIngressRecord, WikiIngressStore } from "../domain/wiki-ingress-store.js";
import { WikiRequestResolver } from "./wiki-request-resolver.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const INGRESS_KEY = "acme";

function fakeStore(record: WikiIngressRecord | null): WikiIngressStore {
  return {
    findByIngressKey: async () => record,
  };
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return {
    resolve: async () => resolution,
  };
}

describe("WikiRequestResolver.resolve", () => {
  it("reports unauthenticated on an ingressKey miss", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore(null),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({ kind: "wiki_request", ingressKey: "unknown", fixedAccessLevel: "public" }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated for a revoked ingress", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "revoked" }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        fixedAccessLevel: "internal",
      }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated for a missing shared secret when the ingress is gated", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({
        tenantId: TENANT_ID,
        secretHash: hashWikiSharedSecret("correct-secret"),
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        fixedAccessLevel: "internal",
      }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated for a wrong shared secret when the ingress is gated", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({
        tenantId: TENANT_ID,
        secretHash: hashWikiSharedSecret("correct-secret"),
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        sharedSecret: "wrong-secret",
        fixedAccessLevel: "internal",
      }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("succeeds with the correct shared secret when the ingress is gated", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({
        tenantId: TENANT_ID,
        secretHash: hashWikiSharedSecret("correct-secret"),
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        sharedSecret: "correct-secret",
        fixedAccessLevel: "internal",
      }),
    ).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "internal", subject: `wiki:${INGRESS_KEY}` },
    });
  });

  it("succeeds with no shared secret when the ingress is ungated (null secretHash)", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        fixedAccessLevel: "public",
      }),
    ).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "public", subject: `wiki:${INGRESS_KEY}` },
    });
  });

  it("succeeds when a sharedSecret is supplied anyway against an ungated ingress", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        sharedSecret: "irrelevant-here",
        fixedAccessLevel: "public",
      }),
    ).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "public", subject: `wiki:${INGRESS_KEY}` },
    });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant suspended", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
      fakeTenantResolver({ ok: false, reason: "suspended" }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        fixedAccessLevel: "internal",
      }),
    ).resolves.toEqual({ ok: false, reason: "tenant_unusable" });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant offboarding", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
      fakeTenantResolver({ ok: false, reason: "offboarding" }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        fixedAccessLevel: "internal",
      }),
    ).resolves.toEqual({ ok: false, reason: "tenant_unusable" });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant not_found", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
      fakeTenantResolver({ ok: false, reason: "not_found" }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        fixedAccessLevel: "internal",
      }),
    ).resolves.toEqual({ ok: false, reason: "tenant_unusable" });
  });

  it("reports unauthenticated for a credential of a kind this resolver does not handle", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({ kind: "api_key", token: "irrelevant" }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  const ACCESS_LEVELS: AccessLevel[] = ["public", "internal", "restricted", "confidential"];

  it.each(ACCESS_LEVELS)(
    "property: a successful resolve always stamps exactly the Credential-supplied fixedAccessLevel (%s), never a value this resolver decided or looked up",
    async (fixedAccessLevel) => {
      const resolver = new WikiRequestResolver(
        fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
        fakeTenantResolver({ ok: true, dbTarget: "acme-dedicated" }),
      );

      const result = await resolver.resolve({
        kind: "wiki_request",
        ingressKey: INGRESS_KEY,
        fixedAccessLevel,
      });

      expect(result).toEqual({
        ok: true,
        principal: { tenantId: TENANT_ID, accessLevel: fixedAccessLevel, subject: `wiki:${INGRESS_KEY}` },
      });
    },
  );

  it("never echoes a caller-supplied tenantId smuggled onto the credential (principle 4)", async () => {
    const resolver = new WikiRequestResolver(
      fakeStore({ tenantId: TENANT_ID, secretHash: null, status: "active" }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    // Simulates a malformed/untrusted-client-controlled payload that has
    // slipped an extra tenantId field onto the credential past the type
    // system — resolve() must only ever read the declared Credential fields
    // and must never let a smuggled tenantId reach the returned Principal;
    // the tenantId always comes from the resolved WikiIngressStore record.
    const smuggledCredential = {
      kind: "wiki_request",
      ingressKey: INGRESS_KEY,
      fixedAccessLevel: "internal",
      tenantId: "99999999-9999-9999-9999-999999999999",
    } as unknown as Credential;

    await expect(resolver.resolve(smuggledCredential)).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "internal", subject: `wiki:${INGRESS_KEY}` },
    });
  });
});
