/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// NoteCatalog over indexing's DocumentCatalog port (D7). Author namespace = `{authorUuid}/` source-id prefix.
import { createHash } from "node:crypto";

import { MalformedDocumentCatalogCursorError, type DocumentCatalog } from "@knowhow/indexing";
import { withTimeout } from "@knowhow/timeouts";

import { noopLogger, type NotesLogger } from "../../app/config.js";
import { InvalidNoteCursorError, type GroupMembership, type NoteCatalog, type NoteCatalogItem } from "../../domain/ports.js";
import type { NoteVisibility } from "../../domain/types.js";
import { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE } from "../../domain/scope.js";

const CATALOG_TIMEOUT_MS = 5000;
// connectors/runtime stores a pushed document under `{containerRef}:{sourceId}` (spec R3 forbids `:` in a key for this
// reason), so every catalog id crosses this boundary qualified and is handed to the use cases unqualified.
const QUALIFIER = `${AGENT_NOTES_CONTAINER_REF}:`;
const qualify = (sourceId: string): string => `${QUALIFIER}${sourceId}`;
const unqualify = (sourceId: string): string => (sourceId.startsWith(QUALIFIER) ? sourceId.slice(QUALIFIER.length) : sourceId);

/** `owner_subject` form of a member id (migration 0027 backfill); `null` is no viewer (org only, fail closed). */
const viewerSubject = (memberUuid: string | null): string | null => (memberUuid === null ? null : `user:${memberUuid}`);

/** A page cursor is bound to the viewer, author filter and order that minted it: another viewer's cursor is refused, not followed. */
const cursorBinding = (viewer: string | null, authorUuid: string | undefined, order: string, groups: readonly string[]): string =>
  createHash("sha256").update(JSON.stringify(groups.length === 0 ? [viewer, authorUuid ?? null, order] : [viewer, authorUuid ?? null, order, [...groups].sort()])).digest("hex").slice(0, 16);

export class IndexingNoteCatalog implements NoteCatalog {
  constructor(
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly catalog: DocumentCatalog,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly groups: GroupMembership,
    private readonly timeoutMs: number = CATALOG_TIMEOUT_MS,
    private readonly logger: NotesLogger = noopLogger,
    private readonly now: () => number = Date.now,
  ) {}

  private lastWarnAt: number | undefined;

  /** The viewer's live group ids, resolved on every call (never cached: a TTL would be a revocation delay). No viewer or any failure is `[]`: narrows, never widens. */
  private async groupsOf(tenantId: string, viewer: string | null): Promise<readonly string[]> {
    if (viewer === null) return [];
    try {
      return await withTimeout(this.groups.groupIdsFor(tenantId, viewer), this.timeoutMs, "agent-notes group lookup");
    } catch (err) {
      // Once per minute per process; tenant and error class only, never the viewer or group ids.
      const at = this.now();
      if (this.lastWarnAt === undefined || at - this.lastWarnAt >= 60_000) {
        this.lastWarnAt = at;
        this.logger.warn("identity.group_lookup_failed", { tenantId, outcome: "error", error_class: err instanceof Error ? err.name : "unknown" });
      }
      return [];
    }
  }

  count(tenantId: string, authorUuid?: string): Promise<number> {
    return withTimeout(this.catalog.countAll(tenantId, AGENT_NOTES_SOURCE, authorUuid === undefined ? undefined : qualify(`${authorUuid}/`)), this.timeoutMs, "agent-notes catalog count");
  }

  async countVisible(tenantId: string, viewer: string | null, authorUuid?: string): Promise<number> {
    const groups = await this.groupsOf(tenantId, viewer);
    return withTimeout(
      this.catalog.count(tenantId, AGENT_NOTES_SOURCE, viewerSubject(viewer), groups, authorUuid === undefined ? undefined : qualify(`${authorUuid}/`)),
      this.timeoutMs,
      "agent-notes catalog count",
    );
  }

  async exists(tenantId: string, sourceId: string, viewer: string | null): Promise<boolean> {
    const groups = await this.groupsOf(tenantId, viewer);
    return withTimeout(this.catalog.exists(tenantId, AGENT_NOTES_SOURCE, qualify(sourceId), viewerSubject(viewer), groups), this.timeoutMs, "agent-notes catalog exists");
  }

