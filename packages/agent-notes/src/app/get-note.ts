/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// GetNote (R24): the caller's own note state. Never reads another author's namespace.
import { validateKey } from "../domain/grammar.js";
import type { NoteCatalog, NoteInboxStatus } from "../domain/ports.js";
import { fail, ok, type NoteVisibility, type Result } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS, noteSourceId, type NotesLimits } from "./config.js";

export type NoteState =
  | { state: "indexed"; title: string; updatedAt: string; visibility: NoteVisibility; groupId?: string }
  | { state: "pending" }
  | { state: "parked"; reason?: string }
  | { state: "absent" };

export class GetNote {
  constructor(private readonly deps: { catalog: NoteCatalog; inbox: NoteInboxStatus; limits?: NotesLimits }) {}

  async execute(input: { tenantId: string; authorUuid: string; key: string }): Promise<Result<NoteState>> {
    const key = validateKey(input.key);
    if (!key.ok) return key;
    const sourceId = noteSourceId(input.authorUuid, key.value);
    try {
      // A parked or pending row means the newest write is not indexed yet, so it wins over an older indexed copy.
      const inbox = await this.deps.inbox.statusOf(input.tenantId, sourceId);
      if (inbox.state === "parked") return ok({ state: "parked", ...(inbox.reason !== undefined && { reason: inbox.reason }) });
      if (inbox.state === "pending") return ok({ state: "pending" });
      const found = await this.deps.catalog.find(input.tenantId, sourceId, input.authorUuid);
      return ok(found ? { state: "indexed", title: found.title, updatedAt: found.updatedAt, visibility: found.visibility, ...(found.groupId !== undefined && { groupId: found.groupId }) } : { state: "absent" });
    } catch {
      return fail({ kind: "unavailable", retryAfterS: (this.deps.limits ?? DEFAULT_NOTES_LIMITS).retryAfterS, retryable: true });
    }
  }
}
