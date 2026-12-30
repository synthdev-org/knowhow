// ReconcileGroupNotes (plan-memory-groups.md G3, D4, MG-R7): the hygiene half of group deletion. Deleting a group already revoked every
// reader (its membership rows are gone, so no viewer holds the id); this job rewrites the orphaned `group` notes to `private` so their
// author keeps them as ordinary private notes. It is NOT the revocation, and a failure leaves notes unreadable, never widened: the revert
// target is `private` only. Writer-side (no viewer); the new document goes through the SAME NotePusher path as every note write.
// Idempotent and resumable: bounded per tick by `batch` and the inbox room, paged by a keyset cursor the scheduler carries between ticks.
import type { GroupDirectory, NoteCatalog, NoteInboxStatus, NotePusher } from "../domain/ports.js";
import { noopGroupReconcileMetrics, type GroupReconcileMetrics, type GroupReconcileOutcome } from "../domain/notes-metrics.js";
import { noteScopesOfStored } from "../domain/scope.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, ownerSubjectOf, type NotesLimits, type NotesLogger } from "./config.js";

export interface ReconcileInput {
  tenantId: string;
  /** Max notes reverted by this run. */
  batch: number;
  /** Continuation from a previous run; absent starts from the beginning. */
  cursor?: string;
}
export interface ReconcileOutcome {
  outcome: GroupReconcileOutcome;
  scanned: number;
  reverted: number;
  failed: number;
  /** Orphans seen in this run (reverted or not). */
  orphans?: number;
  /** Where the next run continues; absent when this run reached the end (the next run starts over). */
  cursor?: string;
}
export interface ReconcileGroupNotesDeps {
  pusher: NotePusher;
  catalog: NoteCatalog;
  inbox: NoteInboxStatus;
  groups: GroupDirectory;
  limits?: NotesLimits;
  metrics?: GroupReconcileMetrics;
  logger?: NotesLogger;
}

const PAGE = 100;
const authorOf = (sourceId: string): string => sourceId.slice(0, sourceId.indexOf("/"));

export class ReconcileGroupNotes {
  private readonly limits: NotesLimits;
  private readonly metrics: GroupReconcileMetrics;
  private readonly logger: NotesLogger;
  constructor(private readonly deps: ReconcileGroupNotesDeps) {
    this.limits = deps.limits ?? DEFAULT_NOTES_LIMITS;
    this.metrics = deps.metrics ?? noopGroupReconcileMetrics;
    this.logger = deps.logger ?? noopLogger;
  }

  /** One orphan back to private. False when it was skipped (already queued, or gone) or the push failed. */
  private async revert(tenantId: string, sourceId: string): Promise<"reverted" | "skipped" | "failed"> {
    const { inbox, catalog, pusher } = this.deps;
    if ((await inbox.statusOf(tenantId, sourceId)).state === "pending") return "skipped"; // the author's own newer write (or an earlier revert) waits
    // Read as the author (the owner arm of the viewer predicate); a note gone or already not visible to its owner is nothing to revert.
    const stored = await catalog.readBody(tenantId, sourceId, authorOf(sourceId));
    if (!stored || stored.visibility !== "group") return "skipped";
    // Re-check after the read, as ShareNote does: a write enqueued meanwhile must not be superseded by this stale body (shortcut: no per-key lock).
    if ((await inbox.statusOf(tenantId, sourceId)).state === "pending") return "skipped";
    try {
      await pusher.push(tenantId, {
        type: "upsert",
        sourceId,
        title: stored.title,
        content: stored.content,
        format: "markdown",
        scopes: noteScopesOfStored(stored.content),
        visibility: "private",
        ownerSubject: ownerSubjectOf(authorOf(sourceId)),
        ...(stored.expiresAt !== undefined && { expiresAt: stored.expiresAt }),
      });
    } catch (error) {
      this.logger.warn("agent_notes.group_reconcile_revert_failed", { tenantId, error_kind: error instanceof Error ? error.name : "unknown" });
      return "failed";
    }
    return "reverted";
  }

  async execute(input: ReconcileInput): Promise<ReconcileOutcome> {
    const result: ReconcileOutcome = { outcome: "ok", scanned: 0, reverted: 0, failed: 0, orphans: 0 };
    try {
      const room = this.limits.inboxMax - (await this.deps.inbox.pendingCount(input.tenantId));
      const budget = Math.min(input.batch, room);
      let cursor = input.cursor;
      for (;;) {
        const page = await this.deps.catalog.listGroupNotes(input.tenantId, { limit: PAGE, ...(cursor !== undefined && { cursor }) });
        if (!(await this.revertOrphans(input.tenantId, page.items, result, budget))) {
          // Out of room or batch: stop here and resume at the start of this page (reverted rows may still show until the inbox drains; pending ones are skipped).
          result.outcome = "partial";
          return this.finish(input, result, cursor);
        }
        cursor = page.cursor;
        if (!page.hasMore || cursor === undefined) break;
      }
      if (result.failed > 0) result.outcome = result.reverted > 0 ? "partial" : "error";
      return this.finish(input, result, undefined);
    } catch (error) {
      // The catalog, the inbox or the directory failed: nothing is changed on a directory error (never treated as "gone"); the next run retries.
      result.outcome = "error";
      this.logger.warn("agent_notes.group_reconcile_failed", { tenantId: input.tenantId, error_kind: error instanceof Error ? error.name : "unknown" });
      return this.finish(input, result, input.cursor);
    }
  }

  /** Reverts the page's orphaned notes; false when the budget ran out first. */
  private async revertOrphans(tenantId: string, items: readonly { groupId: string; sourceId: string }[], result: ReconcileOutcome, budget: number): Promise<boolean> {
    // The directory is asked AFTER the page is read, for exactly these ids: a group created meanwhile cannot make its fresh notes look orphaned.
    const live = await this.deps.groups.existing(tenantId, [...new Set(items.map((i) => i.groupId))]);
    const orphans = items.filter((i) => !live.has(i.groupId));
    result.scanned += items.length;
    result.orphans = (result.orphans ?? 0) + orphans.length;
    for (const o of orphans) {
      if (result.reverted + result.failed >= budget) return false;
      const r = await this.revert(tenantId, o.sourceId);
      if (r === "reverted") result.reverted++;
      else if (r === "failed") result.failed++;
    }
    return true;
  }

  private finish(input: ReconcileInput, result: ReconcileOutcome, cursor: string | undefined): ReconcileOutcome {
    this.metrics.run(result.outcome);
    // An errored run saw an unknown number of orphans: leave the last good reading in place.
    if (result.outcome !== "error") this.metrics.orphansPending(input.tenantId, Math.max(0, (result.orphans ?? 0) - result.reverted));
    if (result.failed > 0) this.logger.warn("agent_notes.group_reconcile_failed_notes", { tenantId: input.tenantId, failed: result.failed, scanned: result.scanned });
    if (result.reverted > 0) {
      this.metrics.reverted(result.reverted);
      this.logger.info("agent_notes.group_reconcile", { tenantId: input.tenantId, reverted: result.reverted, failed: result.failed, scanned: result.scanned });
    }
    return cursor !== undefined ? { ...result, cursor } : result;
  }
}
