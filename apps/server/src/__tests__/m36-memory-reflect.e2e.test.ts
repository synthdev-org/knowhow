// The ONE E2E for plan-memory-reflect.md Phase 3 (rule-testing rule 7/8): knowhow_reflect over the REAL /mcp transport (TCP), real
// member keys, real group tables, real push inbox and indexing, real Search and SynthesizeAnswer/Reflect with the real policy
// (PgMemoryCostingStore consent and budget, BudgetGuard over the real usage ledger query), on real Postgres (isolated test DB).
// Faked: the embedder, the enricher, the reranker and THE MODEL (a recording AnswerSynthesizer that cites every source it was shown).
// Scenario: A and B are in group G, C is in none. A's two private notes and two group notes are pushed through the real ingest.
// Consent off: A's reflect is refused without a model call. Consent on: A's prompt holds the private and group notes (restricted),
// B's holds only the group notes, C gets nothing and the model is not called; a key with no member is denied. A shares the private
// notes (a re-push as org): C now answers from them and the answer is not restricted. Rate limit and budget refuse without a call.
// The notes are created through the ingest use case (as m35 does for group notes); the share is the same ordered upsert knowhow_share makes.
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ListMemberGroupIds, PgGroupRepository } from "@knowhow/accounts";
import { agentNotesSourcedPushSourceWith, RuntimeNotePusher } from "@knowhow/agent-notes";
import { DeliverPushEvents, IngestSourcedPushEvent, PgPushInboxStore, SYSTEM_RANDOM_SOURCE } from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher, QueryRewriter } from "@knowhow/enrichment";
import { AgentKeyResolver, ApiKeyResolver, DispatchingIdentityResolver, hashApiKeyToken, PgAgentKeyIssuer, PgAgentKeyStore, PgApiKeyStore } from "@knowhow/identity";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentStore, PgHitSourceLookup, PgIndexQuery, PgMemoryCostingStore } from "@knowhow/indexing";
import { createMcpServer } from "@knowhow/mcp-server";
import type { Reranker } from "@knowhow/reranking";
import { GetRef, GetRelated, QueryPlanner, RankingPolicy, Reflect as ReflectUseCase, RuleBasedClassifier, Search, SynthesizeAnswer } from "@knowhow/search";
import { BudgetGuard, PgUsageQuery } from "@knowhow/llm-usage";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { withAgentNotesContextDefaults } from "../agent-notes-runtime/context-defaults.js";
import { createMemberGroups } from "../agent-notes-runtime/member-groups.js";
import { runMigrations } from "../bootstrap/migrate.js";
import { createReflectPolicy, MemberRateLimiter } from "../agent-notes-runtime/compose-reflect.js";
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
  "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, connector_push_inbox, connector_sync_state, llm_usage_log, llm_pricing, connector_manifest_reconciliation, connector_document_status, webhook_container, memory_costing_settings CASCADE;";

