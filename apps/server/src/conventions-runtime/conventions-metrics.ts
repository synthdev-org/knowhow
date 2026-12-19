// OpenTelemetry instruments behind packages/conventions' `ConventionsMetrics` sink (plan Phase 2 observability). The sink takes
// free-form names and labels, so this adapter is where cardinality is bounded: only the names below exist, and only the
// `outcome`/`reason`/`kind` labels with short snake_case values pass (a tenant or repo id can never become a label here).
import type { Meter } from "@opentelemetry/api";

import type { ConventionsMetrics, ProfileHealth } from "@knowhow/conventions";

const COUNTERS: Readonly<Record<string, string>> = {
  conventions_runs_total: "Convention profile runs, by outcome.",
  conventions_reconcile_failures_total: "Protective reconcile failures (a tenant or one profile), retried next tick.",
  conventions_reconcile_skipped_total: "Reconcile cycles skipped by the incomplete-live-set guard, by reason. Sustained means containers are not being listed.",
  conventions_redactions_total: "Secret-like strings redacted from profile content, by pattern kind (never the value).",
  conventions_scheduler_tick_failures_total: "Scheduler ticks that failed outright (tenant enumeration failed); kind=generation for the generation scheduler, no label for the reconcile.",
  conventions_items_total: "Measured convention items per measure module (family) and disposition (kept, disabled, over_quota, invalid, duplicate, module_failed, no_input). Families are the registry's bounded set.",
  conventions_pattern_labels_total: "Architecture-pattern labels per catalog pattern and disposition (published, or the reason withheld: disabled, signal_unmeasured, required_unmet, contradicted, too_few_families, too_little_weight, subsumed). Bounded: the fixed catalog times seven.",
  conventions_runs_reclaimed_total: "Runs left `running` past their lease (a crash or kill) and marked failed. A slow but heartbeating run is never reclaimed.",
};
const LABEL_KEYS = new Set(["outcome", "reason", "kind", "family", "disposition", "pattern"]);
const LABEL_VALUE = /^[a-z0-9_.-]{1,40}$/i;

export interface ConventionsTelemetry {
  metrics: ConventionsMetrics;
  setEnabled(enabled: boolean): void;
  /** Allowlisted tenants only (the caller's contract), so the `tenant` label is bounded by the operator's own list. */
  setProfileHealth(tenantId: string, health: ProfileHealth): void;
  setLastSuccessfulTick(at: Date): void;
}

export function createConventionsTelemetry(meter: Meter): ConventionsTelemetry {
  const counters = new Map(Object.entries(COUNTERS).map(([name, description]) => [name, meter.createCounter(name, { description })] as const));
  const duration = meter.createHistogram("conventions_run_duration_seconds", { description: "Wall-clock seconds of one scheduled container run, by outcome (published, timed_out, failed, skipped).", unit: "s" });
  const enabled = meter.createGauge("conventions_enabled", { description: "1 when CONVENTIONS_ENABLED is on. Age and zero-profile alerts are suppressed while 0." });
  const age = meter.createGauge("conventions_oldest_profile_age_seconds", { description: "Seconds since the oldest published profile of an allowlisted tenant was last successfully checked or published.", unit: "s" });
  const profiles = meter.createGauge("conventions_profiles", { description: "Published profiles per allowlisted tenant." });
  const tick = meter.createGauge("conventions_last_successful_tick_timestamp", { description: "Unix seconds of the last successful reconcile tick (liveness).", unit: "s" });
  return {
    metrics: {
      count(name, labels, value = 1) {
        const counter = counters.get(name);
        if (!counter) return;
        const attributes: Record<string, string> = {};
        for (const [k, v] of Object.entries(labels ?? {})) if (LABEL_KEYS.has(k)) attributes[k] = LABEL_VALUE.test(v) ? v : "other";
        counter.add(value, attributes);
      },
      observe(name, seconds, labels) {
        if (name !== "conventions_run_duration_seconds") return;
        const outcome = labels?.outcome;
        duration.record(seconds, outcome !== undefined && LABEL_VALUE.test(outcome) ? { outcome } : { outcome: "other" });
      },
    },
    setEnabled: (on) => enabled.record(on ? 1 : 0),
    setProfileHealth(tenantId, health) {
      age.record(health.oldestAgeSeconds, { tenant: tenantId });
      profiles.record(health.profiles, { tenant: tenantId });
    },
    setLastSuccessfulTick: (at) => tick.record(Math.floor(at.getTime() / 1000)),
  };
}
