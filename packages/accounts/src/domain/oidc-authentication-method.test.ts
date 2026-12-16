// Unit test for OidcAuthenticationMethod (rule-testing rule 4 — faked
// OidcConfigRepository/OidcClient/ClientSecretCipher/OidcIdentityRepository/
// UserRepository ports). Covers R9 (invalid_signature/idp_unavailable/
// invalid_grant each mint no session) and R10 (JIT-create-success,
// existing-identity-success, domain-mismatch — including the
// attacker@acme.com.evil.com suffix-spoofing negative case — and
// unverified-email).

import { describe, expect, it, vi } from "vitest";

import type { ClientSecretCipher } from "./client-secret-cipher.js";
import type { AuthCredential } from "./authentication-method.js";
import { EmailAlreadyInUseError } from "./errors.js";
import type { OidcClient, TokenExchangeResult, VerifiedIdToken } from "./oidc-client.js";
import type { OidcConfig } from "./oidc-config.js";
import type { OidcConfigRepository } from "./oidc-config-repository.js";
import type { OidcIdentity } from "./oidc-identity.js";
import type { JitProvisionResult, OidcIdentityRepository } from "./oidc-identity-repository.js";
import type { User } from "./user.js";
import type { UserRepository } from "./user-repository.js";
import { OidcAuthenticationMethod } from "./oidc-authentication-method.js";

const NOW = "2026-08-10T00:00:00.000Z";

const CONFIG: OidcConfig = {
  id: "oidc-1",
  tenantId: "tenant-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active",
  hasBeenUsedSuccessfully: false,
  createdAt: NOW,
  updatedAt: NOW,
};

const CREDENTIAL: Extract<AuthCredential, { kind: "oidc" }> = {
  kind: "oidc",
  tenantId: "tenant-1",
  authorizationCode: "auth-code",
  redirectUri: "https://knowhow.example.com/api/accounts/sso/callback",
  pkceVerifier: "verifier",
  nonce: "nonce-1",
};

function fakeOidcConfigRepository(
  config: OidcConfig | null = CONFIG,
  ciphertext: Buffer | null = Buffer.from("ct"),
): Pick<OidcConfigRepository, "findByTenantId" | "findClientSecretCiphertext"> {
  return {
    findByTenantId: vi.fn(async () => config),
    findClientSecretCiphertext: vi.fn(async () => ciphertext),
  };
}

function fakeCipher(secret = "plaintext-secret"): Pick<ClientSecretCipher, "decrypt"> {
  return { decrypt: vi.fn(() => secret) };
}

function fakeOidcClient(result: TokenExchangeResult): Pick<OidcClient, "exchangeCode"> {
  return { exchangeCode: vi.fn(async () => result) };
}

function fakeIdentityRepository(options?: {
  existing?: OidcIdentity | null;
  provisionResult?: JitProvisionResult | ((subject: string) => never);
  linkResult?: OidcIdentity | null;
}): Pick<OidcIdentityRepository, "findBySubject" | "provisionUser" | "linkUser"> & { provisionCalls: unknown[] } {
  const provisionCalls: unknown[] = [];
  return {
    provisionCalls,
    findBySubject: vi.fn(async () => options?.existing ?? null),
    linkUser: vi.fn(async () => options?.linkResult ?? null),
    provisionUser: vi.fn(async (newUser, _issuer, subject) => {
      provisionCalls.push({ newUser, subject });
      if (typeof options?.provisionResult === "function") {
        return options.provisionResult(subject);
      }
      if (options?.provisionResult) {
        return options.provisionResult;
      }
      throw new Error("fakeIdentityRepository: provisionUser not configured");
    }),
  };
}

function fakeUserRepository(user: User | null, byEmail: User | null = null): Pick<UserRepository, "findById" | "findByEmail"> {
  return { findById: vi.fn(async () => user), findByEmail: vi.fn(async () => byEmail) };
}

function verifiedIdToken(overrides: Partial<VerifiedIdToken> = {}): VerifiedIdToken {
  return { subject: "sub-1", email: "new-employee@acme.com", emailVerified: true, ...overrides };
}

const PROVISIONED_USER: User = {
  id: "user-2",
  tenantId: "tenant-1",
  email: "new-employee@acme.com",
  passwordHash: null,
  role: "member",
  status: "active",
  createdAt: NOW,
  updatedAt: NOW,
};

