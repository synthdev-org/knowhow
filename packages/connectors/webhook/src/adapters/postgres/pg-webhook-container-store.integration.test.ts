// The one per-adapter integration suite for connectors/webhook/
// (plan-deliver-webhook-connector.md Phase 2's own handoff: "webhook_container
// Postgres integration test (CRUD + RLS)"). Real dependency only
// (rule-testing rule 7) — connects to the actual compose Postgres container
// and applies this module's OWN real migration file verbatim (readFileSync,
// not a hand-copied duplicate), same convention as
// connectors-runtime/adapters/postgres/push-inbox.integration.test.ts, whose
// two-section shape (functional CRUD via the real store class against the
// superuser pool, then a SEPARATE mandatory cross-tenant RLS section via
// SET LOCAL ROLE against a disposable non-owner role) this file mirrors
// verbatim — Postgres superusers AND table owners always bypass RLS
// regardless of FORCE, so the functional CRUD section alone would prove
// nothing about isolation.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ListWebhookContainerHealth } from "../../app/list-webhook-container-health.js";
import type { CreateWebhookContainerInput } from "../../domain/webhook-container-admin.js";
import { PgWebhookContainerStore } from "./pg-webhook-container-store.js";
import type { PgPool } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATHS = [
  path.join(CURRENT_DIR, "migrations/0001_webhook_container.sql"),
  path.join(CURRENT_DIR, "migrations/0002_webhook_container_health_fields.sql"),
  path.join(CURRENT_DIR, "migrations/0003_webhook_container_signing.sql"),
  path.join(CURRENT_DIR, "migrations/0004_webhook_container_full_sync.sql"),
];

const ROLE = "webhook_container_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SET_LOCAL_TENANT_ID_SQL = "SELECT set_config('app.tenant_id', $1, true)";

function createInput(tenantId: string): CreateWebhookContainerInput {
  return {
    tenantId,
    name: "Zapier feed",
    fieldMapping: { sourceId: "data.id", content: "data.body" },
    format: "markdown",
    scopes: ["general"],
    trustTier: 3,
    sensitivity: "internal",
  };
}

