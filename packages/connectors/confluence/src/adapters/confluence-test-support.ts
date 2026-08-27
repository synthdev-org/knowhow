// Shared scripted-`fetch` test helpers for this module's own test files
// (mirrors connectors/runtime's `app/test-support.ts` naming/pattern). NOT
// exported from the barrel (`index.ts`) — this is a cross-test-file helper
// internal to the confluence module, not part of its public surface.
import type { ConfluencePageApiPayload } from "../domain/map-page.js";
import type { ConfluenceSearchResponse, FetchImpl } from "./confluence-api-client.js";

export interface ScriptedConfluencePage {
  readonly results: readonly ConfluencePageApiPayload[];
  readonly hasNext: boolean;
}

/** Keys a scripted `fetch` stub by the `start` query param — the same
 *  "key by the thing that drives resumption" design `FakeConnector` uses
 *  (there, the request cursor; here, Confluence's own pagination offset),
 *  so a resumed request against a FRESH stub genuinely resumes rather than
 *  replaying by call count. */
export function scriptedFetch(pagesByStart: Record<number, ScriptedConfluencePage>): FetchImpl {
  const fetchImpl: FetchImpl = async (input) => {
    const url = new URL(String(input));
    const start = Number(url.searchParams.get("start") ?? "0");
    const page = pagesByStart[start];
    if (!page) {
      throw new Error(`scriptedFetch: no scripted page for start=${start} (url=${url.toString()})`);
    }

    const body: ConfluenceSearchResponse = {
      results: page.results,
      size: page.results.length,
      start,
      limit: Number(url.searchParams.get("limit") ?? "25"),
      _links: page.hasNext ? { next: `${url.pathname}?start=${start + page.results.length}` } : {},
    };

    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  return fetchImpl;
}

/** Same as `scriptedFetch`, but also records every requested URL so a test
 *  can assert on the CQL/query params a request actually sent. */
export function recordingScriptedFetch(
  pagesByStart: Record<number, ScriptedConfluencePage>,
): { fetchImpl: FetchImpl; calls: URL[] } {
  const calls: URL[] = [];
  const inner = scriptedFetch(pagesByStart);
  const fetchImpl: FetchImpl = async (input, init) => {
    calls.push(new URL(String(input)));
    return inner(input, init);
  };
  return { fetchImpl, calls };
}

export function errorFetch(status: number, headers: Record<string, string> = {}): FetchImpl {
  const fetchImpl: FetchImpl = async () => new Response("error", { status, headers });
  return fetchImpl;
}

export function networkErrorFetch(message: string): FetchImpl {
  const fetchImpl: FetchImpl = async () => {
    throw new Error(message);
  };
  return fetchImpl;
}

export function currentPage(overrides: Partial<ConfluencePageApiPayload> = {}): ConfluencePageApiPayload {
  return {
    id: "1",
    type: "page",
    status: "current",
    title: "Untitled",
    space: { key: "ARCH" },
    version: { number: 1, when: "2026-06-01T10:00:00.000Z" },
    body: { storage: { value: "<p>content</p>" } },
    _links: { webui: "/spaces/ARCH/pages/1/Untitled" },
    ...overrides,
  };
}

export function trashedPage(overrides: Partial<ConfluencePageApiPayload> = {}): ConfluencePageApiPayload {
  return {
    ...currentPage(overrides),
    status: "trashed",
    body: undefined,
    ...overrides,
  };
}

/** A search result whose `type` is not `"page"` (e.g. an attachment or
 *  blogpost) — the connector's per-result loop skips these before even
 *  looking at `status` (see `confluence-connector.ts`'s `if (result.type
 *  !== "page") continue;`). */
export function nonPageResult(overrides: Partial<ConfluencePageApiPayload> = {}): ConfluencePageApiPayload {
  return {
    ...currentPage(overrides),
    type: "attachment",
    ...overrides,
  };
}

/** A page whose `status` is neither `"current"` nor `"trashed"` (e.g.
 *  `"draft"`/`"historical"` — see `ConfluencePageApiPayload`'s doc comment:
 *  "anything else is treated as neither an upsert nor a delete"). */
export function draftPage(overrides: Partial<ConfluencePageApiPayload> = {}): ConfluencePageApiPayload {
  return {
    ...currentPage(overrides),
    status: "draft",
    ...overrides,
  };
}
