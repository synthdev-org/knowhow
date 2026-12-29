// plan-memory-groups.md D1/D2: the one door through which a member's group ids reach a Principal. Owned here (rule 3);
// the composition root bridges it to accounts' `ListMemberGroupIds`, so identity never imports accounts.

/** Hard cap on one member's group set (plan: 50 default, 200 hard max); a longer answer is treated as a failed lookup. */
export const MEMBER_GROUP_LOOKUP_CAP = 200;

export interface MemberGroupLookup {
  /** The member's group ids RIGHT NOW (live membership of live groups). Never memoised by callers: a TTL would be a revocation delay. */
  groupIdsFor(tenantId: string, userId: string): Promise<readonly string[]>;
}

/** What one lookup did, for `memory_group_lookup_total{outcome}` (closed enum, seeded at the composition root): `error` = the lookup threw, `invalid` = malformed id or over-cap answer. */
export type MemberGroupLookupOutcome = "ok" | "empty" | "error" | "invalid" | "timeout";
