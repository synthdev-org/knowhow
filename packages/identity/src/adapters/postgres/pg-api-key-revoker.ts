// Postgres-backed `ApiKeyRevoker` implementation (architecture rule 3 —
// domain defines `ApiKeyRevoker`, this adapter package provides
// `PgApiKeyRevoker`).
//
// Management-path write, same transactional `SET LOCAL app.tenant_id` +
// UPDATE + COMMIT sequence as `PgApiKeyIssuer` (`withTenantConnection`,
// tenant-scoped.ts — via `PgPool`). Idempotent by construction: zero rows
// affected (unknown keyId, or a keyId already `revoked`) is a silent
// success, never an error — matching `ApiKeyRevoker`'s domain contract
// (spec-accounts.md amendment 2).

import type { ApiKeyRevoker } from "../../domain/api-key-revoker.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

const REVOKE_API_KEY_SQL = `
  UPDATE identity.api_key
  SET status = 'revoked'
  WHERE tenant_id = $1 AND id = $2
`;

export class PgApiKeyRevoker implements ApiKeyRevoker {
  constructor(private readonly pool: PgPool) {}

  async revoke(input: { tenantId: string; keyId: string }): Promise<void> {
    await withTenantConnection(this.pool, input.tenantId, async (client) => {
      await client.query(REVOKE_API_KEY_SQL, [input.tenantId, input.keyId]);
    });
  }
}
