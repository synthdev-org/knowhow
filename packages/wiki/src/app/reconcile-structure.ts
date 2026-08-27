// ReconcileStructure — spec-wiki.md "Structure review" steps 1-3;
// plan-phase-6.md item 5. Reads the TRAILING WINDOW of accumulated
// `wiki.structure_observation` rows (never a fresh live Inventory call —
// that history is `wiki/`'s own, written by `ObserveStructure`), takes the
// latest rerun's groupings as candidates, applies the persistence bar, diffs
// eligible candidates against current `wiki.page` rows by entity-overlap
// (Jaccard — FR3, "never by raw summaries.id/community_id"), and writes ONE
// `pending` `wiki.structure_change_proposal` — or writes NOTHING if there's
// no diff to propose (idempotency: an unchanged KB state, or no observation
// history at all, proposes nothing).
//
// DIFF CLASSIFICATION (design call — see this stage's report for the full
// reasoning):
//   - An eligible candidate matching ZERO existing pages -> "added".
//   - An eligible candidate matching EXACTLY ONE existing, non-manual page:
//     the Overload signal decides whether that's a stable match (no diff —
//     this is what makes idempotency hold) or a "split" of that page.
//   - An eligible candidate matching MULTIPLE existing, all-non-manual
//     pages -> "merged" (those pages retire into the one candidate).
//   - A match against a `manual`-origin (pinned) page is EXCLUDED from
//     restructuring entirely (FR11) — for a single-page match this already
//     falls out of "stable match -> no diff"; for a multi-page match, ANY
//     manual page in the matched set suppresses the whole merge.
//   - LEFT FOR LATER (see this stage's report): "moved"/"renamed" detection,
//     and the reverse case of several SEPARATE candidates each partially
//     (individually sub-threshold for "overload") covering one oversized
//     existing page — neither is exercised by this stage's required test
//     coverage (added/merged/split + the persistence bar + idempotency).
//
// TITLES for candidate-derived pages: `CandidateGrouping` (domain/dtos.ts,
// frozen, not this stage's to change) carries only `{candidateId,
// memberEntityIds}` — no human-readable label. Rather than overload
// `candidateId` (documented as an OPAQUE identifier) with display text, this
// looks the title up from the SAME observation's own `signature` tree
// (observe-structure.ts deliberately uses the identical `slug` scheme —
// `community:<id>` / `summary:<id>` / `entity:<id>` — for both, specifically
// so this lookup works) — falling back to the raw `candidateId` only if a
// signature node is somehow missing (defensive, shouldn't happen from this
// module's own `ObserveStructure`).
import type { CandidateGrouping, PageKind, PageRecord, PageWrite, StructureChangeProposalRecord, StructureDiff, StructureDiffEntry, StructureTree, StructureTreeNode } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { isSameGrouping, jaccardSimilarity } from "./jaccard.js";

/** v1 shipped default (spec-wiki.md "Structure review" -> "Trailing-window
 * default"): reruns since the last reconciliation, ~90 at nightly cadence
 * over a quarterly cycle. Config-tunable (`WIKI_RECONCILE_WINDOW`) at the
 * composition root — this constant is only this use case's OWN fallback. */
export const DEFAULT_RECONCILE_WINDOW = 90;
/** v1 shipped default: supermajority persistence bar
 * (`WIKI_RECONCILE_MIN_PERSISTENCE`). */
export const DEFAULT_MIN_PERSISTENCE = 0.75;
/** JUDGMENT CALL: spec-wiki.md OQ4 leaves the Jaccard threshold's numeric
 * default explicitly open ("empirical default is gated on Layer 3/4
 * measurement") — 0.5 ships here as the same kind of placeholder v1 default
 * every other draft number in this codebase ships with ("ship the number,
 * revisit with data"), config-tunable via `WIKI_RECONCILE_JACCARD_MIN`. */
export const DEFAULT_JACCARD_MIN = 0.5;
/** Reviewer-rubric shallow-page floor (spec-wiki.md "Reviewer rubric":
 * "member-entity/chunk count falls below a configurable floor"). */
export const DEFAULT_SHALLOW_MIN_MEMBERS = 2;
/** Reviewer-rubric overload ceiling (spec-wiki.md "Reviewer rubric":
 * "member-entity set large/heterogeneous enough... a split candidate"). */
