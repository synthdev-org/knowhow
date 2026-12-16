// Unit coverage for the accounts/ config loader
// (docs/plans/plan-management-plane.md WP1 — this file did not exist
// before). Pure function reading process.env, so per
// docs/rules/rule-testing.md rule 1 this needs a unit test in the same
// change as the loader itself. Mirrors wiki.config.test.ts's structure.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadAccountsConfig } from "../config/accounts.config.js";

/** A valid 32-byte AES-256-GCM key, standard base64 — computed rather than
 * hand-encoded, so its byte length is unambiguous to a reader. Every test
 * below that doesn't specifically exercise the encryption-key validation
 * itself stubs this, since `ACCOUNTS_SSO_ENABLED` defaults to `true`
 * (spec-sso.md), which now makes the key required at load time — see the
 * "ACCOUNTS_SSO_ENABLED / ACCOUNTS_OIDC_ENCRYPTION_KEY" describe block below
 * for the dedicated missing/malformed-key coverage this phase requires
 * (docs/plans/plan-sso-delivery.md Phase 2 Tests: "loadAccountsConfig()
 * rejects a missing/malformed ACCOUNTS_OIDC_ENCRYPTION_KEY at startup"). */
const VALID_OIDC_KEY = Buffer.alloc(32, 7).toString("base64");

