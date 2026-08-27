// The AUTHENTICATION axis for wiki/adapters/http (plan-phase-6.md "7. The
// HTTP edge + WikiRequestResolver"), the exact mirror of mcp-server/'s own
// domain/auth-error.ts (`McpAuthError`) — deliberately the SAME shape and
// httpStatus mapping, since both transports resolve a `Credential` via the
// same frozen `IdentityResolver` port and must fail the SAME way before any
// downstream port call (`WikiContent`/`search/app` here; `search/app` there).
//
// wiki/'s own upfront ingressKey -> tenantId lookup (edge.ts, needed to
// source `wiki.tenant_config.access_level` BEFORE the `Credential` can even
// be built — architecture rule 11, identity/ must not read wiki/'s schema)
// also throws this same error for a miss/inactive/unconfigured tenant,
// before `identityResolver.resolve()` is even called — see edge.ts's own
// header comment for why that duplication is the accepted, minimal way to
// satisfy the "fixedAccessLevel supplied by wiki/, never looked up by
// identity/" rule without inventing a new cross-module port for it.
//
// `"go_live_pending"` (plan-compliance gap-fix, spec-wiki.md FR7: "Until
// [the go-live gate is satisfied], that tenant is queryable in dry-run/
// preview only") is a THIRD reason, wiki/-only — never a value
// `IdentityResolver.resolve()` itself returns (identity/'s `Resolved`
// failure union stays exactly `'unauthenticated' | 'tenant_unusable'`; this
// is a post-authentication, wiki-owned business rule, checked in edge.ts
// against `wiki.tenant_config.status` AFTER the ingress lookup succeeds).
// v1 has no rendered preview UI (spec-wiki.md OQ5, still explicitly
// deferred) and FR7's own point 6 says structural diffs are surfaced via
// the SAME admin-action delivery mechanism as FR9 (see
// ../../tooling/wiki-admin-cli.ts) — so the public HTTP surface simply
// rejects a go-live-pending tenant's requests outright, rather than serving
// a half-built "preview mode" nothing in this codebase renders yet.
export class WikiAuthError extends Error {
  constructor(readonly reason: "unauthenticated" | "tenant_unusable" | "go_live_pending") {
    super(`wiki/adapters/http auth failed: ${reason}`);
    this.name = "WikiAuthError";
  }

  /** The transport status code this failure maps to — identical convention to mcp-server's McpAuthError for the two identity-sourced reasons; `go_live_pending` reuses 403 (the caller IS the right tenant, but that tenant isn't servable yet — the same "authenticated but not permitted" shape as `tenant_unusable`). */
  get httpStatus(): 401 | 403 {
    return this.reason === "unauthenticated" ? 401 : 403;
  }
}
