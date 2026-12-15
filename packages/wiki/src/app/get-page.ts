// GetPage — WikiContent's live-synthesis use case (spec-wiki.md "Page
// synthesis"; plan-phase-6.md "4. Live page synthesis over search/app...
// content NEVER persisted"). Renders on EVERY call, never from a stored
// body (Key invariant 1) — there is no "regenerate" operation, only this.
//
// JUDGMENT CALLS this file makes (spec-wiki.md/plan-phase-6.md leave the
// exact content-fetch mechanics as "implementation detail" — see this
// stage's report for the full reasoning, summarized here at each decision
// point):
//
// 1. Content-fetch query. `page.memberEntityIds` is deliberately polymorphic
//    by grouping origin (see jaccard.ts's header comment: GraphRAG-community
//    -backed groupings carry entity ids, RAPTOR-summary-backed groupings
//    carry chunk ids) and `wiki.page.kind` doesn't disambiguate which:
//    `GetRef` cannot resolve an `entity:` ref at all (search/'s own GetRef
//    throws `InvalidRefError` for one, by design), so member ids can't be
//    fetched uniformly via GetRef. Instead this file always drives the
//    content fetch with `search/app.Search(page.title, ...)` — the page's
//    title already names its subject for every synthesizable kind (an
//    entity's name, a cluster/topic's label, a source hierarchy's name) —
//    and separately, best-effort, resolves each member id's
//    name/type for `PageContent.memberEntities` via `GetRelated` (part of
//    the SAME frozen `Query` port wiki/ already depends on whole, per
//    plan-phase-6.md's "Consumes" table) with depth 0 (identity resolution
//    only, no traversal): an id that isn't actually a graph entity (e.g. a
//    RAPTOR-backed chunk id) simply resolves NotFound and is skipped, no
//    crash, no special-casing by grouping origin.
// 2. Citations. Built directly from fact_context on the fetched
//    `ScoredResult`s (plan-phase-6.md: "citations derived from the fetched
//    content's fact_context"), filtered down to only the citation keys the
//    synthesized body actually cites (PageSynthesisSource's own doc comment
//    in @knowhow/enrichment: "wiki/app... can deterministically map
//    footnotes back to fact_context... without re-parsing the model's prose
//    for anything other than which keys it actually used").
// 3. Breadcrumbs. `sidebarPath` is this page's immediate PARENT's slug (see
//    structure-tree.ts's header comment for the full convention) — walked
//    upward to the root, collecting titles.
import type { AmbiguousReference, NotFound } from "@knowhow/search";

import type { Breadcrumb, Citation, MemberEntityRef, PageContent, PageRecord, PageRef, SearchOpts } from "../domain/dtos.js";
import type { StructureStore } from "../domain/ports.js";
import { citationFromScoredResult, truncate } from "./citations.js";
import { NoSynthesizableContentError, PageNotFoundError } from "./errors.js";
import { describePageRef, toPageRefString } from "./page-ref.js";
import type { GetRelatedQueryPort, PageSynthesizer, QueryContext, SearchQueryPort, SearchResult } from "./ports.js";

/** Default `limit` for the title-driven `Search` call that gathers an
 * entity/cluster/source_hierarchy page's current content (judgment call 1
 * above) — generous enough to give the synthesis prompt real material,
 * bounded so a single page render doesn't overfetch. Overridable via
 * `GetPageDeps.searchLimit` (rule 13-style per-use-case config, not a global
 * constant baked in). */
export const DEFAULT_GETPAGE_SEARCH_LIMIT = 12;

/** Caps how many of a page's `memberEntityIds` this use case attempts to
 * resolve via `GetRelated` for `PageContent.memberEntities` (judgment call 1
 * above) — a large cluster's member set shouldn't turn one page render into
 * dozens of sequential port calls. */
export const MAX_MEMBER_ENTITY_RESOLUTIONS = 25;

// Plain text, deliberately no markdown emphasis: display.ts's renderInline
// only supports **bold**, `code`, and [^footnote] — no single-underscore
// italics (bug found by overnight-testing scenario 2, 2026-09-04: this
// notice rendered with literal underscores instead of italics because the
// renderer's minimal Markdown subset never supported the syntax it used).
const RETRIEVAL_DEGRADED_NOTICE =
  "This page's underlying content is temporarily unavailable — the current search/synthesis pipeline could not be reached. Please try again shortly.";

// Shown when every retrieved source belongs to a container whose indexing
// policy forbids LLM use (or carries no stamp: fail closed). Plain text, same
// no-emphasis rule as above.
const RESTRICTED_SOURCES_NOTICE =
  "This page's content comes from sources restricted from AI processing, so no generated summary is available. Use search to read the sources directly.";

