// Ports owned by conventions/domain (architecture rule 3). The indexing read ports
// (`CodeContainerReader`, `OffLoopCodeParser`) are consumed straight from indexing's barrel - one
// implementation each, so no wrapper port (plan Phase 1).

import type { ConventionRuleRecord, RuleDecision, RuleSourceClass, RuleStatus, RuleUnit } from "./dtos.js";
import type { SyncContext } from "./rules/transitions.js";

/** Structured, content-free log sink. Fields never carry file content or a redacted value. */
export interface StructuredLog {
  event(name: string, fields: Record<string, unknown>): void;
}

/** Counter sink. Names follow the plan's metric list (`conventions_*_total`); labels are bounded enums, never ids or content. */
export interface ConventionsMetrics {
  count(name: string, labels?: Record<string, string>, value?: number): void;
  /** A measured value in seconds (`conventions_run_duration_seconds`). Optional so a counter-only sink stays valid. */
  observe?(name: string, seconds: number, labels?: Record<string, string>): void;
}

export const NOOP_METRICS: ConventionsMetrics = { count: () => { /* noop */ } };

export type RunStatus = "published" | "unpublished" | "removed" | "purged" | "running" | "failed";

/** One `convention_run` row (the table `conventions/` alone owns, rule 11). Plain data only. */
export interface ConventionRunRecord {
  tenantId: string;
  /** The profile document's `source_id`, `conventions:<repo>:<branch>`. */
  profileId: string;
  repo: string;
  branch: string;
  status: RunStatus;
  /** Fingerprint of the rendered document that was last published. */
  contentFingerprint: string | null;
  /** The sensitivity the published profile was stamped with (compared to the container's on every reconcile). */
  sensitivity: "public" | "internal" | "restricted" | "confidential" | null;
  /** Fingerprint of the whole stamped context (sensitivity, scopes, tier). */
  sensitivityFingerprint: string | null;
  /** The last rendered document, kept so a sensitivity re-stamp needs no re-analysis. */
  title: string | null;
  content: string | null;
  /** The rendered document WITHOUT the "Stated rules" section (sourced rules, R23): a rule decision recomposes from it, so no re-analysis is needed. Null when rules are off. */
  baseContent: string | null;
  /** A rule decision was saved but the republish did not happen (lease held, failure, sensitivity unreadable): the next reconcile tick republishes. */
  rulesDirty: boolean;
  /** Source timestamp handed to `indexDocument`; only moves when content or stamp changes, so an unchanged republish dedups. */
  publishedAt: string | null;
  /** Consecutive reconcile cycles the container was absent from a trusted listing (R16). */
  missingCycles: number;
  /** Consecutive reconcile cycles the container listing was empty while profiles existed (the guard's two-cycle rule). */
  emptyListingCycles: number;
  /** Bumped by `PurgeProfiles`; a run that observed a lower value must not publish. */
  epoch: number;
  /** `path -> truncated content hash` of the container's files as of the last successful generation (the 5% trigger's baseline). */
  sourceHashes: Record<string, string> | null;
  /** When the last successful generation ran (the 24 h window's clock). */
  generatedAt: string | null;
  leaseExpiresAt: string | null;
  heartbeatAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  tokensEstimated: number;
  outcome: string | null;
  lastCheckedAt: string | null;
  updatedAt: string;
}

/** `undefined` keeps the stored value, `null` clears it. `repo`/`branch` seed a new row. */
export type ConventionRunPatch = {
  profileId: string;
  repo: string;
  branch: string;
} & Partial<{ [K in Exclude<keyof ConventionRunRecord, "tenantId" | "profileId" | "repo" | "branch" | "updatedAt" | "epoch">]: ConventionRunRecord[K] }>;

export interface ConventionRunStore {
  get(tenantId: string, profileId: string): Promise<ConventionRunRecord | null>;
  list(tenantId: string): Promise<ConventionRunRecord[]>;
  /** Insert-or-update; atomic per row. */
  upsert(tenantId: string, patch: ConventionRunPatch): Promise<void>;
  /**
   * Atomic compare-and-set claim of a run lease: writes `patch` (which carries the new `leaseExpiresAt`) and returns true only when
   * the row is absent, has no lease, or its lease expired at or before `nowIso`. A live lease is left untouched and false is returned.
   */
  claimLease(tenantId: string, patch: ConventionRunPatch, nowIso: string): Promise<boolean>;
  /** Creates the row when absent (status `purged`); returns the new epoch. */
  bumpEpoch(tenantId: string, profileId: string, repo: string, branch: string): Promise<number>;
}

// --- Sourced rules (docs/plans/plan-conventions-sourced-rules.md "Persistence"). `convention_rule` is owned by conventions/ alone (rule 11).

export type DecisionResult =
  | { kind: "ok"; rule: ConventionRuleRecord; changed: boolean; previous: RuleStatus }
  | { kind: "not_found" }
  /** `expectedStatus` is stale. `current` lets the caller refresh. */
  | { kind: "conflict"; current: RuleStatus }
  | { kind: "refused"; current: RuleStatus };

export interface RuleListFilter {
  profileId?: string;
  status?: RuleStatus;
}
export interface RuleListPage {
  items: ConventionRuleRecord[];
  nextCursor: string | null;
}

export interface ConventionRuleStore {
  /** Keyset-paginated by (profileId, ruleId); `limit` is clamped by the adapter. */
  list(tenantId: string, filter: RuleListFilter, cursor: string | null, limit: number): Promise<RuleListPage>;
  get(tenantId: string, profileId: string, ruleId: string): Promise<ConventionRuleRecord | null>;
  /** Merge one harvest into the profile's rows (`planSync`), atomically. */
  sync(tenantId: string, profileId: string, candidates: readonly RuleUnit[], ctx: SyncContext): Promise<{ inserted: number; refreshed: number; restored: number; staled: number; deleted: number }>;
  /** Atomic read-check-write under a row lock (`planDecision`). */
  decide(tenantId: string, profileId: string, ruleId: string, decision: RuleDecision, expectedStatus: RuleStatus, userId: string, nowIso: string): Promise<DecisionResult>;
  /** pending -> approved for every pending rule of one source class in a profile; returns the approved ids. */
  approvePendingOfClass(tenantId: string, profileId: string, sourceClass: RuleSourceClass, userId: string, nowIso: string): Promise<string[]>;
  /** Status `approved` only (stale rows are `stale`, so they never appear here). Ranking and caps are the renderer's. */
  approved(tenantId: string, profileId: string): Promise<ConventionRuleRecord[]>;
  /** Retention: a purge removes the quotes (user-repo content). */
  deleteProfile(tenantId: string, profileId: string): Promise<number>;
}
