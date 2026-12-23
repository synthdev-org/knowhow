/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Adapters from connectors-runtime's use cases to this module's ports (barrel imports only, rule 14).
// Every remote call has an explicit timeout (rule 12); a timeout surfaces as a throw the use case maps to `unavailable`.
import {
  type IngestSourcedPushEvent,
  type PushInboxStatus,
  type SourcedPushSource,
} from "@knowhow/connectors-runtime";
import { withTimeout } from "@knowhow/timeouts";

import type { NoteInboxStatus, NotePusher, NoteSyncEvent } from "../../domain/ports.js";
import { AGENT_NOTES_CONTAINER_REF, AGENT_NOTES_SOURCE, agentNotesScopesAllowed } from "../../domain/scope.js";

export const NOTES_REMOTE_TIMEOUT_MS = 5000;

/** The registration `main.ts` hands to `IngestSourcedPushEvent` and `DeliverPushEvents` (D1, D3). */
export const agentNotesSourcedPushSource: SourcedPushSource = {
  source: AGENT_NOTES_SOURCE,
  containerRef: AGENT_NOTES_CONTAINER_REF,
  scopesAllowed: agentNotesScopesAllowed,
};

export class RuntimeNotePusher implements NotePusher {
  constructor(
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly ingest: Pick<IngestSourcedPushEvent, "execute">,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly now: () => Date = () => new Date(),
    private readonly timeoutMs: number = NOTES_REMOTE_TIMEOUT_MS,
  ) {}

  async push(tenantId: string, event: NoteSyncEvent): Promise<void> {
    const call =
      event.type === "delete"
        ? this.ingest.execute(tenantId, AGENT_NOTES_SOURCE, AGENT_NOTES_CONTAINER_REF, { type: "delete", sourceId: event.sourceId })
        : this.ingest.execute(
            tenantId,
            AGENT_NOTES_SOURCE,
            AGENT_NOTES_CONTAINER_REF,
            {
              type: "upsert",
              document: {
                sourceId: event.sourceId,
                sourceUrl: null,
                title: event.title,
                content: event.content,
                format: event.format,
                // Receipt time only; callers cannot supply a timestamp (spec "Note shape").
                assertedAt: this.now().toISOString(),
                metadata: {},
              },
            },
            { scopes: event.scopes },
          );
    await withTimeout(call, this.timeoutMs, "agent-notes push");
  }
}

export class RuntimeNoteInboxStatus implements NoteInboxStatus {
  constructor(
    private readonly status: Pick<PushInboxStatus, "pendingCount" | "statusOf">,
    private readonly timeoutMs: number = NOTES_REMOTE_TIMEOUT_MS,
  ) {}

  pendingCount(tenantId: string, sourceIdPrefix?: string): Promise<number> {
    return withTimeout(this.status.pendingCount(tenantId, sourceIdPrefix), this.timeoutMs, "agent-notes inbox pendingCount");
  }

  async statusOf(tenantId: string, sourceId: string): Promise<{ state: "pending" | "parked" | "none"; reason?: string }> {
    const s = await withTimeout(this.status.statusOf(tenantId, sourceId), this.timeoutMs, "agent-notes inbox statusOf");
    return s.reason === undefined ? { state: s.state } : { state: s.state, reason: s.reason };
  }
}
