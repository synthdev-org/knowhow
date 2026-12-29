// ShareNote (spec-shared-memory.md Phase 2 decisions 6-8, R10, R11; plan-memory-groups.md D5): moves the CALLER's own note between
// private, org and ONE group of theirs by re-pushing the stored body verbatim (no parse-back into fields) after re-running the secret tripwire and the
// render invariants. Key-addressed; the owner comes only from `authorUuid`. Idempotent: already in the target state is a noop.
import { resolveGroupRef } from "../domain/group-ref.js";
import type { GroupMembership, NoteCatalog, NoteInboxStatus, NotePusher } from "../domain/ports.js";
import { NOTE_HEADER_LINE, fenceFor } from "../domain/render-note.js";
import { validateKey } from "../domain/grammar.js";
import { agentNotesScopesAllowed, noteScopesFor, noteScopesOfStored } from "../domain/scope.js";
import { checkNoSecrets } from "../domain/secret-tripwire.js";
import { fail, ok, type NoteError, type NoteVisibility, type Result, type ShareTarget } from "../domain/types.js";
import type { NotesMetrics, ShareDirection } from "../domain/notes-metrics.js";
import { noopNotesMetrics } from "../domain/notes-metrics.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, noteSourceId, ownerSubjectOf, type NotesLimits, type NotesLogger } from "./config.js";

export interface ShareInput {
  tenantId: string;
  authorUuid: string;
  key: string;
  /** `org` shares, `private` unshares, `{group}` narrows to one of the caller's own groups (id or name). */
  target: ShareTarget;
}
export interface ShareOutcome {
  status: "accepted" | "noop";
  key: string;
  visibility: NoteVisibility;
  /** Set iff `visibility` is `group`. */
  groupId?: string;
}
/** Where a note is (or goes): the audience pair the transition matrix works on. */
export interface Audience {
  visibility: NoteVisibility;
  groupId?: string;
}
/** The metric direction of a transition; `share`/`unshare` keep their pre-group meaning (private to org / anything to private). */
export function shareDirection(from: Audience, to: Audience): ShareDirection {
  if (to.visibility === "group") return from.visibility === "group" ? "retarget_group" : "share_group";
  if (from.visibility === "group") return to.visibility === "private" ? "unshare_group" : "retarget_group";
  return to.visibility === "org" ? "share" : "unshare";
}
/** Re-running the secret tripwire is for transitions that widen who can read the note; going to private, or from org to one group, only narrows. */
const broadens = (from: Audience, to: Audience): boolean => to.visibility === "org" || (to.visibility === "group" && from.visibility !== "org");
const sameAudience = (a: Audience, b: Audience): boolean => a.visibility === b.visibility && (a.groupId ?? null) === (b.groupId ?? null);
export interface ShareNoteDeps {
  pusher: NotePusher;
  catalog: NoteCatalog;
  inbox: NoteInboxStatus;
  limits?: NotesLimits;
  metrics?: NotesMetrics;
  now?: () => number;
  logger?: NotesLogger;
  /** Required to target a group; absent means no group can be a target (flag off). */
  groups?: Pick<GroupMembership, "groupsOf">;
}

const BAD = (message: string): Result<never> => fail({ kind: "validation", field: "body", message });

/** `rest` must be exactly one whole fence: opening backticks, a newline, the body, then the same closing fence. */
function initialDirection(target: ShareInput["target"]): ShareDirection {
  if (target === "org") return "share";
  return target === "private" ? "unshare" : "share_group";
}

function fenceIntact(rest: string): boolean {
  const fence = /^\x60{3,}/.exec(rest)?.[0];
  if (!fence || !rest.slice(fence.length).startsWith("\n") || !rest.endsWith(`\n${fence}\n`)) return false;
  return fenceFor(rest.slice(fence.length + 1, rest.length - (fence.length + 2))) === fence;
}

/** The stored document must still be exactly what `renderNote` writes for this author: header, rule, one whole fence. */
export function checkRenderInvariants(content: string, authorUuid: string): Result<string[]> {
  const split = content.indexOf("\n\n---\n\n");
  if (!content.startsWith(`${NOTE_HEADER_LINE}\n`) || split < 0) return BAD("stored note no longer has the agent-note header");
  const header = content.slice(0, split).split("\n");
  if (!header.some((l) => l.endsWith(`(user:${authorUuid})`) && l.startsWith("Author: "))) return BAD("stored note author does not match the caller");
  const rest = content.slice(split + "\n\n---\n\n".length);
  if (!fenceIntact(rest)) return BAD("stored note body fence is not intact");
  const repo = header.find((l) => l.startsWith("Repo: "))?.slice("Repo: ".length);
  const scopes = noteScopesFor(repo);
  return agentNotesScopesAllowed(scopes) ? ok(scopes) : BAD("stored note repo is not a valid scope");
}

export class ShareNote {
  private readonly limits: NotesLimits;
  private readonly now: () => number;
  private readonly logger: NotesLogger;
  private readonly metrics: NotesMetrics;

  constructor(private readonly deps: ShareNoteDeps) {
    this.limits = deps.limits ?? DEFAULT_NOTES_LIMITS;
    this.now = deps.now ?? Date.now;
    this.logger = deps.logger ?? noopLogger;
    this.metrics = deps.metrics ?? noopNotesMetrics;
  }

