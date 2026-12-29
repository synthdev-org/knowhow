// Plain DTOs and typed results for agent-notes (spec-agent-notes.md "Ports and DTOs"; rule 10).
// Errors are typed results, never thrown framework types.

export type NoteError =
  | { kind: "validation"; field: string; message: string }
  | { kind: "unknown_field"; field: string }
  | { kind: "too_large"; field: string; message: string }
  | { kind: "capture_disabled" }
  | { kind: "possible_secret"; field: "key" | "title" | "body"; pattern: string }
  | { kind: "disputed_not_found"; field: "disputes"; ref: string }
  | {
      kind: "limit_reached";
      code: "note_limit_reached" | "author_limit_reached";
      /** Up to 5 of the caller's oldest keys, to `forget`. */
      forgetCandidates: string[];
    }
  | { kind: "inbox_backlog"; retryAfterS: number }
  /** A destructive bulk action without the literal `confirm: true`; nothing was touched. */
  | { kind: "confirm_required" }
  /** Key-addressed share/unshare of a key the caller does not have (or cannot see): same answer either way. */
  | { kind: "not_found" }
  /** The note's own write is still in the inbox; the stored body is stale, so retry. */
  | { kind: "pending"; retryAfterS: number; retryable: true }
  | { kind: "unavailable"; retryAfterS: number; retryable: true };

/** Who can read a note (spec-shared-memory.md): `private` is its owner only, `org` the whole tenant, `group` the current members of one group (plan-memory-groups.md). */
export type NoteVisibility = "private" | "org" | "group";

export type Result<T> = { ok: true; value: T } | { ok: false; error: NoteError };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const fail = (error: NoteError): { ok: false; error: NoteError } => ({ ok: false, error });

/** A validated note, ready to render. Every string has passed its R3 grammar. */
export interface NoteFields {
  title: string;
  body: string;
  repo?: string;
  tags: string[];
  paths: string[];
  commit?: string;
  disputes: string[];
}

/** What a share or remember aims a note at: `group` is the id or the exact (case-insensitive) name of one of the CALLER's own groups. */
export type ShareTarget = "private" | "org" | { group: string };
