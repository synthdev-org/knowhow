// Shared in-law world for the connectors/runtime sync laws (sync-first-sync-cursor, sync-index-converges).
// Fakes sit only at ports (rule-testing 4): Connector (backed by a mutable paged "world"), SyncStateStore
// (Map-backed, same get/upsert/list semantics as the Postgres adapter: full-row upsert), DocumentIngest
// (Map-backed index with listDocumentRefs), TenantResolver, clock, random. The connector's cursor scheme is
// the model of a real connector: fetchAll mid-enumeration pages return an OFFSET cursor ("off:n") that is
// meaningless to fetchChanges; the terminal page (and every fetchChanges page) returns a WATERMARK ("wm:seq").
// LIMIT: the connector/index fakes are this file's own semantics (the Connector SPI doc is the contract);
// the SyncStateStore fake merely restates the port doc (full-row upsert keyed by tenant/instance/container).
import { StaticConnectorInstanceSource } from "../../packages/connectors/runtime/src/domain/connector-instance-source.ts";
import { ConnectorError, type ConnectorErrorKind } from "../../packages/connectors/runtime/src/domain/connector-error.ts";
import type { Connector, FetchRequest, FetchResponse, SyncEvent } from "../../packages/connectors/runtime/src/domain/spi.ts";
import type { SyncState, SyncStateStore, SyncStateWrite } from "../../packages/connectors/runtime/src/domain/sync-state.ts";
import { RunDueSyncs } from "../../packages/connectors/runtime/src/app/run-due-syncs.ts";
import type { ConnectorInstanceConfig } from "../../packages/connectors/runtime/src/app/types.ts";

export const TENANT = "t-1";
export const SOURCE = "code";
export const PAGE_LIMIT = 1;
export const SYNC_MS = 60_000;
export const SWEEP_MS = 300_000;
/** instance -> containers. Container keys are globally unique and so are bare ids, so qualified ids never collide. */
export const TOPOLOGY: Record<string, string[]> = { instA: ["c1", "c2"], instB: ["c3"] };
export const CONTAINERS = Object.values(TOPOLOGY).flat();
export const instanceOf = (container: string): string => Object.keys(TOPOLOGY).find((i) => TOPOLOGY[i]!.includes(container))!;
export const qid = (container: string, id: string): string => `${instanceOf(container)}:${id}`;

export type Fault = { kind: ConnectorErrorKind | "plain"; atPage: number };
export interface Call { method: "fetchAll" | "fetchChanges"; container: string; cursor: string | null }

interface Entry { seq: number; type: "upsert" | "delete"; id: string }

export class SyncHarness {
  now = Date.UTC(2026, 0, 1);
  seq = 0;
  ver = 0;
  /** bumped on every world mutation attempt, so laws can tell whether the world moved since a tick */
  mutations = 0;
  world = new Map<string, Map<string, number>>(CONTAINERS.map((c) => [c, new Map()]));
  log = new Map<string, Entry[]>(CONTAINERS.map((c) => [c, []]));
  rows = new Map<string, SyncState>();
  index = new Map<string, number>();
  faults = new Map<string, Fault>();
  failIndexIds = new Set<string>();
  /** Fail the n-th syncStateStore.upsert call of the next tick (1-based), once. */
  upsertFailAt: number | null = null;

  // per-tick spies
  calls: Call[] = [];
  /** every fetch call, with the persisted row snapshot at call time (for the excluded-from-scheduling oracle) */
  excludedFetches: string[] = [];
  faultsFired = 0;
  sweepDeletes: string[] = [];
  emittedDeletes = new Set<string>();
  deleteViolations: string[] = [];
  private upsertCount = 0;
  private callCount = new Map<string, number>();
  /** containers whose fetchAll ever returned its terminal page (cumulative, never reset) */
  terminalReturned = new Set<string>();
  /** fetchChanges calls that happened before any terminal fetchAll page, or with an offset cursor */
  badIncrementals: string[] = [];

