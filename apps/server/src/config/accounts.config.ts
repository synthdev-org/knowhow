// Config namespace: ACCOUNTS_* only (architecture rule 13 — this loader
// reads only its own module's env vars, never commingled with another
// module's namespace, mirroring wiki.config.ts's own convention).
//
// This file does not exist before
// docs/plans/plan-management-plane.md WP1 ("apps/server/src/config/
// accounts.config.ts... Not built. No accounts config loader exists
// anywhere.").
//
// Two flags here (`transportEnabled`/`publicSignupEnabled`) deliberately
// parse as `raw !== "false"` rather than this repo's more common
// `raw === "true"` idiom: both default to `true` (D9 kill-switch / D5
// signup-gate decisions), and only the literal string `"false"` may turn
// either off — a typo'd env value (`"flase"`, `"0"`, an empty string) must
// leave the surface UP, never silently disable it. `transportEnabled` backs
// `ACCOUNTS_HTTP_TRANSPORT_ENABLED`; `publicSignupEnabled` backs
// `ACCOUNTS_PUBLIC_SIGNUP_ENABLED`, gating `POST /register` with a `404`
// (never `403`) when off (D5).
//
// TTL defaults mirror the values already exercised throughout
// packages/accounts' own use-case unit tests and
// apps/server/src/__tests__/accounts-management.integration.test.ts's
// `SESSION_TTL_MS`/`INVITATION_TTL_MS` constants (spec-accounts.md
// "Composition root wiring": "config values with sensible defaults, not
// spec-fixed numbers") — this loader's job is only to surface an env-var
// override path for them, never to re-decide the numbers.

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";
import { parseOptionalPort } from "./parse-port.js";

const DEFAULT_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_INVITATION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEFAULT_PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour
const DEFAULT_TRUSTED_PROXY_HOPS = 1;
// docs/plans/plan-sso-delivery.md Phase 4 — how often the OidcLoginAttemptPurgeScheduler
// sweeps expired accounts.oidc_login_attempt rows (Security review's own
// resource-exhaustion mitigation for a fully unauthenticated POST /sso/start).
const DEFAULT_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// spec-sso.md "Composition root wiring" (plan-sso-delivery.md Phase 2) — the
// AES-256-GCM key backing OidcClientSecretCipher must decode (standard, NOT
// URL-safe, base64 — Node's `Buffer.from(key, "base64")` default) to exactly
// this many bytes. Generate one with `openssl rand -base64 32`.
const OIDC_ENCRYPTION_KEY_BYTES = 32;

export interface AccountsConfig {
  /** accounts/adapters/http's own dedicated HTTP server port (mirrors WIKI_HTTP_PORT/MCP_SERVER_PORT). */
  port?: number;
  /** ACCOUNTS_HTTP_TRANSPORT_ENABLED — D9 kill switch. Boot-time read only; toggling requires a process restart. */
  transportEnabled: boolean;
  /** ACCOUNTS_PUBLIC_SIGNUP_ENABLED — D5. Disabled means `POST /register` answers 404, not 403. */
  publicSignupEnabled: boolean;
  /** ACCOUNTS_SESSION_TTL, in milliseconds. */
  sessionTtlMs: number;
  /** ACCOUNTS_INVITATION_TTL, in milliseconds. */
  invitationTtlMs: number;
  /** ACCOUNTS_PASSWORD_RESET_TTL, in milliseconds. */
  passwordResetTtlMs: number;
  /** ACCOUNTS_TRUSTED_PROXY_HOPS — client-ip.ts's (WP3) trust-boundary depth. 0 = use the raw socket address (local dev, no proxy in front). */
  trustedProxyHops: number;
  /** ACCOUNTS_SSO_ENABLED (default `true`, spec-sso.md "Composition root
   * wiring") — the rollout kill switch for this repo's whole SSO surface.
   * When `false`, main.ts does not construct any of the four OIDC-config use
   * cases and the oidc-config routes answer `404` (see
   * `AccountsServerDeps.configureOidc`'s own doc comment in `@knowhow/
   * accounts`). Same `enabledUnlessLiterallyFalse` semantics as
   * `transportEnabled`/`publicSignupEnabled` above — only the literal string
   * `"false"` disables. */
  ssoEnabled: boolean;
  /** ACCOUNTS_OIDC_ENCRYPTION_KEY, decoded from standard base64 — the
   * AES-256-GCM key backing `OidcClientSecretCipher`. `undefined` only when
   * `ssoEnabled` is `false` (the env var is simply unneeded then); when
   * `ssoEnabled` is `true`, `loadAccountsConfig()` fails fast at startup if
   * this is missing or does not decode to exactly 32 bytes — see
   * `loadOidcEncryptionKey` below. */
  oidcEncryptionKey?: Buffer;
  /** ACCOUNTS_OIDC_REDIRECT_BASE_URL — fixes the exact callback URL
   * registered with every tenant's IdP (spec-sso.md NFR "Security" —
   * "never caller-supplied, closing the open-redirect/IdP-mixup class of
   * attack"). Not read or validated by anything this phase builds — Phase
   * 4's `StartOidcLogin`/`buildAuthorizeUrl` is this field's first real
   * consumer; carried through here now only because this phase owns
   * `accounts.config.ts`'s namespace. */
  oidcRedirectBaseUrl?: string;
  /** ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK — default `false`; only the literal
   *  `"true"` enables. Lets an IdP sit on a private address, for every tenant:
   *  single-company installs only (spec-sso.md amendment P7). */
  oidcAllowPrivateNetwork: boolean;
  /** ACCOUNTS_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS (plan-sso-delivery.md
   *  Phase 4) — the `OidcLoginAttemptPurgeScheduler`'s own tick interval,
   *  started/stopped inside `main.ts`'s `ssoEnabled` sub-gate. */
  oidcLoginAttemptPurgeIntervalMs: number;
}

