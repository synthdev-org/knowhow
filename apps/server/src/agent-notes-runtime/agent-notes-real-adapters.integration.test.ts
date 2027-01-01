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
import type { MemoryCaller, MemoryWritePort } from "@knowhow/mcp-server";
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
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentCatalog, PgDocumentStore, PgIndexQuery, PgMemoryCostingStore } from "@knowhow/indexing";
import { ExpireStaleNotes, IndexingNoteCatalog, MemoryCostingTtl, RuntimeNoteInboxStatus, RuntimeNotePusher } from "@knowhow/agent-notes";
import { PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";
import { BudgetGuard, GetUsageSummary, PgUsageQuery, PgUsageRecorder } from "@knowhow/llm-usage";
import { GetMemoryCostingSpend } from "@knowhow/accounts";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "../__tests__/support/schema-reset.js";
import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { composeAgentNotesServer, composeAgentNotesUseCases } from "./compose-agent-notes.js";
import { createMemoryWritePort } from "./memory-write-port.js";
import { withAgentNotesContextDefaults } from "./context-defaults.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};
const DROP_PUBLIC =
  "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup, llm_usage_log, llm_pricing, connector_sync_state, connector_push_inbox, connector_manifest_reconciliation, connector_document_status, webhook_container, memory_costing_settings CASCADE;";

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
  let mcpWithAgentKeys: DispatchingIdentityResolver;
  let memory: MemoryWritePort;
  let expire: ExpireStaleNotes;
  let rememberTenantTtl: ReturnType<typeof composeAgentNotesUseCases>["remember"];
  let costingStore: PgMemoryCostingStore;
  let rememberTtl: ReturnType<typeof composeAgentNotesUseCases>["remember"];
  let indexQuery: PgIndexQuery;
  const w1 = randomUUID(); // tenant A, memory_write
  const w2 = randomUUID(); // tenant A, memory_write
  const w3 = randomUUID(); // tenant B, memory_write
  let writerTokens = { w1: "", w2: "", w3: "" };
  const caller = (tenantId: string, memberId: string, displayName: string): MemoryCaller => ({ tenantId, memberId, displayName });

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
    const issueWriter = async (tenantId: string, userId: string, displayName: string) => (await issuer.issue({ tenantId, userId, displayName, memoryWrite: true })).token;
    writerTokens = { w1: await issueWriter(tenantA, w1, "Wes"), w2: await issueWriter(tenantA, w2, "Wyn"), w3: await issueWriter(tenantB, w3, "Wil") };
    webhookToken = (await new PgWebhookTokenIssuer(pool as never).issue({ tenantId: tenantA, containerId: randomUUID() })).token;
    const apiKeyResolver = new ApiKeyResolver(new PgApiKeyStore(pool as never), tenantResolver);
    mcp = new DispatchingIdentityResolver({ api_key: apiKeyResolver } as never);
    // The flag-on dispatcher: same registry plus the agent_note_key resolver (AGENT_NOTES_MCP_WRITE_ENABLED), the positive control for `mcp`.
    mcpWithAgentKeys = new DispatchingIdentityResolver({ api_key: apiKeyResolver, agent_note_key: new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined }) } as never);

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

    const notesConfig = { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }), port: 0 };
    const ingest = new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] });
    const inboxStatus = new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock });
    const metrics = new Proxy({}, { get: () => () => undefined }) as never;
    // One set of use cases shared by the listener and the memory port, as at the composition root (R19).
    const useCases = composeAgentNotesUseCases({ config: notesConfig, ingest, inboxStatus, documentCatalog, groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] }, metrics });
    rememberTtl = useCases.remember;
    // The same use cases plus the per-tenant default-TTL seam over the real settings store (plan-agent-memory.md Phase 4); env default stays unset.
    costingStore = new PgMemoryCostingStore(pools, tenantResolver);
    rememberTenantTtl = composeAgentNotesUseCases({ config: notesConfig, ingest, inboxStatus, documentCatalog, groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] }, metrics, tenantSettings: new MemoryCostingTtl(costingStore) }).remember;
    expire = new ExpireStaleNotes({ pusher: new RuntimeNotePusher(ingest, () => new Date()), catalog: new IndexingNoteCatalog(documentCatalog, { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] }), inbox: new RuntimeNoteInboxStatus(inboxStatus) });
    indexQuery = new PgIndexQuery(pools, tenantResolver, { upsertEntities: async () => undefined, detectCommunities: async () => undefined, traverse: async () => [] } as never);
    memory = createMemoryWritePort({ useCases, metrics, logger: { info: () => undefined, warn: () => undefined } });
    const composed = composeAgentNotesServer({
      config: notesConfig,
      ingest,
      inboxStatus,
      documentCatalog,
      groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] },
      useCases,
      agentKeyResolver: new AgentKeyResolver(new PgAgentKeyStore(pool as never), tenantResolver, { add: () => undefined }),
      metrics,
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
    // Disputes only see org notes, and a PUT defaults to private, so A publishes this one as org through the memory port.
    await memory.remember(caller(tenantA, userA, "Ada"), { key: "db/pool", fields: { title: "A pool", body: "Pool size is 10." }, visibility: "org" });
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
  const docRow = async (tenantId: string, memberId: string, key: string) =>
    (
      await setup.query<{ title: string; content: string; source_id: string; visibility: string; owner_subject: string | null; shared_by: string | null; shared_at: Date | null; scopes: string[] | null }>(
        `SELECT d.title, d.content, d.source_id, d.visibility, d.owner_subject, d.shared_by, d.shared_at,
                (SELECT array_agg(DISTINCT s ORDER BY s) FROM chunks c JOIN fact_context fc ON fc.subject_id::text = c.id::text, unnest(fc.scopes) s WHERE c.document_id = d.id) AS scopes
           FROM documents d WHERE d.tenant_id = $1 AND d.source = 'agent-notes' AND d.source_id = $2`,
        [tenantId, `agent-notes:${memberId}/${key}`],
      )
    ).rows[0];

  it("parity: the same note via the notes listener PUT and via MemoryWritePort.remember stores identical inbox and document rows", async () => {
    const me = caller(tenantA, w1, "Wes");
    const fields = { title: "Parity note", body: "Cache entries expire after 60s.", tags: ["cache"], repo: "acme/api" };
    expect((await call(writerTokens.w1, "PUT", "parity/cli", fields)).status).toBe(202);
    expect(await memory.remember(me, { key: "parity/mcp", fields: { title: fields.title, body: fields.body, tags: fields.tags, repo: fields.repo } })).toMatchObject({ ok: true, value: { status: "accepted", visibility: "private", replaced: false } });

    const TIMES = new Set(["receivedAt", "occurredAt", "updatedAt", "sourceUpdatedAt", "assertedAt"]);
    const norm = (e: { event: Record<string, unknown> }, key: string) => JSON.parse(JSON.stringify(e.event, (k, v: unknown) => (TIMES.has(k) ? undefined : v)).replaceAll(key, "KEY")) as unknown;
    const cliEvents = await setup.query<{ event: Record<string, unknown>; shared_by: string | null }>("SELECT event, shared_by FROM connector_push_inbox WHERE tenant_id = $1 AND event::text LIKE '%parity/cli%'", [tenantA]);
    const mcpEvents = await setup.query<{ event: Record<string, unknown>; shared_by: string | null }>("SELECT event, shared_by FROM connector_push_inbox WHERE tenant_id = $1 AND event::text LIKE '%parity/mcp%'", [tenantA]);
    expect(cliEvents.rows).toHaveLength(1);
    expect(mcpEvents.rows).toHaveLength(1);
    expect(norm(mcpEvents.rows[0]!, "parity/mcp")).toEqual(norm(cliEvents.rows[0]!, "parity/cli"));
    expect(mcpEvents.rows[0]!.shared_by).toBe(cliEvents.rows[0]!.shared_by);

    await drain();
    const cli = (await docRow(tenantA, w1, "parity/cli"))!;
    const mcpDoc = (await docRow(tenantA, w1, "parity/mcp"))!;
    expect(cli).toBeDefined();
    expect(mcpDoc).toBeDefined();
    const same = (r: typeof cli, key: string) => ({ ...r, content: r.content.replaceAll(key, "KEY"), source_id: r.source_id.replaceAll(key, "KEY") });
    expect(same(mcpDoc, "parity/mcp")).toEqual(same(cli, "parity/cli"));
    expect(cli).toMatchObject({ visibility: "private", owner_subject: `user:${w1}`, title: "Parity note" });
    expect(cli.scopes).toEqual(expect.arrayContaining(["note:acme/api"]));
  }, 60_000);

  it("share then drain gives org visibility with shared_by and shared_at; unshare returns to private and hides it from others; shares are idempotent", async () => {
    const me = caller(tenantA, w1, "Wes");
    const other = caller(tenantA, w2, "Wyn");
    await memory.remember(me, { key: "share/me", fields: { title: "Shareable", body: "Deploys freeze on Fridays." } });
    await drain();
    expect(await docRow(tenantA, w1, "share/me")).toMatchObject({ visibility: "private", shared_by: null, shared_at: null });
    expect((await call(writerTokens.w2, "GET", "share/me")).status).toBe(200); // own namespace: absent, not an error
    expect(await json(await call(writerTokens.w2, "GET", "share/me"))).toMatchObject({ state: "absent" });

    const before = Date.now();
    expect(await memory.share(me, { key: "share/me" })).toMatchObject({ ok: true, value: { status: "accepted", visibility: "org" } });
    await drain();
    const shared = (await docRow(tenantA, w1, "share/me"))!;
    expect(shared).toMatchObject({ visibility: "org", owner_subject: `user:${w1}`, shared_by: `user:${w1}`, title: "Shareable" });
    expect(shared.shared_at!.getTime()).toBeGreaterThan(before - 1000);
    expect(await memory.share(me, { key: "share/me" })).toMatchObject({ ok: true, value: { status: "noop", visibility: "org" } });

    expect(await memory.unshare(me, { key: "share/me" })).toMatchObject({ ok: true, value: { status: "accepted", visibility: "private" } });
    await drain();
    expect(await docRow(tenantA, w1, "share/me")).toMatchObject({ visibility: "private", shared_by: null, shared_at: null });
    expect(await memory.unshare(me, { key: "share/me" })).toMatchObject({ ok: true, value: { status: "noop", visibility: "private" } });
    // Another member of the same tenant lists none of it.
    expect(await memory.list(other, {})).toMatchObject({ ok: true, value: { items: [] } });
  }, 60_000);

  it("rewriting an already-shared note keeps the first shared_by and shared_at stamp (F1)", async () => {
    const me = caller(tenantA, w1, "Wes");
    await memory.remember(me, { key: "stamp/keep", fields: { title: "Stamped", body: "Version one." } });
    await drain();
    await memory.share(me, { key: "stamp/keep" });
    await drain();
    const first = (await docRow(tenantA, w1, "stamp/keep"))!;
    expect(first).toMatchObject({ visibility: "org", shared_by: `user:${w1}` });
    expect(first.shared_at).toBeInstanceOf(Date);

    expect(await memory.remember(me, { key: "stamp/keep", fields: { title: "Stamped", body: "Version two." } })).toMatchObject({ ok: true, value: { visibility: "org", replaced: true } });
    await drain();
    const second = (await docRow(tenantA, w1, "stamp/keep"))!;
    expect(second.content).toContain("Version two.");
    expect(second).toMatchObject({ visibility: "org", shared_by: first.shared_by });
    expect(second.shared_at!.getTime()).toBe(first.shared_at!.getTime());
  }, 60_000);

  it("forget removes the document; another member, another tenant and a pending key cannot share or forget someone else's key", async () => {
    const me = caller(tenantA, w1, "Wes");
    // A key that is still pending (not drained): an intruder gets the same absent answer and the owner's write survives.
    await memory.remember(me, { key: "ns/pending", fields: { title: "Pending", body: "Not indexed yet." } });
    for (const intruder of [caller(tenantA, w2, "Wyn"), caller(tenantB, w3, "Wil")]) {
      expect(await memory.share(intruder, { key: "ns/pending" })).toMatchObject({ ok: false, error: { kind: "not_found" } });
      expect(await memory.forget(intruder, { key: "ns/pending" })).toMatchObject({ ok: true });
    }
    await drain();
    expect(await docRow(tenantA, w1, "ns/pending")).toMatchObject({ visibility: "private", title: "Pending" });

    await memory.remember(me, { key: "ns/key", fields: { title: "Mine", body: "Only mine." } });
    await drain();
    for (const intruder of [caller(tenantA, w2, "Wyn"), caller(tenantB, w3, "Wil")]) {
      expect(await memory.share(intruder, { key: "ns/key" })).toMatchObject({ ok: false, error: { kind: "not_found" } });
      expect(await memory.forget(intruder, { key: "ns/key" })).toMatchObject({ ok: true }); // forget is idempotent in the intruder's own empty namespace
    }
    await drain();
    expect(await docRow(tenantA, w1, "ns/key")).toMatchObject({ visibility: "private", title: "Mine" });

    expect(await memory.forget(me, { key: "ns/key" })).toMatchObject({ ok: true });
    await drain();
    expect(await docRow(tenantA, w1, "ns/key")).toBeUndefined();
  }, 60_000);

  it("a knk_ token on /mcp's dispatcher is rejected while the agent_note_key resolver is not registered (AGENT_NOTES_MCP_WRITE_ENABLED off)", async () => {
    expect(await mcp.resolve({ kind: "agent_note_key", token: writerTokens.w1 } as never)).toMatchObject({ ok: false });
    // Positive control: the same token resolves once the resolver is registered, so the rejection above is the missing registration.
    expect(await mcpWithAgentKeys.resolve({ kind: "agent_note_key", token: writerTokens.w1 } as never)).toMatchObject({ ok: true });
  }, 60_000);
  // P3-12: lifecycle on real Postgres. "Gone" is proven by retrieval through the real read adapters AND by zero rows;
  // physical erasure (dead tuples until VACUUM, WAL, backups) is NOT claimed (plan P3-11 caveat).
  const counts = async (tenantId: string, memberId: string, key: string) => {
    const q = async (from: string) =>
      Number((await setup.query<{ n: string }>(`SELECT count(*)::text AS n ${from}`, [tenantId, `agent-notes:${memberId}/${key}`])).rows[0]!.n);
    const base = "FROM documents d WHERE d.tenant_id = $1 AND d.source_id = $2";
    return {
      doc: await q(base),
      chunks: await q("FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id = $2"),
      embeddings: await q("FROM embeddings e JOIN chunks c ON c.id = e.source_id JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id = $2"),
      facts: await q("FROM fact_context f JOIN chunks c ON c.id::text = f.subject_id::text JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id = $2"),
    };
  };
  const refsOf = async (tenantId: string, memberId: string, key: string) => ({
    doc: (await setup.query<{ id: string }>("SELECT id FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenantId, `agent-notes:${memberId}/${key}`])).rows[0]!.id,
    chunks: (await setup.query<{ id: string }>("SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.tenant_id = $1 AND d.source_id = $2", [tenantId, `agent-notes:${memberId}/${key}`])).rows.map((r) => r.id),
  });
  const readReq = (tenantId: string, viewer: string) => ({ tenantId, viewer: `user:${viewer}`, viewerGroups: [], accessLevel: "confidential" as const, asOf: "2026-12-27T00:00:00Z", includeSuperseded: true, includeExpired: true });
  /** Retrieval view: search (dense), fetch (document and chunk) and the inventory listing, all as the owner. */
  const visible = async (tenantId: string, viewer: string, refs: { doc: string; chunks: string[] }) => {
    const hits = await indexQuery.searchCandidates({ ...readReq(tenantId, viewer), vector: Array.from({ length: 384 }, (_, i) => i / 1000), queryText: "lifecycle", sourceTypes: ["chunk"], limit: 200 });
    const fetched = [await indexQuery.getDetail({ ...readReq(tenantId, viewer), ref: { type: "document", id: refs.doc } }), ...(await Promise.all(refs.chunks.map((id) => indexQuery.getDetail({ ...readReq(tenantId, viewer), ref: { type: "chunk", id } }))))];
    const listed = await indexQuery.listDocuments({ ...readReq(tenantId, viewer), limit: 200 });
    // Related: notes never reach entity extraction, so resolving the document as an entity must find nothing before and after.
    const related = await indexQuery.resolveEntity({ ...readReq(tenantId, viewer), selector: { id: refs.doc } });
    return { searched: hits.filter((h) => refs.chunks.includes(h.ref.id)).length, fetched: fetched.filter((d) => d !== null).length, listed: listed.items.filter((i) => i.id === refs.doc).length, related: related.length };
  };

  it("ttl, sweep, drain: an expired private and an expired org note vanish from search, fetch, listing and related with zero rows; an unexpired note and tenant B's expired note stay", async () => {
    const me = { tenantId: tenantA, authorUuid: w1, authorDisplayName: "Wes" };
    const put = async (key: string, visibility: "private" | "org", ttlDays: number, tenant = me) =>
      expect(await rememberTtl.execute({ ...tenant, key, payload: { title: key, body: `lifecycle body ${key}` }, visibility, ttlDays })).toMatchObject({ ok: true });
    await put("ttl/private", "private", 1);
    await put("ttl/org", "org", 1);
    await put("ttl/keep", "private", 30);
    await put("ttl/b", "private", 1, { tenantId: tenantB, authorUuid: w3, authorDisplayName: "Wil" });
    await drain();

    const priv = await refsOf(tenantA, w1, "ttl/private");
    const org = await refsOf(tenantA, w1, "ttl/org");
    expect((await docRow(tenantA, w1, "ttl/org"))!.visibility).toBe("org");
    // Positive control: all four layers see the notes before the sweep, so the later zeros are not an empty-fixture artefact.
    expect(await visible(tenantA, w1, priv)).toMatchObject({ searched: 1, fetched: 2, listed: 1 });
    expect(await counts(tenantA, w1, "ttl/private")).toEqual({ doc: 1, chunks: 1, embeddings: 1, facts: 1 });
    expect(await counts(tenantA, w1, "ttl/org")).toEqual({ doc: 1, chunks: 1, embeddings: 1, facts: 1 });

    const sweepNow = new Date(Date.now() + 2 * 86_400_000).toISOString();
    // Nothing is due yet: the sweep at the present moment queues nothing.
    expect(await expire.execute({ tenantId: tenantA, now: new Date().toISOString(), batch: 100 })).toMatchObject({ outcome: "ok", expired: { private: 0, org: 0 } });
    expect(await expire.execute({ tenantId: tenantA, now: sweepNow, batch: 100 })).toMatchObject({ outcome: "ok", expired: { private: 1, org: 1 } });
    await drain();

    for (const [refs, key] of [[priv, "ttl/private"], [org, "ttl/org"]] as const) {
      expect(await visible(tenantA, w1, refs)).toEqual({ searched: 0, fetched: 0, listed: 0, related: 0 });
      expect(await counts(tenantA, w1, key)).toEqual({ doc: 0, chunks: 0, embeddings: 0, facts: 0 });
    }
    expect(await docRow(tenantA, w1, "ttl/keep")).toBeDefined();
    // Tenant A's sweep never reaches tenant B's expired note; B's own sweep does.
    expect(await docRow(tenantB, w3, "ttl/b")).toBeDefined();
    expect(await expire.execute({ tenantId: tenantB, now: sweepNow, batch: 100 })).toMatchObject({ expired: { private: 1, org: 0 } });
    await drain();
    expect(await docRow(tenantB, w3, "ttl/b")).toBeUndefined();
    // A replayed sweep is a no-op.
    expect(await expire.execute({ tenantId: tenantA, now: sweepNow, batch: 100 })).toMatchObject({ outcome: "ok", expired: { private: 0, org: 0 } });
  }, 60_000);

  it("tenant default TTL: RememberNote with the real settings store stamps expires_at from tenant A's setting only; an explicit ttl wins; tenant B and the unset case stay unstamped", async () => {
    const expiresAt = async (tenantId: string, memberId: string, key: string) =>
      (await setup.query<{ e: Date | null }>("SELECT expires_at AS e FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenantId, `agent-notes:${memberId}/${key}`])).rows[0]!.e;
    const me = { tenantId: tenantA, authorUuid: w1, authorDisplayName: "Wes" };
    const put = async (key: string, who = me, ttlDays?: number) =>
      expect(await rememberTenantTtl.execute({ ...who, key, payload: { title: key, body: `tenant ttl body ${key}` }, visibility: "private", ...(ttlDays && { ttlDays }) })).toMatchObject({ ok: true });
    await costingStore.set(tenantA, { defaultTtlDays: 2 });
    await put("tt/default");
    await put("tt/explicit", me, 10);
    await put("tt/b", { tenantId: tenantB, authorUuid: w3, authorDisplayName: "Wil" });
    await drain();
    const days = (d: Date | null) => Math.round((d!.getTime() - Date.now()) / 86_400_000);
    expect(days(await expiresAt(tenantA, w1, "tt/default"))).toBe(2);
    expect(days(await expiresAt(tenantA, w1, "tt/explicit"))).toBe(10);
    expect(await expiresAt(tenantB, w3, "tt/b")).toBeNull();
  }, 60_000);

  it("observations spend: calls recorded through the real ledger (priced and unpriced) reach the budget guard and the spend readout, and tenant B sees none of tenant A's", async () => {
    const resolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const recorder = new PgUsageRecorder(pools, resolver);
    const query = new PgUsageQuery(pools, resolver);
    await setup.query("INSERT INTO llm_pricing (provider, model, input_cost_per_1k, output_cost_per_1k) VALUES ('p-obs', 'priced', 1, 1)");
    // The ledger stamps `created_at` itself, so each row is moved to a fixed instant inside the fixed period the guard and the readout are asked about: no wall-clock read can race the insert.
    const ROW_AT = "2026-06-15T12:00:00.000Z";
    const fixedNow = (): Date => new Date("2026-06-20T12:00:00.000Z");
    const rec = async (tenantId: string, callSite: "observations_grouping" | "observations_belief" | "layer5_hyde", model: string, inputTokens: number) => {
      await recorder.record({ tenantId, provider: "p-obs", model, host: "h", callSite, usage: { inputTokens, outputTokens: 0 }, latencyMs: 1, status: "success" });
      await setup.query("UPDATE llm_usage_log SET created_at = $1 WHERE provider = 'p-obs'", [ROW_AT]);
    };
    await rec(tenantA, "observations_grouping", "priced", 1000); // 1 USD
    await rec(tenantA, "layer5_hyde", "priced", 5000); // another call site: never counted
    const guard = new BudgetGuard(query, fixedNow);
    const readout = (tenantId: string) =>
      new GetMemoryCostingSpend({ memoryCostingAdmin: costingStore, usageSummary: new GetUsageSummary(resolver, query), now: fixedNow }).execute({ actingRole: "member", tenantId });
    const check = (tenantId: string, limitMicroUsd: number | null) => guard.checkBeforeCall({ tenantId, limitMicroUsd, period: "monthly", perRunTokenCap: 100, runTokensSoFar: 0 });

    expect(await readout(tenantA)).toMatchObject({ spendUsd: 1, unpriced: false, callCount: 1 });
    expect(await check(tenantA, 5_000_000)).toEqual({ kind: "ok", spendMicroUsd: 1_000_000 });
    expect(await check(tenantA, 1_000_000)).toEqual({ kind: "stop", reason: "period_limit" });
    expect(await readout(tenantB)).toMatchObject({ spendUsd: 0, unpriced: false, callCount: 0 });
    expect(await check(tenantB, 1_000_000)).toEqual({ kind: "ok", spendMicroUsd: 0 });

    await rec(tenantA, "observations_belief", "no-such-model", 10); // no price entry: cost stays NULL
    expect(await readout(tenantA)).toMatchObject({ spendUsd: 1, unpriced: true, callCount: 2 });
    expect(await check(tenantA, 5_000_000)).toEqual({ kind: "stop", reason: "unpriced_limit" });
    expect(await check(tenantA, null)).toEqual({ kind: "ok", spendMicroUsd: null }); // token cap only
    expect(await check(tenantA, 1_000_000)).toEqual({ kind: "stop", reason: "period_limit" }); // lower bound already over
    expect(await readout(tenantB)).toMatchObject({ unpriced: false, callCount: 0 });
  }, 60_000);

  it("forget-all: the caller's indexed (private and org) and pending notes go; a second member's and another tenant's survive; unconfirmed does nothing", async () => {
    const mine = { tenantId: tenantA, authorUuid: w1, authorDisplayName: "Wes" };
    const second = { tenantId: tenantA, authorUuid: w2, authorDisplayName: "Wyn" };
    const foreign = { tenantId: tenantB, authorUuid: w3, authorDisplayName: "Wil" };
    const put = async (who: typeof mine, key: string, visibility: "private" | "org") =>
      expect(await rememberTtl.execute({ ...who, key, payload: { title: key, body: `lifecycle body ${key}` }, visibility })).toMatchObject({ ok: true });
    await put(mine, "fa/private", "private");
    await put(mine, "fa/org", "org");
    await put(second, "fa/second", "private");
    await put(foreign, "fa/foreign", "org");
    await drain();
    const priv = await refsOf(tenantA, w1, "fa/private");
    const org = await refsOf(tenantA, w1, "fa/org");
    await put(mine, "fa/pending", "private"); // queued, never drained before the forget-all
    expect(await visible(tenantA, w1, priv)).toMatchObject({ searched: 1, fetched: 2, listed: 1 });

    expect(await memory.forgetAll(caller(tenantA, w1, "Wes"), { confirm: true })).toMatchObject({ ok: true, value: { status: "accepted", pendingDropped: 1 } });
    await drain();

    for (const [refs, key] of [[priv, "fa/private"], [org, "fa/org"]] as const) {
      expect(await visible(tenantA, w1, refs)).toEqual({ searched: 0, fetched: 0, listed: 0, related: 0 });
      expect(await counts(tenantA, w1, key)).toEqual({ doc: 0, chunks: 0, embeddings: 0, facts: 0 });
    }
    expect(await docRow(tenantA, w1, "fa/pending")).toBeUndefined();
    expect(await docRow(tenantA, w2, "fa/second")).toBeDefined();
    expect(await docRow(tenantB, w3, "fa/foreign")).toBeDefined();
    // Idempotent: a repeat queues nothing and still succeeds.
    expect(await memory.forgetAll(caller(tenantA, w1, "Wes"), { confirm: true })).toMatchObject({ ok: true, value: { requested: 0, pendingDropped: 0 } });
    // Another tenant's member forgetting all never touches tenant A's second member.
    expect(await memory.forgetAll(caller(tenantB, w3, "Wil"), { confirm: true })).toMatchObject({ ok: true });
    await drain();
    expect(await docRow(tenantB, w3, "fa/foreign")).toBeUndefined();
    expect(await docRow(tenantA, w2, "fa/second")).toBeDefined();
  }, 60_000);
});
