/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// NoteCatalog over indexing's DocumentCatalog port (D7). Author namespace = `{authorUuid}/` source-id prefix.
import { MalformedDocumentCatalogCursorError, type DocumentCatalog } from "@knowhow/indexing";
import { withTimeout } from "@knowhow/timeouts";

import { InvalidNoteCursorError, type NoteCatalog, type NoteCatalogItem } from "../../domain/ports.js";
import { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE } from "../../domain/scope.js";

const CATALOG_TIMEOUT_MS = 5000;
// connectors/runtime stores a pushed document under `{containerRef}:{sourceId}` (spec R3 forbids `:` in a key for this
// reason), so every catalog id crosses this boundary qualified and is handed to the use cases unqualified.
const QUALIFIER = `${AGENT_NOTES_CONTAINER_REF}:`;
const qualify = (sourceId: string): string => `${QUALIFIER}${sourceId}`;
const unqualify = (sourceId: string): string => (sourceId.startsWith(QUALIFIER) ? sourceId.slice(QUALIFIER.length) : sourceId);

export class IndexingNoteCatalog implements NoteCatalog {
  constructor(
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly catalog: DocumentCatalog,
    private readonly timeoutMs: number = CATALOG_TIMEOUT_MS,
  ) {}

  count(tenantId: string, authorUuid?: string): Promise<number> {
    return withTimeout(this.catalog.count(tenantId, AGENT_NOTES_SOURCE, authorUuid === undefined ? undefined : qualify(`${authorUuid}/`)), this.timeoutMs, "agent-notes catalog count");
  }

  exists(tenantId: string, sourceId: string): Promise<boolean> {
    return withTimeout(this.catalog.exists(tenantId, AGENT_NOTES_SOURCE, qualify(sourceId)), this.timeoutMs, "agent-notes catalog exists");
  }

  async find(tenantId: string, sourceId: string): Promise<{ title: string; updatedAt: string } | null> {
    const found = await withTimeout(this.catalog.find(tenantId, AGENT_NOTES_SOURCE, qualify(sourceId)), this.timeoutMs, "agent-notes catalog find");
    return found ? { title: found.title ?? "", updatedAt: found.updatedAt } : null;
  }

  async list(
    tenantId: string,
    q: { authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string },
  ): Promise<{ items: NoteCatalogItem[]; hasMore: boolean; cursor?: string }> {
    try {
      const page = await withTimeout(
        this.catalog.list(tenantId, AGENT_NOTES_SOURCE, {
          ...(q.authorUuid !== undefined && { authorPrefix: qualify(`${q.authorUuid}/`) }),
          order: q.order,
          limit: q.limit,
          ...(q.cursor !== undefined && { cursor: q.cursor }),
        }),
        this.timeoutMs,
        "agent-notes catalog list",
      );
      return {
        items: page.items.map((i) => ({ sourceId: unqualify(i.sourceId), title: i.title ?? "", updatedAt: i.updatedAt })),
        hasMore: page.nextCursor !== undefined,
        ...(page.nextCursor !== undefined && { cursor: page.nextCursor }),
      };
    } catch (error) {
      if (error instanceof MalformedDocumentCatalogCursorError) throw new InvalidNoteCursorError();
      throw error;
    }
  }
}
