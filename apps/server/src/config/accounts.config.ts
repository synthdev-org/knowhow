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
}

function numberOrDefault(raw: string | undefined, fallback: number): number {
  return raw === undefined || raw.trim() === "" ? fallback : Number(raw);
}

export function loadAccountsConfig(): AccountsConfig {
  return {
    port: parseOptionalPort("ACCOUNTS_HTTP_PORT", process.env.ACCOUNTS_HTTP_PORT),
    transportEnabled: enabledUnlessLiterallyFalse(process.env.ACCOUNTS_HTTP_TRANSPORT_ENABLED),
    publicSignupEnabled: enabledUnlessLiterallyFalse(process.env.ACCOUNTS_PUBLIC_SIGNUP_ENABLED),
    sessionTtlMs: numberOrDefault(process.env.ACCOUNTS_SESSION_TTL, DEFAULT_SESSION_TTL_MS),
    invitationTtlMs: numberOrDefault(process.env.ACCOUNTS_INVITATION_TTL, DEFAULT_INVITATION_TTL_MS),
    passwordResetTtlMs: numberOrDefault(process.env.ACCOUNTS_PASSWORD_RESET_TTL, DEFAULT_PASSWORD_RESET_TTL_MS),
    trustedProxyHops: numberOrDefault(process.env.ACCOUNTS_TRUSTED_PROXY_HOPS, DEFAULT_TRUSTED_PROXY_HOPS),
  };
}
