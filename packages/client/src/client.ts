/* eslint-disable no-unused-vars, security-node/detect-unhandled-async-errors -- base rule false-positives on TS signature parameter names; rejections propagate to the caller by design */
import { type ClientOptions, parseServiceUrl, resolveTimeout } from "./config.js";
import { KnowhowConfigError, KnowhowResponseShapeError } from "./errors.js";
import { isRecord } from "./http.js";
import { type CallOptions, createMcpCaller } from "./mcp.js";
import { createNotesTransport, encodeKey } from "./notes.js";
import { type FetchableRef, isFetchableRef, parseRef } from "./ref.js";
import type {
  FetchInput,
  FetchResult,
  ForgetAllResult,
  ForgetResult,
  ListNotesInput,
  NoteList,
  NoteState,
  ProjectsResource,
  RelatedInput,
  RelatedResponse,
  RememberInput,
  RememberResult,
  SearchInput,
  SearchResponse,
  SearchResult,
  SourcesResponse,
} from "./types.js";

export interface PageOptions extends CallOptions {
  /** Stop after this many pages (default: unlimited, bounded by has_more). */
  maxPages?: number;
}

export interface KnowhowClient {
  search(input: SearchInput, opts?: CallOptions): Promise<SearchResponse>;
  /** Yields each page, following next_cursor while has_more is true. */
  searchPages(input: Omit<SearchInput, "cursor">, opts?: PageOptions): AsyncGenerator<SearchResponse, void, void>;
  /** Yields every result across pages. */
  searchAll(input: Omit<SearchInput, "cursor">, opts?: PageOptions): AsyncGenerator<SearchResult, void, void>;
  fetch<R extends FetchableRef>(ref: R, input?: FetchInput, opts?: CallOptions): Promise<FetchResult<R>>;
  /** `entity` is `entity:<uuid>` or a bare entity name. */
  related(entity: string, input?: RelatedInput, opts?: CallOptions): Promise<RelatedResponse>;
  projects(opts?: CallOptions): Promise<ProjectsResource>;
  /** What is indexed for the caller (knowhow_sources): projects, sources, document counts and freshness. */
  sources(opts?: CallOptions): Promise<SourcesResponse>;
  remember(key: string, input: RememberInput, opts?: CallOptions): Promise<RememberResult>;
  forget(key: string, opts?: CallOptions): Promise<ForgetResult>;
  /** Forgets every note the caller owns (never anyone else's). Accepted, not yet gone; repeat while `remaining` is set. */
  forgetAll(opts?: CallOptions): Promise<ForgetAllResult>;
  getNote(key: string, opts?: CallOptions): Promise<NoteState>;
  listNotes(input?: ListNotesInput, opts?: CallOptions): Promise<NoteList>;
}

function expect<T>(payload: unknown, ok: (r: Record<string, unknown>) => boolean, what: string): T {
  if (!isRecord(payload) || !ok(payload)) throw new KnowhowResponseShapeError(what);
  return payload as T;
}

type NotesApi = Pick<KnowhowClient, "remember" | "forget" | "forgetAll" | "getNote" | "listNotes">;

function notesApi(needNotes: () => ReturnType<typeof createNotesTransport>): NotesApi {
  return {
    async remember(key, input, opts) {
      return expect<RememberResult>(await needNotes().request("PUT", `/v1/notes/${encodeKey(key)}`, { ...opts, json: input }), (r) => r.status === "accepted", "remember response");
    },
    async forget(key, opts) {
      return expect<ForgetResult>(await needNotes().request("DELETE", `/v1/notes/${encodeKey(key)}`, opts), (r) => r.status === "accepted", "forget response");
    },
    async forgetAll(opts) {
      const r = await needNotes().request("DELETE", "/v1/notes", { ...opts, query: { confirm: "true" } });
      return expect<ForgetAllResult>(r, (x) => x.status === "accepted" && typeof x.requested === "number", "forget-all response");
    },
    async getNote(key, opts) {
      return expect<NoteState>(await needNotes().request("GET", `/v1/notes/${encodeKey(key)}`, opts), (r) => typeof r.state === "string", "note state response");
    },
    async listNotes(input = {}, opts) {
      const query: Record<string, string> = {};
      if (input.scope) query.scope = input.scope;
      if (input.limit !== undefined) query.limit = String(input.limit);
      if (input.cursor) query.cursor = input.cursor;
      return expect<NoteList>(await needNotes().request("GET", "/v1/notes", { ...opts, query }), (r) => Array.isArray(r.items), "list response lacks items");
    },
  };
}

