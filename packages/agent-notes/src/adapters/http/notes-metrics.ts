/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The metric callbacks the HTTP edge emits (R21). The module never imports OpenTelemetry; `apps/server` builds the
// instruments (architecture rule 13) and passes this plain object in. Every label set is a closed enum.

export type RejectedReason =
  | "validation"
  | "unknown_field"
  | "too_large"
  | "unsupported_media_type"
  | "invalid_json"
  | "possible_secret"
  | "disputed_not_found"
  | "unauthenticated"
  | "tenant_unusable"
  | "limit_reached"
  | "inbox_backlog"
  | "unavailable"
  | "rate_limited"
  | "method_not_allowed"
  | "internal";

export interface NotesMetrics {
  accepted(): void;
  forgotten(): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  rejected(reason: RejectedReason): void;
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  rateLimited(scope: "credential" | "tenant" | "ip"): void;
  limitReached(scope: "tenant" | "author"): void;
  inboxBacklog(): void;
  secretRejected(): void;
  pushError(): void;
  disputesWritten(): void;
  anchoredWritten(): void;
  /** Lets the sampled gauges (`note_count`) know which tenants were recently active in this process. */
  tenantSeen(tenantId: string): void;
}

export const noopNotesMetrics: NotesMetrics = {
  accepted: () => undefined,
  forgotten: () => undefined,
  rejected: () => undefined,
  rateLimited: () => undefined,
  limitReached: () => undefined,
  inboxBacklog: () => undefined,
  secretRejected: () => undefined,
  pushError: () => undefined,
  disputesWritten: () => undefined,
  anchoredWritten: () => undefined,
  tenantSeen: () => undefined,
};