describe("OidcAuthenticationMethod.authenticate", () => {
  it("R9: idp_unavailable — TokenExchangeResult idp_unavailable mints no session", async () => {
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: false, reason: "idp_unavailable" }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(identityRepository.findBySubject).not.toHaveBeenCalled();
  });

  it("R9: invalid_grant collapses to the idp_unavailable AuthOutcome (finer reason only reaches the metric)", async () => {
    const loginFailures = { add: vi.fn() };
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: false, reason: "invalid_grant" }),
      oidcIdentityRepository: fakeIdentityRepository(),
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "invalid_grant" });
  });

  it("counts and rethrows an unreadable stored client secret", async () => {
    const loginFailures = { add: vi.fn() };
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: {
        decrypt: () => {
          throw new Error("bad auth tag");
        },
      },
      oidcClient: fakeOidcClient({ ok: false, reason: "idp_unavailable" }),
      oidcIdentityRepository: fakeIdentityRepository(),
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).rejects.toThrow("bad auth tag");
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "secret_unreadable" });
  });

  it("R9: invalid_signature collapses to the idp_unavailable AuthOutcome, with its own finer metric reason", async () => {
    const loginFailures = { add: vi.fn() };
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: false, reason: "invalid_signature" }),
      oidcIdentityRepository: fakeIdentityRepository(),
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "invalid_signature" });
  });

  it("R10: email_not_verified — for a sub with NO existing OidcIdentity, the IdP's own claim gates JIT provisioning, before any domain check", async () => {
    // R10 scopes this gate to "a valid ID token whose sub has no matching
    // OidcIdentity": the existing-identity lookup (findBySubject) runs
    // FIRST, and only when it comes back empty does the emailVerified gate
    // apply — see the "already-provisioned user" test below for the
    // opposite case.
    const identityRepository = fakeIdentityRepository({ existing: null });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ emailVerified: false }) }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "email_not_verified" });
    expect(identityRepository.findBySubject).toHaveBeenCalled();
    expect(identityRepository.provisionUser).not.toHaveBeenCalled();
  });

  it("R10: an already-provisioned user (existing OidcIdentity) authenticates on sub match alone — emailVerified:false on a later login does NOT lock them out", async () => {
    // Regression test: the JIT gates (emailVerified, domain match) must be
    // scoped to the "no existing OidcIdentity" branch only, per R10's exact
    // wording. Re-applying them to a returning SSO user would let an IdP
    // that asserts email_verified:false on a subsequent login strand an
    // already-provisioned user out of their own account.
    const existingUser: User = { ...PROVISIONED_USER, id: "user-3" };
    const identityRepository = fakeIdentityRepository({
      existing: { id: "id-1", tenantId: "tenant-1", userId: "user-3", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW },
    });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ emailVerified: false, email: "user@other-domain.com" }) }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(existingUser),
    });

    const outcome = await method.authenticate(CREDENTIAL);

    // No `exchangedWith`: an address outside the domain does not mark it tested.
    expect(outcome).toEqual({ ok: true, user: existingUser });
    expect(identityRepository.provisionUser).not.toHaveBeenCalled();
  });

  it("R10: domain_not_allowed — a verified email whose domain doesn't match allowedEmailDomain is rejected, never provisioned", async () => {
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ email: "user@other.com" }) }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "domain_not_allowed" });
    expect(identityRepository.provisionUser).not.toHaveBeenCalled();
  });

  it("R10: SECURITY — attacker@acme.com.evil.com does NOT match allowedEmailDomain 'acme.com' (never a suffix/endsWith match)", async () => {
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ email: "attacker@acme.com.evil.com" }) }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "domain_not_allowed" });
    expect(identityRepository.provisionUser).not.toHaveBeenCalled();
  });

  it("never provisions through a saved public-mail-domain config", async () => {
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository({ ...CONFIG, allowedEmailDomain: "gmail.com" }),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ email: "stranger@gmail.com" }) }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "domain_not_allowed" });
    expect(identityRepository.provisionUser).not.toHaveBeenCalled();
  });

  it("R10: JIT-create-success — no existing identity, both gates pass, provisions a new user+identity atomically and mints jit_provisioned", async () => {
    const jitProvisioned = { add: vi.fn() };
    const identityRepository = fakeIdentityRepository({
      existing: null,
      provisionResult: { user: PROVISIONED_USER, identity: { id: "id-1", tenantId: "tenant-1", userId: "user-2", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW } },
    });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { jitProvisioned },
    });

    const outcome = await method.authenticate(CREDENTIAL);

    expect(outcome).toEqual({ ok: true, user: PROVISIONED_USER, exchangedWith: { issuer: CONFIG.issuer, clientId: CONFIG.clientId, allowedEmailDomain: CONFIG.allowedEmailDomain, clientSecretCiphertext: Buffer.from("ct") } });
    expect(identityRepository.provisionCalls).toEqual([
      { newUser: { tenantId: "tenant-1", email: "new-employee@acme.com", passwordHash: null, role: "member" }, subject: "sub-1" },
    ]);
    expect(jitProvisioned.add).toHaveBeenCalledWith(1);
  });

  it("R10: existing-identity-success — a sub with a matching OidcIdentity authenticates the existing user directly, never re-provisions", async () => {
    const jitProvisioned = { add: vi.fn() };
    const existingUser: User = { ...PROVISIONED_USER, id: "user-3" };
    const identityRepository = fakeIdentityRepository({
      existing: { id: "id-1", tenantId: "tenant-1", userId: "user-3", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW },
    });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(existingUser),
      metrics: { jitProvisioned },
    });

    const outcome = await method.authenticate(CREDENTIAL);

    expect(outcome).toEqual({ ok: true, user: existingUser, exchangedWith: { issuer: CONFIG.issuer, clientId: CONFIG.clientId, allowedEmailDomain: CONFIG.allowedEmailDomain, clientSecretCiphertext: Buffer.from("ct") } });
    expect(identityRepository.provisionUser).not.toHaveBeenCalled();
    expect(jitProvisioned.add).not.toHaveBeenCalled();
  });

  it("existing identity but the linked user is suspended/gone — rejects unauthenticated, not idp_unavailable", async () => {
    const identityRepository = fakeIdentityRepository({
      existing: { id: "id-1", tenantId: "tenant-1", userId: "user-3", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW },
    });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("R9: idp_unavailable — no OIDC config exists for the tenant, and records the failure metric", async () => {
    const loginFailures = { add: vi.fn() };
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(null),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "idp_unavailable" });
    expect(identityRepository.findBySubject).not.toHaveBeenCalled();
  });

  it("R9: idp_unavailable — the tenant's OIDC config exists but is not active (disabled), and records the failure metric", async () => {
    const loginFailures = { add: vi.fn() };
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository({ ...CONFIG, status: "disabled" }),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "idp_unavailable" });
    expect(identityRepository.findBySubject).not.toHaveBeenCalled();
  });

  it("R9: idp_unavailable — defensive branch: an active config with no client-secret ciphertext, and records the failure metric", async () => {
    const loginFailures = { add: vi.fn() };
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(CONFIG, null),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "idp_unavailable" });
    expect(identityRepository.findBySubject).not.toHaveBeenCalled();
  });

  it("R10: email_not_verified records the finer-grained reason to the login-failures metric", async () => {
    const loginFailures = { add: vi.fn() };
    const identityRepository = fakeIdentityRepository({ existing: null });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ emailVerified: false }) }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "email_not_verified" });
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "email_not_verified" });
  });

  it("R10: domain_not_allowed records the finer-grained reason to the login-failures metric", async () => {
    const loginFailures = { add: vi.fn() };
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ email: "user@other.com" }) }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "domain_not_allowed" });
    expect(loginFailures.add).toHaveBeenCalledWith(1, { reason: "domain_not_allowed" });
  });

  it("existing identity but the linked user is suspended (not just missing) — rejects unauthenticated, not idp_unavailable", async () => {
    const suspendedUser: User = { ...PROVISIONED_USER, id: "user-3", status: "suspended" };
    const identityRepository = fakeIdentityRepository({
      existing: { id: "id-1", tenantId: "tenant-1", userId: "user-3", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW },
    });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(suspendedUser),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "unauthenticated" });
  });

  it("does not throw a failure rejection when metrics is configured without loginFailures", async () => {
    const identityRepository = fakeIdentityRepository();
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(null),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { jitProvisioned: { add: vi.fn() } },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
  });

  it("R10: JIT-create-success does not throw when no metrics are configured at all", async () => {
    const identityRepository = fakeIdentityRepository({
      existing: null,
      provisionResult: { user: PROVISIONED_USER, identity: { id: "id-1", tenantId: "tenant-1", userId: "user-2", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW } },
    });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: true, user: PROVISIONED_USER, exchangedWith: { issuer: CONFIG.issuer, clientId: CONFIG.clientId, allowedEmailDomain: CONFIG.allowedEmailDomain, clientSecretCiphertext: Buffer.from("ct") } });
  });

  it("R10: JIT-create-success does not throw when metrics is configured without jitProvisioned", async () => {
    const identityRepository = fakeIdentityRepository({
      existing: null,
      provisionResult: { user: PROVISIONED_USER, identity: { id: "id-1", tenantId: "tenant-1", userId: "user-2", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW } },
    });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
      oidcIdentityRepository: identityRepository,
      userRepository: fakeUserRepository(null),
      metrics: { loginFailures: { add: vi.fn() } },
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: true, user: PROVISIONED_USER, exchangedWith: { issuer: CONFIG.issuer, clientId: CONFIG.clientId, allowedEmailDomain: CONFIG.allowedEmailDomain, clientSecretCiphertext: Buffer.from("ct") } });
  });

  it("never sends a secret read after the provider changed to the old provider", async () => {
    const configRepository = fakeOidcConfigRepository();
    vi.mocked(configRepository.findByTenantId).mockResolvedValueOnce(CONFIG).mockResolvedValueOnce({ ...CONFIG, issuer: "https://new-idp.example.com" });
    const oidcClient = fakeOidcClient({ ok: false, reason: "idp_unavailable" });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: configRepository,
      clientSecretCipher: fakeCipher(),
      oidcClient,
      oidcIdentityRepository: fakeIdentityRepository(),
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(oidcClient.exchangeCode).not.toHaveBeenCalled();
  });

  it("stops when the configuration is disabled between the two reads", async () => {
    const configRepository = fakeOidcConfigRepository();
    vi.mocked(configRepository.findByTenantId).mockResolvedValueOnce(CONFIG).mockResolvedValueOnce({ ...CONFIG, status: "disabled" });
    const oidcClient = fakeOidcClient({ ok: false, reason: "idp_unavailable" });
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: configRepository,
      clientSecretCipher: fakeCipher(),
      oidcClient,
      oidcIdentityRepository: fakeIdentityRepository(),
      userRepository: fakeUserRepository(null),
    });

    await expect(method.authenticate(CREDENTIAL)).resolves.toEqual({ ok: false, reason: "idp_unavailable" });
    expect(oidcClient.exchangeCode).not.toHaveBeenCalled();
  });

  it("decrypts the client secret and passes it (never the ciphertext) to OidcClient.exchangeCode", async () => {
    const exchangeCode = vi.fn(async () => ({ ok: true, idToken: verifiedIdToken() }) as TokenExchangeResult);
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher("decrypted-secret"),
      oidcClient: { exchangeCode },
      oidcIdentityRepository: fakeIdentityRepository({
        existing: { id: "id-1", tenantId: "tenant-1", userId: "user-2", issuer: "https://idp.example.com", subject: "sub-1", createdAt: NOW },
      }),
      userRepository: fakeUserRepository(PROVISIONED_USER),
    });

    await method.authenticate(CREDENTIAL);

    expect(exchangeCode).toHaveBeenCalledWith({
      issuer: CONFIG.issuer,
      clientId: CONFIG.clientId,
      clientSecret: "decrypted-secret",
      authorizationCode: CREDENTIAL.authorizationCode,
      redirectUri: CREDENTIAL.redirectUri,
      pkceVerifier: CREDENTIAL.pkceVerifier,
      expectedNonce: "nonce-1",
    });
  });
});

