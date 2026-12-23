// In-memory fakes at the three ports (rule 4: fakes only at ports).
import type { NoteCatalog, NoteInboxStatus, NotePusher, NoteSyncEvent } from "../domain/ports.js";

export const TENANT = "tenant-a";
export const ME = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";

export class FakeNotes implements NotePusher, NoteCatalog, NoteInboxStatus {
  /** sourceId -> note, per tenant: the "indexed" documents. */
  readonly docs = new Map<string, Map<string, { title: string; updatedAt: string }>>();
  readonly pushed: { tenantId: string; event: NoteSyncEvent }[] = [];
  pending = new Map<string, number>();
  pendingIds = new Set<string>();
  parked = new Map<string, string>();
  failPush = false;
  failCatalog = false;
  countCalls = 0;

  seed(tenantId: string, sourceId: string, title = "t", updatedAt = "2026-01-01T00:00:00Z"): void {
    const m = this.docs.get(tenantId) ?? new Map();
    m.set(sourceId, { title, updatedAt });
    this.docs.set(tenantId, m);
  }
  seedMany(tenantId: string, author: string, n: number): void {
    for (let i = 0; i < n; i++) this.seed(tenantId, `${author}/k${String(i).padStart(4, "0")}`, `t${i}`, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString());
  }

  async push(tenantId: string, event: NoteSyncEvent): Promise<void> {
    if (this.failPush) throw new Error("runtime down");
    this.pushed.push({ tenantId, event });
  }
  private guard(): void {
    if (this.failCatalog) throw new Error("catalog down");
  }
  async count(tenantId: string, authorUuid?: string): Promise<number> {
    this.guard();
    this.countCalls++;
    const ids = [...(this.docs.get(tenantId)?.keys() ?? [])];
    return authorUuid ? ids.filter((i) => i.startsWith(`${authorUuid}/`)).length : ids.length;
  }
  async exists(tenantId: string, sourceId: string): Promise<boolean> {
    this.guard();
    return this.docs.get(tenantId)?.has(sourceId) ?? false;
  }
  async find(tenantId: string, sourceId: string) {
    this.guard();
    return this.docs.get(tenantId)?.get(sourceId) ?? null;
  }
  async list(tenantId: string, q: { authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string }) {
    this.guard();
    let items = [...(this.docs.get(tenantId) ?? [])].map(([sourceId, d]) => ({ sourceId, ...d }));
    if (q.authorUuid) items = items.filter((i) => i.sourceId.startsWith(`${q.authorUuid}/`));
    items.sort((a, b) => (q.order === "newest" ? b.updatedAt.localeCompare(a.updatedAt) : a.updatedAt.localeCompare(b.updatedAt)));
    const start = q.cursor ? Number(q.cursor) : 0;
    const page = items.slice(start, start + q.limit);
    const hasMore = start + q.limit < items.length;
    return { items: page, hasMore, ...(hasMore && { cursor: String(start + q.limit) }) };
  }
  async pendingCount(tenantId: string, sourceIdPrefix?: string): Promise<number> {
    if (sourceIdPrefix !== undefined) return [...this.pendingIds].filter((id) => id.startsWith(sourceIdPrefix)).length;
    return this.pending.get(tenantId) ?? 0;
  }
  async statusOf(_tenantId: string, sourceId: string) {
    const reason = this.parked.get(sourceId);
    if (reason !== undefined) return { state: "parked" as const, reason };
    return { state: this.pendingIds.has(sourceId) ? ("pending" as const) : ("none" as const) };
  }
}
