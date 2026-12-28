// ShareNote (spec-shared-memory.md Phase 2 decisions 6-8, R10, R11): flips the CALLER's own note between private and
// org by re-pushing the stored body verbatim (no parse-back into fields) after re-running the secret tripwire and the
// render invariants. Key-addressed; the owner comes only from `authorUuid`. Idempotent: already in the target state is a noop.
import type { NoteCatalog, NoteInboxStatus, NotePusher } from "../domain/ports.js";
import { NOTE_HEADER_LINE, fenceFor } from "../domain/render-note.js";
import { validateKey } from "../domain/grammar.js";
import { agentNotesScopesAllowed, noteScopesFor } from "../domain/scope.js";
import { checkNoSecrets } from "../domain/secret-tripwire.js";
import { fail, ok, type NoteError, type NoteVisibility, type Result } from "../domain/types.js";
import type { NotesMetrics, ShareDirection } from "../domain/notes-metrics.js";
import { noopNotesMetrics } from "../domain/notes-metrics.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, noteSourceId, ownerSubjectOf, type NotesLimits, type NotesLogger } from "./config.js";

export interface ShareInput {
  tenantId: string;
  authorUuid: string;
  key: string;
  /** `org` shares, `private` unshares. */
  target: NoteVisibility;
}
export interface ShareOutcome {
  status: "accepted" | "noop";
  key: string;
  visibility: NoteVisibility;
}
export interface ShareNoteDeps {
  pusher: NotePusher;
  catalog: NoteCatalog;
  inbox: NoteInboxStatus;
  limits?: NotesLimits;
  /** AGENT_NOTES_PRIVATE_ENABLED: with it off no private note may be created, so unshare (org to private) is refused. */
  privateEnabled?: boolean;
  metrics?: NotesMetrics;
  now?: () => number;
  logger?: NotesLogger;
}

const BAD = (message: string): Result<never> => fail({ kind: "validation", field: "body", message });

/** The stored document must still be exactly what `renderNote` writes for this author: header, rule, one whole fence. */
export function checkRenderInvariants(content: string, authorUuid: string): Result<string[]> {
  const split = content.indexOf("\n\n---\n\n");
  if (!content.startsWith(`${NOTE_HEADER_LINE}\n`) || split < 0) return BAD("stored note no longer has the agent-note header");
  const header = content.slice(0, split).split("\n");
  if (!header.some((l) => l.endsWith(`(user:${authorUuid})`) && l.startsWith("Author: "))) return BAD("stored note author does not match the caller");
  const rest = content.slice(split + "\n\n---\n\n".length);
  const fence = /^`{3,}/.exec(rest)?.[0];
  const open = fence && rest.slice(fence.length).startsWith("\n");
  const inner = open ? rest.slice(fence.length + 1, rest.length - (fence.length + 2)) : "";
  if (!fence || !open || !rest.endsWith(`\n${fence}\n`) || fenceFor(inner) !== fence) return BAD("stored note body fence is not intact");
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
    const direction: ShareDirection = input.target === "org" ? "share" : "unshare";
    const key = validateKey(input.key);
    if (!key.ok) return key;
    const sourceId = noteSourceId(input.authorUuid, key.value);
    const done = <T>(result: Parameters<NotesMetrics["shared"]>[1], r: Result<T>): Result<T> => {
      this.metrics.shared(direction, result);
      return r;
    };
    try {
      // A pending write means the stored body is stale: re-pushing it would supersede the newer one.
      if ((await this.deps.inbox.statusOf(input.tenantId, sourceId)).state === "pending") {
        return done("pending", fail({ kind: "pending", retryAfterS: this.limits.retryAfterS, retryable: true }));
      }
      const stored = await this.deps.catalog.readBody(input.tenantId, sourceId, input.authorUuid);
      if (!stored) return done("not_found", fail({ kind: "not_found" }));
      if (stored.visibility === input.target) return done("noop", ok({ status: "noop", key: key.value, visibility: stored.visibility }));
      if (input.target === "private" && this.deps.privateEnabled !== true) {
        return done("refused", fail({ kind: "validation", field: "visibility", message: "private memories are not enabled on this server" }));
      }
      const refused = this.refusal(input, key.value, stored);
      if (refused.error) return done("refused", fail(refused.error));
      // Re-check after the read: a remember enqueued meanwhile must not be superseded by the stale body. A write landing
      // between this check and the push stays possible (shortcut: no per-key lock; the owner is one author, window is ms).
      if ((await this.deps.inbox.statusOf(input.tenantId, sourceId)).state === "pending") {
        return done("pending", fail({ kind: "pending", retryAfterS: this.limits.retryAfterS, retryable: true }));
      }
      await this.publish(input.tenantId, input.authorUuid, key.value, { title: stored.title, content: stored.content, scopes: refused.scopes }, input.target, stored.expiresAt);
      return done("applied", ok({ status: "accepted", key: key.value, visibility: input.target }));
    } catch {
      return done("unavailable", fail({ kind: "unavailable", retryAfterS: this.limits.retryAfterS, retryable: true }));
    }
  }

  private refusal(input: ShareInput, key: string, stored: { title: string; content: string }): { error: NoteError; scopes?: never } | { error?: never; scopes: string[] } {
    // Unshare only narrows exposure, so a body that drifted from the render format must not trap the note in org.
    if (input.target === "private") return { scopes: noteScopesFor(/^Repo: (.*)$/m.exec(stored.content.split("\n\n---\n\n")[0] ?? "")?.[1]) };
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

  /** One upsert with the target visibility; a private-to-org move stamps the sharer and time, anything else clears the stamp. Audit carries no title or body. */
  async publish(tenantId: string, authorUuid: string, key: string, doc: { title: string; content: string; scopes: string[] }, target: NoteVisibility, expiresAt?: string): Promise<void> {
    const owner = ownerSubjectOf(authorUuid);
    await this.deps.pusher.push(tenantId, {
      type: "upsert",
      sourceId: noteSourceId(authorUuid, key),
      title: doc.title,
      content: doc.content,
      format: "markdown",
      scopes: doc.scopes,
      visibility: target,
      ownerSubject: owner,
      // Re-pushed as stored, never recomputed: sharing must neither extend nor drop a note's life.
      ...(expiresAt !== undefined && { expiresAt }),
      ...(target === "org" && { sharedBy: owner, sharedAt: new Date(this.now()).toISOString() }),
    });
    this.logger.info("agent_notes.write", { tenantId, author: authorUuid, key, operation: target === "org" ? "share" : "unshare", visibility: target });
  }
}
