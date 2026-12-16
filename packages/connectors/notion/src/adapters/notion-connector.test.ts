import type { FetchResponse, SyncEvent } from "@knowhow/connectors-runtime";
import type { Meter } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";

import { NotionConnector, type NotionInstanceConfig } from "./notion-connector.js";
import { childOf, dbTag, fakeNotion, id, markdown, page, pageRoutes, pageTag, rows, url, type Routes } from "./notion-test-support.js";

const instance = (rootType: "page" | "data_source" = "page", rootId = id(1)): NotionInstanceConfig => ({
  connectorInstance: "acme-notion",
  tenantId: "acme",
  apiToken: "secret-token",
  containers: [{ containerKey: "kb", rootId, rootType }],
});

const time = { now: () => 0, sleep: async () => {} };

function connect(routes: Routes, config = instance()) {
  const notion = fakeNotion(routes);
  return { connector: new NotionConnector([config], notion.fetch, time), log: notion.log };
}

/** A whole full run, passing each cursor back through JSON. */
async function run(connector: NotionConnector, limit = 100): Promise<{ events: SyncEvent[]; pages: FetchResponse[] }> {
  const pages: FetchResponse[] = [];
  let cursor: string | null = null;
  do {
    const response: FetchResponse = await connector.fetchAll({ tenantId: "acme", containerKey: "kb", cursor, limit });
    expect(await connector.fetchAll({ tenantId: "acme", containerKey: "kb", cursor, limit })).toEqual(response);
    JSON.parse(response.cursor);
    cursor = response.cursor;
    pages.push(response);
  } while (pages.at(-1)!.hasMore && pages.length < 100);
  return { events: pages.flatMap((p) => p.events), pages };
}

const ids = (events: SyncEvent[]) => events.map((e) => (e.type === "upsert" ? e.document.sourceId : e.sourceId)).sort();
const content = (events: SyncEvent[], n: number) =>
  events.flatMap((e) => (e.type === "upsert" && e.document.sourceId === id(n) ? [e.document.content] : []))[0];

const db = (n: number, parent: object, sources: number[]) => ({
  [`GET /v1/databases/${id(n)}`]: { body: { id: id(n), in_trash: false, parent, data_sources: sources.map((s) => ({ id: id(s) })) } },
  ...Object.fromEntries(
    sources.map((s) => [`GET /v1/data_sources/${id(s)}`, { body: { id: id(s), parent: { type: "database_id", database_id: id(n) } } }]),
  ),
});
const inSource = (n: number) => ({ type: "data_source_id", data_source_id: id(n) });
const query = (n: number) => `POST /v1/data_sources/${id(n)}/query`;

