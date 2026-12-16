// Unit test for UpdateOidcConfig (rule-testing rule 4). Same shape as
// configure-oidc.test.ts, covering R3's "UpdateOidcConfig succeeds any
// number of times" acceptance criterion, R4's discovery-validation
// rejection, R6's CASL split, and (Phase 4) R11's enforcement guard, both
// branches (blocked before first success, allowed after).

import { describe, expect, it, vi } from "vitest";

import type { ClientSecretCipher } from "../domain/client-secret-cipher.js";
import { ForbiddenError, ValidationError, OidcConfigNotFoundError, OidcDiscoveryError, SsoEnforcementNotAllowedError } from "../domain/errors.js";
import type { DiscoveryResult, OidcClient } from "../domain/oidc-client.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository, UpdateOidcConfigRecord } from "../domain/oidc-config-repository.js";
import { UpdateOidcConfig } from "./update-oidc-config.js";

const config: OidcConfig = {
  id: "oidc-1",
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-def",
  allowedEmailDomain: "acme.com",
  ssoEnforced: false,
  status: "active",
  hasBeenUsedSuccessfully: false,
  createdAt: "2026-08-10T00:00:00.000Z",
  updatedAt: "2026-08-11T00:00:00.000Z",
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

function fakeCipher(ciphertext = Buffer.from("ct")): Pick<ClientSecretCipher, "encrypt" | "decrypt"> {
  return { encrypt: (_plaintext: string) => ciphertext, decrypt: (stored: Buffer) => stored.toString() };
}

function fakeRepository(
  result: OidcConfig | ((input: UpdateOidcConfigRecord) => never),
  calls: UpdateOidcConfigRecord[] = [],
  findByTenantIdResult: OidcConfig | null = null,
  storedCiphertext: Buffer | null = null,
): Pick<OidcConfigRepository, "update" | "findByTenantId" | "findClientSecretCiphertext"> {
  return {
    update: async (input: UpdateOidcConfigRecord) => {
      calls.push(input);
      if (typeof result === "function") {
        return result(input);
      }
      return { ...result, wasEnforced: findByTenantIdResult?.ssoEnforced ?? false };
    },
    findByTenantId: async () => findByTenantIdResult,
    findClientSecretCiphertext: async () => storedCiphertext,
  };
}

const baseInput = {
  tenantId: "t-1",
  issuer: "https://idp.example.com",
  clientId: "client-def",
  clientSecret: "new-secret",
  allowedEmailDomain: "acme.com",
};

describe("UpdateOidcConfig.execute", () => {
  it("rejects a member acting user before calling discover() or the repository", async () => {
    const discoverCalls: string[] = [];
    const updateCalls: UpdateOidcConfigRecord[] = [];
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, updateCalls),
      oidcClient: fakeClient(okDiscovery, discoverCalls),
      clientSecretCipher: fakeCipher(),
    });

    await expect(useCase.execute({ actingRole: "member", ...baseInput })).rejects.toBeInstanceOf(ForbiddenError);
    expect(discoverCalls).toEqual([]);
    expect(updateCalls).toEqual([]);
  });

  it("R4: rejects with a typed OidcDiscoveryError and writes nothing when discovery fails", async () => {
    const updateCalls: UpdateOidcConfigRecord[] = [];
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, updateCalls),
      oidcClient: fakeClient({ ok: false, reason: "issuer_mismatch" }),
      clientSecretCipher: fakeCipher(),
    });

    const error = await useCase.execute({ actingRole: "admin", ...baseInput }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OidcDiscoveryError);
    expect((error as OidcDiscoveryError).reason).toBe("issuer_mismatch");
    expect(updateCalls).toEqual([]);
  });

  it("propagates OidcConfigNotFoundError from the repository (no config to update yet)", async () => {
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(() => {
        throw new OidcConfigNotFoundError("t-1");
      }),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).rejects.toBeInstanceOf(OidcConfigNotFoundError);
  });

  it("succeeds any number of times for an admin, encrypting the secret before it reaches the repository each time", async () => {
    const updateCalls: UpdateOidcConfigRecord[] = [];
    const ciphertext = Buffer.from("new-ciphertext");
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, updateCalls),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(ciphertext),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);
    await expect(useCase.execute({ actingRole: "admin", ...baseInput })).resolves.toEqual(config);

    expect(updateCalls).toEqual([
      {
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-def",
        clientSecretCiphertext: ciphertext,
        allowedEmailDomain: "acme.com",
      },
      {
        tenantId: "t-1",
        issuer: "https://idp.example.com",
        clientId: "client-def",
        clientSecretCiphertext: ciphertext,
        allowedEmailDomain: "acme.com",
      },
    ]);
  });

  describe("R11: the enforcement guard", () => {
    it("rejects ssoEnforced:true with a typed error, and calls neither discover() nor update(), when hasBeenUsedSuccessfully is false", async () => {
      const discoverCalls: string[] = [];
      const updateCalls: UpdateOidcConfigRecord[] = [];
      const useCase = new UpdateOidcConfig({
        oidcConfigRepository: fakeRepository(config, updateCalls, { ...config, hasBeenUsedSuccessfully: false }),
        oidcClient: fakeClient(okDiscovery, discoverCalls),
        clientSecretCipher: fakeCipher(),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: true })).rejects.toBeInstanceOf(
        SsoEnforcementNotAllowedError,
      );
      expect(discoverCalls).toEqual([]);
      expect(updateCalls).toEqual([]);
    });

    it("rejects ssoEnforced:true when the tenant has no OIDC config at all", async () => {
      const useCase = new UpdateOidcConfig({
        oidcConfigRepository: fakeRepository(config, [], null),
        oidcClient: fakeClient(okDiscovery),
        clientSecretCipher: fakeCipher(),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: true })).rejects.toBeInstanceOf(
        SsoEnforcementNotAllowedError,
      );
    });

    it("allows ssoEnforced:true once hasBeenUsedSuccessfully is true, and passes it through to the repository", async () => {
      const updateCalls: UpdateOidcConfigRecord[] = [];
      const useCase = new UpdateOidcConfig({
        oidcConfigRepository: fakeRepository({ ...config, ssoEnforced: true }, updateCalls, {
          ...config,
          hasBeenUsedSuccessfully: true,
        }),
        oidcClient: fakeClient(okDiscovery),
        clientSecretCipher: fakeCipher(),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: true })).resolves.toMatchObject({
        ssoEnforced: true,
      });
      expect(updateCalls[0]?.ssoEnforced).toBe(true);
    });

    it("allows ssoEnforced:false unconditionally (disabling enforcement is never guarded)", async () => {
      const updateCalls: UpdateOidcConfigRecord[] = [];
      const useCase = new UpdateOidcConfig({
        oidcConfigRepository: fakeRepository(config, updateCalls, { ...config, hasBeenUsedSuccessfully: false }),
        oidcClient: fakeClient(okDiscovery),
        clientSecretCipher: fakeCipher(),
      });

      await expect(useCase.execute({ actingRole: "admin", ...baseInput, ssoEnforced: false })).resolves.toEqual(config);
      expect(updateCalls[0]?.ssoEnforced).toBe(false);
    });

    it("omitting ssoEnforced leaves it unset on the repository call (preserves the stored value)", async () => {
      const updateCalls: UpdateOidcConfigRecord[] = [];
      const useCase = new UpdateOidcConfig({
        oidcConfigRepository: fakeRepository(config, updateCalls),
        oidcClient: fakeClient(okDiscovery),
        clientSecretCipher: fakeCipher(),
      });

      await useCase.execute({ actingRole: "admin", ...baseInput });
      expect(updateCalls[0]?.ssoEnforced).toBeUndefined();
    });
  });
});

