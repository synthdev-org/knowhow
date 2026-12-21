// PurgeProfiles (plan Phase 2): the single entry point for purge, incident response and rollback. It bumps the run
// epoch FIRST, so a run already in flight sees a changed epoch and cannot re-publish what this deletes, then deletes
// the documents and keeps the `convention_run` rows (status `purged`) so a re-enable resumes. It never reads flags: it
// works with CONVENTIONS_ENABLED off. Every call is tenant-scoped; there is no cross-tenant bypass.
import type { TenantLister } from "@knowhow/tenancy";
import type { DocumentIngest } from "@knowhow/indexing";

import type { ConventionRuleStore, ConventionRunStore, StructuredLog } from "../domain/ports.js";
import { parseProfileId, PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";

export interface PurgeProfilesDeps {
  ingest: Pick<DocumentIngest, "deleteDocument" | "listDocumentRefs">;
  store: ConventionRunStore;
  /** Sourced rules: a purge removes the quotes too (retention: they are user-repo content). Absent = no rule table in play. */
  rules?: Pick<ConventionRuleStore, "deleteProfile">;
  tenants: Pick<TenantLister, "listCreatedBefore">;
  log: StructuredLog;
  now?: () => Date;
}

export interface PurgeProfilesInput {
  /** Omit to purge every tenant. */
  tenantIds?: readonly string[];
  /** Omit to purge every profile of the tenant(s); otherwise just this container's. */
  container?: { repo: string; branch: string };
  dryRun?: boolean;
}

export interface PurgeTenantResult {
  tenantId: string;
  /** Profiles deleted (or, in a dry run, that would be). */
  deleted: number;
  failed: number;
}

export class PurgeProfiles {
  constructor(private readonly deps: PurgeProfilesDeps) {}

  async execute(input: PurgeProfilesInput = {}): Promise<PurgeTenantResult[]> {
    const now = this.deps.now ?? (() => new Date());
    const tenantIds = input.tenantIds ?? (await this.deps.tenants.listCreatedBefore(new Date(now().getTime() + 86_400_000))).map((t) => t.id);
    const results: PurgeTenantResult[] = [];
    for (const tenantId of tenantIds) {
      const result: PurgeTenantResult = { tenantId, deleted: 0, failed: 0 };
      try {
        const targets = await this.targets(tenantId, input.container);
        for (const t of targets) {
          if (input.dryRun) {
            result.deleted++;
            continue;
          }
          try {
            await this.deps.store.bumpEpoch(tenantId, t.profileId, t.repo, t.branch);
            await this.deps.ingest.deleteDocument(tenantId, PROFILE_SOURCE, t.profileId);
            await this.deps.rules?.deleteProfile(tenantId, t.profileId);
            await this.deps.store.upsert(tenantId, { profileId: t.profileId, repo: t.repo, branch: t.branch, status: "purged", contentFingerprint: null, sensitivity: null, sensitivityFingerprint: null, title: null, content: null, publishedAt: null, outcome: "purged", finishedAt: now().toISOString() });
            result.deleted++;
          } catch (error) {
            result.failed++;
            this.deps.log.event("conventions.purge_failed", { tenantId, error: error instanceof Error ? error.name : "unknown" });
          }
        }
      } catch (error) {
        result.failed++;
        this.deps.log.event("conventions.purge_failed", { tenantId, error: error instanceof Error ? error.name : "unknown" });
      }
      // The audit line: counts only, never content.
      this.deps.log.event("conventions.purge", { tenantId, deleted: result.deleted, failed: result.failed, dryRun: input.dryRun === true, scope: input.container ? "container" : "all" });
      results.push(result);
    }
    return results;
  }

  /** The documents that exist plus the run rows (an in-flight first run has a row but no document yet). */
  private async targets(tenantId: string, container?: { repo: string; branch: string }): Promise<{ profileId: string; repo: string; branch: string }[]> {
    if (container) return [{ profileId: profileSourceId(container.repo, container.branch), ...container }];
    const byId = new Map<string, { profileId: string; repo: string; branch: string }>();
    for (const row of (await this.deps.store.list(tenantId)).filter((r) => r.status === "published" || r.status === "running")) byId.set(row.profileId, { profileId: row.profileId, repo: row.repo, branch: row.branch });
    for (const ref of await this.deps.ingest.listDocumentRefs(tenantId, PROFILE_SOURCE)) {
      if (!byId.has(ref.sourceID)) byId.set(ref.sourceID, { profileId: ref.sourceID, ...parseProfileId(ref.sourceID) });
    }
    return [...byId.values()];
  }
}
