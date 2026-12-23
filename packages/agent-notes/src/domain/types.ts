// Plain DTOs and typed results for agent-notes (spec-agent-notes.md "Ports and DTOs"; rule 10).
// Errors are typed results, never thrown framework types.

export type NoteError =
  | { kind: "validation"; field: string; message: string }
  | { kind: "unknown_field"; field: string }
  | { kind: "too_large"; field: string; message: string }
  | { kind: "possible_secret"; field: "key" | "title" | "body"; pattern: string }
  | { kind: "disputed_not_found"; field: "disputes"; ref: string }
  | {
      kind: "limit_reached";
      code: "note_limit_reached" | "author_limit_reached";
      /** Up to 5 of the caller's oldest keys, to `forget`. */
      forgetCandidates: string[];
    }
  | { kind: "inbox_backlog"; retryAfterS: number }
  | { kind: "unavailable"; retryAfterS: number; retryable: true };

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
