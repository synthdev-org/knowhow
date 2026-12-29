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
   * Default scope tags of an `api_key` credential (plan-rag-gaps-2026-12.md Phase 7), used as the
   * query context's scopes when the request names none. Ranking and annotations only: it changes
   * result ORDER, never the candidate set or `accessLevel` (INV-S9). Only `ApiKeyResolver` populates
   * it, and only while `IDENTITY_CREDENTIAL_DEFAULT_SCOPES_ENABLED` is on; every other credential
   * kind leaves it unset. Read only by `mcp-server`'s `buildQueryContext`.
   */
  scopes?: string[];
  /**
   * The member (user) behind the caller, set ONLY by `AgentKeyResolver` from the key's `user_id`
   * (spec-shared-memory.md finding 3). Absent on every other credential kind, which is therefore
   * org-only for private-note visibility. Never derived from `subject` and never read from the wire.
   */
  memberId?: string;
  /**
   * `memory_write` capability of the member's own agent key (spec-shared-memory.md D5/OQ2), set ONLY by
   * `AgentKeyResolver`, from the stored column. Absent on every other credential kind.
   */
  memoryWrite?: boolean;
  /**
   * The member's live group ids (plan-memory-groups.md D1), resolved per request by `AgentKeyResolver` through `MemberGroupLookup`
   * and set ONLY there, never from the wire, a cursor or a header. Absent or `[]` = no groups. A failed or timed-out lookup is `[]`.
   */
  groupIds?: readonly string[];
  /** Display name snapshot of the agent key, set ONLY by `AgentKeyResolver`. */
  displayName?: string;
}
