/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Driven port for AgentKeyResolver (mirrors WebhookTokenStore; spec-agent-notes.md D8/D13/D14).

/** Token prefix: lets secret scanners and the notes secret tripwire (R20b) recognise a key. */
export const AGENT_KEY_PREFIX = "knk_";

export type AgentKeyStatus = "active" | "revoked";

/** Row returned by `identity.resolve_agent_key` — never the hash. Plain DTO (rule 10). */
export interface AgentKeyRecord {
  tenantId: string;
  userId: string;
  displayName: string;
  status: AgentKeyStatus;
  /** ISO 8601. */
  expiresAt: string;
  /** `memory_write` capability (spec-shared-memory.md D5); false for pre-existing keys. */
  memoryWrite: boolean;
}

export interface AgentKeyStore {
  /** `null` on a miss. */
  findByKeyHash(keyHash: Buffer): Promise<AgentKeyRecord | null>;
  /** Best-effort `last_used_at = now()`; the caller never awaits it on the critical path. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  touchLastUsed(input: { tenantId: string; keyHash: Buffer }): Promise<void>;
}
