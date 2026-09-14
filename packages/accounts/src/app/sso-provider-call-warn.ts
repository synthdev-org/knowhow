import { TimeoutError } from "@knowhow/timeouts";

// Shared structured-warn helper for every bounded `SsoProvider` call site's catch block in this
// package (configure-oidc.ts, update-oidc-config.ts, disable-oidc.ts, get-oidc-config.ts,
// login.ts, resolve-login-method.ts, complete-oidc-login.ts) — previously hand-copied
// verbatim seven times (the timeout-vs-non-timeout branch, and the warn call itself), already
// drifting once (disable-oidc.ts/login.ts/resolve-login-method.ts's own non-timeout branch was
// independently added as a fix after the other files already had it — code-review finding, fixed
// 2026-09-10). Design principle 5 (spec-tier1-sso-extraction-port.md) says no `SsoProvider`
// method should ever throw, but architecture rule 12 ("port calls must be handled like remote
// calls") means every call site must not simply trust that guarantee — a synchronously-throwing
// or promise-rejecting plugin must still degrade safely (the caller's own typed fallback) rather
// than propagate an unhandled rejection; this helper only owns the logging, never the fallback
// value, since that genuinely differs per call site's own result type.
export function warnSsoProviderFailure(method: string, tenantId: string | undefined, err: unknown): void {
  if (err instanceof TimeoutError) {
    console.warn("accounts: ssoProvider call timed out", { method, tenantId });
    return;
  }
  console.warn("accounts: ssoProvider call failed", { method, tenantId, error: err instanceof Error ? err.message : String(err) });
}
