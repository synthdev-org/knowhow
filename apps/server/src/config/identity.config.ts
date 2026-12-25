// Config namespace: IDENTITY_* (docs/plans/plan-phase-0.md §D3; architecture
// rule 13 — reads only its own module's env vars).
//
// Phase 0 stub: `identity/`'s `ApiKeyResolver` credential adapter
// (spec-identity.md) is not implemented yet — only the header-name knob it
// will need is surfaced today.

// IDENTITY_OAUTH_ENABLED (docs/plans/plan-oidc-machine-credentials.md
// Phase 1; PRD NFR "Rollout & release safety") — the OAuth/OIDC machine-
// credential path's kill switch. Deliberately on the `=== "true"`
// default-OFF convention (ENRICHMENT_ENABLED's pattern), NOT the more
// common `enabledUnlessLiterallyFalse` default-ON convention every other
// per-feature flag in this file's sibling configs (CONNECTORS_WEBHOOK_ENABLED,
// SEARCH_RERANK_ENABLED) uses — the PRD's Rollout NFR requires real-
// external-IdP validation "before flipping the flag on by default in
// production"; a default of `false` is the only value consistent with that
// being a precondition rather than a retroactive check. Flipping to `true`
// in production is a deliberate, separate operational step, not this
// phase's concern.

// IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED (docs/plans/plan-rag-gaps-2026-12.md Phase 7) — read-side kill
// switch for api_key default scopes. Default ON; the literal "false" makes the resolver leave
// `Principal.scopes` unset, so rollback restores prior ranking even for keys already carrying a default.

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";

export interface IdentityConfig {
  apiKeyHeader?: string;
  oauthEnabled: boolean;
  credentialDefaultScopesEnabled: boolean;
}

export function loadIdentityConfig(): IdentityConfig {
  return {
    apiKeyHeader: process.env.IDENTITY_API_KEY_HEADER,
    oauthEnabled: process.env.IDENTITY_OAUTH_ENABLED === "true",
    credentialDefaultScopesEnabled: enabledUnlessLiterallyFalse(process.env.IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED),
  };
}
