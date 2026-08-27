// Driven port (architecture rule 3). A second, narrow domain-owned port
// (architecture rule 14 — distinct consumer from `OAuthTokenVerifier`: this
// one is consumed only by `RegisterOAuthClient`, not by `OAuthResolver`).
// docs/plans/plan-oidc-machine-credentials.md Phase 1.

export type DiscoveryFailureReason = "unreachable" | "host_not_allowed" | "malformed_document";

export interface OAuthIssuerDiscoverer {
  /**
   * Eagerly validates an issuer is reachable and serves a well-formed
   * discovery document, before any registration row is persisted (PRD
   * Decision 3). NEVER throws, for any reason — a reachability failure, a
   * malformed document, an SSRF-blocked host, or a genuine adapter-level
   * fault (network/timeout) are ALL mapped to a typed `{ ok: false, reason
   * }`, never a thrown exception (NFR "Reliability": "never an unhandled
   * exception/crash").
   */
  discover(issuer: string): Promise<{ ok: true } | { ok: false; reason: DiscoveryFailureReason }>;
}
