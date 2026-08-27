// Unit test for GetOidcConfig (rule-testing rule 4). Covers R6's read/write
// CASL split (read is open to any active member — the ONE oidc-config use
// case a member can call) and R5 ("the client secret is never returned by
// any read path").

import { describe, expect, it } from "vitest";

import type { OidcConfig } from "../domain/oidc-config.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import { GetOidcConfig } from "./get-oidc-config.js";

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

function fakeRepository(result: OidcConfig | null, calls: string[] = []): Pick<OidcConfigRepository, "findByTenantId"> {
  return {
    findByTenantId: async (tenantId: string) => {
      calls.push(tenantId);
      return result;
    },
  };
}

describe("GetOidcConfig.execute", () => {
  it("R6: is open to an active member (read, unlike the three mutations)", async () => {
    const useCase = new GetOidcConfig({ oidcConfigRepository: fakeRepository(config) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).resolves.toEqual(config);
  });

  it("R6: is also open to an admin — read is unconditional across both roles, not admin-restricted", async () => {
    const useCase = new GetOidcConfig({ oidcConfigRepository: fakeRepository(config) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(config);
  });

  it("delegates to the repository, returning null when the tenant has never configured OIDC", async () => {
    const calls: string[] = [];
    const useCase = new GetOidcConfig({ oidcConfigRepository: fakeRepository(null, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeNull();
    expect(calls).toEqual(["t-1"]);
  });

  it("delegates to the repository, returning its result verbatim, and passes the caller's tenantId through unchanged", async () => {
    const calls: string[] = [];
    const useCase = new GetOidcConfig({ oidcConfigRepository: fakeRepository(config, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toEqual(config);
    expect(calls).toEqual(["t-1"]);
  });

  it("R5: the returned OidcConfig has no field capable of holding the client secret, in any form", async () => {
    const useCase = new GetOidcConfig({ oidcConfigRepository: fakeRepository(config) });

    const result = await useCase.execute({ actingRole: "admin", tenantId: "t-1" });

    // Primarily a TYPE-level guarantee (domain/oidc-config.ts's `OidcConfig`
    // has no `clientSecret`/`clientSecretCiphertext` field at all — the
    // compiler would reject `result.clientSecret`), reinforced here at
    // runtime as a companion check, mirroring how `ApiKeyIssuer`'s "shown
    // once" read paths are verified: a mutant that widened this use case to
    // leak a secret-shaped field would still be caught even though this
    // repo has no static structural-typing assertion tool wired in.
    expect(result).not.toBeNull();
    const keys = Object.keys(result as OidcConfig);
    expect(keys).not.toContain("clientSecret");
    expect(keys).not.toContain("clientSecretCiphertext");
  });
});
