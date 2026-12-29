// The ONE E2E for plan-memory-groups.md G2 (rule-testing rule 7/8): the REAL notes listener and /mcp transport over TCP, real
// accounts group tables (PgGroupRepository + ListMemberGroupIds as main.ts wires them), the real push inbox, group-aware delivery
// and indexing, on real Postgres (isolated test DB). Faked: the embedder, the enricher and the reranker only.
// Scenario: members A and B are in group G, C is in no group. A group note is pushed through the real ingest (group re-check at push
// and at delivery). A and B list it; C cannot (team list, point read, a cursor minted for B is refused for C); a search by a
// credential without a member sees nothing. B is removed from G: B loses it on the very next request. G is deleted: A (the author)
// alone still reads it. No MCP or CLI surface creates a group note in G2, so the push is made through the ingest use case.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ListMemberGroupIds, PgGroupRepository } from "@knowhow/accounts";
import { agentNotesSourcedPushSourceWith, RuntimeNotePusher } from "@knowhow/agent-notes";
import { DeliverPushEvents, IngestSourcedPushEvent, PgPushInboxStore, PushInboxStatusReader, SYSTEM_RANDOM_SOURCE } from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher, QueryRewriter } from "@knowhow/enrichment";
import { AgentKeyResolver, ApiKeyResolver, DispatchingIdentityResolver, hashApiKeyToken, PgAgentKeyIssuer, PgAgentKeyStore, PgApiKeyStore } from "@knowhow/identity";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentCatalog, PgDocumentStore, PgHitSourceLookup, PgIndexQuery } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, RuleBasedClassifier, Search } from "@knowhow/search";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { composeAgentNotesServer } from "../agent-notes-runtime/compose-agent-notes.js";
import { withAgentNotesContextDefaults } from "../agent-notes-runtime/context-defaults.js";
import { createMemberGroups } from "../agent-notes-runtime/member-groups.js";
import { runMigrations } from "../bootstrap/migrate.js";
import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { loadUnverifiedSources } from "../search-result-source-observability.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const DROP_PUBLIC =
  "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, connector_push_inbox, connector_sync_state CASCADE;";

