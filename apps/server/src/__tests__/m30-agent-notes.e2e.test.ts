// The ONE E2E for docs/plans/plan-agent-notes.md Phase 5 (spec-agent-notes.md "Test strategy"). The real `knowhow-axi`
// CLI, run as a child process, drives the REAL notes listener and the REAL /mcp transport over TCP, on real Postgres
// (the isolated test DB): real agent-key issue and resolve, real inbox + DeliverPushEvents drain (invoked directly, once
// per step, with a fixed future clock: no sleeps, rule-testing rule 6), real DocumentIngestService, real Search with the
// unverified-source marking wired as main.ts wires it. Faked: the embedder, the enricher and the reranker only.
//
// Scenario: member A remembers; after the drain member B (api_key at `internal`) finds it marked unverified, with A's
// display name; B's forget leaves A's note; B's dispute note is found by ref; A's forget removes it.
//
// Deviation from the plan: the CLI runs from source via `tsx src/cli.ts` (as `cli.integration.test.ts` does), not the SEA
// binary, which is a separate build step that predates the notes commands; the SEA bundle is NOT covered by this test.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentNotesSourcedPushSource } from "@knowhow/agent-notes";
import { DeliverPushEvents, IngestSourcedPushEvent, PgPushInboxStore, PurgeParkedPushEvents, PushInboxStatusReader, SYSTEM_RANDOM_SOURCE } from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher, QueryRewriter } from "@knowhow/enrichment";
import { AgentKeyResolver, ApiKeyResolver, hashApiKeyToken, PgAgentKeyIssuer, PgAgentKeyStore, PgApiKeyStore } from "@knowhow/identity";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentCatalog, PgDocumentStore, PgHitSourceLookup, PgIndexQuery } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { composeAgentNotesServer } from "../agent-notes-runtime/compose-agent-notes.js";
import { withAgentNotesContextDefaults } from "../agent-notes-runtime/context-defaults.js";
import { loadUnverifiedSources } from "../search-result-source-observability.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";

const CLI_TS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../packages/knowhow-axi/src/cli.ts");
const TSX_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../../packages/knowhow-axi/node_modules/.bin/tsx");

const PG = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const DROP_PUBLIC =
  "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;";

const fakeEmbedder: Embedder = { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" };
const fakeEnricher = {
  enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => [],
  extractEntities: async () => ({ entities: [], relationships: [] }),
} as unknown as Enricher;
const noRewrite = { hypotheticalAnswer: async () => { throw new Error("no llm in this test"); } } as unknown as QueryRewriter; // HyDE falls back to the raw query
const passThroughReranker: Reranker = { model: "fake-reranker", scorePairs: async (_q, c) => c.map(() => 0) };

function runCli(args: string[], env: Record<string, string>, stdin?: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // Async spawn on purpose: the servers under test run in this same worker; spawnSync would starve them.
  return new Promise((resolve, reject) => {
    const child = spawn(TSX_BIN, [CLI_TS, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`cli timed out: ${args.join(" ")}`)); }, 60_000);
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
    child.stdin.end(stdin ?? "");
  });
}

