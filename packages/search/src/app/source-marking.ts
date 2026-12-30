/* eslint-disable @typescript-eslint/consistent-type-definitions -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Consumer-side marking of results whose document source is unverified (docs/plans/plan-agent-notes.md Phase 4,
// spec-agent-notes.md R20d). The set of unverified sources is INJECTED by the composition root (config), never a literal
// here. A search-owned thin port (rule 3), satisfied structurally by indexing's `HitSourceLookup`: the lookup is a remote
// call (rule 12) and fails CLOSED -- after one retry a failure throws, because a swallowed failure would return an
// unmarked note. Results from other sources are left byte-identical (no key is added).
import { IndexQueryUnavailable } from "../domain/degradation.js";
import type { Ref } from "../domain/ranking-policy.js";
import { callWithOneRetry } from "./retry.js";

export type MarkableRef = { type: "chunk" | "proposition"; id: string };

export interface HitSourceLookupPort {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  lookup(request: { tenantId: string; viewer: string | null; viewerGroups: readonly string[]; refs: MarkableRef[] }): Promise<{ ref: Ref; source: string; visibility?: "private" | "org" | "group"; groupId?: string }[]>;
}

/** Wire marking fields; `origin` is the injected per-source label (e.g. "agent_note"). */
export interface UnverifiedMark {
  unverified: true;
  origin: string;
}

export interface UnverifiedSourcePolicy {
  /** source -> origin label. Empty = marking off (no lookup is made). */
  origins: ReadonlyMap<string, string>;
  lookup: HitSourceLookupPort;
}

/** Server-set `origin` labels of the memory sources (`agent-notes`, `agent-beliefs`); pinned against the composition root's label map by apps/server's search-result-source-observability test. */
export const MEMORY_ORIGINS: ReadonlySet<string> = new Set(["agent_note", "agent_belief"]);

/** The document sources whose configured origin is a memory origin: the INTERNAL retrieval allowlist for reflect. Empty (marking off) = nothing is retrievable, fail closed. */
export const memorySources = (policy: UnverifiedSourcePolicy | undefined): string[] =>
  [...(policy?.origins ?? [])].filter(([, origin]) => MEMORY_ORIGINS.has(origin)).map(([source]) => source);

export const refMarkKey = (ref: Ref): string => `${ref.type}:${ref.id}`;

export function markFor(policy: UnverifiedSourcePolicy | undefined, source: string): UnverifiedMark | undefined {
  const origin = policy?.origins.get(source);
  return origin === undefined ? undefined : { unverified: true, origin };
}

export interface SourceLookupResult {
  marks: Map<string, UnverifiedMark>;
  /** `type:id` -> document source, for every chunk/proposition ref the lookup resolved. */
  sources: Map<string, string>;
}

/**
 * One batched lookup per result page. Skipped (empty result, no query) when there is no policy, or neither marking
 * (non-empty `origins`) nor source counting (`needSources`) wants it. Throws `IndexQueryUnavailable` if it fails.
 */
export async function lookupSourceMarks(
  policy: UnverifiedSourcePolicy | undefined,
  tenantId: string,
  viewer: string | null,
  viewerGroups: readonly string[],
  refs: readonly Ref[],
  needSources = false,
): Promise<SourceLookupResult> {
  const result: SourceLookupResult = { marks: new Map(), sources: new Map() };
  const markable = refs.filter((ref): ref is MarkableRef => ref.type === "chunk" || ref.type === "proposition");
  if (policy === undefined || (policy.origins.size === 0 && !needSources) || markable.length === 0) return result;
  let found;
  try {
    found = await callWithOneRetry(() => policy.lookup.lookup({ tenantId, viewer, viewerGroups, refs: markable }));
  } catch (cause) {
    throw new IndexQueryUnavailable("hitSourceLookup failed", cause);
  }
  for (const { ref, source } of found) {
    result.sources.set(refMarkKey(ref), source);
    const mark = markFor(policy, source);
    if (mark !== undefined) result.marks.set(refMarkKey(ref), mark);
  }
  return result;
}
