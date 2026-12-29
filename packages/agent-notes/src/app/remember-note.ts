// RememberNote (R2-R4, R10-R16, R19-R20b, D6, D12, D18): validate, render, enforce volume caps, make exactly
// one runtime call. Same author + same key replaces the note; there is no per-key rewrite limit.
import { parseNoteFields, validateKey, validateTitle } from "../domain/grammar.js";
import { estimateTokens } from "../domain/estimate-tokens.js";
import type { GroupMembership, NoteCatalog, NoteInboxStatus, NotePusher, TenantNoteSettings } from "../domain/ports.js";
import { renderNote } from "../domain/render-note.js";
import { noteScopesFor } from "../domain/scope.js";
import { checkNoSecrets } from "../domain/secret-tripwire.js";
import { fail, ok, type NoteVisibility, type Result } from "../domain/types.js";
import { noopNotesMetrics, type NotesMetrics } from "../domain/notes-metrics.js";
import { resolveGroupRef } from "../domain/group-ref.js";
import { ShareNote, shareDirection, type Audience } from "./share-note.js";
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
  /** The target group (an id, or the name of one of the caller's own groups) when `visibility` is `group`. Resolved against the caller's own groups only. */
  group?: string;
  /** Optional lifetime in days (positive integer, at most MAX_TTL_DAYS); overrides `limits.defaultTtlDays`. Metadata only, never in the note body. */
  ttlDays?: number;
}
export interface RememberResult {
  status: "accepted";
  key: string;
  visibility: NoteVisibility;
  /** Set iff `visibility` is `group`. */
  groupId?: string;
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
  /** Resolves a `group` target and re-checks an omitted-visibility rewrite of a group note. Absent: no group can be targeted (flag off). */
  groups?: Pick<GroupMembership, "groupsOf">;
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

const VISIBILITIES: ReadonlySet<string> = new Set(['private', 'org', 'group']);

function validTtl(n: number): boolean {
  return Number.isInteger(n) && n >= 1 && n <= MAX_TTL_DAYS;
}

/** The optional fields, untrusted from the REST body: a failure, or null when all are fine. */
function validateOptionals(input: RememberInput): Result<never> | null {
  // Untrusted from the REST body (the MCP schema already pins these): anything but the three visibilities, or a non-string group, never reaches the audience logic.
  if (input.visibility !== undefined && !VISIBILITIES.has(input.visibility)) return fail({ kind: "validation", field: "visibility", message: "visibility must be private, org or group" });
  if (input.group !== undefined && (typeof input.group !== "string" || input.group.trim() === "" || input.group.length > 200)) return fail({ kind: "validation", field: "group", message: "group must be a non-empty string of at most 200 characters" });
  if (input.ttlDays !== undefined && !validTtl(input.ttlDays)) {
    return fail({ kind: "validation", field: "ttlDays", message: `ttlDays must be an integer from 1 to ${MAX_TTL_DAYS}` });
  }
  return null;
}

function validateHead(input: RememberInput): Result<{ key: string; display: string }> {
  const key = validateKey(input.key);
  if (!key.ok) return key;
  const display = validateTitle(input.authorDisplayName, "author_display_name");
  if (!display.ok) return display;
  const bad = validateOptionals(input);
  if (bad !== null) return bad;
  return ok({ key: key.value, display: display.value });
}

function audienceOfStored(stored: { visibility: NoteVisibility; groupId?: string } | null): Audience | null {
  return stored ? { visibility: stored.visibility, ...(stored.groupId !== undefined && { groupId: stored.groupId }) } : null;
}

function audienceChanged(from: Audience, to: Audience): boolean {
  return from.visibility !== to.visibility || (from.groupId ?? null) !== (to.groupId ?? null);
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
    const { ttl, tenantTtl } = await this.resolveTtl(input);
    const parsed = parseNoteFields(input.payload, authorUuid, this.limits.caps);
    if (!parsed.ok) return parsed;
    const fields = parsed.value;
    const secret = this.checkSecrets(tenantId, authorUuid, key, fields);
    if (!secret.ok) return secret;
    const rendered = renderNote({ key, authorUuid, authorDisplayName: display, fields });
    const tooLarge = this.checkSingleChunk(rendered.content);
    if (!tooLarge.ok) return tooLarge;
    return ok({ key, fields, rendered, ttl, tenantTtl });
  }

  private async resolveTtl(input: RememberInput): Promise<{ ttl: number | undefined; tenantTtl: number | undefined }> {
    const tenantTtl = input.ttlDays === undefined ? await this.tenantTtl(input.tenantId) : undefined;
    return { tenantTtl, ttl: input.ttlDays ?? tenantTtl ?? this.limits.defaultTtlDays };
  }

  /** R20a: a note that would not render to one chunk is refused, never split (the fence must stay whole). */
  private checkSingleChunk(content: string): Result<null> {
    if (estimateTokens(content) > this.limits.chunkTokenBudget) {
      return fail({ kind: "too_large", field: "body", message: "note is too large to index as a single chunk; shorten the body, paths or disputes" });
    }
    return ok(null);
  }