export const DEFAULT_OVERLOAD_MAX_MEMBERS = 40;

export interface ReconcileStructureConfig {
  window?: number;
  minPersistence?: number;
  jaccardMin?: number;
  shallowMinMembers?: number;
  overloadMaxMembers?: number;
}

export interface ReconcileStructureDeps {
  structureStore: StructureStore;
  config?: ReconcileStructureConfig;
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function findTitleInSignature(signature: StructureTree, slug: string): string | undefined {
  function search(nodes: readonly StructureTreeNode[]): string | undefined {
    for (const node of nodes) {
      if (node.slug === slug) return node.title;
      const found = search(node.children);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  return search(signature.nodes);
}

function kindForCandidate(candidateId: string): PageKind {
  if (candidateId.startsWith("entity:")) return "entity";
  return "cluster"; // community: / summary: — both are cluster-shaped pages (spec-wiki.md "Page sourcing")
}

function computePersistence(
  candidate: CandidateGrouping,
  window: ReadonlyArray<{ groupings: readonly CandidateGrouping[] }>,
  jaccardMin: number,
): number {
  if (window.length === 0) return 0;
  const matchingRuns = window.filter((observation) =>
    observation.groupings.some((grouping) => isSameGrouping(candidate.memberEntityIds, grouping.memberEntityIds, jaccardMin)),
  ).length;
  return matchingRuns / window.length;
}

interface CandidateSignals {
  shallow: boolean;
  overload: boolean;
}

function computeSignals(memberCount: number, shallowMinMembers: number, overloadMaxMembers: number): CandidateSignals {
  return { shallow: memberCount < shallowMinMembers, overload: memberCount > overloadMaxMembers };
}

/** Deterministic, order-preserving split of an oversized candidate's members
 * into `overloadMaxMembers`-sized chunks (spec-wiki.md: "an implementation
 * detail for whoever builds this" — see this stage's report). Each chunk
 * becomes one child `PageWrite`; a `hub` `PageWrite` ties them together in
 * the SAME diff (FR13 — applied atomically together by
 * `ApproveStructureChange`, never split across separate proposals/calls). */
function buildSplitEntries(
  candidate: CandidateGrouping,
  title: string,
  baseSlug: string,
  sidebarPath: string,
  overloadMaxMembers: number,
  previousPageIds: string[] | undefined,
  retiredSlugs: string[] | undefined,
): StructureDiffEntry[] {
  const kind = kindForCandidate(candidate.candidateId);
  const chunks: string[][] = [];
  for (let i = 0; i < candidate.memberEntityIds.length; i += overloadMaxMembers) {
    chunks.push(candidate.memberEntityIds.slice(i, i + overloadMaxMembers));
  }

  const hubSlug = `${baseSlug}-hub`;
  const childWrites: PageWrite[] = chunks.map((members, index) => ({
    slug: `${baseSlug}-${index + 1}`,
    title: `${title} (${index + 1}/${chunks.length})`,
    kind,
    memberEntityIds: members,
    sidebarPath: hubSlug,
    status: "published",
    origin: "reconciled",
  }));
  const hubWrite: PageWrite = {
    slug: hubSlug,
    title,
    kind: "hub",
    memberEntityIds: [],
    sidebarPath,
    status: "published",
    origin: "reconciled",
  };

  return [
    ...childWrites.map(
      (page, index): StructureDiffEntry => ({
        page,
        reason: "split",
        previousPageIds,
        signals: computeSignals(chunks[index]!.length, DEFAULT_SHALLOW_MIN_MEMBERS, overloadMaxMembers),
      }),
    ),
    // The hub is the natural redirect target for a retiring old slug (it's
    // what "ties together" the split's children) — `retiredSlugs` lives
    // here, not on any one child, so ApproveStructureChange's
    // retiredSlug -> page.slug mapping (below) redirects the old URL to the
    // hub, never to an arbitrarily-chosen single child.
    { page: hubWrite, reason: "split", retiredSlugs, signals: {} },
  ];
}

/** Per-candidate diff classification (see the DIFF CLASSIFICATION block at
 * the top of this file) — returns zero, one, or several `StructureDiffEntry`
 * for one eligible candidate against the current `wiki.page` rows. */
function buildDiffEntriesForCandidate(
  candidate: CandidateGrouping,
  existingPages: readonly PageRecord[],
  signature: StructureTree,
  jaccardMin: number,
  shallowMinMembers: number,
  overloadMaxMembers: number,
): StructureDiffEntry[] {
  const matchedPages = existingPages.filter((page) => jaccardSimilarity(candidate.memberEntityIds, page.memberEntityIds) >= jaccardMin);
  const title = findTitleInSignature(signature, candidate.candidateId) ?? candidate.candidateId;
  const baseSlug = slugify(candidate.candidateId);
  const signals = computeSignals(candidate.memberEntityIds.length, shallowMinMembers, overloadMaxMembers);

  if (matchedPages.length === 0) {
    if (signals.overload) {
      return buildSplitEntries(candidate, title, baseSlug, "", overloadMaxMembers, undefined, undefined);
    }
    return [
      {
        page: {
          slug: baseSlug,
          title,
          kind: kindForCandidate(candidate.candidateId),
          memberEntityIds: candidate.memberEntityIds,
          sidebarPath: "",
          status: "published",
          origin: "reconciled",
        },
        reason: "added",
        signals,
      },
    ];
  }

  if (matchedPages.length === 1) {
    const page = matchedPages[0]!;
    if (page.origin === "manual") {
      return []; // FR11 — pinned, excluded from automatic restructuring
    }
    if (signals.overload) {
      return buildSplitEntries(candidate, title, baseSlug, page.sidebarPath, overloadMaxMembers, [page.id], [page.slug]);
    }
    return []; // stable match, member drift only — no diff (idempotency).
  }

  // matchedPages.length > 1 -> candidate absorbs several existing pages.
  if (matchedPages.some((page) => page.origin === "manual")) {
    return []; // FR11 — a pinned page in the matched set blocks the whole merge
  }
  return [
    {
      page: {
        slug: baseSlug,
        title,
        kind: kindForCandidate(candidate.candidateId),
        memberEntityIds: candidate.memberEntityIds,
        sidebarPath: matchedPages[0]!.sidebarPath,
        status: "published",
        origin: "reconciled",
      },
      reason: "merged",
      previousPageIds: matchedPages.map((page) => page.id),
      retiredSlugs: matchedPages.map((page) => page.slug),
      signals,
    },
  ];
}

export class ReconcileStructure {
  constructor(private readonly deps: ReconcileStructureDeps) {}

  async execute(tenantID: string): Promise<StructureChangeProposalRecord | null> {
    const window = this.deps.config?.window ?? DEFAULT_RECONCILE_WINDOW;
    const minPersistence = this.deps.config?.minPersistence ?? DEFAULT_MIN_PERSISTENCE;
    const jaccardMin = this.deps.config?.jaccardMin ?? DEFAULT_JACCARD_MIN;
    const shallowMinMembers = this.deps.config?.shallowMinMembers ?? DEFAULT_SHALLOW_MIN_MEMBERS;
    const overloadMaxMembers = this.deps.config?.overloadMaxMembers ?? DEFAULT_OVERLOAD_MAX_MEMBERS;

    const observations = await this.deps.structureStore.listObservations(tenantID, { limit: window });
    if (observations.length === 0) {
      return null; // nothing to compute a persistence bar over
    }
    const latest = observations[0]!;

    const eligible = latest.groupings.filter((candidate) => computePersistence(candidate, observations, jaccardMin) >= minPersistence);
    if (eligible.length === 0) {
      return null;
    }

    const existingPages = (await this.deps.structureStore.listPages(tenantID)).filter(
      (page) => page.kind !== "hub" && page.kind !== "front_door",
    );

    const entries: StructureDiffEntry[] = [];
    for (const candidate of eligible) {
      entries.push(
        ...buildDiffEntriesForCandidate(candidate, existingPages, latest.signature, jaccardMin, shallowMinMembers, overloadMaxMembers),
      );
    }

    if (entries.length === 0) {
      return null; // every eligible candidate was already stably matched — idempotent
    }

    const diff: StructureDiff = { entries };
    return this.deps.structureStore.createProposal(tenantID, { diff });
  }
}
