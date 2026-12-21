// Phase 5 law (docs/plans/plan-codebase-conventions.md, Laws table row 5), DATABASE-BACKED, against the real DocumentIngestService,
// PgContainerProfileLookup and PgIndexQuery: a profile pointer is never returned to a caller who cannot retrieve the profile
// (another tenant, or an access level below the profile's sensitivity), over any order of profile publishes, re-publishes at a new
// sensitivity, purges, CONVENTIONS_ENABLED flips and allowlist changes. "Can retrieve" is checked against the REAL fetch path
// (PgIndexQuery.getDetail on the pointed-at document id), plus an independent model of what the pointer must be.
// Runs only against a dedicated test database (rule-testing rule 10): see db-support.ts.
// LIMIT: the test DB user normally bypasses RLS (superuser); isolation here is the adapter's explicit tenant predicates.
import { randomUUID } from "node:crypto";

import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { Tx } from "@quodlex/lexlegis/pg";
import { it } from "vitest";

import { DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgContainerProfileLookup, PgDocumentStore, PgIndexQuery } from "../../packages/indexing/src/index.ts";
import { PgTenantResolver } from "../../packages/tenancy/src/adapters/postgres/pg-tenant-resolver.ts";
import { ensureManagementSchemas, insertTenant, openTx, testDatabaseGate } from "./db-support.ts";

const LEVELS = ["public", "internal", "restricted", "confidential"] as const;
type Level = (typeof LEVELS)[number];
const rank = (l: Level) => LEVELS.indexOf(l);
const SOURCE = "conventions";
const REPO = "acme/a";
const BRANCH = "main";
const PROFILE_ID = `${SOURCE}:${REPO}:${BRANCH}`;

class PgConventionsPointerLaw extends Law {
  tx?: Tx;
  tenants!: [string, string];
  pool!: any;
  ingest!: DocumentIngestService;
  indexQuery!: PgIndexQuery;
  pools!: any;
  resolver!: PgTenantResolver;
  profile: Level | null = null; // the profile's current stamp in tenant 0, null = absent
  enabled = true;
  allowlisted = [true, true];
  problems: string[] = [];
  chunkId!: string;

  override async beforeRun() {
    this.tx = await openTx();
    this.pool = this.tx.pool as any;
    await ensureManagementSchemas(this.pool);
    this.tenants = [randomUUID(), randomUUID()];
    await insertTenant(this.pool, this.tenants[0], "pointer-0");
    await insertTenant(this.pool, this.tenants[1], "pointer-1");
    this.resolver = new PgTenantResolver(this.pool);
    this.pools = { default: this.pool };
    this.ingest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter(Boolean).length }, { plaintext: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 }, markdown: { targetTokens: 100, prefixReserveTokens: 0, overlapTokens: 0 } } as never),
      enricher: { enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }), extractPropositions: async () => [], extractEntities: async () => ({ entities: [], relationships: [] }) } as never,
      embedder: { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-v1" },
      tenantResolver: this.resolver,
      documentStore: new PgDocumentStore(this.pools, this.resolver),
      graphStore: { upsertEntities: async () => {} } as never,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(this.pools, this.resolver),
    });
    this.indexQuery = new PgIndexQuery(this.pools, this.resolver, {} as never);
    this.profile = null;
    this.enabled = true;
    this.allowlisted = [true, true];
    this.problems = [];
    await this.ingest.indexDocument({
      tenantId: this.tenants[0], source: "code", sourceID: `${REPO}:${BRANCH}:src/a.ts`, sourceUrl: null, title: "a", content: "alpha beta gamma", format: "plaintext", assertedAt: "2026-01-01T00:00:00Z",
      metadata: { repo: REPO, branch: BRANCH, path: "src/a.ts", language: "typescript" }, contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity: "internal" },
    });
    const { rows } = await this.pool.query("SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source = 'code' LIMIT 1", [this.tenants[0]]);
    this.chunkId = rows[0].id;
  }

  override async afterRun() {
    await this.tx?.rollback();
  }

  given() {}
  override runs() { return 30; }
  override maxActions() { return 25; }

  private async profileDocId(): Promise<string | null> {
    const { rows } = await this.pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source = $2 AND source_id = $3", [this.tenants[0], SOURCE, PROFILE_ID]);
    return rows[0]?.id ?? null;
  }

  actions() {
    return [
      action("publish", { level: Gen.choice([...LEVELS]) }, async ({ level }) => {
        await this.ingest.indexDocument({
          tenantId: this.tenants[0], source: SOURCE, sourceID: PROFILE_ID, sourceUrl: null, title: "Conventions", content: `conventions of ${REPO} ${level}`, format: "markdown", assertedAt: "2026-01-01T00:00:00Z",
          metadata: { repo: REPO, branch: BRANCH, derived: true }, contextDefaults: { scopes: ["global"], trustTier: 3, sensitivity: level },
        });
        this.profile = level;
      }),
      action("purge", {}, async () => {
        await this.ingest.deleteDocument(this.tenants[0], SOURCE, PROFILE_ID);
        this.profile = null;
      }),
      action("setEnabled", { on: Gen.bool() }, async ({ on }) => void (this.enabled = on)),
      action("setAllowlisted", { t: Gen.int(0, 1), on: Gen.bool() }, async ({ t, on }) => void (this.allowlisted[t] = on)),
      action("lookup", { t: Gen.int(0, 1), access: Gen.choice([...LEVELS]) }, async ({ t, access }) => {
        const tenantId = this.tenants[t]!;
        const lookup = new PgContainerProfileLookup(this.pools, this.resolver, {
          profileSource: SOURCE,
          enabled: this.enabled,
          tenantIds: this.tenants.filter((_, i) => this.allowlisted[i]),
        });
        const pointers = await lookup.lookup({ tenantId, accessLevel: access, refs: [{ type: "chunk", id: this.chunkId }] });
        const got = pointers[0]?.profileDocumentId ?? null;
        const where = `caller tenant ${t}, access ${access}, profile ${this.profile ?? "none"}, enabled ${this.enabled}, allowlisted ${this.allowlisted.join("/")}`;
        if (got !== null) {
          const detail = await this.indexQuery.getDetail({ tenantId, ref: { type: "document", id: got }, accessLevel: access, asOf: "2027-01-01T00:00:00Z", includeSuperseded: false, includeExpired: true });
          if (detail === null) this.problems.push(`pointer ${got} returned to a caller who cannot fetch it (${where})`);
        }
        const expected = t === 0 && this.enabled && this.allowlisted[0] && this.profile !== null && rank(this.profile) <= rank(access) ? await this.profileDocId() : null;
        if (got !== expected) this.problems.push(`pointer ${got ?? "none"}, expected ${expected ?? "none"} (${where})`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.join("; "));
  }
}

const gate = testDatabaseGate();
if (gate.ok) {
  lawTest(() => new PgConventionsPointerLaw());
} else {
  it.skip(`conventions pointer law NOT RUN (needs a dedicated test database): ${gate.reason}`, () => {});
}
