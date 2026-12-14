// DetectCommunities — Layer 4's community-detection batch job
// (plan-phase-5.md "Layer 4 — GraphRAG" / "The community-detection batch job
// (indexing-owned)"; spec-indexing.md "Layer 4 — GraphRAG entity graph +
// community detection"). A background job, NOT part of the request-time
// ingestion path (same status as Layer 3's `BuildRaptorTree`) — wired at the
// composition root under its own loop/config namespace
// (spec-modules.md "Background work": no shared scheduler module), never
// invoked from ingest-pipeline.ts.
//
// NOT incremental — it recomputes over the CURRENT corpus state every run,
// and is safe to re-run repeatedly (spec-indexing.md Goals): a community that
// failed to summarize this run is simply retried, in full, the next run (see
// `buildOneCommunity`'s per-community degrade below). "Safe to re-run
// repeatedly" means CONVERGES to the current graph, not "only ever
// additive" — `execute()` clears the tenant's prior-run communities (and
// their embeddings rows) via `CommunityStore.clearCommunities` before
// persisting this run's Leiden output, so a second run over an unchanged (or
// changed) graph reproduces one consistent set of communities instead of
// duplicating every previous run's output on top of it. `tenantID` is
// required and threaded throughout, never inferred (spec-indexing.md
// "Architecture position") — see the next paragraph for why that requires an
// explicit verify step this use case owns.
//
// THE TENANT-FILTERING SEAM (JUDGMENT CALL — see this stage's report for the
// full write-up; also documented at its source in
// adapters/age/age-graph-store.ts's "TENANT-ID GAP" header note and
// migrations/0011_create_graph_tenant_resolution.sql's own comment):
// `GraphStore.detectCommunities()`'s frozen signature takes NO tenantID and
// returns `CommunityAssignment[]` spanning EVERY tenant that owns at least
// one entity — `AgeGraphStore`'s own implementation runs Louvain detection
// once PER TENANT internally (over that tenant's own relational
// entities/links) and concatenates every tenant's results into one flat
// array, so in practice every single `CommunityAssignment` already has
// entityIds drawn from exactly one tenant — but the DTO itself carries no
// `tenantId` field to prove that without a lookup. This use case's
// `execute(tenantID)` therefore does what every other tenant-scoped
// operation in this package does — treats a cross-module port's returned
// data as needing tenant verification, never trust — by resolving each
// assignment's REAL tenant (`CommunityStore.resolveEntityTenant`, via one of
// its own entity ids) and discarding any assignment that does not match the
// requested `tenantID` before doing anything tenant-scoped with it. This
// keeps `execute(tenantID)`'s per-tenant-call shape consistent with
// `BuildRaptorTree.execute(tenantID)`/`RaptorScheduler`'s convention (driven
// by a config-listed tenant id, one call per tenant) even though the
// underlying `GraphStore` port itself is not tenant-scoped.
//
// RECURSION ACROSS LEVELS (confirmed against `GraphStore.detectCommunities()`'s
// REAL output shape, `domain/clustering/louvain-community-detection.ts` — do
// not assume): `entityIds` at EVERY level are always the ORIGINAL entity ids
// (never a synthetic community id), and a level-L community's entityIds is
// always the exact union of one or more level-(L-1) communities' entityIds
// (see community-assembly.ts's header for the full reasoning). This use case
// therefore processes levels in ascending order within one `execute()` call,
// keeping an IN-MEMORY record of every community it persisted at the prior
// level (not a re-read from the DB) so a higher level's `memberSummaries`
// input to `Enricher.summarizeCommunity` can reuse the prior level's
// already-generated summary text — never touching raw entity descriptions
// again above level 0 (community-assembly.ts's `memberSummariesForLevel`).

import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";

import { memberSummariesForLevel, type PersistedCommunityRecord } from "../domain/community-assembly.js";
import { communityMaxSensitivity } from "../domain/community-sensitivity.js";
import type { CommunityStore, EntityDescriptor } from "../domain/community-store.js";
import type { CommunityAssignment } from "../domain/dtos.js";
import type { GraphStore } from "../domain/ports.js";

