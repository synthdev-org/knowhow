// Unit coverage for the identity/ config loader — the Phase 0
// IDENTITY_API_KEY_HEADER knob, plus Phase 1's IDENTITY_OAUTH_ENABLED kill
// switch (docs/plans/plan-oidc-machine-credentials.md Phase 1). Pure
// function reading process.env, so per docs/rules/rule-testing.md rule 1
// this needs a unit test in the same change as the loader itself.

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadIdentityConfig } from "../config/identity.config.js";

describe("loadIdentityConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("returns the header name from IDENTITY_API_KEY_HEADER when set", () => {
    vi.stubEnv("IDENTITY_API_KEY_HEADER", "X-Api-Key");
    vi.stubEnv("IDENTITY_OAUTH_ENABLED", undefined);

    expect(loadIdentityConfig()).toEqual({ apiKeyHeader: "X-Api-Key", oauthEnabled: false, credentialDefaultScopesEnabled: true });
  });

  it("keeps credential default scopes on unless the switch is literally 'false' (INV-X3)", () => {
    vi.stubEnv("IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED", undefined);
    expect(loadIdentityConfig().credentialDefaultScopesEnabled).toBe(true);
    vi.stubEnv("IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED", "FALSE");
    expect(loadIdentityConfig().credentialDefaultScopesEnabled).toBe(true);
    vi.stubEnv("IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED", "false");
    expect(loadIdentityConfig().credentialDefaultScopesEnabled).toBe(false);
  });

  it("returns undefined for apiKeyHeader when IDENTITY_API_KEY_HEADER is unset", () => {
    vi.stubEnv("IDENTITY_API_KEY_HEADER", undefined);
    vi.stubEnv("IDENTITY_OAUTH_ENABLED", undefined);

    expect(loadIdentityConfig()).toEqual({ apiKeyHeader: undefined, oauthEnabled: false, credentialDefaultScopesEnabled: true });
  });

  it("defaults oauthEnabled to false when IDENTITY_OAUTH_ENABLED is unset (Rollout NFR — must default off)", () => {
    vi.stubEnv("IDENTITY_OAUTH_ENABLED", undefined);

    expect(loadIdentityConfig().oauthEnabled).toBe(false);
  });

  it("defaults oauthEnabled to false for any value other than the literal string 'true' (typo-safe, defaults closed)", () => {
    vi.stubEnv("IDENTITY_OAUTH_ENABLED", "TRUE");

    expect(loadIdentityConfig().oauthEnabled).toBe(false);
  });

  it("enables oauthEnabled only for the literal string 'true'", () => {
    vi.stubEnv("IDENTITY_OAUTH_ENABLED", "true");

    expect(loadIdentityConfig().oauthEnabled).toBe(true);
  });
});
