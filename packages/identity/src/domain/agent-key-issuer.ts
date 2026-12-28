/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Management ports for agent note keys (siblings of the webhook-token trio;
// spec-agent-notes.md D13). Plain DTOs only (rule 10).

import type { AgentKeyStatus } from "./agent-key-store.js";

export interface IssueAgentKeyInput {
  tenantId: string;
  userId: string;
  /** Already validated by the caller (accounts); the store only enforces 1-100 chars. */
  displayName: string;
  /** Grants the `memory_write` capability (D5/OQ2); default false (read-only). */
  memoryWrite?: boolean;
}

/** `token` is the RAW credential: the ONLY place it is ever visible. */
export interface IssuedAgentKey {
  id: string;
  token: string;
  tenantId: string;
  userId: string;
  displayName: string;
  expiresAt: string;
  memoryWrite: boolean;
}

/** Thrown by `AgentKeyIssuer.issue` when the user already holds two active, unexpired keys (R7). */
export class AgentKeyLimitReachedError extends Error {
  constructor() {
    super("A user may hold at most two active agent keys");
    this.name = "AgentKeyLimitReachedError";
  }
}

export interface AgentKeyIssuer {
  issue(input: IssueAgentKeyInput): Promise<IssuedAgentKey>;
}

export interface AgentKeySummary {
  id: string;
  tenantId: string;
  userId: string;
  displayName: string;
  status: AgentKeyStatus;
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  memoryWrite: boolean;
}

export interface AgentKeyLister {
  /** All of the tenant's keys, or only `userId`'s when given. Never includes the hash or the token. */
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  list(input: { tenantId: string; userId?: string }): Promise<AgentKeySummary[]>;
}

/** Idempotent: an unknown or already-revoked key succeeds silently. */
export interface AgentKeyRevoker {
  revoke(input: { tenantId: string; keyId: string }): Promise<void>;
}

/** Idempotent and safe to retry (rule 12): revokes every active key of a user (R9a). Resolves to how many keys this call revoked. */
export interface AgentKeyUserRevoker {
  revokeAllForUser(input: { tenantId: string; userId: string }): Promise<number>;
}
