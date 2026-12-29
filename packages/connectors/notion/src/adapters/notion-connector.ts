// NotionConnector — the `Connector` SPI over a tree walk from a configured
// root (docs/specs/spec-notion-connector.md). Never search: the sweep deletes
// whatever an enumeration omits, so a walk either completes or throws.
import {
  ConnectorError,
  type Connector,
  type ConnectorDescriptor,
  type FetchRequest,
  type FetchResponse,
  type SourceDocument,
  type SyncEvent,
} from "@knowhow/connectors-runtime";
import type { Counter, Meter } from "@opentelemetry/api";

import { classifyHttpError } from "../domain/classify-error.js";
import { decodeCursor, encodeCursor, TERMINAL_CURSOR, type Task } from "../domain/cursor.js";
import { formatProperties, isCapped, pageTitle, type NotionProperties, type NotionProperty } from "../domain/format-properties.js";
import { childRefs, normalizeId, spliceUnknownBlock, stripUrlSignatures } from "../domain/tags.js";
import { NotionApiClient, Pacer, SYSTEM_TIMING, type FetchImpl, type Timing } from "./notion-api-client.js";

export interface NotionContainerConfig {
  readonly containerKey: string;
  readonly rootId: string;
  readonly rootType: "page" | "data_source";
}

export interface NotionInstanceConfig {
  readonly connectorInstance: string;
  readonly tenantId: string;
  /** The resolved secret of an internal connection with Read content only. */
  readonly apiToken: string;
  readonly containers: readonly NotionContainerConfig[];
}

/** `unknown_block_ids` holds at most this many, so a full list may hide more. */
const UNKNOWN_IDS_LIMIT = 100;
const QUERY_RESULT_LIMIT = 10_000;
const QUERY_PAGE_SIZE = 100;

interface Parent {
  readonly type: string;
  readonly [key: string]: unknown;
}

interface Page {
  readonly id: string;
  readonly url: string;
  readonly last_edited_time: string;
  readonly in_trash: boolean;
  readonly parent: Parent;
  readonly properties: NotionProperties;
}

interface Markdown {
  readonly markdown: string;
  readonly truncated: boolean;
  readonly unknown_block_ids: readonly string[];
}

interface Block {
  readonly type: string;
  readonly parent: Parent;
}

interface Database {
  readonly in_trash: boolean;
  readonly parent: Parent;
  readonly data_sources: readonly { readonly id: string }[];
}

interface QueryResult {
  readonly results: readonly { readonly object: string; readonly id: string; readonly created_time: string }[];
  readonly has_more: boolean;
  readonly next_cursor: string | null;
  readonly request_status?: { readonly type: string };
}

interface PropertyItems {
  readonly results: readonly Record<string, unknown>[];
  readonly has_more: boolean;
  readonly next_cursor: string | null;
}

const incompleteWalk = (reason: string): ConnectorError => new ConnectorError("permanent", `notion connector: ${reason}`);

export class NotionConnector implements Connector {
  readonly descriptor: ConnectorDescriptor = {
    source: "notion",
    // Updates and deletions arrive through the sweep alone.
    supportsIncremental: false,
    supportsDeletionEvents: false,
    containerNoun: "root",
  };

  private readonly containers = new Map<string, { client: NotionApiClient; container: NotionContainerConfig }>();
  private readonly skipped?: Counter;

  constructor(instances: readonly NotionInstanceConfig[], fetchImpl?: FetchImpl, timing: Timing = SYSTEM_TIMING, meter?: Meter) {
    this.skipped = meter?.createCounter("connectors_notion_skipped_total", {
      description: "Pages and databases a walk left out, so the next clean sweep removes them.",
    });
    const pacers = new Map<string, Pacer>();
    for (const instance of instances) {
      const pacer = pacers.get(instance.apiToken) ?? new Pacer(timing);
      pacers.set(instance.apiToken, pacer);
      const client = new NotionApiClient(instance.apiToken, pacer, fetchImpl);
      for (const container of instance.containers) {
        // FetchRequest names no instance, so (tenant, container) must pick one.
        const key = `${instance.tenantId}\0${container.containerKey}`;
        if (this.containers.has(key)) {
          throw new Error(
            `NotionConnector: container "${container.containerKey}" for tenant "${instance.tenantId}" is configured twice`,
          );
        }
        this.containers.set(key, { client, container });
      }
    }
  }

