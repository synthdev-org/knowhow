// Closes a gap an independent audit of the webhook connector delivery found:
// spec-webhook-connector.md's Testing plan, Acceptance scenario 6 — "Given
// the inbox drain loop crashes after committing an inbox row but before
// indexing succeeds, when the process restarts, then the row is redelivered
// exactly as the kernel's existing retry/backoff already guarantees, and
// IndexDocument's idempotent upsert makes the redelivery harmless" — had no
// test exercising the COMBINED flow: push-inbox.integration.test.ts proves
// claim/reschedule/delete CRUD in isolation, deliver-push-events.test.ts
// proves retry/backoff against a FAKED indexDocument, and indexing's own
// postgres-adapters.integration.test.ts proves idempotent upsert unrelated to
// the inbox. This file wires connectors/runtime's real PgPushInboxStore +
// DeliverPushEvents against indexing's real PgDocumentStore, connecting all
// three.
//
// Deliberately NOT a fourth E2E (rule-testing rule 8's "E2E tests are
// fewest", and the spec's own Testing plan: "A second E2E ... would
// duplicate unit/integration coverage — pyramid violation; don't"). This
// scenario only needs the real inbox + the real document-persistence upsert
// SQL — chunking/enrichment/embedding are unrelated to "is redelivery
// harmless," so this stays an INTEGRATION test (real Postgres, real
// PgDocumentStore, rule-testing rule 7) via a minimal DocumentIngest that
// skips the LLM/embedding pipeline the M6 E2E already pays for.
//
// Lives under apps/server/ (not inside connectors/runtime/ or indexing/'s own
// package) because wiring both real modules together needs an edge neither
// package's own test suite has in tools/module-graph.json — same placement
// rationale m6-webhook-ingestion-retrieval.e2e.test.ts's header comment
// documents for itself.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DeliverPushEvents,
  PgPushInboxStore,
  SYSTEM_RANDOM_SOURCE,
  type SyncEvent,
  type TenantPoolMap,
} from "@knowhow/connectors-runtime";
import {
  PgDocumentStore,
  type ContextDefaults,
  type DocumentIngest,
  type DocumentRef,
  type IndexDocumentInput,
  type IndexDocumentResult,
} from "@knowhow/indexing";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";

import { runMigrations } from "../bootstrap/migrate.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

/**
 * Bypasses chunking/enrichment/embedding entirely (unrelated to this
 * scenario — the M6 E2E already pays for the real LLM/embedding pipeline
 * once, for the one test that needs it) while still exercising the REAL
 * `PgDocumentStore.writeDocument` upsert-on-`(tenant_id, source, source_id)`
 * SQL — the actual mechanism "idempotent upsert makes redelivery harmless"
 * depends on. Every `indexDocument` call writes one trivial chunk with a
 * fixed zero-vector embedding.
 */
class MinimalDocumentIngest implements DocumentIngest {
  callCount = 0;

  constructor(private readonly documentStore: PgDocumentStore) {}

  async indexDocument(input: IndexDocumentInput): Promise<IndexDocumentResult> {
    this.callCount += 1;
    return this.documentStore.writeDocument(input.tenantId, {
      source: input.source,
      sourceID: input.sourceID,
      sourceUrl: input.sourceUrl,
      title: input.title,
      content: input.content,
      metadata: { format: input.format },
      chunks: [
        {
          id: randomUUID(),
          content: input.content,
          chunkIndex: 0,
          tokenCount: input.content.split(/\s+/).length,
          metadata: {},
          embedding: new Array(384).fill(0),
          embeddingModel: "crash-redelivery-test-stub",
          propositions: [],
          factContext: {
            scopes: input.contextDefaults.scopes,
            scopeSource: "inherited",
            assertedAt: input.assertedAt,
            trustTier: input.contextDefaults.trustTier,
            sensitivity: input.contextDefaults.sensitivity,
            epistemicStatus: "stated",
            components: [],
          },
        },
      ],
    });
  }

  async deleteDocument(): Promise<void> {
    throw new Error("MinimalDocumentIngest.deleteDocument: not used by this scenario");
  }

  async listDocumentRefs(): Promise<DocumentRef[]> {
    return [];
  }

  async reindexDocument(): Promise<IndexDocumentResult> {
    throw new Error("MinimalDocumentIngest.reindexDocument: not used by this scenario");
  }
}