describe("NotionConnector walk", () => {
  const tree: Routes = {
    ...pageRoutes(1, undefined, `${pageTag(2)}\n${dbTag(3)}`),
    // page 2 links back to the root (cycle) and sits in a column (block parent)
    ...pageRoutes(2, { type: "block_id", block_id: id(50) }, pageTag(1)),
    [`GET /v1/blocks/${id(50)}`]: { body: { type: "column", parent: childOf(1) } },
    ...db(3, childOf(1), [4]),
    [query(4)]: rows([5]),
    ...pageRoutes(5, inSource(4), pageTag(6)),
    ...pageRoutes(6, childOf(5)),
  };

  it("emits every page under the root exactly once, through cycles, columns and databases", async () => {
    const { events } = await run(connect(tree).connector);
    expect(ids(events)).toEqual([1, 2, 5, 6].map(id));
  });

  it("fills every non-terminal response with exactly `limit` documents", async () => {
    const { pages, events } = await run(connect(tree).connector, 3);
    expect(pages.map((p) => p.events.length)).toEqual([3, 1]);
    expect(events).toHaveLength(4);
  });

  it("maps a page to a document", async () => {
    const { events } = await run(connect(pageRoutes(1)).connector);
    expect(events).toEqual([
      {
        type: "upsert",
        document: {
          sourceId: id(1),
          sourceUrl: url(1),
          title: "p1",
          content: "body 1",
          format: "markdown",
          assertedAt: "2026-06-01T10:00:00.000Z",
          metadata: {},
        },
      },
    ]);
  });

  it("starts a database row's content with its properties, completing a capped relation", async () => {
    const routes: Routes = {
      [query(4)]: rows([5]),
      [`GET /v1/pages/${id(5)}`]: page(5, inSource(4), {
        properties: {
          Name: { id: "title", type: "title", title: [{ plain_text: "Row" }] },
          Links: { id: "r%3Ax", type: "relation", relation: [{ id: "one" }], has_more: true },
        },
      }),
      [`GET /v1/pages/${id(5)}/markdown`]: markdown("text"),
      [`GET /v1/pages/${id(5)}/properties/r%3Ax`]: {
        body: { results: [{ type: "relation", relation: { id: "one" } }], has_more: true, next_cursor: "n" },
      },
      [`GET /v1/pages/${id(5)}/properties/r%3Ax?start_cursor=n`]: {
        body: { results: [{ type: "relation", relation: { id: "two" } }], has_more: false, next_cursor: null },
      },
    };
    const { events } = await run(connect(routes, instance("data_source", id(4))).connector);
    expect(content(events, 5)).toBe("Name: Row\nLinks: one, two\n\ntext");
  });

  it("does not follow links, mentions, or a child tag whose target lives elsewhere", async () => {
    const link = `<unknown url="${url(1)}#${id(9)}" alt="alias"/> <mention-page url="${url(9)}">m</mention-page>`;
    const routes: Routes = {
      ...pageRoutes(1, undefined, `${link}\n${pageTag(9)}\n${dbTag(3)}\n${pageTag(8)}`),
      ...pageRoutes(9, childOf(99)),
      ...pageRoutes(8, inSource(4)),
      ...db(3, childOf(99), [4]),
      [query(4)]: rows([9]),
    };
    const { events } = await run(connect(routes).connector);
    expect(ids(events)).toEqual([id(1)]);
  });

  it("does not pull rows in through a database that lists another database's data source", async () => {
    const routes: Routes = {
      ...pageRoutes(1, undefined, dbTag(3)),
      ...db(7, childOf(99), [4]),
      ...db(3, childOf(1), []),
      [`GET /v1/databases/${id(3)}`]: { body: { id: id(3), in_trash: false, parent: childOf(1), data_sources: [{ id: id(4) }] } },
      [query(4)]: rows([5]),
      ...pageRoutes(5, inSource(4)),
    };
    expect(ids((await run(connect(routes).connector)).events)).toEqual([id(1)]);
  });

  it("opens a database whose tag names its data source instead", async () => {
    const routes: Routes = {
      ...pageRoutes(1, undefined, dbTag(4)),
      ...db(3, childOf(1), [4]),
      [query(4)]: rows([5]),
      ...pageRoutes(5, inSource(4)),
    };
    expect(ids((await run(connect(routes).connector)).events)).toEqual([id(1), id(5)]);
  });

  it("drops the signature from Notion's expiring file URLs, so unchanged pages hash the same", async () => {
    const s3 = "https://prod-files-secure.s3.us-west-2.amazonaws.com/w/f/cat.png";
    const hosted = "https://file.notion.so/f/f/w/doc.pdf";
    const text = `![c](${s3}?X-Amz-Algorithm=A&X-Amz-Signature=abc) <pdf src="${hosted}?table=block&expirationTimestamp=1&signature=z">d</pdf> [q](https://example.com/s?q=1)`;
    const { events } = await run(connect(pageRoutes(1, undefined, text)).connector);
    expect(content(events, 1)).toBe(`![c](${s3}) <pdf src="${hosted}">d</pdf> [q](https://example.com/s?q=1)`);
  });

  it("still emits a page first referenced from a page that is not its parent", async () => {
    const routes: Routes = {
      ...pageRoutes(1, undefined, `${pageTag(3)}\n${pageTag(2)}`),
      ...pageRoutes(2, childOf(1), pageTag(3)),
      ...pageRoutes(3, childOf(2)),
    };
    expect(ids((await run(connect(routes).connector)).events)).toEqual([1, 2, 3].map(id));
  });

  it("skips trashed pages", async () => {
    const routes: Routes = {
      ...pageRoutes(1, undefined, pageTag(2)),
      [`GET /v1/pages/${id(2)}`]: page(2, childOf(1), { in_trash: true }),
    };
    expect(ids((await run(connect(routes).connector)).events)).toEqual([id(1)]);
  });
});

describe("NotionConnector skip metric", () => {
  it("counts each page it leaves out, by reason", async () => {
    const reasons: unknown[] = [];
    const meter = { createCounter: () => ({ add: (_: number, labels: object) => reasons.push(labels) }) } as unknown as Meter;
    const notion = fakeNotion({
      ...pageRoutes(1, undefined, `${pageTag(2)}\n${pageTag(3)}\n${pageTag(4)}`),
      [`GET /v1/pages/${id(2)}`]: page(2, childOf(1), { in_trash: true }),
      ...pageRoutes(3, childOf(99)),
    });
    await run(new NotionConnector([instance()], notion.fetch, time, meter));
    // `run` fetches every response twice.
    expect(reasons).toEqual(Array(2).fill([{ reason: "trashed" }, { reason: "not_child" }, { reason: "not_found" }]).flat());
  });
});