export interface DetectCommunitiesDeps {
  /** Only `detectCommunities()` is used — never `upsertEntities`/`traverse`
   * (those belong to the write/read-path use cases, not this batch job). */
  graphStore: GraphStore;
  communityStore: CommunityStore;
  /** Ingest arm — `summarizeCommunity` (Layer 4) only. Never a raw
   * `ChatModel` (spec-llm-observability.md's sole-ChatModel-caller
   * guarantee: `Enricher` is the only door). */
  enricher: Enricher;
  embedder: Embedder;
  /** Called once per community whose summarize/embed/save call failed (or
   * that had nothing to summarize) — defaults to a `console.warn` (same
   * convention as `BuildRaptorTree`'s `onClusterFailure`). Overridable in
   * tests to assert on the degrade path instead of just its silent effect. */
  onCommunityFailure?: (level: number, communityId: string, error: unknown) => void;
  /** Called once per run with how many entities were withheld from
   * summarisation because a policy-flagged document contributed them
   * (container indexing policy, Phase 3 observability). Defaults to a
   * structured `console.log` carrying counts only, never entity names. */
  onExcludedByPolicy?: (info: { tenantID: string; entities: number }) => void;
}

export interface CommunityDetectionResult {
  /** Every level this run actually persisted at least one community for, in
   * ascending order (e.g. `[0, 1]` — level 2 was never reached, or nothing
   * at level 2 aggregated further). Empty when the tenant had no detected
   * communities at all this run. */
  levelsBuilt: number[];
  /** Total communities persisted across every level this run (communities
   * whose summarize/embed/save call failed, or that had nothing to
   * summarize, are NOT counted — see `buildOneCommunity`). */
  communitiesCreated: number;
}

function defaultOnExcludedByPolicy(info: { tenantID: string; entities: number }): void {
  // eslint-disable-next-line no-console
  console.log("indexing: DetectCommunities excludedByPolicy", info);
}

function defaultOnCommunityFailure(level: number, communityId: string, error: unknown): void {
  // eslint-disable-next-line no-console
  console.warn(
    `indexing/: DetectCommunities skipped level-${level} community "${communityId}" after a failure — will retry next run`,
    error,
  );
}

export class DetectCommunities {
  constructor(private readonly deps: DetectCommunitiesDeps) {}

  async execute(tenantID: string): Promise<CommunityDetectionResult> {
    // Clear this tenant's PRIOR run's communities (and their embeddings
    // rows) before persisting this run's Leiden output — mirrors
    // BuildRaptorTree.execute's identical pre-run clear (see
    // CommunityStore.clearCommunities's own doc comment; spec-indexing.md
    // Goals' "safe to re-run repeatedly" means a repeated run converges to
    // one consistent set of communities per level, not every prior run's
    // rows accumulated on top). Unconditional — even a run that resolves to
    // zero of this tenant's assignments must still clear stale communities
    // from a graph that has since shrunk to nothing.
    await this.deps.communityStore.clearCommunities(tenantID);

    const allAssignments = await this.deps.graphStore.detectCommunities();
    const tenantAssignments = await this.excludePolicyFlaggedEntities(
      tenantID,
      await this.filterToTenant(allAssignments, tenantID),
    );

    if (tenantAssignments.length === 0) {
      return { levelsBuilt: [], communitiesCreated: 0 };
    }

    const levels = [...new Set(tenantAssignments.map((assignment) => assignment.level))].sort((a, b) => a - b);

    const levelsBuilt: number[] = [];
    let communitiesCreated = 0;
    let priorLevelRecords: PersistedCommunityRecord[] = [];

    for (const level of levels) {
      const assignmentsAtLevel = tenantAssignments.filter((assignment) => assignment.level === level);
      const currentLevelRecords: PersistedCommunityRecord[] = [];

      // Level 0's member descriptions need the underlying entities' own
      // {type, name} — loaded ONCE per level (not per community) over the
      // union of every level-0 community's entityIds this tick, then sliced
      // per community below. Level 1+ never needs this (memberSummaries
      // comes from priorLevelRecords instead — see community-assembly.ts).
      const entitiesById =
        level === 0
          ? await this.loadEntitiesById(tenantID, assignmentsAtLevel)
          : new Map<string, EntityDescriptor>();

      for (const assignment of assignmentsAtLevel) {
        const created = await this.buildOneCommunity(tenantID, assignment, entitiesById, priorLevelRecords, currentLevelRecords);
        if (created) {
          communitiesCreated++;
        }
      }

      if (currentLevelRecords.length > 0) {
        levelsBuilt.push(level);
      }
      priorLevelRecords = currentLevelRecords;
    }

    return { levelsBuilt, communitiesCreated };
  }

