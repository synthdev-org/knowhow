// Shared timeout budget for every bounded `SsoProvider` port call across this
// module's app-layer use cases (login.ts, resolve-login-method.ts,
// configure-oidc.ts, update-oidc-config.ts, disable-oidc.ts, get-oidc-config.ts,
// complete-oidc-login.ts) — previously redeclared identically in each file
// (code-review finding, fixed 2026-09-10), same drift risk architecture.md's
// "Documented exceptions" precedent for lazy-load/framing/cursor-codec warns
// about. Paired with `withTimeout`/`TimeoutError` from `@knowhow/timeouts`.
export const DEFAULT_SSO_PROVIDER_TIMEOUT_MS = 3000;
