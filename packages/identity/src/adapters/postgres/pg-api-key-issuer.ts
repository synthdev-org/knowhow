// Postgres-backed `ApiKeyIssuer` implementation (architecture rule 3).
//
// Writes `identity.api_key` directly (never through the `resolve_api_key`
// SECURITY DEFINER function — that function only ever SELECTs, and only the
// resolution role uses it; this is the MANAGEMENT path, which runs under
// ordinary base-table RLS per the migration's own comment: "Base-table RLS
// governs the MANAGEMENT path only... always runs with a known tenant
// context (SET LOCAL app.tenant_id)"). `SET LOCAL app.tenant_id` must
// precede the INSERT on the SAME connection for the tenant_isolation policy's
// implicit WITH CHECK to admit the new row — defense-in-depth, matching the
// explicit-predicate-plus-RLS convention every other tenant-scoped write in
// this repo already follows (e.g. indexing/'s tenant-scoped.ts).
//
// Generates the raw token here (never accepts one from a caller) — a
// cryptographically random value, hashed with the SAME `hashApiKeyToken`
// function the resolve-time path compares against, so this adapter is the
// single producer of the invariant "identity.api_key.key_hash is always
// hashApiKeyToken(the token that was returned to the caller)".

import { randomBytes } from "node:crypto";

import type { ApiKeyIssuer, IssueApiKeyInput, IssuedApiKey } from "../../domain/api-key-issuer.js";
import { normalizeDefaultScopes } from "../../domain/default-scopes.js";
import { hashApiKeyToken } from "../../domain/hash-token.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

/** 32 random bytes, base64url-encoded — ample entropy for a bearer credential. */
const RAW_TOKEN_BYTES = 32;

interface InsertedApiKeyRow {
  id: string;
}

const INSERT_API_KEY_SQL = `
  INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, default_scopes)
  VALUES ($1, $2, $3, $4, $5)
  RETURNING id
`;

export class PgApiKeyIssuer implements ApiKeyIssuer {
  constructor(private readonly pool: PgPool) {}

  async issue(input: IssueApiKeyInput): Promise<IssuedApiKey> {
    // Validated before any token is minted or row written (INV-S9 size caps).
    const defaultScopes = input.defaultScopes === undefined ? null : normalizeDefaultScopes(input.defaultScopes);
    const token = randomBytes(RAW_TOKEN_BYTES).toString("base64url");
    const tokenHash = hashApiKeyToken(token);

    const row = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows } = await client.query<InsertedApiKeyRow>(INSERT_API_KEY_SQL, [
        input.tenantId,
        tokenHash,
        input.accessLevel,
        input.subject,
        defaultScopes,
      ]);
      const inserted = rows[0];
      if (!inserted) {
        throw new Error("identity.api_key insert returned no row");
      }
      return inserted;
    });

    return {
      id: row.id,
      token,
      tenantId: input.tenantId,
      accessLevel: input.accessLevel,
      subject: input.subject,
    };
  }
}
