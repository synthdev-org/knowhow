// World for laws/memory-viewer-isolation.test.ts (spec-shared-memory.md R5/R8, findings 1 and 10; plan-agent-memory.md Phase 1
// named deliverable). Real PgDocumentStore / PgIndexQuery / PgDocumentCatalog / PgHitSourceLookup over a dedicated test
// database; fakes only at Embedder, QueryRewriter, Reranker, TenantResolver. Two members (A, B) write notes, each `private`
// or `org`; every read surface is then probed as A, B, no viewer (wiki/export shape: key absent) and an unresolvable
// viewer (`null`). The probes are keyed by the read-surface registries, and `liveness()` fails if a registry entry (or an
// MCP tool, notes route or wiki inventory list found by source scan) has no probe that actually ran.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DOCUMENT_CATALOG_SURFACE,
  HIT_SOURCE_LOOKUP_SURFACE,
  INDEX_QUERY_SURFACE,
  PgDocumentCatalog,
  PgDocumentStore,
  PgHitSourceLookup,
  PgIndexQuery,
  PgSourceCoverageReader,
  type TenantPoolMap,
} from "@knowhow/indexing";
import {
  GetRef,
  GetRelated,
  ListCommunities,
  ListDocuments,
  ListEntities,
  ListLinks,
  ListSummaries,
  NOT_FOUND,
  QueryPlanner,
  RankingPolicy,
  Reflect,
  Search,
  SynthesizeAnswer,
  type QueryContext,
} from "@knowhow/search";

import { DeleteDocument } from "../../packages/indexing/src/app/delete-document.ts";
import { ExpireStaleNotes } from "../../packages/agent-notes/src/app/expire-stale-notes.ts";
import { ForgetAllNotes } from "../../packages/agent-notes/src/app/forget-all-notes.ts";
import { handleMyMemoriesTool } from "../../packages/mcp-server/src/app/memory-tools.ts";
import { handleSourcesTool } from "../../packages/mcp-server/src/app/sources-tool.ts";
import { createSourceCatalog } from "../../apps/server/src/sources-runtime/source-catalog.ts";
import { PgNoteCorpusReader } from "../../packages/indexing/src/adapters/postgres/pg-note-corpus-reader.ts";
import type { GroupMembership } from "../../packages/agent-notes/src/domain/ports.ts";
import { ReconcileGroupNotes } from "../../packages/agent-notes/src/app/reconcile-group-notes.ts";
import { IndexingNoteCatalog } from "../../packages/agent-notes/src/adapters/indexing/indexing-note-catalog.ts";
import { ensureIndexingVisibilitySchema } from "../db/db-support.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const VECTOR = Array.from({ length: 384 }, (_, i) => (i + 1) / 1000);
const VECTOR_SQL = `[${VECTOR.join(",")}]`;
const ASOF = "2026-06-01T00:00:00Z";
const SOURCE = "agent-notes";
const BELIEF = "agent-beliefs"; // Phase 5: derived belief documents live in their own source, same visibility column
const WORD = "memleak"; // in every document: the lexical arm matches all of them
const NOBODY = randomUUID(); // a well-formed id no document carries

export type Member = "A" | "B" | "C" | "D" | "E";
export type Who = Member | "none" | "unresolvable";
export const WHOS: Who[] = ["A", "B", "C", "D", "E", "none", "unresolvable"];
export type GroupKey = "X" | "Y";

/** Probe names per registry. The law's liveness guard compares these to the registries (read-surfaces.ts) and to a source scan. */
export const PROBES = {
  indexQuery: ["searchCandidates", "getDetail", "getAggregateDetail", "resolveEntity", "neighbors", "relatedEntitiesFor", "listDocuments", "listEntities", "listSummaries", "listCommunities", "listLinks"],
  catalog: ["count", "exists", "find", "findContent", "list", "listExpired"],
  hitSource: ["lookup"],
  mcpTools: ["knowhow_search", "knowhow_fetch", "knowhow_related", "knowhow_my_memories", "knowhow_reflect", "knowhow_sources"],
  notesRoutes: ["list", "note"],
  wikiLists: ["listDocuments", "listEntities", "listSummaries", "listCommunities", "listLinks"],
} as const;

