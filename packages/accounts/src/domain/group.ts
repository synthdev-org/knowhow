// Member groups (docs/plans/plan-memory-groups.md G1, D1). Pure domain: the entity shapes, the name rule and the caps.
// Nothing reads groups yet in G1; the `group` note visibility (G2) takes its viewer set from `listGroupIdsForUser`.
import { ValidationError } from "./errors.js";

export type GroupSource = "local" | "directory";

export interface Group {
  id: string;
  tenantId: string;
  name: string;
  source: GroupSource;
  externalId: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GroupSummary extends Group {
  memberCount: number;
}

export interface GroupMemberEntry {
  groupId: string;
  userId: string;
  email: string;
  source: GroupSource;
  addedAt: string;
}

export const MAX_GROUP_NAME_LENGTH = 80;
/** MEMORY_MAX_GROUPS_PER_MEMBER default and hard maximum (plan OD10, G-D9). */
export const DEFAULT_MAX_GROUPS_PER_MEMBER = 50;
export const HARD_MAX_GROUPS_PER_MEMBER = 200;

// eslint-disable-next-line no-control-regex -- the point is to reject control characters in a display name
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Trims and validates a group name; throws {@link ValidationError} (field `name`). The name is a label, never an identity. */
export function normalizeGroupName(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("name", "must be a string");
  const name = raw.trim();
  if (name.length < 1 || name.length > MAX_GROUP_NAME_LENGTH) throw new ValidationError("name", `must be 1-${MAX_GROUP_NAME_LENGTH} characters after trimming`);
  if (CONTROL.test(name)) throw new ValidationError("name", "must not contain control characters");
  return name;
}

/** Clamps a configured per-member cap into 1..200 (the hard maximum); an invalid value falls back to the default. */
export function resolveMaxGroupsPerMember(configured: number | undefined): number {
  if (configured === undefined || !Number.isInteger(configured) || configured < 1) return DEFAULT_MAX_GROUPS_PER_MEMBER;
  return Math.min(configured, HARD_MAX_GROUPS_PER_MEMBER);
}