async function* paginate(
  search: KnowhowClient["search"],
  input: Omit<SearchInput, "cursor">,
  opts: PageOptions = {},
): AsyncGenerator<SearchResponse, void, void> {
    let cursor: string | undefined;
    for (let page = 0; opts.maxPages === undefined || page < opts.maxPages; page++) {
      const res = await search({ ...input, ...(cursor !== undefined && { cursor }) }, opts);
      yield res;
      // A has_more page with no usable cursor would otherwise refetch page one forever.
      if (!res.has_more || typeof res.next_cursor !== "string" || res.next_cursor === "") return;
      cursor = res.next_cursor;
    }
  }

export function createClient(options: ClientOptions): KnowhowClient {
  const url = parseServiceUrl(options.baseUrl, "baseUrl");
  const bearer = options.apiKey ?? options.token;
  if (!bearer) throw new KnowhowConfigError("apiKey or token is required");
  const notesUrl = options.notesUrl ? parseServiceUrl(options.notesUrl, "notesUrl") : undefined;
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = resolveTimeout(options.timeoutMs);
  const mcp = createMcpCaller({ url, bearer, fetchImpl, timeoutMs });
  const notes = notesUrl && options.notesKey ? createNotesTransport({ baseUrl: notesUrl, key: options.notesKey, fetchImpl, timeoutMs }) : undefined;
  const needNotes = () => {
    if (!notes) throw new KnowhowConfigError("notes need notesUrl and notesKey");
    return notes;
  };

  const search: KnowhowClient["search"] = async (input, opts) =>
    expect<SearchResponse>(
      await mcp.callTool("knowhow_search", { ...input }, opts),
      (r) => Array.isArray(r.results) && typeof r.has_more === "boolean",
      "search response lacks results/has_more",
    );

  const searchPages = (input: Omit<SearchInput, "cursor">, opts?: PageOptions) => paginate(search, input, opts);

  return {
    search,
    searchPages,
    async *searchAll(input, opts) {
      for await (const page of searchPages(input, opts)) yield* page.results;
    },
    async fetch(ref, input = {}, opts) {
      if (!isFetchableRef(ref)) throw new KnowhowConfigError("fetch needs a doc:/chunk:/prop:/summary: ref with a UUID");
      const payload = await mcp.callTool("knowhow_fetch", { ref, ...input }, opts);
      return expect<FetchResult<typeof ref>>(payload, (r) => typeof r.ref === "string" && r.ref.toLowerCase() === ref.toLowerCase(), "fetch response ref does not match");
    },
    async related(entity, input = {}, opts) {
      const kind = parseRef(entity)?.kind;
      if (kind !== undefined && kind !== "entity") throw new KnowhowConfigError("related needs an entity: ref or a bare entity name");
      return expect<RelatedResponse>(
        await mcp.callTool("knowhow_related", { entity_ref: entity, ...input }, opts),
        (r) => isRecord(r.entity) && Array.isArray(r.related),
        "related response lacks entity/related",
      );
    },
    async projects(opts) {
      return expect<ProjectsResource>(await mcp.readResource("knowhow://projects", opts), (r) => typeof r.status === "string", "projects resource lacks status");
    },
    async sources(opts) {
      return expect<SourcesResponse>(
        await mcp.callTool("knowhow_sources", {}, opts),
        (r) => typeof r.projects_enabled === "boolean" && Array.isArray(r.projects) && r.projects.every(isRecord) && isRecord(r.totals) && typeof r.truncated === "boolean",
        "sources response lacks projects_enabled/projects/totals/truncated",
      );
    },
    ...notesApi(needNotes),
  };
}
