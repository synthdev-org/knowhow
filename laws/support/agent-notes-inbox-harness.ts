// Harness for laws/agent-notes-delivery-and-forget.test.ts. Real IngestSourcedPushEvent, IngestPushEvent (frozen webhook
// shape), DeliverPushEvents (+ withAgentNotesContextDefaults) and PurgeParkedPushEvents over a Map-backed PushInboxStore that
// mirrors PgPushInboxStore's SQL (claimDue LIMIT + lease, deleteUpsertsForDocument incl. parked rows, purgeParked =
// parked AND source AND received_at < cutoff). Fakes only at ports; manual clock; jitter fixed at 1. Kept apart from
// push-inbox-harness.ts (whose store predates scopes/limit/purge) so the existing push-inbox laws are untouched.
import { IngestPushEvent } from "../../packages/connectors/runtime/src/app/ingest-push-event.ts";
import { IngestSourcedPushEvent } from "../../packages/connectors/runtime/src/app/ingest-sourced-push-event.ts";
import { DeliverPushEvents } from "../../packages/connectors/runtime/src/app/deliver-push-events.ts";
import { PARKED_PUSH_RETENTION_MS, PurgeParkedPushEvents } from "../../packages/connectors/runtime/src/app/purge-parked-push-events.ts";
import {
  CLAIM_LEASE_MS,
  PARKED_NEXT_ATTEMPT_AT,
  pushRowSourceId,
  type PushInboxRow,
  type PushInboxStore,
} from "../../packages/connectors/runtime/src/domain/push-inbox-store.ts";
import type { SyncEvent } from "../../packages/connectors/runtime/src/domain/spi.ts";
import { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE, RuntimeNotePusher, agentNotesSourcedPushSource, agentNotesSourcedPushSourceWith } from "../../packages/agent-notes/src/index.ts";
import { withAgentNotesContextDefaults } from "../../apps/server/src/agent-notes-runtime/context-defaults.ts";

export { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE, PARKED_PUSH_RETENTION_MS, PARKED_NEXT_ATTEMPT_AT };
export const TENANT = "11111111-1111-1111-1111-111111111111";
export const WEBHOOK_REF = "33333333-3333-3333-3333-333333333333";
export const KEYS = ["k1", "k2", "k3"] as const;
export const DRAIN_CAP = 20;
const T0 = Date.UTC(2026, 0, 1);

export interface Applied {
  readonly containerRef: string;
  readonly sourceId: string;
  readonly tag: string;
  readonly scopes: readonly string[];
  readonly visibility?: string;
  readonly ownerSubject?: string | null;
  readonly groupId?: string | null;
}

export class AgentNotesHarness {
  nowMs = T0;
  seq = 0;
  readonly rows = new Map<string, PushInboxRow>();
  /** qualified sourceID -> last applied content tag (absent = deleted / never indexed). */
  readonly docs = new Map<string, string>();
  readonly applied: Applied[] = [];
  readonly failing = new Set<string>();
  /** ids removed unapplied by a newer same-document row (last-write-wins). */
  readonly superseded = new Set<string>();
  readonly purgedIds: { id: string; receivedAt: string; source: string; parked: boolean }[] = [];
  claimedThisTick: { containerRef: string; id: string }[] = [];
  cappedFires = 0;

  readonly store: PushInboxStore;
  readonly ingestSourced: IngestSourcedPushEvent;
  readonly ingestWebhook: IngestPushEvent;
  private readonly deliver: DeliverPushEvents;

