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

const USER_SUBJECT = /^user:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export class AgentKeyAuthenticator implements NotesAuthenticator {
  constructor(private readonly resolver: Pick<AgentKeyResolver, "resolve">) {}

  async authenticate(token: string): Promise<NotesAuthResult> {
    const resolved = await this.resolver.resolve({ kind: "agent_note_key", token });
    if (!resolved.ok) return { ok: false, reason: resolved.reason };
    const uuid = USER_SUBJECT.exec(resolved.principal.subject)?.[1];
    // A subject we cannot attribute is never accepted as an author (R8).
    if (!uuid) return { ok: false, reason: "unauthenticated" };
    return { ok: true, tenantId: resolved.principal.tenantId, authorUuid: uuid, displayName: resolved.displayName };
  }
}
