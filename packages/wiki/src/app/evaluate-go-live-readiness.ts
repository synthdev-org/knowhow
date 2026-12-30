// EvaluateGoLiveReadiness — FR7/FR12; spec-wiki.md "Go-live readiness";
// plan-phase-6.md item 7. Flips `wiki.tenant_config.status` from
// `go-live-pending` to `active` once N consecutive trailing runs' structural
// signatures drift below a threshold (or a maintainer manually overrides),
// and creates the tenant's SINGLE `front_door` page exactly once, on that
// flip — never on every evaluation, and never a second time on a later,
// already-active re-evaluation (StructureStore.activateTenant's own
// idempotency guarantee, backed by `wiki.page`'s partial unique index, is
// what makes the "exactly once" promise hold even under a race; this use
// case ALSO short-circuits before that call when already-active, purely to
// avoid the wasted Inventory-derived observation read/compute on a tenant
// that has nothing left to evaluate).
//
// RESET SEMANTICS (task brief: "document your reset semantics"): this use
// case keeps NO separate persistent "consecutive stable count" counter of
// its own. Every evaluation re-derives stability from the CURRENT trailing
// window of `wiki.structure_observation` rows: the most recent
// `minStableRuns + 1` rows, diffed pairwise. A single non-stable run "resets
// the count" purely as a side effect of this sliding window — it makes the
// current window's pairwise diffs fail the "all N pairs below threshold"
// check, so THIS evaluation reports not-yet-stable; the NEXT evaluation's
// window naturally shifts forward (new reruns push the bad pair out of the
// trailing `minStableRuns + 1` once enough new stable runs have
// accumulated). There is no explicit reset step because there is no counter
// to reset — recomputing from scratch each time is what "reset" reduces to.
import type { ActivateTenantResult, PageWrite, TenantConfigRecord } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { TenantConfigNotFoundError } from "./errors.js";
import { topLevelDriftFraction } from "./structure-tree.js";

/** v1 shipped default (spec-wiki.md "Go-live readiness"):
 * `WIKI_GOLIVE_MIN_STABLE_RUNS`. */
export const DEFAULT_MIN_STABLE_RUNS = 3;
/** v1 shipped default, expressed as a PERCENTAGE (spec-wiki.md: "<5% of
 * top-level categories changed"): `WIKI_GOLIVE_MAX_DRIFT_PCT`. */
export const DEFAULT_MAX_DRIFT_PCT = 5;

const FRONT_DOOR_SLUG = "front-door";
const FRONT_DOOR_TITLE = "Home";

export interface EvaluateGoLiveReadinessConfig {
  minStableRuns?: number;
  maxDriftPct?: number;
}

export interface EvaluateGoLiveReadinessDeps {
  structureStore: StructureStore;
  config?: EvaluateGoLiveReadinessConfig;
}

export interface EvaluateGoLiveReadinessOpts {
  /** The human-override safety valve (spec-wiki.md: "a maintainer reviews
   * the proposed structure and manually approves go-live regardless of the
   * automatic signal") — skips the consecutive-stable-run computation
   * entirely and activates immediately. */
  manualOverride?: boolean;
}

export interface EvaluateGoLiveReadinessResult {
  tenantConfig: TenantConfigRecord;
  /** True iff THIS call performed the go-live-pending -> active flip (never
   * true for an already-active tenant, even under `manualOverride`). */
  activated: boolean;
  frontDoorPage?: ActivateTenantResult["frontDoorPage"];
}

function frontDoorPageWrite(): PageWrite {
  return {
    slug: FRONT_DOOR_SLUG,
    title: FRONT_DOOR_TITLE,
    kind: "front_door",
    memberEntityIds: [],
    sidebarPath: "",
    status: "published",
    origin: "reconciled",
  };
}

export class EvaluateGoLiveReadiness {
  constructor(private readonly deps: EvaluateGoLiveReadinessDeps) {}

  async execute(tenantID: string, opts: EvaluateGoLiveReadinessOpts = {}): Promise<EvaluateGoLiveReadinessResult> {
    const tenantConfig = await this.deps.structureStore.getTenantConfig(tenantID);
    if (tenantConfig === null) {
      throw new TenantConfigNotFoundError(tenantID);
    }
    if (tenantConfig.status === "active") {
      return { tenantConfig, activated: false };
    }

    if (opts.manualOverride === true) {
      const result = await this.deps.structureStore.activateTenant(tenantID, frontDoorPageWrite());
      return { tenantConfig: result.tenantConfig, activated: true, frontDoorPage: result.frontDoorPage };
    }

    const minStableRuns = this.deps.config?.minStableRuns ?? DEFAULT_MIN_STABLE_RUNS;
    const maxDriftPct = this.deps.config?.maxDriftPct ?? DEFAULT_MAX_DRIFT_PCT;

    // minStableRuns PAIRS need minStableRuns + 1 rows (newest-first).
    const observations = await this.deps.structureStore.listObservations(tenantID, { limit: minStableRuns + 1 });
    if (observations.length < minStableRuns + 1) {
      return { tenantConfig, activated: false }; // not enough convergence signal accumulated yet
    }

    const isStable = observations.every((observation, index) => {
      if (index === observations.length - 1) return true; // last row has no older neighbor to pair with
      const older = observations[index + 1];
      if (older === undefined) return true;
      const driftFraction = topLevelDriftFraction(older.signature, observation.signature);
      return driftFraction * 100 < maxDriftPct;
    });
    if (!isStable) {
      return { tenantConfig, activated: false };
    }

    const result = await this.deps.structureStore.activateTenant(tenantID, frontDoorPageWrite());
    return { tenantConfig: result.tenantConfig, activated: true, frontDoorPage: result.frontDoorPage };
  }
}
