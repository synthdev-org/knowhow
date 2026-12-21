// Composition of conventions/ for apps/server (plan Phase 2). What runs here is the PROTECTIVE half only: the reconcile loop
// (sensitivity re-check, orphan removal) and the purge use case. It runs whatever CONVENTIONS_ENABLED says, and ignores
// CONVENTIONS_TENANT_IDS for tenant enumeration, so flipping the rollback switches never stops protection. Generation is the
// operator CLI `tooling/conventions-run-cli.ts` (deterministic, no LLM; it builds its own adapters and reads the same flags).
// The scheduled generation (Phase 4) is a SECOND scheduler, started only when the caller supplies `evidence` and the allowlist is
// non-empty. It visits only allowlisted tenants and generates only while CONVENTIONS_ENABLED is on; with the flag off its tick
// still reclaims stuck runs and does nothing else.
import type { TenantLister, TenantResolver } from "@knowhow/tenancy";
import type { DocumentIngest } from "@knowhow/indexing";
import { PgCodeContainerReader } from "@knowhow/indexing";
import {
  BuildDeterministicEvidence,
  type BuildDeterministicEvidenceDeps,
  ConsoleStructuredLog,
  ConventionRuleAdminService,
  type ConventionRuleAdmin,
  GenerationScheduler,
  measureProfileHealth,
  PgConventionRuleStore,
  PgConventionRunStore,
  PublishProfile,
  PurgeProfiles,
  ReconcileProfiles,
  ReconcileScheduler,
  RepublishWithRules,
  RunConventions,
  SyncRules,
  type ScheduleTick,
  type StructuredLog,
  type TenantPoolMap,
} from "@knowhow/conventions";

import { describeConventionsConfig, type ConventionsConfig } from "../config/conventions.config.js";
import type { ConventionsTelemetry } from "./conventions-metrics.js";

/** Bounds the window between a container's sensitivity change and the profile being re-stamped or unpublished (plan decision 4). */
export const RECONCILE_INTERVAL_MS = 10 * 60 * 1000;
/** How often the generation scheduler looks at each allowlisted container (a metadata read per container; a run only when ShouldRegenerate says so). */
export const GENERATION_INTERVAL_MS = 15 * 60 * 1000;

export interface ConventionsRuntimeDeps {
  config: ConventionsConfig;
  pools: TenantPoolMap;
  tenantResolver: TenantResolver;
  /** Parser and resolvers for the evidence stage; absent = no generation scheduler (the protective half only). */
  evidenceDeps?: Pick<BuildDeterministicEvidenceDeps, "parser" | "resolvers">;
  generationIntervalMs?: number;
  /** Only `indexDocument`, `deleteDocument` and `listDocumentRefs` are used. */
  ingest: Pick<DocumentIngest, "indexDocument" | "deleteDocument" | "listDocumentRefs">;
  tenants: Pick<TenantLister, "listCreatedBefore">;
  telemetry: ConventionsTelemetry;
  log?: StructuredLog;
  now?: () => Date;
  scheduleTick?: ScheduleTick;
  reconcileIntervalMs?: number;
}

export interface ConventionsRuntime {
  /** True only when generation may run: the flag is on AND at least one tenant is allowlisted. */
  generationActive: boolean;
  reconcile: ReconcileProfiles;
  purge: PurgeProfiles;
  scheduler: ReconcileScheduler;
  /** The generation scheduler and its use case; null when no evidence dependencies were supplied or nobody is allowlisted. */
  generation: { scheduler: GenerationScheduler; runner: RunConventions } | null;
  /** The port accounts/ consumes for the rule-approval routes; null unless CONVENTIONS_RULES_ENABLED (the routes then do not exist). */
  ruleAdmin: ConventionRuleAdmin | null;
  /** Logs the effective switches, then starts the protective loop with one immediate tick. */
  start(): void;
  stop(): void;
}

