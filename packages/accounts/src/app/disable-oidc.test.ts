// Unit test for DisableOidc (rule-testing rule 4 — faked
// OidcConfigRepository port). R13's own behavioral proof (disabling
// immediately stops routing/enforcement) is Phase 4's job, once
// ResolveLoginMethod/Login.execute exist to observe — this phase only
// proves the authorize-then-delegate wiring itself (R6).

import { describe, expect, it, vi } from "vitest";

import { ForbiddenError, OidcConfigNotFoundError } from "../domain/errors.js";
import type { OidcConfigRepository } from "../domain/oidc-config-repository.js";
import type { OidcConfig } from "../domain/oidc-config.js";
import { DisableOidc } from "./disable-oidc.js";

function fakeRepository(
  throwFn: (() => never) | undefined,
  calls: string[] = [],
): Pick<OidcConfigRepository, "disable" | "findByTenantId"> {
  return {
    findByTenantId: async () => null,
    disable: async (tenantId: string) => {
      calls.push(tenantId);
      if (throwFn) {
        throwFn();
      }
    },
  };
}

describe("DisableOidc.execute", () => {
  it("rejects a member acting user before touching the repository", async () => {
    const calls: string[] = [];
    const useCase = new DisableOidc({ oidcConfigRepository: fakeRepository(undefined, calls) });

    await expect(useCase.execute({ actingRole: "member", tenantId: "t-1" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(calls).toEqual([]);
  });

  it("names the 'manage' action on 'OidcConfig' in the ForbiddenError raised for a member", async () => {
    const useCase = new DisableOidc({ oidcConfigRepository: fakeRepository(undefined) });

    const error = await useCase.execute({ actingRole: "member", tenantId: "t-1" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenError);
    expect((error as ForbiddenError).action).toBe("manage");
    expect((error as ForbiddenError).subject).toBe("OidcConfig");
  });

  it("delegates to the repository for an admin acting user", async () => {
    const calls: string[] = [];
    const useCase = new DisableOidc({ oidcConfigRepository: fakeRepository(undefined, calls) });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).resolves.toBeUndefined();
    expect(calls).toEqual(["t-1"]);
  });

  it.each([
    ["counts a disable that lifts enforcement", true, 1],
    ["does not count a disable of an unenforced config", false, 0],
  ])("%s", async (_name, ssoEnforced, times) => {
    const enforcementDisabled = { add: vi.fn() };
    const useCase = new DisableOidc({
      oidcConfigRepository: { disable: async () => {}, findByTenantId: async () => ({ status: "active", ssoEnforced }) as OidcConfig },
      metrics: { enforcementDisabled },
    });

    await useCase.execute({ actingRole: "admin", tenantId: "t-1" });
    expect(enforcementDisabled.add.mock.calls).toEqual(times ? [[1, { cause: "disabled" }]] : []);
  });

  it("propagates OidcConfigNotFoundError from the repository", async () => {
    const useCase = new DisableOidc({
      oidcConfigRepository: fakeRepository(() => {
        throw new OidcConfigNotFoundError("t-1");
      }),
    });

    await expect(useCase.execute({ actingRole: "admin", tenantId: "t-1" })).rejects.toBeInstanceOf(OidcConfigNotFoundError);
  });
});
