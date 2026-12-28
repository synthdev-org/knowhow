/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Postgres `AgentKeyIssuer` (mirrors PgWebhookTokenIssuer; spec-agent-notes.md D13/R7).
// Generates the `knk_` token here and stores only its hash. The two-active-keys
// limit rides on the partial unique index uq_agent_key_active_slot: the insert
// claims slot 1, then slot 2, with ON CONFLICT DO NOTHING (which waits for a
// concurrent claimant, so concurrent issues cannot overshoot). Expired keys
// are retired first so they free their slot.

import { randomBytes } from "node:crypto";

import { AgentKeyLimitReachedError, type AgentKeyIssuer, type IssuedAgentKey, type IssueAgentKeyInput } from "../../domain/agent-key-issuer.js";
import { hashAgentKey } from "../../domain/hash-token.js";
import { AGENT_KEY_PREFIX } from "../../domain/agent-key-store.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

const RAW_TOKEN_BYTES = 32;
export const DEFAULT_AGENT_KEY_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const RETIRE_EXPIRED_SQL = `
  UPDATE identity.agent_key SET status = 'revoked'
  WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' AND expires_at <= $3
`;

const INSERT_AGENT_KEY_SQL = `
  INSERT INTO identity.agent_key (tenant_id, key_hash, user_id, display_name, slot, expires_at, memory_write)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (tenant_id, user_id, slot) WHERE status = 'active' DO NOTHING
  RETURNING id
`;

export class PgAgentKeyIssuer implements AgentKeyIssuer {
  constructor(
    private readonly pool: PgPool,
    private readonly ttlMs: number = DEFAULT_AGENT_KEY_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  async issue(input: IssueAgentKeyInput): Promise<IssuedAgentKey> {
    const token = AGENT_KEY_PREFIX + randomBytes(RAW_TOKEN_BYTES).toString("base64url");
    const keyHash = hashAgentKey(token);
    const memoryWrite = input.memoryWrite === true;
    const nowMs = this.now();
    const expiresAt = new Date(nowMs + this.ttlMs).toISOString();

    const id = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      await client.query(RETIRE_EXPIRED_SQL, [input.tenantId, input.userId, new Date(nowMs).toISOString()]);
      for (const slot of [1, 2]) {
        const { rows } = await client.query<{ id: string }>(INSERT_AGENT_KEY_SQL, [
          input.tenantId,
          keyHash,
          input.userId,
          input.displayName,
          slot,
          expiresAt,
          memoryWrite,
        ]);
        if (rows[0]) {
          return rows[0].id;
        }
      }
      throw new AgentKeyLimitReachedError();
    });

    return { id, token, tenantId: input.tenantId, userId: input.userId, displayName: input.displayName, expiresAt, memoryWrite };
  }
}
