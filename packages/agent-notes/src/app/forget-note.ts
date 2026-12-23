/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// ForgetNote (R5, R16, D12): deletes the CALLER's own note by key. Idempotent; a key that does not exist succeeds.
import { validateKey } from "../domain/grammar.js";
import type { NotePusher } from "../domain/ports.js";
import { fail, ok, type Result } from "../domain/types.js";
import { DEFAULT_NOTES_LIMITS, noopLogger, noteSourceId, type NotesLimits, type NotesLogger } from "./config.js";

export interface ForgetInput {
  tenantId: string;
  authorUuid: string;
  key: string;
}

export class ForgetNote {
  constructor(private readonly deps: { pusher: NotePusher; limits?: NotesLimits; logger?: NotesLogger }) {}

  async execute(input: ForgetInput): Promise<Result<{ status: "accepted"; key: string }>> {
    const key = validateKey(input.key);
    if (!key.ok) return key;
    try {
      // The sourceId is built from the caller's own uuid, so another author's note is unreachable (D12).
      await this.deps.pusher.push(input.tenantId, { type: "delete", sourceId: noteSourceId(input.authorUuid, key.value) });
    } catch {
      return fail({ kind: "unavailable", retryAfterS: (this.deps.limits ?? DEFAULT_NOTES_LIMITS).retryAfterS, retryable: true });
    }
    (this.deps.logger ?? noopLogger).info("agent_notes.write", { tenantId: input.tenantId, author: input.authorUuid, key: key.value, operation: "forget" });
    return ok({ status: "accepted", key: key.value });
  }
}
