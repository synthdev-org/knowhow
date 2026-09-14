// Unit coverage for the accounts/ config loader
// (docs/plans/plan-management-plane.md WP1 — this file did not exist
// before). Pure function reading process.env, so per
// docs/rules/rule-testing.md rule 1 this needs a unit test in the same
// change as the loader itself. Mirrors wiki.config.test.ts's structure.
//
// ACCOUNTS_OIDC_ENCRYPTION_KEY coverage removed (plan-knowhow-phase-3.md
// Phase 5's "Contract step" bullet retires it — accounts.config.ts no
// longer reads or validates this var at all; see that file's own header
// comment).

import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAccountsConfig } from "../config/accounts.config.js";

describe("loadAccountsConfig", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("falls back to defaults when nothing is set", () => {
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
    ]) {
      vi.stubEnv(name, undefined);
    }

    expect(loadAccountsConfig()).toEqual({
      port: undefined,
      transportEnabled: true,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
      ssoEnabled: true,
      oidcRedirectBaseUrl: undefined,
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
      oidcRedirectBaseUrl: "https://accounts.example.com/api/accounts/sso/callback",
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

  describe("ACCOUNTS_SSO_ENABLED (spec-sso.md 'Composition root wiring')", () => {
    it('disables only when set to exactly "false" — same enabledUnlessLiterallyFalse semantics as transportEnabled/publicSignupEnabled', () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "false");

      expect(loadAccountsConfig().ssoEnabled).toBe(false);
    });

    it("stays enabled for a typo'd value — a misconfigured flag must never silently disable SSO", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "Flase");

      expect(loadAccountsConfig().ssoEnabled).toBe(true);
    });

    it("stays enabled when unset (default true)", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", undefined);

      expect(loadAccountsConfig().ssoEnabled).toBe(true);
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

  describe("ACCOUNTS_OIDC_ENCRYPTION_KEY (retired)", () => {
    it("is never read — setting it has no effect and loadAccountsConfig() never throws because of it", () => {
      vi.stubEnv("ACCOUNTS_SSO_ENABLED", "true");
      vi.stubEnv("ACCOUNTS_OIDC_ENCRYPTION_KEY", "not-a-valid-key-at-all");

      expect(() => loadAccountsConfig()).not.toThrow();
      expect("oidcEncryptionKey" in loadAccountsConfig()).toBe(false);
    });
  });
});
