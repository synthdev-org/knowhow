// Postgres-backed `WebhookTokenIssuer` implementation (architecture rule 3).
//
// Writes `identity.webhook_token` directly (never through the
// `resolve_webhook_token` SECURITY DEFINER function — that function only
// ever SELECTs, and only the resolution role uses it; this is the
// MANAGEMENT path, which runs under ordinary base-table RLS, mirroring
// PgApiKeyIssuer's own rationale exactly). `SET LOCAL app.tenant_id` must
// precede the INSERT on the SAME connection for the tenant_isolation
// policy's implicit WITH CHECK to admit the new row.
//
// Generates the raw token here (never accepts one from a caller) — a
// cryptographically random value, hashed with the SAME `hashWebhookToken`
// function the resolve-time path compares against, so this adapter is the
// single producer of the invariant "identity.webhook_token.key_hash is
// always hashWebhookToken(the token that was returned to the caller)".

import { randomBytes } from "node:crypto";

import type {
  IssueWebhookTokenInput,
  IssuedWebhookToken,
  WebhookTokenIssuer,
} from "../../domain/webhook-token-issuer.js";
import { hashWebhookToken } from "../../domain/hash-token.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

/** 32 random bytes, base64url-encoded — ample entropy (256 bits, well above the spec's >=128-bit floor) for a bearer credential. */
const RAW_TOKEN_BYTES = 32;

interface InsertedWebhookTokenRow {
  id: string;
}

const INSERT_WEBHOOK_TOKEN_SQL = `
  INSERT INTO identity.webhook_token (tenant_id, key_hash, container_id)
  VALUES ($1, $2, $3)
  RETURNING id
`;

export class PgWebhookTokenIssuer implements WebhookTokenIssuer {
  constructor(private readonly pool: PgPool) {}

  async issue(input: IssueWebhookTokenInput): Promise<IssuedWebhookToken> {
    const token = randomBytes(RAW_TOKEN_BYTES).toString("base64url");
    const tokenHash = hashWebhookToken(token);

    const row = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows } = await client.query<InsertedWebhookTokenRow>(INSERT_WEBHOOK_TOKEN_SQL, [
        input.tenantId,
        tokenHash,
        input.containerId,
      ]);
      const inserted = rows[0];
      if (!inserted) {
        throw new Error("identity.webhook_token insert returned no row");
      }
      return inserted;
    });

    return {
      id: row.id,
      token,
      tenantId: input.tenantId,
      containerId: input.containerId,
    };
  }
}