  async find(tenantId: string, sourceId: string, viewer: string | null): Promise<{ title: string; updatedAt: string; visibility: NoteVisibility; groupId?: string; expiresAt?: string } | null> {
    const groups = await this.groupsOf(tenantId, viewer);
    const found = await withTimeout(this.catalog.find(tenantId, AGENT_NOTES_SOURCE, qualify(sourceId), viewerSubject(viewer), groups), this.timeoutMs, "agent-notes catalog find");
    return found ? { title: found.title ?? "", updatedAt: found.updatedAt, visibility: found.visibility, ...(found.groupId !== undefined && { groupId: found.groupId }), ...(found.expiresAt !== undefined && { expiresAt: found.expiresAt }) } : null;
  }

  async readBody(tenantId: string, sourceId: string, viewer: string | null): Promise<{ title: string; content: string; visibility: NoteVisibility; groupId?: string; expiresAt?: string } | null> {
    const groups = await this.groupsOf(tenantId, viewer);
    const found = await withTimeout(this.catalog.findContent(tenantId, AGENT_NOTES_SOURCE, qualify(sourceId), viewerSubject(viewer), groups), this.timeoutMs, "agent-notes catalog readBody");
    return found ? { title: found.title ?? "", content: found.content, visibility: found.visibility, ...(found.groupId !== undefined && { groupId: found.groupId }), ...(found.expiresAt !== undefined && { expiresAt: found.expiresAt }) } : null;
  }

  async listExpired(tenantId: string, q: { now: string; limit: number; cursor?: string }): Promise<{ items: { sourceId: string; visibility: NoteVisibility; expiresAt: string }[]; hasMore: boolean; cursor?: string }> {
    const page = await withTimeout(this.catalog.listExpired(tenantId, AGENT_NOTES_SOURCE, q), this.timeoutMs, "agent-notes catalog listExpired");
    return {
      items: page.items.map((i) => ({ sourceId: unqualify(i.sourceId), visibility: i.visibility, expiresAt: i.expiresAt })),
      hasMore: page.nextCursor !== undefined,
      ...(page.nextCursor !== undefined && { cursor: page.nextCursor }),
    };
  }

  async listGroupNotes(tenantId: string, q: { limit: number; cursor?: string }): Promise<{ items: { sourceId: string; groupId: string }[]; hasMore: boolean; cursor?: string }> {
    const page = await withTimeout(this.catalog.listGroupNotes(tenantId, AGENT_NOTES_SOURCE, q), this.timeoutMs, "agent-notes catalog listGroupNotes");
    return {
      items: page.items.map((i) => ({ sourceId: unqualify(i.sourceId), groupId: i.groupId })),
      hasMore: page.nextCursor !== undefined,
      ...(page.nextCursor !== undefined && { cursor: page.nextCursor }),
    };
  }

  async list(
    tenantId: string,
    q: { viewer: string | null; authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string },
  ): Promise<{ items: NoteCatalogItem[]; hasMore: boolean; cursor?: string }> {
    const groups = await this.groupsOf(tenantId, q.viewer);
    const binding = cursorBinding(q.viewer, q.authorUuid, q.order, groups);
    let inner: string | undefined;
    if (q.cursor !== undefined) {
      const dot = q.cursor.indexOf(".");
      if (dot < 0 || q.cursor.slice(0, dot) !== binding) throw new InvalidNoteCursorError();
      inner = q.cursor.slice(dot + 1);
    }
    try {
      const page = await withTimeout(
        this.catalog.list(tenantId, AGENT_NOTES_SOURCE, {
          viewer: viewerSubject(q.viewer),
          viewerGroups: groups,
          ...(q.authorUuid !== undefined && { authorPrefix: qualify(`${q.authorUuid}/`) }),
          order: q.order,
          limit: q.limit,
          ...(inner !== undefined && { cursor: inner }),
        }),
        this.timeoutMs,
        "agent-notes catalog list",
      );
      return {
        items: page.items.map((i) => ({ sourceId: unqualify(i.sourceId), title: i.title ?? "", updatedAt: i.updatedAt, visibility: i.visibility, ...(i.groupId !== undefined && { groupId: i.groupId }) })),
        hasMore: page.nextCursor !== undefined,
        ...(page.nextCursor !== undefined && { cursor: `${binding}.${page.nextCursor}` }),
      };
    } catch (error) {
      if (error instanceof MalformedDocumentCatalogCursorError) throw new InvalidNoteCursorError();
      throw error;
    }
  }
}