  private checkSecrets(tenantId: string, authorUuid: string, key: string, fields: Prepared["fields"]): Result<null> {
    const secret = checkNoSecrets({ ...fields, key });
    if (!secret.ok) {
      this.logger.warn("agent_notes.secret_rejected", { tenantId, author: authorUuid, field: secret.error.kind === "possible_secret" ? secret.error.field : undefined });
      return secret;
    }
    return ok(null);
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

    const placed = await this.placeNote(input, sourceId);
    if (!placed.ok) return placed;
    const { stored, pending, audience, from, moving } = placed.value;
    // Computed on every write, so a rewrite restarts the clock; with no ttl and no default the field is absent (the store keeps any stored expiry).
    const expiresAt = this.expiryOf(ttl);
    const pushed = await this.guarded(() => this.pushNote({ tenantId, authorUuid, key, sourceId, rendered, repo: fields.repo, audience, from, moving, expiresAt }));
    if (!pushed.ok) {
      this.logger.warn("agent_notes.push_failed", { tenantId, author: authorUuid, key, visibility: audience.visibility, errorClass: "push_failed" });
      return pushed;
    }
    this.recordWrite({ tenantId, authorUuid, key, visibility: audience.visibility, direction: moving && from !== null ? shareDirection(from, audience) : null, expiresAt, ttlSrc: ttlSource(input.ttlDays, tenantTtl, ttl) });
    return ok({ status: "accepted", key, visibility: audience.visibility, ...(audience.groupId !== undefined && { groupId: audience.groupId }), replaced: stored !== null || pending, ...(expiresAt !== undefined && { expiresAt }) });
  }

  /** A rewrite keeps the stored visibility (and group) when none is asked for, so nothing already stored widens by accident. */
  private async placeNote(input: RememberInput, sourceId: string) {
    const existing = await this.lookupExisting(input.tenantId, input.authorUuid, sourceId);
    if (!existing.ok) return existing;
    const { stored, pending } = existing.value;
    const target = await this.resolveTarget(input, stored);
    if (!target.ok) return target;
    const audience = target.value;
    const from = audienceOfStored(stored);
    // Only a real audience change is a share event; a private-to-org one stamps the sharer (ShareNote.publish).
    const moving = from !== null && audienceChanged(from, audience);
    return ok({ stored, pending, audience, from, moving });
  }

  /**
   * The audience this write lands in. Omitted keeps the stored one (new notes: private). `group` resolves against the caller's OWN groups
   * (not found and not-a-member answer the same, D5). An omitted-visibility rewrite of a group note whose author has since left the group is
   * refused with a clear message instead of being silently parked at delivery; the author can still unshare or forget it.
   */
  private async resolveTarget(input: RememberInput, stored: { visibility: NoteVisibility; groupId?: string } | null): Promise<Result<Audience>> {
    const visibility = input.visibility ?? stored?.visibility ?? "private";
    if (visibility !== "group") {
      if (input.group !== undefined) return fail({ kind: "validation", field: "group", message: "group is only valid with visibility: group" });
      return ok({ visibility });
    }
    return this.resolveGroupTarget(input, input.group ?? (input.visibility === undefined ? stored?.groupId : undefined));
  }

  private async resolveGroupTarget(input: RememberInput, ref: string | undefined): Promise<Result<Audience>> {
    if (ref === undefined) return fail({ kind: "validation", field: "group", message: "visibility group needs a group (an id or the name of one of your groups)" });
    const own = await this.guarded(async () => ok(this.deps.groups ? await this.deps.groups.groupsOf(input.tenantId, input.authorUuid) : []));
    if (!own.ok) return own;
    const id = resolveGroupRef(own.value, ref);
    if (id !== null) return ok({ visibility: "group", groupId: id });
    if (input.group === undefined) return fail({ kind: "validation", field: "group", message: "you are no longer in this note's group; pass visibility private or org to move it, or forget it" });
    return fail({ kind: "not_found" });
  }

  private recordWrite(w: { tenantId: string; authorUuid: string; key: string; visibility: NoteVisibility; direction: ReturnType<typeof shareDirection> | null; expiresAt: string | undefined; ttlSrc: ReturnType<typeof ttlSource> }): void {
    const metrics = this.deps.metrics ?? noopNotesMetrics;
    // Counted as before for private to org; unshare through remember stays uncounted (as it was); every group transition is counted.
    if (w.direction !== null && w.direction !== "unshare") metrics.shared(w.direction, "applied");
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
    audience: Audience;
    from: Audience | null;
    moving: boolean;
    expiresAt: string | undefined;
  }): Promise<Result<null>> {
    const doc = { title: p.rendered.title, content: p.rendered.content, scopes: noteScopesFor(p.repo) };
    // The tripwire already ran on the new text (prepare). An audience change goes through ShareNote.publish for the stamp and the audit line.
    if (p.moving) await this.share.publish(p.tenantId, p.authorUuid, p.key, doc, p.audience, p.expiresAt, p.from ?? undefined);
    else {
      const { visibility, groupId } = p.audience;
      await this.deps.pusher.push(p.tenantId, { type: "upsert", sourceId: p.sourceId, ...doc, format: "markdown", visibility, ownerSubject: ownerSubjectOf(p.authorUuid), ...(groupId !== undefined && { groupId }), ...(p.expiresAt !== undefined && { expiresAt: p.expiresAt }) });
    }
    return ok(null);
  }

  /** Fails closed: a missing or failing setting store must not let a capture note through once an admin may have switched it off. No store wired = no setting = allowed. */
  private async captureAllowed(tenantId: string): Promise<boolean> {
    if (!this.deps.tenantSettings) return true;
    try {
      return await this.deps.tenantSettings.captureAllowed(tenantId);
    } catch {
      (this.deps.metrics ?? noopNotesMetrics).captureSettingFailed();
      this.logger.warn("agent_notes.capture_setting_unreadable", { tenantId, errorClass: "capture_setting_failed" });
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
