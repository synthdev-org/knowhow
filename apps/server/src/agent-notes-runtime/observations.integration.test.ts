// Integration (rule-testing rules 7, 10): plan-agent-memory.md Phase 5 exit item. The beliefs job (ObserveNotes) over REAL
// adapters on knowhow_test: PgPushInboxStore + DeliverPushEvents + DocumentIngestService/PgDocumentStore (notes and beliefs),
// PgNoteCorpusReader (writer-side corpus and belief lookup), PgMemoryCostingStore (settings + run recorder), PgUsageRecorder/
// PgUsageQuery and BudgetGuard. Only the embedder, the enricher and the BeliefModel are fakes (the model is the LLM port).
//
// Requires the test Postgres + AGE image: `just test-integration` (POSTGRES_DB=knowhow_test; rule 10).
import { randomUUID } from "node:crypto";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { agentNotesContextDefaults, agentNotesSourcedPushSource, ObserveNotes, type BeliefModel, type ModelReply } from "@knowhow/agent-notes";
import { DeliverPushEvents, IngestSourcedPushEvent, PgPushInboxStore, PushInboxStatusReader, SYSTEM_RANDOM_SOURCE } from "@knowhow/connectors-runtime";
import type { Embedder } from "@knowhow/embedding";
import type { Enricher } from "@knowhow/enrichment";
import { AgeGraphStore, DefaultChunker, DocumentIngestService, PgContainerIndexingPolicyStore, PgDocumentCatalog, PgDocumentStore, PgIndexQuery, PgMemoryCostingStore, PgNoteCorpusReader } from "@knowhow/indexing";
import { BudgetGuard, PgUsageQuery, PgUsageRecorder } from "@knowhow/llm-usage";
import { PgTenantResolver } from "@knowhow/tenancy";

import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "../__tests__/support/schema-reset.js";
import { runMigrations } from "../bootstrap/migrate.js";
import { loadAgentNotesConfig } from "../config/agent-notes.config.js";
import { composeAgentNotesUseCases } from "./compose-agent-notes.js";
import { CostingSettingsSource, GuardedBudgetGate, IndexedBeliefStore, IndexingNoteCorpus } from "./compose-observations.js";
import { withAgentNotesContextDefaults } from "./context-defaults.js";
import { createMemoryWritePort } from "./memory-write-port.js";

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

const SECRET = "PRIVSECRET-7731";
const DAY = 86_400_000;

