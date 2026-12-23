/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// PushInboxStatus — narrow read port over the push inbox for ONE registered
// source's container (spec-agent-notes.md D7, R19a, R24). Owned by
// `connectors/runtime`; a producing module adapts it to its own port.

export interface PushInboxDocumentStatus {
  readonly state: "pending" | "parked" | "none";
  /** Coarse reason code for a parked row (never raw error text). */
  readonly reason?: string;
}

export interface PushInboxStatus {
  /** Rows waiting for delivery (not parked) for this tenant; with `sourceIdPrefix`, only rows whose source id starts
   *  with it (a producer's own namespace, e.g. one author's notes, R19a). */
  pendingCount(tenantId: string, sourceIdPrefix?: string): Promise<number>;
  statusOf(tenantId: string, sourceId: string): Promise<PushInboxDocumentStatus>;
  /** Age in seconds of the oldest waiting row; `0` when nothing waits. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  oldestPendingAgeSeconds(tenantId: string): Promise<number>;
}
