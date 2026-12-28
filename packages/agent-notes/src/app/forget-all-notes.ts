// ForgetAllNotes (spec-shared-memory.md Phase 3, D12): bulk-forgets the CALLER's own notes. The author prefix comes only
// from the authenticated authorUuid, never from input. It (1) drops the caller's not-yet-indexed upserts, then (2) pages the
// caller's indexed notes and (3) queues one delete per key through the same NotePusher path as ForgetNote, bounded by the
// inbox room. "accepted" means queued, not erased: deletion happens when the inbox drains. Idempotent; a retry finishes the rest.
import type { NoteCatalog, NoteInboxStatus, NotePendingUpserts, NotePusher } from "../domain/ports.js";
import { noopNotesMetrics, type NotesMetrics, type WriteVia } from "../domain/notes-metrics.js";
import { fail, ok, type NoteVisibility, type Result } from "../domain/types.js";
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

interface ScanResult {
  requested: number;
  remaining: boolean;
  pushFailed: boolean;
  readFailed: boolean;
}

interface Ctx {
  tenantId: string;
  authorUuid: string;
  source: "member_removal" | "user";
  via: WriteVia;
}

function contextOf(input: ForgetAllInput): Ctx {
  const priv = input.privateOnly === true;
  return { tenantId: input.tenantId, authorUuid: input.authorUuid, source: priv ? "member_removal" : "user", via: input.via ?? (priv ? "member_removal" : "http") };
}

export class ForgetAllNotes {
  private readonly limits: NotesLimits;
  private readonly metrics: NotesMetrics;
  private readonly logger: NotesLogger;
  constructor(private readonly deps: ForgetAllDeps) {
    this.limits = deps.limits ?? DEFAULT_NOTES_LIMITS;
    this.metrics = deps.metrics ?? noopNotesMetrics;
    this.logger = deps.logger ?? noopLogger;
  }

  private unavailable(ctx: Ctx, stage: "pending_drop" | "backlog_read" | "push", requested = 0): Result<ForgetAllResult> {
    this.metrics.forgetAll("error", ctx.source);
    this.logger.warn("agent_notes.forget_all_failed", { tenantId: ctx.tenantId, author: ctx.authorUuid, stage, requested, via: ctx.via });
    return fail({ kind: "unavailable", retryAfterS: this.limits.retryAfterS, retryable: true });
  }

  /** One note: skipped, queued, or the reason the run must stop. */
  private async queueItem(input: ForgetAllInput, item: { sourceId: string; visibility: NoteVisibility }, requested: number, budget: number): Promise<"skip" | "queued" | "budget" | "push_failed"> {
    if (input.privateOnly === true && item.visibility !== "private") return "skip";
    // A delete from an earlier partial run is already waiting: neither queued twice nor counted as remaining.
    if ((await this.deps.inbox.statusOf(input.tenantId, item.sourceId)).state === "pending") return "skip";
    if (requested >= budget) return "budget";
    try {
      await this.deps.pusher.push(input.tenantId, { type: "delete", sourceId: item.sourceId });
    } catch {
      this.metrics.pushError();
      return "push_failed";
    }
    this.metrics.forgotten(item.visibility);
    return "queued";
  }

  /** Pages the author's notes and queues one delete each, up to `budget`. Never throws; failures are reported in the result. */
  private async queueDeletes(input: ForgetAllInput, budget: number): Promise<ScanResult> {
    const { tenantId, authorUuid } = input;
    const res: ScanResult = { requested: 0, remaining: false, pushFailed: false, readFailed: false };
    try {
      let cursor: string | undefined;
      for (;;) {
        const page = await this.deps.catalog.list(tenantId, { viewer: authorUuid, authorUuid, order: "oldest", limit: PAGE, ...(cursor !== undefined && { cursor }) });
        for (const item of page.items) {
          const outcome = await this.queueItem(input, item, res.requested, budget);
          if (outcome === "queued") res.requested++;
          else if (outcome !== "skip") {
            res.remaining = true;
            res.pushFailed = outcome === "push_failed";
            return res;
          }
        }
        if (!page.hasMore || page.cursor === undefined) return res;
        cursor = page.cursor;
      }
    } catch {
      // A catalog or status read failed mid-run; what was queued stands, a retry finishes the rest.
      res.remaining = true;
      res.readFailed = !res.pushFailed;
      res.pushFailed = res.pushFailed || res.requested === 0;
      return res;
    }
  }

  async execute(input: ForgetAllInput): Promise<Result<ForgetAllResult>> {
    const { tenantId, authorUuid } = input;
    const ctx = contextOf(input);
    const { source, via } = ctx;
    if (input.confirm !== true) {
      this.metrics.forgetAll("denied", source);
      this.logger.warn("agent_notes.forget_all_denied", { tenantId, author: authorUuid, reason: "confirm_required", via });
      return fail({ kind: "confirm_required" });
    }
    let pendingDropped = 0;
    let budget: number;
    let stage: "pending_drop" | "backlog_read" = "pending_drop";
    try {
      pendingDropped = await this.deps.pending.dropUpsertsForAuthor(tenantId, authorUuid, input.privateOnly === true ? "private" : undefined);
      stage = "backlog_read";
      budget = this.limits.inboxMax - (await this.deps.inbox.pendingCount(tenantId));
    } catch {
      return this.unavailable(ctx, stage);
    }
    if (pendingDropped > 0) this.metrics.forgetAllPendingDropped(pendingDropped);
    const { requested, remaining, pushFailed, readFailed } = await this.queueDeletes(input, budget);
    if (pushFailed && requested === 0) return this.unavailable(ctx, readFailed ? "backlog_read" : "push");
    return this.accepted(ctx, requested, pendingDropped, remaining);
  }

  private accepted(ctx: Ctx, requested: number, pendingDropped: number, remaining: boolean): Result<ForgetAllResult> {
    this.metrics.forgetAll(remaining ? "partial" : "ok", ctx.source);
    this.metrics.forgetAllRequested(requested);
    this.logger.info("agent_notes.write", { tenantId: ctx.tenantId, author: ctx.authorUuid, operation: "forget_all", requested, pendingDropped, remaining, via: ctx.via });
    return ok({ status: "accepted", requested, pendingDropped, ...(remaining && { remaining: true as const, retryAfterS: this.limits.retryAfterS }) });
  }
}
