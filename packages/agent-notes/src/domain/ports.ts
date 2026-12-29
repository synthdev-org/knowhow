/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Ports the use cases need from other modules (spec-agent-notes.md "Ports and DTOs"). Plain DTOs only (rule 10).
// Each remote call is handled like a remote call (rule 12): the use cases map failures to typed results.

import type { NoteVisibility } from "./types.js";

export type NoteSyncEvent =
  | {
      type: "upsert";
      sourceId: string;
      title: string;
      content: string;
      format: "markdown";
      scopes: string[];
      visibility: NoteVisibility;
      /** `user:<authorUuid>` from the authenticated caller, never the request body. */
      ownerSubject: string;
      /** Target group of a `group` note (plan-memory-groups.md); absent otherwise. */
      groupId?: string;
      /** Share stamp (`user:<uuid>` and ISO time); set only on a private-to-org transition, absent otherwise. */
      sharedBy?: string;
      sharedAt?: string;
      /** ISO 8601 expiry; absent = never expires. */
      expiresAt?: string;
    }
  | { type: "delete"; sourceId: string };

/** Adapter over connectors-runtime `IngestSourcedPushEvent`. Idempotent and retry-safe. */
export interface NotePusher {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  push(tenantId: string, event: NoteSyncEvent): Promise<void>;
}

/** Drops the caller's not-yet-indexed upserts (forget-all's pending half). The prefix is derived from the authenticated author only. */
export interface NotePendingUpserts {
  /** `visibility` narrows to pending upserts pushed with that visibility (member removal passes "private"). */
  dropUpsertsForAuthor(tenantId: string, authorUuid: string, visibility?: NoteVisibility): Promise<number>;
}

export interface NoteCatalogItem {
  sourceId: string;
  title: string;
  updatedAt: string;
  visibility: NoteVisibility;
  /** Present only for a `group` note. */
  groupId?: string;
}

/** Adapter over indexing's `DocumentCatalog` (count, point lookup, keyset page). */
export interface NoteCatalog {
  /** Writer-side count of ALL notes (private included): the tenant cap and the note-count gauge, never member-facing. */
  count(tenantId: string, authorUuid?: string): Promise<number>;
  /** Member-facing count: `org` notes plus the viewer's own private ones. `viewer` is the CALLER's member id; `null` reads `org` only. */
  countVisible(tenantId: string, viewer: string | null, authorUuid?: string): Promise<number>;
  /** A note the viewer cannot see answers exactly like an absent one (no existence oracle). */
  exists(tenantId: string, sourceId: string, viewer: string | null): Promise<boolean>;
  /** Point read for `GetNote` (R24): one indexed note the viewer can see, or null. */
  find(tenantId: string, sourceId: string, viewer: string | null): Promise<{ title: string; updatedAt: string; visibility: NoteVisibility; groupId?: string; expiresAt?: string } | null>;
  /** Stored title/body of a note the viewer can see (share re-push), or null. */
  readBody(tenantId: string, sourceId: string, viewer: string | null): Promise<{ title: string; content: string; visibility: NoteVisibility; groupId?: string; expiresAt?: string } | null>;
  /** Writer-side (every author, private included): one keyset page of notes whose `expiresAt` is at or before `now`. Sweep only, never member-facing. */
  listExpired(tenantId: string, q: { now: string; limit: number; cursor?: string }): Promise<{ items: { sourceId: string; visibility: NoteVisibility; expiresAt: string }[]; hasMore: boolean; cursor?: string }>;
  /** Writer-side (class W): one keyset page of every `group` note's `(sourceId, groupId)`, no body. The group-note hygiene job only, never member-facing. */
  listGroupNotes(tenantId: string, q: { limit: number; cursor?: string }): Promise<{ items: { sourceId: string; groupId: string }[]; hasMore: boolean; cursor?: string }>;
  list(
    tenantId: string,
    q: { viewer: string | null; authorUuid?: string; order: "newest" | "oldest"; limit: number; cursor?: string },
  ): Promise<{ items: NoteCatalogItem[]; hasMore: boolean; cursor?: string }>;
}

/** Adapter over connectors-runtime `PushInboxStatus`. */
export interface NoteInboxStatus {
  /** Waiting rows for the tenant; with `sourceIdPrefix` (`<authorUuid>/`), only that author's (R19a). */
  pendingCount(tenantId: string, sourceIdPrefix?: string): Promise<number>;
  statusOf(tenantId: string, sourceId: string): Promise<{ state: "pending" | "parked" | "none"; reason?: string }>;
}

/** Thrown by a `NoteCatalog` for a cursor it did not mint; the use case maps it to a `422` on `cursor`. */
export class InvalidNoteCursorError extends Error {
  constructor() {
    super("invalid note cursor");
    this.name = "InvalidNoteCursorError";
  }
}

