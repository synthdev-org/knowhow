// MemoryWritePort adapter (docs/plans/plan-agent-memory.md P2-08; spec-shared-memory.md Phase 2 decision 11): maps
// mcp-server's plain DTOs onto the SAME agent-notes use-case instances the listener uses, so CLI and MCP store identical
// documents (R19). No content cache. Metrics and audit events carry closed labels and ids only, never a title or body, and never the key of a rejected write.
import { recordNoteError, type NoteError, type NotesLogger, type NotesMetrics, type Result } from "@knowhow/agent-notes";
import type { MemoryCaller, MemoryFailure, MemoryResult, MemoryWritePort } from "@knowhow/mcp-server";

import type { AgentNotesUseCases } from "./compose-agent-notes.js";

export interface MemoryWritePortDeps {
  useCases: Pick<AgentNotesUseCases, "remember" | "forget" | "forgetAll" | "listNotes" | "share">;
  metrics: NotesMetrics;
  logger: NotesLogger;
  /** The listener's per-credential and per-tenant buckets (R19: same safeguards on both transports). Omitted: unlimited (tests). */
  limiters?: { credential: { tryConsume(key: string): boolean }; tenant: { tryConsume(key: string): boolean } };
  /** Retry hint for a refused call, seconds. */
  rateLimitRetryAfterS?: number;
  /** Feeds `memory_visibility_reads_total{surface=list,viewer_kind=member}`: knowhow_my_memories is always a member read. */
  onVisibilityRead?: (surface: "list", viewerKind: "member") => void;
}

/** NoteError and MemoryFailure mirror each other kind for kind; the assignment is the compile-time proof. */
const failureOf = (error: NoteError): MemoryFailure => error;

type Operation = "remember" | "share" | "unshare" | "forget" | "forget_all" | "list";

