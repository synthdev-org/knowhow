// Postgres-backed `WebhookTokenStore` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `WebhookTokenStore`, this adapter package provides `PgWebhookTokenStore`).
//
// Goes through the `identity.resolve_webhook_token` SECURITY DEFINER
// function (migrations/0003_webhook_token.sql), never a direct `SELECT` on
// `identity.webhook_token` — the resolution DB role has no direct SELECT
// grant on the base table, only EXECUTE on this function
// (spec-webhook-connector.md "Auth" — decision 1; mirrors PgApiKeyStore's
// own rationale exactly). identity/'s own adapter is wired at the
// composition root to exactly one fixed connection (the default pool),
// never routed through a `db_target` — that wiring choice lives in
// apps/server's composition root, not here.
//
// Runs under the least-privilege `identity_resolution` role (resolve-with-
// role.ts, shared with PgApiKeyStore/PgOAuthClientStore.
// findByIssuerAndClientId) — the mechanism that makes infra/ansible/roles/
// knowhow/templates/grant-identity-resolution.sql.j2's EXECUTE-only/no-SELECT
// grant structurally meaningful (code-review finding: without the role
// switch, that grant was a no-op against this store's real runtime queries).

import type { Counter } from "../../app/metrics-counter.js";
import type { WebhookTokenRecord, WebhookTokenStatus, WebhookTokenStore } from "../../domain/webhook-token-store.js";
import type { PgPool } from "./pg-pool.js";
import { resolveWithRole } from "./resolve-with-role.js";

interface ResolveWebhookTokenRow {
  tenant_id: string;
  container_id: string;
  status: WebhookTokenStatus;
}

const RESOLVE_WEBHOOK_TOKEN_SQL = "SELECT * FROM identity.resolve_webhook_token($1)";

export class PgWebhookTokenStore implements WebhookTokenStore {
  constructor(
    private readonly pool: PgPool,
    private readonly roleFallbackCounter?: Counter,
  ) {}

  async findByTokenHash(tokenHash: Buffer): Promise<WebhookTokenRecord | null> {
    const rows = await resolveWithRole<ResolveWebhookTokenRow>(this.pool, RESOLVE_WEBHOOK_TOKEN_SQL, [tokenHash], {
      roleFallbackCounter: this.roleFallbackCounter,
    });
    const row = rows[0];

    if (!row) {
      return null;
    }

    return {
      tenantId: row.tenant_id,
      containerId: row.container_id,
      status: row.status,
    };
  }
}