/** Per-tenant note settings (plan-agent-memory.md Phase 4); `undefined` means the tenant has none. Bridged at the composition root. */
export interface TenantNoteSettings {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  defaultTtlDays(tenantId: string): Promise<number | undefined>;
  /** Capture kill switch (plan-memory-auto-capture D5). Implementations fail closed (false) when the setting cannot be read. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  captureAllowed(tenantId: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Observations job ports (spec-shared-memory.md P5-D1 to P5-D8; plan-agent-memory.md Phase 5). agent-notes cannot import
// llm-usage, llm-provider or indexing's settings types (module graph), so every seam is a narrow plain-DTO port bridged in apps/server.
// ---------------------------------------------------------------------------

/** One stored note as the job reads it (writer side: every author, private included). `content` is the stored document, author text. */
export interface CorpusNote {
  sourceId: string;
  title: string;
  visibility: NoteVisibility;
  updatedAt: string;
  expiresAt?: string;
  content: string;
  /** Stored `owner_subject`. A private note whose value is not `user:<owner prefix of its sourceId>` is ungroupable (fail closed); undefined = the adapter does not supply it. */
  ownerSubject?: string | null;
  /** Set iff `visibility` is `group` (plan-memory-groups.md D6). */
  groupId?: string;
}
export interface NoteCorpus {
  /** Keyset page of every note of the tenant; `cursor` is opaque. A forgotten note is simply absent. */
  list(tenantId: string, q: { limit: number; cursor?: string }): Promise<{ items: CorpusNote[]; hasMore: boolean; cursor?: string }>;
}

/** A stored belief, parsed by the adapter from its header. `evidenceRefs` are `<authorUuid>/<key>` note refs. */
export interface StoredBelief {
  sourceId: string;
  visibility: NoteVisibility;
  /** Set iff private: the owner whose notes it was built from. */
  ownerUuid?: string;
  /** Set iff group: the one group whose audience this belief has (plan-memory-groups.md D6). */
  groupId?: string;
  evidenceRefs: string[];
  evidenceHash: string;
}
export interface BeliefWrite {
  sourceId: string;
  title: string;
  /** Rendered document (`renderBelief`). */
  content: string;
  visibility: NoteVisibility;
  ownerUuid?: string;
  groupId?: string;
}
/** Over indexing's `DocumentIngest` + `BeliefDocumentLookup`, source `agent-beliefs`. Idempotent per `sourceId`. */
export interface BeliefStore {
  list(tenantId: string): Promise<StoredBelief[]>;
  upsert(tenantId: string, belief: BeliefWrite): Promise<void>;
  delete(tenantId: string, sourceId: string): Promise<void>;
}

/** Model replies are untrusted data: `output` is a JSON string or an already parsed value, never trusted. `tokens` feeds the per-run token cap. */
export interface ModelReply {
  output: unknown;
  tokens: number;
}
export interface BeliefModel {
  /** Call site `observations_grouping`. Titles only, one visibility class. Expected reply: `{"clusters": [[ref, ...], ...]}`. */
  group(input: { visibility: NoteVisibility; notes: { ref: string; title: string }[] }): Promise<ModelReply>;
  /** Call site `observations_belief`. Expected reply: `{"title", "body", "evidence": [ref, ...]}`. */
  write(input: { visibility: NoteVisibility; notes: { ref: string; title: string; content: string }[] }): Promise<ModelReply>;
}

/** The tenant's resolved Phase 4 settings plus the last-run time. */
export interface ObservationSettings {
  enabled: boolean;
  clusterSizeCap: number;
  minIntervalMinutes: number;
  llmConcurrency: number;
  lastRunAt: Date | null;
  /** Budget fields, passed through to `BudgetGate.begin` untouched. */
  spendLimitMicroUsd: number | null;
  period: "daily" | "monthly";
  perRunTokenCap: number | null;
  alertPct: number | null;
}
export interface ObservationSettingsSource {
  resolve(tenantId: string): Promise<ObservationSettings>;
}

export type GateResult<T> = { ran: true; value: T } | { ran: false; reason: string };
/** One run's gate: bounded concurrency, a budget check before every call, and a sticky stop. Bridge of `GuardedRunner` + `BudgetGuard`. */
export interface GateRun {
  /** Checks the budget, then runs `fn`; adds its `tokens` to the run total. After the first stop it admits nothing. */
  run<T extends { tokens: number }>(fn: () => Promise<T>): Promise<GateResult<T>>;
  readonly stopReason: string | null;
}
export interface BudgetGate {
  begin(tenantId: string, settings: ObservationSettings): GateRun;
}

/** Bridge of `MemoryCostingRunRecorder`. `stopReason` is a closed token: a budget stop reason, `completed` or `error`. */
export interface RunRecorder {
  recordRun(tenantId: string, run: { at: Date; stopReason: string; notesProcessed: number }): Promise<void>;
}

/**
 * plan-memory-groups.md D5 / G2: the caller's live group membership, resolved per call (never cached: a TTL would be a revocation delay).
 * Bridged at the composition root to accounts' `ListMemberGroupIds`. Must fail closed: any error is `[]` / `false`.
 */
export interface GroupMembership {
  /** The member's group ids right now; `[]` on any failure. Feeds the viewer predicate's group set for member-facing reads. */
  groupIdsFor(tenantId: string, memberUuid: string): Promise<readonly string[]>;
  /** The member's own groups (id and name) right now, for resolving a share target and naming a note's group to its reader. Never another member's. */
  groupsOf(tenantId: string, memberUuid: string): Promise<readonly { id: string; name: string }[]>;
  /** True only if the group exists in the tenant and the member is currently in it. */
  isMember(tenantId: string, memberUuid: string, groupId: string): Promise<boolean>;
}

/**
 * Which of these group ids still exist in the tenant (plan-memory-groups.md G3). Writer-side, no viewer: the group-note hygiene job and the
 * belief job use it to treat a note of a deleted group as unreadable. Bridged to accounts at the composition root. Fails by throwing; callers
 * treat a failure as "do nothing this run" (never as "gone").
 */
export interface GroupDirectory {
  existing(tenantId: string, groupIds: readonly string[]): Promise<ReadonlySet<string>>;
}
