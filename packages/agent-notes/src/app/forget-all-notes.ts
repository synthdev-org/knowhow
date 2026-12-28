// ForgetAllNotes (spec-shared-memory.md Phase 3, D12): bulk-forgets the CALLER's own notes. The author prefix comes only
// from the authenticated authorUuid, never from input. It (1) drops the caller's not-yet-indexed upserts, then (2) pages the
// caller's indexed notes and (3) queues one delete per key through the same NotePusher path as ForgetNote, bounded by the
// inbox room. "accepted" means queued, not erased: deletion happens when the inbox drains. Idempotent; a retry finishes the rest.
import type { NoteCatalog, NoteInboxStatus, NotePendingUpserts, NotePusher } from "../domain/ports.js";
import { noopNotesMetrics, type NotesMetrics, type WriteVia } from "../domain/notes-metrics.js";
import { fail, ok, type Result } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, type NotesLimits, type NotesLogger } from "./config.js";

export interface ForgetAllInput {
  tenantId: string;
  authorUuid: string;
  /** Must be the literal `true`; anything else touches nothing. */
  confirm: unknown;
  /** System use (member removal, R15): queue deletes for the author's PRIVATE notes only; org notes stay. Pending PRIVATE upserts are
   *  dropped (the inbox carries visibility), pending org upserts are kept, so a pending row left on a private note is a delete. */
  privateOnly?: boolean;
  /** Log field only: who asked (default: `member_removal` when `privateOnly`, else `http`). */
  via?: WriteVia;
}
export interface ForgetAllResult {
  status: "accepted";
  /** Deletes queued by THIS call. */
  requested: number;
  /** Not-yet-indexed upserts dropped from the inbox. */
  pendingDropped: number;
  /** Set when the inbox backlog guard (or a push failure) stopped the run early: repeat the same command. */
  remaining?: true;
  retryAfterS?: number;
}
export interface ForgetAllDeps {
  pusher: NotePusher;
  pending: NotePendingUpserts;
  catalog: NoteCatalog;
  inbox: NoteInboxStatus;
  limits?: NotesLimits;
  metrics?: NotesMetrics;
  logger?: NotesLogger;
}

const PAGE = 100;

export class ForgetAllNotes {
  private readonly limits: NotesLimits;
  private readonly metrics: NotesMetrics;
  private readonly logger: NotesLogger;
  constructor(private readonly deps: ForgetAllDeps) {
    this.limits = deps.limits ?? DEFAULT_NOTES_LIMITS;
    this.metrics = deps.metrics ?? noopNotesMetrics;
    this.logger = deps.logger ?? noopLogger;
  }

  async execute(input: ForgetAllInput): Promise<Result<ForgetAllResult>> {
    const { tenantId, authorUuid } = input;
    const source = input.privateOnly === true ? "member_removal" : "user";
    const via = input.via ?? (input.privateOnly === true ? "member_removal" : "http");
    if (input.confirm !== true) {
      this.metrics.forgetAll("denied", source);
      this.logger.warn("agent_notes.forget_all_denied", { tenantId, author: authorUuid, reason: "confirm_required", via });
      return fail({ kind: "confirm_required" });
    }
    const unavailable = (stage: "pending_drop" | "backlog_read" | "push", requested = 0) => {
      this.metrics.forgetAll("error", source);
      this.logger.warn("agent_notes.forget_all_failed", { tenantId, author: authorUuid, stage, requested, via });
      return fail({ kind: "unavailable", retryAfterS: this.limits.retryAfterS, retryable: true });
    };
    let pendingDropped = 0;
    let budget: number;
    let stage: "pending_drop" | "backlog_read" = "pending_drop";
    try {
      pendingDropped = await this.deps.pending.dropUpsertsForAuthor(tenantId, authorUuid, input.privateOnly === true ? "private" : undefined);
      stage = "backlog_read";
      budget = this.limits.inboxMax - (await this.deps.inbox.pendingCount(tenantId));
    } catch {
      return unavailable(stage);
    }
    if (pendingDropped > 0) this.metrics.forgetAllPendingDropped(pendingDropped);
    let requested = 0;
    let remaining = false;
    let pushFailed = false;
    let readFailed = false;
    try {
      let cursor: string | undefined;
      scan: for (;;) {
        const page = await this.deps.catalog.list(tenantId, { viewer: authorUuid, authorUuid, order: "oldest", limit: PAGE, ...(cursor !== undefined && { cursor }) });
        for (const item of page.items) {
          if (input.privateOnly === true && item.visibility !== "private") continue;
          // A delete from an earlier partial run is already waiting: neither queued twice nor counted as remaining.
          if ((await this.deps.inbox.statusOf(tenantId, item.sourceId)).state === "pending") continue;
          if (requested >= budget) { remaining = true; break scan; }
          try {
            await this.deps.pusher.push(tenantId, { type: "delete", sourceId: item.sourceId });
          } catch {
            pushFailed = true;
            remaining = true;
            this.metrics.pushError();
            break scan;
          }
          requested++;
          this.metrics.forgotten(item.visibility);
        }
        if (!page.hasMore || page.cursor === undefined) break;
        cursor = page.cursor;
      }
    } catch {
      // A catalog or status read failed mid-run; what was queued stands, a retry finishes the rest.
      remaining = true;
      readFailed = !pushFailed;
      pushFailed = pushFailed || requested === 0;
    }
    if (pushFailed && requested === 0) return unavailable(readFailed ? "backlog_read" : "push");
    this.metrics.forgetAll(remaining ? "partial" : "ok", source);
    this.metrics.forgetAllRequested(requested);
    this.logger.info("agent_notes.write", { tenantId, author: authorUuid, operation: "forget_all", requested, pendingDropped, remaining, via });
    return ok({ status: "accepted", requested, pendingDropped, ...(remaining && { remaining: true as const, retryAfterS: this.limits.retryAfterS }) });
  }
}
