// RepublishWithRules (docs/plans/plan-conventions-sourced-rules.md R23): recompose the published profile from its stored base document plus the CURRENT
// approved rules, after an admin decision. It takes the SAME per-profile lease and epoch check as RunConventions (one writer of the one `source_id`,
// rule 11): when a scheduled run holds the lease the decision only marks `rules_dirty` and the next run or reconcile tick republishes. It never throws:
// a failure leaves the decision saved and the run marked dirty (rule 12: a failed port call is handled explicitly).
import type { CodeContainerReader, DocumentIngest } from "@knowhow/indexing";

import { LEASE_MS } from "../domain/caps.js";
import { applyRulesSection } from "../domain/render-profile.js";
import { renderRulesSection } from "../domain/rules/section.js";
import { NOOP_METRICS, type ConventionRuleStore, type ConventionRunStore, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";
import { parseProfileId, PROFILE_SOURCE } from "../domain/profile-identity.js";
import { isLooserThan, readContainerSensitivity } from "../domain/sensitivity.js";
import { buildProfileWrite, recordPendingLooserStamp, recordPublished, unpublish } from "./profile-io.js";

export interface RepublishWithRulesDeps {
  ingest: Pick<DocumentIngest, "indexDocument" | "deleteDocument">;
  reader: Pick<CodeContainerReader, "readMetadata">;
  runs: ConventionRunStore;
  rules: Pick<ConventionRuleStore, "approved">;
  log: StructuredLog;
  metrics?: ConventionsMetrics;
  now?: () => Date;
  /** CONVENTIONS_RULES_MAX */
  rulesMax?: number;
  leaseMs?: number;
}

export type RepublishOutcome = "published" | "deferred" | "none";

export class RepublishWithRules {
  private readonly metrics: ConventionsMetrics;
  private readonly now: () => Date;

  constructor(private readonly deps: RepublishWithRulesDeps) {
    this.metrics = deps.metrics ?? NOOP_METRICS;
    this.now = deps.now ?? (() => new Date());
  }

  async execute(tenantId: string, profileId: string): Promise<RepublishOutcome> {
    const { runs, log } = this.deps;
    const { repo, branch } = parseProfileId(profileId);
    let claimed = false;
    try {
      const row = await runs.get(tenantId, profileId);
      // Nothing live (or published with the rules feature off, so no base document): the next generation composes from the approved set.
      if (row === null || row.status !== "published" || row.baseContent === null || row.title === null) return "none";
      const nowIso = this.now().toISOString();
      claimed = await runs.claimLease(tenantId, { profileId, repo: row.repo, branch: row.branch, leaseExpiresAt: new Date(this.now().getTime() + (this.deps.leaseMs ?? LEASE_MS)).toISOString() }, nowIso);
      if (!claimed) {
        await runs.upsert(tenantId, { profileId, repo: row.repo, branch: row.branch, rulesDirty: true });
        return "deferred";
      }
      const outcome = await this.recompose(tenantId, profileId, row);
      if (outcome === "published") this.metrics.count("conventions_rules_republish_total", { outcome: "published" });
      return outcome;
    } catch (error) {
      this.metrics.count("conventions_rules_republish_total", { outcome: "failed" });
      log.event("conventions.rules_republish_failed", { tenantId, profileId, error: error instanceof Error ? error.name : "unknown" });
      await runs.upsert(tenantId, { profileId, repo, branch, rulesDirty: true }).catch(() => undefined);
      return "deferred";
    } finally {
      if (claimed) await runs.upsert(tenantId, { profileId, repo, branch, leaseExpiresAt: null }).catch(() => undefined);
    }
  }

  private async recompose(tenantId: string, profileId: string, row: NonNullable<Awaited<ReturnType<ConventionRunStore["get"]>>>): Promise<RepublishOutcome> {
    const { ingest, reader, runs, rules, log } = this.deps;
    const scope = { tenantId, repo: row.repo, branch: row.branch, excludePathRegexes: [] as string[] };
    const read = await readContainerSensitivity(reader, scope);
    // An unreadable container is the reconcile tick's to settle (it fails closed); the decision stays saved and owed.
    if (read.kind !== "ok") {
      await runs.upsert(tenantId, { profileId, repo: row.repo, branch: row.branch, rulesDirty: true });
      return "deferred";
    }
    const section = renderRulesSection(await rules.approved(tenantId, profileId), { max: this.deps.rulesMax });
    const content = applyRulesSection(row.baseContent!, section.text);
    const now = this.now();
    const write = buildProfileWrite({ tenantId, repo: row.repo, branch: row.branch, title: row.title!, content, container: read.defaults, prior: row, now });
    const epoch = row.epoch;
    const io = { ingest, store: runs };
    if (((await runs.get(tenantId, profileId))?.epoch ?? 0) !== epoch) return "none";
    await recordPendingLooserStamp(io, { tenantId, repo: row.repo, branch: row.branch, prior: row, next: write.sensitivity });
    await ingest.indexDocument(write.input);
    if (((await runs.get(tenantId, profileId))?.epoch ?? 0) !== epoch) {
      await ingest.deleteDocument(tenantId, PROFILE_SOURCE, profileId);
      return "none";
    }
    const after = await readContainerSensitivity(reader, scope);
    if (after.kind !== "ok" || isLooserThan(write.sensitivity, after.defaults.sensitivity)) {
      log.event("conventions.publish_unavailable", { tenantId, repo: row.repo, branch: row.branch, reason: "sensitivity_changed_during_republish" });
      await unpublish(io, { tenantId, repo: row.repo, branch: row.branch, outcome: "publish_unavailable", now: this.now() });
      return "deferred";
    }
    await recordPublished(io, write, { tenantId, repo: row.repo, branch: row.branch, title: row.title!, content, baseContent: row.baseContent!, now: this.now(), outcome: "published" });
    return "published";
  }
}
