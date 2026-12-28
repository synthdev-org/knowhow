/* eslint-disable @typescript-eslint/no-redundant-type-constituents, no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// R28 (docs/plans/plan-agent-notes.md Phase 4): `search_results_returned_total{source}`, plus the injected unverified-source
// config (R20d). Composition-root helpers, extracted from main.ts so they are unit-testable (main() is not).
import { AGENT_BELIEF_ORIGIN, AGENT_BELIEFS_SOURCE, AGENT_NOTES_SOURCE } from "@knowhow/agent-notes";
import { PROFILE_SOURCE } from "@knowhow/conventions";

/**
 * The closed `source` label set of `search_results_returned_total` (a document source string is data, never a label).
 * Deliberately separate from indexing's dedup buckets (`KNOWN_SOURCES`), which omit agent notes and conventions profiles.
 * A new document source must be added here to get its own series; until then it counts under `other`.
 */
export const RESULT_SOURCE_LABELS = ["confluence", "github", "slack", "code", "webhook", "notion", AGENT_NOTES_SOURCE, AGENT_BELIEFS_SOURCE, PROFILE_SOURCE] as const;
export type ResultSourceLabel = (typeof RESULT_SOURCE_LABELS)[number] | "other";

const KNOWN_RESULT_SOURCES: ReadonlySet<string> = new Set(RESULT_SOURCE_LABELS);

export function bucketResultSource(source: string): ResultSourceLabel {
  return KNOWN_RESULT_SOURCES.has(source) ? (source as ResultSourceLabel) : "other";
}

/** Adds one per returned result; an unresolved source ("") and any unknown source count under `other`. */
export function recordResultsReturned(counter: { add(value: number, attributes: Record<string, string>): void }, sources: readonly string[]): void {
  const counts = new Map<ResultSourceLabel, number>();
  for (const source of sources) {
    const label = bucketResultSource(source);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  for (const [label, count] of counts) counter.add(count, { source: label });
}

/** Seeds every label at 0 so "notes never retrieved" is a flat line, not an absent series. */
export function seedResultSourceLabels(counter: { add(value: number, attributes: Record<string, string>): void }): void {
  for (const label of [...RESULT_SOURCE_LABELS, "other"]) counter.add(0, { source: label });
}

export const CURSOR_REJECTION_REASONS = ["filter_hash", "rerank_scale", "rerank_window", "query", "malformed"] as const;

/** `search_cursor_rejected_total{reason,has_viewer}`: seeds every reason x has_viewer series at 0. */
export function seedCursorRejectedLabels(counter: { add(value: number, attributes: Record<string, string>): void }): void {
  for (const reason of CURSOR_REJECTION_REASONS) for (const has_viewer of ["true", "false"]) counter.add(0, { reason, has_viewer });
}

/** Known origin labels; any other configured source falls back to its name with `-` as `_`. */
const KNOWN_ORIGINS: ReadonlyMap<string, string> = new Map([[AGENT_NOTES_SOURCE, "agent_note"], [AGENT_BELIEFS_SOURCE, AGENT_BELIEF_ORIGIN]]);

/**
 * `SEARCH_UNVERIFIED_SOURCES` (R20d): comma-separated document sources whose hits are marked unverified. Unset = the
 * default `agent-notes`; set to the empty string = marking off for notes. `agent-beliefs` is always marked, whatever the override. Returns source -> origin label.
 */
export function loadUnverifiedSources(env: NodeJS.ProcessEnv = process.env): ReadonlyMap<string, string> {
  const raw = env.SEARCH_UNVERIFIED_SOURCES;
  const sources = raw === undefined ? [AGENT_NOTES_SOURCE] : raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  const map = new Map(sources.map((source) => [source, KNOWN_ORIGINS.get(source) ?? source.replace(/-/g, "_")]));
  // Derived beliefs are always unverified: an override (even the empty string) cannot drop them.
  map.set(AGENT_BELIEFS_SOURCE, AGENT_BELIEF_ORIGIN);
  return map;
}
