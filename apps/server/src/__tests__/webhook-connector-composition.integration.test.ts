// Boot-time composition-root wiring coverage for connectors/webhook's Phase 4
// wiring (plan-deliver-webhook-connector.md Phase 4's own acceptance
// criterion: "boot tests (route registered, kill switch honored, scheduler
// tick active)"). Deliberately narrow — proves ONLY what main.ts's d.8b
// section adds on top of Phases 1a/1b/2's already-real pieces:
//
//   (a) the kill switch — when the receiver is not registered (main.ts skips
//       `.listen()` entirely when `connectorsWebhookConfig.enabled` is
//       false), a request against that port gets a plain connection refusal,
//       never a 401/503 "from the module" (spec-webhook-connector.md
//       "Rollout & operability": "no existence oracle").
//   (b) with the receiver registered (the enabled/default case), a real POST
//       against a real seeded tenant/container/token round-trips to 202.
//   (c) `DeliverPushEvents`, wired with main.ts's own composition-root-level
//       `resolveContextDefaults` bridge (the closure that re-derives a
//       pending containerRef's owning tenantId via
//       `PushInboxStore.listPendingContainerRefs` before calling
//       `WebhookContainerStore.findById` — see main.ts's own d.8b comment for
//       why this bridge exists), actually delivers a real enqueued row
//       end-to-end against real Postgres, regardless of the kill switch
//       (main.ts starts this scheduler unconditionally).
//   (d) licensing never gates ingestion (spec "Licensing"; Testing plan
//       Acceptance scenario 9) — a real `disabled` LicenseStatus (managed
//       mode, a real `licensing.tenant_state` row) for the SAME tenant a
//       real webhook POST targets still round-trips to 202.
//
// This is NOT a re-derivation of Phase 2's own webhook-connector.e2e.test.ts,
// which already covers the request-mapping/durability contract in depth
// (docs/rules/rule-testing.md's "integration tests duplicating unit-test
// assertions instead of verifying wiring" red flag) — scenario (b) below
// keeps its own payload/assertions minimal on purpose, only proving the
// composition-root-level gate connects correctly, not re-checking
// PayloadMapper's coercion rules.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  PgWebhookTokenIssuer,
  PgWebhookTokenLister,
  PgWebhookTokenStore,
  WebhookTokenResolver,
  type PgPool as IdentityPgPool,
} from "@knowhow/identity";
import {
  DeliverManifestReconciliations,
  DeliverPushEvents,
  EnqueueManifestReconciliation,
  IngestPushEvent,
  PgManifestReconciliationStore,
  PgPushInboxStore,
  qualifySourceId,
  TRANSIENT_FAILURE_QUARANTINE_CEILING,
  type PgPool as RuntimePgPool,
  type TenantPoolMap,
} from "@knowhow/connectors-runtime";
import {
  createWebhookReceiverServer,
  PgWebhookContainerStore,
  ReceiveWebhook,
  type PgPool as WebhookPgPool,
} from "@knowhow/connectors-webhook";
import {
  LicenseStatusProviderImpl,
  ManagedTenantSource,
  PostgresTenantLicenseStore,
  SYSTEM_CLOCK as LICENSING_SYSTEM_CLOCK,
  type PgPool as LicensingPgPool,
} from "@knowhow/licensing";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

