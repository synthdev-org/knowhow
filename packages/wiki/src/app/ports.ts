// wiki/app's OWN narrow, per-consumer interfaces onto the ports it actually
// depends on (architecture rule 14: "several narrow, purpose-built ports,
// one per real consumer relationship"). Mirrors
// packages/mcp-server/src/app/ports.ts's established convention EXACTLY
// (same file, read as this stage's reference): declare structural
// `Pick<ConcreteClass, "execute">` interfaces here rather than depending on
// the concrete `Search`/`GetRef`/`GetRelated`/`List*` CLASSES as wiki/app's
// own dependency types, so the composition root's real instances satisfy
// these structurally and so does any fake a unit test constructs
// (rule-testing rule 4).
//
// HARD CONSTRAINT (Key invariant 6; architecture rule 11): wiki/ has NO edge
// to indexing/ at all. Every type below is imported from `@knowhow/search`
// or `@knowhow/enrichment` only — `Page<EntitySummary>` etc. are pulled in
// structurally via `Pick`/`ReturnType` on `@knowhow/search`'s OWN exported
// classes, never via a direct `@knowhow/indexing` import (same technique
// mcp-server/app/ports.ts already uses for `SearchResult`/`DetailResult`).
import type { AnswerOutcome, GetRef, GetRelated, ListCommunities, ListEntities, ListLinks, ListSummaries, QueryContext, ScoredResult, Search, SearchOpts, SearchResult, SynthesizeAnswer } from "@knowhow/search";
import type { PageSynthesizer } from "@knowhow/enrichment";

export type { AnswerOutcome, QueryContext, ScoredResult, SearchOpts, SearchResult };

// --- search/app Query port (wiki/'s WikiContent.search + GetPage's content fetch) ---

export interface SearchQueryPort {
  execute(query: string, queryContext: QueryContext, opts?: SearchOpts): Promise<SearchResult>;
}
export type SearchQueryPortDeps = Pick<Search, "execute">;

// --- search/app Answer port (wiki/'s WikiContent.answer, docs/plans/plan-complete-wiki.md Phase 3) ---

export interface AnswerQueryPort {
  execute(query: string, queryContext: QueryContext, opts?: SearchOpts): Promise<AnswerOutcome>;
}
export type AnswerQueryPortDeps = Pick<SynthesizeAnswer, "execute">;

export type GetRefResult = Awaited<ReturnType<GetRef["execute"]>>;
export interface GetRefQueryPort {
  execute(ref: string, queryContext: QueryContext): Promise<GetRefResult>;
}

export type GetRelatedResult = Awaited<ReturnType<GetRelated["execute"]>>;
export interface GetRelatedQueryPort {
  execute(
    entityRef: string,
    entityType: string | undefined,
    depth: number,
    relFilter: string[] | undefined,
    queryContext: QueryContext,
  ): Promise<GetRelatedResult>;
}

// --- search/ Inventory port (ObserveStructure/ReconcileStructure's ONLY consumer, per freeze #6) ---

export type ListEntitiesResult = Awaited<ReturnType<ListEntities["execute"]>>;
export interface ListEntitiesPort {
  execute(queryContext: QueryContext, listOpts: { limit: number; cursor?: string; updatedSince?: string }): Promise<ListEntitiesResult>;
}

export type ListCommunitiesResult = Awaited<ReturnType<ListCommunities["execute"]>>;
export interface ListCommunitiesPort {
  execute(queryContext: QueryContext, listOpts: { limit: number; cursor?: string; updatedSince?: string }): Promise<ListCommunitiesResult>;
}

export type ListSummariesResult = Awaited<ReturnType<ListSummaries["execute"]>>;
export interface ListSummariesPort {
  execute(queryContext: QueryContext, listOpts: { limit: number; cursor?: string; updatedSince?: string }): Promise<ListSummariesResult>;
}

export type ListLinksResult = Awaited<ReturnType<ListLinks["execute"]>>;
export interface ListLinksPort {
  execute(queryContext: QueryContext, listOpts: { limit: number; cursor?: string; updatedSince?: string }): Promise<ListLinksResult>;
}

export interface InventoryDeps {
  listEntities: ListEntitiesPort;
  listCommunities: ListCommunitiesPort;
  listSummaries: ListSummariesPort;
  listLinks: ListLinksPort;
}

// Item shapes, pulled structurally off each List port's own `Page<T>`
// result rather than importing `EntitySummary`/`CommunitySummary`/
// `SummaryArtifactSummary`/`LinkSummary` from `@knowhow/indexing` directly
// (same "no wiki/ -> indexing/ edge, ever" constraint as above).
export type EntitySummaryItem = ListEntitiesResult["items"][number];
export type CommunitySummaryItem = ListCommunitiesResult["items"][number];
export type SummaryArtifactSummaryItem = ListSummariesResult["items"][number];
export type LinkSummaryItem = ListLinksResult["items"][number];

// --- enrichment/'s PageSynthesizer arm (GetPage's ONLY LLM path; never llm-provider/ directly) ---

export type { PageSynthesizer };