describe("UpdateOidcConfig.execute — the client secret", () => {
  const sent = async (stored: Buffer, decrypt = (b: Buffer) => b.toString()) => {
    const calls: UpdateOidcConfigRecord[] = [];
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, calls, null, stored),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: { encrypt: () => Buffer.from("fresh"), decrypt },
    });
    await useCase.execute({ actingRole: "admin", ...baseInput });
    return calls[0]?.clientSecretCiphertext?.toString();
  };

  it("sends the stored ciphertext back when the same secret is retyped", async () => {
    expect(await sent(Buffer.from("stored"), () => baseInput.clientSecret)).toBe("stored");
  });

  it("sends a new ciphertext for a different secret", async () => {
    expect(await sent(Buffer.from("another-secret"))).toBe("fresh");
  });

  it("still saves when the stored ciphertext cannot be decrypted", async () => {
    const unreadable = () => {
      throw new Error("bad auth tag");
    };
    expect(await sent(Buffer.from("stored"), unreadable)).toBe("fresh");
  });
});

describe("UpdateOidcConfig.execute — domain claims", () => {
  it("refuses a public mail domain before discovery or any write", async () => {
    const calls: UpdateOidcConfigRecord[] = [];
    const discoverCalls: string[] = [];
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, calls),
      oidcClient: fakeClient(okDiscovery, discoverCalls),
      clientSecretCipher: fakeCipher(),
    });

    await expect(useCase.execute({ actingRole: "admin", ...baseInput, allowedEmailDomain: "GMail.com." })).rejects.toBeInstanceOf(ValidationError);
    expect(discoverCalls).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("stores the normalized domain", async () => {
    const calls: UpdateOidcConfigRecord[] = [];
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, calls),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
    });

    await useCase.execute({ actingRole: "admin", ...baseInput, allowedEmailDomain: " ACME.com. " });
    expect(calls[0]?.allowedEmailDomain).toBe("acme.com");
  });
});

