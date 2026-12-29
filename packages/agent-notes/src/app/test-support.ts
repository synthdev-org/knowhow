// In-memory fakes at the three ports (rule 4: fakes only at ports).
import { InvalidNoteCursorError, type GroupDirectory, type GroupMembership, type NoteCatalog, type NoteInboxStatus, type NotePendingUpserts, type NotePusher, type NoteSyncEvent } from "../domain/ports.js";
import type { NoteVisibility } from "../domain/types.js";

export const TENANT = "tenant-a";
export const ME = "11111111-1111-4111-8111-111111111111";
export const OTHER = "22222222-2222-4222-8222-222222222222";

type Doc = { title: string; updatedAt: string; visibility: NoteVisibility; content?: string; expiresAt?: string; groupId?: string };

export class FakeNotes implements NotePusher, NoteCatalog, NoteInboxStatus, NotePendingUpserts {
  /** sourceId -> note, per tenant: the "indexed" documents. The owner is the `<authorUuid>/` prefix of the id. */
  readonly docs = new Map<string, Map<string, Doc>>();
  readonly pushed: { tenantId: string; event: NoteSyncEvent }[] = [];
  pending = new Map<string, number>();
  pendingIds = new Set<string>();
  parked = new Map<string, string>();
  pendingUpserts = new Set<string>();
  /** Entries of `pendingUpserts` that were pushed private (`<tenant>|<sourceId>`); the rest are org. */
  pendingPrivate = new Set<string>();
  dropCalls: { tenantId: string; authorUuid: string }[] = [];
  failDrop = false;
  failPush = false;
  failCatalog = false;
  countCalls = 0;

  /** The viewer's live groups, as the real catalog's `viewerGroups` would carry them (a set per member). */
  readonly memberGroups = new Map<string, string[]>();
  failListGroupNotes = false;