  private skip(reason: "not_found" | "not_child" | "trashed"): undefined {
    this.skipped?.add(1, { reason });
    return undefined;
  }

  /** There is no change feed; see `fetchAll`. */
  async fetchChanges(req: FetchRequest): Promise<FetchResponse> {
    return { events: [], cursor: req.cursor ?? TERMINAL_CURSOR, hasMore: false };
  }

  async fetchAll(req: FetchRequest): Promise<FetchResponse> {
    const resolved = this.containers.get(`${req.tenantId}\0${req.containerKey}`);
    if (!resolved) {
      throw new ConnectorError(
        "permanent",
        `NotionConnector: no configured instance for tenant "${req.tenantId}" container "${req.containerKey}"`,
      );
    }
    const { client, container } = resolved;
    const root: Task =
      container.rootType === "page" ? { kind: "page", id: container.rootId } : { kind: "ds", id: container.rootId, root: true };

    const state = decodeCursor(req.cursor, root);
    const visited = new Set(state.visited);
    const queue = [...state.queue];
    const events: SyncEvent[] = [];

    // Depth first, so the queue stays small. A task emits at most one document.
    while (events.length < req.limit) {
      const task = queue.shift();
      if (!task) return { events, cursor: TERMINAL_CURSOR, hasMore: false };

      if (task.kind === "ds") {
        queue.unshift(...(await this.queryRows(client, task, visited)));
        continue;
      }
      if (visited.has(normalizeId(task.id))) continue;

      if (task.kind === "db") {
        queue.unshift(...(await this.openDatabase(client, task.id, task.from, visited)));
        continue;
      }
      const result = await this.readPage(client, task.id, task.from, visited);
      if (result) {
        events.push({ type: "upsert", document: result.document });
        queue.unshift(...result.children);
      }
    }

    if (queue.length === 0) return { events, cursor: TERMINAL_CURSOR, hasMore: false };
    return { events, cursor: encodeCursor({ queue, visited: [...visited] }), hasMore: true };
  }

  /** `undefined`: nothing to emit (not shared, gone, trashed or not a child). */
  private async readPage(
    client: NotionApiClient,
    id: string,
    from: string | undefined,
    visited: Set<string>,
  ): Promise<{ document: SourceDocument; children: Task[] } | undefined> {
    const path = `/v1/pages/${encodeURIComponent(id)}`;
    const page = await client.request<Page>(path);
    if (!page) return this.missing(from, path);
    if (page.in_trash) return this.skip("trashed");
    // A tag can name a page that lives elsewhere. Not marked visited: its real parent may still list it.
    if (from !== undefined && !(await this.isChildOf(client, page.parent, from))) return this.skip("not_child");

    const body = await this.readMarkdown(client, id);
    if (!body) return this.missing(from, `${path}/markdown`);

    let content = body.markdown;
    if (page.parent.type === "data_source_id") {
      const properties = await this.completeProperties(client, id, page.properties);
      if (!properties) return this.missing(from, `${path}/properties`);
      content = [formatProperties(properties), content].filter(Boolean).join("\n\n");
    }

    visited.add(normalizeId(id));
    const self = normalizeId(id);
    const children = [...childRefs(body.markdown), ...body.hidden].map((ref): Task => ({ ...ref, from: self }));
    return {
      document: {
        sourceId: page.id,
        sourceUrl: page.url,
        title: pageTitle(page.properties),
        content: stripUrlSignatures(content),
        format: "markdown",
        assertedAt: page.last_edited_time,
        metadata: {},
      },
      children,
    };
  }