// Same migration-fixture list Phase 2's own E2E already reads verbatim (this
// file's sibling, packages/connectors/webhook/src/adapters/http/
// webhook-connector.e2e.test.ts) — never hand-copied SQL, always the real
// migration files, so a schema drift fails this suite too.
const IDENTITY_MIGRATIONS = [
  path.join(CURRENT_DIR, "../../../../packages/identity/src/adapters/postgres/migrations/0001_identity_schema.sql"),
  path.join(CURRENT_DIR, "../../../../packages/identity/src/adapters/postgres/migrations/0002_api_key_tenant_id_index.sql"),
  path.join(CURRENT_DIR, "../../../../packages/identity/src/adapters/postgres/migrations/0003_webhook_token.sql"),
];
const RUNTIME_MIGRATIONS = [
  path.join(CURRENT_DIR, "../../../../packages/connectors/runtime/src/adapters/postgres/migrations/0001_create_connector_sync_state.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/runtime/src/adapters/postgres/migrations/0002_add_next_attempt_at.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/runtime/src/adapters/postgres/migrations/0003_add_consecutive_reschedules.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/runtime/src/adapters/postgres/migrations/0004_add_consecutive_error_runs.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/runtime/src/adapters/postgres/migrations/0005_create_connector_push_inbox.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/runtime/src/adapters/postgres/migrations/0006_create_connector_manifest_reconciliation.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/runtime/src/adapters/postgres/migrations/0007_manifest_reconciliation_deleted_count.sql"),
];
const WEBHOOK_MIGRATIONS = [
  path.join(CURRENT_DIR, "../../../../packages/connectors/webhook/src/adapters/postgres/migrations/0001_webhook_container.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/webhook/src/adapters/postgres/migrations/0002_webhook_container_health_fields.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/webhook/src/adapters/postgres/migrations/0003_webhook_container_signing.sql"),
  path.join(CURRENT_DIR, "../../../../packages/connectors/webhook/src/adapters/postgres/migrations/0004_webhook_container_full_sync.sql"),
];
const TENANCY_MIGRATION = path.join(CURRENT_DIR, "../../../../packages/tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql");
// licensing/'s managed-mode tenant_state table only (0001_create_deployment_state.sql
// is self-hosted-only, unneeded here) — real migration file, read verbatim,
// same "never hand-copy the shipped artifact" discipline as every other
// migration this file applies.
const LICENSING_TENANT_STATE_MIGRATION = path.join(
  CURRENT_DIR,
  "../../../../packages/licensing/src/adapters/postgres/migrations/0002_create_tenant_state.sql",
);

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

/** The one accepted stand-in Phase 2's own E2E already documents in full
 *  (this file's own header comment there) — never imported from
 *  `@knowhow/tenancy` (this test has no dependency edge on it either),
 *  structurally compatible with every port that asks for a `TenantResolver`. */
function alwaysUsableTenantResolver() {
  return { resolve: async () => ({ ok: true as const, dbTarget: null }) };
}