describe("NotionConnector truncation", () => {
  it("completes a truncated page, following child tags and hidden child pages in the missing blocks", async () => {
    const routes: Routes = {
      ...pageRoutes(1),
      [`GET /v1/pages/${id(1)}/markdown`]: markdown(`top\n<unknown url="${url(1)}#${id(60)}" alt="x"/>`, [60, 2, 61], true),
      [`GET /v1/blocks/${id(60)}`]: { body: { type: "toggle", parent: childOf(1) } },
      [`GET /v1/pages/${id(60)}/markdown`]: markdown(`inside ${pageTag(3)}`),
      [`GET /v1/blocks/${id(2)}`]: { body: { type: "child_page", parent: childOf(1) } },
      ...pageRoutes(2, childOf(1)),
      ...pageRoutes(3, childOf(1)),
    };
    const { events } = await run(connect(routes).connector);
    expect(ids(events)).toEqual([1, 2, 3].map(id));
    expect(content(events, 1)).toBe(`top\ninside ${pageTag(3)}`);
  });

  it("leaves a block that is unsupported rather than truncated", async () => {
    const tag = `<unknown url="${url(1)}#${id(60)}" alt="bookmark"/>`;
    const routes: Routes = {
      ...pageRoutes(1),
      [`GET /v1/pages/${id(1)}/markdown`]: markdown(tag, [60]),
      [`GET /v1/pages/${id(60)}/markdown`]: markdown(tag, [60]),
    };
    expect(content((await run(connect(routes).connector)).events, 1)).toBe(tag);
  });

  it.each<[string, Routes]>([
    ["no block ids to fetch", { [`GET /v1/pages/${id(1)}/markdown`]: markdown("x", [], true) }],
    [
      "a block that stays truncated",
      {
        [`GET /v1/pages/${id(1)}/markdown`]: markdown("x", [60], true),
        [`GET /v1/pages/${id(60)}/markdown`]: markdown("y", [60], true),
      },
    ],
    [
      "a full list of 100 ids, which may hide more",
      { [`GET /v1/pages/${id(1)}/markdown`]: markdown("x", Array.from({ length: 100 }, (_, i) => 100 + i), true) },
    ],
  ])("throws with %s", async (_name, routes) => {
    await expect(run(connect({ ...pageRoutes(1), ...routes }).connector)).rejects.toMatchObject({ kind: "permanent" });
  });
});

describe("NotionConnector data source queries", () => {
  const incomplete = { request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" } };
  const rowRoutes = { ...pageRoutes(5, inSource(4)), ...pageRoutes(6, inSource(4)), ...pageRoutes(7, inSource(4)) };

  it("pages, then continues past the result limit by created_time windows", async () => {
    const { connector, log } = connect(
      {
        ...rowRoutes,
        [query(4)]: (body) => {
          if (body.start_cursor === "n") return rows([6], incomplete);
          if (body.filter) return rows([6, 7]);
          return rows([5], { has_more: true, next_cursor: "n", ...incomplete });
        },
      },
      instance("data_source", id(4)),
    );
    expect(ids((await run(connector)).events)).toEqual([5, 6, 7].map(id));
    expect(log.map((l) => l.body?.filter?.created_time.on_or_after).filter(Boolean)).toContain("2026-01-01T00:06:00.000Z");
  });

  it("throws when the window cannot advance", async () => {
    const { connector } = connect({ ...rowRoutes, [query(4)]: rows([5], incomplete) }, instance("data_source", id(4)));
    await expect(run(connector)).rejects.toMatchObject({ kind: "permanent" });
  });
});

describe("NotionConnector errors", () => {
  const child = { ...pageRoutes(1, undefined, pageTag(2)), ...pageRoutes(2, childOf(1)) };

  it.each<[number, string]>([
    [404, "permanent"],
    [403, "auth"],
  ])("root returning %i is %s", async (status, kind) => {
    await expect(run(connect({ [`GET /v1/pages/${id(1)}`]: { status } }).connector)).rejects.toMatchObject({ kind });
    await expect(
      run(connect({ [query(4)]: { status } }, instance("data_source", id(4))).connector),
    ).rejects.toMatchObject({ kind });
  });

  it.each([`GET /v1/pages/${id(2)}`, `GET /v1/pages/${id(2)}/markdown`])("skips a child whose %s is 404", async (route) => {
    const { events } = await run(connect({ ...child, [route]: { status: 404 } }).connector);
    expect(ids(events)).toEqual([id(1)]);
  });

  it.each<[number, string]>([
    [401, "auth"],
    [403, "auth"],
    [429, "rate_limited"],
    [500, "transient"],
  ])("a child returning %i fails the run as %s, without the token", async (status, kind) => {
    const routes = { ...child, [`GET /v1/pages/${id(2)}/markdown`]: { status, body: { message: "secret-token" } } };
    const error = await run(connect(routes).connector).catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ name: "ConnectorError", kind });
    expect(`${(error as Error).message}${JSON.stringify(error)}${String((error as Error).cause)}`).not.toContain("secret-token");
  });

  it("fetchChanges emits nothing and makes no request", async () => {
    const { connector, log } = connect(child);
    const response = await connector.fetchChanges({ tenantId: "acme", containerKey: "kb", cursor: null, limit: 1 });
    expect(response).toMatchObject({ events: [], hasMore: false });
    expect(log).toEqual([]);
  });

  it("refuses an unknown container and a container key configured twice for a tenant", async () => {
    await expect(connect(child).connector.fetchAll({ tenantId: "other", containerKey: "kb", cursor: null, limit: 1 })).rejects.toMatchObject({
      kind: "permanent",
    });
    expect(() => new NotionConnector([instance(), instance()])).toThrow();
  });
});
