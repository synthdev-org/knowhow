// Postgres-backed `WebhookTokenLister` implementation (architecture rule 3 —
// domain defines `WebhookTokenLister`, this adapter package provides
// `PgWebhookTokenLister`).
//
// This is a MANAGEMENT-path read (known tenantId), subject to the SAME
// tenant_isolation RLS policy `identity.webhook_token` already carries — so
// it needs the SAME transactional `SET LOCAL app.tenant_id` + SELECT +
// COMMIT sequence as `PgWebhookTokenIssuer` (`withTenantConnection`,
// tenant-scoped.ts — via `PgPool`), never a bare `PgClient` query. `SET
// LOCAL`, never bare `SET`, per spec-tenancy.md decision 1. The explicit
// `WHERE tenant_id = $1` is belt-and-braces on top of the RLS predicate —
// mirrors PgApiKeyLister's own comment on this exactly.
//
// Never selects `key_hash` — the raw token is unrecoverable by design; this
// adapter cannot leak it because it never reads the column.

import type { WebhookTokenLister, WebhookTokenSummary } from "../../domain/webhook-token-lister.js";
import type { WebhookTokenStatus } from "../../domain/webhook-token-store.js";
import { toIso, toIsoOrNull } from "./iso-timestamp.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

interface WebhookTokenSummaryRow {
  id: string;
  tenant_id: string;
  container_id: string;
  status: WebhookTokenStatus;
  created_at: string | Date;
  last_used_at: string | Date | null;
}

const SELECT_WEBHOOK_TOKENS_SQL = `
  SELECT id, tenant_id, container_id, status, created_at, last_used_at
  FROM identity.webhook_token
  WHERE tenant_id = $1
`;

function mapRow(row: WebhookTokenSummaryRow): WebhookTokenSummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    containerId: row.container_id,
    status: row.status,
    createdAt: toIso(row.created_at),
    lastUsedAt: toIsoOrNull(row.last_used_at),
  };
}

export class PgWebhookTokenLister implements WebhookTokenLister {
  constructor(private readonly pool: PgPool) {}

  async list(input: { tenantId: string }): Promise<WebhookTokenSummary[]> {
    const rows = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows: selected } = await client.query<WebhookTokenSummaryRow>(
        SELECT_WEBHOOK_TOKENS_SQL,
        [input.tenantId],
      );
      return selected;
    });

    return rows.map(mapRow);
  }
}
