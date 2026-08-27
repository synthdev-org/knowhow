// Postgres-backed `WebhookTokenRevoker` implementation (architecture rule 3 —
// domain defines `WebhookTokenRevoker`, this adapter package provides
// `PgWebhookTokenRevoker`).
//
// Management-path write, same transactional `SET LOCAL app.tenant_id` +
// UPDATE + COMMIT sequence as `PgWebhookTokenIssuer` (`withTenantConnection`,
// tenant-scoped.ts — via `PgPool`). Idempotent by construction: zero rows
// affected (unknown tokenId, or a tokenId already `revoked`) is a silent
// success, never an error — matching `WebhookTokenRevoker`'s domain
// contract (mirrors PgApiKeyRevoker exactly; spec-webhook-connector.md
// "Recovery from a lost or leaked token": revoke must be safe to call
// immediately, without first checking current state).

import type { WebhookTokenRevoker } from "../../domain/webhook-token-revoker.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

const REVOKE_WEBHOOK_TOKEN_SQL = `
  UPDATE identity.webhook_token
  SET status = 'revoked'
  WHERE tenant_id = $1 AND id = $2
`;

export class PgWebhookTokenRevoker implements WebhookTokenRevoker {
  constructor(private readonly pool: PgPool) {}

  async revoke(input: { tenantId: string; tokenId: string }): Promise<void> {
    await withTenantConnection(this.pool, input.tenantId, async (client) => {
      await client.query(REVOKE_WEBHOOK_TOKEN_SQL, [input.tenantId, input.tokenId]);
    });
  }
}
