// Fake Notion for the notion-* laws (docs/specs/spec-notion-connector.md "Laws"), behind the connector's injected
// `fetch`. It models a workspace as a tree (pages, column blocks, databases, data sources) plus everything that
// only LOOKS like a child: links, mentions, linked database views, literal tags in code. `live()` is the oracle:
// structural children only, never anything a link names.
// LIMIT: response shapes are this file's reading of Notion's API; nothing here is recorded from real Notion.
import { action, Gen, type Action } from "@quodlex/lexlegis";

import { NotionConnector, type NotionContainerConfig } from "../../packages/connectors/notion/src/index.ts";
import type { SourceDocument } from "../../packages/connectors/runtime/src/domain/spi.ts";

export const LINK_STYLES = ["page-link", "mention", "db-link", "view", "foreign-view", "escaped", "code", "fence-in-code", "unsupported"] as const;
export type LinkStyle = (typeof LINK_STYLES)[number];
type Kind = "page" | "column" | "database" | "ds" | "text" | "link";

export interface Node {
  id: string;
  kind: Kind;
  parent: string | null;
  title: string;
  rev: number;
  editedAt: string;
  createdAt: string;
  trashed: boolean;
  unshared: boolean;
  /** how many trailing child blocks this page/column's markdown leaves out */
  truncate: number;
  target?: string;
  style?: LinkStyle;
  /** data sources a database lists (a linked view lists none, or another database's) */
  sources?: string[];
  /** row properties: number of relation targets */
  relations?: number;
}

export interface Request {
  token: string;
  method: string;
  path: string;
  version: string;
  at: number;
}

export type FaultType = "429" | "500" | "503" | "401" | "403" | "404" | "timeout" | "network" | "body-timeout" | "truncated";

const bare = (id: string): string => id.replaceAll("-", "");
const url = (id: string): string => `https://www.notion.so/T-${bare(id)}`;

export class Clock {
  t = Date.UTC(2026, 0, 1);
  now = (): number => this.t;
  /** setImmediate, so concurrent sleepers wake one at a time and in order */
  sleep = (ms: number): Promise<void> => {
    const target = this.t + ms;
    return new Promise((resolve) => setImmediate(() => { this.t = Math.max(this.t, target); resolve(); }));
  };
  timing = { now: this.now, sleep: this.sleep };
}

export class World {
  nodes = new Map<string, Node>();
  private n = 0;
  private version = 0;
  private minute = 0;
  /** rows a query returns at once before reporting itself incomplete */
  resultLimit: number | null = null;
  queryPageSize = 2;

  constructor(private readonly prefix = 1) {}

  add(kind: Kind, parent: string | null, extra: Partial<Node> = {}, sameMinute = false): Node {
    const hex = `${this.prefix.toString(16).padStart(8, "0")}${(++this.n).toString(16).padStart(24, "0")}`;
    const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (!sameMinute) this.minute++;
    const node: Node = {
      id, kind, parent, title: `${kind} ${this.n}`, rev: ++this.version, editedAt: this.stamp(), createdAt: new Date(Date.UTC(2025, 0, 1, 0, this.minute)).toISOString(),
      trashed: false, unshared: false, truncate: 0, ...extra,
    };
    this.nodes.set(id, node);
    return node;
  }

  private stamp(): string {
    return new Date(Date.UTC(2025, 5, 1, 0, 0, this.version)).toISOString();
  }

  touch(node: Node): void {
    node.rev = ++this.version;
    node.editedAt = this.stamp();
  }

  /** A page with one text block, which truncation can hide. */
  page(parent: string | null, extra: Partial<Node> = {}, sameMinute = false): Node {
    const page = this.add("page", parent, extra, sameMinute);
    this.add("text", page.id);
    return page;
  }

  database(parent: string | null): { db: Node; ds: Node } {
    const db = this.add("database", parent, { sources: [] });
    return { db, ds: this.source(db) };
  }

