// Thin adapter over `@knowhow/net-guards` (docs/plans/plan-complete-wiki.md
// Phase 5) — mirrors `webhook-signing-secret-cipher.ts`'s own
// thin-adapter-over-shared-primitive convention: the actual DNS-resolve/
// private-range check lives entirely in `@knowhow/net-guards`; this file
// only adapts it to this module's own escape-hatch config knob.
//
// Injected into `ConfluenceWriteClient` the same way `HttpOidcClient`
// injects its own `isAllowedIssuerHost` guard
// (packages/accounts/src/adapters/http/oidc-client-http.ts) — re-checked
// before every outbound write call that class makes, never cached.
//
// Reusing the OIDC-issuer guard's reject-all-private-addresses policy
// verbatim is a real trust-boundary tension worth naming explicitly (a
// `plan-review` finding, pass 2), not silently inherited: self-hosted
// enterprise Confluence instances commonly live on private network
// addresses by design, so the same policy that correctly protects an
// admin-supplied OIDC issuer could make this feature non-functional for a
// realistic self-hosted deployment. Resolved by an explicit, off-by-default
// escape hatch — `WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK` (default
// `false`, matching the strict default everywhere else this guard is used)
// — rather than either silently keeping the stricter public-only policy or
// silently loosening it for everyone.
//
// `allowPrivateNetwork` is resolved ONCE, from that env var, by the
// composition root's config loader (a later phase,
// apps/server/src/config/wiki.config.ts) and passed in here as a plain
// boolean — this file never reads `process.env` itself (architecture rule
// 13).
import { isAllowedHostInProduction, type IsAllowedHost } from "@knowhow/net-guards";

export type IsAllowedConfluenceBaseUrl = IsAllowedHost;

/** Production factory — see this file's header comment for
 *  `allowPrivateNetwork`'s origin and reasoning. */
export function isAllowedConfluenceBaseUrlInProduction(allowPrivateNetwork: boolean): IsAllowedConfluenceBaseUrl {
  return (url: URL) => isAllowedHostInProduction(url, { allowPrivateNetwork });
}
