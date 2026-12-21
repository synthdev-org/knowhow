// RunConventions (plan Phase 4, deterministic): the scheduled generation of one container's profile, and the per-tenant sweep
// over the containers. Order per container: gate (CONVENTIONS_ENABLED and the allowlist; a manual run never bypasses them) ->
// metadata read -> ShouldRegenerate (no decision, no run: an unchanged container never reaches the evidence stage) -> claim a
// lease on the `convention_run` row -> evidence + PublishProfile under `withTimeout` -> record the new baseline and release.
//
// `withTimeout` cancels nothing, so a timed-out run keeps executing in the background. It must never publish: a `cancelled`
// flag is set the moment the timeout fires and is checked before PublishProfile and again inside it before its first write
// (PublishProfile additionally compares the run epoch, which PurgeProfiles bumps).
//
// The row's `status` is touched only when no profile is published: ReconcileProfiles unpublishes a document whose row is not
// `published`, so flipping a live profile to `running` would take it down. A run in flight is `outcome = 'running'` plus a lease.
//
// The per-run token budget and per-tenant daily cap of the plan are RESERVED for the deferred LLM layer (PRD D2 amendment):
// nothing is sent to a model here, so there is nothing to meter and they are intentionally not implemented.
import type { CodeContainerReader, CodeContainerScope } from "@knowhow/indexing";
import { TimeoutError, withTimeout } from "@knowhow/timeouts";

