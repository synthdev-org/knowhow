// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module reaches identity/ only through
// these names, never by deep-importing a file under domain/ app/ adapters/.

export type { AccessLevel, Principal } from "./domain/principal.js";
export type { Credential } from "./domain/credential.js";
export type { IdentityResolver, Resolved } from "./domain/identity-resolver.js";
export type { ApiKeyRecord, ApiKeyStatus, ApiKeyStore } from "./domain/api-key-store.js";
export { hashApiKeyToken } from "./domain/hash-token.js";
export {
  InvalidDefaultScopesError,
  MAX_DEFAULT_SCOPES,
  MAX_DEFAULT_SCOPE_LENGTH,
  normalizeDefaultScopes,
} from "./domain/default-scopes.js";

export { ApiKeyResolver, type ApiKeyResolverOptions } from "./app/api-key-resolver.js";

export { PgApiKeyStore } from "./adapters/postgres/pg-api-key-store.js";
export type { PgClient } from "./adapters/postgres/pg-client.js";

// Additive management use case (docs/plans/plan-phase-4.md "Additive
// management use cases") — mints a real identity.api_key row bound to a
// given tenant and returns the RAW token (the only place it is ever
// visible), so consumers (the M2 E2E) never need raw SQL against this
// module's internals (rule-testing rule 8). Additive to the already-frozen
// IdentityResolver port above — a new port/class, not a signature change.
export type { ApiKeyIssuer, IssuedApiKey, IssueApiKeyInput } from "./domain/api-key-issuer.js";
export { PgApiKeyIssuer } from "./adapters/postgres/pg-api-key-issuer.js";
export type { PgConnection, PgPool, PgPoolClient } from "./adapters/postgres/pg-pool.js";
export { IssueApiKey, type IssueApiKeyDeps } from "./app/issue-api-key.js";

// Phase 6 — WikiRequestResolver credential adapter (docs/plans/plan-phase-6.md
// "7. The HTTP edge + WikiRequestResolver"; spec-identity.md "(b) Wiki
// request-resolution adapter"). Additive to the already-frozen
// IdentityResolver port — a new resolver implementation, not a signature
// change. The identity.wiki_ingress table + resolve_wiki_ingress function it
// resolves through shipped in Phase 1 (seam H).
export { hashWikiSharedSecret } from "./domain/hash-token.js";
export type {
  WikiIngressRecord,
  WikiIngressStatus,
  WikiIngressStore,
} from "./domain/wiki-ingress-store.js";
export { PgWikiIngressStore } from "./adapters/postgres/pg-wiki-ingress-store.js";
export { WikiRequestResolver } from "./app/wiki-request-resolver.js";

// Phase 6 — WikiIngressIssuer management use case (mirrors ApiKeyIssuer/
// IssueApiKey above exactly): mints a real identity.wiki_ingress row bound
// to a tenant, so a caller (the Phase 6 wiki system E2E) never needs raw SQL
// against this module's internals (rule-testing rule 8). Additive — a new
// port/class, not a change to the already-frozen IdentityResolver port.
export type { ProvisionWikiIngressInput, ProvisionedWikiIngress, WikiIngressIssuer } from "./domain/wiki-ingress-issuer.js";
export { PgWikiIngressIssuer } from "./adapters/postgres/pg-wiki-ingress-issuer.js";
export { ProvisionWikiIngress, type ProvisionWikiIngressDeps } from "./app/provision-wiki-ingress.js";

// Additive sibling ports to ApiKeyIssuer (spec-accounts.md "Required
// amendments to other specs — APPLIED" #2, amending spec-identity.md's
// Non-goals: "management use cases for issue/revoke"). `accounts/` is the
// first real caller — it authorizes, then calls straight through to these
// ports, never touching `identity.api_key` directly (rule 11). Additive to
// the already-frozen IdentityResolver/ApiKeyIssuer ports — new ports/classes,
// not a signature change to either.
export type { ApiKeyLister, ApiKeySummary } from "./domain/api-key-lister.js";
export type { ApiKeyRevoker } from "./domain/api-key-revoker.js";
export { PgApiKeyLister } from "./adapters/postgres/pg-api-key-lister.js";
export { PgApiKeyRevoker } from "./adapters/postgres/pg-api-key-revoker.js";

// Phase 1a — webhook_token credential (plan-deliver-webhook-connector.md
// "Phase 1a"; spec-webhook-connector.md "Auth — the webhook token is an
// identity/ credential" — decision 1). Additive to the already-frozen
// `Credential`/`IdentityResolver`/`ApiKeyIssuer`-shaped ports above — a new
// `Credential` variant, a new resolver implementing the existing
// `IdentityResolver` port, and a new issue/list/revoke trio sibling to
// `ApiKeyIssuer`/`ApiKeyLister`/`ApiKeyRevoker` — not a signature change to
// any of them. `connectors/webhook/` (Phase 2) and `accounts/app` (Phase 3)
// are this trio's only intended consumers (architecture rule 14).
export type {
  WebhookTokenRecord,
  WebhookTokenStatus,
  WebhookTokenStore,
} from "./domain/webhook-token-store.js";
export { hashWebhookToken } from "./domain/hash-token.js";
export { WebhookTokenResolver } from "./app/webhook-token-resolver.js";
export { PgWebhookTokenStore } from "./adapters/postgres/pg-webhook-token-store.js";