  /** A 404 skips a child; on the root it would empty the live set. */
  private missing(from: string | undefined, path: string): undefined {
    if (from === undefined) throw classifyHttpError(404, null, path);
    this.skip("not_found");
    return undefined;
  }

  /** Follows block parents (columns, toggles) up to the page or data source holding them. */
  private async isChildOf(client: NotionApiClient, parent: Parent, from: string): Promise<boolean> {
    const seen = new Set<string>();
    let current: Parent | undefined = parent;
    while (current?.type === "block_id") {
      const blockId: string = String(current.block_id);
      if (seen.has(blockId)) return false;
      seen.add(blockId);
      current = (await client.request<Block>(`/v1/blocks/${encodeURIComponent(blockId)}`))?.parent;
    }
    return current !== undefined && normalizeId(String(current[current.type])) === normalizeId(from);
  }

  /** The page's markdown with truncated parts filled in, plus child pages and
   *  databases that truncation hid. `undefined` when the page is a 404. */
  private async readMarkdown(
    client: NotionApiClient,
    pageId: string,
  ): Promise<{ markdown: string; hidden: { kind: "page" | "db"; id: string }[] } | undefined> {
    const read = async (id: string): Promise<Markdown | undefined> => {
      const response = await client.request<Markdown>(`/v1/pages/${encodeURIComponent(id)}/markdown`);
      if (response === undefined) return undefined;
      if (typeof response.markdown !== "string" || !Array.isArray(response.unknown_block_ids)) {
        throw new ConnectorError("transient", "notion connector: malformed markdown response");
      }
      const count = response.unknown_block_ids.length;
      if (response.truncated && (count === 0 || count >= UNKNOWN_IDS_LIMIT)) {
        throw incompleteWalk(`page ${pageId} is truncated and cannot be completed`);
      }
      return response;
    };
    const missingBlocks = (from: Markdown) => from.unknown_block_ids.map((id) => ({ id, truncated: from.truncated }));

    const first = await read(pageId);
    if (!first) return undefined;

    let markdown = first.markdown;
    const hidden: { kind: "page" | "db"; id: string }[] = [];
    const seen = new Set([normalizeId(pageId)]);
    const pending = missingBlocks(first);

    for (const block of pending) {
      const id = normalizeId(block.id);
      if (seen.has(id)) {
        // Listed again: an unsupported block type, unless the response says it ran out of room.
        if (block.truncated) throw incompleteWalk(`page ${pageId} stays truncated at block ${id}`);
        continue;
      }
      seen.add(id);

      // Reading a child page's id as markdown would merge it into this page and lose it.
      const type = (await client.request<Block>(`/v1/blocks/${encodeURIComponent(id)}`))?.type;
      if (type === "child_page" || type === "child_database") {
        hidden.push({ kind: type === "child_page" ? "page" : "db", id });
        continue;
      }
      const part = await read(id);
      if (!part) {
        this.skip("not_found"); // not shared or gone
        continue;
      }
      markdown = spliceUnknownBlock(markdown, id, part.markdown);
      pending.push(...missingBlocks(part));
    }
    return { markdown, hidden };
  }