export interface GetPageDeps {
  structureStore: StructureStore;
  search: SearchQueryPort;
  getRelated: GetRelatedQueryPort;
  pageSynthesizer: PageSynthesizer;
  searchLimit?: number;
  /** Fired when a page degrades to the restricted-sources notice (every
   * retrieved source policy-flagged or unstamped). Wired to a counter at the
   * composition root; this module stays metrics-free. */
  onRestricted?: () => void;
}

function isNotFoundOrAmbiguous(result: unknown): result is NotFound | AmbiguousReference {
  return typeof result === "object" && result !== null && "kind" in result;
}

export class GetPage {
  constructor(private readonly deps: GetPageDeps) {}

  async execute(ref: PageRef, queryContext: QueryContext): Promise<PageContent> {
    const page = await this.deps.structureStore.getPage(queryContext.tenantId, ref);
    // A draft page has no place in the reader-facing tree (structure-tree.ts,
    // renderHubBody/renderFrontDoorBody below all already filter children on
    // `status === "published"`) — but a direct fetch by slug/id bypassed all
    // of that and rendered a draft's live-synthesized body to any caller who
    // knew (or guessed) its slug. Treat non-published the same as not-found,
    // exactly like the sibling child-listing code paths already do.
    if (page === null || page.status !== "published") {
      throw new PageNotFoundError(describePageRef(ref));
    }

    const allPages = await this.deps.structureStore.listPages(queryContext.tenantId);
    const breadcrumbs = computeBreadcrumbs(page, allPages);

    if (page.kind === "hub" || page.kind === "front_door") {
      // Hub/front_door carry no member-entity claims — assembled directly
      // from wiki.page/the structure tree, synthesis skipped entirely
      // (spec-wiki.md "Hub and front-door pages"). No search/app call here
      // at all: nothing to fetch that isn't already in `allPages`.
      const body = page.kind === "hub" ? renderHubBody(page, allPages) : renderFrontDoorBody(allPages);
      return {
        ref: toPageRefString(page.id),
        slug: page.slug,
        title: page.title,
        body,
        citations: [],
        memberEntities: [],
        breadcrumbs,
        updatedAt: page.updatedAt,
      };
    }

    const memberEntities = await this.resolveMemberEntities(page, queryContext);

    let searchResult: SearchResult;
    try {
      searchResult = await this.deps.search.execute(page.title, queryContext, { limit: this.deps.searchLimit ?? DEFAULT_GETPAGE_SEARCH_LIMIT, noQueryRewrite: true } satisfies SearchOpts);
      if (searchResult.results.length === 0) {
        throw new NoSynthesizableContentError(page.slug);
      }
    } catch (cause) {
      // Degrade explicitly (architecture rule 12) rather than crash the
      // request — a retrieval-degraded notice, not a thrown error, per
      // plan-phase-6.md's own example of this exact behavior. Log every
      // *genuine* failure (Search threw — e.g. an LLM-provider timeout under
      // contention) so an operator watching logs has some signal a page is
      // silently degrading; a `NoSynthesizableContentError` is the expected,
      // non-error "nothing to show yet" case and would just be noise (bug
      // found by overnight-testing scenario 2, 2026-09-04: this catch had no
      // logging at all, so the degraded state left zero trace anywhere).
      if (!(cause instanceof NoSynthesizableContentError)) {
        // eslint-disable-next-line no-console
        console.error("wiki: GetPage degraded — Search failed", { tenantId: queryContext.tenantId, slug: page.slug, cause });
      }
      return degradedPageContent(page, breadcrumbs, memberEntities);
    }

    // Container indexing policy (plan-container-indexing-policy.md Phase 5):
    // only a stamp of exactly `true` may reach the model; false and absent
    // (unknown) both fail CLOSED. Excluded results never enter the prompt or
    // the citations.
    const allowed = searchResult.results.filter((result) => result.llmEnrichment === true);
    if (allowed.length === 0) {
      this.deps.onRestricted?.();
      return { ...degradedPageContent(page, breadcrumbs, memberEntities), body: RESTRICTED_SOURCES_NOTICE };
    }

    const sources = allowed.map((result) => ({
      citationKey: `${result.ref.type}:${result.ref.id}`,
      title: result.summary ?? truncate(result.content, 80),
      content: result.content,
      epistemicStatus: result.factContext?.epistemicStatus,
    }));

    let body: string;
    try {
      body = await this.deps.pageSynthesizer.synthesizePage({ kind: page.kind, title: modelSafeTitle(page), sources }, queryContext.tenantId);
    } catch (cause) {
      // eslint-disable-next-line no-console
      console.error("wiki: GetPage degraded — PageSynthesizer failed", { tenantId: queryContext.tenantId, slug: page.slug, cause });
      return degradedPageContent(page, breadcrumbs, memberEntities);
    }

    const citations: Citation[] = allowed
      .filter((result) => body.includes(`[^${result.ref.type}:${result.ref.id}]`))
      .map((result) => citationFromScoredResult(result, null));

    return {
      ref: toPageRefString(page.id),
      slug: page.slug,
      title: page.title,
      body,
      citations,
      memberEntities,
      breadcrumbs,
      updatedAt: page.updatedAt,
    };
  }

