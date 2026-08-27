// Postgres-backed OAuthClientLister implementation (architecture rule 3 —
// domain defines OAuthClientLister, this adapter package provides
// PgOAuthClientLister). Mirrors PgApiKeyLister exactly.
//
// MANAGEMENT-path read (known tenantId), subject to the SAME
// tenant_isolation RLS policy identity.oauth_client already carries — needs
// the SAME transactional SET LOCAL app.tenant_id + SELECT + COMMIT sequence
// as PgOAuthClientStore.insert (withTenantConnection, tenant-scoped.ts, via
// PgPool), never a bare query. The explicit WHERE tenant_id = $1 is
// belt-and-braces on top of the RLS predicate — this repo's existing
// convention.

import type { OAuthClientLister } from "../../domain/oauth-client-lister.js";
import type { OAuthClientRecord, OAuthClientStatus } from "../../domain/oauth-client.js";
import type { AccessLevel } from "../../domain/principal.js";
import { toIso } from "./iso-timestamp.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

interface OAuthClientRow {
  id: string;
  tenant_id: string;
  issuer: string;
  client_id: string;
  access_level: AccessLevel;
  status: OAuthClientStatus;
  created_at: string | Date;
  updated_at: string | Date;
  // Operational-visibility columns (0004_oauth_client.sql; OAuthClientRecord's
  // own doc comment on why this is the ONE read path that populates them).
  last_verification_error: string | null;
  last_verification_error_at: string | Date | null;
}

const SELECT_OAUTH_CLIENTS_SQL = `
  SELECT id, tenant_id, issuer, client_id, access_level, status, created_at, updated_at,
         last_verification_error, last_verification_error_at
  FROM identity.oauth_client
  WHERE tenant_id = $1
`;

function mapRow(row: OAuthClientRow): OAuthClientRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    issuer: row.issuer,
    clientId: row.client_id,
    accessLevel: row.access_level,
    status: row.status,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    // Mapped to `undefined`, never `null`, matching OAuthClientRecord's own
    // documented "not populated" sentinel (oauth-client.ts) — a code-review
    // finding: this was the one call site returning `null` for an unset
    // value where every other OAuthClientRecord construction site (and the
    // type's own doc comment) uses `undefined`.
    lastVerificationError: row.last_verification_error ?? undefined,
    lastVerificationErrorAt: row.last_verification_error_at === null ? undefined : toIso(row.last_verification_error_at),
  };
}

export class PgOAuthClientLister implements OAuthClientLister {
  constructor(private readonly pool: PgPool) {}

  async list(input: { tenantId: string }): Promise<OAuthClientRecord[]> {
    const rows = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows: selected } = await client.query<OAuthClientRow>(SELECT_OAUTH_CLIENTS_SQL, [input.tenantId]);
      return selected;
    });

    return rows.map(mapRow);
  }
}
