// Postgres-backed OAuthClientRevoker implementation (architecture rule 3 —
// domain defines OAuthClientRevoker, this adapter package provides
// PgOAuthClientRevoker). Mirrors PgApiKeyRevoker exactly.
//
// Management-path write, same transactional SET LOCAL app.tenant_id +
// UPDATE + COMMIT sequence as PgOAuthClientStore.insert (withTenantConnection,
// tenant-scoped.ts, via PgPool). Idempotent by construction: zero rows
// affected (unknown id, or an id already revoked) is a silent success,
// never an error — matching OAuthClientRevoker's domain contract.

import type { OAuthClientRevoker } from "../../domain/oauth-client-revoker.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

const REVOKE_OAUTH_CLIENT_SQL = `
  UPDATE identity.oauth_client
  SET status = 'revoked'
  WHERE tenant_id = $1 AND id = $2
`;

export class PgOAuthClientRevoker implements OAuthClientRevoker {
  constructor(private readonly pool: PgPool) {}

  async revoke(input: { tenantId: string; id: string }): Promise<void> {
    await withTenantConnection(this.pool, input.tenantId, async (client) => {
      await client.query(REVOKE_OAUTH_CLIENT_SQL, [input.tenantId, input.id]);
    });
  }
}