  seed(tenantId: string, sourceId: string, title = "t", updatedAt = "2026-01-01T00:00:00Z", visibility: NoteVisibility = "org", content?: string, expiresAt?: string, groupId?: string): void {
    const m = this.docs.get(tenantId) ?? new Map();
    m.set(sourceId, { title, updatedAt, visibility, ...(content !== undefined && { content }), ...(expiresAt !== undefined && { expiresAt }), ...(groupId !== undefined && { groupId }) });
    this.docs.set(tenantId, m);
  }
  seedMany(tenantId: string, author: string, n: number, visibility: NoteVisibility = "org"): void {
    for (let i = 0; i < n; i++) this.seed(tenantId, `${author}/k${String(i).padStart(4, "0")}`, `t${i}`, new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), visibility);
  }

  /** Pending upserts as `<tenant>|<sourceId>`; mirrors the inbox prefix delete. */
  async dropUpsertsForAuthor(tenantId: string, authorUuid: string, visibility?: NoteVisibility): Promise<number> {
    if (this.failDrop) throw new Error("runtime down");
    this.dropCalls.push({ tenantId, authorUuid });
    const prefix = `${tenantId}|${authorUuid}/`;
    const hit = [...this.pendingUpserts].filter((x) => x.startsWith(prefix) && (visibility === undefined || this.pendingPrivate.has(x) === (visibility === "private")));
    for (const x of hit) this.pendingUpserts.delete(x);
    return hit.length;
  }
  async push(tenantId: string, event: NoteSyncEvent): Promise<void> {
    if (this.failPush) throw new Error("runtime down");
    this.pushed.push({ tenantId, event });
  }
  private guard(): void {
    if (this.failCatalog) throw new Error("catalog down");
  }
  /** The visibility rule the real catalog applies in SQL: org rows, plus the viewer's own. A null viewer reads org only. */
  private visible(sourceId: string, d: Doc, viewer: string | null): boolean {
    if (d.visibility === "org" || (viewer !== null && sourceId.startsWith(`${viewer}/`))) return true;
    return d.visibility === "group" && viewer !== null && d.groupId !== undefined && (this.memberGroups.get(viewer) ?? []).includes(d.groupId);
  }
  async count(tenantId: string, authorUuid?: string): Promise<number> {
    this.guard();
    this.countCalls++;
    const ids = [...(this.docs.get(tenantId)?.keys() ?? [])];
    return authorUuid ? ids.filter((i) => i.startsWith(`${authorUuid}/`)).length : ids.length;
  }
  async countVisible(tenantId: string, viewer: string | null, authorUuid?: string): Promise<number> {
    this.guard();
    return [...(this.docs.get(tenantId) ?? [])].filter(([id, d]) => this.visible(id, d, viewer) && (!authorUuid || id.startsWith(`${authorUuid}/`))).length;
  }
  async exists(tenantId: string, sourceId: string, viewer: string | null): Promise<boolean> {
    this.guard();
    const d = this.docs.get(tenantId)?.get(sourceId);
    return d !== undefined && this.visible(sourceId, d, viewer);
  }
  async find(tenantId: string, sourceId: string, viewer: string | null) {
    this.guard();
    const d = this.docs.get(tenantId)?.get(sourceId);
    return d !== undefined && this.visible(sourceId, d, viewer) ? d : null;
  }
  async readBody(tenantId: string, sourceId: string, viewer: string | null) {
    this.guard();
    const d = this.docs.get(tenantId)?.get(sourceId);
    return d !== undefined && this.visible(sourceId, d, viewer) ? { title: d.title, content: d.content ?? "", visibility: d.visibility, ...(d.groupId !== undefined && { groupId: d.groupId }), ...(d.expiresAt !== undefined && { expiresAt: d.expiresAt }) } : null;
  }
  async list(tenantId: string, q: { viewer: string | null; authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string }) {
    this.guard();
    let items = [...(this.docs.get(tenantId) ?? [])].filter(([id, d]) => this.visible(id, d, q.viewer)).map(([sourceId, d]) => ({ sourceId, ...d }));
    if (q.authorUuid) items = items.filter((i) => i.sourceId.startsWith(`${q.authorUuid}/`));
    items.sort((a, b) => (q.order === "newest" ? b.updatedAt.localeCompare(a.updatedAt) : a.updatedAt.localeCompare(b.updatedAt)));
    // A cursor is bound to the viewer that minted it, like the real adapter's.
    const bind = Buffer.from(`${q.viewer ?? ""}|${q.authorUuid ?? ""}|${q.order}`).toString("base64url");
    if (q.cursor !== undefined && !q.cursor.endsWith(`.${bind}`)) throw new InvalidNoteCursorError();
    const start = q.cursor ? Number(q.cursor.slice(0, q.cursor.length - bind.length - 1)) : 0;
    const page = items.slice(start, start + q.limit);
    const hasMore = start + q.limit < items.length;
    return { items: page, hasMore, ...(hasMore && { cursor: `${start + q.limit}.${bind}` }) };
  }
  /** Expired = `expiresAt <= now`, id order, cursor = index; a note leaves the listing only when its delete is applied (the test does that). */
  async listExpired(tenantId: string, q: { now: string; limit: number; cursor?: string }) {
    this.guard();
    const all = [...(this.docs.get(tenantId) ?? [])]
      .filter(([, d]) => d.expiresAt !== undefined && d.expiresAt <= q.now)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([sourceId, d]) => ({ sourceId, visibility: d.visibility, expiresAt: d.expiresAt! }));
    const start = q.cursor ? Number(q.cursor) : 0;
    const hasMore = start + q.limit < all.length;
    return { items: all.slice(start, start + q.limit), hasMore, ...(hasMore && { cursor: String(start + q.limit) }) };
  }
  /** Every group row, `(groupId, sourceId)` order, cursor = index. */
  async listGroupNotes(tenantId: string, q: { limit: number; cursor?: string }) {
    this.guard();
    if (this.failListGroupNotes) throw new Error("catalog down");
    const all = [...(this.docs.get(tenantId) ?? [])]
      .filter(([, d]) => d.visibility === "group" && d.groupId !== undefined)
      .map(([sourceId, d]) => ({ sourceId, groupId: d.groupId! }))
      .sort((a, b) => a.groupId.localeCompare(b.groupId) || a.sourceId.localeCompare(b.sourceId));
    const start = q.cursor ? Number(q.cursor) : 0;
    const hasMore = start + q.limit < all.length;
    return { items: all.slice(start, start + q.limit), hasMore, ...(hasMore && { cursor: String(start + q.limit) }) };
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

/** In-memory groups at the two group ports: live groups per tenant (id to name) and each member's memberships. */
export class FakeGroups implements GroupMembership, GroupDirectory {
  readonly groups = new Map<string, Map<string, string>>();
  readonly members = new Map<string, Set<string>>();
  failLookup = false;
  lookups = 0;

  add(tenantId: string, groupId: string, name: string, memberIds: readonly string[] = []): void {
    const m = this.groups.get(tenantId) ?? new Map();
    m.set(groupId, name);
    this.groups.set(tenantId, m);
    for (const id of memberIds) this.join(tenantId, groupId, id);
  }
  join(tenantId: string, groupId: string, memberId: string): void {
    const k = `${tenantId}|${memberId}`;
    this.members.set(k, new Set([...(this.members.get(k) ?? []), groupId]));
  }
  leave(tenantId: string, groupId: string, memberId: string): void {
    this.members.get(`${tenantId}|${memberId}`)?.delete(groupId);
  }
  remove(tenantId: string, groupId: string): void {
    this.groups.get(tenantId)?.delete(groupId);
    for (const set of this.members.values()) set.delete(groupId);
  }
  async groupIdsFor(tenantId: string, memberUuid: string): Promise<readonly string[]> {
    return (await this.groupsOf(tenantId, memberUuid)).map((g) => g.id);
  }
  async groupsOf(tenantId: string, memberUuid: string): Promise<readonly { id: string; name: string }[]> {
    this.lookups++;
    if (this.failLookup) throw new Error("accounts down");
    const live = this.groups.get(tenantId) ?? new Map<string, string>();
    return [...(this.members.get(`${tenantId}|${memberUuid}`) ?? [])].filter((id) => live.has(id)).map((id) => ({ id, name: live.get(id)! }));
  }
  async isMember(tenantId: string, memberUuid: string, groupId: string): Promise<boolean> {
    return (await this.groupIdsFor(tenantId, memberUuid)).includes(groupId);
  }
  async existing(tenantId: string, ids: readonly string[]): Promise<ReadonlySet<string>> {
    if (this.failLookup) throw new Error("accounts down");
    const live = this.groups.get(tenantId) ?? new Map<string, string>();
    return new Set(ids.filter((i) => live.has(i)));
  }
}
