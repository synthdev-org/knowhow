// Config namespace: RECONCILIATION_* only (architecture rule 13 — this
// loader reads only its own module's env vars, mirroring
// connectors-webhook.config.ts's own convention).
//
// `RECONCILIATION_ENABLED` is reconciliation/'s own incident-response kill
// switch (spec-reconciliation.md "Composition root wiring": "under its own
// RECONCILIATION_* config namespace ... an enable/disable kill switch
// matching CONNECTORS_WEBHOOK_ENABLED's precedent") — the same
// `enabledUnlessLiterallyFalse` convention `CONNECTORS_WEBHOOK_ENABLED`/
// `ACCOUNTS_HTTP_TRANSPORT_ENABLED`/`CONNECTORS_{CONFLUENCE,SLACK,GITHUB,
// CODE}_ENABLED` already use (see connectors-webhook.config.ts's own header
// comment for why this deviates from the repo's more common `=== "true"`
// idiom: a typo'd env value must never silently disable a surface that
// defaults open). This is a SEPARATE gate from `tenantIds` below — main.ts
// only starts the ReconciliationScheduler when BOTH `enabled` is true AND
// at least one tenant is configured (spec-reconciliation.md's own "Composition
// root wiring" + this file's own instructions: "if reconciliation is enabled
// and has at least one configured tenant id").
//
// `tenantIds` mirrors `indexing.config.ts`'s `INDEXING_RAPTOR_TENANT_IDS`/
// `INDEXING_COMMUNITY_DETECTION_TENANT_IDS` parsing exactly — config-driven
// tenant enumeration, since tenancy/ has no "list all tenants" port by
// design (spec-reconciliation.md "Composition root wiring": "reconciliation/'s
// dependency on tenancy/'s TenantResolver, for connection routing —
// identical to how indexing/'s own RAPTOR/community-detection batch jobs
// already resolve a tenant's db_target").

import { enabledUnlessLiterallyFalse } from "./parse-boolean.js";
import { parseOptionalNumber } from "./parse-number.js";

export interface ReconciliationConfig {
  /** RECONCILIATION_ENABLED — kill switch (default true; disabled only by
   * the literal string "false"). */
  readonly enabled: boolean;
  /** RECONCILIATION_SWEEP_INTERVAL_MS — decision 8's "weekly, configurable"
   * cadence. Default: 7 * 24 * 60 * 60 * 1000 (one week) — the SAME coarse
   * "correctness-tolerant cadence knob" reasoning
   * `indexing.config.ts`'s `RaptorConfig.intervalMs`/`CommunityDetectionConfig.intervalMs`
   * already document for their own 6-hour defaults, just weekly rather than
   * every-6-hours per decision 8's own "tighter than wiki/'s quarterly
   * ReconcileStructure ... looser than daily" reasoning. */
  readonly intervalMs: number;
  /** RECONCILIATION_MAX_JUDGMENTS_PER_RUN — Non-functional requirements'
   * cost guardrail, per tenant per sweep. Default 200 — the spec's own
   * proposed starting value ("propose starting at 200 and tuning against
   * real corpus/cost data once phase 3 ships"; Decision log: "assumption
   * pending validation"). */
  readonly maxJudgmentsPerRun: number;
  /** RECONCILIATION_PRE_FILTER_THRESHOLD — decision 2's configurable
   * pre-filter cutoff. `reconciliation/domain`'s `scorePreFilterCandidate`
   * (packages/reconciliation/src/domain/pre-filter.ts) combines five
   * weighted [0, 1]-normalized signals (similarity/age/trustTier/fanIn/
   * priorFlag, weights summing to 1.0) into a single score that is itself
   * always in [0, 1] (`clamp01` in that file). Default 0.5 — the midpoint of
   * that range, a reasonable "more likely conflicting than not" starting
   * cutoff given no real corpus data yet to tune against (same "assumption
   * pending validation" status as `maxJudgmentsPerRun` above and the spec's
   * other unsized defaults). */
  readonly preFilterThreshold: number;
  /** RECONCILIATION_TENANT_IDS — every tenant to run ReconciliationSweep
   * for, on every tick. Config-driven, not discovered (tenancy/ has no
   * "list all tenants" port by design) — same convention as
   * `INDEXING_RAPTOR_TENANT_IDS`/`INDEXING_COMMUNITY_DETECTION_TENANT_IDS`. */
  readonly tenantIds: string[];
  /** RECONCILIATION_FIND_CANDIDATES_LIMIT — `ReconciliationSource.findConflictCandidates`'s
   * own per-seed `limit` (how many same-subject peer facts to consider per
   * seed fact). Default 20 — small enough to keep one seed's candidate
   * fan-out bounded (this is a per-SEED cap, multiplied by however many
   * seeds `listFactIdsPageSize` below yields in one sweep page), large
   * enough that a seed with several genuinely-similar peers isn't
   * truncated before the pre-filter even gets to score them. */
  readonly findCandidatesLimit: number;
  /** RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE — `ReconciliationSource.listFactIds`'s
   * per-sweep page size (`ReconciliationSweep`'s own design note: "ONE PAGE
   * PER SWEEP, not an attempt to exhaust the whole tenant's fact store").
   * Default 50 — bounds one sweep's own read-side cost (50 seeds *
   * `findCandidatesLimit` candidates each, before any pre-filtering) at a
   * size a weekly cadence can comfortably work through, per decision 8's
   * "Bound the work" goal; a tenant with a fact store larger than one
   * page's worth simply has its remaining facts picked up by a later sweep
   * (`listFactIds`'s own "most-recently-asserted first" ordering, per that
   * port's own doc comment). */
  readonly listFactIdsPageSize: number;
}