  private async openDatabase(client: NotionApiClient, id: string, from: string | undefined, visited: Set<string>): Promise<Task[]> {
    let database = await client.request<Database>(`/v1/databases/${encodeURIComponent(id)}`);
    if (!database) {
      // The tag may name a data source (unverified against real Notion); skipping it would delete its rows.
      const owner = (await client.request<{ parent?: Parent }>(`/v1/data_sources/${encodeURIComponent(id)}`))?.parent?.database_id;
      if (typeof owner !== "string") {
        this.skip("not_found");
        return [];
      }
      id = owner;
      if (visited.has(normalizeId(id))) return [];
      database = await client.request<Database>(`/v1/databases/${encodeURIComponent(id)}`);
    }
    if (!database || database.in_trash) {
      this.skip(database ? "trashed" : "not_found");
      return [];
    }
    // A link to a database, or a linked view of one, must not pull its rows in.
    if (from !== undefined && !(await this.isChildOf(client, database.parent, from))) {
      this.skip("not_child");
      return [];
    }
    visited.add(normalizeId(id));
    const tasks: Task[] = [];
    for (const source of database.data_sources) {
      // A linked view can list another database's data source: that is a link too.
      const detail = await client.request<{ parent?: Parent }>(`/v1/data_sources/${encodeURIComponent(source.id)}`);
      if (!detail) {
        this.skip("not_found"); // not shared or gone
        continue;
      }
      const owner = detail.parent?.database_id;
      if (typeof owner !== "string") throw incompleteWalk(`data source ${source.id} names no database`);
      if (normalizeId(owner) === normalizeId(id)) tasks.push({ kind: "ds", id: source.id });
      else this.skip("not_child");
    }
    return tasks;
  }

  /** One query request: the rows it lists, then the rest of the query if there is one. */
  private async queryRows(client: NotionApiClient, task: Extract<Task, { kind: "ds" }>, visited: Set<string>): Promise<Task[]> {
    const id = normalizeId(task.id);
    if (task.start === undefined && task.since === undefined) {
      if (visited.has(id)) return [];
      visited.add(id);
    }

    const path = `/v1/data_sources/${encodeURIComponent(task.id)}/query`;
    const response = await client.request<QueryResult>(path, {
      page_size: QUERY_PAGE_SIZE,
      sorts: [{ timestamp: "created_time", direction: "ascending" }],
      ...(task.start === undefined ? {} : { start_cursor: task.start }),
      ...(task.since === undefined ? {} : { filter: { timestamp: "created_time", created_time: { on_or_after: task.since } } }),
    });
    if (!response) {
      if (task.root) throw classifyHttpError(404, null, path);
      this.skip("not_found");
      return [];
    }

    const tasks: Task[] = response.results.map((r) =>
      r.object === "data_source" ? { kind: "ds", id: r.id } : { kind: "page", id: r.id, from: id },
    );
    const count = (task.count ?? 0) + response.results.length;
    const incomplete = task.incomplete === true || response.request_status?.type === "incomplete";

    if (response.has_more) {
      if (!response.next_cursor) throw incompleteWalk(`query of data source ${id} lost its cursor`);
      tasks.push({ ...task, start: response.next_cursor, count, incomplete });
    } else if (incomplete || count >= QUERY_RESULT_LIMIT) {
      const since = response.results.at(-1)?.created_time;
      // `created_time` has minute precision: a full window within one minute cannot be passed.
      if (since === undefined || since === task.since) throw incompleteWalk(`data source ${id} cannot be listed completely`);
      tasks.push({ kind: "ds", id: task.id, root: task.root, since });
    }
    return tasks;
  }

  /** Reads the rest of values the page object cuts off at 25. `undefined`: the page is gone.
   *  shortcut: formulas and rollups over more than 25 references stay as Notion computed them. */
  private async completeProperties(
    client: NotionApiClient,
    pageId: string,
    properties: NotionProperties,
  ): Promise<NotionProperties | undefined> {
    const complete: Record<string, NotionProperty> = { ...properties };
    for (const [name, property] of Object.entries(properties)) {
      if (!isCapped(property) || !property.id) continue;
      const path = `/v1/pages/${encodeURIComponent(pageId)}/properties/${encodeURIComponent(decodeURIComponent(property.id))}`;
      const values: unknown[] = [];
      let start: string | null = null;
      do {
        const items: PropertyItems | undefined = await client.request<PropertyItems>(
          start === null ? path : `${path}?start_cursor=${encodeURIComponent(start)}`,
        );
        if (!items) return undefined;
        values.push(...items.results.map((item) => item[property.type]));
        start = items.has_more ? items.next_cursor : null;
      } while (start !== null);
      complete[name] = { type: property.type, [property.type]: values.flat() };
    }
    return complete;
  }
}
