// PublishProfile (PRD R12-R15, R29; plan Phase 2). Order is rule 9's: render, read the container's sensitivity (fail
// closed), `indexDocument` (an upsert, so a crash before the run is recorded is retry-safe, plan A10), then record the run.
import type { CodeContainerReader, CodeContainerScope, DocumentIngest } from "@knowhow/indexing";

import { applyRulesSection, renderProfile, type ProfileEvidence } from "../domain/render-profile.js";
import { renderRulesSection } from "../domain/rules/section.js";
import { assembleProfileClaims, type AssembleOptions } from "./assemble-profile-claims.js";
import { profileSourceId, PROFILE_SOURCE } from "../domain/profile-identity.js";
import { NOOP_METRICS, type ConventionRuleStore, type ConventionRunStore, type ConventionsMetrics, type StructuredLog } from "../domain/ports.js";
import { isLooserThan, readContainerSensitivity } from "../domain/sensitivity.js";
import { buildProfileWrite, recordPendingLooserStamp, recordPublished, unpublish } from "./profile-io.js";

export interface PublishProfileDeps {
  /** CONVENTIONS_DISABLED_ITEMS / CONVENTIONS_PATTERNS_ENABLED, handed to claim assembly (plan-conventions-pattern-catalog.md Phase 1; read by the pattern engine from Phase 5). */
  claimOptions?: Pick<AssembleOptions, "disabledItems" | "patternsEnabled">;
  /** CONVENTIONS_RULES_ENABLED (docs/plans/plan-conventions-sourced-rules.md): the approved-rules store and CONVENTIONS_RULES_MAX. Absent = the document is exactly the deterministic profile. */
  rules?: { store: Pick<ConventionRuleStore, "approved">; max?: number };
  ingest: Pick<DocumentIngest, "indexDocument" | "deleteDocument">;
  reader: Pick<CodeContainerReader, "readMetadata">;
  store: ConventionRunStore;
  log: StructuredLog;
  metrics?: ConventionsMetrics;
  now?: () => Date;
}

export interface PublishProfileInput {
  tenantId: string;
  scope: CodeContainerScope;
  evidence: ProfileEvidence;
  /** The run epoch observed when the run started; a purge since then cancels the publish. Defaults to the stored one. */
  epoch?: number;
  /** True once the caller gave up on this run (a timeout: `withTimeout` cancels nothing). Checked before any write, so a timed-out run never publishes. */
  isCancelled?: () => boolean;
}

export type PublishOutcome = "published" | "publish_unavailable" | "no_container" | "cancelled";

export class PublishProfile {
  private readonly metrics: ConventionsMetrics;
  private readonly now: () => Date;

  constructor(private readonly deps: PublishProfileDeps) {
    this.metrics = deps.metrics ?? NOOP_METRICS;
    this.now = deps.now ?? (() => new Date());
  }

