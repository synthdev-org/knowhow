// ShouldRegenerate (plan Phase 4, PRD R19-R21): the pure trigger decision for one container, from metadata only (the reader's
// per-file content hashes and the container's sensitivity; never file content). A run is wanted when:
//   - the operator asks (manual: bypasses every threshold, never the flag or allowlist, which RunConventions checks first);
//   - there is no live profile built from recorded sources;
//   - the container's sensitivity differs from the published profile's (a forced decision; Phase 2's reconcile already re-stamps
//     the stamp itself, this only makes sure the profile is also rebuilt from the container as it now is);
//   - a manifest/build-config file changed, or at least REGENERATE_CHANGE_SHARE of the files changed since the last generation
//     (drift accumulates against the last generation's hashes, so many small edits eventually cross the threshold),
//     at most once per MIN_REGENERATE_INTERVAL_MS.
// A failed or timed-out attempt backs off FAILED_RETRY_BACKOFF_MS so a broken container is not rebuilt every tick.
import { FAILED_RETRY_BACKOFF_MS, MIN_REGENERATE_INTERVAL_MS, REGENERATE_CHANGE_SHARE } from "./caps.js";
import { MANIFEST_OR_CONFIG } from "./manifest-paths.js";
import { RULE_SOURCE_PATHS } from "./rules/classes.js";

export type RegenerateReason = "manual" | "no_profile" | "sensitivity_changed" | "manifest_changed" | "content_changed";
export type SkipReason = "unchanged" | "below_threshold" | "min_interval" | "backoff";
export type RegenerateDecision = { regenerate: true; reason: RegenerateReason } | { regenerate: false; reason: SkipReason };

export interface RegenerateInput {
  /** CONVENTIONS_RULES_ENABLED: an edited rule-source file (AGENTS.md, an ADR, a gate config) counts like a manifest change (plan A4). Absent or false: unchanged behaviour. */
  rulesEnabled?: boolean;
  now: Date;
  manual?: boolean;
  /** Current `path -> content hash` (truncated) over the container's included files. */
  current: Readonly<Record<string, string>>;
  /** The container's most restrictive sensitivity now. */
  sensitivity: string;
  /** The container's `convention_run` row, or null when it has none. */
  prior: {
    status: string;
    sourceHashes: Readonly<Record<string, string>> | null;
    sensitivity: string | null;
    generatedAt: string | null;
    startedAt: string | null;
    outcome: string | null;
  } | null;
}

const msSince = (iso: string | null, now: Date): number => (iso === null ? Number.POSITIVE_INFINITY : now.getTime() - Date.parse(iso));

export function shouldRegenerate(input: RegenerateInput): RegenerateDecision {
  const { now, prior, current } = input;
  if (input.manual) return { regenerate: true, reason: "manual" };
  const failedRecently = prior !== null && (prior.outcome === "failed" || prior.outcome === "timed_out") && msSince(prior.startedAt, now) < FAILED_RETRY_BACKOFF_MS;
  if (failedRecently) return { regenerate: false, reason: "backoff" };
  if (prior === null || prior.status !== "published" || prior.sourceHashes === null) return { regenerate: true, reason: "no_profile" };
  if (prior.sensitivity !== input.sensitivity) return { regenerate: true, reason: "sensitivity_changed" };

  const before = prior.sourceHashes;
  const paths = new Set([...Object.keys(before), ...Object.keys(current)]);
  let changed = 0;
  let manifestChanged = false;
  for (const path of paths) {
    if (before[path] === current[path]) continue;
    changed++;
    if (MANIFEST_OR_CONFIG.test(path) || (input.rulesEnabled === true && RULE_SOURCE_PATHS.test(path))) manifestChanged = true;
  }
  if (changed === 0) return { regenerate: false, reason: "unchanged" };
  if (!manifestChanged && changed / paths.size < REGENERATE_CHANGE_SHARE) return { regenerate: false, reason: "below_threshold" };
  if (msSince(prior.generatedAt, now) < MIN_REGENERATE_INTERVAL_MS) return { regenerate: false, reason: "min_interval" };
  return { regenerate: true, reason: manifestChanged ? "manifest_changed" : "content_changed" };
}
