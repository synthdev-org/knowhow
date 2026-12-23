/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Ports the use cases need from other modules (spec-agent-notes.md "Ports and DTOs"). Plain DTOs only (rule 10).
// Each remote call is handled like a remote call (rule 12): the use cases map failures to typed results.

export type NoteSyncEvent =
  | { type: "upsert"; sourceId: string; title: string; content: string; format: "markdown"; scopes: string[] }
  | { type: "delete"; sourceId: string };

/** Adapter over connectors-runtime `IngestSourcedPushEvent`. Idempotent and retry-safe. */
export interface NotePusher {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  push(tenantId: string, event: NoteSyncEvent): Promise<void>;
}

export interface NoteCatalogItem {
  sourceId: string;
  title: string;
  updatedAt: string;
}

/** Adapter over indexing's `DocumentCatalog` (count, point lookup, keyset page). */
export interface NoteCatalog {
  count(tenantId: string, authorUuid?: string): Promise<number>;
  exists(tenantId: string, sourceId: string): Promise<boolean>;
  /** Point read for `GetNote` (R24): title and update time of one indexed note, or null. */
  find(tenantId: string, sourceId: string): Promise<{ title: string; updatedAt: string } | null>;
  list(
    tenantId: string,
    q: { authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string },
  ): Promise<{ items: NoteCatalogItem[]; hasMore: boolean; cursor?: string }>;
}

/** Adapter over connectors-runtime `PushInboxStatus`. */
export interface NoteInboxStatus {
  /** Waiting rows for the tenant; with `sourceIdPrefix` (`<authorUuid>/`), only that author's (R19a). */
  pendingCount(tenantId: string, sourceIdPrefix?: string): Promise<number>;
  statusOf(tenantId: string, sourceId: string): Promise<{ state: "pending" | "parked" | "none"; reason?: string }>;
}

/** Thrown by a `NoteCatalog` for a cursor it did not mint; the use case maps it to a `422` on `cursor`. */
export class InvalidNoteCursorError extends Error {
  constructor() {
    super("invalid note cursor");
    this.name = "InvalidNoteCursorError";
  }
}
