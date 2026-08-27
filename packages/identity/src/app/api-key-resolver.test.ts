// Unit majority for identity/ (docs/plans/plan-phase-1.md "6. identity/"
// Tests): ApiKeyResolver.resolve() against a faked ApiKeyStore and a faked
// TenantResolver — both port boundaries (rule-testing rule 4) — never a real
// Postgres connection. Covers every reachable `Resolved` outcome through the
// API-key path plus a dedicated property test for spec-identity.md
// principle 4 (a caller-supplied tenant_id/access_level is never echoed).

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { ApiKeyRecord, ApiKeyStore } from "../domain/api-key-store.js";
import type { Credential } from "../domain/credential.js";
import { ApiKeyResolver } from "./api-key-resolver.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";

function fakeStore(record: ApiKeyRecord | null): ApiKeyStore {
  return {
    findByTokenHash: async () => record,
  };
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return {
    resolve: async () => resolution,
  };
}

describe("ApiKeyResolver.resolve", () => {
  it("reports unauthenticated on a key_hash miss", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore(null),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({ kind: "api_key", token: "unknown-token" }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated for a revoked key", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore({
        tenantId: TENANT_ID,
        accessLevel: "internal",
        subject: "svc-a",
        status: "revoked",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(resolver.resolve({ kind: "api_key", token: "revoked-token" })).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant suspended", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore({
        tenantId: TENANT_ID,
        accessLevel: "internal",
        subject: "svc-a",
        status: "active",
      }),
      fakeTenantResolver({ ok: false, reason: "suspended" }),
    );

    await expect(resolver.resolve({ kind: "api_key", token: "valid-token" })).resolves.toEqual({
      ok: false,
      reason: "tenant_unusable",
    });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant offboarding", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore({
        tenantId: TENANT_ID,
        accessLevel: "internal",
        subject: "svc-a",
        status: "active",
      }),
      fakeTenantResolver({ ok: false, reason: "offboarding" }),
    );

    await expect(resolver.resolve({ kind: "api_key", token: "valid-token" })).resolves.toEqual({
      ok: false,
      reason: "tenant_unusable",
    });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant not_found", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore({
        tenantId: TENANT_ID,
        accessLevel: "internal",
        subject: "svc-a",
        status: "active",
      }),
      fakeTenantResolver({ ok: false, reason: "not_found" }),
    );

    await expect(resolver.resolve({ kind: "api_key", token: "valid-token" })).resolves.toEqual({
      ok: false,
      reason: "tenant_unusable",
    });
  });

  it("resolves an active key against a usable tenant to a Principal carrying the stored access level", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore({
        tenantId: TENANT_ID,
        accessLevel: "confidential",
        subject: "svc-a",
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: "acme-dedicated" }),
    );

    await expect(resolver.resolve({ kind: "api_key", token: "valid-token" })).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "confidential", subject: "svc-a" },
    });
  });

  it("reports unauthenticated for a credential of a kind this resolver does not handle", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore({
        tenantId: TENANT_ID,
        accessLevel: "internal",
        subject: "svc-a",
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({
        kind: "wiki_request",
        ingressKey: "acme",
        fixedAccessLevel: "public",
      }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("never echoes a caller-supplied tenantId/accessLevel smuggled onto the credential (principle 4)", async () => {
    const resolver = new ApiKeyResolver(
      fakeStore({
        tenantId: TENANT_ID,
        accessLevel: "internal",
        subject: "svc-a",
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    // Simulates an attacker/malformed-client-controlled payload that has
    // slipped extra fields onto the credential past the type system (e.g.
    // parsed straight from an untrusted request body) — `resolve` must only
    // ever read `kind`/`token` off it and must never let these extra fields
    // reach the returned Principal.
    const smuggledCredential = {
      kind: "api_key",
      token: "valid-token",
      tenantId: "22222222-2222-2222-2222-222222222222",
      accessLevel: "confidential",
    } as unknown as Credential;

    await expect(resolver.resolve(smuggledCredential)).resolves.toEqual({
      ok: true,
      principal: { tenantId: TENANT_ID, accessLevel: "internal", subject: "svc-a" },
    });
  });
});