export function composeConventions(deps: ConventionsRuntimeDeps): ConventionsRuntime {
  const { config, telemetry } = deps;
  const log = deps.log ?? new ConsoleStructuredLog();
  const now = deps.now ?? (() => new Date());
  const store = new PgConventionRunStore({ pools: deps.pools, tenantResolver: deps.tenantResolver });
  const reader = new PgCodeContainerReader(deps.pools, deps.tenantResolver);
  // Sourced rules (docs/plans/plan-conventions-sourced-rules.md). The store is always built: a purge must remove stored quotes (retention) even after the flag was
  // switched off. Everything that reads or writes rules in the product path (publish, sync, republish, the admin port) is built ONLY with CONVENTIONS_RULES_ENABLED.
  const allRuleStore = new PgConventionRuleStore({ pools: deps.pools, tenantResolver: deps.tenantResolver });
  const ruleStore = config.rulesEnabled ? allRuleStore : undefined;
  const republish = ruleStore ? new RepublishWithRules({ ingest: deps.ingest, reader, runs: store, rules: ruleStore, log, metrics: telemetry.metrics, now, rulesMax: config.rulesMax }) : undefined;
  const ruleAdmin = ruleStore && republish ? new ConventionRuleAdminService({ rules: ruleStore, republish, tenantIds: config.tenantIds, log, metrics: telemetry.metrics, now }) : null;
  const reconcile = new ReconcileProfiles({ ingest: deps.ingest, reader, store, tenants: deps.tenants, log, metrics: telemetry.metrics, now, ...(republish && { republish }) });
  const purge = new PurgeProfiles({ ingest: deps.ingest, store, tenants: deps.tenants, log, now, rules: allRuleStore });

  const run = async (): Promise<void> => {
    await reconcile.execute();
    // Gauges only for allowlisted tenants: the label set is the operator's own list. A failed read never fails the tick.
    for (const tenantId of config.tenantIds) {
      try {
        telemetry.setProfileHealth(tenantId, await measureProfileHealth(store, tenantId, now()));
      } catch (error) {
        log.event("conventions.health_failed", { tenantId, error: error instanceof Error ? error.name : "unknown" });
      }
    }
  };
  const generationActive = config.enabled && config.tenantIds.length > 0;
  const scheduler = new ReconcileScheduler({
    intervalMs: deps.reconcileIntervalMs ?? RECONCILE_INTERVAL_MS,
    run,
    scheduleTick: deps.scheduleTick,
    now,
    onTickSucceeded: (at) => telemetry.setLastSuccessfulTick(at),
    onTickFailed: (error) => {
      telemetry.metrics.count("conventions_scheduler_tick_failures_total");
      log.event("conventions.tick_failed", { error: error instanceof Error ? error.name : "unknown" });
    },
  });

  let generation: ConventionsRuntime["generation"] = null;
  if (deps.evidenceDeps && config.tenantIds.length > 0) {
    const runner = new RunConventions({
      evidence: new BuildDeterministicEvidence({ reader, ...deps.evidenceDeps, log, disabledItems: config.disabledItems, metrics: telemetry.metrics, rules: { enabled: config.rulesEnabled, disabledClasses: config.rulesDisabledClasses } }),
      publish: new PublishProfile({ ingest: deps.ingest, reader, store, log, metrics: telemetry.metrics, now, claimOptions: { disabledItems: config.disabledItems, patternsEnabled: config.patternsEnabled }, ...(ruleStore && { rules: { store: ruleStore, max: config.rulesMax } }) }),
      ...(ruleStore && { syncRules: new SyncRules({ rules: ruleStore, runs: store, log, metrics: telemetry.metrics, now }) }),
      reader,
      store,
      log,
      metrics: telemetry.metrics,
      now,
      enabled: config.enabled,
      tenantIds: config.tenantIds,
      rulesEnabled: config.rulesEnabled,
    });
    const genScheduler = new GenerationScheduler({
      intervalMs: deps.generationIntervalMs ?? GENERATION_INTERVAL_MS,
      tenants: deps.tenants,
      tenantIds: config.tenantIds,
      runTenant: (tenantId) => runner.runTenant(tenantId),
      scheduleTick: deps.scheduleTick,
      now,
      onTenantError: (tenantId, error) => log.event("conventions.generation_tenant_failed", { tenantId, error: error instanceof Error ? error.name : "unknown" }),
      onTickFailed: (error) => {
        telemetry.metrics.count("conventions_scheduler_tick_failures_total", { kind: "generation" });
        log.event("conventions.generation_tick_failed", { error: error instanceof Error ? error.name : "unknown" });
      },
    });
    generation = { scheduler: genScheduler, runner };
  }

  return {
    generationActive,
    generation,
    ruleAdmin,
    reconcile,
    purge,
    scheduler,
    start() {
      log.event("conventions.startup", { ...describeConventionsConfig(config), generationActive, protectiveReconcile: true });
      telemetry.setEnabled(config.enabled);
      scheduler.start();
      void scheduler.tick();
      // The first generation tick reclaims runs a crash left `running` before anything new starts.
      generation?.scheduler.start();
      if (generation) void generation.scheduler.tick();
    },
    stop() {
      scheduler.stop();
      generation?.scheduler.stop();
    },
  };
}