  private async resolveMemberEntities(page: PageRecord, queryContext: QueryContext): Promise<MemberEntityRef[]> {
    const candidateIds = page.memberEntityIds.slice(0, MAX_MEMBER_ENTITY_RESOLUTIONS);
    const resolved: MemberEntityRef[] = [];
    for (const id of candidateIds) {
      const result = await this.deps.getRelated.execute(`entity:${id}`, undefined, 0, undefined, queryContext);
      if (isNotFoundOrAmbiguous(result)) {
        continue; // not a resolvable graph entity (e.g. a chunk id) — skip, no crash
      }
      resolved.push({ ref: `entity:${result.entity.id}`, name: result.entity.name, type: result.entity.type });
    }
    return resolved;
  }
}

// Entity and cluster page titles are derived from corpus content (an entity name such as an AST
// symbol, the first characters of a RAPTOR summary, an LLM community title) and may come from a
// container whose policy forbids LLM use. The stored title cannot be traced to a stamp at render
// time, so it never reaches a model (fail closed); sources carry the real content.
function modelSafeTitle(page: PageRecord): string {
  return page.kind === "entity" || page.kind === "cluster" ? `${page.kind} page` : page.title;
}

function degradedPageContent(page: PageRecord, breadcrumbs: Breadcrumb[], memberEntities: MemberEntityRef[]): PageContent {
  return {
    ref: toPageRefString(page.id),
    slug: page.slug,
    title: page.title,
    body: RETRIEVAL_DEGRADED_NOTICE,
    citations: [],
    memberEntities,
    breadcrumbs,
    updatedAt: page.updatedAt,
  };
}

function computeBreadcrumbs(page: PageRecord, allPages: readonly PageRecord[]): Breadcrumb[] {
  const bySlug = new Map(allPages.map((p) => [p.slug, p]));
  const chain: Breadcrumb[] = [];
  const visited = new Set<string>();
  let parentSlug = page.sidebarPath;
  while (parentSlug !== "" && !visited.has(parentSlug)) {
    const parent = bySlug.get(parentSlug);
    if (parent === undefined) break; // dangling parent reference — stop, don't fabricate a breadcrumb
    // A draft ancestor has no place in reader-facing navigation (same rule
    // buildStructureTree/renderHubBody/renderFrontDoorBody already apply to
    // children) — stop here rather than leaking its title into every
    // published descendant's breadcrumb trail and linking to a page that
    // GetPage.execute itself would 404 on direct access.
    if (parent.status !== "published") break;
    chain.push({ slug: parent.slug, title: parent.title });
    visited.add(parentSlug);
    parentSlug = parent.sidebarPath;
  }
  return chain.reverse(); // root-first
}

// Plain text, deliberately no markdown emphasis — same reasoning as
// RETRIEVAL_DEGRADED_NOTICE above: display.ts's renderInline has no
// single-underscore italics support, so these empty-state strings must not
// rely on it either (the same bug class, missed here on the first fix pass).
function renderHubBody(hub: PageRecord, allPages: readonly PageRecord[]): string {
  const children = allPages.filter((p) => p.sidebarPath === hub.slug && p.status === "published").sort((a, b) => a.title.localeCompare(b.title));
  const childList = children.length > 0 ? children.map((child) => `- [${child.title}](${child.slug})`).join("\n") : "No child pages yet.";
  return `## What this covers\n\n${hub.title}\n\n## Child pages\n\n${childList}\n`;
}

function renderFrontDoorBody(allPages: readonly PageRecord[]): string {
  const topLevel = allPages
    .filter((p) => p.sidebarPath === "" && p.status === "published" && p.kind !== "front_door")
    .sort((a, b) => a.title.localeCompare(b.title));
  const neighborhoods =
    topLevel.length > 0 ? topLevel.map((page) => `- [${page.title}](${page.slug})`).join("\n") : "Nothing published yet.";
  return `## What's here\n\nA browsable, searchable view over the knowledge base.\n\n## Neighborhoods\n\n${neighborhoods}\n\n## Where to start\n\nUse the search box, or pick a neighborhood above.\n`;
}