  /** `withVisibility` registers a visibilityAllowed validator (org|private, non-empty owner), as the notes source will; off keeps the legacy source (the real source's validator stripped, so pre-visibility laws push without it). */
  constructor(withVisibility = false, withGroups = false) {
    const self = this;
    // `withGroups`: the REAL registration (org|private|group validator, owner prefix, group id shape, delivery-time group check) with every owner a member of every group.
    const source = withGroups
      ? agentNotesSourcedPushSourceWith({ isMember: async () => true })
      : withVisibility
      ? { ...agentNotesSourcedPushSource, visibilityAllowed: (v: string, o: string | null) => (v === "org" || v === "private") && !!o }
      : (({ visibilityAllowed: _legacy, ...legacy }) => legacy)(agentNotesSourcedPushSource);
    const isParked = (r: PushInboxRow) => r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT;
    const store = {
      async enqueue(input) {
        const n = ++self.seq;
        const id = `row-${String(n).padStart(6, "0")}`;
        self.rows.set(id, {
          tenantId: input.tenantId,
          id,
          source: input.source,
          containerRef: input.containerRef,
          event: input.event,
          attempts: 0,
          nextAttemptAt: new Date(self.nowMs).toISOString(),
          lastError: null,
          receivedAt: new Date(self.nowMs).toISOString(),
          scopes: input.scopes ?? null,
          visibility: input.visibility ?? null,
          ownerSubject: input.ownerSubject ?? null,
          groupId: input.groupId ?? null,
          sharedBy: input.sharedBy ?? null,
          sharedAt: input.sharedAt ?? null,
        });
      },
      async claimDue(tenantId, containerRef, asOf, options) {
        const due = [...self.rows.values()]
          .filter((r) => r.tenantId === tenantId && r.containerRef === containerRef && Date.parse(r.nextAttemptAt) <= asOf.getTime())
          .sort((x, y) => Date.parse(x.receivedAt) - Date.parse(y.receivedAt) || (x.id < y.id ? -1 : 1))
          .slice(0, options?.limit ?? Number.POSITIVE_INFINITY);
        for (const r of due) {
          self.rows.set(r.id, { ...r, nextAttemptAt: new Date(asOf.getTime() + CLAIM_LEASE_MS).toISOString() });
          self.claimedThisTick.push({ containerRef, id: r.id });
        }
        return due.map((r) => ({ ...r }));
      },
      async reschedule(input) {
        const r = self.rows.get(input.id);
        if (r && r.tenantId === input.tenantId) {
          self.rows.set(r.id, { ...r, attempts: input.attempts, nextAttemptAt: input.nextAttemptAt, lastError: input.lastError });
        }
      },
      async delete(tenantId, id) {
        const r = self.rows.get(id);
        if (r && r.tenantId === tenantId) self.rows.delete(id);
      },
      async deleteOlderForSource(newer) {
        const anchor = self.rows.get(newer.id);
        if (!anchor) return 0;
        let n = 0;
        for (const r of [...self.rows.values()]) {
          const older = Date.parse(r.receivedAt) < Date.parse(anchor.receivedAt) || (r.receivedAt === anchor.receivedAt && r.id < anchor.id);
          if (r.tenantId === anchor.tenantId && r.containerRef === anchor.containerRef && r.source === anchor.source && pushRowSourceId(r) === pushRowSourceId(anchor) && older) {
            self.rows.delete(r.id);
            self.superseded.add(r.id);
            n++;
          }
        }
        return n;
      },
      async deleteUpsertsForPrefix(tenantId, containerRef, source, prefix, visibility) {
        let n = 0;
        for (const r of [...self.rows.values()]) {
          if (r.tenantId === tenantId && r.containerRef === containerRef && r.source === source && r.event.type === "upsert" && pushRowSourceId(r).startsWith(prefix) && (visibility === undefined || r.visibility === visibility)) {
            self.rows.delete(r.id);
            n++;
          }
        }
        return n;
      },
      async deleteUpsertsForDocument(tenantId, containerRef, source, sourceId) {
        let n = 0;
        for (const r of [...self.rows.values()]) {
          if (r.tenantId === tenantId && r.containerRef === containerRef && r.source === source && r.event.type === "upsert" && pushRowSourceId(r) === sourceId) {
            self.rows.delete(r.id);
            n++;
          }
        }
        return n;
      },
      async purgeParked(source, receivedBefore) {
        let n = 0;
        for (const r of [...self.rows.values()]) {
          if (r.source === source && isParked(r) && Date.parse(r.receivedAt) < receivedBefore.getTime()) {
            self.rows.delete(r.id);
            self.purgedIds.push({ id: r.id, receivedAt: r.receivedAt, source: r.source, parked: true });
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
        return [...self.rows.values()].filter((r) => r.tenantId === tenantId && r.containerRef === containerRef && isParked(r)).length;
      },
      async countParkedByTenant() {
        return new Map();
      },
      async unparkContainer() {
        return 0;
      },
    } as unknown as PushInboxStore;
    this.store = store;

    const documentIngest = {
      async indexDocument(input: { containerKey: string; sourceID: string; content: string; contextDefaults: { scopes: readonly string[] }; visibility?: string; ownerSubject?: string | null; groupId?: string | null }) {
        if (self.failing.has(input.sourceID)) throw new Error(`index failed for ${input.sourceID}`);
        self.docs.set(input.sourceID, input.content);
        self.applied.push({
          containerRef: input.containerKey,
          sourceId: input.sourceID.slice(input.containerKey.length + 1),
          tag: input.content,
          scopes: [...input.contextDefaults.scopes],
          ...(input.visibility !== undefined ? { visibility: input.visibility, ownerSubject: input.ownerSubject ?? null, ...(input.groupId != null ? { groupId: input.groupId } : {}) } : {}),
        });
        return { documentId: input.sourceID, chunksIndexed: 1 };
      },
      async deleteDocument(_tenant: string, _source: string, sourceID: string) {
        if (self.failing.has(sourceID)) throw new Error(`delete failed for ${sourceID}`);
        self.docs.delete(sourceID);
      },
    };
    const clock = { now: () => new Date(self.nowMs) };
    this.ingestSourced = new IngestSourcedPushEvent({ pushInboxStore: store, sources: [source] });
    this.ingestWebhook = new IngestPushEvent({ pushInboxStore: store });
    this.deliver = new DeliverPushEvents({
      pushInboxStore: store,
      documentIngest: documentIngest as never,
      resolveContextDefaults: withAgentNotesContextDefaults(async () => ({ scopes: ["global"], trustTier: 3, sensitivity: "internal" }) as never),
      clock,
      randomSource: { next: () => 0.5 },
      onInboxDrainTick: () => {},
      onRowParked: () => {},
      sourcedSources: [source],
      onTickCapped: () => {
        self.cappedFires++;
      },
      purgeParked: new PurgeParkedPushEvents({
        pushInboxStore: store,
        clock,
        policies: [{ source: AGENT_NOTES_SOURCE, maxAgeMs: PARKED_PUSH_RETENTION_MS }],
        onPurged: () => {},
      }),
    });
  }

  /** Qualified ids a test marks as past their `expiresAt`; the fake catalog's `listExpired` returns exactly the indexed ones among them. */
  readonly expired = new Set<string>();

  /**
   * Phase 3 lifecycle ports for ForgetAllNotes / ExpireStaleNotes: the REAL RuntimeNotePusher (push + dropUpsertsForPrefix) over the
   * real ingest use case and this harness's store, so expiry, forget-all and member removal all reach the inbox through the one
   * path ForgetNote uses. Fakes only at the catalog and inbox-status ports (indexed docs = `docs`; waiting rows = `rows`).
   */
  lifecyclePorts() {
    const self = this;
    const REF = AGENT_NOTES_CONTAINER_REF;
    const pusher = new RuntimeNotePusher(this.ingestSourced, () => new Date(this.nowMs));
    const visibility = (key: string): "org" | "private" | "group" => ([...self.applied].reverse().find((a) => a.containerRef === REF && a.sourceId === key)?.visibility as "org" | "private" | "group" | undefined) ?? "org";
    const indexed = (): string[] => [...self.docs.keys()].filter((q) => q.startsWith(`${REF}:`)).map((q) => q.slice(REF.length + 1));
    const inbox = {
      pendingCount: async (_t: string, prefix?: string) => self.rowsFor(REF).filter((r) => !self.isParked(r) && (prefix === undefined || pushRowSourceId(r).startsWith(prefix))).length,
      statusOf: async (_t: string, id: string) => {
        const rows = self.rowsFor(REF, id);
        return rows.length === 0 ? { state: "none" as const } : rows.some((r) => !self.isParked(r)) ? { state: "pending" as const } : { state: "parked" as const };
      },
    };
    const catalog = {
      list: async (_t: string, q: { authorUuid?: string; limit: number }) => ({
        items: indexed().filter((k) => q.authorUuid === undefined || k.startsWith(`${q.authorUuid}/`)).sort().slice(0, q.limit).map((k) => ({ sourceId: k, title: "", updatedAt: "", visibility: visibility(k) })),
        hasMore: false,
      }),
      listExpired: async (_t: string, q: { limit: number }) => ({
        items: indexed().filter((k) => self.expired.has(self.qualified(REF, k))).sort().slice(0, q.limit).map((k) => ({ sourceId: k, visibility: visibility(k), expiresAt: "2026-01-01T00:00:00Z" })),
        hasMore: false,
      }),
    };
    return { pusher, pending: pusher, inbox, catalog } as never as { pusher: RuntimeNotePusher; pending: RuntimeNotePusher; inbox: any; catalog: any };
  }

  qualified = (containerRef: string, key: string): string => `${containerRef}:${key}`;
  advance(ms: number): void {
    this.nowMs += ms;
  }
  async tick(): Promise<void> {
    this.claimedThisTick = [];
    await this.deliver.execute();
  }
  rowsFor(containerRef: string, key?: string): PushInboxRow[] {
    return [...this.rows.values()].filter((r) => r.containerRef === containerRef && (key === undefined || pushRowSourceId(r) === key));
  }
  isParked = (r: PushInboxRow): boolean => r.nextAttemptAt === PARKED_NEXT_ATTEMPT_AT;
}

export const upsertEvent = (key: string, tag: string): SyncEvent => ({
  type: "upsert",
  document: { sourceId: key, sourceUrl: null, title: null, content: tag, format: "plaintext", assertedAt: "2026-01-01T00:00:00.000Z", metadata: {} },
});
export const deleteEvent = (key: string): SyncEvent => ({ type: "delete", sourceId: key });
