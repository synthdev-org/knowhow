/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Postgres `AgentKeyStore` (mirrors PgWebhookTokenStore): lookup goes through
// the identity.resolve_agent_key SECURITY DEFINER function under the
// identity_resolution role; the best-effort touch is a tenant-scoped
// management-path UPDATE.

import type { Counter } from "../../app/metrics-counter.js";
import type { AgentKeyRecord, AgentKeyStatus, AgentKeyStore } from "../../domain/agent-key-store.js";
import type { PgPool } from "./pg-pool.js";
import { resolveWithRole } from "./resolve-with-role.js";
import { withTenantConnection } from "./tenant-scoped.js";
import { toIso } from "./iso-timestamp.js";

interface ResolveAgentKeyRow {
  tenant_id: string;
  user_id: string;
  display_name: string;
  status: AgentKeyStatus;
  expires_at: string | Date;
  memory_write: boolean;
}

const RESOLVE_AGENT_KEY_SQL = "SELECT * FROM identity.resolve_agent_key($1)";
const TOUCH_AGENT_KEY_SQL = "UPDATE identity.agent_key SET last_used_at = now() WHERE tenant_id = $1 AND key_hash = $2";

export class PgAgentKeyStore implements AgentKeyStore {
  constructor(
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly pool: PgPool,
    private readonly roleFallbackCounter?: Counter,
  ) {}

  async findByKeyHash(keyHash: Buffer): Promise<AgentKeyRecord | null> {
    const rows = await resolveWithRole<ResolveAgentKeyRow>(this.pool, RESOLVE_AGENT_KEY_SQL, [keyHash], {
      roleFallbackCounter: this.roleFallbackCounter,
    });
    const row = rows[0];
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    if (!row) {
      return null;
    }
    return {
      tenantId: row.tenant_id,
      userId: row.user_id,
      displayName: row.display_name,
      status: row.status,
      expiresAt: toIso(row.expires_at),
      memoryWrite: row.memory_write,
    };
  }

  async touchLastUsed(input: { tenantId: string; keyHash: Buffer }): Promise<void> {
    await withTenantConnection(this.pool, input.tenantId, async (client) => {
      await client.query(TOUCH_AGENT_KEY_SQL, [input.tenantId, input.keyHash]);
    });
  }
}
