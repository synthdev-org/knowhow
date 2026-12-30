// Scripted in-memory Notion behind `fetch`, for this module's unit tests.
import type { FetchImpl } from "./notion-api-client.js";

export const id = (n: number): string => n.toString(16).padStart(32, "0");
export const url = (n: number): string => `https://www.notion.so/T-${id(n)}`;
export const pageTag = (n: number): string => `<page url="${url(n)}">p${n}</page>`;
export const dbTag = (n: number): string => `<database url="${url(n)}" inline="false">d${n}</database>`;

export interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/** Routes are keyed "METHOD /path"; a function sees the request body. Unknown routes are 404. */
export type Routes = Record<string, Reply | ((body: any) => Reply)>;

function toResponse(reply: Reply): Response {
  return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200, headers: reply.headers });
}

export function fakeNotion(routes: Routes): { fetch: FetchImpl; log: { key: string; headers: Record<string, string>; body: any }[] } {
  const log: { key: string; headers: Record<string, string>; body: any }[] = [];
  const fetch = (async (input: string, init: RequestInit) => {
    const target = new URL(input);
    const key = `${init.method} ${target.pathname}`;
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    log.push({ key, headers: init.headers as Record<string, string>, body });
    /* eslint-disable security/detect-object-injection, @typescript-eslint/no-unnecessary-condition -- Codacy lacks noUncheckedIndexedAccess, so it thinks the lookup never misses */
    const route: (typeof routes)[string] | undefined = routes[`${key}${target.search}`] ?? routes[key];
    return toResponse(typeof route === "function" ? route(body) : (route ?? { status: 404 }));
    /* eslint-enable security/detect-object-injection, @typescript-eslint/no-unnecessary-condition */
  }) as unknown as FetchImpl;
  return { fetch, log };
}

export function page(n: number, parent: object = { type: "workspace" }, extra: object = {}): Reply {
  return {
    body: {
      object: "page",
      id: id(n),
      url: url(n),
      last_edited_time: "2026-06-01T10:00:00.000Z",
      in_trash: false,
      parent,
      properties: { title: { type: "title", title: [{ plain_text: `p${n}` }] } },
      ...extra,
    },
  };
}

export const markdown = (text: string, unknown: number[] = [], truncated = false): Reply => ({
  body: { object: "page_markdown", markdown: text, truncated, unknown_block_ids: unknown.map(id) },
});

export const childOf = (n: number): object => ({ type: "page_id", page_id: id(n) });

/** Routes for page `n`: its object and its markdown. */
export const pageRoutes = (n: number, parent?: object, text = `body ${n}`): Routes => ({
  [`GET /v1/pages/${id(n)}`]: page(n, parent),
  [`GET /v1/pages/${id(n)}/markdown`]: markdown(text),
});

export const rows = (ns: number[], extra: object = {}): Reply => ({
  body: {
    results: ns.map((n) => ({ object: "page", id: id(n), created_time: `2026-01-01T00:${String(n).padStart(2, "0")}:00.000Z` })),
    has_more: false,
    next_cursor: null,
    ...extra,
  },
});