/** ssoEnabled is required because a missing/malformed key must be a
 * startup-time failure ONLY when the surface it backs is actually going to
 * be wired (mirrors this phase's own `if (accountsConfig.ssoEnabled)`
 * sub-gate in main.ts) — an operator who has explicitly opted out via
 * `ACCOUNTS_SSO_ENABLED=false` must not be forced to also provision an
 * encryption key for a feature they turned off. A malformed (present but
 * wrong-length) key still fails fast regardless of `ssoEnabled`, though —
 * that is always an authoring mistake worth surfacing immediately, not
 * something silently ignored just because the flag happens to be off today. */
function loadOidcEncryptionKey(ssoEnabled: boolean): Buffer | undefined {
  const raw = process.env.ACCOUNTS_OIDC_ENCRYPTION_KEY;
  if (raw === undefined || raw.trim() === "") {
    if (ssoEnabled) {
      throw new Error(
        'ACCOUNTS_OIDC_ENCRYPTION_KEY is required when ACCOUNTS_SSO_ENABLED is not "false" — generate one with `openssl rand -base64 32`',
      );
    }
    return undefined;
  }

  const decoded = Buffer.from(raw, "base64");
  if (decoded.length !== OIDC_ENCRYPTION_KEY_BYTES) {
    throw new Error(
      `ACCOUNTS_OIDC_ENCRYPTION_KEY must decode (standard base64) to exactly ${OIDC_ENCRYPTION_KEY_BYTES} bytes, got ${decoded.length} — generate one with \`openssl rand -base64 32\``,
    );
  }
  return decoded;
}

function numberOrDefault(raw: string | undefined, fallback: number): number {
  return raw === undefined || raw.trim() === "" ? fallback : Number(raw);
}

export function loadAccountsConfig(): AccountsConfig {
  // An install that never configured SSO must still boot: it stays off until a
  // key or redirect URL is set (or ACCOUNTS_SSO_ENABLED is set explicitly).
  const ssoEnabled =
    enabledUnlessLiterallyFalse(process.env.ACCOUNTS_SSO_ENABLED) &&
    [process.env.ACCOUNTS_SSO_ENABLED, process.env.ACCOUNTS_OIDC_ENCRYPTION_KEY, process.env.ACCOUNTS_OIDC_REDIRECT_BASE_URL].some(
      (value) => value !== undefined && value.trim() !== "",
    );

  return {
    port: parseOptionalPort("ACCOUNTS_HTTP_PORT", process.env.ACCOUNTS_HTTP_PORT),
    transportEnabled: enabledUnlessLiterallyFalse(process.env.ACCOUNTS_HTTP_TRANSPORT_ENABLED),
    publicSignupEnabled: enabledUnlessLiterallyFalse(process.env.ACCOUNTS_PUBLIC_SIGNUP_ENABLED),
    sessionTtlMs: numberOrDefault(process.env.ACCOUNTS_SESSION_TTL, DEFAULT_SESSION_TTL_MS),
    invitationTtlMs: numberOrDefault(process.env.ACCOUNTS_INVITATION_TTL, DEFAULT_INVITATION_TTL_MS),
    passwordResetTtlMs: numberOrDefault(process.env.ACCOUNTS_PASSWORD_RESET_TTL, DEFAULT_PASSWORD_RESET_TTL_MS),
    trustedProxyHops: numberOrDefault(process.env.ACCOUNTS_TRUSTED_PROXY_HOPS, DEFAULT_TRUSTED_PROXY_HOPS),
    ssoEnabled,
    oidcEncryptionKey: loadOidcEncryptionKey(ssoEnabled),
    oidcRedirectBaseUrl: process.env.ACCOUNTS_OIDC_REDIRECT_BASE_URL,
    oidcAllowPrivateNetwork: process.env.ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK === "true",
    oidcLoginAttemptPurgeIntervalMs: numberOrDefault(
      process.env.ACCOUNTS_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS,
      DEFAULT_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS,
    ),
  };
}