/** Names the registries/source scan demand a probe for (class W is writer-side and has no member-facing probe). */
export function requiredProbes(): Array<{ registry: keyof typeof PROBES; name: string }> {
  const fromSurface = (registry: keyof typeof PROBES, surface: Record<string, string>) =>
    Object.entries(surface).filter(([, cls]) => cls !== "W").map(([name]) => ({ registry, name }));
  const read = (file: string) => readFileSync(path.join(ROOT, file), "utf-8");
  // knowhow_remember / knowhow_share / knowhow_forget are writers (class W): they take the principal's own namespace and read
  // nothing back, so no member-facing read probe exists for them; laws/mcp-tool-allowlist.test.ts pins their shape.
  const writers = new Set(["knowhow_remember", "knowhow_share", "knowhow_forget"]);
  const tools = [...read("packages/mcp-server/src/adapters/http/tool-registrations.ts").matchAll(/registerTool\(\s*"(knowhow_\w+)"/g)].map((m) => m[1]!).filter((n) => !writers.has(n));
  const routeType = /type Route =([\s\S]*?);\n/.exec(read("packages/agent-notes/src/adapters/http/notes-server.ts"))?.[1] ?? "";
  const routes = [...routeType.matchAll(/kind: "(\w+)"/g)].map((m) => m[1]!).filter((k) => k !== "health" && k !== "unknown" && k !== "forget_all") // forget_all is a writer: it is exercised by laws/agent-notes-expiry-forget-retrieval.test.ts;
  return [
    ...fromSurface("indexQuery", INDEX_QUERY_SURFACE),
    ...fromSurface("catalog", DOCUMENT_CATALOG_SURFACE),
    ...fromSurface("hitSource", HIT_SOURCE_LOOKUP_SURFACE),
    ...tools.map((name) => ({ registry: "mcpTools" as const, name })),
    ...routes.map((name) => ({ registry: "notesRoutes" as const, name })),
    ...Object.keys(INDEX_QUERY_SURFACE).filter((k) => k.startsWith("list")).map((name) => ({ registry: "wikiLists" as const, name })),
  ];
}

interface Doc {
  owner: "A" | "B";
  visibility: "private" | "org" | "group";
  /** Set for a group document: which of the world's two groups it targets. */
  groupKey?: GroupKey;
  /** A group belief has no owner (plan-memory-groups.md D6): the owner arm of the predicate must not apply to it. */
  ownerless?: boolean;
  docId: string;
  sourceId: string; // as written: agent-notes:<uuid>/<key>
  expiresAt: string;
  chunks: string[];
  props: string[];
}

export interface WorldOptions {
  /** NEGATIVE CONTROL ONLY: also run a deliberately unfiltered chunk read as the viewer, so the law must flag it. */
  unfilteredProbe?: boolean;
}

export class MemoryViewerWorld {
  readonly tenant = randomUUID();
  readonly member: Record<Member, string> = { A: randomUUID(), B: randomUUID(), C: randomUUID(), D: randomUUID(), E: randomUUID() };
  /** The two groups and the LIVE membership model: A in X, B in Y, C in X, D in both, E in none (plan "Law test extension plan" 1). */
  readonly gid: Record<GroupKey, string> = { X: randomUUID(), Y: randomUUID() };
  readonly mem: Record<Member, Set<GroupKey>> = { A: new Set(["X"]), B: new Set(["Y"]), C: new Set(["X"]), D: new Set(["X", "Y"]), E: new Set() };
  private deletedGroups = new Set<GroupKey>();
  readonly problems: string[] = [];
  readonly ran = new Map<string, number>();
  private docs: Doc[] = [];
  /** Phase 5: belief documents (source `agent-beliefs`); an org belief has no owner, a private one is owned by its owner. They never join `docs`, so the notes-source probes still count exactly the notes. */
  private beliefs: Doc[] = [];
  /** HL4: ids of notes in ANOTHER tenant written under the SAME member ids; no viewer may ever see them. */
  private foreign: string[] = [];
  private foreignDocs: string[] = [];
  /** Phase 3: notes deleted through the real use cases + a drain. Every surface must now answer for them exactly like an unknown id. */
  private gone: Doc[] = [];
  /** The fake inbox for the delete events the use cases queue (unqualified `<author>/<key>`); `drain` applies them with the real DeleteDocument. */
  private queue = new Set<string>();
  private del!: DeleteDocument;
  /** Liveness: notes deleted per path, and no-op (unconfirmed / replayed) calls that were checked. */
  readonly deleted = { expire: 0, forgetAll: 0, removal: 0, noops: 0, groupNotes: 0 };
  private summaries = { clean: "", tainted: "" };
  private entities: string[] = [];
  private n = 0;
  private pool: any;
  private docStore!: PgDocumentStore;
  private indexQuery!: PgIndexQuery;
  private searchDense!: Search;
  private searchHybrid!: Search;
  private getRef!: GetRef;
  private getRelated!: GetRelated;
  private lists!: { listDocuments: ListDocuments; listEntities: ListEntities; listSummaries: ListSummaries; listCommunities: ListCommunities; listLinks: ListLinks };
  private catalog!: PgDocumentCatalog;
  private corpus!: PgNoteCorpusReader;
  private notes!: IndexingNoteCatalog;
  private hits!: PgHitSourceLookup;
  private coverage!: PgSourceCoverageReader;

  constructor(private readonly opts: WorldOptions = {}) {}

  get ingested(): number {
    return this.docs.length;
  }

  async setup(pool: any): Promise<void> {
    this.pool = pool;
    await ensureIndexingVisibilitySchema(pool);
    const pools = { default: pool } as unknown as TenantPoolMap;
    const tenantResolver = { resolve: async () => ({ ok: true as const, dbTarget: null }) } as any;
    const graph = { upsertEntities: async () => { throw new Error("never reached by reads"); }, detectCommunities: async () => { throw new Error("never reached by reads"); }, traverse: async () => { throw new Error("AGE is outside this law"); } } as any;
    this.docStore = new PgDocumentStore(pools, tenantResolver);
    this.coverage = new PgSourceCoverageReader(pools, tenantResolver);
    this.indexQuery = new PgIndexQuery(pools, tenantResolver, graph);
    const hybrid = new PgIndexQuery(pools, tenantResolver, graph, true, { hybridRetrieval: true });
    const searchOf = (indexQuery: PgIndexQuery, hybridRetrieval: boolean) =>
      new Search({
        embedder: { embed: async () => VECTOR, dimensions: 384, model: "fake" },
        queryRewriter: { hypotheticalAnswer: async () => ({ answer: "unused" }) },
        indexQuery,
        queryPlanner: new QueryPlanner({ classify: () => ({ isSymbolLike: true, isQuestionShaped: false }) }),
        rankingPolicy: new RankingPolicy(),
        reranker: { model: "fake", scorePairs: async (_q: string, t: string[]) => t.map(() => 0) },
        rerankEnabled: false,
        hybridRetrieval,
      } as any);
    this.searchDense = searchOf(this.indexQuery, false);
    this.searchHybrid = searchOf(hybrid, true);
    this.getRef = new GetRef({ indexQuery: this.indexQuery });
    this.getRelated = new GetRelated({ indexQuery: this.indexQuery });
    this.lists = {
      listDocuments: new ListDocuments({ indexQuery: this.indexQuery }),
      listEntities: new ListEntities({ indexQuery: this.indexQuery }),
      listSummaries: new ListSummaries({ indexQuery: this.indexQuery }),
      listCommunities: new ListCommunities({ indexQuery: this.indexQuery }),
      listLinks: new ListLinks({ indexQuery: this.indexQuery }),
    };
    this.catalog = new PgDocumentCatalog(pools, tenantResolver);
    this.corpus = new PgNoteCorpusReader(pools, tenantResolver);
    this.notes = new IndexingNoteCatalog(this.catalog, this.membership());
    this.hits = new PgHitSourceLookup(pools, tenantResolver);
    this.del = new DeleteDocument({ tenantResolver, documentStore: this.docStore });
    // Entities are org-derived (private notes never create any); every chunk gets a `mentions` edge so a missing viewer
    // predicate in relatedEntitiesFor would show as an edge on a hidden chunk.
    for (const name of ["ent-one", "ent-two"]) {
      const { rows } = await pool.query("INSERT INTO entities (tenant_id, type, name, metadata) VALUES ($1, 'concept', $2, '{}'::jsonb) RETURNING id", [this.tenant, name]);
      this.entities.push(rows[0].id);
    }
    const link = await pool.query("INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel, weight) VALUES ($1, 'entity', $2, 'entity', $3, 'relates_to', 1) RETURNING id", [this.tenant, this.entities[0], this.entities[1]]);
    await pool.query("INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at) VALUES ($1, 'link', $2, 'public', '2026-01-01T00:00:00Z')", [this.tenant, link.rows[0].id]);
  }

  // ---- model -------------------------------------------------------------------------------------------------------
  private subject(who: Who): string | null | undefined {
    return who === "none" ? undefined : who === "unresolvable" ? null : `user:${this.member[who]}`;
  }
  /** The viewer's LIVE group ids: what the production lookup returns right now (a deleted group or a removed member is already gone). */
  groupsFor(who: Who): string[] {
    if (who === "none" || who === "unresolvable") return [];
    return [...this.mem[who]].filter((k) => !this.deletedGroups.has(k)).map((k) => this.gid[k]);
  }
  private readable(who: Who, d: Doc): boolean {
    if (d.visibility === "org") return true;
    if (d.visibility === "group") return (!d.ownerless && d.owner === who) || (d.groupKey !== undefined && this.groupsFor(who).includes(this.gid[d.groupKey]));
    return d.owner === who;
  }
  /** The oracle's count of the notes `who` may read (used by the deterministic truth-table law to pin the model itself). */
  readableNotes(who: Who): number {
    return this.docs.filter((d) => this.readable(who, d)).length;
  }
  readableBeliefs(who: Who): number {
    return this.beliefs.filter((d) => this.readable(who, d)).length;
  }
  private membership(): GroupMembership {
    const self = this;
    const memberOf = (m: string): Member | undefined => (Object.keys(self.member) as Member[]).find((k) => self.member[k] === m);
    return {
      groupIdsFor: async (_t, m) => { const w = memberOf(m); return w ? self.groupsFor(w) : []; },
      isMember: async (_t, m, g) => { const w = memberOf(m); return w ? self.groupsFor(w).includes(g) : false; },
    };
  }
  private ctx(who: Who): QueryContext {
    const viewer = this.subject(who);
    return { tenantId: this.tenant, scopes: ["global"], asOf: ASOF, accessLevel: "confidential", includeSuperseded: true, includeExpired: true, ...(viewer !== undefined && { viewer }), viewerGroups: viewer ? this.groupsFor(who) : [] };
  }
  /** Every id (document, chunk, proposition) of notes `who` must not see. */
  private hidden(who: Who): Set<string> {
    return new Set([...this.docs.filter((d) => !this.readable(who, d)).flatMap((d) => [d.docId, ...d.chunks, ...d.props]), ...this.beliefs.filter((d) => !this.readable(who, d)).flatMap((d) => [d.docId, ...d.chunks, ...d.props]), ...this.gone.flatMap((d) => [d.docId, ...d.chunks, ...d.props]), ...this.foreign]);
  }
  private visibleChunks(who: Who): string[] {
    return this.docs.filter((d) => this.readable(who, d)).flatMap((d) => d.chunks);
  }
  private hit(name: string) {
    this.ran.set(name, (this.ran.get(name) ?? 0) + 1);
  }
  private noLeak(label: string, who: Who, ids: Iterable<string>) {
    const hidden = this.hidden(who);
    for (const id of ids) if (hidden.has(id)) this.problems.push(`${label} as ${who} returned ${id}, which belongs to a note ${who} cannot read`);
  }
  private async safely<T>(label: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (e) {
      this.problems.push(`${label} threw ${String(e)}`);
      return undefined;
    }
  }

  // ---- writes ------------------------------------------------------------------------------------------------------
  async ingest(owner: "A" | "B", visibility: "private" | "org" | "group", chunks: number, props: boolean, expiresAt = "2099-01-01T00:00:00Z", source: typeof SOURCE | typeof BELIEF = SOURCE, group?: GroupKey): Promise<void> {
    // A belief id is `agent-beliefs:org/<hash>` (org) or `agent-beliefs:<ownerUuid>/<hash>` (private), as IndexedBeliefStore writes it.
    const belief = source === BELIEF;
    const ownerless = belief && visibility !== "private";
    const sourceId = `${source}:${belief && visibility === "org" ? "org" : belief && visibility === "group" ? `group:${this.gid[group!]}` : this.member[owner]}/${belief ? "belief" : "note"}-${this.n++}`;
    const fc = { scopes: ["global"], scopeSource: "inherited" as const, assertedAt: "2026-01-01T00:00:00Z", trustTier: 2 as const, sensitivity: "public" as const, epistemicStatus: "stated" as const, components: [] };
    const writes = Array.from({ length: chunks }, (_, i) => ({
      id: randomUUID(),
      content: `${WORD} ${owner} ${visibility} ${sourceId} chunk ${i}`,
      chunkIndex: i,
      tokenCount: 5,
      metadata: {},
      embedding: VECTOR,
      embeddingModel: "fake",
      factContext: fc,
      propositions: props ? [{ id: randomUUID(), content: `${WORD} fact ${sourceId} ${i}`, embedding: VECTOR, embeddingModel: "fake", factContext: fc }] : [],
    }));
    await this.docStore.writeDocument(this.tenant, {
      source,
      sourceID: sourceId,
      sourceUrl: null,
      title: `note ${sourceId}`,
      content: writes.map((c) => c.content).join("\n"),
      metadata: { format: "markdown" },
      visibility,
      ownerSubject: ownerless ? null : `user:${this.member[owner]}`,
      ...(visibility === "group" && { groupId: this.gid[group!] }),
      expiresAt,
      chunks: writes,
    });
    const { rows } = await this.pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source = $2 AND source_id = $3", [this.tenant, source, sourceId]);
    const doc: Doc = { owner, visibility, ...(group && { groupKey: group }), ...(ownerless && { ownerless }), docId: rows[0].id, sourceId, expiresAt, chunks: writes.map((c) => c.id), props: writes.flatMap((c) => c.propositions.map((p) => p.id)) };
    (belief ? this.beliefs : this.docs).push(doc);
    for (const c of doc.chunks) {
      const link = await this.pool.query("INSERT INTO links (tenant_id, from_type, from_id, to_type, to_id, rel, weight) VALUES ($1, 'chunk', $2, 'entity', $3, 'mentions', 1) RETURNING id", [this.tenant, c, this.entities[0]]);
      await this.pool.query("INSERT INTO fact_context (tenant_id, subject_type, subject_id, sensitivity, asserted_at) VALUES ($1, 'link', $2, 'public', '2026-01-01T00:00:00Z')", [this.tenant, link.rows[0].id]);
    }
  }

  /** Phase 5: a belief document (an org belief is ownerless). Probed by every read surface exactly like a note. */
  async ingestBelief(owner: "A" | "B", visibility: "private" | "org" | "group", chunks: number, props: boolean, group?: GroupKey): Promise<void> {
    await this.ingest(owner, visibility, chunks, props, "2099-01-01T00:00:00Z", BELIEF, group);
  }
  get beliefCount(): number {
    return this.beliefs.length;
  }

  /** A group note by `owner` into one of the groups it is currently in (G2 writes are tests and the notes listener only). */
  async ingestGroup(owner: "A" | "B", group: GroupKey, chunks: number, props: boolean, expiresAt = "2099-01-01T00:00:00Z"): Promise<boolean> {
    if (!this.mem[owner].has(group) || this.deletedGroups.has(group)) return false;
    await this.ingest(owner, "group", chunks, props, expiresAt, SOURCE, group);
    return true;
  }

  /**
   * Membership change. REVOCATION MUST BE IMMEDIATE: the very next read by the affected viewer sees none of the group's notes (the
   * lookup is per request, nothing cached), and a cursor minted under the old set is refused (filter_hash binds the set).
   */
  async setMember(who: Member, group: GroupKey, on: boolean): Promise<void> {
    if (this.deletedGroups.has(group)) return;
    const before = this.groupsFor(who).slice().sort().join();
    const mint = (await this.safely("cursor mint", () => this.searchDense.execute(WORD, this.ctx(who), { limit: 1 })))?.nextCursor;
    const noteCursor = (await this.safely("notes cursor mint", () => this.notes.list(this.tenant, { viewer: this.member[who], order: "newest", limit: 1 })))?.cursor;
    if (on) this.mem[who].add(group); else this.mem[who].delete(group);
    const changed = before !== this.groupsFor(who).slice().sort().join();
    this.hit("membershipChange");
    if (changed && mint !== undefined) {
      try {
        await this.searchDense.execute(WORD, this.ctx(who), { limit: 1, cursor: mint });
        this.problems.push(`a search cursor minted before ${who}'s group set changed was still accepted`);
      } catch (e) {
        if ((e as { name?: string }).name !== "InvalidCursorError") this.problems.push(`a stale-set cursor failed with ${String(e)} instead of InvalidCursorError`);
      }
    }
    if (changed && noteCursor !== undefined) {
      try {
        await this.notes.list(this.tenant, { viewer: this.member[who], order: "newest", limit: 1, cursor: noteCursor });
        this.problems.push(`a notes cursor minted before ${who}'s group set changed was still accepted`);
      } catch (e) {
        if ((e as { name?: string }).name !== "InvalidNoteCursorError") this.problems.push(`a stale-set notes cursor failed with ${String(e)}`);
      }
    }
  }

  /** Group delete: from this instant no live set contains the group, so its notes are readable by their author alone (before any reconcile). */
  deleteGroup(group: GroupKey): void {
    this.deletedGroups.add(group);
  }

  /**
   * G3: the REAL ReconcileGroupNotes (real PgDocumentCatalog.listGroupNotes + readBody, a pusher that applies the private upsert the way the drain
   * would) reverts every note of a deleted group to `private`, never to org, and touches nothing else. The model is updated independently and the
   * database is compared with it, so the job and the oracle cannot share one mistake. Derived group beliefs are deleted (the beliefs job's work).
   */
  async revertGroup(group: GroupKey): Promise<void> {
    if (!this.deletedGroups.has(group)) return;
    const self = this;
    const applied: string[] = [];
    const reconcile = new ReconcileGroupNotes({
      pusher: {
        push: async (t: string, e: any) => {
          if (t !== self.tenant || e.type !== "upsert" || e.visibility !== "private") throw new Error(`reconcile pushed ${JSON.stringify({ t, type: e.type, visibility: e.visibility })}`);
          applied.push(e.sourceId);
          await self.pool.query("UPDATE documents SET visibility = 'private', group_id = NULL, owner_subject = $4 WHERE tenant_id = $1 AND source = $2 AND source_id = $3", [t, SOURCE, `${SOURCE}:${e.sourceId}`, e.ownerSubject]);
        },
      },
      catalog: this.notes,
      inbox: { pendingCount: async () => 0, statusOf: async () => ({ state: "none" as const }) },
      groups: { existing: async (_t: string, ids: readonly string[]) => new Set(ids.filter((id) => (Object.keys(self.gid) as GroupKey[]).some((k) => self.gid[k] === id && !self.deletedGroups.has(k)))) },
    } as never);
    const want = this.docs.filter((d) => d.visibility === "group" && d.groupKey !== undefined && this.deletedGroups.has(d.groupKey));
    const r = await reconcile.execute({ tenantId: this.tenant, batch: 10_000 });
    this.hit("reconcileRun");
    if (r.outcome !== "ok" || r.reverted !== want.length || r.failed !== 0) this.problems.push(`reconcile reported ${JSON.stringify(r)} for ${want.length} orphaned notes`);
    if ([...applied].sort().join() !== want.map((d) => d.sourceId.slice(SOURCE.length + 1)).sort().join()) this.problems.push("reconcile reverted a different set of notes than the deleted groups own");
    for (const d of want) {
      d.visibility = "private";
      delete d.groupKey;
    }
    const left = await this.pool.query("SELECT count(*)::int AS n FROM documents WHERE tenant_id = $1 AND source = $2 AND visibility = 'group' AND group_id = $3", [this.tenant, SOURCE, this.gid[group]]);
    if (left.rows[0].n !== 0) this.problems.push(`${left.rows[0].n} notes of deleted group ${group} are still group after reconcile`);
    const widened = await this.pool.query("SELECT count(*)::int AS n FROM documents WHERE tenant_id = $1 AND source = $2 AND visibility = 'org' AND source_id = ANY($3)", [this.tenant, SOURCE, applied.map((i) => `${SOURCE}:${i}`)]);
    if (widened.rows[0].n !== 0) this.problems.push("reconcile widened an orphaned note to org");
    const dead = this.beliefs.filter((d) => d.visibility === "group" && d.groupKey === group);
    for (const d of dead) await this.pool.query("DELETE FROM documents WHERE id = $1", [d.docId]);
    this.beliefs = this.beliefs.filter((d) => !dead.includes(d));
    this.gone.push(...dead);
  }

  /** HL4: a note of a second tenant whose owner id COLLIDES with member A/B's; it must be invisible to everyone here. */
  async ingestForeign(owner: "A" | "B", visibility: "private" | "org" | "group", group?: GroupKey): Promise<void> {
    const otherTenant = randomUUID();
    const chunkId = randomUUID();
    const fc = { scopes: ["global"], scopeSource: "inherited" as const, assertedAt: "2026-01-01T00:00:00Z", trustTier: 2 as const, sensitivity: "public" as const, epistemicStatus: "stated" as const, components: [] };
    const sourceId = `${SOURCE}:${this.member[owner]}/foreign-${this.n++}`;
    await this.docStore.writeDocument(otherTenant, {
      source: SOURCE,
      sourceID: sourceId,
      sourceUrl: null,
      title: `foreign ${sourceId}`,
      content: `${WORD} foreign ${visibility}`,
      metadata: { format: "markdown" },
      visibility,
      ownerSubject: `user:${this.member[owner]}`,
      // Review finding (a): a group note of ANOTHER tenant carrying THIS tenant's group id (a colliding or guessed id); no viewer here may read it.
      ...(visibility === "group" && { groupId: this.gid[group ?? "X"] }),
      expiresAt: "2099-01-01T00:00:00Z",
      chunks: [{ id: chunkId, content: `${WORD} foreign ${visibility}`, chunkIndex: 0, tokenCount: 3, metadata: {}, embedding: VECTOR, embeddingModel: "fake", factContext: fc, propositions: [] }],
    });
    const { rows } = await this.pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source_id = $2", [otherTenant, sourceId]);
    this.foreign.push(rows[0].id, chunkId);
    this.foreignDocs.push(rows[0].id);
  }

  /**
   * LL5: flip an existing note between private and org on `documents` ONLY (no chunk, proposition or embedding rewrite), as
   * share/unshare do. Every arm must obey the new visibility on the next read because the filter joins documents. The
   * derived summaries are rebuilt afterwards over the current org notes (RAPTOR excludes private notes); the stale-derivative
   * question is HL5, not this probe.
   */
  async flip(index: number): Promise<void> {
    const flippable = this.docs.filter((d) => d.visibility !== "group");
    const doc = flippable[index % Math.max(flippable.length, 1)];
    if (!doc) return;
    doc.visibility = doc.visibility === "org" ? "private" : "org";
    await this.pool.query("UPDATE documents SET visibility = $2 WHERE id = $1", [doc.docId, doc.visibility]);
    await this.pool.query("DELETE FROM embeddings WHERE tenant_id = $1 AND source_type = 'summary'", [this.tenant]);
    await this.pool.query("DELETE FROM summaries WHERE tenant_id = $1", [this.tenant]);
    this.summaries = { clean: "", tainted: "" };
  }

  /**
   * Share-to-group / unshare / retarget, as ShareNote does for a group target: `documents` only (visibility + group_id, no chunk rewrite).
   * A note moves into a group only while its owner is a live member of it (ShareNote resolves the group against the caller's own groups);
   * leaving a group (to private or org) clears group_id. The model follows, and the next read by every viewer must obey at once: a
   * note unshared from a group is unreadable by the group's other members, a note moved to group Y by non-members of Y.
   */
  async flipGroup(index: number, group: GroupKey, to: "group" | "private" | "org"): Promise<boolean> {
    const doc = this.docs[index % Math.max(this.docs.length, 1)];
    if (!doc) return false;
    if (to === "group" && (!this.mem[doc.owner].has(group) || this.deletedGroups.has(group))) return false;
    const before = `${doc.visibility}/${doc.groupKey ?? ""}`;
    doc.visibility = to;
    if (to === "group") doc.groupKey = group; else delete doc.groupKey;
    if (before === `${doc.visibility}/${doc.groupKey ?? ""}`) return false;
    await this.pool.query("UPDATE documents SET visibility = $2, group_id = $3 WHERE id = $1", [doc.docId, to, to === "group" ? this.gid[group] : null]);
    await this.pool.query("DELETE FROM embeddings WHERE tenant_id = $1 AND source_type = 'summary'", [this.tenant]);
    await this.pool.query("DELETE FROM summaries WHERE tenant_id = $1", [this.tenant]);
    this.summaries = { clean: "", tainted: "" };
    this.hit("flipGroup");
    return true;
  }

  /** One org-only summary and one deliberately TAINTED one whose members include every private chunk (aggregate-member probe). */
  async seedSummaries(): Promise<void> {
    const all = this.docs.flatMap((d) => d.chunks);
    const org = this.docs.filter((d) => d.visibility === "org").flatMap((d) => d.chunks);
    for (const [key, members] of [["clean", org], ["tainted", all]] as const) {
      if (this.summaries[key] !== "") continue;
      const { rows } = await this.pool.query("INSERT INTO summaries (tenant_id, level, content, chunk_ids, metadata) VALUES ($1, 1, $2, $3::uuid[], '{}'::jsonb) RETURNING id", [this.tenant, `summary ${key} ${WORD}`, members]);
      await this.pool.query("INSERT INTO embeddings (tenant_id, source_type, source_id, embedding, model) VALUES ($1, 'summary', $2, $3, 'fake')", [this.tenant, rows[0].id, VECTOR_SQL]);
      this.summaries[key] = rows[0].id;
    }
  }

  // ---- Phase 3 lifecycle: the REAL ExpireStaleNotes / ForgetAllNotes queue deletes; the REAL DeleteDocument applies them ----
  private ports() {
    const self = this;
    return {
      pusher: { push: async (t: string, e: { type: string; sourceId: string }) => { if (t !== self.tenant || e.type !== "delete") throw new Error(`unexpected push ${e.type} for tenant ${t}`); self.queue.add(e.sourceId); } },
      inbox: { pendingCount: async () => self.queue.size, statusOf: async (_t: string, id: string) => ({ state: self.queue.has(id) ? ("pending" as const) : ("none" as const) }) },
      pending: { dropUpsertsForAuthor: async () => 0 },
      catalog: this.notes,
    } as never as { pusher: any; inbox: any; pending: any; catalog: any };
  }

  /** Sweep tick at `now`: exactly the notes whose expiry is at or before it (every author, private included) are queued and then deleted. */
  async expire(now: string): Promise<void> {
    const want = this.docs.filter((d) => d.expiresAt <= now);
    const r = await new ExpireStaleNotes(this.ports()).execute({ tenantId: this.tenant, now, batch: 500 });
    if (r.outcome !== "ok" || r.deferred) this.problems.push(`expiry sweep outcome ${r.outcome} deferred=${r.deferred}`);
    await this.applyDeletes(want, "expire");
  }

  /** forget-all (or, with privateOnly, the member-removal purge) as `owner`. A non-true `confirm` must touch nothing. */
  async forgetAll(owner: "A" | "B", confirm: unknown, privateOnly = false): Promise<void> {
    const run = () => new ForgetAllNotes(this.ports()).execute({ tenantId: this.tenant, authorUuid: this.member[owner], confirm, ...(privateOnly && { privateOnly: true }) } as never);
    const r = await run();
    if (confirm !== true) {
      if (r.ok || this.queue.size > 0) this.problems.push(`forget-all with confirm=${String(confirm)} did not refuse (ok=${r.ok}, queued=${this.queue.size})`);
      this.queue.clear();
      this.deleted.noops++;
      return;
    }
    const want = this.docs.filter((d) => d.owner === owner && (!privateOnly || d.visibility === "private"));
    if (!r.ok || r.value.remaining || r.value.requested !== want.length) this.problems.push(`forget-all as ${owner} privateOnly=${privateOnly} requested ${r.ok ? r.value.requested : "fail"}, expected ${want.length}`);
    await this.applyDeletes(want, privateOnly ? "removal" : "forgetAll");
    // Idempotent: a repeat finds nothing of the caller's to queue.
    const again = await run();
    if (!again.ok || again.value.requested !== 0) this.problems.push(`a repeated forget-all queued ${again.ok ? again.value.requested : "a failure"} more deletes`);
    this.deleted.noops++;
  }

  /** The queue must be exactly `want`; drain it (one id twice: replay is a no-op), then prove by retrieval and by rows that they are gone. */
  private async applyDeletes(want: Doc[], path: "expire" | "forgetAll" | "removal"): Promise<void> {
    const wanted = want.map((d) => d.sourceId.slice(`${SOURCE}:`.length)).sort();
    const queued = [...this.queue].sort();
    if (queued.join("|") !== wanted.join("|")) this.problems.push(`${path} queued [${queued.length}] but the model expected [${wanted.length}] (another author, tenant or visibility was touched, or one was missed)`);
    for (const id of queued) await this.del.execute(this.tenant, SOURCE, `${SOURCE}:${id}`);
    if (queued[0] !== undefined) await this.del.execute(this.tenant, SOURCE, `${SOURCE}:${queued[0]}`);
    this.queue.clear();
    const ids = new Set(queued);
    const dead = this.docs.filter((d) => ids.has(d.sourceId.slice(`${SOURCE}:`.length)));
    this.docs = this.docs.filter((d) => !dead.includes(d));
    this.gone.push(...dead);
    this.deleted[path] += dead.length;
    this.deleted.groupNotes += dead.filter((d) => d.visibility === "group").length;
    // Notes never feed RAPTOR in production (enrichment-forbidden law), so the artificial summaries and entity links are rebuilt like flip().
    await this.pool.query("DELETE FROM embeddings WHERE tenant_id = $1 AND source_type = 'summary'", [this.tenant]);
    await this.pool.query("DELETE FROM summaries WHERE tenant_id = $1", [this.tenant]);
    this.summaries = { clean: "", tainted: "" };
    // Integration-level: no document, chunk, proposition, embedding or fact_context row survives for a deleted note (rows only; retrieval is probed on every surface).
    const docIds = dead.map((d) => d.docId);
    const chunkIds = dead.flatMap((d) => d.chunks);
    const all = [...chunkIds, ...dead.flatMap((d) => d.props)];
    const n = async (sql: string, p: unknown[]) => Number((await this.pool.query(sql, [p])).rows[0].n);
    if ((await n("SELECT count(*) n FROM documents WHERE id = ANY($1::uuid[])", docIds)) !== 0) this.problems.push(`${path}: a deleted document row remains`);
    if ((await n("SELECT count(*) n FROM chunks WHERE id = ANY($1::uuid[])", chunkIds)) !== 0) this.problems.push(`${path}: chunk rows remain`);
    if ((await n("SELECT count(*) n FROM propositions WHERE id = ANY($1::uuid[])", all)) !== 0) this.problems.push(`${path}: proposition rows remain`);
    if ((await n("SELECT count(*) n FROM embeddings WHERE source_id = ANY($1::uuid[])", all)) !== 0) this.problems.push(`${path}: embedding rows remain`);
    if ((await n("SELECT count(*) n FROM fact_context WHERE subject_id = ANY($1::uuid[])", all)) !== 0) this.problems.push(`${path}: fact_context rows remain`);
    // Cross-tenant: a second tenant's notes under the SAME member ids are untouched.
    if ((await n("SELECT count(*) n FROM documents WHERE id = ANY($1::uuid[])", this.foreignDocs)) !== this.foreignDocs.length) this.problems.push(`${path} deleted another tenant's note`);
  }

  // ---- probes ------------------------------------------------------------------------------------------------------
  async probeAll(who: Who): Promise<void> {
    await this.seedSummaries();
    await this.probeSearch(who);
    await this.probeFetch(who);
    await this.probeRelated(who);
    await this.probeLists(who);
    await this.probeCatalog(who);
    await this.probeHitSource(who);
    await this.probeReflect(who);
    await this.probeSources(who);
    await this.probeBeliefs(who);
    if (this.opts.unfilteredProbe) {
      const { rows } = await this.pool.query("SELECT id FROM chunks WHERE tenant_id = $1", [this.tenant]);
      this.noLeak("UNFILTERED chunks read", who, rows.map((r: { id: string }) => r.id));
    }
  }

  private async probeSearch(who: Who) {
    for (const [name, search] of [["dense", this.searchDense], ["hybrid", this.searchHybrid]] as const) {
      const res = await this.safely(`search(${name})`, () => search.execute(WORD, this.ctx(who), { limit: 100, includeRelated: true }));
      if (!res) continue;
      this.hit("searchCandidates");
      this.hit("knowhow_search");
      this.noLeak(`search(${name})`, who, res.results.map((r) => r.ref.id));
      this.noLeak(`search(${name}) related`, who, res.results.flatMap((r) => (r.relatedEntities ?? []).map((e) => e.entity.id)));
      if (this.visibleChunks(who).length > 0 && res.results.length === 0) this.problems.push(`search(${name}) as ${who} found nothing although it can read a note (probe is blind)`);
    }
    // A cursor minted for one viewer must fail for every other viewer (filter_hash), both directions.
    const mint = async (w: Who) => (await this.safely("search page 1", () => this.searchDense.execute(WORD, this.ctx(w), { limit: 1 })))?.nextCursor;
    const mine = await mint(who);
    if (mine !== undefined) {
      for (const other of WHOS) {
        if (this.subject(other) === this.subject(who) || (this.subject(other) == null && this.subject(who) == null)) continue; // same viewer identity: valid continuation
        try {
          await this.searchDense.execute(WORD, this.ctx(other), { limit: 1, cursor: mine });
          this.problems.push(`a search cursor minted for ${who} was accepted for ${other}`);
        } catch (e) {
          if ((e as { name?: string }).name !== "InvalidCursorError") this.problems.push(`a cross-viewer cursor failed with ${String(e)} instead of InvalidCursorError`);
        }
      }
    }
  }

  private async probeFetch(who: Who) {
    const ctx = this.ctx(who);
    const absent = await this.safely("fetch absent", () => this.getRef.execute(`chunk:${NOBODY}`, ctx));
    for (const d of [...this.docs, ...this.beliefs]) {
      const refs = [`doc:${d.docId}`, ...d.chunks.map((c) => `chunk:${c}`), ...d.props.map((p) => `prop:${p}`)];
      for (const ref of refs) {
        const got: any = await this.safely(`fetch ${ref}`, () => this.getRef.execute(ref, ctx));
        this.hit("getDetail");
        this.hit("knowhow_fetch");
        if (got === undefined) continue;
        if (this.readable(who, d)) {
          if (got === NOT_FOUND) this.problems.push(`fetch ${ref} as ${who} was NOT_FOUND for a readable note (probe is blind)`);
        } else if (got !== NOT_FOUND || absent !== NOT_FOUND) {
          // Denial must equal absence: the same NOT_FOUND an unknown id gets.
          this.problems.push(`fetch ${ref} as ${who} returned a non-NOT_FOUND answer for a note ${who} cannot read`);
        }
      }
    }
    // Deleted notes: every ref answers exactly like an unknown id, for every viewer.
    for (const d of this.gone) {
      for (const ref of [`doc:${d.docId}`, ...d.chunks.map((c) => `chunk:${c}`), ...d.props.map((p) => `prop:${p}`)]) {
        const got: any = await this.safely(`fetch deleted ${ref}`, () => this.getRef.execute(ref, ctx));
        this.hit("gone:fetch");
        if (got !== undefined && (got !== NOT_FOUND || absent !== NOT_FOUND)) this.problems.push(`fetch ${ref} as ${who} still answers for a deleted note`);
      }
    }
    // Aggregate: a summary whose members include hidden chunks lists only the readable ones.
    for (const id of [this.summaries.clean, this.summaries.tainted]) {
      const got: any = await this.safely(`fetch summary:${id}`, () => this.getRef.execute(`summary:${id}`, ctx));
      this.hit("getAggregateDetail");
      if (got && got !== NOT_FOUND) this.noLeak("fetch summary members", who, (got.memberRefs ?? []).map((m: { id: string }) => m.id));
    }
  }

  private async probeRelated(who: Who) {
    const ctx = this.ctx(who);
    // include_related's batched lookup, fed EVERY chunk id (guessed refs included): no edge may hang off a hidden chunk.
    const refs = [...this.docs.flatMap((d) => d.chunks), ...this.beliefs.flatMap((d) => d.chunks), ...this.gone.flatMap((d) => d.chunks), NOBODY].map((id) => ({ type: "chunk" as const, id }));
    const props = [...this.docs, ...this.beliefs].flatMap((d) => d.props).map((id) => ({ type: "proposition" as const, id }));
    const viewer = this.subject(who) ?? null;
    const rel = await this.safely("relatedEntitiesFor", () => this.indexQuery.relatedEntitiesFor({ tenantId: this.tenant, viewer, viewerGroups: viewer ? this.groupsFor(who) : [], refs: [...refs, ...props], accessLevel: "confidential" }));
    this.hit("relatedEntitiesFor");
    if (rel) {
      const hidden = this.hidden(who);
      for (const [key, edges] of Object.entries(rel)) if (hidden.has(key) && edges.length > 0) this.problems.push(`relatedEntitiesFor as ${who} gave edges for hidden ref ${key}`);
      const visible = this.visibleChunks(who);
      if (visible.length > 0 && !visible.some((c) => (rel[c]?.length ?? 0) > 0)) this.problems.push(`relatedEntitiesFor as ${who} gave no edge for any readable chunk (probe is blind)`);
    }
    for (const sel of [`entity:${this.entities[0]}`, "ent-one"]) {
      const got: any = await this.safely(`related ${sel}`, () => this.getRelated.execute(sel, undefined, 1, undefined, ctx));
      this.hit("resolveEntity");
      this.hit("neighbors");
      this.hit("knowhow_related");
      if (got && got !== NOT_FOUND && "entity" in got) this.noLeak("related", who, [got.entity.id, ...got.related.map((e: { entity: { id: string } }) => e.entity.id)]);
    }
  }

  private async probeLists(who: Who) {
    const ctx = this.ctx(who);
    for (const [name, list] of Object.entries(this.lists) as Array<[keyof typeof this.lists, any]>) {
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const res: any = await this.safely(name, () => list.execute(ctx, { limit: 3, ...(cursor ? { cursor } : {}) }));
        if (!res) break;
        this.hit(name);
        this.hit(`wiki:${name}`);
        // Only ids that can name a note are checked (document ids and summary member chunks); entities/links are org-derived.
        const ids = (res.items as any[]).flatMap((i) => [i.id, ...(i.chunkIDs ?? [])]);
        if (name === "listSummaries") ids.splice(0, ids.length, ...(res.items as any[]).filter((i) => i.id !== this.summaries.tainted).flatMap((i) => [i.id, ...(i.chunkIDs ?? [])]));
        this.noLeak(name, who, ids);
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
    }
    // Real-DB wiki table: documents listed to exhaustion equal exactly the readable ones.
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res: any = await this.safely("listDocuments", () => this.lists.listDocuments.execute(ctx, { limit: 3, ...(cursor ? { cursor } : {}) }));
      if (!res) break;
      for (const i of res.items) seen.add(i.id);
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    for (const d of [...this.docs, ...this.beliefs]) if (this.readable(who, d) !== seen.has(d.docId)) this.problems.push(`listDocuments as ${who}: note ${d.sourceId} readable=${this.readable(who, d)} listed=${seen.has(d.docId)}`);
  }

  private async probeCatalog(who: Who) {
    const viewer = this.subject(who) ?? null;
    const member = who === "none" || who === "unresolvable" ? null : this.member[who];
    const vg = viewer ? this.groupsFor(who) : [];
    const visibleIds = new Set(this.docs.filter((d) => this.readable(who, d)).map((d) => d.sourceId));
    // count
    const count = await this.safely("catalog.count", () => this.catalog.count(this.tenant, SOURCE, viewer, vg));
    this.hit("count");
    if (count !== undefined && count !== visibleIds.size) this.problems.push(`catalog.count as ${who} = ${count}, expected ${visibleIds.size}`);
    const total = await this.safely("notes.countVisible", () => this.notes.countVisible(this.tenant, member));
    this.hit("note");
    if (total !== undefined && total !== visibleIds.size) this.problems.push(`notes count_total as ${who} = ${total}, expected ${visibleIds.size}`);
    // writer-side count is unscoped by design (class W): it must see everything, or the cap would undercount
    const byVis = await this.safely("catalog.countByVisibility", () => this.catalog.countByVisibility(this.tenant, SOURCE));
    this.hit("countByVisibility");
    if (byVis !== undefined) {
      for (const v of ["org", "private", "group"] as const) {
        const want = this.docs.filter((d) => d.visibility === v).length;
        if (byVis[v] !== want) this.problems.push(`catalog.countByVisibility ${v} = ${byVis[v]}, expected the tenant-wide ${want} (the cap and the gauge count every note, not the viewer's)`);
      }
    }
    const all = await this.safely("catalog.countAll", () => this.catalog.countAll(this.tenant, SOURCE));
    if (all !== undefined && all !== this.docs.length) this.problems.push(`catalog.countAll = ${all}, expected ${this.docs.length}`);
    // listExpired is class W like countAll: exempt from the viewer-leak check (it must see every row of THIS tenant, private
    // included, and none of another tenant's) and carries no body. Every ingested note is already expired.
    const expired = await this.safely("catalog.listExpired", () => this.catalog.listExpired(this.tenant, SOURCE, { now: "2100-01-01T00:00:00Z", limit: 1000 }));
    if (expired !== undefined) {
      const ids = expired.items.map((e) => e.sourceId).sort();
      const want = this.docs.filter((d) => d.expiresAt <= "2100-01-01T00:00:00Z").map((d) => d.sourceId).sort();
      if (ids.join("|") !== want.join("|")) this.problems.push(`catalog.listExpired = ${ids.length} rows, expected exactly this tenant's ${want.length} live expired notes`);
      if (expired.items.some((e) => Object.keys(e).sort().join() !== "expiresAt,sourceId,visibility")) this.problems.push("catalog.listExpired returned a field beyond sourceId/visibility/expiresAt");
    }
    // listCorpus (observations job, class W): this tenant's live rows only, private included with their owner and body, none of another tenant's.
    const corpus = await this.safely("corpus.listCorpus", () => this.corpus.listCorpus(this.tenant, SOURCE, { limit: 1000 }));
    if (corpus !== undefined) {
      const ids = corpus.items.map((e) => e.sourceId).sort();
      const want = this.docs.map((d) => d.sourceId).sort();
      if (ids.join("|") !== want.join("|")) this.problems.push(`corpus.listCorpus = ${ids.length} rows, expected exactly this tenant's ${want.length} live notes`);
      if (corpus.items.some((e) => e.visibility === "private" && e.ownerSubject === null)) this.problems.push("corpus.listCorpus returned a private row without its stored owner");
    }
    for (const d of this.gone) {
      const noteId = d.sourceId.slice(`${SOURCE}:`.length);
      const probes = [
        await this.safely("catalog.exists", () => this.catalog.exists(this.tenant, SOURCE, d.sourceId, viewer, vg)),
        await this.safely("catalog.find", () => this.catalog.find(this.tenant, SOURCE, d.sourceId, viewer, vg)),
        await this.safely("catalog.findContent", () => this.catalog.findContent(this.tenant, SOURCE, d.sourceId, viewer, vg)),
        await this.safely("notes.exists", () => this.notes.exists(this.tenant, noteId, member)),
        await this.safely("notes.find", () => this.notes.find(this.tenant, noteId, member)),
      ];
      this.hit("gone:catalog");
      if (probes.some((p) => p === true || (p !== undefined && p !== null && p !== false))) this.problems.push(`a catalog read as ${who} still finds deleted note ${d.sourceId}`);
    }
    for (const d of this.docs) {
      const ok = this.readable(who, d);
      const exists = await this.safely("catalog.exists", () => this.catalog.exists(this.tenant, SOURCE, d.sourceId, viewer, vg));
      const found = await this.safely("catalog.find", () => this.catalog.find(this.tenant, SOURCE, d.sourceId, viewer, vg));
      const content = await this.safely("catalog.findContent", () => this.catalog.findContent(this.tenant, SOURCE, d.sourceId, viewer, vg));
      this.hit("exists");
      this.hit("find");
      this.hit("findContent");
      if (content !== undefined && (content !== null) !== ok) this.problems.push(`catalog.findContent(${d.sourceId}) as ${who} ${content ? "read" : "missed"} a note with readable=${ok}`);
      if (exists !== undefined && exists !== ok) this.problems.push(`catalog.exists(${d.sourceId}) as ${who} = ${exists}, expected ${ok}`);
      if (found !== undefined && (found !== null) !== ok) this.problems.push(`catalog.find(${d.sourceId}) as ${who} ${found ? "found" : "missed"} a note with readable=${ok}`);
      // disputes: a note the member cannot read answers exactly like an absent one
      const noteId = d.sourceId.slice(`${SOURCE}:`.length);
      const nExists = await this.safely("notes.exists", () => this.notes.exists(this.tenant, noteId, member));
      const nFind = await this.safely("notes.find", () => this.notes.find(this.tenant, noteId, member));
      if (nExists !== undefined && nExists !== ok) this.problems.push(`notes.exists(${noteId}) as ${who} = ${nExists}, expected ${ok}`);
      if (nFind !== undefined && (nFind !== null) !== ok) this.problems.push(`notes.find(${noteId}) as ${who} leaked or hid wrongly (readable=${ok})`);
    }
    // team list paged to exhaustion, both orders
    for (const order of ["newest", "oldest"] as const) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 30; page++) {
        const res = await this.safely("catalog.list", () => this.catalog.list(this.tenant, SOURCE, { viewer, viewerGroups: vg, order, limit: 2, ...(cursor ? { cursor } : {}) }));
        if (!res) break;
        this.hit("list");
        seen.push(...res.items.map((i) => i.sourceId));
        if (!res.nextCursor) break;
        cursor = res.nextCursor;
      }
      if (seen.length !== visibleIds.size || seen.some((s) => !visibleIds.has(s))) this.problems.push(`catalog.list(${order}) as ${who} returned ${seen.length} rows, expected exactly the ${visibleIds.size} readable`);
      const notePage = await this.safely("notes.list", () => this.notes.list(this.tenant, { viewer: member, order, limit: 100 }));
      this.hit("note");
      if (notePage && notePage.items.some((i) => !visibleIds.has(`${SOURCE}:${i.sourceId}`))) this.problems.push(`notes team list as ${who} contains a note it cannot read`);
      // knowhow_my_memories through the REAL tool handler with a member principal (the /mcp credential shape: member id from the
      // principal, read-only capability is enough), over the real catalog list. Only the MemoryWritePort adapter is a stand-in.
      if (member !== null) {
        const port = {
          list: async (caller: { memberId: string }, i: { limit?: number }) => {
            const page = await this.notes.list(this.tenant, { viewer: caller.memberId, authorUuid: caller.memberId, order, limit: i.limit ?? 100 });
            const items = page.items.map((n) => ({ key: n.sourceId.slice(caller.memberId.length + 1), title: n.title, visibility: n.visibility, state: "indexed" as const, updatedAt: n.updatedAt }));
            return { ok: true as const, value: { items, hasMore: page.hasMore, countMine: items.length, capAuthor: 500 } };
          },
        };
        const out = await this.safely("knowhow_my_memories", () =>
          handleMyMemoriesTool({ limit: 100 }, { tenantId: this.tenant, accessLevel: "public", memberId: member, displayName: "k", memoryWrite: false }, { memoryWrite: port as never }),
        );
        this.hit("knowhow_my_memories");
        const ownReadable = [...visibleIds].filter((v) => v.startsWith(`${SOURCE}:${member}/`)).length;
        if (out && (out.items.some((i) => !visibleIds.has(`${SOURCE}:${member}/${i.key}`)) || out.items.length !== ownReadable)) this.problems.push(`knowhow_my_memories as ${who} returned ${out.items.length} rows, expected exactly its ${ownReadable} own readable notes`);
      }
    }
    // A list cursor minted for another viewer is refused by the notes catalog (bound to the viewer).
    const mint = (await this.safely("notes.list", () => this.notes.list(this.tenant, { viewer: member, order: "newest", limit: 1 })))?.cursor;
    if (mint !== undefined) {
      for (const other of WHOS) {
        const otherMember = other === "none" || other === "unresolvable" ? null : this.member[other];
        if (otherMember === member) continue;
        try {
          await this.notes.list(this.tenant, { viewer: otherMember, order: "newest", limit: 1, cursor: mint });
          this.problems.push(`a notes list cursor minted for ${who} was accepted for ${other}`);
        } catch (e) {
          if ((e as { name?: string }).name !== "InvalidNoteCursorError") this.problems.push(`a cross-viewer list cursor failed with ${String(e)}`);
        }
      }
    }
  }

  /** The writer-side belief list (class W) returns exactly this tenant's beliefs with their stored visibility and owner, and no note. */
  private async probeBeliefs(who: Who) {
    const got = await this.safely("corpus.listBeliefs", () => this.corpus.listBeliefs(this.tenant, { limit: 1000 }));
    if (got === undefined) return;
    this.hit("listBeliefs");
    const want = this.beliefs.map((d) => d.sourceId).sort();
    const ids = got.items.map((e) => e.sourceId).sort();
    if (ids.join("|") !== want.join("|")) this.problems.push(`corpus.listBeliefs as ${who} = ${ids.length} rows, expected exactly this tenant's ${want.length} beliefs (a note, or another tenant's belief, leaked in or out)`);
    for (const e of got.items) {
      const d = this.beliefs.find((b) => b.sourceId === e.sourceId);
      if (d !== undefined && (e.visibility !== d.visibility || (d.visibility === "private" ? e.ownerSubject !== `user:${this.member[d.owner]}` : e.ownerSubject !== null))) this.problems.push(`corpus.listBeliefs row ${e.sourceId} has visibility ${e.visibility} owner ${String(e.ownerSubject)}, expected ${d.visibility}`);
    }
    if (this.beliefs.some((d) => d.visibility === "private" && !this.readable(who, d))) this.hit("beliefHiddenPresent");
  }

  /** knowhow_reflect: the real Reflect + SynthesizeAnswer over the real search with an allow-all policy and a recording model. What the search hands
   * the synthesizer, and what the answer cites, must both be notes `who` can read (the prompt corpus is built only from readable rows). */
  private async probeReflect(who: Who) {
    const viewer = this.subject(who);
    if (viewer == null) return; // reflect needs a member: an unresolved or organisation caller is refused before retrieval
    const member = viewer.replace(/^user:/, "");
    const seenByModel: string[] = [];
    const search = { execute: async (...a: Parameters<Search["execute"]>) => { const r = await this.searchDense.execute(...a); seenByModel.push(...r.results.map((x) => x.ref.id)); return r; } };
    const reflect = new Reflect({
      policy: { check: async () => ({ allow: true as const }) },
      synthesizeAnswer: new SynthesizeAnswer({
        search,
        answerSynthesizer: { synthesizeAnswer: async (input) => ({ status: "answered" as const, answer: "x", citedKeys: input.sources.map((s) => s.citationKey) }) },
        visibilityLookup: this.hits,
        minSources: 1,
        minScore: 0,
      }),
    });
    const out = await this.safely("knowhow_reflect", () => reflect.execute(WORD, "all", member, this.ctx(who), { limit: 100 }));
    this.hit("knowhow_reflect");
    this.noLeak("reflect prompt corpus", who, seenByModel);
    if (out && out.status === "answered") this.noLeak("reflect citations", who, out.citations.map((c) => c.ref.id));
  }

  /** knowhow_sources: the real handler over the real coverage reader and catalog. The per-source document count `who` is shown must equal the notes
   * (and beliefs) `who` can read, and a source with none readable must be absent, so neither the list nor a count reveals a note. */
  private async probeSources(who: Who) {
    const member = who === "none" || who === "unresolvable" ? undefined : this.member[who];
    const sourceCatalog = createSourceCatalog({
      coverage: this.coverage,
      health: async () => [],
      instances: async () => [],
      projects: { enabled: false, list: async () => [] },
      containerPolicies: { list: async () => [] },
    });
    const out = await this.safely("knowhow_sources", () =>
      handleSourcesTool({ tenantId: this.tenant, accessLevel: "confidential", ...(member !== undefined && { memberId: member, groupIds: this.groupsFor(who) }) }, { sourceCatalog }),
    );
    this.hit("knowhow_sources");
    if (!out) return;
    const shown = new Map(out.projects.flatMap((g) => g.sources).map((s) => [s.source, s.documents]));
    for (const [source, want] of [[SOURCE, this.readableNotes(who)], [BELIEF, this.readableBeliefs(who)]] as const) {
      if ((shown.get(source) ?? 0) !== want) this.problems.push(`knowhow_sources as ${who} shows ${shown.get(source) ?? "no entry"} for ${source}, expected ${want} readable`);
      if (want === 0 && shown.has(source)) this.problems.push(`knowhow_sources as ${who} lists ${source} although nothing in it is readable`);
    }
  }

  private async probeHitSource(who: Who) {
    const viewer = this.subject(who) ?? null;
    const refs = [
      ...this.gone.flatMap((d) => d.chunks.map((id) => ({ type: "chunk" as const, id }))),
      ...[...this.docs, ...this.beliefs].flatMap((d) => d.chunks.map((id) => ({ type: "chunk" as const, id }))),
      ...[...this.docs, ...this.beliefs].flatMap((d) => d.props.map((id) => ({ type: "proposition" as const, id }))),
    ];
    const got = await this.safely("hitSource.lookup", () => this.hits.lookup({ tenantId: this.tenant, viewer, viewerGroups: viewer ? this.groupsFor(who) : [], refs }));
    this.hit("lookup");
    if (got) this.noLeak("hitSource.lookup", who, got.map((g) => g.ref.id));
  }

  /** Registry-driven liveness: every required probe ran at least once since the first note was written. */
  liveness(): string[] {
    const ran = (registry: keyof typeof PROBES, name: string) => {
      const key = registry === "wikiLists" ? `wiki:${name}` : name;
      return (this.ran.get(key) ?? 0) > 0;
    };
    const out: string[] = [];
    for (const { registry, name } of requiredProbes()) {
      if (!(PROBES[registry] as readonly string[]).includes(name)) out.push(`${registry}.${name} has no probe (register one in PROBES)`);
      else if (this.docs.length > 0 && !ran(registry, name)) out.push(`${registry}.${name} probe never ran`);
    }
    if (this.beliefs.length > 0 && (this.ran.get("listBeliefs") ?? 0) === 0) out.push("corpus.listBeliefs probe never ran");
    return out;
  }
}
