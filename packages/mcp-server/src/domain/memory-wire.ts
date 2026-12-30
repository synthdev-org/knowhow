// Plain-data shapes and wire mapping for the four memory tools (docs/plans/plan-agent-memory.md Phase 2, P2-07;
// spec-shared-memory.md "Phase 2 decisions"). Everything here is SDK-agnostic. The DTOs mirror agent-notes/'s
// results without importing it: the edge is realised by an adapter at the composition root (decision 11, rule 10).
import { capabilityRequired, notesFailure, notFound, type McpToolError } from "./errors.js";

/** `group` is one of the caller's own groups (plan-memory-groups.md G3); it is writable only when the server has groups on. */
export type MemoryVisibility = "private" | "org" | "group";
/** What a read or ack may report; the same set. */
export type MemoryReadVisibility = MemoryVisibility;

/** Taken from the resolved principal only, never from tool arguments. */
export interface MemoryCaller {
  tenantId: string;
  memberId: string;
  displayName: string;
}

export interface MemoryNoteFields {
  title: string;
  body: string;
  repo?: string;
  tags?: string[];
  paths?: string[];
  commit?: string;
  disputes?: string[];
}

/** Mirrors agent-notes/'s `NoteError`, as plain data. */
export type MemoryFailure =
  | { kind: "validation" | "too_large"; field: string; message: string }
  | { kind: "unknown_field"; field: string }
  | { kind: "possible_secret"; field: string; pattern: string }
  | { kind: "capture_disabled" }
  | { kind: "disputed_not_found"; field: string; ref: string }
  | { kind: "limit_reached"; code: string; forgetCandidates: string[] }
  | { kind: "inbox_backlog"; retryAfterS: number }
  | { kind: "confirm_required" }
  | { kind: "not_found" }
  | { kind: "pending" | "unavailable" | "rate_limited"; retryAfterS: number };

export type MemoryResult<T> = { ok: true; value: T } | { ok: false; error: MemoryFailure };

export interface MemoryWriteAck {
  status: "accepted";
  key: string;
  visibility: MemoryReadVisibility;
  /** Set iff `visibility` is `group`. */
  groupId?: string;
  /** True when the key already had a note and this write replaced it. */
  replaced: boolean;
}
export interface MemoryShareAck {
  status: "accepted" | "noop";
  key: string;
  visibility: MemoryReadVisibility;
  groupId?: string;
}
export interface MemoryForgetAck {
  status: "accepted";
  key: string;
  visibility: MemoryReadVisibility | "unknown";
}
export interface MemoryForgetAllAck {
  status: "accepted";
  /** Deletes queued by this call (accepted, not yet gone). */
  requested: number;
  pendingDropped: number;
  /** Set when the run stopped early: repeat the same call to finish. */
  remaining?: true;
  retryAfterS?: number;
}
export interface MemoryListItem {
  key: string;
  title: string;
  visibility: MemoryReadVisibility;
  /** Set iff `group`: the group id, and its name only when the caller is currently in that group. Never anyone else's. */
  group?: { id: string; name?: string };
  state: "indexed" | "pending" | "parked";
  updatedAt: string;
}
export interface MemoryListing {
  items: MemoryListItem[];
  hasMore: boolean;
  cursor?: string;
  countMine: number;
  capAuthor: number;
}

/** Mirrors agent-notes/'s `EXPECTED_SEARCHABLE_WITHIN_S`: a write is not searchable until the inbox delivers and indexing runs. */
export const EXPECTED_SEARCHABLE_WITHIN_S = 120;

export type MemoryTool = "knowhow_remember" | "knowhow_share" | "knowhow_forget" | "knowhow_my_memories";

/** Closed label set for `mcp_memory_tool_calls_total{outcome}`. */
export type MemoryToolOutcome = "ok" | "denied" | "not_found" | "invalid" | "unavailable" | "error";
/** `not_configured`: the write port is not wired (a deployment fault), distinct from a real read-only key. */
export type MemoryDeniedReason = "no_capability" | "no_member" | "not_owner" | "not_configured";

const TRANSIENT_MESSAGES = {
  pending: "the memory's last write is still being indexed; retry shortly",
  rate_limited: "too many memory calls; slow down and retry",
  unavailable: "memory service unavailable; retry shortly",
} as const;

/** The structured, model-actionable error for a failed notes use case. Never echoes note text (only field names and pattern ids). */
export function memoryFailureToToolError(failure: MemoryFailure): McpToolError {
  if (failure.kind === "confirm_required") return notesFailure("INVALID_ARGUMENT", "confirm_required", "confirm must be true to forget all your memories", { field: "confirm" });
  if (failure.kind === "capture_disabled") return notesFailure("INVALID_ARGUMENT", "capture_disabled", "capture notes (key prefix capture/) are turned off for this organisation by an admin", {});
  return memoryDetailFailureToToolError(failure);
}

function memoryDetailFailureToToolError(failure: Exclude<MemoryFailure, { kind: "confirm_required" | "capture_disabled" }>): McpToolError {
  switch (failure.kind) {
    case "not_found":
      return notFound("no memory with that key");
    case "unavailable":
    case "pending":
    case "rate_limited":
      return notesFailure("INVALID_ARGUMENT", failure.kind, TRANSIENT_MESSAGES[failure.kind], {
        retry_after_s: failure.retryAfterS,
      });
    case "inbox_backlog":
      return notesFailure("INVALID_ARGUMENT", "inbox_backlog", "the memory inbox is backed up; retry later", { retry_after_s: failure.retryAfterS });
    case "limit_reached":
      return notesFailure("INVALID_ARGUMENT", failure.code, "memory limit reached; forget one of forget_candidates, then retry", { forget_candidates: failure.forgetCandidates });
    case "possible_secret":
      return notesFailure("INVALID_ARGUMENT", "possible_secret", `${failure.field} looks like a secret (${failure.pattern}); remove it and retry`, { field: failure.field, pattern: failure.pattern });
    case "disputed_not_found":
      return notesFailure("INVALID_ARGUMENT", "disputed_not_found", "a disputed ref does not exist", { field: failure.field });
    case "unknown_field":
      return notesFailure("INVALID_ARGUMENT", "unknown_field", `unknown field: ${failure.field}`, { field: failure.field });
    default:
      return notesFailure("INVALID_ARGUMENT", failure.kind, failure.message, { field: failure.field });
  }
}

export function denied(reason: MemoryDeniedReason): McpToolError {
  return capabilityRequired(
    reason,
    reason === "no_capability"
      ? "this credential is read-only for memory: ask an admin to issue a key with write access"
      : reason === "not_configured"
        ? "memory tools are not configured on this server; tell an operator"
        : "memory tools need a member credential (a personal agent key), not an organisation API key",
  );
}