describe("observations job over real use cases and real adapters (fake embedder, enricher and BeliefModel only)", () => {
  const setup = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const tenantC = randomUUID();
  const u1 = randomUUID();
  const u2 = randomUUID();
  const ub = randomUUID();
  const uc = randomUUID();
  let remember: ReturnType<typeof composeAgentNotesUseCases>["remember"];
  let memory: ReturnType<typeof createMemoryWritePort>;
  let drain: () => Promise<void>;
  let costing: PgMemoryCostingStore;
  let reader: PgNoteCorpusReader;
  let indexQuery: PgIndexQuery;
  let recorder: PgUsageRecorder;
  let observe: ObserveNotes;
  let runNo = 0;
  const modelCalls: { stage: "group" | "write"; visibility: string; text: string }[] = [];

  // Groups every ref it is shown into one cluster; the belief echoes titles only. Mirrors a real model's structure without an LLM.
  const model: BeliefModel = {
    group: async (input): Promise<ModelReply> => {
      modelCalls.push({ stage: "group", visibility: input.visibility, text: JSON.stringify(input) });
      return { output: { clusters: [input.notes.map((n) => n.ref)] }, tokens: 10 };
    },
    write: async (input): Promise<ModelReply> => {
      modelCalls.push({ stage: "write", visibility: input.visibility, text: JSON.stringify(input) });
      return { output: { title: "Belief", body: input.notes.map((n) => n.title).join("; "), evidence: input.notes.map((n) => n.ref) }, tokens: 10 };
    },
  };

  const put = async (tenantId: string, author: string, key: string, visibility: "private" | "org", body: string, extra: Record<string, unknown> = {}) => {
    expect(await remember.execute({ tenantId, authorUuid: author, authorDisplayName: "x", key, payload: { title: key, body, ...extra }, visibility })).toMatchObject({ ok: true });
  };
  const forget = async (tenantId: string, author: string, key: string) => {
    expect(await memory.forget({ tenantId, memberId: author, displayName: "x" }, { key })).toMatchObject({ ok: true });
  };
  const run = async (tenantId: string) => {
    await drain();
    return observe.execute({ tenantId }); // the injected clock moves two days per run, past the one-minute minimum interval
  };
  const beliefs = async (tenantId: string) =>
    (await setup.query<{ id: string; source_id: string; content: string; visibility: string; owner_subject: string | null; llm_enrichment: boolean }>("SELECT id, source_id, content, visibility, owner_subject, llm_enrichment FROM documents WHERE tenant_id = $1 AND source = 'agent-beliefs' ORDER BY source_id", [tenantId])).rows;
  const noteIds = async (tenantId: string) => (await setup.query<{ source_id: string }>("SELECT source_id FROM documents WHERE tenant_id = $1 AND source = 'agent-notes'", [tenantId])).rows.map((r) => r.source_id.replace(/^agent-notes:/, ""));
  const evidenceOf = (content: string) => (/^Derived-From: (.*)$/m.exec(content)?.[1] ?? "").split(", ").filter((e) => e !== "").map((e) => e.replace(/^agent-notes:/, ""));
  const readReq = (tenantId: string, viewer: string) => ({ tenantId, viewer: `user:${viewer}`, viewerGroups: [], accessLevel: "confidential" as const, asOf: "2099-01-01T00:00:00Z", includeSuperseded: true, includeExpired: true });
  const detail = (tenantId: string, viewer: string, id: string) => indexQuery.getDetail({ ...readReq(tenantId, viewer), ref: { type: "document", id } });

  beforeAll(async () => {
    await setup.connect();
    await acquireSchemaResetLock(setup);
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await runMigrations(setup);
    for (const [id, key] of [[tenantA, "a"], [tenantB, "b"], [tenantC, "c"]] as const) {
      await setup.query("INSERT INTO tenancy.tenant (id, key, name, status) VALUES ($1, $2, 'Observations', 'active')", [id, `obs-${key}-${id}`]);
    }
    const resolver = new PgTenantResolver(pool);
    const pools = { default: pool };
    const pushInboxStore = new PgPushInboxStore(pools, resolver);
    const documentCatalog = new PgDocumentCatalog(pools, resolver);
    const documentIngest = new DocumentIngestService({
      chunker: new DefaultChunker(wordCountTokenizer),
      enricher: fakeEnricher,
      embedder: fakeEmbedder,
      tenantResolver: resolver,
      documentStore: new PgDocumentStore(pools, resolver),
      graphStore: new AgeGraphStore(pools, resolver),
      containerIndexingPolicyResolver: new PgContainerIndexingPolicyStore(pools, resolver),
    });
    const clock = { now: () => new Date("2099-01-01T00:00:00.000Z") };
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
    });
    drain = () => deliver.execute();
    const notesConfig = { ...loadAgentNotesConfig({ AGENT_NOTES_ENABLED: "true" }), port: 0 };
    const ingest = new IngestSourcedPushEvent({ pushInboxStore, sources: [agentNotesSourcedPushSource] });
    const inboxStatus = new PushInboxStatusReader({ pushInboxStore, source: agentNotesSourcedPushSource.source, containerRef: agentNotesSourcedPushSource.containerRef, clock });
    const metrics = new Proxy({}, { get: () => () => undefined }) as never;
    const useCases = composeAgentNotesUseCases({ config: notesConfig, ingest, inboxStatus, documentCatalog, groupMembership: { groupIdsFor: async () => [], isMember: async () => false, groupsOf: async () => [] }, metrics });
    remember = useCases.remember;
    memory = createMemoryWritePort({ useCases, metrics, logger: { info: () => undefined, warn: () => undefined } });
    costing = new PgMemoryCostingStore(pools, resolver);
    reader = new PgNoteCorpusReader(pools, resolver);
    recorder = new PgUsageRecorder(pools, resolver);
    indexQuery = new PgIndexQuery(pools, resolver, { upsertEntities: async () => undefined, detectCommunities: async () => undefined, traverse: async () => [] } as never);
    const base = Date.now();
    const now = () => new Date(base + ++runNo * 2 * DAY);
    observe = new ObserveNotes({
      corpus: new IndexingNoteCorpus(reader),
      beliefs: new IndexedBeliefStore(reader, documentIngest, now),
      model,
      settings: new CostingSettingsSource(costing),
      gate: new GuardedBudgetGate(new BudgetGuard(new PgUsageQuery(pools, resolver), () => new Date())),
      recorder: costing,
      now,
    });
    // Reference the context defaults the store stamps, so a drift in them fails here and not only in unit tests.
    expect(agentNotesContextDefaults()).toBeDefined();
    for (const t of [tenantA, tenantB, tenantC]) await costing.set(t, { observationsEnabled: true, minIntervalMinutes: 1, llmConcurrency: 1, period: "monthly" });
    await costing.set(tenantC, { spendLimitMicroUsd: 1000 });
  }, 120_000);

  afterAll(async () => {
    await dropModuleSchemas(setup);
    await setup.query(DROP_PUBLIC);
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setup));
    await setup.end();
    await pool.end();
  });

  it("private text never reaches an org belief; private beliefs are owner-keyed, unlabeled for LLM enrichment and invisible to other members and tenants", async () => {
    for (const k of ["o1", "o2"]) await put(tenantA, u1, k, "org", `org body ${k}`);
    await put(tenantA, u2, "o3", "org", "org body o3");
    for (const k of ["p1", "p2"]) await put(tenantA, u1, k, "private", `${SECRET} ${k}`);
    for (const k of ["q1", "q2"]) await put(tenantA, u2, k, "private", `other private ${k}`);
    for (const k of ["b1", "b2"]) await put(tenantB, ub, k, "org", `tenant b ${k}`);
    await drain();

    const out = await run(tenantA);
    expect(out).toMatchObject({ outcome: "completed", written: 3, notesProcessed: 7 });
    const rows = await beliefs(tenantA);
    expect(rows).toHaveLength(3);
    const org = rows.filter((r) => r.visibility === "org");
    const priv = rows.filter((r) => r.visibility === "private");
    expect(org).toHaveLength(1);
    expect(org[0]!.owner_subject).toBeNull();
    expect(org[0]!.content).not.toContain(SECRET);
    expect(org[0]!.content).not.toContain("other private");
    expect(evidenceOf(org[0]!.content).sort()).toEqual([`${u1}/o1`, `${u1}/o2`, `${u2}/o3`].sort());
    // The model never saw private text in an org-visibility call.
    expect(modelCalls.filter((c) => c.visibility === "org").some((c) => c.text.includes(SECRET))).toBe(false);
    expect(modelCalls.some((c) => c.visibility === "private" && c.text.includes(SECRET))).toBe(true); // positive control

    // Private beliefs: one per owner, never mixing owners' private notes.
    expect(priv.map((r) => r.owner_subject).sort()).toEqual([`user:${u1}`, `user:${u2}`].sort());
    const mine = priv.find((r) => r.owner_subject === `user:${u1}`)!;
    expect(evidenceOf(mine.content).some((r) => r.startsWith(u2 + "/q"))).toBe(false);
    expect(evidenceOf(priv.find((r) => r.owner_subject === `user:${u2}`)!.content).some((r) => r.startsWith(u1 + "/p"))).toBe(false);

    // Beliefs are never LLM-enriched.
    expect(rows.every((r) => r.llm_enrichment === false)).toBe(true);
    // Evidence is a subset of existing notes.
    const notes = new Set(await noteIds(tenantA));
    for (const r of rows) for (const ref of evidenceOf(r.content)) expect(notes.has(ref)).toBe(true);

    // Viewer filter: the owner reads it, another member does not, the org belief is open to all members.
    expect(await detail(tenantA, u1, mine.id)).not.toBeNull();
    expect(await detail(tenantA, u2, mine.id)).toBeNull();
    expect(await detail(tenantA, u2, org[0]!.id)).not.toBeNull();
    // Tenant B has none of A's beliefs and cannot read them.
    expect(await detail(tenantB, ub, org[0]!.id)).toBeNull();
    expect(await detail(tenantB, ub, mine.id)).toBeNull();
    expect(await beliefs(tenantB)).toEqual([]);
    expect((await reader.listBeliefs(tenantB, { limit: 50 })).items).toEqual([]);

    // Tenant B's own run only uses B's notes.
    expect(await run(tenantB)).toMatchObject({ outcome: "completed", written: 1 });
    const bRows = await beliefs(tenantB);
    expect(bRows).toHaveLength(1);
    expect(evidenceOf(bRows[0]!.content).every((r) => r.startsWith(ub + "/"))).toBe(true);
    expect((await beliefs(tenantA)).map((r) => r.id)).not.toContain(bRows[0]!.id);
  }, 120_000);

  it("a second run with unchanged notes writes nothing and deletes nothing", async () => {
    const before = await beliefs(tenantA);
    const out = await run(tenantA);
    expect(out).toMatchObject({ outcome: "completed", written: 0, deleted: 0, skippedUnchanged: 3 });
    expect((await beliefs(tenantA)).map((r) => `${r.id}:${r.content}`)).toEqual(before.map((r) => `${r.id}:${r.content}`));
  }, 60_000);

  it("forgetting, disputing and expiring notes drops them from the evidence; no evidence left deletes the belief", async () => {
    // Forgotten: p2 leaves u1's private belief.
    await forget(tenantA, u1, "p2");
    await run(tenantA);
    let rows = await beliefs(tenantA);
    expect(rows.filter((r) => r.visibility === "private")).toHaveLength(2);
    expect(rows.flatMap((r) => evidenceOf(r.content))).not.toContain(`${u1}/p2`);

    // No evidence left: u2 forgets both private notes, so u2's private belief (which needs a private note) is deleted.
    await forget(tenantA, u2, "q1");
    await forget(tenantA, u2, "q2");
    await run(tenantA);
    rows = await beliefs(tenantA);
    expect(rows.filter((r) => r.owner_subject === `user:${u2}`)).toHaveLength(0);
    expect(rows.filter((r) => r.owner_subject === `user:${u1}`)).toHaveLength(1);

    // Disputed: d1 (org) disputes o3, which drops out of every belief.
    await put(tenantA, u1, "d1", "org", "o3 is wrong", { disputes: [`${u2}/o3`] });
    await run(tenantA);
    rows = await beliefs(tenantA);
    expect(rows.flatMap((r) => evidenceOf(r.content))).not.toContain(`${u2}/o3`);
    expect(rows.flatMap((r) => evidenceOf(r.content))).toContain(`${u1}/d1`);

    // Expired: o1 and o2 pass their expiry, so the org belief has too little left (d1 only) and is deleted.
    await setup.query("UPDATE documents SET expires_at = now() - interval '1 hour' WHERE tenant_id = $1 AND source = 'agent-notes' AND source_id = ANY($2)", [tenantA, [`agent-notes:${u1}/o1`, `agent-notes:${u1}/o2`]]);
    await run(tenantA);
    rows = await beliefs(tenantA);
    expect(rows.filter((r) => r.visibility === "org")).toHaveLength(0);
    expect(rows.flatMap((r) => evidenceOf(r.content)).some((r) => r.endsWith("/o1") || r.endsWith("/o2"))).toBe(false);

    // Every note gone: every belief goes.
    await forget(tenantA, u1, "p1");
    await forget(tenantA, u1, "d1");
    await forget(tenantA, u2, "o3");
    await run(tenantA);
    expect(await beliefs(tenantA)).toEqual([]);
    expect((await beliefs(tenantB)).length).toBe(1); // tenant B untouched
  }, 180_000);

  it("a spend limit stops the run before any call, records why and how many notes it read, and writes nothing", async () => {
    await put(tenantC, uc, "c1", "org", "c one");
    await put(tenantC, uc, "c2", "org", "c two");
    await setup.query("INSERT INTO llm_pricing (provider, model, input_cost_per_1k, output_cost_per_1k) VALUES ('p-obs5', 'priced', 1, 1)");
    await recorder.record({ tenantId: tenantC, provider: "p-obs5", model: "priced", host: "h", callSite: "observations_grouping", usage: { inputTokens: 1000, outputTokens: 0 }, latencyMs: 1, status: "success" }); // 1 USD > 0.001 USD limit
    const calls = modelCalls.length;
    const out = await run(tenantC);
    expect(out).toMatchObject({ outcome: "budget_stopped", stopReason: "period_limit", written: 0, notesProcessed: 2 });
    expect(modelCalls.length).toBe(calls);
    expect(await beliefs(tenantC)).toEqual([]);
    expect(await costing.get(tenantC)).toMatchObject({ lastStopReason: "period_limit", lastRunNotesProcessed: 2 });
  }, 60_000);
});
