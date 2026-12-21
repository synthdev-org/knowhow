// Operator tool (plan-codebase-conventions.md Phase 2 "PurgeProfiles"): the single entry point for purging convention profiles
// for an incident, a rollback or a purge-first revert. Standalone script run with `tsx` (`pnpm conventions:purge`, or
// `docker compose exec server ...` once bundled). It WORKS WITH EVERY CONVENTIONS_* FLAG OFF and never reads them; it uses the
// default pool only and a per-tenant `SET LOCAL` through the module's store (never a bypass role), so a purge for tenant A cannot
// touch tenant B. A tenant on a dedicated db_target is counted as failed (exit 2) rather than silently skipped.
//
// Prints one JSON line per tenant (counts only, never content) plus a total, and the module's audit log line per tenant.
// `--dry-run` changes nothing. Exit: 0 done, 1 usage or setup failure, 2 some profile could not be deleted.
import { Pool } from "pg";

import { PgConventionRunStore, PurgeProfiles, ConsoleStructuredLog, type TenantPoolMap } from "@knowhow/conventions";
import { DeleteDocument, ListDocumentRefs, PgDocumentStore } from "@knowhow/indexing";
import { PgTenantLister, PgTenantResolver } from "@knowhow/tenancy";

import { parsePurgeArgs, PURGE_USAGE } from "../conventions-runtime/purge-args.js";

async function main(): Promise<number> {
  const input = parsePurgeArgs(process.argv.slice(2));
  if ("error" in input) {
    console.error(`conventions-purge: ${input.error}\n${PURGE_USAGE}`);
    return 1;
  }
  const url = process.env.TENANCY_DEFAULT_DB_URL ?? process.env.DATABASE_URL;
  const pool = new Pool(url ? { connectionString: url } : { host: process.env.POSTGRES_HOST, port: Number(process.env.POSTGRES_PORT ?? 5432), database: process.env.POSTGRES_DB, user: process.env.POSTGRES_USER, password: process.env.POSTGRES_PASSWORD });
  try {
    const pools = { default: pool } as unknown as TenantPoolMap;
    const tenantResolver = new PgTenantResolver(pool);
    const documentStore = new PgDocumentStore(pools as never, tenantResolver);
    const del = new DeleteDocument({ tenantResolver, documentStore });
    const list = new ListDocumentRefs({ tenantResolver, documentStore });
    const results = await new PurgeProfiles({
      ingest: { deleteDocument: (t, s, id) => del.execute(t, s, id), listDocumentRefs: (t, s) => list.execute(t, s) },
      store: new PgConventionRunStore({ pools, tenantResolver }),
      tenants: new PgTenantLister(pool),
      log: new ConsoleStructuredLog(),
    }).execute(input);
    for (const r of results) console.log("conventions-purge:", JSON.stringify(r));
    const failed = results.reduce((n, r) => n + r.failed, 0);
    console.log("conventions-purge:", JSON.stringify({ tenants: results.length, deleted: results.reduce((n, r) => n + r.deleted, 0), failed, dryRun: input.dryRun === true }));
    return failed > 0 ? 2 : 0;
  } finally {
    await pool.end();
  }
}

main().then((code) => process.exit(code), (error) => {
  console.error("conventions-purge failed:", error instanceof Error ? error.message : "error");
  process.exit(1);
});
