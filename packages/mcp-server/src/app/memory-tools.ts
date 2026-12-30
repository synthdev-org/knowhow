// Handlers for knowhow_remember / knowhow_share / knowhow_forget / knowhow_my_memories (docs/plans/plan-agent-memory.md
// Phase 2, P2-07; spec-shared-memory.md Phase 2 decisions 1, 2, 6, 12). Thin: authorise from the principal, call the
// `MemoryWritePort`, map the result to the wire. No business rules here (rule 7): the secret tripwire, grammar, caps and
// share state machine live in agent-notes/app behind the port. The owner is never an argument.
import { invalidArgument, McpToolError } from "../domain/errors.js";
import {
  denied,
  EXPECTED_SEARCHABLE_WITHIN_S,
  memoryFailureToToolError,
  type MemoryCaller,
  type MemoryDeniedReason,
  type MemoryNoteFields,
  type MemoryResult,
  type MemoryTool,
  type MemoryToolOutcome,
  type MemoryVisibility,
} from "../domain/memory-wire.js";
import type { ResolvedIdentityForQuery } from "../domain/query-context.js";
import type { McpServerDeps } from "./ports.js";

export interface WireRememberInput extends MemoryNoteFields {
  key: string;
  visibility?: MemoryVisibility;
  /** One of the caller's own groups (an id or its name); only with `visibility: "group"`. */
  group?: string;
  /** Per-note lifetime in days; the server validates the upper bound. */
  ttl_days?: number;
}
export interface WireShareInput {
  key: string;
  /** `org` shares (default); `private` unshares; `group` shares with one of the caller's own groups (needs `group`). */
  visibility?: MemoryVisibility;
  group?: string;
}
/** Exactly one shape: one key, or `all` + `confirm` (the schema enforces it; the handler re-checks). */
export interface WireForgetInput {
  key?: string;
  all?: true;
  confirm?: true;
}
export interface WireMyMemoriesInput {
  limit?: number;
  cursor?: string;
}

type MemoryDeps = Pick<McpServerDeps, "memoryWrite" | "onMemoryToolCall" | "onMemoryToolDuration" | "memoryLog">;

const NEXT_CHECK = { action: "knowhow_my_memories", reason: "confirm the memory is indexed (not searchable until then)" };

function callerOf(identity: ResolvedIdentityForQuery, needsWrite: boolean): MemoryCaller {
  if (identity.memberId === undefined || identity.displayName === undefined) throw denied("no_member");
  if (needsWrite && identity.memoryWrite !== true) throw denied("no_capability");
  return { tenantId: identity.tenantId, memberId: identity.memberId, displayName: identity.displayName };
}

/** `group` goes with `visibility: "group"` and nothing else; caught here so the port never sees a half-specified audience. */
function checkGroupArgs(visibility: MemoryVisibility | undefined, group: string | undefined): void {
  if (visibility === "group" && group === undefined) throw invalidArgument("visibility group needs group: the id or name of one of your groups");
  if (visibility !== "group" && group !== undefined) throw invalidArgument('group is only valid with visibility: "group"');
}

function unwrap<T>(result: MemoryResult<T>): T {
  if (!result.ok) throw memoryFailureToToolError(result.error);
  return result.value;
}

function outcomeOf(cause: McpToolError): MemoryToolOutcome {
  if (cause.code === "CAPABILITY_REQUIRED") return "denied";
  if (cause.code === "NOT_FOUND") return "not_found";
  const noteCode = cause.details?.code;
  return noteCode === "unavailable" || noteCode === "pending" || noteCode === "rate_limited" || noteCode === "inbox_backlog" ? "unavailable" : "invalid";
}

/** Runs one tool call, emitting the call counter and duration histogram (best-effort: a throwing hook never changes the result). */
async function observed<T>(tool: MemoryTool, identity: ResolvedIdentityForQuery, deps: MemoryDeps, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const emit = (outcome: MemoryToolOutcome, reason?: MemoryDeniedReason, errorClass?: string): void => {
    try {
      deps.onMemoryToolCall?.(tool, outcome, reason);
      deps.onMemoryToolDuration?.(tool, (performance.now() - started) / 1000, outcome);
      // Ids and closed values only; invalid and not_found are expected and not logged.
      const who = { tool, tenantId: identity.tenantId, ...(identity.memberId !== undefined && { memberId: identity.memberId }) };
      if (outcome === "denied") deps.memoryLog?.("warn", "mcp.memory_tool_denied", { ...who, denied_reason: reason });
      else if (outcome === "unavailable") deps.memoryLog?.("warn", "mcp.memory_tool_failed", { ...who, outcome });
      else if (outcome === "error") deps.memoryLog?.("error", "mcp.memory_tool_failed", { ...who, outcome, errorClass });
    } catch {
      // telemetry is best-effort
    }
  };
  try {
    const out = await run();
    emit("ok");
    return out;
  } catch (cause) {
    if (cause instanceof McpToolError) emit(outcomeOf(cause), cause.details?.denied_reason as MemoryDeniedReason | undefined);
    else emit("error", undefined, cause instanceof Error ? cause.constructor.name : typeof cause); // constructor name, never the message
    throw cause;
  }
}

