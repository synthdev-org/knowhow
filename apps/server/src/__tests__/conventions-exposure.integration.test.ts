// Plan-codebase-conventions Phase 5 integration (rule 10: dedicated test database only, via vitest.integration.config.ts's guard).
// Real Postgres + the real migration runner, the real DocumentIngestService, PublishProfile (a profile built by the module that
// owns it), PgIndexQuery, Search (with the real PgContainerProfileLookup) and the mcp-server handlers. Every READ goes through a
// connection that drops to a non-bypass role right after BEGIN, so tenant isolation here is real RLS.
//
// R22 uses the PINNED embedder (XenovaEmbedder's DEFAULT_EMBEDDING_MODEL, the same checkpoint the server ships). FALLBACK if its
// ranking drifts (a model bump, or a corpus edit below): first re-check the corpus is still six distinct code files; if "conventions of
// <repo>" falls out of the top 3 only because the model changed, re-pin DEFAULT_EMBEDDING_MODEL back (re-embedding is a deliberate
// migration), and only then, as a recorded decision in the PRD log, widen the assertion to the top 5. Never delete the assertion.
import { randomUUID } from "node:crypto";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";


import { ConsoleStructuredLog, PgConventionRunStore, PublishProfile, PROFILE_SOURCE, profileSourceId, type ProfileEvidence } from "@knowhow/conventions";
import { XenovaEmbedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import {
  DefaultChunker,
  DocumentIngestService,
  PgCodeContainerReader,
  PgContainerIndexingPolicyStore,
  PgContainerProfileLookup,
  PgDocumentStore,
  PgIndexQuery,
  type IndexDocumentInput,
  type Sensitivity,
} from "@knowhow/indexing";
import { handleFetchTool, handleSearchTool } from "@knowhow/mcp-server";
import { GetRef, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const ROLE = "conventions_exposure_rls_role";
const REPO = "acme/payments";
const BRANCH = "main";
const EVIDENCE: ProfileEvidence = {
  frameworks: [{ kind: "language", name: "typescript", proofPath: "tsconfig.json" }],
  packageLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
  layerLayering: { crossUnitEdges: 0, violations: 0, violationShare: 0, pairs: [] },
  measured: [],
  packageGraph: { packages: 0, edges: 0, cycles: [] },
  stats: { filesConsidered: 3, filesParsed: 3, truncated: false, skipped: [] },
};
const PROFILE_SOURCE_ID = profileSourceId(REPO, BRANCH);

const pool = new Pool(PG);
const tenantResolver = new PgTenantResolver(pool);
const rlsPools = {
  default: {
    connect: async () => {
      const client = await pool.connect();
      return {
        release: () => client.release(),
        query: async (sql: string, params?: unknown[]) => {
          const result = await client.query(sql, params);
          if (sql === "BEGIN") await client.query(`SET LOCAL ROLE ${ROLE}`);
          return result;
        },
      };
    },
  },
} as never;

const embedder = new XenovaEmbedder();
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
const enricher = { enrichChunk: vi.fn(async () => ({ summary: "s", intent: "i", questions: [] })), extractPropositions: vi.fn(async () => []), extractEntities: vi.fn(async () => ({ entities: [], relationships: [] })) } as unknown as Enricher;
const ingest = new DocumentIngestService({
  chunker: new DefaultChunker({ countTokens: words }, { plaintext: { targetTokens: 200, prefixReserveTokens: 0, overlapTokens: 0 }, markdown: { targetTokens: 200, prefixReserveTokens: 0, overlapTokens: 0 } } as never),
  enricher,
  embedder,
  tenantResolver,
  documentStore: new PgDocumentStore({ default: pool } as never, tenantResolver),
  graphStore: { upsertEntities: async () => {} } as never,
  containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore({ default: pool } as never, tenantResolver),
});

const A = randomUUID();
const B = randomUUID();
let setup: Pool;

function codeFile(tenantId: string, repo: string, filePath: string, content: string, sensitivity: Sensitivity = "internal") {
  const input: IndexDocumentInput = {
    tenantId, source: "code", sourceID: `${repo}:${BRANCH}:${filePath}`, sourceUrl: null, title: filePath, content, format: "plaintext", assertedAt: "2026-01-01T00:00:00Z",
    metadata: { repo, branch: BRANCH, path: filePath, language: "typescript" }, contextDefaults: { scopes: ["global"], trustTier: 2, sensitivity },
  };
  return ingest.indexDocument(input);
}
const publish = (tenantId: string) =>
  new PublishProfile({
    ingest,
    reader: new PgCodeContainerReader({ default: pool } as never, tenantResolver),
    store: new PgConventionRunStore({ pools: { default: pool } as never, tenantResolver }),
    log: new ConsoleStructuredLog(),
  }).execute({ tenantId, scope: { tenantId, repo: REPO, branch: BRANCH, excludePathRegexes: [] }, evidence: EVIDENCE });

function searchFor(tenantIds: string[], enabled = true) {
  return new Search({
    embedder,
    queryRewriter: { hypotheticalAnswer: async () => ({ answer: "" }) },
    indexQuery: new PgIndexQuery(rlsPools, tenantResolver, { upsertEntities: async () => {} } as never),
    queryPlanner: new QueryPlanner(new RuleBasedClassifier()),
    rankingPolicy: new RankingPolicy(),
    reranker: { scorePairs: async () => [], model: "unused" } as never,
    ...(enabled ? { conventionsPointers: new PgContainerProfileLookup(rlsPools, tenantResolver, { profileSource: PROFILE_SOURCE, enabled: true, tenantIds }) } : {}),
  });
}
const getRef = new GetRef({ indexQuery: new PgIndexQuery(rlsPools, tenantResolver, {} as never) });
const asCaller = (tenantId: string, accessLevel: Sensitivity) => ({ tenantId, accessLevel });
const wireSearch = (search: Search, caller: ReturnType<typeof asCaller>, query: string, conventionsEnabled = true) =>
  handleSearchTool({ query, limit: 10 }, caller, { search: { execute: (q, ctx, opts) => search.execute(q, ctx, { ...opts, noQueryRewrite: true }) }, compactFactContextEnabled: false, conventionsEnabled });

beforeAll(async () => {
  await embedder.embed("warm up");
  setup = new Pool(PG);
  const client = await setup.connect();
  await acquireSchemaResetLock(client);
  await dropModuleSchemas(client);
  await runMigrations(client);
  await client.query(`INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Exposure A', 'active'), ($3, $4, 'Exposure B', 'active')`, [A, `exposure-a-${A}`, B, `exposure-b-${B}`]);
  await client.query(`DROP ROLE IF EXISTS ${ROLE}`);
  await client.query(`CREATE ROLE ${ROLE} NOLOGIN`);
  await client.query(`GRANT SELECT ON documents, chunks, embeddings, fact_context, propositions, fact_supersessions, fact_conflicts, summaries, communities, entities, links, entity_documents TO ${ROLE}`);
  client.release();

  // Six distinct code files plus one in an unprofiled container, so the profile has real competition in R22.
  await codeFile(A, REPO, "src/charge.ts", "export function chargeCard(amount: number) { return gateway.charge(amount); } // card payments");
  await codeFile(A, REPO, "src/refund.ts", "export function refundPayment(id: string) { return gateway.refund(id); } // refunds");
  await codeFile(A, REPO, "src/ledger.ts", "export class Ledger { append(entry: LedgerEntry) { this.rows.push(entry); } } // double entry bookkeeping");
  await codeFile(A, REPO, "src/currency.ts", "export function convert(amount: number, from: string, to: string) { return amount * rate(from, to); }");
  await codeFile(A, REPO, "src/webhook.ts", "export async function handleWebhook(req: Request) { verifySignature(req); } // gateway events");
  await codeFile(A, REPO, "src/invoice.ts", "export function renderInvoice(order: Order) { return template(order); } // invoice pdf");
  await codeFile(A, "acme/other", "src/misc.ts", "export const retries = 3; // an unrelated container without a profile");
  await codeFile(B, REPO, "src/charge.ts", "export function chargeCard(amount: number) { return other.charge(amount); }");
  expect((await publish(A)).outcome).toBe("published");
}, 240_000);

afterAll(async () => {
  const client = await setup.connect();
  await client.query(`DROP OWNED BY ${ROLE}`);
  await client.query(`DROP ROLE IF EXISTS ${ROLE}`);
  await dropModuleSchemas(client);
  await client.query("DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, convention_run, convention_rule, llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;");
  await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(client));
  client.release();
  await setup.end();
  await pool.end();
});

describe("conventions exposure against real Postgres and real RLS", () => {
  it("R22: a search for 'conventions of <repo>' returns the profile in the top 3", async () => {
    const out = await wireSearch(searchFor([A]), asCaller(A, "internal"), `conventions of ${REPO}`);
    const profileRef = out.results.findIndex((r) => r.content.includes("Conventions profile"));
    expect(profileRef).toBeGreaterThanOrEqual(0);
    expect(profileRef).toBeLessThan(3);
  }, 60_000);

  it("a code search in the profiled container carries a fetch pointer that knowhow_fetch resolves to the profile", async () => {
    const out = await wireSearch(searchFor([A]), asCaller(A, "internal"), "chargeCard gateway card payments");
    const code = out.results.find((r) => r.content.includes("chargeCard"))!;
    const pointer = code.suggested_next.find((h) => h.ref.startsWith("doc:"));
    expect(pointer).toBeDefined();
    const fetched = await handleFetchTool({ ref: pointer!.ref }, asCaller(A, "internal"), { getRef });
    expect(JSON.stringify(fetched)).toContain("Conventions profile");
    // a hit of an unprofiled container gets none
    const other = (await wireSearch(searchFor([A]), asCaller(A, "internal"), "retries unrelated container")).results.find((r) => r.content.includes("retries"));
    expect(other?.suggested_next.filter((h) => h.ref.startsWith("doc:"))).toEqual([]);
  }, 60_000);

  it("an other-tenant caller gets no pointer and cannot fetch the profile (real RLS), whether or not allowlisted", async () => {
    const out = await wireSearch(searchFor([A, B]), asCaller(B, "internal"), "chargeCard gateway card payments");
    const code = out.results.find((r) => r.content.includes("chargeCard"))!;
    expect(code.suggested_next.filter((h) => h.ref.startsWith("doc:"))).toEqual([]);
    const { rows } = await pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source = $2", [A, PROFILE_SOURCE]);
    await expect(handleFetchTool({ ref: `doc:${rows[0].id}` }, asCaller(B, "confidential"), { getRef })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 60_000);

  it("a de-allowlisted tenant with a leftover profile gets no pointer, and flag off emits no pointer at all", async () => {
    const deAllowlisted = await wireSearch(searchFor([B]), asCaller(A, "internal"), "chargeCard gateway card payments");
    expect(deAllowlisted.results.flatMap((r) => r.suggested_next).filter((h) => h.ref.startsWith("doc:"))).toEqual([]);
    const flagOff = await wireSearch(searchFor([A]), asCaller(A, "internal"), "chargeCard gateway card payments", false);
    expect(flagOff.results.flatMap((r) => r.suggested_next).filter((h) => h.ref.startsWith("doc:"))).toEqual([]);
  }, 60_000);

  it("a container holding one confidential file: its profile is invisible to an internal caller in search and knowhow_fetch, and gets no pointer", async () => {
    await codeFile(A, REPO, "src/secrets.ts", "export const vaultKeyring = 'confidential key material'", "confidential");
    expect((await publish(A)).outcome).toBe("published");
    const { rows } = await pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source = $2", [A, PROFILE_SOURCE]);
    const internal = await wireSearch(searchFor([A]), asCaller(A, "internal"), `conventions of ${REPO}`);
    expect(internal.results.some((r) => r.content.includes("Conventions profile"))).toBe(false);
    await expect(handleFetchTool({ ref: `doc:${rows[0].id}` }, asCaller(A, "internal"), { getRef })).rejects.toMatchObject({ code: "NOT_FOUND" });
    const code = internal.results.find((r) => r.content.includes("chargeCard"));
    expect(code?.suggested_next.filter((h) => h.ref.startsWith("doc:")) ?? []).toEqual([]);
    // a caller who may read confidential content sees the profile and the pointer
    const privileged = await wireSearch(searchFor([A]), asCaller(A, "confidential"), "chargeCard gateway card payments");
    expect(privileged.results.flatMap((r) => r.suggested_next).some((h) => h.ref === `doc:${rows[0].id}`)).toBe(true);
  }, 120_000);

  it("a stale pointer (profile purged before the fetch) is a plain NOT_FOUND", async () => {
    const { rows } = await pool.query("SELECT id FROM documents WHERE tenant_id = $1 AND source = $2", [A, PROFILE_SOURCE]);
    await ingest.deleteDocument(A, PROFILE_SOURCE, PROFILE_SOURCE_ID);
    await expect(handleFetchTool({ ref: `doc:${rows[0].id}` }, asCaller(A, "confidential"), { getRef })).rejects.toMatchObject({ code: "NOT_FOUND" });
  }, 60_000);
});
