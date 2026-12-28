// Shared in-memory fake for the agent-notes laws. Fakes only at the three ports (rule-testing rule 4):
//  - NotePusher: latest event per sourceId wins in a PENDING inbox (one row per sourceId, like the push inbox);
//  - NoteInboxStatus: pendingCount = pending rows, statusOf = pending|none;
//  - NoteCatalog: the INDEXED docs; `drain(id)` is the runtime applying a pending row (pending -> indexed/deleted).
// Single tenant (the use cases pass tenantId through; tenant isolation has its own laws). `updatedAt` is a counter
// so "oldest" is unambiguous.
import { InvalidNoteCursorError, type NoteCatalog, type NoteInboxStatus, type NotePendingUpserts, type NotePusher, type NoteSyncEvent } from "../../packages/agent-notes/src/domain/ports.ts";
import { parseBelief } from "../../apps/server/src/agent-notes-runtime/compose-observations.ts";
import type { BeliefStore, BeliefWrite, CorpusNote, NoteCorpus, StoredBelief } from "../../packages/agent-notes/src/domain/ports.ts";
import type { NoteVisibility } from "../../packages/agent-notes/src/domain/types.ts";

export const TENANT = "tenant-a";
export const AUTHORS = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];

export class NotesWorld implements NotePusher, NoteCatalog, NoteInboxStatus, NotePendingUpserts {
  readonly docs = new Map<string, { title: string; seq: number; visibility: NoteVisibility; content: string; expiresAt?: string }>();
  readonly pending = new Map<string, NoteSyncEvent>();
  readonly pushedIds: string[] = [];
  seq = 0;

  async push(tenantId: string, event: NoteSyncEvent): Promise<void> {
    if (tenantId !== TENANT) throw new Error("wrong tenant");
    this.pushedIds.push(event.sourceId);
    this.pending.set(event.sourceId, event);
  }
  /** The inbox prefix delete for ForgetAllNotes: drops the author's not-yet-indexed upserts only. */
  async dropUpsertsForAuthor(tenantId: string, authorUuid: string, visibility?: NoteVisibility): Promise<number> {
    if (tenantId !== TENANT) throw new Error("wrong tenant");
    const hit = [...this.pending].filter(([id, ev]) => ev.type === "upsert" && id.startsWith(`${authorUuid}/`) && (visibility === undefined || ev.visibility === visibility)).map(([id]) => id);
    for (const id of hit) this.pending.delete(id);
    return hit.length;
  }
  /** Runtime applies one pending row. Returns the applied event. */
  drain(id: string): NoteSyncEvent | undefined {
    const ev = this.pending.get(id);
    if (!ev) return undefined;
    this.pending.delete(id);
    if (ev.type === "delete") this.docs.delete(id);
    else this.docs.set(id, { title: ev.title, seq: ++this.seq, visibility: ev.visibility, content: ev.content, ...(ev.expiresAt !== undefined ? { expiresAt: ev.expiresAt } : this.docs.get(id)?.expiresAt !== undefined && { expiresAt: this.docs.get(id)!.expiresAt }) });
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

  private visible(id: string, d: { visibility: NoteVisibility }, viewer: string | null): boolean {
    return d.visibility === "org" || (viewer !== null && id.startsWith(`${viewer}/`));
  }
  /** Writer-side: every note, private included. */
  async count(_t: string, authorUuid?: string): Promise<number> {
    return [...this.docs.keys()].filter((i) => !authorUuid || i.startsWith(`${authorUuid}/`)).length;
  }
  async countVisible(_t: string, viewer: string | null, authorUuid?: string): Promise<number> {
    return [...this.docs].filter(([i, d]) => this.visible(i, d, viewer) && (!authorUuid || i.startsWith(`${authorUuid}/`))).length;
  }
  async exists(_t: string, id: string, viewer: string | null): Promise<boolean> {
    const d = this.docs.get(id);
    return d !== undefined && this.visible(id, d, viewer);
  }
  async find(_t: string, id: string, viewer: string | null) {
    const d = this.docs.get(id);
    return d && this.visible(id, d, viewer) ? { title: d.title, updatedAt: String(d.seq).padStart(8, "0"), visibility: d.visibility } : null;
  }
  async readBody(_t: string, id: string, viewer: string | null) {
    const d = this.docs.get(id);
    return d && this.visible(id, d, viewer) ? { title: d.title, content: d.content, visibility: d.visibility, ...(d.expiresAt !== undefined && { expiresAt: d.expiresAt }) } : null;
  }
  async list(_t: string, q: { viewer: string | null; authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string }) {
    let items = [...this.docs]
      .filter(([id, d]) => this.visible(id, d, q.viewer))
      .map(([sourceId, d]) => ({ sourceId, title: d.title, updatedAt: String(d.seq).padStart(8, "0"), visibility: d.visibility }));
    if (q.authorUuid) items = items.filter((i) => i.sourceId.startsWith(`${q.authorUuid}/`));
    items.sort((a, b) => (q.order === "newest" ? b.updatedAt.localeCompare(a.updatedAt) : a.updatedAt.localeCompare(b.updatedAt)));
    // A cursor is bound to the viewer that minted it.
    const bind = Buffer.from(`${q.viewer ?? ""}|${q.authorUuid ?? ""}|${q.order}`).toString("base64url");
    if (q.cursor !== undefined && !q.cursor.endsWith(`.${bind}`)) throw new InvalidNoteCursorError();
    const start = q.cursor ? Number(q.cursor.slice(0, q.cursor.length - bind.length - 1)) : 0;
    const hasMore = start + q.limit < items.length;
    return { items: items.slice(start, start + q.limit), hasMore, ...(hasMore && { cursor: `${start + q.limit}.${bind}` }) };
  }
  /** Writer-side (every author, private included): notes whose expiresAt <= now, (expiresAt, id) order, index cursor. Notes without an expiry never appear. */
  async listExpired(_t: string, q: { now: string; limit: number; cursor?: string }) {
    const all = [...this.docs].filter(([, d]) => d.expiresAt !== undefined && d.expiresAt <= q.now).map(([sourceId, d]) => ({ sourceId, visibility: d.visibility, expiresAt: d.expiresAt! }))
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.sourceId.localeCompare(b.sourceId));
    const start = q.cursor ? Number(q.cursor) : 0;
    const hasMore = start + q.limit < all.length;
    return { items: all.slice(start, start + q.limit), hasMore, ...(hasMore && { cursor: String(start + q.limit) }) };
  }
  async pendingCount(_t?: string, sourceIdPrefix?: string): Promise<number> {
    return sourceIdPrefix === undefined ? this.pending.size : [...this.pending.keys()].filter((id) => id.startsWith(sourceIdPrefix)).length;
  }
  async statusOf(_t: string, id: string) {
    return { state: this.pending.has(id) ? ("pending" as const) : ("none" as const) };
  }
}