import { HEARTBEAT_MS, LEASE_MS, MAX_FILES, RUN_TIMEOUT_MS, SOURCE_HASH_CHARS } from "../domain/caps.js";
import { NOOP_METRICS, type ConventionRunStore, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";
import { profileSourceId } from "../domain/profile-identity.js";
import { shouldRegenerate, type RegenerateReason, type SkipReason } from "../domain/should-regenerate.js";
import type { EvidenceBundle } from "./build-deterministic-evidence.js";
import { isHarvestComplete, type SyncRulesInput } from "./sync-rules.js";
import type { PublishOutcome, PublishProfileInput } from "./publish-profile.js";

export type RunOutcome = "unchanged" | "timed_out" | "published" | "failed" | "skipped";
export type RunDetail = RegenerateReason | SkipReason | PublishOutcome | "disabled" | "not_allowlisted" | "no_container" | "lease_held" | "error";

export interface RunResult {
  repo: string;
  branch: string;
  outcome: RunOutcome;
  detail: RunDetail;
}

/** Operator-initiated run (the CLI): bypasses ShouldRegenerate's thresholds only. The flag, the allowlist and the lease always apply. */
export interface ManualRunOptions {
  manual?: boolean;
  /** Extra path regexes for the evidence read only (R18, operator-supplied). The baseline is still taken from the unfiltered metadata, so the next scheduled tick compares like with like. */
  excludePathRegexes?: readonly string[];
}

export type HeartbeatTimer = (callback: () => void, intervalMs: number) => { cancel(): void };

const nodeHeartbeat: HeartbeatTimer = (callback, intervalMs) => {
  const handle = setInterval(callback, intervalMs);
  handle.unref?.();
  return { cancel: () => clearInterval(handle) };
};

export interface RunConventionsDeps {
  evidence: { execute(scope: CodeContainerScope): Promise<EvidenceBundle> };
  publish: { execute(input: PublishProfileInput): Promise<{ outcome: PublishOutcome }> };
  /** Sourced rules (CONVENTIONS_RULES_ENABLED): merges this run's candidates into `convention_rule` before PublishProfile composes the document. A failure never fails the profile (R26). */
  syncRules?: { execute(input: SyncRulesInput): Promise<"synced" | "cancelled"> };
  reader: Pick<CodeContainerReader, "listContainers" | "readMetadata">;
  store: ConventionRunStore;
  log: StructuredLog;
  metrics?: ConventionsMetrics;
  now?: () => Date;
  /** CONVENTIONS_ENABLED */
  enabled: boolean;
  /** CONVENTIONS_TENANT_IDS */
  tenantIds: readonly string[];
  /** CONVENTIONS_RULES_ENABLED: an edited rule-source file then counts as a manifest change for ShouldRegenerate. Absent: unchanged behaviour. */
  rulesEnabled?: boolean;
  runTimeoutMs?: number;
  leaseMs?: number;
  heartbeatMs?: number;
  heartbeatTimer?: HeartbeatTimer;
}

export class RunConventions {
  private readonly metrics: ConventionsMetrics;
  private readonly now: () => Date;

  constructor(private readonly deps: RunConventionsDeps) {
    this.metrics = deps.metrics ?? NOOP_METRICS;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * One tenant's turn in a scheduler tick: reclaim stuck runs first (so a crash never blocks the container for good), then, only
   * when generation is on, every container strictly one after another. A container's failure never stops the next.
   */
  async runTenant(tenantId: string): Promise<RunResult[]> {
    await this.reclaimStuck(tenantId);
    if (!this.deps.enabled) return [];
    const containers = await this.deps.reader.listContainers(tenantId);
    const results: RunResult[] = [];
    for (const { repo, branch } of [...containers].sort((a, b) => (a.repo + "\0" + a.branch < b.repo + "\0" + b.branch ? -1 : 1))) {
      results.push(await this.runContainer(tenantId, { repo, branch }));
    }
    return results;
  }

  /** The CLI's entry: every container of the tenant (or the one given), strictly in turn, each through the same lease, baseline and gates as a scheduled run. */
  async runManual(tenantId: string, input: { container?: { repo: string; branch: string }; excludePathRegexes?: readonly string[] } = {}): Promise<RunResult[]> {
    const containers = input.container ? [input.container] : await this.deps.reader.listContainers(tenantId);
    const results: RunResult[] = [];
    for (const c of [...containers].sort((a, b) => (a.repo + "\0" + a.branch < b.repo + "\0" + b.branch ? -1 : 1))) {
      results.push(await this.runContainer(tenantId, c, { manual: true, excludePathRegexes: input.excludePathRegexes }));
    }
    return results;
  }

  /** A `running` row whose lease expired belongs to a run that died (a crash or kill): mark it `failed`. A heartbeating run keeps its lease fresh and is left alone. */
  async reclaimStuck(tenantId: string): Promise<number> {
    const { store, log } = this.deps;
    const nowMs = this.now().getTime();
    let reclaimed = 0;
    for (const row of await store.list(tenantId)) {
      if (row.outcome !== "running" || row.leaseExpiresAt === null || Date.parse(row.leaseExpiresAt) >= nowMs) continue;
      await store.upsert(tenantId, {
        profileId: row.profileId,
        repo: row.repo,
        branch: row.branch,
        outcome: "failed",
        leaseExpiresAt: null,
        heartbeatAt: null,
        finishedAt: this.now().toISOString(),
        ...(row.status === "running" ? { status: "failed" as const } : {}),
      });
      this.metrics.count("conventions_runs_reclaimed_total");
      log.event("conventions.run_reclaimed", { tenantId, repo: row.repo, branch: row.branch, runId: row.profileId });
      reclaimed++;
    }
    return reclaimed;
  }

  /** `manual` bypasses the thresholds of ShouldRegenerate only; the flag, the allowlist and the lease always apply. */
  async runContainer(tenantId: string, container: { repo: string; branch: string }, options: ManualRunOptions = {}): Promise<RunResult> {
    const { repo, branch } = container;
    const { store, reader, log } = this.deps;
    const profileId = profileSourceId(repo, branch);
    const startedMs = this.now().getTime();
    // The ONE place `conventions_runs_total` is counted for a run (PublishProfile no longer counts), so every run ends in exactly
    // one counted outcome. `label` keeps the finer publish-side names (`publish_unavailable`, `no_container`, `cancelled`) the alerts use.
    const finish = (outcome: RunOutcome, detail: RunDetail, timed = false, label: string = outcome): RunResult => {
      const durationSeconds = (this.now().getTime() - startedMs) / 1000;
      this.metrics.count("conventions_runs_total", { outcome: label });
      if (timed) this.metrics.observe?.("conventions_run_duration_seconds", durationSeconds, { outcome });
      log.event("conventions.scheduled_run", { tenantId, repo, branch, runId: profileId, outcome, detail, durationMs: Math.round(durationSeconds * 1000) });
      return { repo, branch, outcome, detail };
    };

    if (!this.deps.enabled) return finish("skipped", "disabled");
    if (!this.deps.tenantIds.includes(tenantId)) return finish("skipped", "not_allowlisted");

    const scope: CodeContainerScope = { tenantId, repo, branch, excludePathRegexes: [] };
    let hashes: Record<string, string>;
    let prior: Awaited<ReturnType<ConventionRunStore["get"]>>;
    try {
      prior = await store.get(tenantId, profileId);
      const meta = await reader.readMetadata(scope, MAX_FILES);
      if (meta.contextDefaults === null) return finish("skipped", "no_container");
      hashes = Object.fromEntries(meta.files.map((f) => [f.path, f.contentHash.slice(0, SOURCE_HASH_CHARS)]));
      const decision = shouldRegenerate({ now: this.now(), manual: options.manual, rulesEnabled: this.deps.rulesEnabled === true, current: hashes, sensitivity: meta.contextDefaults.sensitivity, prior });
      if (!decision.regenerate) {
        // The age gauge measures checks, not publishes: an unchanged container was still checked.
        if (prior?.status === "published") await store.upsert(tenantId, { profileId, repo, branch, lastCheckedAt: this.now().toISOString() });
        return finish("unchanged", decision.reason);
      }
      return await this.generate(tenantId, scope, options.excludePathRegexes ?? [], prior, hashes, decision.reason, finish);
    } catch (error) {
      log.event("conventions.scheduled_run_error", { tenantId, repo, branch, error: error instanceof Error ? error.name : "unknown" });
      return finish("failed", "error");
    }
  }

  private async generate(
    tenantId: string,
    metaScope: CodeContainerScope,
    excludePathRegexes: readonly string[],
    prior: Awaited<ReturnType<ConventionRunStore["get"]>>,
    hashes: Record<string, string>,
    reason: RegenerateReason,
    finish: (outcome: RunOutcome, detail: RunDetail, timed?: boolean, label?: string) => RunResult,
  ): Promise<RunResult> {
    const { store, log } = this.deps;
    const { repo, branch } = metaScope;
    const scope: CodeContainerScope = { ...metaScope, excludePathRegexes };
    const profileId = profileSourceId(repo, branch);
    const leaseMs = this.deps.leaseMs ?? LEASE_MS;
    const stamp = (): Date => this.now();
    const live = prior?.status === "published";

    // Compare-and-set in the store: of two processes (scheduler and CLI, or two servers) exactly one wins; the loser writes nothing.
    const claimed = await store.claimLease(
      tenantId,
      {
        profileId, repo, branch,
        outcome: "running",
        startedAt: stamp().toISOString(),
        heartbeatAt: stamp().toISOString(),
        leaseExpiresAt: new Date(stamp().getTime() + leaseMs).toISOString(),
        ...(live ? {} : { status: "running" as const }),
      },
      stamp().toISOString(),
    );
    if (!claimed) return finish("skipped", "lease_held");
    const epoch = (await store.get(tenantId, profileId))?.epoch ?? 0;
    const heartbeat = (this.deps.heartbeatTimer ?? nodeHeartbeat)(() => {
      void store
        .upsert(tenantId, { profileId, repo, branch, heartbeatAt: stamp().toISOString(), leaseExpiresAt: new Date(stamp().getTime() + leaseMs).toISOString() })
        .catch((e) => log.event("conventions.heartbeat_failed", { tenantId, repo, branch, error: e instanceof Error ? e.name : "unknown" }));
    }, this.deps.heartbeatMs ?? HEARTBEAT_MS);

    const token = { cancelled: false };
    let publishReached = false;
    let publishOutcome: PublishOutcome | null = null;
    let failure: "timed_out" | "failed" | null = null;
    try {
      const work = async (): Promise<PublishOutcome> => {
        const evidence = await this.deps.evidence.execute(scope);
        if (token.cancelled) return "cancelled";
        if (this.deps.syncRules && evidence.ruleCandidates !== undefined) {
          try {
            await this.deps.syncRules.execute({ tenantId, profileId, candidates: evidence.ruleCandidates, complete: isHarvestComplete(evidence), skippedPathKeys: evidence.ruleSources?.skippedPathKeys, unfinishedPaths: evidence.ruleSources?.unfinishedPaths, sourceHashes: hashes, epoch });
          } catch (error) {
            log.event("conventions.rules_sync_failed", { tenantId, repo, branch, error: error instanceof Error ? error.name : "unknown" });
          }
          if (token.cancelled) return "cancelled";
        }
        publishReached = true;
        return (await this.deps.publish.execute({ tenantId, scope, evidence, epoch, isCancelled: () => token.cancelled })).outcome;
      };
      publishOutcome = await withTimeout(work(), this.deps.runTimeoutMs ?? RUN_TIMEOUT_MS, "conventions run");
    } catch (error) {
      token.cancelled = true;
      failure = error instanceof TimeoutError ? "timed_out" : "failed";
      log.event("conventions.scheduled_run_error", { tenantId, repo, branch, error: error instanceof Error ? error.name : "unknown" });
    } finally {
      heartbeat.cancel();
    }

    const finishedAt = stamp().toISOString();
    try {
      if (publishOutcome === "published") {
        await store.upsert(tenantId, { profileId, repo, branch, sourceHashes: hashes, generatedAt: finishedAt, leaseExpiresAt: null, heartbeatAt: null });
      } else {
        // `publish_unavailable` was already recorded by PublishProfile (it unpublished); every other end state is recorded here.
        const outcome = failure ?? (publishOutcome === "publish_unavailable" ? undefined : (publishOutcome ?? "failed"));
        await store.upsert(tenantId, {
          profileId, repo, branch,
          ...(outcome === undefined ? {} : { outcome }),
          leaseExpiresAt: null, heartbeatAt: null, finishedAt,
          ...(!live && (failure !== null || !publishReached) ? { status: "failed" as const } : {}),
        });
      }
    } catch (error) {
      // The lease then expires and the next tick reclaims it; the profile itself was already settled by PublishProfile.
      log.event("conventions.release_failed", { tenantId, repo, branch, error: error instanceof Error ? error.name : "unknown" });
    }

    if (failure === "timed_out") return finish("timed_out", reason, true);
    if (failure === "failed") return finish("failed", reason, true);
    if (publishOutcome === "published") return finish("published", reason, true);
    return finish(publishOutcome === "publish_unavailable" ? "failed" : "skipped", publishOutcome ?? "error", true, publishOutcome ?? "failed");
  }
}
