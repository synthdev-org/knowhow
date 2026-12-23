// Integration (rule-testing rules 7, 10): plan-agent-notes.md Phase 3 "one real-use-case HTTP test". The notes listener
// over the REAL use cases and REAL adapters: PgAgentKeyIssuer/AgentKeyResolver, PgPushInboxStore (IngestSourcedPushEvent,
// PushInboxStatusReader), the real DeliverPushEvents drain with the real composition-root defaults branch (A15,
// withAgentNotesContextDefaults), DocumentIngestService over PgDocumentStore, and PgDocumentCatalog. Only the embedder and
// enricher are fakes. Covers write, list, get/state, forget, author namespace, cross-tenant denial, disputes, and kind
// isolation in both directions (agent key on the /mcp dispatcher; api_key, webhook_token, oauth-shaped token on notes).
//
// Requires the test Postgres + AGE image: `just test-integration` (POSTGRES_DB=knowhow_test; rule 10).
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentNotesSourcedPushSource } from "@knowhow/agent-notes";
import {
  DeliverPushEvents,
  IngestSourcedPushEvent,
  PgPushInboxStore,
  PurgeParkedPushEvents,
  PushInboxStatusReader,
  SYSTEM_RANDOM_SOURCE,
} from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import {
  AgentKeyResolver,
  ApiKeyResolver,
  DispatchingIdentityResolver,
  hashApiKeyToken,
  PgAgentKeyIssuer,
  PgAgentKeyStore,
  PgApiKeyStore,
  PgWebhookTokenIssuer,
} from "@knowhow/identity";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentCatalog, PgDocumentStore } from "@knowhow/indexing";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "../__tests__/support/schema-reset.js";
import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { composeAgentNotesServer } from "./compose-agent-notes.js";
import { withAgentNotesContextDefaults } from "./context-defaults.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const DROP_PUBLIC =
  "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container CASCADE;";

const wordCountTokenizer = { countTokens: (text: string) => text.split(/\s+/).filter((w) => w !== "").length };
const fakeEmbedder: Embedder = { embed: async () => Array.from({ length: 384 }, (_, i) => i / 1000), dimensions: 384, model: "fake-embedder-v1" };
const fakeEnricher: Enricher = {
  enrichChunk: async () => ({ summary: "s", intent: "i", questions: [] }),
  extractPropositions: async () => [],
  summarizeCluster: async () => {
    throw new Error("not exercised");
  },
  extractEntities: async () => ({ entities: [], relationships: [] }),
  summarizeCommunity: async () => {
    throw new Error("not exercised");
  },
};

