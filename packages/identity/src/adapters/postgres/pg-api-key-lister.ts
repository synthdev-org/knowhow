// Postgres-backed `ApiKeyLister` implementation (architecture rule 3 —
// domain defines `ApiKeyLister`, this adapter package provides
// `PgApiKeyLister`).
//
// This is a MANAGEMENT-path read (known tenantId), subject to the SAME
// tenant_isolation RLS policy `identity.api_key` already carries — so it
// needs the SAME transactional `SET LOCAL app.tenant_id` + SELECT + COMMIT
// sequence as `PgApiKeyIssuer` (`withTenantConnection`, tenant-scoped.ts —
// via `PgPool`), never a bare `PgClient` query. `SET LOCAL`, never bare
// `SET`, per spec-tenancy.md decision 1. The
// explicit `WHERE tenant_id = $1` is belt-and-braces on top of the RLS
// predicate — this repo's existing convention (mirrors PgApiKeyIssuer's own
// comment on this).
//
// Never selects `key_hash` — the raw token is unrecoverable by design
// (spec-accounts.md amendment 2); this adapter cannot leak it because it
// never reads the column.

import type { ApiKeyLister, ApiKeySummary } from "../../domain/api-key-lister.js";
import type { ApiKeyStatus } from "../../domain/api-key-store.js";
import type { AccessLevel } from "../../domain/principal.js";
import { toIso, toIsoOrNull } from "./iso-timestamp.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

interface ApiKeySummaryRow {
  id: string;
  tenant_id: string;
  access_level: AccessLevel;
  subject: string;
  status: ApiKeyStatus;
  created_at: string | Date;
  last_used_at: string | Date | null;
  default_scopes: string[] | null;
}

const SELECT_API_KEYS_SQL = `
  SELECT id, tenant_id, access_level, subject, status, created_at, last_used_at, default_scopes
  FROM identity.api_key
  WHERE tenant_id = $1
`;

function mapRow(row: ApiKeySummaryRow): ApiKeySummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    accessLevel: row.access_level,
    subject: row.subject,
    status: row.status,
    createdAt: toIso(row.created_at),
    lastUsedAt: toIsoOrNull(row.last_used_at),
    ...(row.default_scopes ? { defaultScopes: row.default_scopes } : {}),
  };
}

export class PgApiKeyLister implements ApiKeyLister {
  constructor(private readonly pool: PgPool) {}

  async list(input: { tenantId: string }): Promise<ApiKeySummary[]> {
    const rows = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows: selected } = await client.query<ApiKeySummaryRow>(SELECT_API_KEYS_SQL, [
        input.tenantId,
      ]);
      return selected;
    });

    return rows.map(mapRow);
  }
}
