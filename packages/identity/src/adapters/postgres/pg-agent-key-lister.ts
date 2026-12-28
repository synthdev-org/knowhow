/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Postgres `AgentKeyLister` (mirrors PgWebhookTokenLister). Never selects key_hash.

import type { AgentKeyLister, AgentKeySummary } from "../../domain/agent-key-issuer.js";
import type { AgentKeyStatus } from "../../domain/agent-key-store.js";
import { toIso, toIsoOrNull } from "./iso-timestamp.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

interface AgentKeySummaryRow {
  id: string;
  tenant_id: string;
  user_id: string;
  display_name: string;
  status: AgentKeyStatus;
  created_at: string | Date;
  expires_at: string | Date;
  last_used_at: string | Date | null;
  memory_write: boolean;
}

// `$2::uuid IS NULL` keeps one statement for both the tenant-wide and per-user listing.
const SELECT_AGENT_KEYS_SQL = `
  SELECT id, tenant_id, user_id, display_name, status, created_at, expires_at, last_used_at, memory_write
  FROM identity.agent_key
  WHERE tenant_id = $1 AND ($2::uuid IS NULL OR user_id = $2::uuid)
  ORDER BY created_at DESC, id
`;

export class PgAgentKeyLister implements AgentKeyLister {
  constructor(private readonly pool: PgPool) {}

  async list(input: { tenantId: string; userId?: string }): Promise<AgentKeySummary[]> {
    const rows = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows: selected } = await client.query<AgentKeySummaryRow>(SELECT_AGENT_KEYS_SQL, [input.tenantId, input.userId ?? null]);
      return selected;
    });
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      displayName: row.display_name,
      status: row.status,
      createdAt: toIso(row.created_at),
      expiresAt: toIso(row.expires_at),
      lastUsedAt: toIsoOrNull(row.last_used_at),
      memoryWrite: row.memory_write,
    }));
  }
}
