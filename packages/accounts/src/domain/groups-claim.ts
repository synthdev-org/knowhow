// The ID-token claim name an admin configures for directory groups. Pure rule shared by the HTTP schema and the use cases.
// The enterprise plugin keeps a deliberate copy; keep both in step (see groups-claim.test.ts).

/** 1-64 chars of A-Z a-z 0-9 _ . : / - ; no whitespace, so a pasted "groups " is refused rather than silently never matching. */
export const GROUPS_CLAIM_PATTERN = /^[A-Za-z0-9_.:/-]{1,64}$/;

export function isValidGroupsClaim(value: string): boolean {
  return GROUPS_CLAIM_PATTERN.test(value);
}