  source(db: Node): Node {
    const ds = this.add("ds", db.id);
    db.sources!.push(ds.id);
    return ds;
  }

  get(id: string): Node | undefined {
    return this.nodes.get(id) ?? [...this.nodes.values()].find((n) => bare(n.id) === bare(id));
  }

  children(id: string): Node[] {
    return [...this.nodes.values()].filter((n) => n.parent === id);
  }

  of(...kinds: Kind[]): Node[] {
    return [...this.nodes.values()].filter((n) => kinds.includes(n.kind));
  }

  /** Moving re-appends, so the node becomes the last child of its new parent. */
  move(node: Node, parent: string): void {
    node.parent = parent;
    this.nodes.delete(node.id);
    this.nodes.set(node.id, node);
  }

  chain(node: Node): Node[] {
    const seen: Node[] = [];
    for (let n: Node | undefined = node; n && !seen.includes(n); n = n.parent ? this.nodes.get(n.parent) : undefined) seen.push(n);
    return seen;
  }
  unreachable(node: Node): boolean { return this.chain(node).some((n) => n.unshared); }
  inTrash(node: Node): boolean { return this.chain(node).some((n) => n.trashed); }

  /** ids of the live, shared pages under `rootId`; `hidden` subtrees are left out (a child 404). */
  live(rootId: string, hidden: ReadonlySet<string> = new Set()): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const walk = (node: Node | undefined) => {
      if (!node || seen.has(node.id) || hidden.has(bare(node.id)) || this.inTrash(node) || this.unreachable(node)) return;
      seen.add(node.id);
      if (node.kind === "page") out.push(node.id);
      for (const child of this.children(node.id)) walk(child);
    };
    walk(this.get(rootId));
    return out;
  }

  /** The text tokens a complete document of `page` must hold. */
  tokens(page: Node): string[] {
    const out: string[] = [];
    const walk = (id: string) => {
      for (const child of this.children(id)) {
        if (child.trashed || child.unshared) continue;
        if (child.kind === "text") out.push(`token-${bare(child.id)}-rev${child.rev}.`);
        if (child.kind === "column") walk(child.id);
      }
    };
    walk(page.id);
    return out;
  }

  /** A data source whose rows cannot be listed completely under `resultLimit`. */
  uncompletable(): boolean {
    const limit = this.resultLimit;
    if (limit === null) return false;
    return this.of("ds").some((ds) => {
      const rows = this.children(ds.id);
      const perMinute = new Map<string, number>();
      for (const r of rows) perMinute.set(r.createdAt, (perMinute.get(r.createdAt) ?? 0) + 1);
      return rows.length > limit && [...perMinute.values()].some((count) => count >= limit);
    });
  }

  // ---- row properties ----
  relationIds(row: Node): string[] {
    return Array.from({ length: row.relations ?? 0 }, (_, i) => `rel-${bare(row.id)}-${i}.`);
  }

  private properties(node: Node): Record<string, unknown> {
    const title = { id: "title", type: "title", title: [{ type: "text", plain_text: node.title }] };
    if (this.nodes.get(node.parent ?? "")?.kind !== "ds") return { title };
    const v = node.rev;
    const relation = this.relationIds(node);
    return {
      Name: title,
      Notes: { id: "a", type: "rich_text", rich_text: [{ type: "text", plain_text: `note ${v}\nsecond line ${v}` }] },
      Score: { id: "b", type: "number", number: v % 2 === 0 ? 0 : v },
      Done: { id: "c", type: "checkbox", checkbox: true },
      Kind: { id: "d", type: "select", select: { name: `kind-${v}` } },
      Tags: { id: "e", type: "multi_select", multi_select: [{ name: `tag-a${v}` }, { name: `tag-b${v}` }] },
      When: { id: "f", type: "date", date: { start: "2026-03-04", end: null, time_zone: null } },
      Site: { id: "g", type: "url", url: `https://example.com/${v}` },
      State: { id: "h", type: "status", status: { name: `state-${v}` } },
      Empty: { id: "i", type: "rich_text", rich_text: [] },
      Nothing: { id: "j", type: "select", select: null },
      Links: { id: "k%3Al", type: "relation", relation: relation.slice(0, 25).map((id) => ({ id })), has_more: relation.length > 25 },
    };
  }

  // ---- rendering ----
  private parentRef(node: Node): Record<string, string> {
    const parent = node.parent ? this.nodes.get(node.parent) : undefined;
    if (!parent) return { type: "workspace" };
    if (parent.kind === "page") return { type: "page_id", page_id: parent.id };
    if (parent.kind === "database") return { type: "database_id", database_id: parent.id };
    if (parent.kind === "ds") return { type: "data_source_id", data_source_id: parent.id, database_id: parent.parent! };
    return { type: "block_id", block_id: parent.id };
  }

  private databaseTag(db: Node): string {
    const source = db.sources?.[0];
    return `<database url="${url(db.id)}" inline="false"${source ? ` data-source-url="collection://${source}"` : ""}>${db.title}</database>`;
  }

  private renderBlock(node: Node, unknown: string[], truncated: { value: boolean }): string {
    switch (node.kind) {
      case "text":
        return `token-${bare(node.id)}-rev${node.rev}.`;
      case "page":
        return `<page url="${url(node.id)}">${node.title}</page>`;
      case "database":
        return this.databaseTag(node);
      case "column":
        return `<columns>\n<column>\n${this.renderChildren(node, unknown, truncated)}\n</column>\n</columns>`;
      case "link": {
        const target = node.target!;
        switch (node.style) {
          case "page-link":
            return `<unknown url="${url(target)}#${bare(node.id)}" alt="alias"/>`;
          case "mention":
            return `<mention-page url="${url(target)}"/>`;
          case "db-link":
          case "view":
          case "foreign-view":
            return this.databaseTag(this.nodes.get(target)!);
          case "escaped":
            return `\\<page url="${url(target)}"\\>x\\</page\\> and \`<page url="${url(target)}">\``;
          case "code":
            return `\`\`\`html\n<page url="${url(target)}">x</page>\n\`\`\``;
          case "fence-in-code":
            // a code block whose content has ``` lines and tag-like text: fences cannot be paired reliably
            return "```markdown\n```js\nx()\n```\n```\n\n``<page> ` ``";
          default:
            unknown.push(node.id);
            return `<unknown url="${url(node.parent!)}#${bare(node.id)}" alt="embed"/>`;
        }
      }
      default:
        return "";
    }
  }

  private renderChildren(container: Node, unknown: string[], truncated: { value: boolean }): string {
    // a data source renders nothing inside a page; trashed blocks are gone, unshared ones are still tagged
    const blocks = this.children(container.id).filter((c) => !c.trashed && c.kind !== "ds");
    const keep = Math.max(0, blocks.length - container.truncate);
    return blocks
      .map((block, i) => {
        if (i < keep) return this.renderBlock(block, unknown, truncated);
        truncated.value = true;
        unknown.push(block.id);
        return `<unknown url="${url(container.id)}#${bare(block.id)}" alt="${block.kind}"/>`;
      })
      .join("\n");
  }

  private markdown(node: Node): unknown {
    const unknown: string[] = [];
    const truncated = { value: false };
    const markdown = node.kind === "page" ? this.renderChildren(node, unknown, truncated) : this.renderBlock(node, unknown, truncated);
    return { object: "page_markdown", markdown, truncated: truncated.value, unknown_block_ids: [...new Set(unknown)] };
  }

  /** `undefined` is a 404. */
  handle(method: string, target: URL, body: any): unknown {
    const [, , resource, rawId, sub, propertyId] = target.pathname.split("/");
    const node = this.get(rawId ?? "");
    if (!node || this.unreachable(node)) return undefined;

    if (resource === "pages" && method === "GET") {
      if (sub === "markdown") return this.markdown(node);
      if (node.kind !== "page") return undefined;
      if (sub === "properties") {
        if (decodeURIComponent(propertyId ?? "") !== "k:l") return undefined;
        const all = this.relationIds(node);
        const from = Number(target.searchParams.get("start_cursor") ?? 0);
        const next = from + 10 < all.length ? from + 10 : null;
        return {
          object: "list",
          results: all.slice(from, from + 10).map((id) => ({ object: "property_item", type: "relation", relation: { id } })),
          has_more: next !== null,
          next_cursor: next === null ? null : String(next),
        };
      }
      return {
        object: "page", id: node.id, url: url(node.id), created_time: node.createdAt, last_edited_time: node.editedAt,
        in_trash: this.inTrash(node), parent: this.parentRef(node), properties: this.properties(node),
      };
    }
    if (resource === "blocks" && method === "GET") {
      const type = { page: "child_page", database: "child_database", column: "column", text: "paragraph", link: "link_to_page", ds: "" }[node.kind];
      return type ? { object: "block", id: node.id, type, parent: this.parentRef(node) } : undefined;
    }
    if (resource === "databases" && method === "GET" && node.kind === "database") {
      return { object: "database", id: node.id, in_trash: this.inTrash(node), parent: this.parentRef(node), data_sources: node.sources!.map((id) => ({ id })) };
    }
    if (resource === "data_sources" && node.kind === "ds") {
      if (method === "GET") return { object: "data_source", id: node.id, in_trash: this.inTrash(node), parent: this.parentRef(node) };
      if (method !== "POST" || sub !== "query") return undefined;
      const since: string | undefined = body.filter?.created_time?.on_or_after;
      const rows = this.children(node.id)
        .filter((r) => !this.inTrash(r) && (since === undefined || r.createdAt >= since))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const window = this.resultLimit === null ? rows : rows.slice(0, this.resultLimit);
      const from = Number(body.start_cursor ?? 0);
      const to = from + Math.min(body.page_size ?? 100, this.queryPageSize);
      const more = to < window.length;
      return {
        object: "list",
        results: window.slice(from, to).map((r) => ({ object: "page", id: r.id, created_time: r.createdAt })),
        has_more: more,
        next_cursor: more ? String(to) : null,
        ...(!more && window.length < rows.length ? { request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" } } : {}),
      };
    }
    return undefined;
  }
}

/** One Notion API in front of one world per token: a token sees only its own workspace. */
export class Notion {
  clock = new Clock();
  requests: Request[] = [];
  /** fault the `at`-th request from now (0-based), once */
  fault: { at: number; type: FaultType } | null = null;
  fired: { type: FaultType; path: string } | null = null;

  constructor(readonly worlds: ReadonlyMap<string, World>) {}

  readonly fetch = (async (input: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    const token = headers.Authorization!.replace("Bearer ", "");
    const target = new URL(input);
    const method = init.method!;
    this.requests.push({ token, method, path: target.pathname, version: headers["Notion-Version"]!, at: this.clock.t });
    // error bodies and errors quote the credential, as a careless server or proxy would
    const error = (status: number, extra: Record<string, string> = {}) =>
      new Response(JSON.stringify({ object: "error", message: `rejected ${headers.Authorization}` }), { status, headers: extra });
    let fault: FaultType | null = null;
    if (this.fault && this.fault.at-- === 0) {
      fault = this.fault.type;
      this.fired = { type: fault, path: target.pathname };
      this.fault = null;
    }
    if (fault === "timeout") throw new DOMException(`timed out with ${headers.Authorization}`, "TimeoutError");
    if (fault === "network") throw new TypeError(`socket hang up, headers: ${JSON.stringify(headers)}`);
    if (fault === "429") return error(429, { "retry-after": "7" });
    if (fault && fault !== "truncated" && fault !== "body-timeout") return error(Number(fault));

    const world = this.worlds.get(token);
    if (!world) return error(401);
    let body = world.handle(method, target, init.body ? JSON.parse(init.body as string) : undefined);
    if (body === undefined) return error(404);
    if (fault === "truncated") {
      // only a markdown response can be truncated; elsewhere nothing happened
      if (target.pathname.endsWith("/markdown")) body = { ...(body as object), truncated: true, unknown_block_ids: [] };
      else this.fired = null;
    }
    const response = new Response(JSON.stringify(body), { status: 200 });
    if (fault === "body-timeout") response.json = () => Promise.reject(new DOMException("aborted", "TimeoutError"));
    return response;
  }) as unknown as typeof fetch;

  connector(instances: { tenantId: string; connectorInstance: string; apiToken: string; containers: NotionContainerConfig[] }[]): NotionConnector {
    return new NotionConnector(instances, this.fetch, this.clock.timing);
  }
}

export const TENANT = "t-1";
export const KEY = "k1";
export const TOKEN = "ntn_SECRET_sentinel_1";

export interface Seeded {
  world: World;
  pageRoot: Node;
  dbRoot: Node;
  dsRoot: Node;
}

/** A page root and a data source root, each feature of the walk present, plus things outside both. */
export function seed(world = new World()): Seeded {
  const pageRoot = world.page(null);
  // real children sit between a desynchronising code block and a later one
  const fence = world.add("link", pageRoot.id, { style: "fence-in-code" });
  const child = world.page(pageRoot.id);
  world.page(child.id);
  const column = world.add("column", pageRoot.id);
  world.page(column.id);
  world.add("link", pageRoot.id, { style: "code", target: column.id });
  const { ds } = world.database(column.id);
  const row = world.page(ds.id, { relations: 30 });
  world.page(row.id);
  world.page(ds.id, { relations: 2 }, true);
  world.page(ds.id);

  const { db: dbRoot, ds: dsRoot } = world.database(null);
  world.page(dsRoot.id);
  world.page(dsRoot.id);

  const outside = world.page(null);
  const secret = world.database(outside.id);
  world.page(secret.ds.id);
  world.add("link", child.id, { target: outside.id, style: "page-link" });
  world.add("link", child.id, { style: "unsupported", target: outside.id });
  fence.target = outside.id;
  return { world, pageRoot, dbRoot, dsRoot };
}

export const pick = <T>(list: readonly T[], n: number): T | undefined => list[n % Math.max(1, list.length)];

/** Everything that can happen to a workspace. `roots` are never moved, trashed or unshared. */
export function worldActions(s: Seeded): Action[] {
  const w = s.world;
  const n = Gen.int(0, 999);
  const m = Gen.int(0, 999);
  const roots = () => [s.pageRoot.id, s.dbRoot.id, s.dsRoot.id];
  const movable = () => w.of("page", "database").filter((x) => !roots().includes(x.id));
  const holders = () => w.of("page", "column");
  const room = () => w.nodes.size < 80;
  return [
    action("addPage", { n }, ({ n }) => { if (room()) w.page(pick(holders(), n)!.id); }),
    action("addColumn", { n }, ({ n }) => { if (room()) w.page(w.add("column", pick(holders(), n)!.id).id); }),
    action("addDatabase", { n }, ({ n }) => { if (room()) w.page(w.database(pick(holders(), n)!.id).ds.id); }),
    action("addSource", { n }, ({ n }) => { const db = pick(w.of("database").filter((d) => d.sources!.length > 0 && d.id !== s.dbRoot.id), n); if (db && room()) w.page(w.source(db).id); }),
    action("addRow", { n, sameMinute: Gen.bool(), relations: Gen.choice([0, 1, 25, 37]) }, ({ n, sameMinute, relations }) => {
      if (room()) w.page(pick(w.of("ds"), n)!.id, { relations }, sameMinute);
    }),
    action("link", { n, m, style: Gen.choice([...LINK_STYLES]) }, ({ n, m, style }) => {
      if (!room()) return;
      const from = pick(holders(), n)!;
      const realDbs = () => w.of("database").filter((d) => w.get(d.sources![0] ?? "")?.parent === d.id);
      if (style === "view" || style === "foreign-view") {
        // a view is a database block of this page; a foreign one lists another database's data source
        const original = pick(realDbs(), m)!;
        const view = w.add("database", from.id, { sources: style === "view" ? [] : [original.sources![0]!] });
        w.add("link", from.id, { target: view.id, style });
        view.parent = from.id;
      } else {
        const target = style === "db-link" ? pick(realDbs(), m)! : pick(w.of("page"), m)!;
        w.add("link", from.id, { target: target.id, style });
      }
    }),
    action("edit", { n }, ({ n }) => { w.touch(pick(w.of("page", "text"), n)!); }),
    action("rename", { n }, ({ n }) => { const page = pick(w.of("page"), n)!; w.touch(page); page.title = `renamed ${page.rev}`; }),
    action("move", { n, m }, ({ n, m }) => {
      const node = pick(movable(), n);
      if (!node) return;
      // never under itself
      const targets = [...holders(), ...(node.kind === "page" ? w.of("ds") : [])].filter((t) => !w.chain(t).includes(node));
      const target = pick(targets, m);
      if (target) w.move(node, target.id);
    }),
    action("trash", { n }, ({ n }) => { const node = pick(movable(), n); if (node) node.trashed = true; }),
    action("unshare", { n }, ({ n }) => { const node = pick(movable(), n); if (node) node.unshared = true; }),
    action("restore", { n }, ({ n }) => { const node = pick(movable().filter((x) => x.trashed || x.unshared), n); if (node) node.trashed = node.unshared = false; }),
    action("truncate", { n, k: Gen.int(0, 4) }, ({ n, k }) => { pick(holders(), n)!.truncate = k; }),
    action("queryLimit", { limit: Gen.choice([null, 2, 3, 4]), size: Gen.int(1, 3) }, ({ limit, size }) => { w.resultLimit = limit; w.queryPageSize = size; }),
  ];
}

export interface RunResult {
  docs: SourceDocument[];
  /** documents per response, terminal one last */
  responses: number[];
  error: unknown;
  cursors: (string | null)[];
}

/** One full run: `fetchAll` until `hasMore: false`, the cursor JSON round-tripped between calls. */
export async function fullRun(connector: NotionConnector, containerKey = KEY, limit = 100, tenantId = TENANT): Promise<RunResult> {
  const result: RunResult = { docs: [], responses: [], error: null, cursors: [] };
  let cursor: string | null = null;
  try {
    for (let i = 0; i < 300; i++) {
      result.cursors.push(cursor);
      const response = await connector.fetchAll({ tenantId, containerKey, cursor, limit });
      for (const event of response.events) {
        if (event.type !== "upsert") throw new Error(`fetchAll emitted a ${event.type}`);
        result.docs.push(event.document);
      }
      result.responses.push(response.events.length);
      if (!response.hasMore) return result;
      cursor = JSON.stringify(JSON.parse(response.cursor));
    }
    throw new Error("the walk did not terminate within 300 responses");
  } catch (error) {
    result.error = error ?? new Error("threw nothing");
    return result;
  }
}

export const rootConfig = (s: Seeded): NotionContainerConfig[] => [
  { containerKey: "page", rootId: s.pageRoot.id.replaceAll("-", ""), rootType: "page" },
  { containerKey: "ds", rootId: s.dsRoot.id, rootType: "data_source" },
];
export const rootOf = (s: Seeded, key: string): string => (key === "page" ? s.pageRoot.id : s.dsRoot.id);

export const sorted = (ids: readonly string[]): string => [...ids].sort().join(" ");