describe("connector_push_inbox crash/redelivery — real Postgres, real indexing upsert (spec Testing plan scenario 6)", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new Client(PG_CONNECTION);
  let tenantA: string;

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    await dropModuleSchemas(setupClient);
    await runMigrations(setupClient);

    const provisionTenant = new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) });
    const provisioned = await provisionTenant.execute({
      key: `crash-redelivery-${randomUUID()}`,
      name: "Crash Redelivery Test Tenant",
    });
    tenantA = provisioned.tenant.id;
  });

  afterAll(async () => {
    // Same "database ends empty" restoration every integration/E2E suite in
    // this repo performs (support/schema-reset.ts's own doc comment).
    await dropModuleSchemas(setupClient);
    await setupClient.query(
      "DROP TABLE IF EXISTS container_indexing_policy, tenant_indexing_default, entity_documents, communities, links, entities, summaries, fact_conflicts, fact_supersessions, propositions, fact_context, embeddings, chunks, documents, enrichment_layer_config, code_resolution_cursor, cross_tenant_link_backup CASCADE;",
    );
    await setupClient.query("DROP TABLE IF EXISTS llm_usage_log, llm_pricing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await teardownStep("release schema-reset lock", () => releaseSchemaResetLock(setupClient));
    await setupClient.end();
    await pool.end();
  });

  it("a row redelivered after a simulated crash between delivery and row-deletion is harmless — indexDocument is called again, but exactly one document row survives", async () => {
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const pools: TenantPoolMap = { default: pool };
    const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
    const documentStore = new PgDocumentStore({ default: pool }, tenantResolver);
    const documentIngest = new MinimalDocumentIngest(documentStore);

    const containerRef = `crash-redelivery-container-${randomUUID()}`;
    const contextDefaults: ContextDefaults = { scopes: ["ops"], trustTier: 2, sensitivity: "internal" };
    const resolveContextDefaults = async (): Promise<ContextDefaults> => contextDefaults;

    const upsertEvent: SyncEvent = {
      type: "upsert",
      document: {
        sourceId: "crash-doc-1",
        sourceUrl: null,
        title: "Crash redelivery test document",
        content: "This document proves redelivery after a crash is harmless.",
        format: "plaintext",
        assertedAt: new Date().toISOString(),
        metadata: {},
      },
    };

    // A FIXED future clock, not SYSTEM_CLOCK (rule-testing rule 6 — no
    // reliance on real-clock comparisons in a test): claimDue's `asOf` gets
    // compared against Postgres's own `next_attempt_at DEFAULT now()`, and
    // relying on the test process's wall clock staying in lockstep with the
    // DB server's is exactly the non-deterministic-timing hazard that rule
    // exists to avoid — a small, real clock-skew window (observed directly:
    // this test passed reliably in isolation but failed intermittently when
    // run after 40+ other suites) is enough to make a freshly-inserted row
    // spuriously appear "not yet due". Comfortably after any real insert,
    // comfortably before PARKED_NEXT_ATTEMPT_AT's year-9999 sentinel.
    const fixedFutureClock = { now: () => new Date("2099-01-01T00:00:00.000Z") };

    const deliverPushEvents = new DeliverPushEvents({
      pushInboxStore,
      documentIngest,
      resolveContextDefaults,
      clock: fixedFutureClock,
      randomSource: SYSTEM_RANDOM_SOURCE,
      onInboxDrainTick: () => undefined,
      onRowParked: () => undefined,
    });

    // --- Attempt 1: a normal, uninterrupted delivery. A real document gets
    // indexed and the inbox row is deleted, exactly as the "happy path"
    // already works (proven elsewhere) — this is just the setup for the
    // interrupted case below. ---
    await pushInboxStore.enqueue({ tenantId: tenantA, source: "webhook", containerRef, event: upsertEvent });
    await deliverPushEvents.execute();
    expect(documentIngest.callCount).toBe(1);
    expect(await pushInboxStore.claimDue(tenantA, containerRef, new Date())).toHaveLength(0);

    // --- Simulated crash: "committed the inbox row, indexing succeeded,
    // but the process died before the row's own DELETE committed." From the
    // drain loop's perspective this is indistinguishable from a
    // still-present, not-yet-claimed row for the same sourceID — which is
    // exactly what re-enqueuing the identical event reproduces: the next
    // drain tick sees a due row and calls indexDocument AGAIN for a
    // sourceID that is already indexed. ---
    await pushInboxStore.enqueue({ tenantId: tenantA, source: "webhook", containerRef, event: upsertEvent });

    // --- "Process restarts": a fresh DeliverPushEvents tick redelivers. ---
    await deliverPushEvents.execute();
    expect(documentIngest.callCount).toBe(2); // the redelivery actually happened
    expect(await pushInboxStore.claimDue(tenantA, containerRef, new Date())).toHaveLength(0); // and completed cleanly — no error, nothing left pending

    // --- Idempotent upsert: exactly ONE document row exists for this
    // sourceID, not two — PgDocumentStore.writeDocument's real
    // upsert-on-(tenant_id, source, source_id) SQL is what makes the
    // redelivery harmless, per its own doc comment ("Idempotent: redelivery
    // is harmless"). `source_id` is the QUALIFIED id (`qualifySourceId`,
    // spec "Effective document identity": `{container_id}:{sourceId}`) —
    // the same qualification `DeliverPushEvents.deliverOne` applies before
    // ever calling `indexDocument`. ---
    const { rows } = await setupClient.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM documents WHERE tenant_id = $1 AND source = 'webhook' AND source_id = $2;",
      [tenantA, `${containerRef}:crash-doc-1`],
    );
    expect(rows[0]?.count).toBe("1");
  });
});
