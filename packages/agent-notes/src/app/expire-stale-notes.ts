// ExpireStaleNotes (spec-shared-memory.md Phase 3): one bounded sweep tick. Lists notes past `expiresAt` (writer-side,
// every author) and pushes a delete per note through the SAME NotePusher path as ForgetNote, so inbox ordering and
// supersede hold; it never deletes through DocumentIngest. Idempotent: a replay re-queues the same delete.
import type { NoteCatalog, NoteInboxStatus, NotePusher } from "../domain/ports.js";
import { noopNotesMetrics, type ExpiryDeferReason, type ExpiryErrorStage, type ExpirySweepOutcome, type NotesMetrics } from "../domain/notes-metrics.js";
import type { NoteVisibility } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, type NotesLimits, type NotesLogger } from "./config.js";

export interface ExpireInput {
  tenantId: string;
  /** ISO 8601: notes whose `expiresAt` is at or before this expire. */
  now: string;
  /** Max deletes queued by this tick. */
  batch: number;
}
export interface ExpireOutcome {
  outcome: ExpirySweepOutcome;
  expired: Record<NoteVisibility, number>;
  failed: number;
  /** True when the inbox backlog left no (or less) room, so some expired notes wait for the next tick. */
  deferred: boolean;
  /** Why: the inbox room (R19a) was below the batch, or the batch itself capped the tick. Set iff `deferred`. */
  deferredReason?: ExpiryDeferReason;
}
export interface ExpireStaleNotesDeps {
  pusher: NotePusher;
  catalog: NoteCatalog;
  inbox: NoteInboxStatus;
  limits?: NotesLimits;
  metrics?: NotesMetrics;
  /** Monotonic-enough clock in ms, for the duration metric only. */
  clock?: () => number;
  logger?: NotesLogger;
}

const PAGE = 100;
type FailFn = (stage: ExpiryErrorStage, error: unknown) => void;

export class ExpireStaleNotes {
  private readonly limits: NotesLimits;
  private readonly metrics: NotesMetrics;
  private readonly clock: () => number;
  private readonly logger: NotesLogger;
  constructor(private readonly deps: ExpireStaleNotesDeps) {
    this.limits = deps.limits ?? DEFAULT_NOTES_LIMITS;
    this.metrics = deps.metrics ?? noopNotesMetrics;
    this.clock = deps.clock ?? Date.now;
    this.logger = deps.logger ?? noopLogger;
  }

  /** Queues one delete for an expired note unless one already waits. Returns true when queued. */
  private async queueOne(tenantId: string, item: { sourceId: string; visibility: NoteVisibility }, result: ExpireOutcome, fail: FailFn): Promise<boolean> {
    // A delete already waiting in the inbox is not queued twice.
    if ((await this.deps.inbox.statusOf(tenantId, item.sourceId).catch(() => ({ state: "none" as const }))).state === "pending") return false;
    try {
      await this.deps.pusher.push(tenantId, { type: "delete", sourceId: item.sourceId });
    } catch (error) {
      result.failed++;
      this.metrics.pushError("sweep");
      fail("push", error);
      return false;
    }
    result.expired[item.visibility]++;
    this.metrics.expired(item.visibility);
    const slash = item.sourceId.indexOf("/");
    this.logger.debug?.("agent_notes.expire", { tenantId, author: item.sourceId.slice(0, slash), key: item.sourceId.slice(slash + 1) });
    return true;
  }

  private logSummary(input: ExpireInput, result: ExpireOutcome, durationMs: number, errors: { stage: ExpiryErrorStage; kind: string }[]): void {
    const summary = { tenantId: input.tenantId, expired_private: result.expired.private, expired_org: result.expired.org, failed: result.failed, deferred: result.deferred, duration_ms: durationMs };
    if (result.outcome !== "ok") {
      this.logger.warn("agent_notes.expire_failed", { ...summary, outcome: result.outcome, stages: errors });
    } else if (result.expired.private + result.expired.org > 0) {
      this.logger.info("agent_notes.expire_tenant", summary);
    }
  }

  /** Queues deletes for one page until `full()`; returns how many were queued. */
  private async queuePage(tenantId: string, items: readonly { sourceId: string; visibility: NoteVisibility }[], result: ExpireOutcome, fail: FailFn, budget: number, already: number, defer: () => void): Promise<number> {
    let queued = 0;
    for (const item of items) {
      if (already + queued + result.failed >= budget) {
        defer();
        break;
      }
      if (await this.queueOne(tenantId, item, result, fail)) queued++;
    }
    return queued;
  }

  /** Pages expired notes and queues deletes up to `budget`; returns how many were queued. */
  private async sweep(input: ExpireInput, budget: number, result: ExpireOutcome, fail: FailFn, defer: () => void): Promise<number> {
    let cursor: string | undefined;
    let queued = 0;
    const full = (): boolean => queued + result.failed >= budget;
    for (let more = budget > 0; more; ) {
      const page = await this.deps.catalog.listExpired(input.tenantId, { now: input.now, limit: Math.min(PAGE, budget), ...(cursor !== undefined && { cursor }) });
      queued += await this.queuePage(input.tenantId, page.items, result, fail, budget, queued, defer);
      cursor = page.cursor;
      more = page.hasMore && cursor !== undefined && !full();
      if (page.hasMore && full()) defer();
    }
    return queued;
  }

  async execute(input: ExpireInput): Promise<ExpireOutcome> {
    const started = this.clock();
    const result: ExpireOutcome = { outcome: "ok", expired: { private: 0, org: 0, group: 0 }, failed: 0, deferred: false };
    // First error per stage only: a failing inbox would otherwise log once per note. `kind` is the class name, never the message.
    const errors: { stage: ExpiryErrorStage; kind: string }[] = [];
    const fail: FailFn = (stage, error) => {
      this.metrics.expiryError(stage);
      if (!errors.some((e) => e.stage === stage)) errors.push({ stage, kind: error instanceof Error ? error.name : "unknown" });
    };
    let stage: "backlog" | "catalog" = "backlog";
    try {
      // Never fill the inbox (R19a): the sweep may use only the room left under inboxMax.
      const room = this.limits.inboxMax - (await this.deps.inbox.pendingCount(input.tenantId));
      const budget = Math.min(input.batch, room);
      const defer = (): void => {
        result.deferred = true;
        result.deferredReason = room < input.batch ? "inbox_full" : "batch_cap";
      };
      if (budget < input.batch) defer();
      stage = "catalog";
      const queued = await this.sweep(input, budget, result, fail, defer);
      if (result.failed > 0) result.outcome = queued > 0 ? "partial" : "error";
    } catch (error) {
      // Catalog or backlog read failed: nothing more can be done this tick; the next one retries.
      result.outcome = "error";
      fail(stage, error);
    }
    const durationMs = this.clock() - started;
    this.metrics.expirySweepRun(result.outcome);
    this.metrics.expirySweepDuration(durationMs / 1000);
    if (result.deferredReason !== undefined) this.metrics.expiryDeferred(result.deferredReason);
    this.logSummary(input, result, durationMs, errors);
    return result;
  }
}