describe("loadAccountsConfig", () => {
  // ACCOUNTS_SSO_ENABLED defaults `true` (spec-sso.md), which now makes
  // ACCOUNTS_OIDC_ENCRYPTION_KEY required at load time — every test in this
  // file that doesn't care about SSO specifically gets a valid default key
  // here, same as it already gets sensible defaults for every other
  // ACCOUNTS_* var it doesn't stub itself. The dedicated
  // "ACCOUNTS_SSO_ENABLED / ACCOUNTS_OIDC_ENCRYPTION_KEY" describe block
  // below overrides this per-test to exercise the missing/malformed/
  // sso-disabled cases directly.
  beforeEach(() => {
    vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", VALID_OIDC_KEY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to defaults when nothing is set (given a valid encryption key — required since ACCOUNTS_SSO_ENABLED defaults true)", () => {
    for (const name of [
      "ACCOUNTS_HTTP_PORT",
      "ACCOUNTS_HTTP_TRANSPORT_ENABLED",
      "ACCOUNTS_PUBLIC_SIGNUP_ENABLED",
      "ACCOUNTS_SESSION_TTL",
      "ACCOUNTS_INVITATION_TTL",
      "ACCOUNTS_PASSWORD_RESET_TTL",
      "ACCOUNTS_TRUSTED_PROXY_HOPS",
      "ACCOUNTS_SSO_ENABLED",
      "ACCOUNTS_OIDC_REDIRECT_BASE_URL",
      "ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK",
    ]) {
      vi.stubEnv(name, undefined);
    }
    vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", VALID_OIDC_KEY);

    expect(loadAccountsConfig()).toEqual({
      port: undefined,
      transportEnabled: true,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
      ssoEnabled: true,
      oidcEncryptionKey: Buffer.from(VALID_OIDC_KEY, "base64"),
      oidcRedirectBaseUrl: undefined,
      oidcAllowPrivateNetwork: false,
      oidcLoginAttemptPurgeIntervalMs: 300_000,
    });
  });

  it("parses every set ACCOUNTS_* var to its typed value, own namespace only", () => {
    vi.stubEnv("ACCOUNTS_HTTP_PORT", "3400");
    vi.stubEnv("ACCOUNTS_HTTP_TRANSPORT_ENABLED", "true");
    vi.stubEnv("ACCOUNTS_PUBLIC_SIGNUP_ENABLED", "true");
    vi.stubEnv("ACCOUNTS_SESSION_TTL", "1800000");
    vi.stubEnv("ACCOUNTS_INVITATION_TTL", "172800000");
    vi.stubEnv("ACCOUNTS_PASSWORD_RESET_TTL", "900000");
    vi.stubEnv("ACCOUNTS_TRUSTED_PROXY_HOPS", "2");
    vi.stubEnv("ACCOUNTS_SSO_ENABLED", "true");
    vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", VALID_OIDC_KEY);
    vi.stubEnv("ACCOUNTS_OIDC_REDIRECT_BASE_URL", "https://accounts.example.com/api/accounts/sso/callback");

    expect(loadAccountsConfig()).toEqual({
      port: 3400,
      transportEnabled: true,
      publicSignupEnabled: true,
      sessionTtlMs: 1_800_000,
      invitationTtlMs: 172_800_000,
      passwordResetTtlMs: 900_000,
      trustedProxyHops: 2,
      ssoEnabled: true,
      oidcEncryptionKey: Buffer.from(VALID_OIDC_KEY, "base64"),
      oidcRedirectBaseUrl: "https://accounts.example.com/api/accounts/sso/callback",
      oidcAllowPrivateNetwork: false,
      oidcLoginAttemptPurgeIntervalMs: 300_000,
    });
  });

  it("treats an empty ACCOUNTS_HTTP_PORT as unset — never port 0", () => {
    vi.stubEnv("ACCOUNTS_HTTP_PORT", "");

    expect(loadAccountsConfig().port).toBeUndefined();
  });

  it("fails fast with a clear error for a non-numeric ACCOUNTS_HTTP_PORT", () => {
    vi.stubEnv("ACCOUNTS_HTTP_PORT", "abc");

    expect(() => loadAccountsConfig()).toThrow(/ACCOUNTS_HTTP_PORT/);
  });

  describe("ACCOUNTS_HTTP_TRANSPORT_ENABLED (D9 kill switch — only the literal 'false' disables)", () => {
    it('disables only when set to exactly "false"', () => {
      vi.stubEnv("ACCOUNTS_HTTP_TRANSPORT_ENABLED", "false");

      expect(loadAccountsConfig().transportEnabled).toBe(false);
    });

    it("stays enabled for a typo'd value — a misconfigured flag must never silently disable the surface", () => {
      vi.stubEnv("ACCOUNTS_HTTP_TRANSPORT_ENABLED", "flase");

      expect(loadAccountsConfig().transportEnabled).toBe(true);
    });

    it('stays enabled for "0" — only the literal string "false" counts', () => {
      vi.stubEnv("ACCOUNTS_HTTP_TRANSPORT_ENABLED", "0");

      expect(loadAccountsConfig().transportEnabled).toBe(true);
    });

    it("stays enabled when unset", () => {
      vi.stubEnv("ACCOUNTS_HTTP_TRANSPORT_ENABLED", undefined);

      expect(loadAccountsConfig().transportEnabled).toBe(true);
    });
  });

  describe("ACCOUNTS_PUBLIC_SIGNUP_ENABLED (D5 signup gate — only the literal 'false' disables)", () => {
    it('disables only when set to exactly "false"', () => {
      vi.stubEnv("ACCOUNTS_PUBLIC_SIGNUP_ENABLED", "false");

      expect(loadAccountsConfig().publicSignupEnabled).toBe(false);
    });

    it("stays enabled for a typo'd value — a misconfigured flag must never silently disable signup", () => {
      vi.stubEnv("ACCOUNTS_PUBLIC_SIGNUP_ENABLED", "False");

      expect(loadAccountsConfig().publicSignupEnabled).toBe(true);
    });

    it("stays enabled when unset", () => {
      vi.stubEnv("ACCOUNTS_PUBLIC_SIGNUP_ENABLED", undefined);

      expect(loadAccountsConfig().publicSignupEnabled).toBe(true);
    });
  });

  describe("ACCOUNTS_SSO_ENABLED / ACCOUNTS_OIDC_ENCRYPTION_KEY (spec-sso.md 'Composition root wiring')", () => {
    it('disables only when set to exactly "false" — same enabledUnlessLiterallyFalse semantics as transportEnabled/publicSignupEnabled', () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "false");
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", undefined);

      expect(loadAccountsConfig().ssoEnabled).toBe(false);
    });

    it("stays enabled for a typo'd value — a misconfigured flag must never silently disable SSO", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "Flase");

      expect(loadAccountsConfig().ssoEnabled).toBe(true);
    });

    it("is off when nothing about SSO is configured, so an existing install still boots", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", undefined);
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", undefined);
      vi.stubEnv("ACCOUNTS_OIDC_REDIRECT_BASE_URL", undefined);

      expect(loadAccountsConfig().ssoEnabled).toBe(false);
    });

    it("is on when unset but a key is configured", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", undefined);
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", VALID_OIDC_KEY);

      expect(loadAccountsConfig().ssoEnabled).toBe(true);
    });

    it("decodes a valid standard-base64 32-byte key", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "true");
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", VALID_OIDC_KEY);

      const key = loadAccountsConfig().oidcEncryptionKey;
      expect(key).toBeInstanceOf(Buffer);
      expect(key?.length).toBe(32);
      expect(key?.equals(Buffer.from(VALID_OIDC_KEY, "base64"))).toBe(true);
    });

    it("fails fast when ssoEnabled is true and the key is missing", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "true");
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", undefined);

      expect(() => loadAccountsConfig()).toThrow(/ACCOUNTS_OIDC_ENCRYPTION_KEY is required/);
    });

    it("fails fast when ssoEnabled is true and the key is the wrong length once decoded", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "true");
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", Buffer.alloc(16, 1).toString("base64")); // 16 bytes, not 32

      expect(() => loadAccountsConfig()).toThrow(/exactly 32 bytes/);
    });

    it("does NOT require the key when ssoEnabled is false — an operator who opted out isn't forced to provision one", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "false");
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", undefined);

      expect(() => loadAccountsConfig()).not.toThrow();
      expect(loadAccountsConfig().oidcEncryptionKey).toBeUndefined();
    });

    it("still fails fast on a malformed (present but wrong-length) key even when ssoEnabled is false — a present value is always an authoring mistake worth surfacing", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "false");
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", Buffer.alloc(16, 1).toString("base64"));

      expect(() => loadAccountsConfig()).toThrow(/exactly 32 bytes/);
    });

    it("passes ACCOUNTS_OIDC_REDIRECT_BASE_URL through unvalidated (Phase 4's own concern)", () => {
      vi.stubEnv("ACCOUNTS_OIDC_REDIRECT_BASE_URL", "https://accounts.example.com/api/accounts/sso/callback");

      expect(loadAccountsConfig().oidcRedirectBaseUrl).toBe("https://accounts.example.com/api/accounts/sso/callback");
    });

    it("leaves oidcRedirectBaseUrl undefined when unset", () => {
      vi.stubEnv("ACCOUNTS_OIDC_REDIRECT_BASE_URL", undefined);

      expect(loadAccountsConfig().oidcRedirectBaseUrl).toBeUndefined();
    });

    it("defaults oidcLoginAttemptPurgeIntervalMs to 5 minutes when unset", () => {
      vi.stubEnv("ACCOUNTS_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS", undefined);

      expect(loadAccountsConfig().oidcLoginAttemptPurgeIntervalMs).toBe(300_000);
    });

    it("parses ACCOUNTS_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS when set", () => {
      vi.stubEnv("ACCOUNTS_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS", "60000");

      expect(loadAccountsConfig().oidcLoginAttemptPurgeIntervalMs).toBe(60_000);
    });
  });

  it.each([
    ["true", true],
    ["TRUE", false],
    ["1", false],
    ["", false],
    [undefined, false],
  ])("reads ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK=%j as %j: only the literal \"true\" enables", (raw, expected) => {
    vi.stubEnv("ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK", raw);

    expect(loadAccountsConfig().oidcAllowPrivateNetwork).toBe(expected);
  });
});
