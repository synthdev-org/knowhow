// RememberNote (R2-R4, R10-R16, R19-R20b, D6, D12, D18): validate, render, enforce volume caps, make exactly
// one runtime call. Same author + same key replaces the note; there is no per-key rewrite limit.
import { parseNoteFields, validateKey, validateTitle } from "../domain/grammar.js";
import { estimateTokens } from "../domain/estimate-tokens.js";
import type { NoteCatalog, NoteInboxStatus, NotePusher, TenantNoteSettings } from "../domain/ports.js";
import { renderNote } from "../domain/render-note.js";
import { noteScopesFor } from "../domain/scope.js";
import { checkNoSecrets } from "../domain/secret-tripwire.js";
import { fail, ok, type NoteVisibility, type Result } from "../domain/types.js";
import { noopNotesMetrics, type NotesMetrics } from "../domain/notes-metrics.js";
import { ShareNote } from "./share-note.js";
import { DAY_MS, DEFAULT_NOTES_LIMITS, MAX_TTL_DAYS, noopLogger, noteSourceId, ownerSubjectOf, type NotesLimits, type NotesLogger } from "./config.js";

export interface RememberInput {
  tenantId: string;
  authorUuid: string;
  /** From the resolved key (D14); re-validated here with the title grammar. */
  authorDisplayName: string;
  key: string;
  /** The parsed JSON request body (untrusted). */
  payload: unknown;
  /** Optional (P2-01 rule 9): honoured only when the private flag is on; an explicit `org` on an existing private note shares it. */
  visibility?: NoteVisibility;
  /** Optional lifetime in days (positive integer, at most MAX_TTL_DAYS); overrides `limits.defaultTtlDays`. Metadata only, never in the note body. */
  ttlDays?: number;
}
export interface RememberResult {
  status: "accepted";
  key: string;
  visibility: NoteVisibility;
  /** True when the key already had a note (indexed or still pending) and this write replaced it: remember is idempotent by key. */
  replaced: boolean;
  /** ISO 8601 expiry this write set (explicit or default ttl); absent when the note does not expire. For logs. */
  expiresAt?: string;
}

export interface RememberNoteDeps {
  pusher: NotePusher;
  catalog: NoteCatalog;
  inbox: NoteInboxStatus;
  limits?: NotesLimits;
  metrics?: NotesMetrics;
  /** Per-tenant default ttl; beats `limits.defaultTtlDays`, loses to an explicit ttlDays. A failing resolver falls back to the env default. */
  tenantSettings?: TenantNoteSettings;
  now?: () => number;
  logger?: NotesLogger;
}

interface CachedCount {
  at: number;
  value: number;
}

interface Prepared {
  key: string;
  fields: ReturnType<typeof parseNoteFields> extends Result<infer F> ? F : never;
  rendered: ReturnType<typeof renderNote>;
  ttl: number | undefined;
  tenantTtl: number | undefined;
}

function validTtl(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_TTL_DAYS;
}

function validateHead(input: RememberInput): Result<{ key: string; display: string }> {
  const key = validateKey(input.key);
  if (!key.ok) return key;
  const display = validateTitle(input.authorDisplayName, "author_display_name");
  if (!display.ok) return display;
  if (input.ttlDays !== undefined && !validTtl(input.ttlDays)) {
    return fail({ kind: "validation", field: "ttlDays", message: `ttlDays must be an integer from 1 to ${MAX_TTL_DAYS}` });
  }
  return ok({ key: key.value, display: display.value });
}

/** Omitted keeps the stored value (new notes private); an explicit value is honoured, and org on a stored private note goes through share. */
function resolveVisibility(requested: NoteVisibility | undefined, stored: NoteVisibility | undefined): NoteVisibility {
  return requested ?? stored ?? "private";
}

function ttlSource(explicit: number | undefined, tenant: number | undefined, effective: number | undefined): "explicit" | "tenant" | "default" | "none" {
  if (explicit !== undefined) return "explicit";
  if (tenant !== undefined) return "tenant";
  return effective !== undefined ? "default" : "none";
}