const fakeEmbedder: Embedder = { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" };
const fakeEnricher = {
  enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => [],
  extractEntities: async () => ({ entities: [], relationships: [] }),
} as unknown as Enricher;
const noRewrite = { hypotheticalAnswer: async () => { throw new Error("no llm in this test"); } } as unknown as QueryRewriter;
const passThroughReranker: Reranker = { model: "fake-reranker", scorePairs: async (_q, c) => c.map(() => 0) };


interface ReflectWire { status: string; reason?: string; answer?: string; contains_restricted: boolean; citations: Array<{ ref: string; unverified?: boolean }> }

describe("knowhow_reflect, end to end over /mcp", () => {
  const setup = new Client(PG);
  const pool = new Pool(PG);
  const closers: Array<() => Promise<unknown>> = [];
  const keys = { a: "", b: "", c: "" };
  const modelPrompts: string[] = [];
  let tenant = "";
  let userA = ""; let userB = ""; let userC = "";
  let group = "";
  let mcpUrl = "";
  let apiKeyToken = "";
  let drain: () => Promise<void> = async () => undefined;
  let push: (author: string, key: string, text: string, visibility: "private" | "org" | "group") => Promise<void> = async () => undefined;
  let costing: PgMemoryCostingStore;
  const groups = new PgGroupRepository(pool);

  const seedUser = async (label: string, admin = false) =>
    (await setup.query<{ id: string }>("INSERT INTO accounts.user (tenant_id, email, password_hash, role, status) VALUES ($1, $2, 'h', $3, 'active') RETURNING id", [tenant, `${label}@x.test`, admin ? "admin" : "member"])).rows[0]!.id;
  const reflect = async (token: string, args: Record<string, unknown> = { query: "zeppelin launch" }): Promise<{ isError?: boolean; body: ReflectWire; text: string }> => {
    const client = new McpClient({ name: "m36-e2e", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const r = (await client.callTool({ name: "knowhow_reflect", arguments: args })) as { isError?: boolean; content: Array<{ text: string }> };
      const text = r.content.map((c) => c.text).join("");
      return { isError: r.isError, text, body: r.isError ? ({} as ReflectWire) : (JSON.parse(text) as ReflectWire) };
    } finally {
      await client.close();
    }
  };

  beforeAll(async () => {
    await setup.connect();
    await acquireSchemaResetLock(setup);
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await runMigrations(setup);
    tenant = (await setup.query<{ id: string }>("INSERT INTO tenancy.tenant (key, name, status) VALUES ('reflect-e2e', 'Reflect E2E', 'active') RETURNING id")).rows[0]!.id;
    apiKeyToken = `an_api_key_${randomUUID()}`;
    await setup.query("INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, status) VALUES ($1, $2, 'internal', 'svc', 'active')", [tenant, hashApiKeyToken(apiKeyToken)]);
    const admin = await seedUser("admin", true);
    userA = await seedUser("a");
    userB = await seedUser("b");
    userC = await seedUser("c");
    group = (await groups.create({ tenantId: tenant, name: "platform", createdBy: admin })).id;
    for (const u of [userA, userB]) await groups.addMember({ tenantId: tenant, groupId: group, userId: u, addedBy: admin, maxGroupsPerMember: 50 });

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const issuer = new PgAgentKeyIssuer(pool as never);
    keys.a = (await issuer.issue({ tenantId: tenant, userId: userA, displayName: "Ada" })).token;
    keys.b = (await issuer.issue({ tenantId: tenant, userId: userB, displayName: "Bob" })).token;
    keys.c = (await issuer.issue({ tenantId: tenant, userId: userC, displayName: "Cy" })).token;

    const memberGroups = createMemberGroups(new ListMemberGroupIds({ groups, directoryMaxStalenessMs: 24 * 60 * 60 * 1000 }), true);
    const source = agentNotesSourcedPushSourceWith(memberGroups);
    const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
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
    push = (author, key, text, visibility) =>
      new RuntimeNotePusher(ingest, () => new Date()).push(tenant, {
        type: "upsert", sourceId: `${author}/${key}`, title: key, content: text, format: "markdown", scopes: ["note:repo"],
        visibility, ownerSubject: `user:${author}`, ...(visibility === "group" ? { groupId: group } : {}),
      });

    const agentKeyResolver = new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined }, Date.now, undefined, { lookup: memberGroups });
    const hitLookup = new PgHitSourceLookup(pools, tenantResolver);
    const indexQuery = new PgIndexQuery(pools, tenantResolver, graphStore);
    const search = new Search({ embedder: fakeEmbedder, queryRewriter: noRewrite, indexQuery, queryPlanner: new QueryPlanner(new RuleBasedClassifier()), rankingPolicy: new RankingPolicy(), reranker: passThroughReranker, unverifiedSources: { origins: loadUnverifiedSources(), lookup: hitLookup } } as never);

    // Exactly the bridge main.ts builds, with the model faked: it records what it was shown and cites every source.
    costing = new PgMemoryCostingStore(pools, tenantResolver);
    const policy = createReflectPolicy({ settings: costing, budgetGuard: new BudgetGuard(new PgUsageQuery(pools, tenantResolver), () => new Date(), undefined, "reflect"), limiter: new MemberRateLimiter() });
    const answerSynthesizer = {
      synthesizeAnswer: async (input: { sources: Array<{ citationKey: string; content: string }> }) => {
        modelPrompts.push(input.sources.map((s) => s.content).join("\n"));
        return { status: "answered" as const, answer: "The notes agree.", citedKeys: input.sources.map((s) => s.citationKey) };
      },
    };
    const reflectUseCase = new ReflectUseCase({ policy, synthesizeAnswer: new SynthesizeAnswer({ search, answerSynthesizer: answerSynthesizer as never, visibilityLookup: hitLookup, minSources: 1, minScore: 0 }) });

    const mcp = createMcpServer(
      {
        search,
        getRef: new GetRef({ indexQuery }),
        getRelated: new GetRelated({ indexQuery }),
        identityResolver: new DispatchingIdentityResolver({ api_key: new ApiKeyResolver(new PgApiKeyStore(pool), tenantResolver), agent_note_key: agentKeyResolver }),
        reflect: reflectUseCase,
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

  it("refuses without consent, scopes every answer to the asker's own readable notes, and enforces rate and budget before any model call", async () => {
    for (const n of ["1", "2"]) {
      await push(userA, `priv/${n}`, `ZEPPELIN-PRIVATE-${n} launch plan`, "private");
      await push(userA, `group/${n}`, `ZEPPELIN-GROUP-${n} launch plan`, "group");
    }
    await drain();

    // Consent off (the default): refused, and the model is never called.
    const off = await reflect(keys.a);
    expect(off.body).toMatchObject({ status: "abstained", reason: "reflect_disabled", citations: [] });
    expect(modelPrompts).toHaveLength(0);

    // Consent on with a budget. A reads her private and group notes; the answer is flagged restricted and every citation is unverified.
    await costing.set(tenant, { reflectEnabled: true, reflectSpendLimitMicroUsd: 5_000_000, reflectMemberRatePerMin: 100 });
    const a = await reflect(keys.a);
    expect(a.body).toMatchObject({ status: "answered", contains_restricted: true });
    expect(a.body.citations.length).toBe(4);
    expect(a.body.citations.every((c) => c.unverified === true)).toBe(true);
    expect(modelPrompts[0]).toContain("ZEPPELIN-PRIVATE-1");
    expect(modelPrompts[0]).toContain("ZEPPELIN-GROUP-2");

    // B (same group) sees the group notes only, never A's private ones, in the prompt or the answer.
    const b = await reflect(keys.b);
    expect(b.body.status).toBe("answered");
    expect(modelPrompts[1]).toContain("ZEPPELIN-GROUP-1");
    expect(modelPrompts[1]).not.toContain("PRIVATE");
    expect(b.text).not.toContain("PRIVATE");
    expect(b.body.contains_restricted).toBe(true); // group notes are restricted too

    // C (no group) can read nothing: no model call, no text.
    const callsBefore = modelPrompts.length;
    const c0 = await reflect(keys.c);
    expect(c0.body).toMatchObject({ status: "no_results", citations: [] });
    expect(modelPrompts).toHaveLength(callsBefore);

    // A credential with no member (an organisation api_key) is denied.
    const org = await reflect(apiKeyToken);
    expect(org.isError).toBe(true);
    expect(org.text).toContain("no_member");

    // A shares the private notes (an org upsert of the same ids, as knowhow_share makes it): C now answers from them, unrestricted.
    for (const n of ["1", "2"]) await push(userA, `priv/${n}`, `ZEPPELIN-PRIVATE-${n} launch plan`, "org");
    await drain();
    const c1 = await reflect(keys.c);
    expect(c1.body).toMatchObject({ status: "answered", contains_restricted: false });
    expect(modelPrompts.at(-1)).toContain("ZEPPELIN-PRIVATE-1");
    expect(modelPrompts.at(-1)).not.toContain("GROUP");

    // Per-member rate: one call per minute, and A already called within the minute, so the next is refused without a model call.
    await costing.set(tenant, { reflectMemberRatePerMin: 1 });
    const before = modelPrompts.length;
    expect((await reflect(keys.a)).body).toMatchObject({ status: "abstained", reason: "rate_limited" });
    // A zero budget stops a member who is within the rate (B's single call counts, so use the fresh-minute member via a higher rate).
    await costing.set(tenant, { reflectMemberRatePerMin: 100, reflectSpendLimitMicroUsd: 0 });
    expect((await reflect(keys.b)).body).toMatchObject({ status: "abstained", reason: "budget_exhausted" });
    expect(modelPrompts).toHaveLength(before);
  }, 180_000);
});
