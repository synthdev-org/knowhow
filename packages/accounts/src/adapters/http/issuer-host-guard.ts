// SSRF mitigation for the admin-supplied `issuer` URL (plan-sso-delivery.md
// Phase 2 Assumptions — "a malicious or compromised admin session could
// otherwise point [issuer] at internal infrastructure ... a privilege
// escalation from tenant-scoped admin to host/infra network
// reconnaissance"). `oidc-client-http.ts`'s constructor takes this as an
// injectable predicate: production wiring uses
// {@link isAllowedIssuerHostInProduction} below; tests construct the adapter
// with a permissive predicate so a local mock server (bound to 127.0.0.1)
// keeps working (same test-vs-production adapter construction split every
// other accounts/adapters class already uses).
//
// EXTRACTED (docs/plans/plan-complete-wiki.md Phase 5 — "fixes a
// plan-review code-reuse finding") into `packages/net-guards/` once a
// second real consumer (wiki/'s Confluence export `baseUrl` guard) needed
// the exact same check. This file is now a thin, behavior-preserving
// re-export shim — the actual DNS-resolve-all-addresses/RFC1918/loopback/
// link-local/multicast logic lives in `@knowhow/net-guards`'s
// `base-url-guard.ts`; see that file's own header comment for the full
// reasoning (including the residual DNS-rebinding gap, unchanged). This
// file's own tests (`issuer-host-guard.test.ts`) are unmodified and keep
// passing against this re-export, proving the extraction changed nothing
// observable for this module's callers.
export { isAllowedHostInProduction as isAllowedIssuerHostInProduction, type IsAllowedHost as IsAllowedIssuerHost } from "@knowhow/net-guards";
