// Unit majority for identity/'s webhook-token amendment
// (plan-deliver-webhook-connector.md "Phase 1a"; spec-webhook-connector.md
// "Auth" — decision 1; "Testing plan" scenario 5): WebhookTokenResolver.
// resolve() against a faked WebhookTokenStore and a faked TenantResolver —
// both port boundaries (rule-testing rule 4) — never a real Postgres
// connection. Mirrors api-key-resolver.test.ts's fake-based structure
// exactly.

import { describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";

import type { Credential } from "../domain/credential.js";
import type { WebhookTokenRecord, WebhookTokenStore } from "../domain/webhook-token-store.js";
import { WebhookTokenResolver } from "./webhook-token-resolver.js";

const TENANT_ID = "11111111-1111-1111-1111-111111111111";
const CONTAINER_ID = "22222222-2222-2222-2222-222222222222";

function fakeStore(record: WebhookTokenRecord | null): WebhookTokenStore {
  return {
    findByTokenHash: async () => record,
  };
}

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return {
    resolve: async () => resolution,
  };
}

describe("WebhookTokenResolver.resolve", () => {
  it("reports unauthenticated on a key_hash miss", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore(null),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({ kind: "webhook_token", token: "unknown-token" }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("reports unauthenticated for a revoked token", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore({
        tenantId: TENANT_ID,
        containerId: CONTAINER_ID,
        status: "revoked",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({ kind: "webhook_token", token: "revoked-token" }),
    ).resolves.toEqual({
      ok: false,
      reason: "unauthenticated",
    });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant suspended", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore({
        tenantId: TENANT_ID,
        containerId: CONTAINER_ID,
        status: "active",
      }),
      fakeTenantResolver({ ok: false, reason: "suspended" }),
    );

    await expect(
      resolver.resolve({ kind: "webhook_token", token: "valid-token" }),
    ).resolves.toEqual({
      ok: false,
      reason: "tenant_unusable",
    });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant offboarding", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore({
        tenantId: TENANT_ID,
        containerId: CONTAINER_ID,
        status: "active",
      }),
      fakeTenantResolver({ ok: false, reason: "offboarding" }),
    );

    await expect(
      resolver.resolve({ kind: "webhook_token", token: "valid-token" }),
    ).resolves.toEqual({
      ok: false,
      reason: "tenant_unusable",
    });
  });

  it("reports tenant_unusable when TenantResolver reports the tenant not_found", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore({
        tenantId: TENANT_ID,
        containerId: CONTAINER_ID,
        status: "active",
      }),
      fakeTenantResolver({ ok: false, reason: "not_found" }),
    );

    await expect(
      resolver.resolve({ kind: "webhook_token", token: "valid-token" }),
    ).resolves.toEqual({
      ok: false,
      reason: "tenant_unusable",
    });
  });

  it("resolves an active token against a usable tenant to a Principal with the fixed 'public' floor", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore({
        tenantId: TENANT_ID,
        containerId: CONTAINER_ID,
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: "acme-dedicated" }),
    );

    await expect(
      resolver.resolve({ kind: "webhook_token", token: "valid-token" }),
    ).resolves.toEqual({
      ok: true,
      principal: {
        tenantId: TENANT_ID,
        accessLevel: "public",
        subject: `webhook:${CONTAINER_ID}`,
      },
    });
  });

  it("reports unauthenticated for a credential of a kind this resolver does not handle", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore({
        tenantId: TENANT_ID,
        containerId: CONTAINER_ID,
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    await expect(
      resolver.resolve({ kind: "api_key", token: "some-api-key" }),
    ).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("never echoes a caller-supplied tenantId/containerId smuggled onto the credential (principle 4)", async () => {
    const resolver = new WebhookTokenResolver(
      fakeStore({
        tenantId: TENANT_ID,
        containerId: CONTAINER_ID,
        status: "active",
      }),
      fakeTenantResolver({ ok: true, dbTarget: null }),
    );

    // Simulates an attacker/malformed-client-controlled payload that has
    // slipped extra fields onto the credential past the type system —
    // `resolve` must only ever read `kind`/`token` off it and must never let
    // these extra fields reach the returned Principal.
    const smuggledCredential = {
      kind: "webhook_token",
      token: "valid-token",
      tenantId: "33333333-3333-3333-3333-333333333333",
      containerId: "44444444-4444-4444-4444-444444444444",
    } as unknown as Credential;

    await expect(resolver.resolve(smuggledCredential)).resolves.toEqual({
      ok: true,
      principal: {
        tenantId: TENANT_ID,
        accessLevel: "public",
        subject: `webhook:${CONTAINER_ID}`,
      },
    });
  });
});
