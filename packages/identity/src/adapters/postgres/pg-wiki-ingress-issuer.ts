// Postgres-backed `WikiIngressIssuer` implementation (architecture rule 3).
// Exact template: pg-api-key-issuer.ts (same BEGIN/SET LOCAL/INSERT/COMMIT
// shape — `identity.wiki_ingress` carries the SAME `tenant_isolation` RLS
// policy `identity.api_key` does, migrations/0001_identity_schema.sql, so
// its management-path INSERT needs the identical `SET LOCAL app.tenant_id`
// discipline on one physical connection before the row is admitted).
//
// Writes `identity.wiki_ingress` directly (never through the
// `resolve_wiki_ingress` SECURITY DEFINER function — that function only
// ever SELECTs, and only the resolution role uses it; this is the
// MANAGEMENT path, under ordinary base-table RLS).

import { hashWikiSharedSecret } from "../../domain/hash-token.js";
import type { ProvisionWikiIngressInput, ProvisionedWikiIngress, WikiIngressIssuer } from "../../domain/wiki-ingress-issuer.js";
import type { PgPool } from "./pg-pool.js";
import { withTenantConnection } from "./tenant-scoped.js";

interface InsertedWikiIngressRow {
  id: string;
}

const INSERT_WIKI_INGRESS_SQL = `
  INSERT INTO identity.wiki_ingress (tenant_id, ingress_key, secret_hash)
  VALUES ($1, $2, $3)
  RETURNING id
`;

export class PgWikiIngressIssuer implements WikiIngressIssuer {
  constructor(private readonly pool: PgPool) {}

  async provision(input: ProvisionWikiIngressInput): Promise<ProvisionedWikiIngress> {
    const secretHash = input.sharedSecret === undefined ? null : hashWikiSharedSecret(input.sharedSecret);

    const row = await withTenantConnection(this.pool, input.tenantId, async (client) => {
      const { rows } = await client.query<InsertedWikiIngressRow>(INSERT_WIKI_INGRESS_SQL, [
        input.tenantId,
        input.ingressKey,
        secretHash,
      ]);
      const inserted = rows[0];
      if (!inserted) {
        throw new Error("identity.wiki_ingress insert returned no row");
      }
      return inserted;
    });

    return { id: row.id, tenantId: input.tenantId, ingressKey: input.ingressKey };
  }
}
