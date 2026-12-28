/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Bridges identity's AgentKeyResolver to the notes edge (R6, R8, D14). Only the `agent_note_key` kind is ever offered
// to this resolver, and the resolver only accepts that kind, so isolation is structural in both directions.
import type { AgentKeyResolver } from "@knowhow/identity";

export type NotesAuthResult =
  | { ok: true; tenantId: string; authorUuid: string; displayName: string }
  | { ok: false; reason: "unauthenticated" | "tenant_unusable" };

export interface NotesAuthenticator {
  authenticate(token: string): Promise<NotesAuthResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class AgentKeyAuthenticator implements NotesAuthenticator {
  constructor(
    private readonly resolver: Pick<AgentKeyResolver, "resolve">,
    /** Fired when a valid agent key resolves without a valid memberId (the alertable viewer-resolution failure). */
    private readonly onMemberIdMissing?: () => void,
  ) {}

  async authenticate(token: string): Promise<NotesAuthResult> {
    const resolved = await this.resolver.resolve({ kind: "agent_note_key", token });
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    // Author comes from the resolver-set memberId, never parsed from the subject (shared-memory finding 3);
    // a principal without a valid one is never accepted as an author (R8), fail closed.
    const uuid = resolved.principal.memberId;
    if (!uuid || !UUID.test(uuid)) {
      this.onMemberIdMissing?.();
      return { ok: false, reason: "unauthenticated" };
    }
    return { ok: true, tenantId: resolved.principal.tenantId, authorUuid: uuid, displayName: resolved.displayName };
  }
}
