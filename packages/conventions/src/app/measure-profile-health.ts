// Health numbers for the operator alerts (plan Phase 2 observability): how many published profiles a tenant has and how
// long since the oldest was last successfully checked or published. Unchanged commits legitimately never republish, so the
// age is measured from the last successful CHECK, not the last publish.
import type { ConventionRunStore } from "../domain/ports.js";

export interface ProfileHealth {
  profiles: number;
  oldestAgeSeconds: number;
}

export async function measureProfileHealth(store: Pick<ConventionRunStore, "list">, tenantId: string, now: Date): Promise<ProfileHealth> {
  let profiles = 0;
  let oldest = 0;
  for (const row of await store.list(tenantId)) {
    if (row.status !== "published") continue;
    profiles++;
    const at = Date.parse(row.lastCheckedAt ?? row.finishedAt ?? row.publishedAt ?? row.updatedAt);
    oldest = Math.max(oldest, Math.max(0, Math.floor((now.getTime() - at) / 1000)));
  }
  return { profiles, oldestAgeSeconds: oldest };
}