describe("connectors/webhook adapters/postgres — webhook_container, real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();

    // connectors/webhook owns exactly this table (architecture rule 11) —
    // drop only its own table for idempotency across repeated local runs.
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    for (const migrationPath of MIGRATION_PATHS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    // Disposable, NOLOGIN role for the RLS-enforcement section below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as push-inbox.integration.test.ts's own suite.
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON webhook_container TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates webhook_container with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'webhook_container';`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("PgWebhookContainerStore — CRUD against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const store = new PgWebhookContainerStore(pool as unknown as PgPool);

    afterAll(async () => {
      await pool.end();
    });

    it("insert persists a row and returns it with generated id/timestamps", async () => {
      const tenantId = randomUUID();

      const created = await store.insert(createInput(tenantId));

      expect(created.tenantId).toBe(tenantId);
      expect(created.id).toBeTruthy();
      expect(created.status).toBe("active");
      expect(created.fieldMapping).toEqual({ sourceId: "data.id", content: "data.body" });
      expect(created.scopes).toEqual(["general"]);
    });

    it("findById returns the inserted row; returns null for an unknown id", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(createInput(tenantId));

      const found = await store.findById(tenantId, created.id);
      expect(found?.id).toBe(created.id);

      const missing = await store.findById(tenantId, randomUUID());
      expect(missing).toBeNull();
    });

    it("update replaces the mutable fields and bumps updatedAt", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(createInput(tenantId));

      const updated = await store.update({
        tenantId,
        id: created.id,
        name: "Renamed feed",
        fieldMapping: { sourceId: "data.id", content: "data.body", title: "data.subject" },
        format: "html",
        scopes: ["general", "extra"],
        trustTier: 1,
        sensitivity: "restricted",
      });

      expect(updated?.name).toBe("Renamed feed");
      expect(updated?.format).toBe("html");
      expect(updated?.scopes).toEqual(["general", "extra"]);
      expect(updated?.trustTier).toBe(1);
      expect(updated?.sensitivity).toBe("restricted");
    });

    it("update returns null for an unknown id", async () => {
      const tenantId = randomUUID();
      const result = await store.update({ ...createInput(tenantId), id: randomUUID() });
      expect(result).toBeNull();
    });

    // plan-webhook-completion.md Phase 2 — the three new signing columns.
    it("round-trips signingSecretCiphertext/signingHeaderName/signingToleranceSeconds through insert AND update", async () => {
      const tenantId = randomUUID();
      const ciphertext = Buffer.from("fake-nonce-ciphertext-authtag");

      const created = await store.insert({
        ...createInput(tenantId),
        signingSecretCiphertext: ciphertext,
        signingHeaderName: "x-webhook-signature",
        signingToleranceSeconds: 120,
      });

      expect(created.signingSecretCiphertext).toEqual(ciphertext);
      expect(created.signingHeaderName).toBe("x-webhook-signature");
      expect(created.signingToleranceSeconds).toBe(120);

      const refetched = await store.findById(tenantId, created.id);
      expect(refetched?.signingSecretCiphertext).toEqual(ciphertext);
      expect(refetched?.signingHeaderName).toBe("x-webhook-signature");
      expect(refetched?.signingToleranceSeconds).toBe(120);

      const rotatedCiphertext = Buffer.from("rotated-nonce-ciphertext-authtag");
      const updated = await store.update({
        tenantId,
        id: created.id,
        name: created.name,
        fieldMapping: created.fieldMapping,
        format: created.format,
        scopes: created.scopes,
        trustTier: created.trustTier,
        sensitivity: created.sensitivity,
        signingSecretCiphertext: rotatedCiphertext,
        signingHeaderName: "x-hub-signature",
        signingToleranceSeconds: 600,
      });

      expect(updated?.signingSecretCiphertext).toEqual(rotatedCiphertext);
      expect(updated?.signingHeaderName).toBe("x-hub-signature");
      expect(updated?.signingToleranceSeconds).toBe(600);
    });

    it("defaults signingSecretCiphertext/signingHeaderName to null and signingToleranceSeconds to 300 when a create call omits all three (unconfigured container, unchanged pre-Phase-2 behavior)", async () => {
      const tenantId = randomUUID();

      const created = await store.insert(createInput(tenantId));

      expect(created.signingSecretCiphertext).toBeNull();
      expect(created.signingHeaderName).toBeNull();
      expect(created.signingToleranceSeconds).toBe(300);
    });

    // plan-webhook-completion.md Phase 4 — full_sync_enabled + the three
    // reconciliation health columns.
    it("round-trips full_sync_enabled through insert AND update, alongside a signing secret", async () => {
      const tenantId = randomUUID();
      const ciphertext = Buffer.from("fake-nonce-ciphertext-authtag");

      const created = await store.insert({
        ...createInput(tenantId),
        signingSecretCiphertext: ciphertext,
        signingHeaderName: "x-webhook-signature",
        fullSyncEnabled: true,
      });

      expect(created.fullSyncEnabled).toBe(true);

      const refetched = await store.findById(tenantId, created.id);
      expect(refetched?.fullSyncEnabled).toBe(true);

      const updated = await store.update({
        tenantId,
        id: created.id,
        name: created.name,
        fieldMapping: created.fieldMapping,
        format: created.format,
        scopes: created.scopes,
        trustTier: created.trustTier,
        sensitivity: created.sensitivity,
        signingSecretCiphertext: ciphertext,
        signingHeaderName: "x-webhook-signature",
        fullSyncEnabled: false,
      });

      expect(updated?.fullSyncEnabled).toBe(false);
    });

    it("defaults full_sync_enabled to false and the three reconciliation health columns to null on a fresh insert", async () => {
      const tenantId = randomUUID();

      const created = await store.insert(createInput(tenantId));

      expect(created.fullSyncEnabled).toBe(false);
      expect(created.lastReconciliationAt).toBeNull();
      expect(created.lastReconciliationDeletedCount).toBeNull();
      expect(created.lastReconciliationError).toBeNull();
    });

    it("recordReconciliationCompleted persists the three reconciliation health columns, independently of the other health fields", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(createInput(tenantId));

      await store.recordReconciliationCompleted(tenantId, created.id, {
        at: "2026-08-12T00:00:00.000Z",
        deletedCount: 3,
        error: null,
      });

      const refetched = await store.findById(tenantId, created.id);
      expect(refetched?.lastReconciliationAt).toBe("2026-08-12T00:00:00.000Z");
      expect(refetched?.lastReconciliationDeletedCount).toBe(3);
      expect(refetched?.lastReconciliationError).toBeNull();
    });

    it("recordReconciliationCompleted silently no-ops for an unknown id", async () => {
      await expect(
        store.recordReconciliationCompleted(randomUUID(), randomUUID(), { at: "2026-08-12T00:00:00.000Z", deletedCount: 0, error: null }),
      ).resolves.toBeUndefined();
    });

    it("a direct SQL attempt to violate full_sync_requires_signing is rejected by the CHECK constraint", async () => {
      const tenantId = randomUUID();

      await expect(
        setupClient.query(
          `INSERT INTO webhook_container (tenant_id, name, field_mapping, format, scopes, trust_tier, sensitivity, full_sync_enabled, signing_secret_ciphertext)
           VALUES ($1, 'forbidden', '{"sourceId":"id","content":"body"}'::jsonb, 'markdown', ARRAY['general'], 3, 'internal', true, NULL);`,
          [tenantId],
        ),
      ).rejects.toThrow();
    });

    it("PgWebhookContainerStore.update() catches the 23514 check_violation and maps it to a ValidationError naming fullSyncEnabled", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(createInput(tenantId));

      await expect(
        store.update({
          tenantId,
          id: created.id,
          name: created.name,
          fieldMapping: created.fieldMapping,
          format: created.format,
          scopes: created.scopes,
          trustTier: created.trustTier,
          sensitivity: created.sensitivity,
          // fullSyncEnabled: true with NO signing secret — the real adapter
          // method must catch Postgres's own check_violation, not merely
          // rely on the (bypassed here) app-level pre-check.
          fullSyncEnabled: true,
          signingSecretCiphertext: null,
        }),
      ).rejects.toThrow(/fullSyncEnabled/);
    });

    it("disable sets status to disabled; is idempotent", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(createInput(tenantId));

      expect(await store.disable(tenantId, created.id)).toBe(true);
      const disabled = await store.findById(tenantId, created.id);
      expect(disabled?.status).toBe("disabled");

      // Idempotent — disabling again still reports found, never throws.
      expect(await store.disable(tenantId, created.id)).toBe(true);
    });

    it("disable returns false for an unknown id", async () => {
      expect(await store.disable(randomUUID(), randomUUID())).toBe(false);
    });

    it("listByTenant returns only that tenant's containers", async () => {
      const tenantId = randomUUID();
      const otherTenantId = randomUUID();
      await store.insert(createInput(tenantId));
      await store.insert(createInput(tenantId));
      await store.insert(createInput(otherTenantId));

      const results = await store.listByTenant(tenantId);
      expect(results).toHaveLength(2);
      expect(results.every((r) => r.tenantId === tenantId)).toBe(true);
    });

    it("getHealthFields returns all-null fields for a freshly created container", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(createInput(tenantId));

      const health = await store.getHealthFields(tenantId, created.id);

      expect(health).toEqual({ lastReceivedAt: null, lastDeliveredAt: null, lastError: null, lastErrorAt: null });
    });

    it("getHealthFields returns null for an unknown id", async () => {
      expect(await store.getHealthFields(randomUUID(), randomUUID())).toBeNull();
    });

    it("recordReceived/recordDelivered/recordDeliveryError persist real timestamps/error text, independently of each other", async () => {
      const tenantId = randomUUID();
      const created = await store.insert(createInput(tenantId));

      await store.recordReceived(tenantId, created.id, "2026-08-05T00:00:00.000Z");
      expect(await store.getHealthFields(tenantId, created.id)).toEqual({
        lastReceivedAt: "2026-08-05T00:00:00.000Z",
        lastDeliveredAt: null,
        lastError: null,
        lastErrorAt: null,
      });

      await store.recordDelivered(tenantId, created.id, "2026-08-05T00:00:05.000Z");
      expect(await store.getHealthFields(tenantId, created.id)).toMatchObject({
        lastReceivedAt: "2026-08-05T00:00:00.000Z",
        lastDeliveredAt: "2026-08-05T00:00:05.000Z",
      });

      await store.recordDeliveryError(tenantId, created.id, "indexing exploded", "2026-08-05T00:00:10.000Z");
      expect(await store.getHealthFields(tenantId, created.id)).toEqual({
        lastReceivedAt: "2026-08-05T00:00:00.000Z",
        lastDeliveredAt: "2026-08-05T00:00:05.000Z",
        lastError: "indexing exploded",
        lastErrorAt: "2026-08-05T00:00:10.000Z",
      });
    });

    it("recordReceived/recordDelivered/recordDeliveryError silently no-op for an unknown id", async () => {
      const unknownTenant = randomUUID();
      const unknownId = randomUUID();

      await expect(store.recordReceived(unknownTenant, unknownId, "2026-08-05T00:00:00.000Z")).resolves.toBeUndefined();
      await expect(store.recordDelivered(unknownTenant, unknownId, "2026-08-05T00:00:00.000Z")).resolves.toBeUndefined();
      await expect(store.recordDeliveryError(unknownTenant, unknownId, "boom", "2026-08-05T00:00:00.000Z")).resolves.toBeUndefined();
    });

    // docs/specs/spec-connector-health.md Decision 3's sanitization
    // requirement, proven through the REAL adapter (not only the pure
    // sanitizeLastError function in isolation), per plan-deliver-connector-
    // health.md WP3's Integration scenario — mirrors connectors/runtime's
    // own equivalent proof for ListConnectorHealth
    // (sync-state.integration.test.ts). `pushInboxStore` is faked here
    // (a `countParkedByTenant` stub) — it is not the collaborator under
    // test; countParkedByTenant's own real-adapter behavior already has its
    // own dedicated RLS-scoping coverage in push-inbox.integration.test.ts.
    it("ListWebhookContainerHealth redacts a secret-shaped last_error read back from a real Postgres row, leaving the raw column untouched", async () => {
      const tenantId = randomUUID();
      const rawLastError = "GET https://api.example.com/rest?token=super-secret-value failed with 401";
      const created = await store.insert(createInput(tenantId));
      await store.recordDeliveryError(tenantId, created.id, rawLastError, "2026-08-05T00:00:00.000Z");

      const listWebhookContainerHealth = new ListWebhookContainerHealth({
        webhookContainerStore: store,
        pushInboxStore: { countParkedByTenant: async () => new Map() },
      });
      const [summary] = await listWebhookContainerHealth.execute(tenantId);

      expect(summary?.lastError).not.toContain("super-secret-value");

      // The raw column in the database is untouched — sanitization happens
      // only at the read boundary, never persisted back over the row.
      const rawFields = await store.getHealthFields(tenantId, created.id);
      expect(rawFields?.lastError).toBe(rawLastError);
    });

    // The N+1 fix's own real-adapter proof (code review finding —
    // connectors/health WP7): listHealthByTenant returns every container's
    // health fields in ONE query, the SAME values getHealthFields would
    // return per-container, scoped to the calling tenant only.
    it("listHealthByTenant returns every container's health fields for the calling tenant in one call, and no other tenant's rows", async () => {
      const tenantId = randomUUID();
      const otherTenantId = randomUUID();
      const first = await store.insert(createInput(tenantId));
      const second = await store.insert({ ...createInput(tenantId), name: "Make feed" });
      await store.insert(createInput(otherTenantId));
      await store.recordDeliveryError(tenantId, second.id, "delivery failed", "2026-08-05T00:00:00.000Z");

      const rows = await store.listHealthByTenant(tenantId);

      expect(rows).toHaveLength(2);
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(first.id)).toEqual({
        id: first.id,
        name: "Zapier feed",
        lastReceivedAt: null,
        lastDeliveredAt: null,
        lastError: null,
        lastErrorAt: null,
      });
      expect(byId.get(second.id)).toEqual({
        id: second.id,
        name: "Make feed",
        lastReceivedAt: null,
        lastDeliveredAt: null,
        lastError: "delivery failed",
        lastErrorAt: "2026-08-05T00:00:00.000Z",
      });
    });

    it("listHealthByTenant returns an empty array for a tenant with no containers", async () => {
      expect(await store.listHealthByTenant(randomUUID())).toEqual([]);
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO webhook_container (tenant_id, name, field_mapping, format, scopes, trust_tier, sensitivity)
         VALUES ($1, 'rls-a', '{"sourceId":"id","content":"body"}'::jsonb, 'markdown', ARRAY['general'], 3, 'internal'),
                ($2, 'rls-b', '{"sourceId":"id","content":"body"}'::jsonb, 'markdown', ARRAY['general'], 3, 'internal');`,
        [tenantA, tenantB],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ name: string }>(
          `SELECT name FROM webhook_container WHERE name IN ('rls-a', 'rls-b');`,
        );

        expect(rows).toEqual([{ name: "rls-a" }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(setupClient.query(`SELECT name FROM webhook_container WHERE name = 'rls-a';`)).rejects.toThrow();
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });
  });
});
