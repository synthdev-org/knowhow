// Pure mapping/grouping logic backing `PgIndexQuery`'s `neighbors`/
// `relatedEntitiesFor` (Layer 4, plan-phase-5.md "Search-side arm unlocked —
// P3"). Kept DB-free so each is unit-testable in isolation (rule-testing
// rule 1 — "new logic requires a unit test in the same change"; rule 4 —
// types indexing owns outright are exercised directly, not faked) without a
// Postgres fixture — mirrors `index-query-filters.ts`'s existing convention
// of extracting the pure slice of an adapter's logic into domain/.

import type { GraphNode, RelatedEdge, RelatedEntitiesForResult } from "./dtos.js";

/**
 * Maps one `GraphStore.traverse` result (a depth>1 `neighbors` hop, delegated
 * to the AGE adapter — plan-phase-5.md "depth > 1 = GraphStore.traverse
 * inside indexing") into the SAME `RelatedEdge` shape `neighbors`' depth-1
 * relational path returns (spec-mcp-server.md's fixed equivalence).
 *
 * Two fields `GraphNode` (the frozen `GraphStore` port's return shape,
 * domain/ports.ts) has no way to carry, by construction — both are
 * documented, deliberate defaults rather than fabricated data:
 *
 * - `weight`: AGE's `traverse` cypher (adapters/age/age-graph-store.ts)
 *   returns one row per reachable entity, not a per-hop weight; a multi-hop
 *   path can cross several `links` rows, each with its own weight, and there
 *   is no single number that represents "the" path's weight. Defaults to `1`
 *   (neutral) — the same "documented no-op default" convention
 *   pg-index-query.ts's Layer-3 `summary` candidate arm already uses for a
 *   field the underlying data has nothing real to offer.
 * - `factContext`: a `RelatedEdge`'s `factContext` is a `links` row's own
 *   `fact_context` (a link IS a claim — spec-fact-context.md amendment 2).
 *   depth-1's relational path has exactly ONE `links` row per edge, so it has
 *   a real fact_context to attach. A depth>1 path spans MULTIPLE `links`
 *   rows, none of which is uniquely "the" claim for the whole path — the same
 *   reason `summaries`/`communities` candidates carry a null `factContext`
 *   (they aggregate many facts too, spec-indexing.md "Retrieval interplay").
 *   Always `null` here, never guessed from an arbitrary hop.
 */
export function mapGraphNodeToRelatedEdge(node: GraphNode): RelatedEdge {
  return {
    entity: { id: node.entityId, name: node.name, type: node.type },
    rel: node.rel,
    weight: 1,
    pathDepth: node.depth,
    factContext: null,
  };
}

/**
 * Groups `relatedEntitiesFor`'s batched query rows by their originating ref
 * id (spec-search.md's return shape: `Record<ref id, {entity, rel}[]>`).
 * Every ref passed in `refs` is seeded with `[]` FIRST, so a ref with zero
 * matches still appears as an explicit empty array in the result — never
 * simply absent from the returned object (the shape a caller iterating
 * `req.refs` needs: one guaranteed key per requested ref, batched in the ONE
 * query that produced `rows`, never N per-ref lookups — rule 12).
 */
export function groupRelatedEntitiesForResult(
  refs: ReadonlyArray<{ id: string }>,
  rows: ReadonlyArray<{ refId: string; entity: { id: string; name: string; type: string }; rel: string }>,
): RelatedEntitiesForResult {
  const result: RelatedEntitiesForResult = {};
  for (const ref of refs) {
    result[ref.id] = [];
  }
  for (const row of rows) {
    const bucket = result[row.refId];
    if (bucket) {
      bucket.push({ entity: row.entity, rel: row.rel });
    } else {
      // A row referencing a ref id that wasn't requested should be
      // structurally impossible (the SQL joins FROM the requested refs), but
      // fail safe rather than silently drop it if it ever happens (e.g. a
      // future caller reuses this function against un-seeded rows) — start
      // the bucket rather than throw, since this is degraded data, not a
      // hard error condition.
      result[row.refId] = [{ entity: row.entity, rel: row.rel }];
    }
  }
  return result;
}
