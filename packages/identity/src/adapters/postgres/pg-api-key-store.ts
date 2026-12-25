// Postgres-backed `ApiKeyStore` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `ApiKeyStore`, this adapter package provides `PgApiKeyStore`).
//
// Goes through the `identity.resolve_api_key` SECURITY DEFINER function
// (migrations/0001_identity_schema.sql), never a direct `SELECT` on
// `identity.api_key` — the resolution DB role has no direct SELECT grant on
// the base table, only EXECUTE on this function (spec-identity.md "RLS vs.
// resolution-before-tenant-context"). `identity/`'s own adapter is wired at
// the composition root to exactly one fixed connection (the default pool),
// never routed through a `db_target` (spec-identity.md "resolution-time
// subtlety") — that wiring choice lives in apps/server's composition root,
// not here.
//
// Runs under the least-privilege `identity_resolution` role (resolve-with-
// role.ts, shared with PgWebhookTokenStore/PgOAuthClientStore.
// findByIssuerAndClientId) — the mechanism that makes infra/ansible/roles/
// knowhow/templates/grant-identity-resolution.sql.j2's EXECUTE-only/no-SELECT
// grant structurally meaningful (code-review finding: without the role
// switch, that grant was a no-op against this store's real runtime queries).

import type { Counter } from "../../app/metrics-counter.js";
import type { AccessLevel } from "../../domain/principal.js";
import type { ApiKeyRecord, ApiKeyStatus, ApiKeyStore } from "../../domain/api-key-store.js";
import type { PgPool } from "./pg-pool.js";
import { resolveWithRole } from "./resolve-with-role.js";

interface ResolveApiKeyRow {
  tenant_id: string;
  access_level: AccessLevel;
  subject: string;
  status: ApiKeyStatus;
  default_scopes: string[] | null;
}

const RESOLVE_API_KEY_SQL = "SELECT * FROM identity.resolve_api_key($1)";

export class PgApiKeyStore implements ApiKeyStore {
  constructor(
    private readonly pool: PgPool,
    private readonly roleFallbackCounter?: Counter,
  ) {}

  async findByTokenHash(tokenHash: Buffer): Promise<ApiKeyRecord | null> {
    const rows = await resolveWithRole<ResolveApiKeyRow>(this.pool, RESOLVE_API_KEY_SQL, [tokenHash], {
      roleFallbackCounter: this.roleFallbackCounter,
    });
    const row = rows[0];

    if (!row) {
      return null;
    }

    return {
      tenantId: row.tenant_id,
      accessLevel: row.access_level,
      subject: row.subject,
      status: row.status,
      ...(row.default_scopes ? { defaultScopes: row.default_scopes } : {}),
    };
  }
}