/** Accepted capture proposals (`knowhow-axi proposals accept`) are written under this key prefix (plan D9). */
export const CAPTURE_KEY_PREFIX = "capture/";
const MAX_FORGET_CANDIDATES = 5;
const MAX_CACHE_ENTRIES = 1000;

export class RememberNote {
  private readonly limits: NotesLimits;
  private readonly now: () => number;
  private readonly logger: NotesLogger;
  private readonly share: ShareNote;
  private readonly counts = new Map<string, CachedCount>();

  constructor(private readonly deps: RememberNoteDeps) {
    this.limits = deps.limits ?? DEFAULT_NOTES_LIMITS;
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger ?? noopLogger;
    this.share = new ShareNote({ ...deps, now: this.now, logger: this.logger });
  }

  /** Validate, render and size-check; no remote write. */
  private async prepare(input: RememberInput): Promise<Result<Prepared>> {
    const { tenantId, authorUuid } = input;
    const head = validateHead(input);
    if (!head.ok) return head;
    const { key, display } = head.value;
    if (key.startsWith(CAPTURE_KEY_PREFIX) && !(await this.captureAllowed(tenantId))) {
      this.logger.warn("agent_notes.capture_disabled", { tenantId, author: authorUuid });
      return fail({ kind: "capture_disabled" });
    }
    const tenantTtl = input.ttlDays === undefined ? await this.tenantTtl(tenantId) : undefined;
    const ttl = input.ttlDays ?? tenantTtl ?? this.limits.defaultTtlDays;
    const parsed = parseNoteFields(input.payload, authorUuid, this.limits.caps);
    if (!parsed.ok) return parsed;
    const fields = parsed.value;
    const secret = checkNoSecrets({ ...fields, key });
    if (!secret.ok) {
      this.logger.warn("agent_notes.secret_rejected", { tenantId, author: authorUuid, field: secret.error.kind === "possible_secret" ? secret.error.field : undefined });
      return secret;
    }
    const rendered = renderNote({ key, authorUuid, authorDisplayName: display, fields });
    // R20a: a note that would not render to one chunk is refused, never split (the fence must stay whole).
    if (estimateTokens(rendered.content) > this.limits.chunkTokenBudget) {
      return fail({ kind: "too_large", field: "body", message: "note is too large to index as a single chunk; shorten the body, paths or disputes" });
    }
    return ok({ key, fields, rendered, ttl, tenantTtl });
  }

  /** Disputed refs must exist and the volume caps must hold. */
  private checkWrite(tenantId: string, authorUuid: string, sourceId: string, disputes: readonly string[]): Promise<Result<null>> {
    return this.guarded(async (): Promise<Result<null>> => {
      for (const ref of disputes) {
        if (!(await this.deps.catalog.exists(tenantId, ref, authorUuid))) return fail({ kind: "disputed_not_found", field: "disputes", ref });
      }
      return this.checkVolume(tenantId, authorUuid, sourceId);
    });
  }

  async execute(input: RememberInput): Promise<Result<RememberResult>> {
    const { tenantId, authorUuid } = input;
    const prep = await this.prepare(input);
    if (!prep.ok) return prep;
    const { key, fields, rendered, ttl, tenantTtl } = prep.value;
    const sourceId = noteSourceId(authorUuid, key);
    const guarded = await this.checkWrite(tenantId, authorUuid, sourceId, fields.disputes);
    if (!guarded.ok) return guarded;

    // The flag only decides NEW notes. A rewrite keeps the stored visibility, so rolling the flag back can
    // never publish an existing private note (the upsert overwrites the column).
    const existing = await this.lookupExisting(tenantId, authorUuid, sourceId);
    if (!existing.ok) return existing;
    const { stored, pending } = existing.value;
    const visibility = resolveVisibility(input.visibility, stored?.visibility);
    const sharing = stored?.visibility === "private" && visibility === "org";
    // Computed on every write, so a rewrite restarts the clock; with no ttl and no default the field is absent (the store keeps any stored expiry).
    const expiresAt = this.expiryOf(ttl);
    const pushed = await this.guarded(() => this.pushNote({ tenantId, authorUuid, key, sourceId, rendered, repo: fields.repo, visibility, sharing, expiresAt }));
    if (!pushed.ok) {
      this.logger.warn("agent_notes.push_failed", { tenantId, author: authorUuid, key, visibility, errorClass: "push_failed" });
      return pushed;
    }
    this.recordWrite({ tenantId, authorUuid, key, visibility, sharing, expiresAt, ttlSrc: ttlSource(input.ttlDays, tenantTtl, ttl) });
    return ok({ status: "accepted", key, visibility, replaced: stored !== null || pending, ...(expiresAt !== undefined && { expiresAt }) });
  }