describe("UpdateOidcConfig.execute — client secret omitted", () => {
  const { clientSecret: _, ...noSecret } = baseInput;

  function useCase(calls: UpdateOidcConfigRecord[], current: OidcConfig | null = config) {
    return new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, calls, current, Buffer.from("stored")),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
    });
  }

  it("keeps the stored secret", async () => {
    const calls: UpdateOidcConfigRecord[] = [];
    await useCase(calls).execute({ ...noSecret, actingRole: "admin" });
    expect(calls[0]?.clientSecretCiphertext).toBeNull();
  });

  it.each([{ issuer: "https://other.example.com" }, { clientId: "other" }])("rejects a changed %o without writing", async (change) => {
    const calls: UpdateOidcConfigRecord[] = [];
    await expect(useCase(calls).execute({ ...noSecret, ...change, actingRole: "admin" })).rejects.toThrow(ValidationError);
    expect(calls).toEqual([]);
  });

  it("reports a missing config as not found", async () => {
    await expect(useCase([], null).execute({ ...noSecret, actingRole: "admin" })).rejects.toBeInstanceOf(OidcConfigNotFoundError);
  });
});

describe("UpdateOidcConfig.execute — issuer spelling", () => {
  it("keeps the stored spelling of the same issuer", async () => {
    const calls: UpdateOidcConfigRecord[] = [];
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository(config, calls, config),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
    });
    await useCase.execute({ ...baseInput, issuer: "HTTPS://IDP.example.com/", actingRole: "admin" });
    expect(calls[0]?.issuer).toBe(config.issuer);
  });
});

describe("UpdateOidcConfig.execute — enforcement_disabled metric", () => {
  it.each([
    ["an admin switching it off", true, false, false, ["requested"]],
    ["a save that needs a retest", true, false, undefined, ["config_changed"]],
    ["a save that keeps enforcement", true, true, undefined, []],
    ["a config that was not enforcing", false, false, false, []],
  ])("records the cause for %s", async (_name, before, after, requested, causes) => {
    const enforcementDisabled = { add: vi.fn() };
    const useCase = new UpdateOidcConfig({
      oidcConfigRepository: fakeRepository({ ...config, ssoEnforced: after }, [], { ...config, ssoEnforced: before }),
      oidcClient: fakeClient(okDiscovery),
      clientSecretCipher: fakeCipher(),
      metrics: { enforcementDisabled },
    });

    await useCase.execute({ ...baseInput, actingRole: "admin", ssoEnforced: requested });
    expect(enforcementDisabled.add.mock.calls).toEqual(causes.map((cause) => [1, { cause }]));
  });
});
