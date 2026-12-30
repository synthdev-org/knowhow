// Per-source runtime status (plan-project-onboarding Phase 3): what an admin sees for a source that exists, so a source
// that is not syncing is never invisible. Pure; the composition root feeds it the runtime's health row (plain data).
// Named `...Runtime...` because `ProjectSourceStatus` already means the stored active/disabled flag.

export type ProjectSourceRuntimeStatus =
  | "pending_first_sync"
  | "syncing"
  | "healthy"
  | "failing"
  | "quarantined"
  | "shadowed"
  | "runtime_disabled"
  /** The source type has no registered descriptor (its feature flag is off): rows are kept but nothing runs them. */
  | "unavailable";

/** Structurally what connectors/runtime's `ConnectorHealthSummary` carries; projects/ never imports it. */
export interface SourceHealthInput {
  readonly status: "healthy" | "recent_error" | "quarantined" | "never_synced";
  readonly cursor: string | null;
  readonly lastIncrementalAt: string | null;
}

export interface SourceRuntimeStatusInput {
  /** `PROJECTS_ENABLED`: off means nothing from projects/ runs. */
  readonly runtimeEnabled: boolean;
  readonly projectActive: boolean;
  readonly sourceActive: boolean;
  /** An env-declared container with the same (tenant, source, key) wins, so this source never runs. */
  readonly shadowed: boolean;
  /** False when the source type is not registered in this process (flag turned off after sources existed). Absent = available. */
  readonly typeAvailable?: boolean;
  /** The runtime's sync-state row; absent until the first tick touches the source. */
  readonly health: SourceHealthInput | undefined;
}

function statusFromHealth(h: SourceHealthInput | undefined): ProjectSourceRuntimeStatus {
  if (!h || h.status === "never_synced") return "pending_first_sync";
  if (h.status === "quarantined") return "quarantined";
  if (h.status === "recent_error") return "failing";
  // A cursor with no completed incremental run yet is a first backfill still paging.
  return h.cursor !== null && h.lastIncrementalAt === null ? "syncing" : "healthy";
}

export function deriveSourceRuntimeStatus(input: SourceRuntimeStatusInput): ProjectSourceRuntimeStatus {
  if (!input.runtimeEnabled || !input.projectActive || !input.sourceActive) return "runtime_disabled";
  if (input.typeAvailable === false) return "unavailable";
  if (input.shadowed) return "shadowed";
  return statusFromHealth(input.health);
}