  async execute(input: PublishProfileInput): Promise<{ outcome: PublishOutcome }> {
    const { tenantId, scope } = input;
    const { store, ingest, log } = this.deps;
    const profileId = profileSourceId(scope.repo, scope.branch);
    const prior = await store.get(tenantId, profileId);
    const startEpoch = input.epoch ?? prior?.epoch ?? 0;
    const io = { ingest, store };
    // One run-summary line per run (plan Phase 2). The `convention_run` row is keyed by the profile id, so that is the run id;
    // `estimatedTokens` is 0 until Phase 3's LLM path spends any. Never carries content.
    const summarise = (outcome: PublishOutcome | "failed") => {
      log.event("conventions.run_summary", { tenantId, repo: scope.repo, branch: scope.branch, runId: profileId, outcome, estimatedTokens: prior?.tokensEstimated ?? 0 });
    };
    // `conventions_runs_total` is counted once per run by RunConventions (a throw before this write path used to go uncounted here).
    const done = (outcome: PublishOutcome) => {
      summarise(outcome);
      return { outcome };
    };

    const read = await readContainerSensitivity(this.deps.reader, scope);
    if (read.kind === "unavailable") {
      // R29: a failed or ambiguous read unpublishes (a skip would leave the old, possibly looser, profile searchable).
      log.event("conventions.publish_unavailable", { tenantId, repo: scope.repo, branch: scope.branch, reason: read.reason });
      await unpublish(io, { tenantId, repo: scope.repo, branch: scope.branch, outcome: "publish_unavailable", now: this.now() });
      return done("publish_unavailable");
    }
    if (read.kind === "empty") return done("no_container");

    const now = this.now();
    // Default selection only: the document carries system-rendered claims and no model text (plan Phase 3, deferred LLM layer).
    const assembled = assembleProfileClaims(input.evidence, this.deps.claimOptions);
    for (const { pattern, disposition } of assembled.patternDispositions) this.metrics.count("conventions_pattern_labels_total", { pattern, disposition });
    const rendered = renderProfile(scope.repo, scope.branch, input.evidence, assembled.claims, assembled.patternSection);
    if (Object.keys(rendered.redactions).length > 0) {
      log.event("conventions.redactions", { repo: scope.repo, branch: scope.branch, counts: rendered.redactions });
      for (const [kind, n] of Object.entries(rendered.redactions)) this.metrics.count("conventions_redactions_total", { kind }, n);
    }
    // Sourced rules: ONLY approved, fresh rows (status 'approved'; sync moves a vanished quote to 'stale') reach the document. A failed read publishes
    // the deterministic profile without the section, never a stale or unapproved rule.
    let content = rendered.content;
    if (this.deps.rules) {
      try {
        content = applyRulesSection(rendered.content, renderRulesSection(await this.deps.rules.store.approved(tenantId, profileId), { max: this.deps.rules.max }).text);
      } catch (error) {
        log.event("conventions.rules_read_failed", { tenantId, repo: scope.repo, branch: scope.branch, error: error instanceof Error ? error.name : "unknown" });
      }
    }
    const write = buildProfileWrite({ tenantId, repo: scope.repo, branch: scope.branch, title: rendered.title, content, container: read.defaults, prior, now });

    if (input.isCancelled?.() || ((await store.get(tenantId, profileId))?.epoch ?? 0) !== startEpoch) return done("cancelled");
    try {
      await recordPendingLooserStamp(io, { tenantId, repo: scope.repo, branch: scope.branch, prior, next: write.sensitivity });
      await ingest.indexDocument(write.input);
    } catch (error) {
      // The old profile survives a failed write (one BEGIN..COMMIT inside indexing). Unless it is now LOOSER than the
      // container: then it must not stay searchable (R29), and a prior with no record is unverifiable.
      if (prior === null || isLooserThan(prior.sensitivity, write.sensitivity)) {
        await unpublish(io, { tenantId, repo: scope.repo, branch: scope.branch, outcome: "failed", now: this.now() }).catch((e) => log.event("conventions.unpublish_failed", { tenantId, repo: scope.repo, branch: scope.branch, error: e instanceof Error ? e.name : "unknown" }));
      } else {
        await store.upsert(tenantId, { profileId, repo: scope.repo, branch: scope.branch, outcome: "failed", finishedAt: this.now().toISOString() });
      }
      summarise("failed");
      throw error;
    }

    // A purge that landed while we were writing must not be undone by this run.
    if (((await store.get(tenantId, profileId))?.epoch ?? 0) !== startEpoch) {
      await ingest.deleteDocument(tenantId, PROFILE_SOURCE, profileId);
      return done("cancelled");
    }
    // R29 race: the container may have tightened between our sensitivity read and the write above (a restricted file ingested
    // meanwhile), leaving a document looser than its container until the next reconcile. Re-read once after the write and fail closed.
    const after = await readContainerSensitivity(this.deps.reader, scope);
    if (after.kind !== "ok" || isLooserThan(write.sensitivity, after.defaults.sensitivity)) {
      log.event("conventions.publish_unavailable", { tenantId, repo: scope.repo, branch: scope.branch, reason: after.kind === "ok" ? "sensitivity_raised_during_publish" : after.kind === "empty" ? "empty" : after.reason });
      await unpublish(io, { tenantId, repo: scope.repo, branch: scope.branch, outcome: "publish_unavailable", now: this.now() });
      return done("publish_unavailable");
    }
    await recordPublished(io, write, { tenantId, repo: scope.repo, branch: scope.branch, title: rendered.title, content, now: this.now(), outcome: "published", baseContent: this.deps.rules ? rendered.content : null });
    return done("published");
  }
}