  readonly instances: ConnectorInstanceConfig[] = Object.entries(TOPOLOGY).map(([connectorInstance, keys]) => ({
    connectorInstance,
    tenantId: TENANT,
    source: SOURCE,
    defaultContextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" } as never,
    containers: keys.map((containerKey) => ({
      containerKey, syncIntervalMs: SYNC_MS, sweepIntervalMs: SWEEP_MS, backfillMaxPagesPerHour: 1000, contextDefaultsOverride: {},
    })),
  }));

  private rowKey = (i: string, c: string) => `${i}|${c}`;
  private excluded(row: SyncState | undefined): boolean {
    return !!row && (row.quarantined || (row.nextAttemptAt !== null && Date.parse(row.nextAttemptAt) > this.now));
  }
  rowOf(container: string): SyncState | undefined { return this.rows.get(this.rowKey(instanceOf(container), container)); }
  isExcluded(container: string): boolean { return this.excluded(this.rowOf(container)); }

  // ---- world mutations ----
  put(c: string, id: string): void {
    this.mutations++;
    this.world.get(c)!.set(id, ++this.ver);
    this.log.get(c)!.push({ seq: ++this.seq, type: "upsert", id });
  }
  remove(c: string, id: string, reported: boolean): void {
    this.mutations++;
    if (!this.world.get(c)!.delete(id)) return;
    if (reported) this.log.get(c)!.push({ seq: ++this.seq, type: "delete", id });
  }

  // ---- ports ----
  private maybeFault(c: string, method: string, page: number): void {
    const f = this.faults.get(c);
    if (!f || f.atPage !== page) return;
    this.faultsFired++;
    if (f.kind === "plain") throw new Error("boom");
    throw new ConnectorError(f.kind, `injected ${f.kind}`);
  }
  private doc(c: string, id: string): SyncEvent {
    return { type: "upsert", document: { sourceId: id, sourceUrl: null, title: id, content: `v${this.world.get(c)!.get(id)}`, format: "markdown", assertedAt: "2026-01-01T00:00:00.000Z", metadata: {} } as never };
  }
  readonly connector: Connector = {
    descriptor: { source: SOURCE, supportsIncremental: true, supportsDeletionEvents: false, containerNoun: "repository" },
    fetchAll: async (req: FetchRequest): Promise<FetchResponse> => {
      const c = req.containerKey;
      this.noteCall("fetchAll", c, req.cursor);
      const key = `all|${c}`;
      const page = req.cursor === null ? 0 : (this.callCount.get(key) ?? 0);
      this.callCount.set(key, page + 1);
      this.maybeFault(c, "fetchAll", page);
      const off = req.cursor?.startsWith("off:") ? Number(req.cursor.slice(4)) : 0;
      const ids = [...this.world.get(c)!.keys()];
      const slice = ids.slice(off, off + req.limit);
      const hasMore = off + req.limit < ids.length;
      if (!hasMore) this.terminalReturned.add(c);
      return { events: slice.map((id) => this.doc(c, id)), cursor: hasMore ? `off:${off + req.limit}` : `wm:${this.seq}`, hasMore };
    },
    fetchChanges: async (req: FetchRequest): Promise<FetchResponse> => {
      const c = req.containerKey;
      this.noteCall("fetchChanges", c, req.cursor);
      if (!this.terminalReturned.has(c)) this.badIncrementals.push(`${c}: fetchChanges(${req.cursor}) before any fetchAll finished`);
      else if (req.cursor === null || !req.cursor.startsWith("wm:")) this.badIncrementals.push(`${c}: fetchChanges(${req.cursor}) with a non-watermark cursor`);
      const key = `chg|${c}`;
      const page = this.callCount.get(key) ?? 0;
      this.callCount.set(key, page + 1);
      this.maybeFault(c, "fetchChanges", page);
      const since = req.cursor?.startsWith("wm:") ? Number(req.cursor.slice(3)) : 0;
      const pending = this.log.get(c)!.filter((e) => e.seq > since);
      const slice = pending.slice(0, req.limit);
      const hasMore = pending.length > slice.length;
      const events: SyncEvent[] = [];
      for (const e of slice) {
        if (e.type === "delete") { events.push({ type: "delete", sourceId: e.id }); this.emittedDeletes.add(qid(c, e.id)); }
        else if (this.world.get(c)!.has(e.id)) events.push(this.doc(c, e.id));
      }
      return { events, cursor: `wm:${hasMore ? slice[slice.length - 1]!.seq : Math.max(this.seq, since)}`, hasMore };
    },
  };

