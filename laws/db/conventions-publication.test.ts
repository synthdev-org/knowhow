// Phase 2 law, DATABASE-BACKED: the conventions publication law (support/conventions-law.ts) over the REAL
// DocumentIngestService, PgCodeContainerReader and PgConventionRunStore, so the stamp it checks is what is actually
// stored in fact_context and the row it checks is the real one. Runs only against a dedicated test database
// (rule-testing rule 10): see db-support.ts. Without one it registers a skipped test and never connects.
// LIMIT: the test DB user normally bypasses RLS (superuser); isolation here is the stores' explicit tenant predicates.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { DefaultChunker, DocumentIngestService, PgCodeContainerReader, PgContainerIndexingPolicyStore, PgDocumentStore } from "../../packages/indexing/src/index.ts";
import { PgConventionRunStore } from "../../packages/conventions/src/adapters/postgres/pg-convention-run-store.ts";
import { PROFILE_SOURCE, profileSourceId } from "../../packages/conventions/src/domain/profile-identity.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { CONTAINERS, ConventionsLaw, type ConventionsWorld } from "../support/conventions-law.ts";
import { ensureManagementSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const MIGRATIONS = ["0001_create_convention_run.sql", "0002_convention_run_generation_state.sql", "0003_create_convention_rule.sql"].map((f) => path.join(path.dirname(fileURLToPath(import.meta.url)), "../../packages/conventions/src/adapters/postgres/migrations", f));

class PgConventionsLaw extends ConventionsLaw {
  tx?: Tx;

  protected async world(): Promise<ConventionsWorld> {
    this.tx = await openTx();
    const pool = this.tx.pool as any;
    await ensureManagementSchemas(pool);
    const { rows } = await pool.query("SELECT to_regclass('public.convention_run') IS NULL AS missing");
    if (rows[0].missing) await pool.query(readFileSync(MIGRATIONS[0]!, "utf-8"));
    const rule = await pool.query("SELECT to_regclass('public.convention_rule') IS NULL AS missing");
    if (rule.rows[0].missing) await pool.query(readFileSync(MIGRATIONS[2]!, "utf-8"));
    await pool.query(readFileSync(MIGRATIONS[1]!, "utf-8")); // idempotent (ADD COLUMN IF NOT EXISTS): an older leftover table gains the columns
    const tenantId = randomUUID();
    await insertTenant(pool, tenantId, "conventions-law");
    const tenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const ingest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 }, markdown: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } } as never),
      enricher: { enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }), extractPropositions: async () => [], extractEntities: async () => ({ entities: [], relationships: [] }) } as never,
      embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
      tenantResolver,
      documentStore: new PgDocumentStore(pools as never, tenantResolver),
      graphStore: { upsertEntities: async () => {} } as never,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools as never, tenantResolver),
    });
    const seed = (i: number, level: string) =>
      ingest.indexDocument({
        tenantId, source: "code", sourceID: `${CONTAINERS[i]!.repo}:${CONTAINERS[i]!.branch}:src/a.ts`, sourceUrl: null, title: "a", content: "alpha beta gamma", format: "plaintext", assertedAt: "2026-01-01T00:00:00Z",
        metadata: { repo: CONTAINERS[i]!.repo, branch: CONTAINERS[i]!.branch, path: "src/a.ts", language: "typescript" }, contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: level as never },
      });
    return {
      tenantId,
      ingest,
      reader: new PgCodeContainerReader(pools as never, tenantResolver),
      store: new PgConventionRunStore({ pools: pools as never, tenantResolver }),
      setSensitivity: async (i, level) => void (await seed(i, level)),
      profile: async (i) => {
        const { rows } = await pool.query(
          `SELECT d.content, (SELECT max(CASE f.sensitivity WHEN 'confidential' THEN 3 WHEN 'restricted' THEN 2 WHEN 'internal' THEN 1 ELSE 0 END)
                              FROM fact_context f JOIN chunks c ON c.id = f.subject_id WHERE c.document_id = d.id AND f.subject_type = 'chunk') AS rank
           FROM documents d WHERE d.tenant_id = $1 AND d.source = $2 AND d.source_id = $3`,
          [tenantId, PROFILE_SOURCE, profileSourceId(CONTAINERS[i]!.repo, CONTAINERS[i]!.branch)],
        );
        return rows[0] ? { sensitivity: ["public", "internal", "restricted", "confidential"][Number(rows[0].rank)]!, content: rows[0].content as string } : null;
      },
    };
  }

  override runs() {
    return 30;
  }

  override async afterRun() {
    await this.tx?.rollback();
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new PgConventionsLaw());
} else {
  it.skip(`conventions publication law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
