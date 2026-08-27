// Postgres-backed `WikiIngressStore` implementation (architecture rule 3 —
// adapters implement domain-owned ports; naming convention: `domain` defines
// `WikiIngressStore`, this adapter package provides `PgWikiIngressStore`).
// Exact template: pg-api-key-store.ts.
//
// Goes through the `identity.resolve_wiki_ingress` SECURITY DEFINER function
// (migrations/0001_identity_schema.sql, shipped Phase 1 — seam H), never a
// direct `SELECT` on `identity.wiki_ingress` — the resolution DB role has no
// direct SELECT grant on the base table, only EXECUTE on this function
// (spec-identity.md "RLS vs. resolution-before-tenant-context"). `identity/`'s
// own adapter is wired at the composition root to exactly one fixed
// connection (the default pool), never routed through a `db_target`
// (spec-identity.md "resolution-time subtlety") — that wiring choice lives in
// apps/server's composition root, not here; this class only needs *a*
// `PgClient`, whichever connection it's handed.

import type { WikiIngressRecord, WikiIngressStatus, WikiIngressStore } from "../../domain/wiki-ingress-store.js";
import type { PgClient } from "./pg-client.js";

interface ResolveWikiIngressRow {
  tenant_id: string;
  secret_hash: Buffer | null;
  status: WikiIngressStatus;
}

const RESOLVE_WIKI_INGRESS_SQL = "SELECT * FROM identity.resolve_wiki_ingress($1)";

export class PgWikiIngressStore implements WikiIngressStore {
  constructor(private readonly client: PgClient) {}

  async findByIngressKey(ingressKey: string): Promise<WikiIngressRecord | null> {
    const { rows } = await this.client.query<ResolveWikiIngressRow>(RESOLVE_WIKI_INGRESS_SQL, [
      ingressKey,
    ]);
    const row = rows[0];

    if (!row) {
      return null;
    }

    return {
      tenantId: row.tenant_id,
      secretHash: row.secret_hash,
      status: row.status,
    };
  }
}