describe("agent notes, end to end through the knowhow-axi CLI", () => {
  const setup = new Client(PG);
  const pool = new Pool(PG);
  const tenant = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const searchToken = `an_api_key_${randomUUID()}`;
  let keyA = "";
  let keyB = "";
  let notesUrl = "";
  let mcpUrl = "";
  let drain: () => Promise<void> = async () => undefined;
  const closers: Array<() => Promise<unknown>> = [];

  const env = (key: string) => ({ KNOWHOW_NOTES_URL: notesUrl, KNOWHOW_NOTES_KEY: key, KNOWHOW_MCP_URL: mcpUrl, KNOWHOW_API_KEY: searchToken });
  const search = async (query: string) => {
    const r = await runCli(["search", query, "--json"], env(keyB));
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };

  beforeAll(async () => {
    await setup.connect();
    await acquireSchemaResetLock(setup);
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await runMigrations(setup);
    await setup.query("INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Notes E2E', 'active')", [tenant, `notes-e2e-${tenant}`]);
    await setup.query("INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, status) VALUES ($1, $2, 'internal', 'svc', 'active')", [tenant, hashApiKeyToken(searchToken)]);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const issuer = new PgAgentKeyIssuer(pool as never);
    keyA = (await issuer.issue({ tenantId: tenant, userId: userA, displayName: "Ada" })).token;
    keyB = (await issuer.issue({ tenantId: tenant, userId: userB, displayName: "Bob" })).token;

    const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
    const documentCatalog = new PgDocumentCatalog(pools, tenantResolver);
    const graphStore = new AgeGraphStore(pools, tenantResolver);
    const documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker({ countTokens: (t: string) => t.split(/\s+/).filter((w) => w !== "").length }),
      enricher: fakeEnricher,
      embedder: fakeEmbedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore,
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
    });
    const clock = { now: () => new Date("2099-01-01T00:00:00.000Z") };
    const deliver = new DeliverPushEvents({
      pushInboxStore,
      documentIngest,
      resolveContextDefaults: withAgentNotesContextDefaults(async (ref) => { throw new Error(`webhook branch must not be reached for ${ref}`); }),
      clock,
      randomSource: SYSTEM_RANDOM_SOURCE,
      onInboxDrainTick: () => undefined,
      onRowParked: () => undefined,
      sourcedSources: [agentNotesSourcedPushSource],
      purgeParked: new PurgeParkedPushEvents({ pushInboxStore, clock, policies: [{ source: agentNotesSourcedPushSource.source, maxAgeMs: 7 * 86_400_000 }], onPurged: () => undefined }),
    });
    drain = () => deliver.execute();

    const notes = composeAgentNotesServer({
      config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }), port: 0 },
      ingest: new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] }),
      inboxStatus: new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock }),
      documentCatalog,
      agentKeyResolver: new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined }),
      metrics: new Proxy({}, { get: () => () => undefined }) as never,
    })!;
    await new Promise<void>((r) => notes.server.listen(0, "127.0.0.1", r));
    notesUrl = `http://127.0.0.1:${(notes.server.address() as AddressInfo).port}`;
    closers.push(notes.close);

    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const unverifiedSources = { origins: loadUnverifiedSources(), lookup: new PgHitSourceLookup(pools, tenantResolver) };
    const mcp = createMcpServer(
      {
        search: new Search({ embedder: fakeEmbedder, queryRewriter: noRewrite, indexQuery, queryPlanner: new QueryPlanner(new RuleBasedClassifier()), rankingPolicy: new RankingPolicy(), reranker: passThroughReranker, unverifiedSources }),
        getRef: new GetRef({ indexQuery, unverifiedSources }),
        getRelated: new GetRelated({ indexQuery }),
        identityResolver: new ApiKeyResolver(new PgApiKeyStore(pool), tenantResolver),
        ...TEST_TOON_MCP_DEPS,
      },
      { readinessCheck: () => Promise.resolve(true) },
    );
    await new Promise<void>((r) => mcp.server.listen(0, "127.0.0.1", r));
    mcpUrl = `http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`;
    closers.push(mcp.close);
  }, 120_000);

  afterAll(async () => {
    for (const close of closers) await teardownStep("close server", () => close());
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setup));
    await setup.end();
    await pool.end();
  });

  it("A remembers; B finds it unverified with A's name; B's forget leaves it; B's dispute is found by ref; A's forget removes it", async () => {
    const remembered = await runCli(["remember", "payments/retry", "--title", "Retry policy", "--body", "Zebrafish payments retry with exponential backoff.", "--no-similar", "--json"], env(keyA));
    expect(remembered.status, remembered.stderr).toBe(0);
    await drain();

    const found = await search("zebrafish payments retry");
    expect(found).toContain("Zebrafish payments retry");
    expect(found).toContain("Ada");
    expect(found).toMatch(/"unverified":\s*true/);
    expect(found).toMatch(/"origin":\s*"agent_note"/);

    // B's forget uses B's own namespace: A's note is untouched.
    const forgotByB = await runCli(["forget", "payments/retry", "--json"], env(keyB));
    expect(forgotByB.status, forgotByB.stderr).toBe(0);
    await drain();
    expect(await search("zebrafish payments retry")).toContain("Zebrafish payments retry");

    // B disputes A's note; the dispute is found by the ref it cites.
    const ref = `${userA}/payments/retry`;
    const disputed = await runCli(["remember", "payments/retry-wrong", "--title", "Retry policy is wrong", "--body", "Quokka measurement shows fixed delay, not backoff.", "--disputes", ref, "--no-similar", "--json"], env(keyB));
    expect(disputed.status, disputed.stderr).toBe(0);
    await drain();
    const byRef = await search(`agent-notes:${ref}`);
    expect(byRef).toContain("Quokka measurement");
    expect(byRef).toContain(`agent-notes:${ref}`);

    // A's own forget removes the note (B's dispute stays).
    const forgotByA = await runCli(["forget", "payments/retry", "--json"], env(keyA));
    expect(forgotByA.status, forgotByA.stderr).toBe(0);
    await drain();
    expect(await search("zebrafish payments retry")).not.toContain("Zebrafish payments retry");
  }, 240_000);
});
