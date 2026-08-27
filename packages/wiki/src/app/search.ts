// Search — WikiContent's search use case (Key invariant 3; FR10): a THIN
// delegation straight to the injected search/app Search's own execute call
// — "the SAME in-process search/app.Search call knowhow_search uses... no
// wiki-specific logic here" (plan-phase-6.md item 3). Only maps the return
// shape: search/app.Search's own `SearchResult` (`{results, nextCursor,
// plan}`) down to `SearchResults` (`{results, nextCursor}`), dropping
// `plan` — domain/dtos.ts's `SearchResults` doc comment: "omits plan, which
// search/'s own dtos.ts already documents as non-wire... observability
// only".
import type { SearchResults } from "../domain/dtos.js";
import type { QueryContext, SearchOpts, SearchQueryPort } from "./ports.js";

export interface SearchDeps {
  search: SearchQueryPort;
}

export class Search {
  constructor(private readonly deps: SearchDeps) {}

  async execute(query: string, queryContext: QueryContext, opts: SearchOpts): Promise<SearchResults> {
    const result = await this.deps.search.execute(query, queryContext, opts);
    return { results: result.results, nextCursor: result.nextCursor };
  }
}
