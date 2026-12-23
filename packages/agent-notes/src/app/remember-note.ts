// RememberNote (R2-R4, R10-R16, R19-R20b, D6, D12, D18): validate, render, enforce volume caps, make exactly
// one runtime call. Same author + same key replaces the note; there is no per-key rewrite limit.
import { parseNoteFields, validateKey, validateTitle } from "../domain/grammar.js";
import { estimateTokens } from "../domain/estimate-tokens.js";
import type { NoteCatalog, NoteInboxStatus, NotePusher } from "../domain/ports.js";
import { renderNote } from "../domain/render-note.js";
import { noteScopesFor } from "../domain/scope.js";
import { checkNoSecrets } from "../domain/secret-tripwire.js";
import { fail, ok, type Result } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, noteSourceId, type NotesLimits, type NotesLogger } from "./config.js";

export interface RememberInput {
  tenantId: string;
  authorUuid: string;
  /** From the resolved key (D14); re-validated here with the title grammar. */
  authorDisplayName: string;
  key: string;
  /** The parsed JSON request body (untrusted). */
  payload: unknown;
}
export interface RememberResult {
  status: "accepted";
  key: string;
}

export interface RememberNoteDeps {
  pusher: NotePusher;
  catalog: NoteCatalog;
  inbox: NoteInboxStatus;
  limits?: NotesLimits;
  now?: () => number;
  logger?: NotesLogger;
}

interface CachedCount {
  at: number;
  value: number;
}

const MAX_FORGET_CANDIDATES = 5;
const MAX_CACHE_ENTRIES = 1000;

export class RememberNote {
  private readonly limits: NotesLimits;
  private readonly now: () => number;
  private readonly logger: NotesLogger;
  private readonly counts = new Map<string, CachedCount>();

  constructor(private readonly deps: RememberNoteDeps) {
    this.limits = deps.limits ?? DEFAULT_NOTES_LIMITS;
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger ?? noopLogger;
  }

  async execute(input: RememberInput): Promise<Result<RememberResult>> {
    const { tenantId, authorUuid } = input;
    const key = validateKey(input.key);
    if (!key.ok) return key;
    const display = validateTitle(input.authorDisplayName, "author_display_name");
    if (!display.ok) return display;
    const parsed = parseNoteFields(input.payload, authorUuid, this.limits.caps);
    if (!parsed.ok) return parsed;
    const fields = parsed.value;
    const secret = checkNoSecrets({ ...fields, key: key.value });
    if (!secret.ok) {
      this.logger.warn("agent_notes.secret_rejected", { tenantId, author: authorUuid, field: secret.error.kind === "possible_secret" ? secret.error.field : undefined });
      return secret;
    }
    const rendered = renderNote({ key: key.value, authorUuid, authorDisplayName: display.value, fields });
    // R20a: a note that would not render to one chunk is refused, never split (the fence must stay whole).
    if (estimateTokens(rendered.content) > this.limits.chunkTokenBudget) {
      return fail({ kind: "too_large", field: "body", message: "note is too large to index as a single chunk; shorten the body, paths or disputes" });
    }

    const sourceId = noteSourceId(authorUuid, key.value);
    const guarded = await this.guarded(async (): Promise<Result<null>> => {
      for (const ref of fields.disputes) {
        if (!(await this.deps.catalog.exists(tenantId, ref))) return fail({ kind: "disputed_not_found", field: "disputes", ref });
      }
      return this.checkVolume(tenantId, authorUuid, sourceId);
    });
    if (!guarded.ok) return guarded;

    const pushed = await this.guarded(async () => {
      await this.deps.pusher.push(tenantId, {
        type: "upsert",
        sourceId,
        title: rendered.title,
        content: rendered.content,
        format: "markdown",
        scopes: noteScopesFor(fields.repo),
      });
      return ok(null);
    });
    if (!pushed.ok) {
      this.logger.warn("agent_notes.push_failed", { tenantId, author: authorUuid, key: key.value });
      return pushed;
    }
    this.logger.info("agent_notes.write", { tenantId, author: authorUuid, key: key.value, operation: "remember" });
    return ok({ status: "accepted", key: key.value });
  }

  /** Remote calls fail as a typed `unavailable`, never as a thrown error (rule 12). */
  private async guarded<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      return await fn();
    } catch {
      return fail({ kind: "unavailable", retryAfterS: this.limits.retryAfterS, retryable: true });
    }
  }

  private async checkVolume(tenantId: string, authorUuid: string, sourceId: string): Promise<Result<null>> {
    const { inbox, catalog } = this.deps;
    const pending = await inbox.pendingCount(tenantId);
    if (pending >= this.limits.inboxMax) {
      this.logger.warn("agent_notes.inbox_backlog", { tenantId, pending });
      return fail({ kind: "inbox_backlog", retryAfterS: this.limits.retryAfterS });
    }
    // A key the caller already has (indexed, or its upsert still pending) is never rejected by a cap (R19).
    if (await catalog.exists(tenantId, sourceId)) return ok(null);
    if ((await inbox.statusOf(tenantId, sourceId)).state === "pending") return ok(null);

    const tenantCount = (await this.cachedCount(`t:${tenantId}`, () => catalog.count(tenantId))) + pending;
    // The author's own waiting upserts count too (R19a), or a lagging drain lets them exceed the cap by up to the inbox max.
    const authorCount =
      (await this.cachedCount(`a:${tenantId}:${authorUuid}`, () => catalog.count(tenantId, authorUuid))) +
      (await inbox.pendingCount(tenantId, `${authorUuid}/`));
    const code = tenantCount >= this.limits.tenantCap ? "note_limit_reached" : authorCount >= this.limits.authorCap ? "author_limit_reached" : null;
    if (!code) return ok(null);

    this.logger.warn("agent_notes.limit_reached", { tenantId, author: authorUuid, code });
    return fail({ kind: "limit_reached", code, forgetCandidates: await this.forgetCandidates(tenantId, authorUuid) });
  }

  private async forgetCandidates(tenantId: string, authorUuid: string): Promise<string[]> {
    const page = await this.deps.catalog.list(tenantId, { authorUuid, order: "oldest", limit: MAX_FORGET_CANDIDATES });
    return page.items.slice(0, MAX_FORGET_CANDIDATES).map((i) => i.sourceId.slice(authorUuid.length + 1));
  }

  private async cachedCount(cacheKey: string, load: () => Promise<number>): Promise<number> {
    const now = this.now();
    const hit = this.counts.get(cacheKey);
    if (hit && now - hit.at < this.limits.countCacheTtlMs) return hit.value;
    const value = await load();
    if (this.counts.size >= MAX_CACHE_ENTRIES) {
      for (const [k, v] of this.counts) if (now - v.at >= this.limits.countCacheTtlMs) this.counts.delete(k);
      if (this.counts.size >= MAX_CACHE_ENTRIES) this.counts.clear();
    }
    this.counts.set(cacheKey, { at: now, value });
    return value;
  }
}
