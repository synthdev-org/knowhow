// Handler for knowhow_reflect (docs/plans/plan-memory-reflect.md Phase 3; spec-shared-memory.md RF-D8). Thin: authorise from the
// principal, build the viewer-scoped QueryContext exactly as knowhow_search does (the viewer and group set come from the resolved
// identity only), call the `ReflectPort`, map the outcome to the wire. No business rule lives here: consent, rate limit, budget,
// eligibility and the model call are search/app's (`Reflect`). The member id, tenant and viewer are never arguments.
import { denied, type MemoryDeniedReason } from "../domain/memory-wire.js";
import { buildObservedQueryContext, type ResolvedIdentityForQuery } from "../domain/query-context.js";
import { renderRef } from "../domain/refs.js";
import type { McpServerDeps } from "./ports.js";
import { invalidArgument, McpToolError, notesFailure } from "../domain/errors.js";

export const MAX_REFLECT_QUERY_LENGTH = 1000;
export type ReflectScope = "memory" | "all";

export interface WireReflectInput {
  query: string;
  scope?: ReflectScope;
}

export interface WireReflectCitation {
  key: string;
  ref: string;
  title: string;
  quote: string;
  trust_tier: 1 | 2 | 3 | null;
  epistemic_status: string | null;
  unverified?: true;
  origin?: string;
  injection_suspected?: true;
}

/** Closed set, mirrors search/'s `ReflectDenyReason` plus the model/search abstains. */
export type WireReflectStatus = "answered" | "abstained" | "no_results";

export interface WireReflectOutput {
  status: WireReflectStatus;
  answer?: string;
  reason?: string;
  citations: WireReflectCitation[];
  /** true when any shown source is private or group (or that could not be determined): do not paste the answer into a shared channel. */
  contains_restricted: boolean;
  /** An answer is derived from unverified notes: always true when answered. */
  unverified?: true;
  suggested_next: { action: string; reason: string }[];
}

type ReflectDeps = Pick<McpServerDeps, "reflect" | "onReflectDenied" | "onReflectInvalid" | "reflectLog" | "onViewerMissing" | "onVisibilityRead">;

// A member key is public-level: knowhow_search/fetch/related never return memories for it, so the only valid pointers are the memory tools.
const LIST_NEXT = { action: "knowhow_my_memories", reason: "list your own memories directly instead" };

function reflectDeniedError(reason: MemoryDeniedReason): McpToolError {
  return denied(reason);
}

/** Preconditions: throws unless reflect is configured, the caller is a member, and the query is well formed; returns the trimmed query. */
function checkReflectPreconditions(input: WireReflectInput, identity: ResolvedIdentityForQuery, deps: ReflectDeps): { query: string; port: NonNullable<McpServerDeps["reflect"]>; memberId: string } {
  const port = deps.reflect;
  if (port === undefined) {
    safe(() => deps.onReflectInvalid?.());
    throw reflectDeniedError("not_configured");
  }
  const memberId = identity.memberId;
  if (memberId === undefined) {
    safe(() => deps.onReflectDenied?.());
    throw reflectDeniedError("no_member"); // reflect reads as a member: an organisation API key has no viewer to scope by
  }
  const query = input.query.trim();
  if (query === "" || query.length > MAX_REFLECT_QUERY_LENGTH) {
    safe(() => deps.onReflectInvalid?.());
    throw invalidArgument(`query must be 1 to ${MAX_REFLECT_QUERY_LENGTH} characters`);
  }
  return { query, port, memberId };
}

type ReflectOut = Awaited<ReturnType<NonNullable<McpServerDeps["reflect"]>["execute"]>>;

function toWireReflectOutput(out: ReflectOut): WireReflectOutput {
  if (out.status === "denied" || out.status === "abstained") {
    return { status: "abstained", reason: out.reason, citations: [], contains_restricted: false, suggested_next: [LIST_NEXT] };
  }
  if (out.status === "no_results") {
    return { status: "no_results", citations: [], contains_restricted: false, suggested_next: [{ action: "knowhow_remember", reason: "no matching memory: save one if it is worth keeping" }] };
  }
  return {
    status: "answered",
    answer: out.answer,
    citations: out.citations.map((c) => ({
      key: c.citationKey,
      ref: renderRef(c.ref),
      title: c.title,
      quote: c.quote,
      trust_tier: c.trustTier,
      epistemic_status: c.epistemicStatus,
      ...(c.unverified === true && { unverified: true as const }),
      ...(c.origin !== undefined && { origin: c.origin }),
      ...(c.injectionSuspected === true && { injection_suspected: true as const }),
    })),
    // Absent means unknown: fail closed to restricted.
    contains_restricted: out.containsRestricted !== false,
    unverified: true,
    suggested_next: [{ action: "knowhow_my_memories", reason: "list your own memories to check or remove a cited note" }],
  };
}

export async function handleReflectTool(input: WireReflectInput, identity: ResolvedIdentityForQuery, deps: ReflectDeps): Promise<WireReflectOutput> {
  const { query, port, memberId } = checkReflectPreconditions(input, identity, deps);
  const scope = input.scope ?? "memory";
  const queryContext = buildObservedQueryContext("search", identity, undefined, true, { onViewerMissing: deps.onViewerMissing, onVisibilityRead: deps.onVisibilityRead });
  // The level stays the key's own: search/app's reflect widens ONLY its memory-source retrieval (restricted in the SQL to memory sources),
  // so the knowledge base is never read above the key's level (review 2026-12-29).
  let out: ReflectOut;
  try {
    out = await port.execute(query, scope, memberId, queryContext);
  } catch (cause) {
    if (cause instanceof McpToolError) throw cause;
    // Constructor name only, never the message (a provider or database error can carry anything).
    safe(() => deps.reflectLog?.("mcp.reflect_failed", { tenantId: identity.tenantId, memberId, errorClass: cause instanceof Error ? cause.constructor.name : typeof cause }, "warn"));
    throw notesFailure("INVALID_ARGUMENT", "unavailable", "reflect is unavailable; retry shortly", { retry_after_s: 30 });
  }
  const wire = toWireReflectOutput(out);
  const fields = wire.status === "answered" ? { status: "answered", citations: out.status === "answered" ? out.citations.length : 0, containsRestricted: wire.contains_restricted } : { status: wire.status, ...(wire.status === "abstained" && { reason: wire.reason }), citations: 0 };
  safe(() => deps.reflectLog?.("mcp.reflect_call", { tenantId: identity.tenantId, memberId, queryLength: query.length, ...fields }, "reason" in fields && fields.reason === "budget_exhausted" ? "warn" : "info"));
  return wire;
}

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    // telemetry is best-effort
  }
}