  async execute(input: ShareInput): Promise<Result<ShareOutcome>> {
    const key = validateKey(input.key);
    if (!key.ok) return key;
    const sourceId = noteSourceId(input.authorUuid, key.value);
    let direction = initialDirection(input.target);
    const done = <T>(result: Parameters<NotesMetrics["shared"]>[1], r: Result<T>): Result<T> => {
      this.metrics.shared(direction, result);
      return r;
    };
    try {
      const to = await this.targetOf(input);
      if (to === null) return done("not_found", fail({ kind: "not_found" }));
      // A pending write means the stored body is stale: re-pushing it would supersede the newer one.
      if ((await this.deps.inbox.statusOf(input.tenantId, sourceId)).state === "pending") {
        return done("pending", fail({ kind: "pending", retryAfterS: this.limits.retryAfterS, retryable: true }));
      }
      const stored = await this.deps.catalog.readBody(input.tenantId, sourceId, input.authorUuid);
      if (!stored) return done("not_found", fail({ kind: "not_found" }));
      const from: Audience = outcomeOf(stored);
      direction = shareDirection(from, to);
      if (sameAudience(from, to)) return done("noop", ok({ status: "noop", key: key.value, ...outcomeOf(to) }));
      const refused = this.refusal(input, key.value, stored, broadens(from, to));
      if (refused.error) return done("refused", fail(refused.error));
      // Re-check after the read: a remember enqueued meanwhile must not be superseded by the stale body. A write landing
      // between this check and the push stays possible (shortcut: no per-key lock; the owner is one author, window is ms).
      if ((await this.deps.inbox.statusOf(input.tenantId, sourceId)).state === "pending") {
        return done("pending", fail({ kind: "pending", retryAfterS: this.limits.retryAfterS, retryable: true }));
      }
      await this.publish(input.tenantId, input.authorUuid, key.value, { title: stored.title, content: stored.content, scopes: refused.scopes }, to, stored.expiresAt, from);
      return done("applied", ok({ status: "accepted", key: key.value, ...outcomeOf(to) }));
    } catch {
      return done("unavailable", fail({ kind: "unavailable", retryAfterS: this.limits.retryAfterS, retryable: true }));
    }
  }

  /** The audience a target names. A group is resolved against the caller's OWN groups only: an absent group and a group they are not in are both `null` (no existence oracle). */
  private async targetOf(input: ShareInput): Promise<Audience | null> {
    if (typeof input.target === "string") return { visibility: input.target };
    if (!this.deps.groups) return null;
    const id = resolveGroupRef(await this.deps.groups.groupsOf(input.tenantId, input.authorUuid), input.target.group);
    return id === null ? null : { visibility: "group", groupId: id };
  }

  private refusal(input: ShareInput, key: string, stored: { title: string; content: string }, widening: boolean): { error: NoteError; scopes?: never } | { error?: never; scopes: string[] } {
    // Narrowing only reduces exposure, so a body that drifted from the render format must not trap the note where it is.
    if (!widening) return { scopes: noteScopesOfStored(stored.content) };
    const inv = checkRenderInvariants(stored.content, input.authorUuid);
    if (!inv.ok) return { error: inv.error };
    const secret = checkNoSecrets({ key, title: stored.title, body: stored.content });
    if (!secret.ok) {
      // Pattern name only, never the matched text.
      this.logger.warn("agent_notes.secret_rejected", { tenantId: input.tenantId, author: input.authorUuid, operation: "share", field: secret.error.kind === "possible_secret" ? secret.error.field : undefined });
      return { error: secret.error };
    }
    return { scopes: inv.value };
  }

  /** One upsert with the target audience; a private-to-org move stamps the sharer and time, anything else clears the stamp. Audit carries ids and audiences only, no title or body. */
  async publish(tenantId: string, authorUuid: string, key: string, doc: { title: string; content: string; scopes: string[] }, target: Audience | NoteVisibility, expiresAt?: string, from?: Audience): Promise<void> {
    const to: Audience = typeof target === "string" ? { visibility: target } : target;
    const owner = ownerSubjectOf(authorUuid);
    await this.deps.pusher.push(tenantId, {
      type: "upsert",
      sourceId: noteSourceId(authorUuid, key),
      title: doc.title,
      content: doc.content,
      format: "markdown",
      scopes: doc.scopes,
      visibility: to.visibility,
      ownerSubject: owner,
      ...(to.visibility === "group" && to.groupId !== undefined && { groupId: to.groupId }),
      // Re-pushed as stored, never recomputed: sharing must neither extend nor drop a note's life.
      ...(expiresAt !== undefined && { expiresAt }),
      ...(to.visibility === "org" && { sharedBy: owner, sharedAt: new Date(this.now()).toISOString() }),
    });
    this.logger.info("agent_notes.write", {
      tenantId,
      author: authorUuid,
      key,
      operation: to.visibility === "private" ? "unshare" : "share",
      visibility: to.visibility,
      ...(from !== undefined && { from_visibility: from.visibility, ...(from.groupId !== undefined && { from_group_id: from.groupId }) }),
      to_visibility: to.visibility,
      ...(to.groupId !== undefined && { group_id: to.groupId }),
    });
  }
}

function outcomeOf(to: Audience): { visibility: NoteVisibility; groupId?: string } {
  return { visibility: to.visibility, ...(to.groupId !== undefined && { groupId: to.groupId }) };
}
