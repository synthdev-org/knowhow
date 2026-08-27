// Freeze-#1 contract (docs/plans/plan-phase-1.md "6. identity/"; canonical
// register: docs/plans/plan-seams.md). Owned here per architecture rule 3
// ("ports are interfaces owned by the domain, not the adapter") — plain
// data only, no HTTP/framework/DB types anywhere in this file (rule 4).

/**
 * The four sensitivity/authorization tiers a caller can be granted. Also the
 * domain for `fact_context.sensitivity` (`spec-fact-context.md`) — `identity/`
 * only ever *produces* a caller's tier as an input to that filter; it never
 * enforces the comparison itself (principle 3, "resolve, never enforce").
 */
export type AccessLevel = "public" | "internal" | "restricted" | "confidential";

/**
 * The authenticated caller, as it crosses back to the transport that called
 * `IdentityResolver.resolve`. A value object — only plain data crosses this
 * port (architecture rule 10).
 */
export interface Principal {
  /** Canonical `tenancy.tenant.id` (UUID as string) -> `query_context.tenant_id`. */
  tenantId: string;
  /** -> `query_context.access_level`. */
  accessLevel: AccessLevel;
  /** Stable identifier of the caller (an API key's `subject`, or a synthetic wiki-ingress subject). */
  subject: string;
  /**
   * Reserved for future per-credential scoping (a `spec-search.md` ranking
   * signal, never a hard filter). No v1 adapter populates this — do not add
   * logic that assumes it is ever present.
   */
  scopes?: string[];
}