  /**
   * Verifies which of `assignments` genuinely belong to `tenantID` — see
   * this file's header "THE TENANT-FILTERING SEAM". Resolves each
   * assignment's tenant from one representative entity id (its own
   * `entityIds[0]`), caching within this run so assignments sharing an
   * entity across levels don't re-resolve it.
   */
  private async filterToTenant(
    assignments: readonly CommunityAssignment[],
    tenantID: string,
  ): Promise<CommunityAssignment[]> {
    const tenantByEntity = new Map<string, string | null>();
    const result: CommunityAssignment[] = [];

    for (const assignment of assignments) {
      const representativeEntityId = assignment.entityIds[0];
      if (representativeEntityId === undefined) {
        continue; // an empty community has no entity id to resolve a tenant from, and nothing to summarize
      }

      let resolvedTenant = tenantByEntity.get(representativeEntityId);
      if (resolvedTenant === undefined) {
        resolvedTenant = await this.deps.communityStore.resolveEntityTenant(representativeEntityId);
        tenantByEntity.set(representativeEntityId, resolvedTenant);
      }

      if (resolvedTenant === tenantID) {
        result.push(assignment);
      }
    }

    return result;
  }

  /**
   * Removes every entity a policy-flagged document contributed from every
   * assignment BEFORE any summarisation, so no flagged name reaches
   * `summarizeCommunity` at any level; an assignment left empty is dropped.
   * Deliberately NOT caught: if the exclusion set cannot be determined the
   * run aborts (fail closed) rather than summarising unfiltered.
   */
  private async excludePolicyFlaggedEntities(
    tenantID: string,
    assignments: readonly CommunityAssignment[],
  ): Promise<CommunityAssignment[]> {
    const allEntityIds = [...new Set(assignments.flatMap((assignment) => assignment.entityIds))];
    const excluded = new Set(await this.deps.communityStore.loadPolicyExcludedEntityIds(tenantID, allEntityIds));
    if (excluded.size > 0) {
      (this.deps.onExcludedByPolicy ?? defaultOnExcludedByPolicy)({ tenantID, entities: excluded.size });
    }
    return assignments
      .map((assignment) => ({ ...assignment, entityIds: assignment.entityIds.filter((id) => !excluded.has(id)) }))
      .filter((assignment) => assignment.entityIds.length > 0);
  }

  private async loadEntitiesById(
    tenantID: string,
    assignmentsAtLevel: readonly CommunityAssignment[],
  ): Promise<Map<string, EntityDescriptor>> {
    const allEntityIds = [...new Set(assignmentsAtLevel.flatMap((assignment) => assignment.entityIds))];
    const entities = await this.deps.communityStore.loadEntities(tenantID, allEntityIds);
    return new Map(entities.map((entity) => [entity.id, entity]));
  }

  /**
   * Summarizes and persists ONE community. Degrades per-community on
   * failure (a failed/malformed `summarizeCommunity`/`embed` call, a
   * `saveCommunity` write failure, or nothing to summarize at all) — logs
   * and skips, never aborts the rest of this level's communities or the
   * whole run over one bad community. Safe because this whole batch job is
   * explicitly re-runnable (same "layers/batch jobs degrade rather than
   * fail outright" invariant `BuildRaptorTree`'s per-cluster degrade already
   * follows). Returns whether a community was actually created.
   */
  private async buildOneCommunity(
    tenantID: string,
    assignment: CommunityAssignment,
    entitiesById: ReadonlyMap<string, EntityDescriptor>,
    priorLevelRecords: readonly PersistedCommunityRecord[],
    currentLevelRecords: PersistedCommunityRecord[],
  ): Promise<boolean> {
    const onCommunityFailure = this.deps.onCommunityFailure ?? defaultOnCommunityFailure;

    try {
      const memberSummaries = memberSummariesForLevel(
        assignment.level,
        assignment.entityIds,
        entitiesById,
        priorLevelRecords,
      );

      if (memberSummaries.length === 0) {
        // Nothing to synthesize — either an empty community, or (at level
        // 1+) every one of its child communities failed to persist this
        // run. A clean skip, not a caught throw from
        // Enricher.summarizeCommunity's own empty-input guard.
        onCommunityFailure(assignment.level, assignment.communityId, new Error("no member summaries to synthesize"));
        return false;
      }

      const content = await this.deps.enricher.summarizeCommunity(memberSummaries, tenantID);
      const embedding = await this.deps.embedder.embed(content);
      const linkSensitivities = await this.deps.communityStore.loadLinkSensitivities(tenantID, assignment.entityIds);
      const sensitivity = communityMaxSensitivity(linkSensitivities);

      await this.deps.communityStore.saveCommunity(tenantID, {
        level: assignment.level,
        communityId: assignment.communityId,
        title: null,
        content,
        entityIds: assignment.entityIds,
        sensitivity,
        embedding,
        embeddingModel: this.deps.embedder.model,
      });

      currentLevelRecords.push({ entityIds: assignment.entityIds, content });
      return true;
    } catch (error) {
      onCommunityFailure(assignment.level, assignment.communityId, error);
      return false;
    }
  }
}
