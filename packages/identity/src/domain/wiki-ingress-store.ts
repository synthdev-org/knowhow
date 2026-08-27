// Driven port (architecture rule 3 — owned by domain, implemented by
// adapters/postgres). identity/app's WikiRequestResolver calls out through
// this; spec-identity.md "(b) Wiki request-resolution adapter" (backs
// wiki/adapters/http). The identity.wiki_ingress table + its
// resolve_wiki_ingress SECURITY DEFINER function shipped in Phase 1 (seam H,
// docs/plans/plan-seams.md); this port + its Postgres implementation are
// Phase 6 work — WikiRequestResolver is the only consumer.

export type WikiIngressStatus = "active" | "revoked";

/**
 * The row `identity.resolve_wiki_ingress`'s SECURITY DEFINER function returns
 * on a hit — only the matched principal-input fields, never anything from
 * outside `identity/`'s own schema (spec-identity.md "RLS vs.
 * resolution-before-tenant-context"). `secretHash` is `null` for an ungated
 * (public) wiki deployment — any/no `sharedSecret` is accepted in that case;
 * a non-null hash requires a constant-time match, performed by
 * `WikiRequestResolver` (app/), never by this store — the same "business
 * logic belongs at the cheapest testable layer, faked here without Postgres"
 * split `ApiKeyStore`/`ApiKeyResolver` already establish. There is
 * deliberately no `access_level` column here: the wiki's fixed per-tenant
 * tier lives in `wiki.tenant_config` and is supplied by the transport at the
 * `Credential` edge, never looked up by `identity/` itself (architecture
 * rule 11 — `identity/` must not read `wiki/`'s schema).
 */
export interface WikiIngressRecord {
  tenantId: string;
  secretHash: Buffer | null;
  status: WikiIngressStatus;
}

export interface WikiIngressStore {
  /**
   * Looks up a wiki ingress mapping by its transport-normalized routing
   * identifier (subdomain or path prefix). Returns `null` on a miss. Only
   * plain data crosses this port (rule 10).
   */
  findByIngressKey(ingressKey: string): Promise<WikiIngressRecord | null>;
}
