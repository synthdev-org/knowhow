// Shared fakes for the push-inbox laws. Fakes only at ports (rule-testing rule 4):
//  - PushInboxStore: Map-backed, mirrors PgPushInboxStore's SQL (claim = UPDATE next_attempt_at
//    to asOf+CLAIM_LEASE_MS WHERE next_attempt_at <= asOf, RETURNING oldest-received first;
//    reschedule/delete are bare UPDATE/DELETE by id; unpark resets rows AT the parked sentinel).
//    deleteOlderForSource = DELETE same tenant+container+source+doc id with (received_at, id) strictly
//    lower than the anchor row's, in any state (due/backed-off/leased/parked), bare DELETE like the SQL.
//    received_at is DB-stamped in production; here a strictly increasing counter.
//  - DocumentIngest: Map of qualified sourceID -> content tag. A scripted failure rejects BEFORE
//    applying (the real indexing write is a transaction; this restates that assumption).
//  - Clock is manual; randomSource is fixed 0.5 (jitter multiplier exactly 1).
import { DeliverPushEvents } from "../../packages/connectors/runtime/src/app/deliver-push-events.ts";
import { IngestPushEvent } from "../../packages/connectors/runtime/src/app/ingest-push-event.ts";
import {
  CLAIM_LEASE_MS,
  PARKED_NEXT_ATTEMPT_AT,
  type PushInboxRow,
  type PushInboxStore,
} from "../../packages/connectors/runtime/src/domain/push-inbox-store.ts";
import { pushRowSourceId } from "../../packages/connectors/runtime/src/domain/push-inbox-store.ts";
import type { SyncEvent } from "../../packages/connectors/runtime/src/domain/spi.ts";

export const TENANT = "11111111-1111-1111-1111-111111111111";
export const CONTAINER = "22222222-2222-2222-2222-222222222222";
export const DOCS = ["a", "b", "c"] as const;
export const qualified = (doc: string): string => `${CONTAINER}:${doc}`;
const T0 = Date.UTC(2026, 0, 1);

export class PushInboxHarness {
  nowMs = T0;
  seq = 0;
  readonly rows = new Map<string, PushInboxRow>();
  /** qualified sourceID -> content tag of the last applied upsert (absent = deleted/never indexed). */
  readonly docs = new Map<string, string>();
  /** every content tag ever applied (at-least-once evidence). */
  readonly appliedTags = new Set<string>();
  readonly failing = new Set<string>();
  /** when set, the next store.delete throws and the "process" is dead for the rest of the tick. */
  crashOnNextDelete = false;
  dead = false;
  parkFires = 0;
  /** content tags of upserts removed unapplied by deleteOlderForSource (superseded, never lost). */
  readonly supersededTags = new Set<string>();
  /** how many removed-by-supersede rows were sitting parked at the time. */
  supersededParked = 0;
  /** ids returned by claimDue during the current tick. */
  claimedThisTick: string[] = [];

  private readonly ingestUc: IngestPushEvent;
  private readonly deliver: DeliverPushEvents;