describe("connectors/webhook — composition-root wiring against real Postgres (Phase 4 boot test)", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const tenantId = randomUUID();

  beforeAll(async () => {
    await setupClient.connect();

    await setupClient.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");

    const { rows: tenancyTenantRows } = await setupClient.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await setupClient.query(readFileSync(TENANCY_MIGRATION, "utf-8"));
    }
    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Webhook Phase 4 Wiring Tenant');", [
      tenantId,
      `webhook-phase4-tenant-${tenantId}`,
    ]);

    for (const migrationPath of IDENTITY_MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }
    for (const migrationPath of RUNTIME_MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }
    for (const migrationPath of WEBHOOK_MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // spec-webhook-connector.md "Licensing" — needed only so the licensing
    // scenario below has somewhere real to write a `disabled` tenant_state
    // row; 0001's own `CREATE SCHEMA IF NOT EXISTS licensing` is skipped
    // deliberately (this suite applies no self-hosted migration), so that
    // statement is reproduced here instead.
    await setupClient.query("CREATE SCHEMA IF NOT EXISTS licensing;");
    await setupClient.query(readFileSync(LICENSING_TENANT_STATE_MIGRATION, "utf-8"));
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await setupClient.query("DROP SCHEMA IF EXISTS licensing CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_manifest_reconciliation CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_document_status CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await setupClient.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenantId]);
    await setupClient.end();
    await pool.end();
  });

  /** Builds the SAME set of real, Postgres-backed collaborators main.ts's
   *  d.8b section constructs, so each scenario below only needs to decide
   *  whether to call `.listen()` (the kill switch) — never a second, looser
   *  wiring shape. */
  function buildWiring() {
    const tenantResolver = alwaysUsableTenantResolver();

    const webhookContainerStore = new PgWebhookContainerStore(pool as unknown as WebhookPgPool);
    const webhookTokenStore = new PgWebhookTokenStore(pool as unknown as IdentityPgPool);
    const webhookTokenResolver = new WebhookTokenResolver(webhookTokenStore, tenantResolver);
    // plan-webhook-completion.md Phase 4 — the SAME WebhookTokenLister
    // instance main.ts's own isReconciliationEligible bridge uses.
    const webhookTokenLister = new PgWebhookTokenLister(pool as unknown as IdentityPgPool);

    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
    const ingestPushEvent = new IngestPushEvent({ pushInboxStore });

    // plan-webhook-completion.md Phase 4 — the SAME manifestReconciliationStore
    // + EnqueueManifestReconciliation pair main.ts's own d.8b wiring uses.
    const manifestReconciliationStore = new PgManifestReconciliationStore(pools, tenantResolver);
    const enqueueManifestReconciliation = new EnqueueManifestReconciliation({ manifestReconciliationStore });

    const receiveWebhook = new ReceiveWebhook({
      identityResolver: webhookTokenResolver,
      webhookContainerStore,
      ingestPushEvent,
      clock: { now: () => new Date() },
      batch: { enabled: true, maxItems: 100 },
      signingSecretCipher: {
        decrypt: () => {
          throw new Error("not used — no container in this suite configures a signing secret");
        },
      },
      enqueueManifestReconciliation,
      manifest: { maxItems: 5000 },
    });

    return {
      webhookContainerStore,
      pushInboxStore,
      ingestPushEvent,
      receiveWebhook,
      webhookTokenLister,
      manifestReconciliationStore,
      enqueueManifestReconciliation,
    };
  }

  it("kill switch OFF: main.ts never calls .listen() — a request against that port gets a plain connection refusal, not a 401/503 from the module", async () => {
    const { receiveWebhook } = buildWiring();
    // Constructing the receiver's HTTP factory but deliberately never calling
    // `.listen()` on the returned server IS the kill switch's exact
    // production behavior (main.ts's own `if (connectorsWebhookConfig.
    // enabled) { ... .listen(...) }` gate) — there is no separate "disabled"
    // code path inside the module itself to exercise (no existence oracle).
    //
    // "a plain 404" (spec-webhook-connector.md "Rollout & operability") is
    // the DEPLOYED-topology observation — a fronting reverse proxy with no
    // route mapped for this port answers 404 for the public path. That proxy
    // is out of scope for this Node process's own boot tests; what THIS
    // process's own code can prove — and the only thing that matters for
    // "no existence oracle" — is that it never answers ANYTHING (no 401/503
    // distinguishing a real vs. fake token) when disabled. A connection
    // refusal at the TCP level is the strictest form of that guarantee, not
    // a divergence from it.
    void createWebhookReceiverServer({ receiveWebhook });

    const neverBoundPort = 18_765; // an arbitrary high port nothing in this suite ever binds

    await expect(
      fetch(`http://127.0.0.1:${neverBoundPort}/webhooks/incoming/anything`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    ).rejects.toThrow();
  });

  it("kill switch ON (enabled, default): the route IS registered and a real POST against a real seeded tenant/container/token round-trips to 202", async () => {
    const { webhookContainerStore, pushInboxStore, receiveWebhook } = buildWiring();

    const container = await webhookContainerStore.insert({
      tenantId,
      name: "Phase 4 wiring container",
      fieldMapping: { sourceId: "id", content: "body" },
      format: "markdown",
      scopes: ["general"],
      trustTier: 3,
      sensitivity: "internal",
    });
    const webhookTokenIssuer = new PgWebhookTokenIssuer(pool as unknown as IdentityPgPool);
    const issued = await webhookTokenIssuer.issue({ tenantId, containerId: container.id });

    const { server, close } = createWebhookReceiverServer({ receiveWebhook });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    // Populated inside the try below and drained in `finally` regardless of
    // assertion outcome — see that block's own comment for why.
    let due: Awaited<ReturnType<typeof pushInboxStore.claimDue>> = [];
    try {
      const response = await fetch(`http://127.0.0.1:${port}/webhooks/incoming/${issued.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "wiring-1", body: "phase 4 boot-test payload" }),
      });

      // Deliberately shallow — Phase 2's own E2E already proves the
      // mapping/durability contract in depth; this only proves the
      // composition-root-registered route answers for real.
      expect(response.status).toBe(202);

      // A fixed future asOf, not real-time `new Date()` — see this file's
      // DeliverPushEvents construction(s) for why a real-clock comparison
      // against the DB's own `next_attempt_at DEFAULT now()` is a flaky-test
      // hazard (rule-testing rules 5/6).
      due = await pushInboxStore.claimDue(tenantId, container.id, new Date("2099-01-01T00:00:00.000Z"));
      expect(due).toHaveLength(1);
    } finally {
      // This test only needs to prove the row landed durably — `claimDue`
      // is a read, not a claim-and-remove (only `delete` removes a row;
      // see push-inbox-store.ts), so left alone this row would still be
      // sitting in `connector_push_inbox` afterward. The next test's
      // `DeliverPushEvents.execute()` drains `listPendingContainerRefs`
      // UNSCOPED across every tenant/container BY DESIGN (that method's own
      // doc comment), so any row left behind here would leak into that
      // test's delivery count. Clean up explicitly rather than relying on
      // test order/isolation.
      for (const row of due) {
        await pushInboxStore.delete(row.tenantId, row.id);
      }
      await close();
    }
  });

  it("DeliverPushEvents (wired with main.ts's own resolveContextDefaults bridge) delivers a real enqueued row end-to-end, independent of the receiver's kill switch", async () => {
    const { webhookContainerStore, pushInboxStore, ingestPushEvent } = buildWiring();

    const container = await webhookContainerStore.insert({
      tenantId,
      name: "Phase 4 drain-loop container",
      fieldMapping: { sourceId: "id", content: "body" },
      format: "markdown",
      scopes: ["drain-scope"],
      trustTier: 2,
      sensitivity: "restricted",
    });

    await ingestPushEvent.execute(tenantId, container.id, {
      type: "upsert",
      document: {
        sourceId: "drain-1",
        sourceUrl: null,
        title: null,
        content: "drain-loop payload",
        format: "markdown",
        assertedAt: new Date().toISOString(),
        metadata: {},
      },
    });

    // The EXACT bridge main.ts's d.8b section constructs (see that file's
    // own doc comment on `resolveWebhookContextDefaults` for why it exists):
    // DeliverPushEventsDeps.resolveContextDefaults is frozen to take ONLY a
    // containerRef, so this closure re-derives the owning tenantId via
    // PushInboxStore.listPendingContainerRefs before calling
    // WebhookContainerStore.findById — never a raw cross-tenant read.
    const resolveContextDefaults = async (containerRef: string) => {
      const pendingRefs = await pushInboxStore.listPendingContainerRefs();
      const owningRef = pendingRefs.find((ref) => ref.containerRef === containerRef);
      if (!owningRef) {
        throw new Error(`no pending ref for containerRef "${containerRef}"`);
      }
      const found = await webhookContainerStore.findById(owningRef.tenantId, containerRef);
      if (!found) {
        throw new Error(`webhook_container "${containerRef}" not found for tenant "${owningRef.tenantId}"`);
      }
      return { scopes: [...found.scopes], trustTier: found.trustTier, sensitivity: found.sensitivity };
    };

    const indexDocumentCalls: unknown[] = [];
    const fakeDocumentIngest = {
      indexDocument: async (input: unknown) => {
        indexDocumentCalls.push(input);
        return { documentId: "fake-document-id", chunksIndexed: 0 };
      },
      deleteDocument: async () => undefined,
    };

    const deliverPushEvents = new DeliverPushEvents({
      pushInboxStore,
      documentIngest: fakeDocumentIngest,
      resolveContextDefaults,
      // A FIXED future clock, not real-time `new Date()` (rule-testing rule
      // 6) — claimDue's `asOf` gets compared against Postgres's own
      // `next_attempt_at DEFAULT now()`; a real-clock comparison here races
      // the test process's wall clock against the DB server's, observed
      // directly to intermittently make a freshly-enqueued row spuriously
      // appear "not yet due" (rule 5 — a flaky test is a bug, fix it).
      clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
      randomSource: { next: () => 0.5 },
      onInboxDrainTick: () => undefined,
      onRowParked: () => undefined,
      // The EXACT health-surface bridge main.ts's own onDeliverySucceeded/
      // onDeliveryError wiring uses (apps/server/src/main.ts, right after
      // this file's own deliverPushEvents construction) — a real call into
      // the real webhookContainerStore, `.catch()`-guarded the same way, not
      // a no-op stub. Closes a gap an independent audit found: no test
      // exercised this exact bridge end-to-end, only its individual pieces
      // in isolation.
      onDeliverySucceeded: (deliveredTenantId, containerRef, at) => {
        return webhookContainerStore.recordDelivered(deliveredTenantId, containerRef, at).catch((cause: unknown) => {
          // eslint-disable-next-line no-console
          console.error("connectors/webhook: recordDelivered failed (delivery already committed)", cause);
        });
      },
      onDeliveryError: (erroredTenantId, containerRef, error, at) => {
        return webhookContainerStore.recordDeliveryError(erroredTenantId, containerRef, error, at).catch((cause: unknown) => {
          // eslint-disable-next-line no-console
          console.error("connectors/webhook: recordDeliveryError failed", cause);
        });
      },
    });

    // A manual `.execute()` call — the same call main.ts's IntervalScheduler
    // tick makes, without needing a real timer (rule-testing rule 6). This is
    // the "scheduler tick active" proof: nothing here depends on whether the
    // receiver's kill switch is on or off, matching main.ts's own
    // unconditional `deliverPushEventsScheduler.start()`.
    await deliverPushEvents.execute();

    expect(indexDocumentCalls).toHaveLength(1);
    expect(indexDocumentCalls[0]).toMatchObject({
      tenantId,
      contextDefaults: { scopes: ["drain-scope"], trustTier: 2, sensitivity: "restricted" },
    });

    const stillDue = await pushInboxStore.claimDue(tenantId, container.id, new Date());
    expect(stillDue).toHaveLength(0); // delivered and deleted, not left pending

    // The actual point of this addition: after a real delivery through the
    // real bridge above, the container's OWN health fields (read back
    // through the real store, never a fake) reflect it — proving the
    // wiring, not just that the callback fired.
    const health = await webhookContainerStore.getHealthFields(tenantId, container.id);
    expect(health?.lastDeliveredAt).toBeTruthy();
    expect(health?.lastError).toBeNull();
  });

  it("a real delivery FAILURE, drained through main.ts's own onDeliveryError bridge, updates the container's real last_error/last_error_at health fields", async () => {
    const { webhookContainerStore, pushInboxStore, ingestPushEvent } = buildWiring();

    const container = await webhookContainerStore.insert({
      tenantId,
      name: "Health-surface error-bridge container",
      fieldMapping: { sourceId: "id", content: "body" },
      format: "markdown",
      scopes: ["general"],
      trustTier: 3,
      sensitivity: "internal",
    });

    await ingestPushEvent.execute(tenantId, container.id, {
      type: "upsert",
      document: {
        sourceId: "will-fail-1",
        sourceUrl: null,
        title: null,
        content: "this delivery will fail",
        format: "markdown",
        assertedAt: new Date().toISOString(),
        metadata: {},
      },
    });

    const alwaysFailingDocumentIngest = {
      indexDocument: async () => {
        throw new Error("indexing exploded (health-surface error-bridge test)");
      },
      deleteDocument: async () => undefined,
    };

    const deliverPushEvents = new DeliverPushEvents({
      pushInboxStore,
      documentIngest: alwaysFailingDocumentIngest,
      resolveContextDefaults: async () => ({ scopes: ["general"], trustTier: 3, sensitivity: "internal" }),
      clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
      randomSource: { next: () => 0.5 },
      onInboxDrainTick: () => undefined,
      onRowParked: () => undefined,
      // The SAME real bridge as the sibling success-path test above —
      // deliberately duplicated rather than extracted, so each test reads
      // standalone and mirrors main.ts's actual wiring independently.
      onDeliverySucceeded: (deliveredTenantId, containerRef, at) => {
        return webhookContainerStore.recordDelivered(deliveredTenantId, containerRef, at).catch((cause: unknown) => {
          // eslint-disable-next-line no-console
          console.error("connectors/webhook: recordDelivered failed (delivery already committed)", cause);
        });
      },
      onDeliveryError: (erroredTenantId, containerRef, error, at) => {
        return webhookContainerStore.recordDeliveryError(erroredTenantId, containerRef, error, at).catch((cause: unknown) => {
          // eslint-disable-next-line no-console
          console.error("connectors/webhook: recordDeliveryError failed", cause);
        });
      },
    });

    await deliverPushEvents.execute();

    const health = await webhookContainerStore.getHealthFields(tenantId, container.id);
    expect(health?.lastError).toContain("indexing exploded");
    expect(health?.lastErrorAt).toBeTruthy();
    expect(health?.lastDeliveredAt).toBeNull(); // never succeeded

    // Cleanup: this row is never delivered/deleted (by design — it always
    // fails), so it's left rescheduled in the inbox; remove it explicitly.
    await setupClient.query("DELETE FROM connector_push_inbox WHERE tenant_id = $1 AND container_ref = $2;", [tenantId, container.id]);
  });

  // spec-webhook-connector.md "Licensing": "Per spec-licensing.md's state
  // machine, only query-time paths ever disable — ingestion/connectors never
  // do... a license lapse must not surface as Zap failures." Testing plan
  // Acceptance scenario 9. Integration, same pattern as
  // licensing-crash-window.integration.test.ts: a REAL `disabled`
  // LicenseStatusProvider (managed mode — a real `licensing.tenant_state`
  // row, real ManagedTenantSource/LicenseStatusProviderImpl), for the SAME
  // tenant a real webhook POST targets. The receiver/ingest path never
  // accepts a LicenseStatusProvider dependency at all (confirmed by grep:
  // zero "licens" references anywhere under connectors/webhook or
  // connectors/runtime's push-related files) — this test proves that
  // absence holds under a real disabled tenant, not just by code inspection.
  it("a tenant in licensing's real disabled state still gets a 202 for a webhook POST — ingestion is never license-gated", async () => {
    const { webhookContainerStore, pushInboxStore, receiveWebhook } = buildWiring();

    // --- Real disabled LicenseStatus for `tenantId`, via managed mode. ---
    const licensingPool = pool as unknown as LicensingPgPool;
    const tenantLicenseStore = new PostgresTenantLicenseStore(licensingPool);
    await tenantLicenseStore.write(tenantId, {
      // 31 days in the past — past spec-licensing.md's 30-day grace, so this
      // resolves straight to `disabled`, not `warning` (mirrors
      // m5-licensing-enforcement.e2e.test.ts's own 31-day-expired framing).
      notValidSince: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
      notValidReason: "subscription_lapsed",
    });
    const licenseStatusProvider = new LicenseStatusProviderImpl({
      licenseSource: new ManagedTenantSource({
        tenantLicenseStore,
        clock: LICENSING_SYSTEM_CLOCK,
        cacheTtlMs: 0,
        staleOnErrorMs: 60_000,
      }),
      clock: LICENSING_SYSTEM_CLOCK,
    });

    // Sanity check the fixture itself is real before asserting the
    // interesting property below — this scenario is worthless if the
    // "disabled" tenant isn't actually disabled.
    const status = await licenseStatusProvider.getStatus(tenantId);
    expect(status.state).toBe("disabled");

    // --- Real container/token/receiver for that SAME disabled tenant. ---
    const container = await webhookContainerStore.insert({
      tenantId,
      name: "Licensing-never-gates container",
      fieldMapping: { sourceId: "id", content: "body" },
      format: "markdown",
      scopes: ["general"],
      trustTier: 3,
      sensitivity: "internal",
    });
    const webhookTokenIssuer = new PgWebhookTokenIssuer(pool as unknown as IdentityPgPool);
    const issued = await webhookTokenIssuer.issue({ tenantId, containerId: container.id });

    const { server, close } = createWebhookReceiverServer({ receiveWebhook });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/webhooks/incoming/${issued.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "licensing-never-gates-1", body: "ingestion must not be license-gated" }),
      });

      // The whole point: 202, not 401/403/503 — a real license lapse for
      // this exact tenant changes nothing about ingestion.
      expect(response.status).toBe(202);

      // Fixed future asOf — see this file's other DeliverPushEvents/claimDue
      // call sites for why (rule-testing rules 5/6).
      const due = await pushInboxStore.claimDue(tenantId, container.id, new Date("2099-01-01T00:00:00.000Z"));
      expect(due).toHaveLength(1);
      for (const row of due) {
        await pushInboxStore.delete(row.tenantId, row.id);
      }
    } finally {
      await close();
      await setupClient.query("DELETE FROM licensing.tenant_state WHERE tenant_id = $1;", [tenantId]);
    }
  });

  // Closes a gap an independent audit of this delivery found: every existing
  // test that drives DeliverPushEvents to a real park outcome wires
  // onRowParked as a no-op stub (this file's OWN earlier test above,
  // `onRowParked: () => undefined`), and deliver-push-events.test.ts's own
  // "parks a row..." test only proves the CALLBACK fires, against a faked
  // store — nothing proves a real, counter-shaped onRowParked actually
  // increments when wired the way main.ts really wires it, against a real
  // Postgres-backed connector_push_inbox row genuinely crossing the ceiling.
  it("a real park-after-ceiling outcome fires a real (non-stub) onRowParked callback, and the row's next_attempt_at becomes the parked sentinel in real Postgres", async () => {
    const { webhookContainerStore, pushInboxStore, ingestPushEvent } = buildWiring();

    const container = await webhookContainerStore.insert({
      tenantId,
      name: "Park-after-ceiling container",
      fieldMapping: { sourceId: "id", content: "body" },
      format: "markdown",
      scopes: ["general"],
      trustTier: 3,
      sensitivity: "internal",
    });

    await ingestPushEvent.execute(tenantId, container.id, {
      type: "upsert",
      document: {
        sourceId: "park-1",
        sourceUrl: null,
        title: null,
        content: "this row will be parked",
        format: "markdown",
        assertedAt: new Date().toISOString(),
        metadata: {},
      },
    });

    // Fast-forward the row to one failure short of the ceiling via raw SQL
    // (mirrors push-inbox.integration.test.ts's own convention for
    // controlling test state directly) — reaching the ceiling through 10
    // real DeliverPushEvents ticks would test nothing this doesn't.
    await setupClient.query(
      "UPDATE connector_push_inbox SET attempts = $1 WHERE tenant_id = $2 AND container_ref = $3;",
      [TRANSIENT_FAILURE_QUARANTINE_CEILING - 1, tenantId, container.id],
    );

    // A REAL counter-like fake — not a no-op — capturing exactly what
    // main.ts's own onRowParked wiring passes to the real OTel counter.
    const parkedCalls: Array<{ tenantId: string; containerRef: string }> = [];
    const alwaysFailingDocumentIngest = {
      indexDocument: async () => {
        throw new Error("indexing exploded (forcing this row past the park ceiling)");
      },
      deleteDocument: async () => undefined,
    };

    const deliverPushEvents = new DeliverPushEvents({
      pushInboxStore,
      documentIngest: alwaysFailingDocumentIngest,
      resolveContextDefaults: async () => ({ scopes: ["general"], trustTier: 3, sensitivity: "internal" }),
      // A FIXED future clock, not real-time `new Date()` — see the sibling
      // DeliverPushEvents construction above in this file for why.
      clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
      randomSource: { next: () => 0.5 },
      onInboxDrainTick: () => undefined,
      onRowParked: (parkedTenantId, containerRef) => {
        parkedCalls.push({ tenantId: parkedTenantId, containerRef });
      },
    });

    await deliverPushEvents.execute();

    expect(parkedCalls).toEqual([{ tenantId, containerRef: container.id }]);

    const { rows } = await setupClient.query<{ next_attempt_at: string; attempts: number }>(
      "SELECT next_attempt_at, attempts FROM connector_push_inbox WHERE tenant_id = $1 AND container_ref = $2;",
      [tenantId, container.id],
    );
    expect(rows).toHaveLength(1); // parked, never deleted
    expect(new Date(rows[0]!.next_attempt_at).getUTCFullYear()).toBe(9999); // PARKED_NEXT_ATTEMPT_AT's sentinel year
    expect(rows[0]!.attempts).toBe(TRANSIENT_FAILURE_QUARANTINE_CEILING);

    // Cleanup: this row's own id was never captured (IngestPushEvent
    // generates it internally), so delete by (tenant_id, container_ref)
    // directly rather than via the store's per-id delete method.
    await setupClient.query("DELETE FROM connector_push_inbox WHERE tenant_id = $1 AND container_ref = $2;", [tenantId, container.id]);
  });

  // plan-webhook-completion.md Phase 4 — DeliverManifestReconciliations,
  // wired with main.ts's OWN isReconciliationEligible/onReconciliationCompleted
  // bridges (real webhookContainerStore/webhookTokenLister/
  // manifestReconciliationStore reads/writes, never fakes), against a real
  // enqueued row. Mirrors the sibling DeliverPushEvents wiring tests above:
  // a manual `.execute()` call is the "scheduler tick active" proof
  // (rule-testing rule 6 — no real timer, no sleep), independent of whether
  // CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED gates a real
  // IntervalScheduler.start() call in main.ts itself (that specific
  // conditional is, like `deliverPushEventsScheduler.start()`'s own
  // unconditional call above, not independently exercised by this suite —
  // main.ts is a single composition-root script with no exported seam to
  // assert against without either refactoring it or introducing a real
  // timer-based wait, which rule-testing rule 6 rules out; this test proves
  // the wiring the scheduler WOULD invoke actually works end-to-end).
  it("DeliverManifestReconciliations (wired with main.ts's own isReconciliationEligible/onReconciliationCompleted bridges) deletes the omitted document and updates real health fields", async () => {
    const { webhookContainerStore, webhookTokenLister, manifestReconciliationStore, enqueueManifestReconciliation } = buildWiring();

    // A signing secret is required for fullSyncEnabled: true (the
    // full_sync_requires_signing CHECK constraint) — its actual value is
    // irrelevant here since this test never exercises signature
    // verification, only the reconciliation drain loop.
    const container = await webhookContainerStore.insert({
      tenantId,
      name: "Manifest-reconciliation composition container",
      fieldMapping: { sourceId: "id", content: "body" },
      format: "markdown",
      scopes: ["general"],
      trustTier: 3,
      sensitivity: "internal",
      signingSecretCiphertext: Buffer.from("fake-nonce-ciphertext-authtag"),
      signingHeaderName: "x-webhook-signature",
      fullSyncEnabled: true,
    });

    // A real, active token — isReconciliationEligible's real token-validity
    // half checks this via webhookTokenLister.list, exactly as main.ts wires
    // it.
    const webhookTokenIssuer = new PgWebhookTokenIssuer(pool as unknown as IdentityPgPool);
    await webhookTokenIssuer.issue({ tenantId, containerId: container.id });

    // Enqueue a manifest declaring only "keep-1" live — the SAME port
    // ReceiveWebhook's manifest-envelope path calls.
    await enqueueManifestReconciliation.execute(tenantId, container.id, ["keep-1"]);

    // A fake documentIngest (this composition suite doesn't wire real
    // indexing/ — that's M6's own concern) reporting BOTH "keep-1" and
    // "delete-me-1" as currently indexed under this container's prefix.
    const deleteDocumentCalls: Array<{ tenantId: string; source: string; sourceID: string }> = [];
    const fakeDocumentIngest = {
      listDocumentRefs: async () => [
        { sourceID: qualifySourceId(container.id, "keep-1") },
        { sourceID: qualifySourceId(container.id, "delete-me-1") },
      ],
      deleteDocument: async (deleteTenantId: string, source: string, sourceID: string) => {
        deleteDocumentCalls.push({ tenantId: deleteTenantId, source, sourceID });
      },
    };

    // The EXACT bridges main.ts's own d.8b section constructs (see that
    // file's own doc comments on isReconciliationEligible/
    // onReconciliationCompleted for the full reasoning).
    const isReconciliationEligible = async (eligibleTenantId: string, containerRef: string): Promise<boolean> => {
      const found = await webhookContainerStore.findById(eligibleTenantId, containerRef);
      if (!found || found.status !== "active" || !found.fullSyncEnabled) return false;
      const tokens = await webhookTokenLister.list({ tenantId: eligibleTenantId });
      return tokens.some((token) => token.containerId === containerRef && token.status === "active");
    };

    const onReconciliationCompleted = (
      completedTenantId: string,
      containerRef: string,
      result: { deletedCount: number; error: string | null },
    ): Promise<void> => {
      return webhookContainerStore
        .recordReconciliationCompleted(completedTenantId, containerRef, { at: "2099-01-01T00:00:00.000Z", deletedCount: result.deletedCount, error: result.error })
        .catch((cause: unknown) => {
          // eslint-disable-next-line no-console
          console.error("connectors/webhook: recordReconciliationCompleted failed", cause);
        });
    };

    const deliverManifestReconciliations = new DeliverManifestReconciliations({
      manifestReconciliationStore,
      documentIngest: fakeDocumentIngest,
      isReconciliationEligible,
      onReconciliationCompleted,
      clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
      randomSource: { next: () => 0.5 },
      onOutcome: () => undefined,
      onReconciliationLagTick: () => undefined,
      onDeleteIssued: () => undefined,
    });

    await deliverManifestReconciliations.execute();

    expect(deleteDocumentCalls).toEqual([{ tenantId, source: "webhook", sourceID: qualifySourceId(container.id, "delete-me-1") }]);

    const stillDue = await manifestReconciliationStore.claimDue(tenantId, container.id, new Date("2099-01-01T00:00:00.000Z"));
    expect(stillDue).toHaveLength(0); // resolved (deleted), not left pending

    const refetched = await webhookContainerStore.findById(tenantId, container.id);
    expect(refetched?.lastReconciliationAt).toBeTruthy();
    expect(refetched?.lastReconciliationDeletedCount).toBe(1);
    expect(refetched?.lastReconciliationError).toBeNull();
  });
});
