// ObserveStructure — the per-rerun structural snapshot step (spec-wiki.md
// "Structure review"; plan-phase-6.md item 4). Calls the search/ Inventory
// port ONCE per rerun for the current enumeration, derives that rerun's
// candidate groupings + structural signature, and writes exactly ONE
// `wiki.structure_observation` row (idempotent per `rerunRef` — re-observing
// the same rerun overwrites, never duplicates; enforced by
// `StructureStore.writeObservation`'s own documented upsert contract).
//
// DERIVATION (design call — spec-wiki.md explicitly leaves this open:
// "design this derivation... e.g. community membership"):
//   - Each GraphRAG community (`ListCommunities`) is one candidate grouping,
//     `memberEntityIds` = the community's `entityIDs` verbatim — a
//     community IS an entity-set grouping already (spec-wiki.md "Page
//     sourcing": "good candidate for entity/subsystem pages").
//   - Each RAPTOR summary (`ListSummaries`) is one candidate grouping,
//     `memberEntityIds` = the summary's `chunkIDs` — "good candidate for
//     topic pages"; `CandidateGrouping.memberEntityIds` is deliberately
//     polymorphic by origin (entity ids vs. chunk ids — see jaccard.ts's
//     header comment), which is exactly what lets both live in the same
//     field without a second column.
//   - Each entity (`ListEntities`) is ALSO its own singleton candidate
//     grouping (`memberEntityIds = [entity.id]`) — spec-wiki.md "Stable
//     identifiers": "Entity-backed pages: the entity's stable entities.id."
//
// JUDGMENT CALL — `ListLinks` is deliberately NOT called here (see this
// stage's report). The task brief lists it among "entities/communities/
// summaries/links" for "the current full enumeration", but neither
// `CandidateGrouping` (member-id SETS only) nor `StructureTree`
// (page-identity tree, structure-only) has any field a link's
// {fromRef,toRef,rel,weight} would populate without inventing unspecified
// hierarchy-inference logic beyond what spec-wiki.md's "Page sourcing"/
// "Structure review" sections describe. Wiring a real dependency this stage
// never actually uses would be dead weight, not forward-compatibility — a
// later stage (once `spec-wiki.md`'s deferred "neighborhood coverage"
// signal, which explicitly needs link data, is designed) can add it as an
// additive `ObserveStructureDeps` field without touching this method's
// existing behavior.
//
// SIGNATURE (the sidebar/category tree with page identities, structure-only,
// prose excluded): one top-level node per community, with its member
// entities nested as children; entities not covered by any community get
// their own top-level node; one top-level node per summary (flat — RAPTOR
// summaries carry no inherent nesting info at v1). `candidateId` doubles as
// the node's `slug` — this is an OBSERVATION signature, not real
// `wiki.page` rows, so it never needs to resolve to an actual page (unlike
// `structure-tree.ts`'s `buildStructureTree`, which does).
import type { CandidateGrouping, PageKind, StructureObservationRecord, StructureTree, StructureTreeNode } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { TenantConfigNotFoundError } from "./errors.js";
import type {
  CommunitySummaryItem,
  EntitySummaryItem,
  ListCommunitiesPort,
  ListEntitiesPort,
  ListSummariesPort,
  QueryContext,
  SummaryArtifactSummaryItem,
} from "./ports.js";

/** Page size for each Inventory `List*` call this use case pages through in
 * full (a true "current enumeration", not a sample). */
export const OBSERVE_STRUCTURE_PAGE_SIZE = 200;
/** Safety cap on how many pages this use case will fetch per list before
 * giving up — guards against an infinite loop from a misbehaving
 * `nextCursor`, never expected to bind in practice. */
export const OBSERVE_STRUCTURE_MAX_PAGES = 1000;

export interface ObserveStructureDeps {
  structureStore: StructureStore;
  listEntities: ListEntitiesPort;
  listCommunities: ListCommunitiesPort;
  listSummaries: ListSummariesPort;
  pageSize?: number;
  /** `memory_visibility_reads_total{surface="admin",viewer_kind="none"}`, once per run; observation carries no viewer. */
  onVisibilityRead?(surface: "admin"): void;
}

interface PagedList<T> {
  execute(queryContext: QueryContext, listOpts: { limit: number; cursor?: string }): Promise<{ items: T[]; nextCursor?: string }>;
}