/** Observations job fakes over a NotesWorld. The job's note port has no write method: it can read the notes source, never change it. */
export class CorpusWorld implements NoteCorpus {
  constructor(private readonly notes: NotesWorld) {}
  /** Writer side: every note of the tenant, private included, in id order; `updatedAt` is the world's sequence number. */
  async list(_t: string, q: { limit: number; cursor?: string }) {
    const all: CorpusNote[] = [...this.notes.docs].sort(([a], [b]) => a.localeCompare(b)).map(([sourceId, d]) => ({ sourceId, title: d.title, visibility: d.visibility, updatedAt: String(d.seq).padStart(8, "0"), content: d.content, ...(d.expiresAt !== undefined && { expiresAt: d.expiresAt }) }));
    const start = q.cursor ? Number(q.cursor) : 0;
    const hasMore = start + q.limit < all.length;
    return { items: all.slice(start, start + q.limit), hasMore, ...(hasMore && { cursor: String(start + q.limit) }) };
  }
}

/** In-memory `agent-beliefs` store: the belief documents live apart from the notes, parsed back through the real header parser. */
export class BeliefStoreWorld implements BeliefStore {
  readonly beliefs = new Map<string, { visibility: NoteVisibility; title: string; content: string; ownerUuid?: string }>();
  upserts = 0;
  deletes = 0;
  async list(): Promise<StoredBelief[]> {
    return [...this.beliefs].map(([id, b]) => parseBelief(id, b.visibility, b.content));
  }
  async upsert(_t: string, b: BeliefWrite): Promise<void> {
    this.upserts++;
    this.beliefs.set(b.sourceId, { visibility: b.visibility, title: b.title, content: b.content, ...(b.ownerUuid !== undefined && { ownerUuid: b.ownerUuid }) });
  }
  async delete(_t: string, sourceId: string): Promise<void> {
    this.deletes++;
    this.beliefs.delete(sourceId);
  }
  /** What a viewer may read: org beliefs, plus private ones they own. A null viewer reads org only. */
  readableBy(viewer: string | null): string[] {
    return [...this.beliefs].filter(([, b]) => b.visibility === "org" || (viewer !== null && b.ownerUuid === viewer)).map(([id]) => id);
  }
}