  constructor() {
    const self = this;
    const store: PushInboxStore = {
      async enqueue(input) {
        const n = ++self.seq;
        const id = `row-${n}`;
        self.rows.set(id, {
          tenantId: input.tenantId,
          id,
          source: input.source,
          containerRef: input.containerRef,
          event: input.event,
          attempts: 0,
          nextAttemptAt: new Date(self.nowMs).toISOString(),
          lastError: null,
          receivedAt: new Date(T0 + n).toISOString(),
          scopes: null,
          visibility: input.visibility ?? null,
          ownerSubject: input.ownerSubject ?? null,
        });
      },
      async claimDue(tenantId, containerRef, asOf) {
        const due = [...self.rows.values()]
          .filter((r) => r.tenantId === tenantId && r.containerRef === containerRef && Date.parse(r.nextAttemptAt) <= asOf.getTime())
          .sort((x, y) => Date.parse(x.receivedAt) - Date.parse(y.receivedAt) || (x.id < y.id ? -1 : 1));
        const out: PushInboxRow[] = [];
        for (const r of due) {
          out.push({ ...r });
          self.rows.set(r.id, { ...r, nextAttemptAt: new Date(asOf.getTime() + CLAIM_LEASE_MS).toISOString() });
          self.claimedThisTick.push(r.id);
        }
        return out;
      },
      async reschedule(input) {
        if (self.dead) throw new Error("process dead");
        const r = self.rows.get(input.id);
        if (!r || r.tenantId !== input.tenantId) return; // bare UPDATE, no rowcount check
        self.rows.set(r.id, { ...r, attempts: input.attempts, nextAttemptAt: input.nextAttemptAt, lastError: input.lastError });
      },
      async delete(tenantId, id) {
        if (self.crashOnNextDelete) {
          self.crashOnNextDelete = false;
          self.dead = true;
        }
        if (self.dead) throw new Error("process dead");
        const r = self.rows.get(id);
        if (r && r.tenantId === tenantId) self.rows.delete(id);
      },
      async deleteOlderForSource(newer) {
        if (self.dead) throw new Error("process dead");
        const anchor = self.rows.get(newer.id);
        if (!anchor) return 0; // SQL: subquery yields NULL, nothing deleted
        let n = 0;
        for (const r of [...self.rows.values()]) {
          const older =
            Date.parse(r.receivedAt) < Date.parse(anchor.receivedAt) ||
            (r.receivedAt === anchor.receivedAt && r.id < anchor.id);
          if (
            r.tenantId === anchor.tenantId && r.containerRef === anchor.containerRef && r.source === anchor.source &&
            pushRowSourceId(r) === pushRowSourceId(anchor) && older
          ) {
            self.rows.delete(r.id);
            if (r.event.type === "upsert") self.supersededTags.add(r.event.document.content);
            if (r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT) self.supersededParked++;
            n++;
          }
        }
        return n;
      },
      async listPendingContainerRefs() {
        const seen = new Map<string, { tenantId: string; containerRef: string }>();
        for (const r of self.rows.values()) seen.set(`${r.tenantId}|${r.containerRef}`, { tenantId: r.tenantId, containerRef: r.containerRef });
        return [...seen.values()];
      },
      async countParked(tenantId, containerRef) {
        return self.parkedCount(tenantId, containerRef);
      },
      async countParkedByTenant() {
        return new Map();
      },
      async unparkContainer(tenantId, containerRef, asOf) {
        let n = 0;
        for (const r of self.rows.values()) {
          if (r.tenantId === tenantId && r.containerRef === containerRef && r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT) {
            self.rows.set(r.id, { ...r, attempts: 0, nextAttemptAt: asOf.toISOString() });
            n++;
          }
        }
        return n;
      },
    };

    const documentIngest = {
      async indexDocument(input: { sourceID: string; content: string }) {
        if (self.failing.has(input.sourceID)) throw new Error(`index failed for ${input.sourceID}`);
        self.docs.set(input.sourceID, input.content);
        self.appliedTags.add(input.content);
        return { documentId: input.sourceID, chunksIndexed: 1 };
      },
      async deleteDocument(_tenant: string, _source: string, sourceID: string) {
        if (self.failing.has(sourceID)) throw new Error(`delete failed for ${sourceID}`);
        self.docs.delete(sourceID);
      },
    };

    this.ingestUc = new IngestPushEvent({ pushInboxStore: store });
    this.deliver = new DeliverPushEvents({
      pushInboxStore: store,
      documentIngest: documentIngest as never,
      resolveContextDefaults: async () => ({ scopes: ["global"], trustTier: 3, sensitivity: "internal" }) as never,
      clock: { now: () => new Date(self.nowMs) },
      randomSource: { next: () => 0.5 },
      onInboxDrainTick: () => {},
      onRowParked: () => {
        self.parkFires++;
      },
    });
    this.store = store;
  }

  readonly store: PushInboxStore;

  parkedCount(tenantId = TENANT, containerRef = CONTAINER): number {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && r.containerRef === containerRef && r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT).length;
  }

  advance(ms: number): void {
    this.nowMs += ms;
  }

  enqueue(event: SyncEvent): Promise<void> {
    return this.ingestUc.execute(TENANT, CONTAINER, event);
  }

  async tick(): Promise<void> {
    this.claimedThisTick = [];
    try {
      await this.deliver.execute();
    } finally {
      this.dead = false;
      this.crashOnNextDelete = false;
    }
  }

  unpark(): Promise<number> {
    return this.store.unparkContainer(TENANT, CONTAINER, new Date(this.nowMs));
  }
}

export const upsert = (doc: string, tag: string): SyncEvent => ({
  type: "upsert",
  document: { sourceId: doc, sourceUrl: null, title: null, content: tag, format: "plaintext", assertedAt: "2026-01-01T00:00:00.000Z", metadata: {} },
});
export const del = (doc: string): SyncEvent => ({ type: "delete", sourceId: doc });