  private noteCall(method: Call["method"], container: string, cursor: string | null): void {
    this.calls.push({ method, container, cursor });
    // oracle for "never fetched while quarantined/backoff-pending": judged against the persisted row at call
    // time (a run's later pages see its own page-success row, which clears the backoff, so only page 1 can trip it)
    const first = method === "fetchAll" ? cursor === null : !this.callCount.has(`chg|${container}`);
    if (first && this.isExcluded(container)) this.excludedFetches.push(`${method} ${container} while excluded`);
  }

  readonly store: SyncStateStore = {
    get: async (_t, i, c) => this.rows.get(this.rowKey(i, c)) ?? null,
    upsert: async (w: SyncStateWrite) => {
      this.upsertCount++;
      if (this.upsertFailAt === this.upsertCount) { this.upsertFailAt = null; throw new Error("state store down"); }
      this.rows.set(this.rowKey(w.connectorInstance, w.containerKey), { ...w, updatedAt: new Date(this.now).toISOString() });
    },
    listByInstance: async (_t, i) => [...this.rows.values()].filter((r) => r.connectorInstance === i),
    listByTenant: async () => [...this.rows.values()],
    delete: async (_t, i, c) => { this.rows.delete(this.rowKey(i, c)); },
  };

  readonly ingest = {
    indexDocument: async (input: { sourceID: string; content: string }) => {
      const bare = input.sourceID.split(":")[1]!;
      if (this.failIndexIds.has(bare)) { this.faultsFired++; throw new Error(`index failed for ${bare}`); }
      this.index.set(input.sourceID, Number(input.content.slice(1)));
      return { documentId: input.sourceID, chunksIndexed: 1 } as never;
    },
    deleteDocument: async (_t: string, _s: string, sourceID: string) => {
      // an incremental delete event was emitted by the connector this tick; anything else is a sweep delete
      if (!this.emittedDeletes.has(sourceID)) {
        this.sweepDeletes.push(sourceID);
        const bare = sourceID.split(":")[1]!;
        for (const c of CONTAINERS) if (this.world.get(c)!.has(bare)) this.deleteViolations.push(`sweep deleted live id ${sourceID}`);
        for (const c of CONTAINERS) if (this.isExcluded(c)) this.deleteViolations.push(`sweep deleted ${sourceID} while ${c} was quarantined/backoff-pending`);
      }
      this.index.delete(sourceID);
    },
    listDocumentRefs: async () => [...this.index.keys()].map((sourceID) => ({ sourceID })),
    reindexDocument: async () => { throw new Error("reindexDocument must never be called"); },
  };

  readonly runDue = new RunDueSyncs({
    connectorRegistry: new Map([[SOURCE, this.connector]]),
    syncStateStore: this.store,
    documentIngest: this.ingest as never,
    tenantResolver: { resolve: async () => ({ ok: true, dbTarget: null }) },
    instanceSource: new StaticConnectorInstanceSource(this.instances),
    clock: { now: () => new Date(this.now) },
    randomSource: { next: () => 0.5 },
    pageLimit: PAGE_LIMIT,
  });

  /** One RunDueSyncs tick with per-tick spies reset. console.error from the runtime's isolation catches is silenced. */
  async tick(): Promise<void> {
    this.calls = []; this.excludedFetches = []; this.faultsFired = 0; this.sweepDeletes = [];
    this.emittedDeletes = new Set(); this.deleteViolations = []; this.upsertCount = 0; this.callCount = new Map();
    const err = console.error; console.error = () => {};
    try { await this.runDue.execute(); } finally { console.error = err; }
    this.upsertFailAt = null;
  }
}