const DEFAULT_SWEEP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // one week (decision 8)
const DEFAULT_MAX_JUDGMENTS_PER_RUN = 200; // Non-functional requirements' proposed starting value
const DEFAULT_PRE_FILTER_THRESHOLD = 0.5; // midpoint of scorePreFilterCandidate's [0, 1] range
const DEFAULT_FIND_CANDIDATES_LIMIT = 20;
const DEFAULT_LIST_FACT_IDS_PAGE_SIZE = 50;

function parseTenantIds(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  return raw
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

export function loadReconciliationConfig(): ReconciliationConfig {
  return {
    enabled: enabledUnlessLiterallyFalse(process.env.RECONCILIATION_ENABLED),
    intervalMs:
      parseOptionalNumber("RECONCILIATION_SWEEP_INTERVAL_MS", process.env.RECONCILIATION_SWEEP_INTERVAL_MS) ??
      DEFAULT_SWEEP_INTERVAL_MS,
    maxJudgmentsPerRun:
      parseOptionalNumber("RECONCILIATION_MAX_JUDGMENTS_PER_RUN", process.env.RECONCILIATION_MAX_JUDGMENTS_PER_RUN) ??
      DEFAULT_MAX_JUDGMENTS_PER_RUN,
    preFilterThreshold:
      parseOptionalNumber("RECONCILIATION_PRE_FILTER_THRESHOLD", process.env.RECONCILIATION_PRE_FILTER_THRESHOLD) ??
      DEFAULT_PRE_FILTER_THRESHOLD,
    tenantIds: parseTenantIds(process.env.RECONCILIATION_TENANT_IDS),
    findCandidatesLimit:
      parseOptionalNumber("RECONCILIATION_FIND_CANDIDATES_LIMIT", process.env.RECONCILIATION_FIND_CANDIDATES_LIMIT) ??
      DEFAULT_FIND_CANDIDATES_LIMIT,
    listFactIdsPageSize:
      parseOptionalNumber("RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE", process.env.RECONCILIATION_LIST_FACT_IDS_PAGE_SIZE) ??
      DEFAULT_LIST_FACT_IDS_PAGE_SIZE,
  };
}
