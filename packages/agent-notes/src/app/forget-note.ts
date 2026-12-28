/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// ForgetNote (R5, R16, D12): deletes the CALLER's own note by key. Idempotent; a key that does not exist succeeds.
import { validateKey } from "../domain/grammar.js";
import type { NoteCatalog, NotePusher } from "../domain/ports.js";
import { fail, ok, type NoteVisibility, type Result } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, noteSourceId, type NotesLimits, type NotesLogger } from "./config.js";

export interface ForgetInput {
  tenantId: string;
  authorUuid: string;
  key: string;
}

export class ForgetNote {
  constructor(private readonly deps: { pusher: NotePusher; catalog?: NoteCatalog; limits?: NotesLimits; logger?: NotesLogger }) {}

  async execute(input: ForgetInput): Promise<Result<{ status: "accepted"; key: string; visibility: NoteVisibility | "unknown" }>> {
    const key = validateKey(input.key);
    if (!key.ok) return key;
    const sourceId = noteSourceId(input.authorUuid, key.value);
    // The label for the forgotten metric only: the caller's own note, viewer-scoped; any failure or a not-yet-indexed note is "unknown".
    const visibility = await this.deps.catalog?.find(input.tenantId, sourceId, input.authorUuid).then((f) => f?.visibility ?? "unknown", () => "unknown" as const) ?? "unknown";
    try {
      // The sourceId is built from the caller's own uuid, so another author's note is unreachable (D12).
      await this.deps.pusher.push(input.tenantId, { type: "delete", sourceId });
    } catch {
      return fail({ kind: "unavailable", retryAfterS: (this.deps.limits ?? DEFAULT_NOTES_LIMITS).retryAfterS, retryable: true });
    }
    (this.deps.logger ?? noopLogger).info("agent_notes.write", { tenantId: input.tenantId, author: input.authorUuid, key: key.value, operation: "forget" });
    return ok({ status: "accepted", key: key.value, visibility });
  }
}