function portOf(deps: MemoryDeps): NonNullable<McpServerDeps["memoryWrite"]> {
  if (deps.memoryWrite === undefined) throw denied("not_configured");
  return deps.memoryWrite;
}

export function handleRememberTool(input: WireRememberInput, identity: ResolvedIdentityForQuery, deps: MemoryDeps) {
  return observed("knowhow_remember", identity, deps, async () => {
    const caller = callerOf(identity, true);
    const { key, visibility, group, ttl_days: ttlDays, ...fields } = input;
    checkGroupArgs(visibility, group);
    const ack = unwrap(await portOf(deps).remember(caller, { key, fields, ...(visibility !== undefined && { visibility }), ...(group !== undefined && { group }), ...(ttlDays !== undefined && { ttlDays }) }));
    return {
      status: ack.status,
      key: ack.key,
      visibility: ack.visibility,
      ...(ack.groupId !== undefined && { group_id: ack.groupId }),
      replaced: ack.replaced,
      expected_searchable_within_s: EXPECTED_SEARCHABLE_WITHIN_S,
      suggested_next: [NEXT_CHECK, ...(ack.visibility === "private" ? [{ action: "knowhow_share", reason: "make it visible to your team" }] : [])],
    };
  });
}

export function handleShareTool(input: WireShareInput, identity: ResolvedIdentityForQuery, deps: MemoryDeps) {
  return observed("knowhow_share", identity, deps, async () => {
    // Unsharing only reduces exposure, so it is allowed to a read-only key (S4); sharing needs the capability.
    checkGroupArgs(input.visibility, input.group);
    const caller = callerOf(identity, input.visibility !== "private");
    const port = portOf(deps);
    const ack = unwrap(await (input.visibility === "private" ? port.unshare(caller, { key: input.key }) : port.share(caller, { key: input.key, ...(input.group !== undefined && { group: input.group }) })));
    return { status: ack.status, key: ack.key, visibility: ack.visibility, ...(ack.groupId !== undefined && { group_id: ack.groupId }), expected_searchable_within_s: EXPECTED_SEARCHABLE_WITHIN_S };
  });
}

export function handleForgetTool(input: WireForgetInput, identity: ResolvedIdentityForQuery, deps: MemoryDeps) {
  return observed("knowhow_forget", identity, deps, async () => {
    // Forgetting ONE note is a retraction (S4): a read-only key may remove it (a published secret must be pullable).
    // The bulk form wipes every note the member owns, so it needs the write capability (review S5).
    const bulk = input.all === true && input.confirm === true && input.key === undefined;
    const caller = callerOf(identity, bulk);
    if (bulk) {
      const all = unwrap(await portOf(deps).forgetAll(caller, { confirm: true }));
      return {
        status: all.status,
        requested: all.requested,
        pending_dropped: all.pendingDropped,
        ...(all.remaining && { remaining: true, retry_after_s: all.retryAfterS }),
        suggested_next: [all.remaining ? { action: "knowhow_forget", reason: "repeat {all: true, confirm: true} to finish" } : { action: "knowhow_my_memories", reason: "deletion is asynchronous; check what is left" }],
      };
    }
    if (input.key === undefined || input.all !== undefined || input.confirm !== undefined) throw invalidArgument("pass either key, or all: true with confirm: true");
    const ack = unwrap(await portOf(deps).forget(caller, { key: input.key }));
    return { status: ack.status, key: ack.key, visibility: ack.visibility };
  });
}

/** Needs a member, not the write capability: a read-only key may list its own memories. */
export function handleMyMemoriesTool(input: WireMyMemoriesInput, identity: ResolvedIdentityForQuery, deps: MemoryDeps) {
  return observed("knowhow_my_memories", identity, deps, async () => {
    const caller = callerOf(identity, false);
    const listing = unwrap(await portOf(deps).list(caller, { ...(input.limit !== undefined && { limit: input.limit }), ...(input.cursor !== undefined && { cursor: input.cursor }) }));
    return {
      scope: "mine",
      items: listing.items.map((i) => ({ key: i.key, title: i.title, visibility: i.visibility, ...(i.group !== undefined && { group: i.group }), state: i.state, updated_at: i.updatedAt })),
      has_more: listing.hasMore,
      ...(listing.cursor !== undefined && { next_cursor: listing.cursor }),
      count_mine: listing.countMine,
      cap: listing.capAuthor,
      suggested_next: [
        ...(listing.hasMore && listing.cursor !== undefined ? [{ action: "knowhow_my_memories", reason: "next page: pass next_cursor as cursor" }] : []),
        ...(listing.items.length === 0 ? [{ action: "knowhow_remember", reason: "you have no memories yet" }] : []),
      ],
    };
  });
}