describe("OidcAuthenticationMethod.authenticate — what marks a configuration tested", () => {
  it.each([
    ["user@acme.com", true],
    ["user@other-domain.com", false],
    [undefined, false],
  ])("a linked identity with email %s proves the domain: %s", async (email, proves) => {
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(CONFIG),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken({ email }) }),
      oidcIdentityRepository: fakeIdentityRepository({ existing: { tenantId: "tenant-1", userId: "user-1" } as OidcIdentity }),
      userRepository: fakeUserRepository(PROVISIONED_USER),
    });

    const outcome = await method.authenticate(CREDENTIAL);

    expect(outcome.ok).toBe(true);
    expect("exchangedWith" in outcome).toBe(proves);
  });
});

describe("OidcAuthenticationMethod.authenticate — existing user with no identity yet", () => {
  const passwordUser: User = { ...PROVISIONED_USER, id: "user-9", passwordHash: "hash", role: "admin" };
  const identity: OidcIdentity = { id: "id-9", tenantId: "tenant-1", userId: "user-9", issuer: CONFIG.issuer, subject: "sub-1", createdAt: NOW };

  function setup(options: { identityRepository: ReturnType<typeof fakeIdentityRepository>; byEmail?: User; byId?: User; token?: Partial<VerifiedIdToken> }) {
    const metrics = { linked: { add: vi.fn() }, loginFailures: { add: vi.fn() } };
    const method = new OidcAuthenticationMethod({
      oidcConfigRepository: fakeOidcConfigRepository(),
      clientSecretCipher: fakeCipher(),
      oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken(options.token) }),
      oidcIdentityRepository: options.identityRepository,
      userRepository: fakeUserRepository(options.byId ?? null, options.byEmail ?? passwordUser),
      metrics,
    });
    return { metrics, outcome: method.authenticate(CREDENTIAL) };
  }

  it("links under the configured issuer and signs in as that user (also how an issuer change relinks)", async () => {
    const identityRepository = fakeIdentityRepository({ linkResult: identity });

    const { metrics, outcome } = setup({ identityRepository });

    await expect(outcome).resolves.toEqual({ ok: true, user: passwordUser, exchangedWith: { issuer: CONFIG.issuer, clientId: CONFIG.clientId, allowedEmailDomain: CONFIG.allowedEmailDomain, clientSecretCiphertext: Buffer.from("ct") } });
    expect(identityRepository.findBySubject).toHaveBeenCalledWith("tenant-1", CONFIG.issuer, "sub-1");
    expect(identityRepository.linkUser).toHaveBeenCalledWith("tenant-1", "user-9", CONFIG.issuer, "sub-1");
    expect(identityRepository.provisionUser).not.toHaveBeenCalled();
    expect(metrics.linked.add).toHaveBeenCalledWith(1);
  });

  it("refuses a second subject for the same issuer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { metrics, outcome } = setup({ identityRepository: fakeIdentityRepository({ linkResult: null }) });

    await expect(outcome).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(metrics.loginFailures.add).toHaveBeenCalledWith(1, { reason: "second_subject" });
    expect(metrics.linked.add).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("another subject"), { userId: "user-9", tenantId: "tenant-1", issuer: CONFIG.issuer });
    warn.mockRestore();
  });

  it("uses the identity a concurrent callback linked first", async () => {
    const identityRepository = fakeIdentityRepository({ linkResult: null });
    vi.mocked(identityRepository.findBySubject).mockResolvedValueOnce(null).mockResolvedValueOnce(identity);

    const { outcome } = setup({ identityRepository, byId: passwordUser });

    await expect(outcome).resolves.toEqual({ ok: true, user: passwordUser, exchangedWith: { issuer: CONFIG.issuer, clientId: CONFIG.clientId, allowedEmailDomain: CONFIG.allowedEmailDomain, clientSecretCiphertext: Buffer.from("ct") } });
  });

  it.each([
    ["another tenant's user", { ...passwordUser, tenantId: "tenant-2" }],
    ["a suspended user", { ...passwordUser, status: "suspended" as const }],
  ])("refuses %s with the generic outcome and links nothing", async (_name, byEmail) => {
    const identityRepository = fakeIdentityRepository();

    const { metrics, outcome } = setup({ identityRepository, byEmail });

    await expect(outcome).resolves.toEqual({ ok: false, reason: "unauthenticated" });
    expect(metrics.loginFailures.add).toHaveBeenCalledWith(1, { reason: "user_not_eligible" });
    expect(identityRepository.linkUser).not.toHaveBeenCalled();
  });

  it("treats a token without an email as unverified", async () => {
    const identityRepository = fakeIdentityRepository();

    const { outcome } = setup({ identityRepository, token: { email: undefined } });

    await expect(outcome).resolves.toEqual({ ok: false, reason: "email_not_verified" });
    expect(identityRepository.linkUser).not.toHaveBeenCalled();
  });

  describe("when another callback provisions the same person first", () => {
    const method = (identityRepository: ReturnType<typeof fakeIdentityRepository>) =>
      new OidcAuthenticationMethod({
        oidcConfigRepository: fakeOidcConfigRepository(),
        clientSecretCipher: fakeCipher(),
        oidcClient: fakeOidcClient({ ok: true, idToken: verifiedIdToken() }),
        oidcIdentityRepository: identityRepository,
        userRepository: fakeUserRepository(PROVISIONED_USER),
      });
    const collide = () => {
      throw new EmailAlreadyInUseError("new-employee@acme.com");
    };

    it("re-reads the identity and signs in", async () => {
      const identityRepository = fakeIdentityRepository({ provisionResult: collide });
      vi.mocked(identityRepository.findBySubject).mockResolvedValueOnce(null).mockResolvedValueOnce(identity);

      await expect(method(identityRepository).authenticate(CREDENTIAL)).resolves.toEqual({ ok: true, user: PROVISIONED_USER, exchangedWith: { issuer: CONFIG.issuer, clientId: CONFIG.clientId, allowedEmailDomain: CONFIG.allowedEmailDomain, clientSecretCiphertext: Buffer.from("ct") } });
    });

    it("rethrows when there is still no identity", async () => {
      const identityRepository = fakeIdentityRepository({ provisionResult: collide });

      await expect(method(identityRepository).authenticate(CREDENTIAL)).rejects.toBeInstanceOf(EmailAlreadyInUseError);
    });
  });
});
