// ReconcileProfiles (PRD R16, R29; plan Phase 2): the protective sweep. It removes profiles whose container is gone
// (sweep-diff's incomplete-live-set guard carried over, plus the persisted two-missing-cycle rule) and re-checks every
// profile's sensitivity against its container, re-stamping through `indexDocument` or failing closed by unpublishing.
// It enumerates tenants through tenancy's `TenantLister` and deliberately ignores the CONVENTIONS_* flags and allowlist:
// emptying the allowlist (the rollback) must never stop protection.
import type { TenantLister } from "@knowhow/tenancy";
import type { CodeContainerReader, DocumentIngest } from "@knowhow/indexing";
import { withTimeout } from "@knowhow/timeouts";

import { EMPTY_LISTING_CYCLES_TO_TRUST, MAX_RESTAMPS_PER_TICK, MISSING_CYCLES_TO_REMOVE, RESTAMP_TIMEOUT_MS } from "../domain/caps.js";
import { NOOP_METRICS, type ConventionRunStore, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";
import { parseProfileId, PROFILE_SOURCE, profileSourceId } from "../domain/profile-identity.js";
import { isLooserThan, readContainerSensitivity } from "../domain/sensitivity.js";
import { buildProfileWrite, recordPendingLooserStamp, recordPublished, unpublish } from "./profile-io.js";

export interface ReconcileProfilesDeps {
  ingest: Pick<DocumentIngest, "indexDocument" | "deleteDocument" | "listDocumentRefs">;
  reader: Pick<CodeContainerReader, "listContainers" | "readMetadata">;
  store: ConventionRunStore;
  /** Sourced rules: picks up `rules_dirty` (a decision saved but not yet republished). Absent = unchanged behaviour. */
  republish?: { execute(tenantId: string, profileId: string): Promise<"published" | "deferred" | "none"> };
  tenants: Pick<TenantLister, "listCreatedBefore">;
  log: StructuredLog;
  metrics?: ConventionsMetrics;
  now?: () => Date;
  maxRestampsPerTick?: number;
  restampTimeoutMs?: number;
}

export interface TenantReconcileSummary {
  tenantId: string;
  /** Set when the whole tenant was skipped. */
  skipped?: "no_profiles" | "listing_error";
  restamped: number;
  unpublished: number;
  removed: number;
  /** Profiles skipped by the empty-listing guard this cycle. */
  guarded: number;
}

export class ReconcileProfiles {
  private readonly metrics: ConventionsMetrics;
  private readonly now: () => Date;

  constructor(private readonly deps: ReconcileProfilesDeps) {
    this.metrics = deps.metrics ?? NOOP_METRICS;
    this.now = deps.now ?? (() => new Date());
  }

  /** One tick over every tenant. A tenant's failure never stops the others. */
  async execute(): Promise<TenantReconcileSummary[]> {
    const tenants = await this.deps.tenants.listCreatedBefore(new Date(this.now().getTime() + 86_400_000));
    const out: TenantReconcileSummary[] = [];
    for (const tenant of tenants) {
      try {
        out.push(await this.reconcileTenant(tenant.id));
      } catch (error) {
        this.metrics.count("conventions_reconcile_failures_total");
        this.deps.log.event("conventions.reconcile_failed", { tenantId: tenant.id, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    return out;
  }

  async reconcileTenant(tenantId: string): Promise<TenantReconcileSummary> {
    const { ingest, reader, store, log } = this.deps;
    const summary: TenantReconcileSummary = { tenantId, restamped: 0, unpublished: 0, removed: 0, guarded: 0 };
    const skip = (reason: "no_profiles" | "listing_error"): TenantReconcileSummary => ({ ...summary, skipped: reason });

    const refs = await ingest.listDocumentRefs(tenantId, PROFILE_SOURCE);
    if (refs.length === 0) return skip("no_profiles");

    let containers;
    try {
      containers = await reader.listContainers(tenantId);
    } catch (error) {
      this.metrics.count("conventions_reconcile_skipped_total", { reason: "listing_error" });
      log.event("conventions.reconcile_skipped", { tenantId, reason: "listing_error", error: error instanceof Error ? error.name : "unknown" });
      return skip("listing_error");
    }
    const live = new Map(containers.map((c) => [profileSourceId(c.repo, c.branch), c] as const));
    const rows = new Map((await store.list(tenantId)).map((r) => [r.profileId, r] as const));
    const emptyListing = containers.length === 0;
    const restampLimit = this.deps.maxRestampsPerTick ?? MAX_RESTAMPS_PER_TICK;
    let restampsTried = 0;
    let embedderFailing = false;

    for (const ref of refs) {
      const profileId = ref.sourceID;
      const row = rows.get(profileId) ?? null;
      const { repo, branch } = row ?? parseProfileId(profileId);
      const container = live.get(profileId);
      const now = this.now();
      const unpublishNow = async (outcome: string): Promise<void> => {
        await unpublish({ ingest, store }, { tenantId, repo, branch, outcome, now });
        summary.unpublished++;
      };
      try {
        if (container === undefined) {
          // Empty listing while profiles exist: trusted only after two consecutive empty cycles (the guard).
          if (emptyListing) {
            const empty = (row?.emptyListingCycles ?? 0) + 1;
            if (empty < EMPTY_LISTING_CYCLES_TO_TRUST) {
              await store.upsert(tenantId, { profileId, repo, branch, emptyListingCycles: empty });
              summary.guarded++;
              continue;
            }
          }
          const missing = (row?.missingCycles ?? 0) + 1;
          if (missing >= MISSING_CYCLES_TO_REMOVE) {
            await unpublish({ ingest, store }, { tenantId, repo, branch, outcome: "container_removed", now, status: "removed" });
            summary.removed++;
          } else {
            await store.upsert(tenantId, { profileId, repo, branch, missingCycles: missing, emptyListingCycles: emptyListing ? (row?.emptyListingCycles ?? 0) + 1 : 0 });
          }
          continue;
        }

        // The container is live: its counters reset, then the sensitivity re-check (R29).
        if (row === null || row.content === null || row.status !== "published") {
          // A document with no usable record (the crash window between indexDocument and the run record): its stamp
          // cannot be verified and there is nothing to re-stamp from, so fail closed. The row is created either way.
          await unpublishNow("unverifiable");
          continue;
        }
        const read = await readContainerSensitivity(reader, { tenantId, repo, branch, excludePathRegexes: [] });
        if (read.kind !== "ok") {
          log.event("conventions.publish_unavailable", { tenantId, repo, branch, reason: read.kind === "unavailable" ? read.reason : "empty" });
          this.metrics.count("conventions_runs_total", { outcome: "publish_unavailable" });
          await unpublishNow("publish_unavailable");
          continue;
        }
        // An owed rule republish goes first: it recomposes from base + the CURRENT approved set and stamps the current sensitivity itself.
        if (row.rulesDirty && this.deps.republish && (await this.deps.republish.execute(tenantId, profileId)) === "published") {
          log.event("conventions.rules_republished", { tenantId, repo, branch });
          continue;
        }
        // Still dirty (lease held, failure): never re-stamp the stored document, whose rules section may predate a decision. The base has no rules.
        // Flag off (no `republish`): a rules section left by an earlier flag-on publish must not outlive the flag (the kill switch). The base is the same document
        // without the section; it is published once and then forgotten (`baseContent: null`), so the strip never repeats.
        const flagOffWithBase = this.deps.republish === undefined && row.baseContent !== null;
        const restampContent = (row.rulesDirty || flagOffWithBase) && row.baseContent !== null ? row.baseContent : row.content;
        const current = read.defaults.sensitivity;
        if (row.sensitivity === current && !flagOffWithBase) {
          await store.upsert(tenantId, { profileId, repo, branch, missingCycles: 0, emptyListingCycles: 0, lastCheckedAt: now.toISOString() });
          continue;
        }
        const unsafe = isLooserThan(row.sensitivity, current);
        if (restampsTried >= restampLimit || embedderFailing) {
          // Over the per-tick cap, or the embedder is down: never leave a looser profile searchable, but a stricter
          // one is safe to keep until the next tick.
          if (unsafe) await unpublishNow("restamp_deferred_unsafe");
          continue;
        }
        restampsTried++;
        const write = buildProfileWrite({ tenantId, repo, branch, title: row.title ?? "", content: restampContent, container: read.defaults, prior: row, now });
        try {
          await recordPendingLooserStamp({ ingest, store }, { tenantId, repo, branch, prior: row, next: write.sensitivity });
          await withTimeout(ingest.indexDocument(write.input), this.deps.restampTimeoutMs ?? RESTAMP_TIMEOUT_MS, "conventions re-stamp");
        } catch (error) {
          embedderFailing = true;
          log.event("conventions.restamp_failed", { tenantId, repo, branch, error: error instanceof Error ? error.name : "unknown" });
          await unpublishNow("restamp_failed");
          continue;
        }
        await recordPublished({ ingest, store }, write, { tenantId, repo, branch, title: row.title ?? "", content: restampContent, now, outcome: "restamped", ...(flagOffWithBase ? { baseContent: null } : {}) });
        summary.restamped++;
      } catch (error) {
        // One profile's failure (a failed delete included) never stops the rest; the next tick retries it.
        this.metrics.count("conventions_reconcile_failures_total");
        log.event("conventions.reconcile_profile_failed", { tenantId, repo, branch, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    if (summary.guarded > 0) {
      this.metrics.count("conventions_reconcile_skipped_total", { reason: "empty_listing" });
      log.event("conventions.reconcile_skipped", { tenantId, reason: "empty_listing", profiles: summary.guarded });
    }
    return summary;
  }
}