const fakeEmbedder: Embedder = { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" };
const fakeEnricher = {
  enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => [],
  extractEntities: async () => ({ entities: [], relationships: [] }),
} as unknown as Enricher;
const noRewrite = { hypotheticalAnswer: async () => { throw new Error("no llm in this test"); } } as unknown as QueryRewriter;
const passThroughReranker: Reranker = { model: "fake-reranker", scorePairs: async (_q, c) => c.map(() => 0) };

describe("memory groups, end to end through the notes listener and /mcp", () => {
  const setup = new Client(PG);
  const pool = new Pool(PG);
  const searchToken = `an_api_key_${randomUUID()}`;
  const closers: Array<() => Promise<unknown>> = [];
  let tenant = "";
  let admin = "";
  let userA = ""; let userB = ""; let userC = "";
  let group = "";
  const keys = { a: "", b: "", c: "" };
  let notesUrl = "";
  let mcpUrl = "";
  let drain: () => Promise<void> = async () => undefined;
  let pushGroupNote: (author: string, key: string, text: string) => Promise<void> = async () => undefined;
  const groups = new PgGroupRepository(pool);

  const seedUser = async (label: string) =>
    (await setup.query<{ id: string }>("INSERT INTO accounts.user (tenant_id, email, password_hash, role, status) VALUES ($1, $2, 'h', 'member', 'active') RETURNING id", [tenant, `${label}@x.test`])).rows[0]!.id;
  const team = async (token: string, cursor?: string, limit = 100) => {
    const res = await fetch(`${notesUrl}/v1/notes?scope=team${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}&limit=${limit}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as { items?: Array<{ key: string; visibility: string }>; count_total?: number; cursor?: string } };
  };
  const point = async (token: string, id: string) => (await fetch(`${notesUrl}/v1/notes/${id}`, { headers: { Authorization: `Bearer ${token}` } })).status;
  const keysOf = async (token: string) => ((await team(token)).body.items ?? []).map((i) => i.key);

  beforeAll(async () => {
    await setup.connect();
    await acquireSchemaResetLock(setup);
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await runMigrations(setup);
    tenant = (await setup.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name, status) VALUES ('groups-e2e', 'Groups E2E', 'active') RETURNING id")).rows[0]!.id;
    await setup.query("INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, status) VALUES ($1, $2, 'internal', 'svc', 'active')", [tenant, hashApiKeyToken(searchToken)]);
    admin = await seedUser("admin");
    userA = await seedUser("a");
    userB = await seedUser("b");
    userC = await seedUser("c");
    group = (await groups.create({ tenantId: tenant, name: "platform", createdBy: admin })).id;
    for (const u of [userA, userB]) await groups.addMember({ tenantId: tenant, groupId: group, userId: u, addedBy: admin, maxGroupsPerMember: 50 });

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const issuer = new PgAgentKeyIssuer(pool as never);
    keys.a = (await issuer.issue({ tenantId: tenant, userId: userA, displayName: "Ada", memoryWrite: true })).token;
    keys.b = (await issuer.issue({ tenantId: tenant, userId: userB, displayName: "Bob", memoryWrite: true })).token;
    keys.c = (await issuer.issue({ tenantId: tenant, userId: userC, displayName: "Cy", memoryWrite: true })).token;

    // Exactly the bridge main.ts builds: the live read of accounts' groups, never cached.
    const memberGroups = createMemberGroups(new ListMemberGroupIds({ groups, directoryMaxStalenessMs: 24 * 60 * 60 * 1000 }), true);
    const source = agentNotesSourcedPushSourceWith(memberGroups);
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
      sourcedSources: [source],
    });
    drain = () => deliver.execute();
    const ingest = new IngestSourcedPushEvent({ pushInboxStore, sources: [source] });
    pushGroupNote = (author, key, text) =>
      new RuntimeNotePusher(ingest, () => new Date()).push(tenant, {
        type: "upsert", sourceId: `${author}/${key}`, title: `Group note ${key}`, content: text, format: "markdown", scopes: ["note:repo"],
        visibility: "group", ownerSubject: `user:${author}`, groupId: group,
      });

    const config = { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true", AGENT_NOTES_GROUPS_ENABLED: "true" }), port: 0 };
    const agentKeyResolver = new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined }, Date.now, undefined, { lookup: memberGroups });
    const notes = composeAgentNotesServer({
      config,
      ingest,
      inboxStatus: new PushInboxStatusReader({ pushInboxStore, source: source.source, containerRef: source.containerRef, clock }),
      documentCatalog,
      groupMembership: memberGroups,
      agentKeyResolver,
      metrics: new Proxy({}, { get: () => () => undefined }) as never,
    })!;
    await new Promise<void>((r) => notes.server.listen(0, "127.0.0.1", r));
    closers.push(notes.close);
    notesUrl = `http://127.0.0.1:${(notes.server.address() as AddressInfo).port}`;

    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const mcp = createMcpServer(
      {
        search: new Search({ embedder: fakeEmbedder, queryRewriter: noRewrite, indexQuery, queryPlanner: new QueryPlanner(new RuleBasedClassifier()), rankingPolicy: new RankingPolicy(), reranker: passThroughReranker, unverifiedSources: { origins: loadUnverifiedSources(), lookup: new PgHitSourceLookup(pools, tenantResolver) } } as never),
        getRef: new GetRef({ indexQuery }),
        getRelated: new GetRelated({ indexQuery }),
        identityResolver: new DispatchingIdentityResolver({ api_key: new ApiKeyResolver(new PgApiKeyStore(pool), tenantResolver), agent_note_key: agentKeyResolver }),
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

  it("members of the group read it, a non-member cannot, removal revokes on the next request, and a deleted group leaves it to its author alone", async () => {
    await pushGroupNote(userA, "plan/launch", "Zeppelin launch window is thursday.");
    await drain();
    const id = `${userA}/plan/launch`;

    // A (author, member) and B (member) read it; C (no group) does not, on every member-facing read.
    expect(await keysOf(keys.a)).toContain("plan/launch");
    expect(await keysOf(keys.b)).toContain("plan/launch");
    expect((await team(keys.b)).body.items?.find((i) => i.key === "plan/launch")?.visibility).toBe("group");
    expect(await keysOf(keys.c)).not.toContain("plan/launch");
    expect((await team(keys.c)).body.count_total).toBe(0);
    expect(await point(keys.b, encodeURIComponent(id))).toBe(200);
    expect(await point(keys.c, encodeURIComponent(id))).toBe(await point(keys.c, encodeURIComponent(`${userA}/never/existed`))); // denial equals absence

    // A cursor is bound to the viewer and their group set: B's page-2 cursor does not open for C.
    await pushGroupNote(userA, "plan/second", "Zeppelin crew roster.");
    await drain();
    const page1 = await team(keys.b, undefined, 1);
    expect(page1.body.cursor).toBeDefined();
    expect((await team(keys.b, page1.body.cursor, 1)).status).toBe(200);
    expect((await team(keys.c, page1.body.cursor, 1)).status).toBeGreaterThanOrEqual(400);

    // A search credential with no member (an api_key) sees no group note, org-only, whatever it asks.
    const reader = new McpClient({ name: "m35-e2e", version: "1.0.0" });
    await reader.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${searchToken}` } } }));
    closers.push(() => reader.close());
    const found = (await reader.callTool({ name: "knowhow_search", arguments: { query: "zeppelin launch window", limit: 50 } })) as { content: Array<{ text: string }> };
    expect(found.content.map((c) => c.text).join("")).not.toContain("Zeppelin");

    // Removal is immediate: B's very next request no longer sees it (nothing cached), A still does.
    expect(await groups.removeMember(tenant, group, userB)).toBe(true);
    expect(await keysOf(keys.b)).not.toContain("plan/launch");
    expect(await point(keys.b, encodeURIComponent(id))).toBe(await point(keys.b, encodeURIComponent(`${userA}/never/existed`)));
    expect(await keysOf(keys.a)).toContain("plan/launch");

    // A new group push by a removed member is refused (live membership re-check at push), so nothing new lands.
    await expect(pushGroupNote(userB, "plan/late", "late")).rejects.toMatchObject({ reason: "group_invalid" });

    // Group delete: memberships go with it, so A (the author) alone still reads the orphaned note; B and C do not.
    expect(await groups.delete(tenant, group)).toBe(true);
    expect(await keysOf(keys.a)).toContain("plan/launch");
    expect(await keysOf(keys.b)).not.toContain("plan/launch");
    expect(await keysOf(keys.c)).not.toContain("plan/launch");
  }, 180_000);
});
