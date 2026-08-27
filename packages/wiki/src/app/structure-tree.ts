// Pure structure-tree helpers (no I/O, no port calls) shared by
// `GetStructureTree` (built from committed `wiki.page` rows),
// `ObserveStructure` (built from a rerun's candidate groupings, stored as
// `wiki.structure_observation.signature`), and `EvaluateGoLiveReadiness`
// (diffs two signatures). One shape, `StructureTree`
// (packages/wiki/src/domain/dtos.ts), for both real committed structure and
// a rerun's candidate structure — exactly what that type's own doc comment
// says: "reused verbatim... computed from a rerun's candidate groupings
// instead of from committed wiki.page rows."
//
// JUDGMENT CALL (spec-wiki.md/plan-phase-6.md leave `wiki.page.sidebar_path`
// as "implementation detail" — see this stage's report): `sidebarPath` is
// the SLUG of this page's immediate parent in the sidebar tree, empty string
// for a top-level/root page — NOT a "/"-joined multi-segment path. Every
// `StructureTreeNode` must carry a real `kind` (the DTO has no
// synthetic/category node variant), so a parent reference has to resolve to
// an actual page; storing just the immediate parent's slug (rather than a
// full ancestor chain string) keeps that resolution a single lookup and
// makes both tree-building (below) and breadcrumb-building (get-page.ts)
// simple parent-pointer walks — a standard, well-understood shape, not a
// path string that would need re-parsing and could drift out of sync with
// what `wiki.page` rows actually exist.

import type { PageKind, PageRecord, StructureTree, StructureTreeNode } from "../domain/dtos.js";

const ROOT_PARENT_SLUG = "";

interface TreeSource {
  slug: string;
  title: string;
  kind: PageKind;
  /** Immediate parent's slug, or `""` for a top-level/root node — see this
   * file's header comment. */
  parentSlug: string;
}

/** Builds the recursive `StructureTree` from a flat list of pages (FR2 — "no
 * hand-authored nav config"). Draft pages (`status: "draft"`) are excluded
 * from the reader-facing tree — a draft isn't published yet, so it has no
 * place in navigation a reader browses. A page whose `parentSlug` doesn't
 * resolve to another INCLUDED page (a dangling/cyclic reference — shouldn't
 * happen from a well-behaved writer, but this is a pure function with no
 * business asserting that invariant itself) falls back to root-level rather
 * than being silently dropped or recursing forever. */
export function buildStructureTree(pages: readonly PageRecord[]): StructureTree {
  const sources: TreeSource[] = pages
    .filter((page) => page.status === "published")
    .map((page) => ({ slug: page.slug, title: page.title, kind: page.kind, parentSlug: page.sidebarPath }));
  return { nodes: buildTreeFromSources(sources) };
}

/** True iff walking `slug`'s parent-pointer chain reaches root (`""`) or a
 * dangling reference (a parent slug not present in `bySlug` at all — already
 * handled as its own root-level fallback below) within a bounded number of
 * hops. False means the chain loops back on itself without ever reaching
 * root — a parent CYCLE where every slug in the loop genuinely exists as a
 * page (the case a simple "does my direct parent exist" check can't catch,
 * since every individual link in a cycle is a valid existing page). */
function reachesRoot(startSlug: string, bySlug: ReadonlyMap<string, TreeSource>): boolean {
  let current = startSlug;
  const visited = new Set<string>();
  for (let hop = 0; hop <= bySlug.size; hop++) {
    if (current === ROOT_PARENT_SLUG) return true;
    if (visited.has(current)) return false; // revisited a slug -> cycle, never reaches root
    visited.add(current);
    const source = bySlug.get(current);
    if (source === undefined) return true; // dangling reference — treated as reaching root (its own fallback)
    current = source.parentSlug;
  }
  return false; // exhausted more hops than there are nodes -> must be a cycle
}

function buildTreeFromSources(sources: readonly TreeSource[]): StructureTreeNode[] {
  const bySlug = new Map(sources.map((source) => [source.slug, source]));
  const childrenByParent = new Map<string, TreeSource[]>();
  for (const source of sources) {
    // Dangling parent reference OR a parent chain that loops back on itself
    // without ever reaching root (a cycle — see reachesRoot's doc comment)
    // — both fall back to root-level rather than silently dropping the
    // node from the tree entirely.
    const parentSlug =
      source.parentSlug !== ROOT_PARENT_SLUG && bySlug.has(source.parentSlug) && reachesRoot(source.parentSlug, bySlug)
        ? source.parentSlug
        : ROOT_PARENT_SLUG;
    const bucket = childrenByParent.get(parentSlug);
    if (bucket) {
      bucket.push(source);
    } else {
      childrenByParent.set(parentSlug, [source]);
    }
  }

  function buildLevel(parentSlug: string, ancestry: ReadonlySet<string>): StructureTreeNode[] {
    const children = childrenByParent.get(parentSlug) ?? [];
    return children
      .slice()
      .sort((a, b) => a.title.localeCompare(b.title))
      .map((child) => {
        // Cycle guard: a slug already on this walk's ancestry chain cannot
        // recurse into itself again (a malformed parent cycle) — render it
        // as a childless leaf rather than infinite-loop.
        const childNodes = ancestry.has(child.slug) ? [] : buildLevel(child.slug, new Set([...ancestry, child.slug]));
        return { slug: child.slug, title: child.title, kind: child.kind, children: childNodes };
      });
  }

  return buildLevel(ROOT_PARENT_SLUG, new Set());
}

function topLevelSlugs(tree: StructureTree): Set<string> {
  return new Set(tree.nodes.map((node) => node.slug));
}

/**
 * `EvaluateGoLiveReadiness` step 3 (spec-wiki.md "Go-live readiness"):
 * fraction (0..1) of top-level categories that differ between two
 * consecutive runs' signatures — a page ADDED or REMOVED at the top level
 * counts as drift; a page's own title/kind changing (with the same slug
 * staying at the top level) or anything below the top level changing does
 * NOT (spec: "N consecutive runs... drift below a threshold... of top-level
 * categories changed" — explicitly top-level only). Two empty top-level sets
 * are defined as 0 drift (nothing to disagree about yet, not undefined/NaN).
 */
export function topLevelDriftFraction(previous: StructureTree, next: StructureTree): number {
  const previousSlugs = topLevelSlugs(previous);
  const nextSlugs = topLevelSlugs(next);
  if (previousSlugs.size === 0 && nextSlugs.size === 0) {
    return 0;
  }
  let changed = 0;
  const union = new Set([...previousSlugs, ...nextSlugs]);
  for (const slug of union) {
    if (previousSlugs.has(slug) !== nextSlugs.has(slug)) {
      changed++;
    }
  }
  return changed / union.size;
}
