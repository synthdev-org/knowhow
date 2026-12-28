/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Postgres `AgentKeyRevoker` + `AgentKeyUserRevoker` (mirrors PgWebhookTokenRevoker).
// Both are idempotent UPDATEs: zero rows affected is a silent success.

import type { AgentKeyRevoker, AgentKeyUserRevoker } from "../../domain/agent-key-issuer.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

const REVOKE_AGENT_KEY_SQL = "UPDATE identity.agent_key SET status = 'revoked' WHERE tenant_id = $1 AND id = $2";
const REVOKE_ALL_FOR_USER_SQL = "UPDATE identity.agent_key SET status = 'revoked' WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' RETURNING id";

export class PgAgentKeyRevoker implements AgentKeyRevoker, AgentKeyUserRevoker {
  constructor(private readonly pool: PgPool) {}

  async revoke(input: { tenantId: string; keyId: string }): Promise<void> {
    await withTenantConnection(this.pool, input.tenantId, async (client) => {
      await client.query(REVOKE_AGENT_KEY_SQL, [input.tenantId, input.keyId]);
    });
  }

  async revokeAllForUser(input: { tenantId: string; userId: string }): Promise<number> {
    return withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows } = await client.query(REVOKE_ALL_FOR_USER_SQL, [input.tenantId, input.userId]);
      return rows.length;
    });
  }
}
