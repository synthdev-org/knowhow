// Shared typed error every bounded `SsoProvider` call site in this module throws on a
// non-"ok" outcome (spec-tier1-sso-extraction-port.md Design principle 5/6; architecture rule
// 12 — "port calls must be handled like remote calls"). Previously three IDENTICALLY-NAMED but
// independently declared classes (configure-oidc.ts, update-oidc-config.ts, disable-oidc.ts) —
// an `instanceof` check after importing from the "wrong" one of the three would silently fail
// (code-review finding, fixed 2026-09-10).
export class SsoProviderUnavailableError extends Error {
  constructor(
    readonly tenantId: string,
    readonly reason?: string,
    readonly detail?: string,
  ) {
    super(`SSO provider unavailable for tenant ${tenantId}${reason ? ` (reason: ${reason})` : ""}${detail ? `: ${detail}` : ""}`);
    this.name = "SsoProviderUnavailableError";
  }
}