async function collectAll<T>(port: PagedList<T>, queryContext: QueryContext, pageSize: number): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < OBSERVE_STRUCTURE_MAX_PAGES; page++) {
    const result = await port.execute(queryContext, { limit: pageSize, cursor });
    items.push(...result.items);
    if (result.nextCursor === undefined) {
      return items;
    }
    cursor = result.nextCursor;
  }
  return items;
}

export class ObserveStructure {
  constructor(private readonly deps: ObserveStructureDeps) {}

  async execute(tenantID: string, rerunRef: string): Promise<StructureObservationRecord> {
    const tenantConfig = await this.deps.structureStore.getTenantConfig(tenantID);
    if (tenantConfig === null) {
      throw new TenantConfigNotFoundError(tenantID);
    }

    // No `viewer` key: org rows only (spec-shared-memory.md finding 5).
    this.deps.onVisibilityRead?.("admin");
    const queryContext: QueryContext = {
      tenantId: tenantID,
      accessLevel: tenantConfig.accessLevel,
      asOf: new Date().toISOString(),
      includeSuperseded: false,
      includeExpired: false,
    };
    const pageSize = this.deps.pageSize ?? OBSERVE_STRUCTURE_PAGE_SIZE;

    const [entities, communities, summaries] = await Promise.all([
      collectAll(this.deps.listEntities, queryContext, pageSize),
      collectAll(this.deps.listCommunities, queryContext, pageSize),
      collectAll(this.deps.listSummaries, queryContext, pageSize),
    ]);

    const groupings = deriveGroupings(entities, communities, summaries);
    const signature = deriveSignature(entities, communities, summaries);

    return this.deps.structureStore.writeObservation(tenantID, { rerunRef, groupings, signature });
  }
}

function deriveGroupings(
  entities: readonly EntitySummaryItem[],
  communities: readonly CommunitySummaryItem[],
  summaries: readonly SummaryArtifactSummaryItem[],
): CandidateGrouping[] {
  const groupings: CandidateGrouping[] = [];
  for (const community of communities) {
    groupings.push({ candidateId: `community:${community.id}`, memberEntityIds: community.entityIDs });
  }
  for (const summary of summaries) {
    groupings.push({ candidateId: `summary:${summary.id}`, memberEntityIds: summary.chunkIDs });
  }
  for (const entity of entities) {
    groupings.push({ candidateId: `entity:${entity.id}`, memberEntityIds: [entity.id] });
  }
  return groupings;
}

function communityNode(community: CommunitySummaryItem, entityById: Map<string, EntitySummaryItem>): StructureTreeNode {
  const children: StructureTreeNode[] = community.entityIDs
    .map((entityId) => entityById.get(entityId))
    .filter((entity): entity is EntitySummaryItem => entity !== undefined)
    .map(entityNode);
  return {
    slug: `community:${community.id}`,
    title: community.title ?? `Untitled community (${community.id})`,
    kind: "cluster" satisfies PageKind,
    children,
  };
}

function entityNode(entity: EntitySummaryItem): StructureTreeNode {
  return { slug: `entity:${entity.id}`, title: entity.name, kind: "entity" satisfies PageKind, children: [] };
}

function summaryNode(summary: SummaryArtifactSummaryItem): StructureTreeNode {
  let title: string;
  if (summary.content.length > 0) {
    const ellipsis = summary.content.length > 60 ? "…" : "";
    title = `${summary.content.slice(0, 60)}${ellipsis}`;
  } else {
    title = `Summary ${summary.id}`;
  }
  return { slug: `summary:${summary.id}`, title, kind: "cluster" satisfies PageKind, children: [] };
}

function deriveSignature(
  entities: readonly EntitySummaryItem[],
  communities: readonly CommunitySummaryItem[],
  summaries: readonly SummaryArtifactSummaryItem[],
): StructureTree {
  const entityById = new Map(entities.map((entity) => [entity.id, entity]));
  const coveredEntityIds = new Set(communities.flatMap((community) => community.entityIDs));

  const communityNodes = communities.map((community) => communityNode(community, entityById));
  const orphanEntityNodes = entities.filter((entity) => !coveredEntityIds.has(entity.id)).map(entityNode);
  const summaryNodes = summaries.map(summaryNode);

  return { nodes: [...communityNodes, ...orphanEntityNodes, ...summaryNodes] };
}
