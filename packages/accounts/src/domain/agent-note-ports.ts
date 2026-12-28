// Plain ports for the two agent-notes actions accounts triggers (spec-shared-memory.md R15, D6). accounts never imports
// agent-notes: the composition root adapts these to its use cases (module-graph has no accounts -> agent-notes edge).

/** Queues deletion of a removed member's PRIVATE notes (shared org notes stay). Idempotent; throws if the purge did not complete. */
export interface MemberNotePurger {
  execute(input: { tenantId: string; targetUserId: string }): Promise<void>;
}

/** Pushes one delete event for `<authorUuid>/<key>` on the tenant; never reads the note. Idempotent. */
export interface AgentNoteDeleter {
  deleteByRef(tenantId: string, sourceId: string): Promise<void>;
}
