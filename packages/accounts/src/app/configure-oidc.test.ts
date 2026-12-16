// Unit test for ConfigureOidc (rule-testing rule 4 — faked
// OidcConfigRepository/OidcClient/ClientSecretCipher ports). Covers R3
// (duplicate-active-config rejection), R4 (discovery-validation rejection),
// R6 (CASL split).

import { describe, expect, it } from "vitest";

import type { ClientSecretCipher } from "../domain/client-secret-cipher.js";
import { ForbiddenError, ValidationError, OidcConfigAlreadyExistsError, OidcDiscoveryError } from "../domain/errors.js";
import type { DiscoveryResult, OidcClient } from "../domain/oidc-client.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { NewOidcConfigRecord, OidcConfigRepository } from "../domain/oidc-config-repository.js";
import { ConfigureOidc } from "./configure-oidc.js";

const config: OidcConfig = {
  id: "oidc-1",
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active",
  hasBeenUsedSuccessfully: false,
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-10T00:00:00.000Z",
};

const okDiscovery: DiscoveryResult = {
  ok: true,
  document: {
    issuer: "https://idp.example.com",
    authorizationEndpoint: "https://idp.example.com/authorize",
    tokenEndpoint: "https://idp.example.com/token",
    jwksUri: "https://idp.example.com/jwks",
  },
};

function fakeClient(result: DiscoveryResult, calls: string[] = []): Pick<OidcClient, "discover"> {
  return {
    discover: async (issuer: string) => {
      calls.push(issuer);
      return result;
    },
  };
}

function fakeCipher(ciphertext = Buffer.from("ct")): Pick<ClientSecretCipher, "encrypt"> {
  return { encrypt: (_plaintext: string) => ciphertext };
}

function fakeRepository(
  result: OidcConfig | ((input: NewOidcConfigRecord) => never),
  calls: NewOidcConfigRecord[] = [],
): Pick<OidcConfigRepository, "insert"> {
  return {
    insert: async (input: NewOidcConfigRecord) => {
      calls.push(input);
      if (typeof result === "function") {
        return result(input);
      }
      return result;
    },
  };
}

const baseInput = {
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-abc",
  clientSecret: "s3cr3t",
  allowedEmailDomain: "acme.com",
};

describe("ConfigureOidc.execute", () => {
  it("rejects a member acting user before calling discover() or the repository", async () => {
    const discoverCalls: string[] = [];
    const insertCalls: NewOidcConfigRecord[] = [];
    const useCase = new ConfigureOidc({
      oidcConfigRepository: fakeRepository(config, insertCalls),
      oidcClient: fakeClient(okDiscovery, discoverCalls),
      clientSecretCipher: fakeCipher(),
    });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(discoverCalls).toEqual([]);
    expect(insertCalls).toEqual([]);
  });

  it("names the 'manage' action on 'OidcConfig' in the ForbiddenError raised for a member", async () => {
    const useCase = new ConfigureOidc({
      oidcConfigRepository: fakeRepository(config),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
    });

    const error = await useCase.execute({ actingRole: "member", ...baseInput }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).action).toBe("manage");
    expect((error as ForbiddenError).subject).toBe("OidcConfig");
  });

  it("R4: rejects with a typed OidcDiscoveryError and writes no row when discovery fails", async () => {
    const insertCalls: NewOidcConfigRecord[] = [];
    const useCase = new ConfigureOidc({
      oidcConfigRepository: fakeRepository(config, insertCalls),
      oidcClient: fakeClient({ ok: false, reason: "unreachable" }),
      clientSecretCipher: fakeCipher(),
    });

    const error = await useCase.execute({ actingRole: "admin", ...baseInput }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OidcDiscoveryError);
    expect((error as OidcDiscoveryError).reason).toBe("unreachable");
    expect(insertCalls).toEqual([]);
  });

  it("R3: propagates OidcConfigAlreadyExistsError from the repository (tenant already has a config)", async () => {
    const useCase = new ConfigureOidc({
      oidcConfigRepository: fakeRepository(() => {
        throw new OidcConfigAlreadyExistsError("t-1");
      }),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(OidcConfigAlreadyExistsError);
  });

  it("encrypts the plaintext client secret before it ever reaches the repository, and succeeds for an admin", async () => {
    const insertCalls: NewOidcConfigRecord[] = [];
    const ciphertext = Buffer.from("ciphertext-bytes");
    const useCase = new ConfigureOidc({
      oidcConfigRepository: fakeRepository(config, insertCalls),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(ciphertext),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);
    expect(insertCalls).toEqual([
      {
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-abc",
        clientSecretCiphertext: ciphertext,
        allowedEmailDomain: "acme.com",
      },
    ]);
  });
});

describe("ConfigureOidc.execute — domain claims", () => {
  it("refuses a public mail domain before discovery or any write", async () => {
    const calls: NewOidcConfigRecord[] = [];
    const discoverCalls: string[] = [];
    const useCase = new ConfigureOidc({
      oidcConfigRepository: fakeRepository(config, calls),
      oidcClient: fakeClient(okDiscovery, discoverCalls),
      clientSecretCipher: fakeCipher(),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput, allowedEmailDomain: "GMail.com." })).rejects.toBeInstanceOf(ValidationError);
    expect(discoverCalls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("stores the normalized domain", async () => {
    const calls: NewOidcConfigRecord[] = [];
    const useCase = new ConfigureOidc({
      oidcConfigRepository: fakeRepository(config, calls),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
    });

    await useCase.execute({ actingRole: "admin", ...baseInput, allowedEmailDomain: " ACME.com. " });
    expect(calls[0]?.allowedEmailDomain).toBe("acme.com");
  });
});
