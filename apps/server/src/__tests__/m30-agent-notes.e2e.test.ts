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

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentNotesSourcedPushSource } from "@knowhow/agent-notes";
import { DeliverPushEvents, IngestSourcedPushEvent, PgPushInboxStore, PurgeParkedPushEvents, PushInboxStatusReader, SYSTEM_RANDOM_SOURCE } from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher, QueryRewriter } from "@knowhow/enrichment";
import { AgentKeyResolver, ApiKeyResolver, DispatchingIdentityResolver, hashApiKeyToken, PgAgentKeyIssuer, PgAgentKeyStore, PgApiKeyStore } from "@knowhow/identity";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentCatalog, PgDocumentStore, PgHitSourceLookup, PgIndexQuery, PgNoteCorpusReader } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { GetUsageSummary, PgUsageQuery } from "@knowhow/llm-usage";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";
import { metrics } from "@opentelemetry/api";

import { runMigrations } from "../bootstrap/migrate.js";
import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { composeAgentNotesExpiryScheduler, composeAgentNotesServer, composeAgentNotesUseCases } from "../agent-notes-runtime/compose-agent-notes.js";
import { createObservationInstruments } from "../agent-notes-runtime/agent-notes-metrics.js";
import { DeleteAgentNoteByRef } from "@knowhow/accounts";
import { RuntimeNotePusher } from "@knowhow/agent-notes";
import { composeObservationsScheduler } from "../agent-notes-runtime/compose-observations.js";
import { composeMemoryCosting } from "../agent-notes-runtime/compose-memory-costing.js";
import { createMemoryWritePort } from "../agent-notes-runtime/memory-write-port.js";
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
  "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container, memory_costing_settings CASCADE;";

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
  const mcpKeys = { a: "", b: "", readOnly: "" };
  let notesUrl = "";
  let ttlNotesUrl = "";
  let tenantTtlNotesUrl = "";
  let costing: NonNullable<ReturnType<typeof composeMemoryCosting>>;
  let sweep: (nowMs: number) => Promise<void> = async () => undefined;
  let mcpUrl = "";
  let ingestForBeliefs: DocumentIngestService;
  let adminDelete: DeleteAgentNoteByRef;
  let drain: () => Promise<void> = async () => undefined;
  const closers: Array<() => Promise<unknown>> = [];

  const env = (key: string, url = notesUrl) => ({ KNOWHOW_NOTES_URL: url, KNOWHOW_NOTES_KEY: key, KNOWHOW_MCP_URL: mcpUrl, KNOWHOW_API_KEY: searchToken });
  // The listener has no share route, so a note becomes org-visible through the MCP knowhow_share tool, as a member would.
  const shareOrg = async (token: string, key: string) => {
    const client = new McpClient({ name: "m30-e2e-share", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const r = (await client.callTool({ name: "knowhow_share", arguments: { key } })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(r.isError, JSON.stringify(r.content)).not.toBe(true);
    } finally {
      await client.close();
    }
  };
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

    const userRo = randomUUID();
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const issuer = new PgAgentKeyIssuer(pool as never);
    keyA = (await issuer.issue({ tenantId: tenant, userId: userA, displayName: "Ada" })).token;
    keyB = (await issuer.issue({ tenantId: tenant, userId: userB, displayName: "Bob" })).token;

    // Member keys for /mcp (memory_write is set at issue time); slot 2 for A and B since the CLI keys above hold slot 1.
    mcpKeys.a = (await issuer.issue({ tenantId: tenant, userId: userA, displayName: "Ada", memoryWrite: true })).token;
    mcpKeys.b = (await issuer.issue({ tenantId: tenant, userId: userB, displayName: "Bob", memoryWrite: true })).token;
    mcpKeys.readOnly = (await issuer.issue({ tenantId: tenant, userId: userRo, displayName: "Ro" })).token;
    const noop = new Proxy({}, { get: () => () => undefined }) as never;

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
    ingestForBeliefs = documentIngest;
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
    // The admin delete-by-ref use case with the same deleter expression main.ts wires (RuntimeNotePusher over the real inbox).
    const adminIngest = new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] });
    adminDelete = new DeleteAgentNoteByRef({ deleter: { deleteByRef: (tenantId, sourceId) => new RuntimeNotePusher(adminIngest, () => new Date()).push(tenantId, { type: "delete", sourceId }) } });

    // Listeners over the same inbox; every new note is private until shared.
    const startNotes = async (extraEnv: Record<string, string> = {}, tenantSettings?: NonNullable<ReturnType<typeof composeMemoryCosting>>["tenantNoteSettings"]): Promise<string> => {
      const notes = composeAgentNotesServer({
        config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true", AGENT_NOTES_EXPIRY_ENABLED: "true", ...extraEnv }), port: 0 },
        ingest: new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] }),
        inboxStatus: new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock }),
        documentCatalog,
        groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] },
        agentKeyResolver: new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined }),
        metrics: new Proxy({}, { get: () => () => undefined }) as never,
        ...(tenantSettings && { tenantSettings }),
      })!;
      await new Promise<void>((r) => notes.server.listen(0, "127.0.0.1", r));
      closers.push(notes.close);
      return `http://127.0.0.1:${(notes.server.address() as AddressInfo).port}`;
    };
    notesUrl = await startNotes();
    ttlNotesUrl = await startNotes({ AGENT_NOTES_DEFAULT_TTL_DAYS: "1" }); // the CLI has no ttl flag: the config default sets expires_at

    // plan-agent-memory.md Phase 4: the real per-tenant costing composition; this listener has NO env default TTL, so only the tenant setting can stamp one.
    const usageQuery = new PgUsageQuery(pools, tenantResolver);
    const costingDeps = { pools, tenantResolver, usageQuery, usageSummary: new GetUsageSummary(tenantResolver, usageQuery), meter: metrics.getMeter("m30-e2e") };
    costing = composeMemoryCosting({ ...costingDeps, config: { expiryEnabled: true } })!;
    tenantTtlNotesUrl = await startNotes({}, costing.tenantNoteSettings);

    // The real expiry scheduler, ticked by hand with an injected clock (no timer runs, no sleeps).
    let sweepNow = Date.now();
    const scheduler = composeAgentNotesExpiryScheduler({
      config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true", AGENT_NOTES_EXPIRY_ENABLED: "true" }), port: 0 },
      ingest: new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] }),
      inboxStatus: new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock }),
      documentCatalog,
      groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] },
      metrics: noop,
      now: () => sweepNow,
      listActiveTenantIds: async () => [tenant],
    })!;
    sweep = async (nowMs) => { sweepNow = nowMs; await scheduler.tick(); };

    const agentKeyResolver = new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined });
    // The MCP memory port shares one use-case set built exactly as main.ts builds it; a new memory is private.
    const memoryUseCases = composeAgentNotesUseCases({
      config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }), port: 0 },
      ingest: new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] }),
      inboxStatus: new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock }),
      documentCatalog,
      groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] },
      metrics: noop,
    });
    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const unverifiedSources = { origins: loadUnverifiedSources(), lookup: new PgHitSourceLookup(pools, tenantResolver) };
    const mcp = createMcpServer(
      {
        search: new Search({ embedder: fakeEmbedder, queryRewriter: noRewrite, indexQuery, queryPlanner: new QueryPlanner(new RuleBasedClassifier()), rankingPolicy: new RankingPolicy(), reranker: passThroughReranker, unverifiedSources }),
        getRef: new GetRef({ indexQuery, unverifiedSources }),
        getRelated: new GetRelated({ indexQuery }),
        identityResolver: new DispatchingIdentityResolver({ api_key: new ApiKeyResolver(new PgApiKeyStore(pool), tenantResolver), agent_note_key: agentKeyResolver }),
        memoryWrite: createMemoryWritePort({ useCases: memoryUseCases, metrics: noop, logger: { info: () => undefined, warn: () => undefined } }),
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
    await shareOrg(mcpKeys.a, "payments/retry");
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
    await shareOrg(mcpKeys.b, "payments/retry-wrong");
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

  it("A's new note is private: B does not find it, B still finds an org note, and A's listing shows visibility", async () => {
    const orgNote = await runCli(["remember", "zoo/org", "--title", "Org note", "--body", "Pangolin habitat is shared knowledge.", "--no-similar", "--json"], env(keyA));
    expect(orgNote.status, orgNote.stderr).toBe(0);
    expect(JSON.parse(orgNote.stdout)).toMatchObject({ visibility: "private" });
    await drain();
    await shareOrg(mcpKeys.a, "zoo/org");
    const priv = await runCli(["remember", "zoo/private", "--title", "Private note", "--body", "Narwhal tusk draft stays with me.", "--no-similar", "--json"], env(keyA, notesUrl));
    expect(priv.status, priv.stderr).toBe(0);
    expect(JSON.parse(priv.stdout)).toMatchObject({ visibility: "private" });
    await drain();

    expect(await search("pangolin habitat shared")).toContain("Pangolin habitat");
    expect(await search("narwhal tusk draft")).not.toContain("Narwhal");

    const mine = await runCli(["notes", "--json"], env(keyA, notesUrl));
    expect(mine.status, mine.stderr).toBe(0);
    const items = (JSON.parse(mine.stdout) as { items: Array<{ key: string; visibility?: string }> }).items;
    expect(items.find((i) => i.key === "zoo/private")?.visibility).toBe("private");
    expect(items.find((i) => i.key === "zoo/org")?.visibility).toBe("org");
  }, 240_000);

  it("over /mcp: a memory is private until shared, unshare hides it again, forget removes it, and a read-only key is refused", async () => {
    const connect = async (token: string) => {
      const client = new McpClient({ name: "m30-e2e", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      closers.push(() => client.close());
      return client;
    };
    const call = async (client: McpClient, name: string, args: Record<string, unknown>) => {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: r.isError === true, text: r.content.map((c) => c.text).join("") };
    };
    const a = await connect(mcpKeys.a);
    const b = await connect(mcpKeys.b);
    const ro = await connect(mcpKeys.readOnly);
    const query = "xylophone calibration nightly";

    const remembered = await call(a, "knowhow_remember", { key: "mcp/xylophone", title: "Xylophone calibration", body: "Xylophone calibration runs nightly at three." });
    expect(remembered.isError, remembered.text).toBe(false);
    expect(JSON.parse(remembered.text)).toMatchObject({ status: "accepted", visibility: "private" });
    await drain();

    // Private: B (an internal api_key reader) neither searches nor fetches it, and B's own listing is empty. Member keys on
    // /mcp stay accessLevel public (decision 5), below notes' internal sensitivity, so searches here use the api_key.
    const reader = await connect(searchToken);
    const ref = `doc:${(await setup.query<{ id: string }>("SELECT id FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenant, `agent-notes:${userA}/mcp/xylophone`])).rows[0]!.id}`;
    expect((await call(reader, "knowhow_search", { query, limit: 50 })).text).not.toContain("Xylophone");
    const fetched = await call(reader, "knowhow_fetch", { ref });
    // Denial equals absence: the private ref answers exactly like an id that never existed (not a transport or auth fault).
    const unknownRef = await call(reader, "knowhow_fetch", { ref: `doc:${randomUUID()}` });
    expect(unknownRef.isError).toBe(true);
    expect(fetched.isError).toBe(true);
    expect(JSON.parse(fetched.text)).toMatchObject({ error_code: "NOT_FOUND" });
    expect(JSON.parse(unknownRef.text)).toMatchObject({ error_code: "NOT_FOUND" });
    expect((await call(b, "knowhow_my_memories", {})).text).not.toContain("mcp/xylophone");

    expect((await call(a, "knowhow_share", { key: "mcp/xylophone" })).isError).toBe(false);
    await drain();
    expect((await call(reader, "knowhow_search", { query, limit: 50 })).text).toContain("Xylophone calibration");
    expect((await call(reader, "knowhow_fetch", { ref })).text).toContain("Xylophone"); // positive control for the fetch denial above

    expect((await call(a, "knowhow_share", { key: "mcp/xylophone", visibility: "private" })).isError).toBe(false);
    await drain();
    expect((await call(reader, "knowhow_search", { query, limit: 50 })).text).not.toContain("Xylophone");

    expect((await call(a, "knowhow_forget", { key: "mcp/xylophone" })).isError).toBe(false);
    await drain();
    expect((await call(a, "knowhow_my_memories", {})).text).not.toContain("mcp/xylophone");
    expect(JSON.parse((await call(reader, "knowhow_fetch", { ref })).text)).toMatchObject({ error_code: "NOT_FOUND" }); // gone from retrieval too

    const refused = await call(ro, "knowhow_remember", { key: "mcp/nope", title: "t", body: "b" });
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.text)).toMatchObject({ error_code: "CAPABILITY_REQUIRED", denied_reason: "no_capability" });
    await drain();
    expect((await call(a, "knowhow_my_memories", {})).text).not.toContain("mcp/nope");
    expect((await call(ro, "knowhow_my_memories", {})).text).not.toContain("mcp/nope");
  }, 240_000);

  const mcpCall = async (token: string, name: string, args: Record<string, unknown>) => {
    const client = new McpClient({ name: "m30-e2e-lifecycle", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: r.isError === true, text: r.content.map((c) => c.text).join("") };
    } finally {
      await client.close();
    }
  };
  const docRef = async (author: string, key: string) =>
    `doc:${(await setup.query<{ id: string }>("SELECT id FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenant, `agent-notes:${author}/${key}`])).rows[0]!.id}`;
  const chunkCount = async (author: string, key: string) =>
    Number((await setup.query<{ n: string }>("SELECT count(*) AS n FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id = $2", [tenant, `agent-notes:${author}/${key}`])).rows[0]!.n);

  it("expiry: a note with a ttl is searchable until it expires, is hidden at once (before any sweep), then the sweep removes its chunks", async () => {
    const r = await runCli(["remember", "life/ttl", "--title", "Ttl note", "--body", "Axolotl regeneration notes expire tomorrow.", "--no-similar", "--json"], env(keyA, ttlNotesUrl));
    expect(r.status, r.stderr).toBe(0);
    await drain();
    await shareOrg(mcpKeys.a, "life/ttl");
    await drain();
    const ref = await docRef(userA, "life/ttl");
    expect(await search("axolotl regeneration expire")).toContain("Axolotl");
    expect(await chunkCount(userA, "life/ttl")).toBeGreaterThan(0);

    await sweep(Date.now() + 3_600_000); // an hour on: not yet due
    await drain();
    expect(await search("axolotl regeneration expire")).toContain("Axolotl");

    // Read-time hide (review S3/F4): once expires_at passes, every read refuses the note with no sweep having run (chunks still exist).
    await setup.query("UPDATE documents SET expires_at = now() - interval '1 minute' WHERE tenant_id = $1 AND source_id = $2", [tenant, `agent-notes:${userA}/life/ttl`]);
    expect(await search("axolotl regeneration expire")).not.toContain("Axolotl");
    expect(JSON.parse((await mcpCall(searchToken, "knowhow_fetch", { ref })).text)).toMatchObject({ error_code: "NOT_FOUND" });
    expect(await chunkCount(userA, "life/ttl")).toBeGreaterThan(0);

    await sweep(Date.now() + 2 * 86_400_000);
    await drain();
    expect(await search("axolotl regeneration expire")).not.toContain("Axolotl");
    expect(JSON.parse((await mcpCall(searchToken, "knowhow_fetch", { ref })).text)).toMatchObject({ error_code: "NOT_FOUND" });
    expect(await chunkCount(userA, "life/ttl")).toBe(0);
  }, 240_000);

  it("tenant default TTL (admin setting): refused while expiry is off, stamps expires_at on the next remember without a ttl, and the note hides after expiry", async () => {
    const admin = { actingRole: "admin" as const, actingUserId: randomUUID(), tenantId: tenant };
    const noExpiry = composeMemoryCosting({ config: { expiryEnabled: false }, pools: { default: pool }, tenantResolver: new PgTenantResolver(pool), usageQuery: new PgUsageQuery({ default: pool }, new PgTenantResolver(pool)), usageSummary: { execute: async () => [] }, meter: metrics.getMeter("m30-e2e") })!;
    await expect(noExpiry.http.updateMemoryCosting.execute({ ...admin, patch: { defaultTtlDays: 1 } })).rejects.toMatchObject({ name: "ValidationError", field: "defaultTtlDays" });
    expect((await costing.http.getMemoryCostingSpend.execute({ actingRole: "member", tenantId: tenant }))).toMatchObject({ spendUsd: 0, callCount: 0 });

    const expiresAt = async (key: string) => (await setup.query<{ e: Date | null }>("SELECT expires_at AS e FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenant, `agent-notes:${userA}/${key}`])).rows[0]!.e;
    const remember = async (key: string, body: string) => {
      const r = await runCli(["remember", key, "--title", key, "--body", body, "--no-similar", "--json"], env(keyA, tenantTtlNotesUrl));
      expect(r.status, r.stderr).toBe(0);
      await drain();
      await shareOrg(mcpKeys.a, key);
      await drain();
    };
    await remember("tenantttl/before", "Narwhal tusk sensing before any setting.");
    expect(await expiresAt("tenantttl/before")).toBeNull();

    await costing.http.updateMemoryCosting.execute({ ...admin, patch: { defaultTtlDays: 1 } });
    await remember("tenantttl/after", "Gharial snout ridge after the setting.");
    const e = await expiresAt("tenantttl/after");
    expect(e).not.toBeNull();
    expect(e!.getTime()).toBeGreaterThan(Date.now() + 20 * 3_600_000); // ~1 day on (the listener clock is the real clock)

    expect(await search("gharial snout ridge")).toContain("Gharial");
    await setup.query("UPDATE documents SET expires_at = now() - interval '1 minute' WHERE tenant_id = $1 AND source_id = $2", [tenant, `agent-notes:${userA}/tenantttl/after`]);
    expect(await search("gharial snout ridge")).not.toContain("Gharial");
  }, 240_000);

  it("capture kill switch (admin setting): off refuses capture/ keys with capture_disabled and leaves ordinary notes alone; on accepts them again", async () => {
    const admin = { actingRole: "admin" as const, actingUserId: randomUUID(), tenantId: tenant };
    const remember = (key: string) => runCli(["remember", key, "--title", key, "--body", "Capture switch probe body.", "--no-similar", "--json"], env(keyA, tenantTtlNotesUrl));
    await costing.http.updateMemoryCosting.execute({ ...admin, patch: { captureAllowed: false } });
    const refused = await remember("capture/switch-probe-0001");
    expect(refused.status).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toContain("capture_disabled");
    expect((await remember("switchprobe/ordinary")).status).toBe(0);
    await costing.http.updateMemoryCosting.execute({ ...admin, patch: { captureAllowed: true } });
    expect((await remember("capture/switch-probe-0001")).status).toBe(0);
  }, 240_000);

  it("admin delete-by-ref: a member is refused and nothing changes; an admin removes another member's private note without reading it, and the note stops being found", async () => {
    const r = await runCli(["remember", "adm/private", "--title", "adm", "--body", "Axolotl regeneration secret stays private.", "--no-similar", "--json"], env(keyA, notesUrl));
    expect(r.status, r.stderr).toBe(0);
    await drain();
    expect(await chunkCount(userA, "adm/private")).toBeGreaterThan(0);

    await expect(adminDelete.execute({ actingRole: "member", actingUserId: userB, tenantId: tenant, authorUuid: userA, key: "adm/private" })).rejects.toThrow();
    await drain();
    expect(await chunkCount(userA, "adm/private")).toBeGreaterThan(0);

    await adminDelete.execute({ actingRole: "admin", actingUserId: userB, tenantId: tenant, authorUuid: userA, key: "adm/private" });
    await drain();
    expect(await chunkCount(userA, "adm/private")).toBe(0);
    expect(await search("axolotl regeneration")).not.toContain("Axolotl");
  }, 120_000);

  it("forget --all: refused without --confirm (nothing changes); with --confirm only A's notes go (ttl, private, shared); B's stay", async () => {
    for (const [k, body, url] of [["all/shared", "Platypus bill electroreception is shared.", notesUrl], ["all/ttl", "Capybara swimming habits expire eventually.", ttlNotesUrl], ["all/private", "Okapi stripe draft stays private.", notesUrl]] as const) {
      const r = await runCli(["remember", k, "--title", k, "--body", body, "--no-similar", "--json"], env(keyA, url));
      expect(r.status, r.stderr).toBe(0);
    }
    await drain();
    await shareOrg(mcpKeys.a, "all/shared");
    const b = await runCli(["remember", "all/bobs", "--title", "Bobs note", "--body", "Wombat burrow structure belongs to Bob.", "--no-similar", "--json"], env(keyB));
    expect(b.status, b.stderr).toBe(0);
    await drain();
    await shareOrg(mcpKeys.b, "all/bobs");
    await drain();
    const sharedRef = await docRef(userA, "all/shared");
    expect(await search("platypus bill electroreception")).toContain("Platypus");
    expect((await mcpCall(searchToken, "knowhow_fetch", { ref: sharedRef })).text).toContain("Platypus");

    const refused = await runCli(["forget", "--all", "--json"], env(keyA));
    expect(refused.status).not.toBe(0);
    await drain();
    expect(await search("platypus bill electroreception")).toContain("Platypus");
    expect(await chunkCount(userA, "all/private")).toBeGreaterThan(0);

    const done = await runCli(["forget", "--all", "--confirm", "--json"], env(keyA));
    expect(done.status, done.stderr).toBe(0);
    await drain();
    for (const key of ["all/shared", "all/ttl", "all/private"]) expect(await chunkCount(userA, key)).toBe(0);
    expect(await search("platypus bill electroreception")).not.toContain("Platypus");
    expect(await search("capybara swimming habits")).not.toContain("Capybara");
    expect(JSON.parse((await mcpCall(searchToken, "knowhow_fetch", { ref: sharedRef })).text)).toMatchObject({ error_code: "NOT_FOUND" });
    expect((await mcpCall(searchToken, "knowhow_related", { ref: sharedRef })).text).not.toContain("Platypus");
    expect(await search("wombat burrow structure")).toContain("Wombat");
    expect(await chunkCount(userB, "all/bobs")).toBe(1);
  }, 240_000);

  it("observations: tenant setting off writes nothing; on, an org belief is found unverified (origin agent_belief), a private belief is never found by others, and forgetting the sources then ticking removes both", async () => {
    const admin = { actingRole: "admin" as const, actingUserId: randomUUID(), tenantId: tenant };
    const remember = async (key: string, title: string, key_: string, url = notesUrl) => {
      const r = await runCli(["remember", key, "--title", title, "--body", `${title} body text.`, "--no-similar", "--json"], env(key_, url));
      expect(r.status, r.stderr).toBe(0);
    };
    await remember("obs/org-a", "Marmoset org alpha", keyA);
    await remember("obs/org-b", "Marmoset org beta", keyB);
    await drain();
    await shareOrg(mcpKeys.a, "obs/org-a");
    await shareOrg(mcpKeys.b, "obs/org-b");
    await remember("obs/priv-1", "Ocelot private one", keyA, notesUrl);
    await remember("obs/priv-2", "Ocelot private two", keyA, notesUrl);
    await drain();

    // Fake model at the LLM port only: one cluster of every ref shown; the title names the subject so the belief is findable.
    const model = { generateJSON: async (prompt: string, ctx: { callSite: string }) => {
      const input = JSON.parse(prompt.slice(prompt.indexOf("Input (JSON):\n") + "Input (JSON):\n".length)) as { notes: Array<{ ref: string; title: string }> };
      const refs = input.notes.map((n) => n.ref);
      if (ctx.callSite === "observations_grouping") return { clusters: [refs] } as never;
      const titles = input.notes.map((n) => n.title);
      const title = titles.some((t) => t.startsWith("Marmoset")) ? "Marmoset consensus belief" : titles.some((t) => t.startsWith("Ocelot")) ? "Ocelot sealed belief" : "Unrelated belief";
      return { title, body: `${title} from ${titles.join("; ")}`, evidence: refs } as never;
    } };
    let n = 0;
    const base = Date.now();
    const build = () => {
      const sched = composeObservationsScheduler({
        config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }) },
        costing,
        corpusReader: new PgNoteCorpusReader({ default: pool }, new PgTenantResolver(pool)),
        beliefLookup: new PgNoteCorpusReader({ default: pool }, new PgTenantResolver(pool)),
        ingest: ingestForBeliefs,
        models: { general: model, indexing: model },
        instruments: createObservationInstruments(metrics.getMeter("m30-e2e-observations")),
        listActiveTenantIds: async () => [tenant],
        logger: { info: () => undefined, warn: () => undefined },
        now: () => new Date(base + ++n * 2 * 86_400_000),
        scheduleTick: () => ({ cancel: () => undefined }), // no real timer: the test calls tick()
      });
      return sched;
    };
    const beliefRows = async () => (await setup.query<{ source_id: string; owner_subject: string | null }>("SELECT source_id, owner_subject FROM documents WHERE tenant_id = $1 AND source = 'agent-beliefs'", [tenant])).rows;
    const mcpSearch = (token: string, q: string) => mcpCall(token, "knowhow_search", { query: q, limit: 50 });

    // Tenant setting off (the default): a tick makes no model call and writes nothing.
    const offScheduler = build()!;
    await offScheduler.tick();
    await drain();
    expect(await beliefRows()).toEqual([]);

    await costing.http.updateMemoryCosting.execute({ ...admin, patch: { observationsEnabled: true, perRunTokenCap: 1_000_000, minIntervalMinutes: 1, llmConcurrency: 1 } });
    const scheduler = build()!;
    scheduler.start();
    await scheduler.tick();
    await drain();

    // Search previews truncate the body, so the belief is recognised by its derived header and its marking.
    const beliefHits = (text: string) => text.match(/"origin":\s*"agent_belief"/g)?.length ?? 0;
    const orgBelief = await search("marmoset consensus belief");
    expect(orgBelief).toContain("Agent belief (derived, unverified");
    expect(orgBelief).toContain("Visibility: org");
    expect(orgBelief).toMatch(/"unverified":\s*true/);
    expect(beliefHits(orgBelief)).toBe(1);
    // A's private belief exists (positive control) but no other member, nor any api_key reader, finds it. (No public credential
    // carries both a member id and internal access, so the owner-reads-it side is covered by observations.integration.test.ts.)
    expect((await beliefRows()).some((r) => r.owner_subject === `user:${userA}`)).toBe(true);
    for (const text of [orgBelief, (await mcpSearch(mcpKeys.b, "marmoset consensus belief")).text, (await mcpSearch(mcpKeys.a, "marmoset consensus belief")).text, (await mcpSearch(searchToken, "marmoset consensus belief")).text]) {
      expect(text).not.toContain("Visibility: private");
      expect(text).not.toContain("Ocelot");
    }

    // Forget every source note, tick again: evidence is gone, so both beliefs are deleted.
    for (const [k, key_, url] of [["obs/org-a", keyA, notesUrl], ["obs/org-b", keyB, notesUrl], ["obs/priv-1", keyA, notesUrl], ["obs/priv-2", keyA, notesUrl]] as const) {
      const f = await runCli(["forget", k, "--json"], env(key_, url));
      expect(f.status, f.stderr).toBe(0);
    }
    await drain();
    await scheduler.tick();
    await drain();
    // Other tenant notes (all/bobs, the dispute) still back a regrouped org belief, so only the obs/ evidence and the private belief must be gone.
    expect((await beliefRows()).filter((r) => r.owner_subject !== null)).toEqual([]);
    const after = (await setup.query<{ content: string }>("SELECT c.content FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source = 'agent-beliefs'", [tenant])).rows.map((r) => r.content).join("\n");
    expect(after).not.toContain("obs/");
    expect(await search("marmoset consensus belief")).not.toContain("Marmoset org");
    scheduler.stop();
  }, 240_000);
});
