// Shared in-memory fake for the agent-notes laws. Fakes only at the three ports (rule-testing rule 4):
//  - NotePusher: latest event per sourceId wins in a PENDING inbox (one row per sourceId, like the push inbox);
//  - NoteInboxStatus: pendingCount = pending rows, statusOf = pending|none;
//  - NoteCatalog: the INDEXED docs; `drain(id)` is the runtime applying a pending row (pending -> indexed/deleted).
// Single tenant (the use cases pass tenantId through; tenant isolation has its own laws). `updatedAt` is a counter
// so "oldest" is unambiguous.
import type { NoteCatalog, NoteInboxStatus, NotePusher, NoteSyncEvent } from "../../packages/agent-notes/src/domain/ports.ts";

export const TENANT = "tenant-a";
export const AUTHORS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];

export class NotesWorld implements NotePusher, NoteCatalog, NoteInboxStatus {
  readonly docs = new Map<string, { title: string; seq: number }>();
  readonly pending = new Map<string, NoteSyncEvent>();
  readonly pushedIds: string[] = [];
  seq = 0;

  async push(tenantId: string, event: NoteSyncEvent): Promise<void> {
    if (tenantId !== TENANT) throw new Error("wrong tenant");
    this.pushedIds.push(event.sourceId);
    this.pending.set(event.sourceId, event);
  }
  /** Runtime applies one pending row. Returns the applied event. */
  drain(id: string): NoteSyncEvent | undefined {
    const ev = this.pending.get(id);
    if (!ev) return undefined;
    this.pending.delete(id);
    if (ev.type === "delete") this.docs.delete(id);
    else this.docs.set(id, { title: ev.title, seq: ++this.seq });
    return ev;
  }
  /** What the store will hold once the inbox is empty: id -> title. */
  effective(): Map<string, string> {
    const m = new Map([...this.docs].map(([id, d]) => [id, d.title] as const));
    for (const [id, ev] of this.pending) {
      if (ev.type === "delete") m.delete(id);
      else m.set(id, ev.title);
    }
    return m;
  }

  async count(_t: string, authorUuid?: string): Promise<number> {
    return [...this.docs.keys()].filter((i) => !authorUuid || i.startsWith(`${authorUuid}/`)).length;
  }
  async exists(_t: string, id: string): Promise<boolean> {
    return this.docs.has(id);
  }
  async find(_t: string, id: string) {
    const d = this.docs.get(id);
    return d ? { title: d.title, updatedAt: String(d.seq).padStart(8, "0") } : null;
  }
  async list(_t: string, q: { authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string }) {
    let items = [...this.docs].map(([sourceId, d]) => ({ sourceId, title: d.title, updatedAt: String(d.seq).padStart(8, "0") }));
    if (q.authorUuid) items = items.filter((i) => i.sourceId.startsWith(`${q.authorUuid}/`));
    items.sort((a, b) => (q.order === "newest" ? b.updatedAt.localeCompare(a.updatedAt) : a.updatedAt.localeCompare(b.updatedAt)));
    const start = q.cursor ? Number(q.cursor) : 0;
    const hasMore = start + q.limit < items.length;
    return { items: items.slice(start, start + q.limit), hasMore, ...(hasMore && { cursor: String(start + q.limit) }) };
  }
  async pendingCount(_t?: string, sourceIdPrefix?: string): Promise<number> {
    return sourceIdPrefix === undefined ? this.pending.size : [...this.pending.keys()].filter((id) => id.startsWith(sourceIdPrefix)).length;
  }
  async statusOf(_t: string, id: string) {
    return { state: this.pending.has(id) ? ("pending" as const) : ("none" as const) };
  }
}