export type {
  IssueWebhookTokenInput,
  IssuedWebhookToken,
  WebhookTokenIssuer,
} from "./domain/webhook-token-issuer.js";
export { PgWebhookTokenIssuer } from "./adapters/postgres/pg-webhook-token-issuer.js";

export type { WebhookTokenLister, WebhookTokenSummary } from "./domain/webhook-token-lister.js";
export { PgWebhookTokenLister } from "./adapters/postgres/pg-webhook-token-lister.js";

export type { WebhookTokenRevoker } from "./domain/webhook-token-revoker.js";
export { PgWebhookTokenRevoker } from "./adapters/postgres/pg-webhook-token-revoker.js";

// Phase 1 — OAuth/OIDC adapter for machine credentials
// (docs/plans/plan-oidc-machine-credentials.md Phase 1;
// spec-oidc-machine-credentials.md). Additive to the already-frozen
// Credential/IdentityResolver ports — a new Credential variant, a new
// resolver implementing the existing IdentityResolver port, and a new
// register/list/revoke trio sibling to ApiKeyIssuer/Lister/Revoker — not a
// signature change to any of them. `mcp-server/`'s composition-root
// `DispatchingIdentityResolver` (Phase 2) and `accounts/app` (Phase 3) are
// this trio's only intended consumers (architecture rule 14).
export { canonicalizeIssuer } from "./domain/oauth-client.js";
export type { OAuthClientRecord, OAuthClientStatus, RegisterOAuthClientInput } from "./domain/oauth-client.js";
export type { OAuthTokenVerifier, VerifiedOAuthToken } from "./domain/oauth-token-verifier.js";
export type { OAuthClientStore } from "./domain/oauth-client-store.js";
export type { OAuthClientWriter } from "./domain/oauth-client-writer.js";
export type { OAuthClientRegistrar, RegisterOutcome } from "./domain/oauth-client-registrar.js";
export type { OAuthClientLister } from "./domain/oauth-client-lister.js";
export type { OAuthClientRevoker } from "./domain/oauth-client-revoker.js";
export type { DiscoveryFailureReason, OAuthIssuerDiscoverer } from "./domain/oauth-issuer-discoverer.js";

export type { Counter } from "./app/metrics-counter.js";
export { OAuthResolver } from "./app/oauth-resolver.js";
export { RegisterOAuthClient } from "./app/register-oauth-client.js";

export { JwksOAuthTokenVerifier } from "./adapters/http/jwks-oauth-token-verifier.js";
export { PgOAuthClientStore } from "./adapters/postgres/pg-oauth-client-store.js";
export { PgOAuthClientLister } from "./adapters/postgres/pg-oauth-client-lister.js";
export { PgOAuthClientRevoker } from "./adapters/postgres/pg-oauth-client-revoker.js";

// Phase 2 — composition-root fan-out for IdentityResolver
// (docs/plans/plan-oidc-machine-credentials.md Phase 2). Additive: routes a
// Credential to the sub-resolver registered for its kind; holds no branching
// logic of its own. apps/server/src/main.ts (d.2c) is its only intended
// consumer (architecture rule 14) — omitting this export would force main.ts
// into a deep import past identity/'s declared public surface (a
// `plan-review` finding on Phase 1's DispatchingIdentityResolver, fixed here
// by not repeating it).
export { DispatchingIdentityResolver } from "./app/dispatching-identity-resolver.js";

// Phase 2 of docs/plans/plan-agent-notes.md — the agent_note_key credential
// (spec-agent-notes.md D8/D13/D14): resolver, store and the
// issue/list/revoke/revoke-all management ports. accounts/app wraps the
// management ports; agent-notes (Phase 3) consumes the resolver.
export { hashAgentKey } from "./domain/hash-token.js";
export { MEMBER_GROUP_LOOKUP_CAP, type MemberGroupLookup, type MemberGroupLookupOutcome } from "./domain/member-group-lookup.js";
export { AGENT_KEY_PREFIX } from "./domain/agent-key-store.js";
export type { AgentKeyRecord, AgentKeyStatus, AgentKeyStore } from "./domain/agent-key-store.js";
export { AgentKeyLimitReachedError } from "./domain/agent-key-issuer.js";
export type {
  AgentKeyIssuer,
  AgentKeyLister,
  AgentKeyRevoker,
  AgentKeySummary,
  AgentKeyUserRevoker,
  IssuedAgentKey,
  IssueAgentKeyInput,
} from "./domain/agent-key-issuer.js";
export { AgentKeyResolver, type AgentKeyGroupOptions, type AgentKeyResolved } from "./app/agent-key-resolver.js";
export { PgAgentKeyStore } from "./adapters/postgres/pg-agent-key-store.js";
export { PgAgentKeyIssuer } from "./adapters/postgres/pg-agent-key-issuer.js";
export { PgAgentKeyLister } from "./adapters/postgres/pg-agent-key-lister.js";
export { PgAgentKeyRevoker } from "./adapters/postgres/pg-agent-key-revoker.js";
