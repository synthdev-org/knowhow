// Unit test for StartOidcLogin (rule-testing rule 4, with one deliberate
// exception per plan-sso-delivery.md Phase 4 Tests: PKCE `code_verifier`/
// `state` generation is exercised against the REAL `CryptoSecureTokenGenerator`,
// not a faked port — R8's own acceptance criterion ("generated state and
// code_verifier values meet their stated length/entropy bounds") is a claim
// about the real generation code now that it lives here, not about a fake's
// behavior). Everything else (OidcClient, OidcLoginAttemptRepository, Clock)
// stays faked.

import { describe, expect, it, vi } from "vitest";

import { CryptoSecureTokenGenerator } from "../adapters/crypto/crypto-secure-token-generator.js";
import type { Clock } from "../domain/clock.js";
import { OidcDiscoveryError } from "../domain/errors.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { AuthorizeUrlInput, OidcClient } from "../domain/oidc-client.js";
import type { NewOidcLoginAttempt } from "../domain/oidc-login-attempt.js";
import type { OidcLoginAttemptRepository } from "../domain/oidc-login-attempt-repository.js";
import { StartOidcLogin } from "./start-oidc-login.js";

const NOW = new Date("2026-08-10T00:00:00.000Z");
const REDIRECT_URI = "https://knowhow.example.com/api/accounts/sso/callback";

function fixedClock(): Clock {
  return { now: () => NOW };
}

const DOCUMENT = {
  issuer: "https://idp.example.com",
  authorizationEndpoint: "https://login.idp.example.com/o/auth",
  tokenEndpoint: "https://idp.example.com/token",
  jwksUri: "https://idp.example.com/jwks",
};

function fakeOidcClient(): Pick<OidcClient, "discover" | "buildAuthorizeUrl"> & { calls: AuthorizeUrlInput[] } {
  const calls: AuthorizeUrlInput[] = [];
  return {
    calls,
    discover: vi.fn(async () => ({ ok: true as const, document: DOCUMENT })),
    buildAuthorizeUrl: vi.fn((input: AuthorizeUrlInput) => {
      calls.push(input);
      return `https://idp.example.com/authorize?state=${input.state}`;
    }),
  };
}

function fakeLoginAttemptRepository(): Pick<OidcLoginAttemptRepository, "insert"> & { calls: NewOidcLoginAttempt[] } {
  const calls: NewOidcLoginAttempt[] = [];
  return {
    calls,
    insert: vi.fn(async (input: NewOidcLoginAttempt) => {
      calls.push(input);
      return { id: "attempt-1", tenantId: input.tenantId, stateHash: input.stateHash.toString("hex"), pkceVerifier: input.pkceVerifier, expiresAt: input.expiresAt, nonce: input.nonce, browserBindingHash: input.browserBindingHash.toString("hex"), consumedAt: null, createdAt: NOW.toISOString() };
    }),
  };
}

const UNRESERVED_URL_SAFE = /^[A-Za-z0-9_-]+$/;

function buildUseCase() {
  const oidcClient = fakeOidcClient();
  const oidcLoginAttemptRepository = fakeLoginAttemptRepository();
  const useCase = new StartOidcLogin({
    oidcClient,
    oidcLoginAttemptRepository,
    secureTokenGenerator: new CryptoSecureTokenGenerator(),
    clock: fixedClock(),
    loginAttemptTtlMs: 600_000,
    redirectUri: REDIRECT_URI,
  });
  return { useCase, oidcClient, oidcLoginAttemptRepository };
}

describe("StartOidcLogin.execute", () => {
  it("R8: two consecutive calls produce different state and pkceChallenge values", async () => {
    const { useCase, oidcClient } = buildUseCase();

    await useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" });
    await useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" });

    expect(oidcClient.calls).toHaveLength(2);
    expect(oidcClient.calls[0]?.state).not.toBe(oidcClient.calls[1]?.state);
    expect(oidcClient.calls[0]?.pkceChallenge).not.toBe(oidcClient.calls[1]?.pkceChallenge);
  });

  it("R8: the generated state meets RFC 7636-adjacent length/entropy bounds — url-safe charset, >=32 chars (>=128 bits, base64url)", async () => {
    const { useCase, oidcClient } = buildUseCase();

    await useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" });

    const state = oidcClient.calls[0]!.state;
    expect(state.length).toBeGreaterThanOrEqual(32);
    expect(state).toMatch(UNRESERVED_URL_SAFE);
  });

  it("R8: buildAuthorizeUrl receives the discovered authorization endpoint, clientId/redirectUri, plus the generated state/pkceChallenge", async () => {
    const { useCase, oidcClient } = buildUseCase();

    const result = await useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" });

    expect(oidcClient.calls[0]).toMatchObject({
      authorizationEndpoint: DOCUMENT.authorizationEndpoint,
      clientId: "client-abc",
      redirectUri: REDIRECT_URI,
    });
    expect(result.startUrl).toContain(oidcClient.calls[0]!.state);
  });

  it("R8: persists the verifier/state pair — hashed state, plaintext verifier, TTL-derived expiresAt", async () => {
    const { useCase, oidcClient, oidcLoginAttemptRepository } = buildUseCase();

    await useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" });

    expect(oidcLoginAttemptRepository.calls).toHaveLength(1);
    const persisted = oidcLoginAttemptRepository.calls[0]!;
    expect(persisted.tenantId).toBe("tenant-1");
    expect(persisted.expiresAt).toBe(new Date(NOW.getTime() + 600_000).toISOString());
    // The stored state_hash must NOT be the raw state (it's hashed at rest,
    // same pattern as session/password-reset tokens).
    expect(persisted.stateHash.toString("hex")).not.toBe(oidcClient.calls[0]!.state);
    // pkce_verifier IS stored in plaintext (must be replayed to the token endpoint later).
    expect(typeof persisted.pkceVerifier).toBe("string");
    expect(persisted.pkceVerifier.length).toBeGreaterThanOrEqual(32);
  });

  it("D5/D6: sends the persisted nonce to the IdP and returns the binding secret, storing only its hash", async () => {
    const { useCase, oidcClient, oidcLoginAttemptRepository } = buildUseCase();

    const result = await useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" });

    const persisted = oidcLoginAttemptRepository.calls[0]!;
    expect(oidcClient.calls[0]!.nonce).toBe(persisted.nonce);
    expect(persisted.browserBindingHash).toEqual(hashOpaqueToken(result.browserBinding.secret));
    expect(result.browserBinding.stateHash).toBe(persisted.stateHash.toString("hex"));
    expect(result.startUrl).not.toContain(result.browserBinding.secret);
  });

  it("P10: a failed discovery throws OidcDiscoveryError and persists no attempt", async () => {
    const { useCase, oidcClient, oidcLoginAttemptRepository } = buildUseCase();
    vi.mocked(oidcClient.discover).mockResolvedValueOnce({ ok: false, reason: "unreachable" });

    await expect(useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" })).rejects.toBeInstanceOf(OidcDiscoveryError);
    expect(oidcLoginAttemptRepository.calls).toEqual([]);
  });

  it("S256: the pkceChallenge is the base64url-SHA256 of the persisted plaintext pkce_verifier", async () => {
    const { useCase, oidcClient, oidcLoginAttemptRepository } = buildUseCase();
    const { createHash } = await import("node:crypto");

    await useCase.execute({ tenantId: "tenant-1", issuer: "https://idp.example.com", clientId: "client-abc" });

    const verifier = oidcLoginAttemptRepository.calls[0]!.pkceVerifier;
    const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
    expect(oidcClient.calls[0]!.pkceChallenge).toBe(expectedChallenge);
  });
});
