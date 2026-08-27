// Additive management port (mirrors domain/api-key-issuer.ts's own doc
// comment EXACTLY — same reasoning, a sibling credential-issuance need):
// exists specifically so a caller (the Phase 6 wiki system E2E) can mint a
// real `identity.wiki_ingress` row bound to a seeded tenant through
// identity/'s own public surface, never raw SQL against another module's
// schema (rule-testing rule 8). A distinct, narrow door from
// `IdentityResolver`/`WikiIngressStore` (architecture rule 14) — issuance
// and resolution are different consumer needs even though both touch
// `identity.wiki_ingress`.

/** Plain DTO in (architecture rule 10). `sharedSecret`, if given, is hashed
 * by the adapter (never stored/echoed in plaintext) — omit for an ungated
 * (public) wiki deployment, matching `identity.wiki_ingress.secret_hash`'s
 * documented NULL = ungated convention. */
export interface ProvisionWikiIngressInput {
  tenantId: string;
  ingressKey: string;
  sharedSecret?: string;
}

/** Plain DTO out. Deliberately does NOT echo `sharedSecret` back (unlike
 * `IssuedApiKey.token` — a shared secret, once provisioned, needs no
 * "only visible once" round-trip the way a bearer token does: the caller
 * that provisioned it already knows the value it chose). */
export interface ProvisionedWikiIngress {
  id: string;
  tenantId: string;
  ingressKey: string;
}

/** Driven port (architecture rule 3) for minting a new wiki-ingress mapping. */
export interface WikiIngressIssuer {
  provision(input: ProvisionWikiIngressInput): Promise<ProvisionedWikiIngress>;
}