describe("agent-notes over real use cases and real adapters (fake embedder only)", () => {
  const setup = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const userA = randomUUID();
  const userB = randomUUID();
  const userC = randomUUID(); // tenant B
  const apiToken = `an_api_key_${randomUUID()}`;
  let tokens = { a: "", b: "", c: "" };
  let webhookToken = "";
  let base = "";
  let close: () => Promise<void> = async () => undefined;
  let drain: () => Promise<void> = async () => undefined;
  let mcp: DispatchingIdentityResolver;

  const call = (token: string, method: string, key: string, body?: unknown) =>
    fetch(`${base}/v1/notes/${key}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const json = async (res: Response) => (await res.json()) as Record<string, unknown>;
  const docs = async (tenantId: string) =>
    (await setup.query<{ source_id: string; title: string }>("SELECT source_id, title FROM documents WHERE tenant_id = $1 AND source = 'agent-notes' ORDER BY source_id", [tenantId])).rows.map((r) => ({ ...r, source_id: r.source_id.replace(/^agent-notes:/, "") })); // the runtime qualifies ids by source

  beforeAll(async () => {
    await setup.connect();
    await acquireSchemaResetLock(setup);
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await runMigrations(setup);
    for (const [id, key] of [[tenantA, "a"], [tenantB, "b"]] as const) {
      await setup.query("INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Notes Real', 'active')", [id, `notes-real-${key}-${id}`]);
    }
    await setup.query("INSERT INTO identity.api_key (tenant_id, key_hash, access_level, subject, status) VALUES ($1, $2, 'internal', 'svc', 'active')", [tenantA, hashApiKeyToken(apiToken)]);

    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const issuer = new PgAgentKeyIssuer(pool as never);
    tokens = {
      a: (await issuer.issue({ tenantId: tenantA, userId: userA, displayName: "Ada" })).token,
      b: (await issuer.issue({ tenantId: tenantA, userId: userB, displayName: "Bob" })).token,
      c: (await issuer.issue({ tenantId: tenantB, userId: userC, displayName: "Cy" })).token,
    };
    webhookToken = (await new PgWebhookTokenIssuer(pool as never).issue({ tenantId: tenantA, containerId: randomUUID() })).token;
    mcp = new DispatchingIdentityResolver({ api_key: new ApiKeyResolver(new PgApiKeyStore(pool as never), tenantResolver) } as never);

    const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
    const documentCatalog = new PgDocumentCatalog(pools, tenantResolver);
    const documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher: fakeEnricher,
      embedder: fakeEmbedder,
      tenantResolver,
      documentStore: new PgDocumentStore(pools, tenantResolver),
      graphStore: new AgeGraphStore(pools, tenantResolver),
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, tenantResolver),
    });
    const clock = { now: () => new Date("2099-01-01T00:00:00.000Z") }; // fixed future: due now, no wall-clock flake
    const deliver = new DeliverPushEvents({
      pushInboxStore,
      documentIngest,
      resolveContextDefaults: withAgentNotesContextDefaults(async (ref) => {
        throw new Error(`webhook branch must not be reached for ${ref}`);
      }),
      clock,
      randomSource: SYSTEM_RANDOM_SOURCE,
      onInboxDrainTick: () => undefined,
      onRowParked: () => undefined,
      sourcedSources: [agentNotesSourcedPushSource],
      purgeParked: new PurgeParkedPushEvents({ pushInboxStore, clock, policies: [{ source: agentNotesSourcedPushSource.source, maxAgeMs: 1 }], onPurged: () => undefined }),
    });
    drain = () => deliver.execute();

    const composed = composeAgentNotesServer({
      config: { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }), port: 0 },
      ingest: new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] }),
      inboxStatus: new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock }),
      documentCatalog,
      agentKeyResolver: new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined }),
      metrics: new Proxy({}, { get: () => () => undefined }) as never,
    })!;
    await new Promise<void>((r) => composed.server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(composed.server.address() as AddressInfo).port}`;
    close = composed.close;
  }, 120_000);

  afterAll(async () => {
    await close();
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setup));
    await setup.end();
    await pool.end();
  });

  it("write -> pending -> drained -> indexed -> listed -> forgotten, through the real inbox, drain and catalog", async () => {
    const put = await call(tokens.a, "PUT", "payments/retry", { title: "Retry policy", body: "Payments retry with backoff.", tags: ["payments"] });
    expect(put.status).toBe(202);

    expect(await json(await call(tokens.a, "GET", "payments/retry"))).toMatchObject({ key: "payments/retry", state: "pending" });
    await drain();
    expect(await docs(tenantA)).toEqual([{ source_id: `${userA}/payments/retry`, title: "Retry policy" }]);

    expect(await json(await call(tokens.a, "GET", "payments/retry"))).toMatchObject({ state: "indexed", title: "Retry policy" });
    const listed = await json(await fetch(`${base}/v1/notes`, { headers: { authorization: `Bearer ${tokens.a}` } }));
    expect(listed).toMatchObject({ count_total: 1, count_mine: 1 });
    expect((listed.items as Array<{ key: string }>).map((i) => i.key)).toEqual(["payments/retry"]);

    expect((await call(tokens.a, "DELETE", "payments/retry")).status).toBe(202);
    await drain();
    expect(await docs(tenantA)).toEqual([]);
    expect(await json(await call(tokens.a, "GET", "payments/retry"))).toMatchObject({ state: "absent" });
    expect((await call(tokens.a, "DELETE", "payments/retry")).status).toBe(202); // idempotent
  }, 60_000);

  it("author namespace, disputes and cross-tenant denial", async () => {
    await call(tokens.a, "PUT", "db/pool", { title: "A pool", body: "Pool size is 10." });
    await drain();

    // Member B writes the same key: a distinct note, A's is untouched.
    expect((await call(tokens.b, "PUT", "db/pool", { title: "B pool", body: "Pool size is 20." })).status).toBe(202);
    await drain();
    expect((await docs(tenantA)).map((d) => `${d.source_id}=${d.title}`).sort()).toEqual([`${userA}/db/pool=A pool`, `${userB}/db/pool=B pool`].sort());

    // B forgets its key: only B's note goes.
    expect((await call(tokens.b, "DELETE", "db/pool")).status).toBe(202);
    await drain();
    expect((await docs(tenantA)).map((d) => d.source_id)).toEqual([`${userA}/db/pool`]);
    expect(await json(await call(tokens.a, "GET", "db/pool"))).toMatchObject({ state: "indexed", title: "A pool" });

    // B disputes A's note: accepted, A's note untouched. Disputing your own note is 422.
    const ref = `${userA}/db/pool`;
    expect((await call(tokens.b, "PUT", "db/pool-dispute", { title: "Pool is 20", body: "Measured 20.", disputes: [ref] })).status).toBe(202);
    await drain();
    expect(await json(await call(tokens.a, "GET", "db/pool"))).toMatchObject({ state: "indexed", title: "A pool" });
    expect((await call(tokens.a, "PUT", "db/self", { title: "x", body: "y", disputes: [ref] })).status).toBe(422);

    // Tenant B's user cannot dispute, see or touch tenant A's notes: the ref does not exist in its tenant.
    const cross = await call(tokens.c, "PUT", "x/y", { title: "t", body: "b", disputes: [ref] });
    expect(cross.status).toBe(422);
    expect((await json(cross)).error_code).toBe("disputed_not_found");
    const list = await json(await fetch(`${base}/v1/notes`, { headers: { authorization: `Bearer ${tokens.c}` } }));
    expect(list.count_total).toBe(0);
    expect(await json(await call(tokens.c, "GET", "db/pool"))).toMatchObject({ state: "absent" });
    expect((await call(tokens.c, "DELETE", "db/pool")).status).toBe(202);
    await drain();
    expect((await docs(tenantA)).map((d) => d.source_id)).toContain(ref);
    expect(await docs(tenantB)).toEqual([]);
  }, 60_000);

  it("kind isolation, both directions, real resolvers", async () => {
    for (const bad of [apiToken, webhookToken, "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln", "knk_nope"]) {
      const res = await call(bad, "GET", "payments/retry");
      expect(res.status, bad).toBe(401);
      expect((await json(res)).error_code).toBe("unauthenticated");
    }
    // An agent key presented to /mcp's dispatcher, as any credential kind it handles, never authenticates.
    expect(await mcp.resolve({ kind: "api_key", token: tokens.a })).toMatchObject({ ok: false });
    expect(await mcp.resolve({ kind: "agent_note_key", token: tokens.a } as never)).toMatchObject({ ok: false });
  }, 60_000);
});
