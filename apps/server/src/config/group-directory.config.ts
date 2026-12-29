// Config namespace: KNOWHOW_GROUP_DIRECTORY_* only (architecture rule 13). The staleness limit bounds how long a directory-sourced
// group membership counts without a fresh sync (plan-memory-groups.md G5, spec-shared-memory.md G-D7). There is no rollout flag:
// the seam is inert until an SSO plugin exposes a directory port.
import { parseOptionalNonNegativeInteger } from "./parse-number.js";

export const DEFAULT_GROUP_DIRECTORY_MAX_STALENESS_HOURS = 24;
/** One year: a larger value is almost certainly a units mistake (milliseconds), and the bigint SQL parameter has headroom anyway. */
export const MAX_GROUP_DIRECTORY_MAX_STALENESS_HOURS = 24 * 365;

export interface GroupDirectoryConfig {
  /** KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS in milliseconds; 0 disables expiry (directory rows then never go stale). */
  readonly maxStalenessMs: number;
}

export function loadGroupDirectoryConfig(env: Readonly<Record<string, string | undefined>> = process.env): GroupDirectoryConfig {
  const name = "KNOWHOW_GROUP_DIRECTORY_MAX_STALENESS_HOURS";
  const hours = parseOptionalNonNegativeInteger(name, new Map(Object.entries(env)).get(name)) ?? DEFAULT_GROUP_DIRECTORY_MAX_STALENESS_HOURS;
  if (hours > MAX_GROUP_DIRECTORY_MAX_STALENESS_HOURS) throw new Error(`${name} must be at most ${MAX_GROUP_DIRECTORY_MAX_STALENESS_HOURS}, got "${hours}"`);
  return { maxStalenessMs: hours * 60 * 60 * 1000 };
}
