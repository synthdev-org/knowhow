// Pure orchestration logic for DetectCommunities' `memberSummaries` input to
// `Enricher.summarizeCommunity` (plan-phase-5.md "Layer 4 — GraphRAG" / "The
// community-detection batch job"; layer4-community-summary.ts's own doc
// comment in enrichment/: "at level 0 `memberSummaries` are the member
// entities' own descriptive text, at level 1+ they are the prior level's
// already-generated community summaries"). No I/O — domain-owned (rule 2),
// exercised directly in tests (rule-testing rule 4), same convention as this
// package's raptor-sensitivity.ts/index-query-filters.ts.
//
// WHY LEVEL 1+ CAN BE RESOLVED FROM `entityIds` ALONE (no separate
// community-id linkage needed from GraphStore): `domain/clustering/
// louvain-community-detection.ts`'s own doc comment guarantees "every
// level's members are always resolved back to the ORIGINAL entity ids,
// never a synthetic super-node id" — and its aggregation step only ever
// merges COMPLETE prior-level groups into a coarser one (never splits one).
// So a level-(L) community's `entityIds` set is always the exact union of
// one or more level-(L-1) communities' `entityIds` sets — a level-(L-1)
// community's members are therefore a genuine, non-overlapping SUBSET of
// exactly one level-L community's members, which is what
// `memberSummariesForLevel` below tests for.

import type { EntityDescriptor } from "./community-store.js";

/** Level-0 "member summaries" — entities carry no long-form description of
 * their own (the `entities` table has only `type`/`name`/opaque `metadata`
 * — spec-indexing.md "Data model"), so this format is a JUDGMENT CALL,
 * documented here (see this stage's report): a short, deterministic
 * `"<name> (<type>)"` line, sufficient for the LLM prompt
 * (layer4-community-summary.ts) to synthesize what ties the community
 * together from its members' names/types alone. */
export function describeEntity(entity: EntityDescriptor): string {
  return `${entity.name} (${entity.type})`;
}

/** One already-persisted community from a PRIOR (lower) level, as far as
 * `memberSummariesForLevel` needs to know about it: which original entity
 * ids it covers, and the summary text `summarizeCommunity` already produced
 * for it. */
export interface PersistedCommunityRecord {
  entityIds: readonly string[];
  content: string;
}

/**
 * Resolves the `memberSummaries` array to pass to
 * `Enricher.summarizeCommunity` for one community:
 *  - level 0: one descriptive line per member entity (looked up from
 *    `entitiesById`; an id with no matching entity is silently skipped —
 *    should not happen in practice, but degrading rather than throwing here
 *    keeps this pure function total).
 *  - level 1+: the `content` of every PRIOR-level record whose `entityIds`
 *    is a non-empty subset of this community's `entityIds` (see this file's
 *    header for why that subset test is exact, not approximate). A
 *    prior-level record that itself failed to persist this run (e.g. its own
 *    `summarizeCommunity` call failed) is simply absent from
 *    `priorLevelRecords`, so it contributes nothing here — the caller
 *    (`DetectCommunities`) treats a resulting empty array as "nothing to
 *    summarize" and skips this community too, retried in full next run,
 *    same per-item degrade philosophy as `BuildRaptorTree`'s per-cluster
 *    skip.
 */
export function memberSummariesForLevel(
  level: number,
  entityIds: readonly string[],
  entitiesById: ReadonlyMap<string, EntityDescriptor>,
  priorLevelRecords: readonly PersistedCommunityRecord[],
): string[] {
  if (level === 0) {
    return entityIds
      .map((id) => entitiesById.get(id))
      .filter((entity): entity is EntityDescriptor => entity !== undefined)
      .map(describeEntity);
  }

  const currentSet = new Set(entityIds);
  return priorLevelRecords
    .filter((record) => record.entityIds.length > 0 && record.entityIds.every((id) => currentSet.has(id)))
    .map((record) => record.content);
}