export function createMemoryWritePort({ useCases, metrics, logger, limiters, rateLimitRetryAfterS = 1, onVisibilityRead }: MemoryWritePortDeps): MemoryWritePort {
  const finish = <T, U>(operation: Operation, caller: MemoryCaller, key: string | undefined, result: Result<T>, onOk: (value: T) => U): MemoryResult<U> => {
    metrics.tenantSeen(caller.tenantId);
    if (result.ok) return { ok: true, value: onOk(result.value) };
    recordNoteError(metrics, result.error);
    // One failure line per operation, closed `reason` (error.kind); never a title or body, and never the key of a rejected write. NotesLogger has no error level, so
    // `unavailable` (an infrastructure fault) is marked severity=error and the rest severity=warn.
    // The key is scanned for secrets too, so it is left out of a rejection line (possible_secret, validation, unknown_field).
    const keyIsSafe = key !== undefined && result.error.kind !== "possible_secret" && result.error.kind !== "validation" && result.error.kind !== "unknown_field";
    logger.warn("memory.failed", { tenantId: caller.tenantId, author: caller.memberId, ...(keyIsSafe && { key }), operation, reason: result.error.kind, severity: result.error.kind === "unavailable" ? "error" : "warn" });
    return { ok: false, error: failureOf(result.error) };
  };
  /** A refusal returns the failure to hand back, or undefined to proceed. Keyed by member (this transport has no token hash). */
  const limited = (operation: Operation, caller: MemoryCaller) => {
    if (!limiters) return undefined;
    const scope = !limiters.credential.tryConsume(`member:${caller.memberId}`) ? "member" : !limiters.tenant.tryConsume(caller.tenantId) ? "tenant" : undefined;
    if (!scope) return undefined;
    metrics.rateLimited(scope);
    logger.warn("memory.failed", { tenantId: caller.tenantId, author: caller.memberId, operation, reason: "rate_limited", severity: "warn" });
    return { ok: false as const, error: { kind: "rate_limited" as const, retryAfterS: rateLimitRetryAfterS } };
  };
  const ids = (caller: MemoryCaller, key: string) => ({ tenantId: caller.tenantId, author: caller.memberId, key });
  const shareVia = async (direction: "share" | "unshare", caller: MemoryCaller, key: string, group?: string) => {
    const refused = limited(direction, caller);
    if (refused) return refused;
    const result = await useCases.share.execute({ tenantId: caller.tenantId, authorUuid: caller.memberId, key, target: direction === "unshare" ? "private" : group !== undefined ? { group } : "org" });
    if (result.ok) logger.info(`memory.${direction}`, { ...ids(caller, key), result: result.value.status });
    // A refusal by the tripwire or render invariants is the only denial a key-addressed share can produce.
    else if (result.error.kind === "possible_secret" || result.error.kind === "validation") logger.warn("memory.denied", { ...ids(caller, key), operation: direction, reason: result.error.kind });
    return finish(direction, caller, key, result, (v) => ({ status: v.status, key: v.key, visibility: v.visibility, ...(v.groupId !== undefined && { groupId: v.groupId }) }));
  };

  return {
    remember: async (caller, { key, fields, visibility, group, ttlDays }) => {
      const refused = limited("remember", caller);
      if (refused) return refused;
      const payload = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      const result = await useCases.remember.execute({ tenantId: caller.tenantId, authorUuid: caller.memberId, authorDisplayName: caller.displayName, key, payload, ...(visibility !== undefined && { visibility }), ...(group !== undefined && { group }), ...(ttlDays !== undefined && { ttlDays }) });
      return finish("remember", caller, key, result, (v) => {
        metrics.accepted(v.visibility);
        logger.info("memory.remember", { ...ids(caller, key), visibility: v.visibility, replaced: v.replaced, via: "mcp", ...(v.expiresAt !== undefined && { expires_at: v.expiresAt }) });
        if (fields.disputes?.length) metrics.disputesWritten();
        if (fields.paths?.length) metrics.anchoredWritten();
        return { status: v.status, key: v.key, visibility: v.visibility, ...(v.groupId !== undefined && { groupId: v.groupId }), replaced: v.replaced };
      });
    },
    share: (caller, { key, group }) => shareVia("share", caller, key, group),
    unshare: (caller, { key }) => shareVia("unshare", caller, key),
    forget: async (caller, { key }) => {
      const refused = limited("forget", caller);
      if (refused) return refused;
      const result = await useCases.forget.execute({ tenantId: caller.tenantId, authorUuid: caller.memberId, key });
      return finish("forget", caller, key, result, (v) => {
        metrics.forgotten(v.visibility);
        logger.info("memory.forget", { ...ids(caller, key), visibility: v.visibility });
        return { status: v.status, key: v.key, visibility: v.visibility };
      });
    },
    forgetAll: async (caller) => {
      const refused = limited("forget_all", caller);
      if (refused) return refused;
      // The use case records the forget-all outcome metric and its own audit line; the confirm literal was enforced by the tool schema.
      const result = await useCases.forgetAll.execute({ tenantId: caller.tenantId, authorUuid: caller.memberId, confirm: true, via: "mcp" });
      return finish("forget_all", caller, undefined, result, (v) => ({
        status: v.status,
        requested: v.requested,
        pendingDropped: v.pendingDropped,
        ...(v.remaining && { remaining: true as const, retryAfterS: v.retryAfterS ?? rateLimitRetryAfterS }),
      }));
    },
    list: async (caller, { limit, cursor }) => {
      const refused = limited("list", caller);
      if (refused) return refused;
      try {
        onVisibilityRead?.("list", "member");
      } catch {
        // telemetry is best-effort
      }
      const result = await useCases.listNotes.execute({
        tenantId: caller.tenantId,
        authorUuid: caller.memberId,
        scope: "mine",
        ...(limit !== undefined && { limit }),
        ...(cursor !== undefined && { cursor }),
      });
      return finish("list", caller, undefined, result, (l) => ({
        // The catalog lists indexed documents only; pending writes appear once indexed.
        items: l.items.map((i) => ({ key: i.key, title: i.title, visibility: i.visibility, ...(i.groupId !== undefined && { group: { id: i.groupId, ...(i.groupName !== undefined && { name: i.groupName }) } }), state: "indexed" as const, updatedAt: i.updatedAt })),
        hasMore: l.hasMore,
        ...(l.cursor !== undefined && { cursor: l.cursor }),
        countMine: l.countMine,
        capAuthor: l.capAuthor,
      }));
    },
  };
}