  private recordWrite(w: { tenantId: string; authorUuid: string; key: string; visibility: NoteVisibility; sharing: boolean; expiresAt: string | undefined; ttlSrc: ReturnType<typeof ttlSource> }): void {
    const metrics = this.deps.metrics ?? noopNotesMetrics;
    if (w.sharing) metrics.shared("share", "applied");
    metrics.ttlApplied(w.ttlSrc);
    if (w.key.startsWith(CAPTURE_KEY_PREFIX)) metrics.captureAccepted();
    this.logger.info("agent_notes.write", { tenantId: w.tenantId, author: w.authorUuid, key: w.key, operation: "remember", visibility: w.visibility, ...(w.expiresAt !== undefined && { expires_at: w.expiresAt }) });
  }

  private lookupExisting(tenantId: string, authorUuid: string, sourceId: string) {
    return this.guarded(async () =>
      ok({ stored: await this.deps.catalog.find(tenantId, sourceId, authorUuid), pending: (await this.deps.inbox.statusOf(tenantId, sourceId)).state === "pending" }),
    );
  }

  private expiryOf(ttl: number | undefined): string | undefined {
    return ttl === undefined ? undefined : new Date(this.now() + ttl * DAY_MS).toISOString();
  }

  private async pushNote(p: {
    tenantId: string;
    authorUuid: string;
    key: string;
    sourceId: string;
    rendered: Prepared["rendered"];
    repo: Prepared["fields"]["repo"];
    visibility: NoteVisibility;
    sharing: boolean;
    expiresAt: string | undefined;
  }): Promise<Result<null>> {
    const doc = { title: p.rendered.title, content: p.rendered.content, scopes: noteScopesFor(p.repo) };
    if (p.sharing) await this.share.publish(p.tenantId, p.authorUuid, p.key, doc, "org", p.expiresAt);
    else {
      await this.deps.pusher.push(p.tenantId, { type: "upsert", sourceId: p.sourceId, ...doc, format: "markdown", visibility: p.visibility, ownerSubject: ownerSubjectOf(p.authorUuid), ...(p.expiresAt !== undefined && { expiresAt: p.expiresAt }) });
    }
    return ok(null);
  }

  /** Fails closed: a missing or failing setting store must not let a capture note through once an admin may have switched it off. No store wired = no setting = allowed. */
  private async captureAllowed(tenantId: string): Promise<boolean> {
    if (!this.deps.tenantSettings) return true;
    try {
      return await this.deps.tenantSettings.captureAllowed(tenantId);
    } catch {
      return false;
    }
  }

  /** A tenant setting must never fail a write: any error (or an out-of-range value) falls back to the env default. */
  private async tenantTtl(tenantId: string): Promise<number | undefined> {
    if (!this.deps.tenantSettings) return undefined;
    try {
      const d = await this.deps.tenantSettings.defaultTtlDays(tenantId);
      if (d === undefined) return undefined;
      if (validTtl(d)) return d;
      (this.deps.metrics ?? noopNotesMetrics).ttlFallback("out_of_range");
      this.logger.warn("agent_notes.tenant_ttl_out_of_range", { tenantId });
      return undefined;
    } catch {
      (this.deps.metrics ?? noopNotesMetrics).ttlFallback("error");
      this.logger.warn("agent_notes.tenant_ttl_failed", { tenantId, errorClass: "tenant_ttl_failed" });
      return undefined;
    }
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
    if (await catalog.exists(tenantId, sourceId, authorUuid)) return ok(null);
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
    const page = await this.deps.catalog.list(tenantId, { viewer: authorUuid, authorUuid, order: "oldest", limit: MAX_FORGET_CANDIDATES });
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
