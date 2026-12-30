// The one justified E2E for this module (rule 8 — E2E tests only exercise
// public entry points; spec-webhook-connector.md's Testing Plan scenario 1;
// plan-deliver-webhook-connector.md Phase 2's own handoff: "the module's own
// E2E ... authored here and exercised directly against this module's own
// adapters/http instance, bypassing composition-root wiring — since
// everything the test needs (WebhookTokenResolver, IngestPushEvent) is
// already real once 1a and 1b land, it does not need to wait for Phase 4").
//
// A real HTTP POST, over a real TCP socket, using a REAL token minted
// through Phase 1a's real `PgWebhookTokenIssuer` bound to a real
// `webhook_container` row (this module's own real `PgWebhookContainerStore`)
// -> asserts a real `202` AND that Phase 1b's real `IngestPushEvent`/
// `PgPushInboxStore` durably persisted the mapped event in
// `connector_push_inbox`. Deliberately stops there — no assertion about MCP
// search retrieval, which needs the full composition-root wiring (Phase 4,
// not yet built); Phase 4 re-runs this same scenario against the fully wired
// deployment rather than authoring a new test (spec's own "Implementation
// sequencing" table).
//
// Real dependencies throughout except ONE deliberate, accepted stand-in:
// `TenantResolver` (the one collaborator `WebhookTokenResolver`/
// `PgPushInboxStore` both need from `@knowhow/tenancy`, a package this
// module has no dependency edge on per tools/module-graph.json — passed as a
// plain, untyped, structurally-compatible object, never imported from
// `@knowhow/tenancy`). This mirrors connectors-runtime's OWN
// push-inbox.integration.test.ts, which fakes the exact same collaborator
// (`fakeTenantResolver`) even though THAT module does depend on tenancy/ —
// an established convention in this repo, not a deviation introduced here.
// The real tenant-usability gate this stand-in skips is Phase 1a's own
// concern, already covered by identity/'s own integration suite
// (identity-resolution.integration.test.ts) and unit suite
// (webhook-token-resolver.test.ts) — this E2E's job is proving THIS
// module's own boundary, not re-proving identity/'s.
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
  hashWebhookToken,
  PgWebhookTokenIssuer,
  PgWebhookTokenStore,
  WebhookTokenResolver,
  type PgPool as IdentityPgPool,
} from "@knowhow/identity";
import { IngestPushEvent, PgPushInboxStore, type TenantPoolMap } from "@knowhow/connectors-runtime";

import { ReceiveWebhook } from "../../app/receive-webhook.js";
import { PgWebhookContainerStore } from "../postgres/pg-webhook-container-store.js";
import type { PgPool as WebhookPgPool } from "../postgres/pg-pool.js";
import { createWebhookReceiverServer } from "./webhook-receiver.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

const IDENTITY_MIGRATIONS = [
  path.join(CURRENT_DIR, "../../../../../identity/src/adapters/postgres/migrations/0001_identity_schema.sql"),
  path.join(CURRENT_DIR, "../../../../../identity/src/adapters/postgres/migrations/0002_api_key_tenant_id_index.sql"),
  path.join(CURRENT_DIR, "../../../../../identity/src/adapters/postgres/migrations/0003_webhook_token.sql"),
];
const RUNTIME_MIGRATIONS = [
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0001_create_connector_sync_state.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0002_add_next_attempt_at.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0003_add_consecutive_reschedules.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0004_add_consecutive_error_runs.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0010_connector_sync_state_run_counts.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0005_create_connector_push_inbox.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0011_push_inbox_scopes.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0012_push_inbox_visibility.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0013_push_inbox_shared.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0014_push_inbox_expires_at.sql"),
  path.join(CURRENT_DIR, "../../../../runtime/src/adapters/postgres/migrations/0015_push_inbox_group_id.sql"),
];
const WEBHOOK_MIGRATIONS = [
  path.join(CURRENT_DIR, "../postgres/migrations/0001_webhook_container.sql"),
  path.join(CURRENT_DIR, "../postgres/migrations/0002_webhook_container_health_fields.sql"),
  path.join(CURRENT_DIR, "../postgres/migrations/0003_webhook_container_signing.sql"),
  path.join(CURRENT_DIR, "../postgres/migrations/0004_webhook_container_full_sync.sql"),
];
// tenancy/'s own real migration, read verbatim (never hand-copied — same
// discipline identity/'s own integration suite already applies) purely as a
// fixture FK target for identity.webhook_token — this module itself has no
// dependency edge on tenancy/ and this is a raw SQL file read, not a
// TypeScript import (no boundary-lint edge is created by it).
const TENANCY_MIGRATION = path.join(CURRENT_DIR, "../../../../../tenancy/src/adapters/postgres/migrations/0001_create_tenant.sql");

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

/** The one accepted stand-in this file's header comment explains — never
 *  imported from `@knowhow/tenancy` (no dependency edge), structurally
 *  compatible with both `WebhookTokenResolver`'s and `PgPushInboxStore`'s
 *  expected `TenantResolver` parameter. */
function alwaysUsableTenantResolver() {
  return { resolve: async () => ({ ok: true as const, dbTarget: null }) };
}

describe("connectors/webhook — real HTTP POST -> real token -> durable push-inbox row (E2E)", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);

  const tenantId = randomUUID();

  beforeAll(async () => {
    await setupClient.connect();

    // Each module owns exactly its own schema/table (architecture rule 11) —
    // drop only what this suite itself is responsible for seeding.
    await setupClient.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");

    const { rows: tenancyTenantRows } = await setupClient.query<{ exists: boolean }>(
      "SELECT to_regclass('tenancy.tenant') IS NOT NULL AS exists",
    );
    if (!tenancyTenantRows[0]?.exists) {
      await setupClient.query(readFileSync(TENANCY_MIGRATION, "utf-8"));
    }
    await setupClient.query("INSERT INTO tenancy.tenant (id, key, name) VALUES ($1, $2, 'Webhook E2E Tenant');", [
      tenantId,
      `webhook-e2e-tenant-${tenantId}`,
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
  });

  afterAll(async () => {
    await setupClient.query("DROP SCHEMA IF EXISTS identity CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_sync_state CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query("DROP TABLE IF EXISTS webhook_container CASCADE;");
    await setupClient.query("DELETE FROM tenancy.tenant WHERE id = $1;", [tenantId]);
    await setupClient.end();
    await pool.end();
  });

  it("durably accepts a real POST: 202, and the mapped event lands in connector_push_inbox via the real IngestPushEvent", async () => {
    const tenantResolver = alwaysUsableTenantResolver();

    // --- Real container (this module's own real store). ---
    const webhookContainerStore = new PgWebhookContainerStore(pool as unknown as WebhookPgPool);
    const container = await webhookContainerStore.insert({
      tenantId,
      name: "E2E Zapier feed",
      fieldMapping: { sourceId: "data.id", content: "data.body", title: "data.subject" },
      format: "markdown",
      scopes: ["general"],
      trustTier: 3,
      sensitivity: "internal",
    });

    // --- Real token, minted through Phase 1a's real WebhookTokenIssuer. ---
    const webhookTokenIssuer = new PgWebhookTokenIssuer(pool as unknown as IdentityPgPool);
    const issued = await webhookTokenIssuer.issue({ tenantId, containerId: container.id });

    // --- Real identity resolution (real store, real resolver class). ---
    const webhookTokenStore = new PgWebhookTokenStore(pool as unknown as IdentityPgPool);
    const identityResolver = new WebhookTokenResolver(webhookTokenStore, tenantResolver);

    // --- Real Phase 1b push-inbox (real store, real use case). ---
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
    const ingestPushEvent = new IngestPushEvent({ pushInboxStore });

    // --- This module's own real use case + real HTTP receiver. ---
    const receiveWebhook = new ReceiveWebhook({
      identityResolver,
      webhookContainerStore,
      ingestPushEvent,
      clock: { now: () => new Date() },
      batch: { enabled: true, maxItems: 100 },
      signingSecretCipher: {
        decrypt: () => {
          throw new Error("not used — no container in this suite configures a signing secret");
        },
      },
      enqueueManifestReconciliation: {
        execute: async () => {
          throw new Error("not used — no test in this suite POSTs a full_sync manifest");
        },
      },
      manifest: { maxItems: 5000 },
    });
    const { server, close } = createWebhookReceiverServer({ receiveWebhook });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/webhooks/incoming/${issued.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: { id: "42", body: "hello from a real POST", subject: "E2E event" } }),
      });

      expect(response.status).toBe(202);
      expect(await response.json()).toEqual({ status: "accepted" });

      // The durable-accept proof itself: the real IngestPushEvent really
      // wrote a row, via the real PgPushInboxStore, BEFORE the 202 above was
      // ever returned.
      //
      // A fixed future asOf, not real-time `new Date()` — comparing the
      // test process's own wall clock against Postgres's `next_attempt_at
      // DEFAULT now()` races two independently-clocked machines and can
      // spuriously report the freshly-inserted row as "not yet due" under
      // real clock skew (rule-testing rules 5/6 — observed directly
      // elsewhere in this suite; see push-inbox.integration.test.ts's
      // DEFINITELY_DUE constant for the full rationale).
      const due = await pushInboxStore.claimDue(tenantId, container.id, new Date("2099-01-01T00:00:00.000Z"));
      expect(due).toHaveLength(1);
      expect(due[0]?.event).toEqual({
        type: "upsert",
        document: expect.objectContaining({ sourceId: "42", content: "hello from a real POST", title: "E2E event" }),
      });
    } finally {
      await close();
    }
  });

  it("answers the uniform 401 for a real but revoked token — never reaching the push inbox", async () => {
    const tenantResolver = alwaysUsableTenantResolver();
    const webhookContainerStore = new PgWebhookContainerStore(pool as unknown as WebhookPgPool);
    const container = await webhookContainerStore.insert({
      tenantId,
      name: "E2E revoked-token feed",
      fieldMapping: { sourceId: "data.id", content: "data.body" },
      format: "markdown",
      scopes: ["general"],
      trustTier: 3,
      sensitivity: "internal",
    });

    // Insert an already-revoked token directly (mirrors identity/'s own
    // fixture convention) — proves the uniform-401 path without needing a
    // separate revoke round-trip.
    const rawToken = `e2e-revoked-${randomUUID()}`;
    await setupClient.query(
      `INSERT INTO identity.webhook_token (tenant_id, key_hash, container_id, status) VALUES ($1, $2, $3, 'revoked');`,
      [tenantId, hashWebhookToken(rawToken), container.id],
    );

    const webhookTokenStore = new PgWebhookTokenStore(pool as unknown as IdentityPgPool);
    const identityResolver = new WebhookTokenResolver(webhookTokenStore, tenantResolver);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const pushInboxStore = new PgPushInboxStore(pools, tenantResolver);
    const ingestPushEvent = new IngestPushEvent({ pushInboxStore });
    const receiveWebhook = new ReceiveWebhook({
      identityResolver,
      webhookContainerStore,
      ingestPushEvent,
      clock: { now: () => new Date() },
      batch: { enabled: true, maxItems: 100 },
      signingSecretCipher: {
        decrypt: () => {
          throw new Error("not used — no container in this suite configures a signing secret");
        },
      },
      enqueueManifestReconciliation: {
        execute: async () => {
          throw new Error("not used — no test in this suite POSTs a full_sync manifest");
        },
      },
      manifest: { maxItems: 5000 },
    });
    const { server, close } = createWebhookReceiverServer({ receiveWebhook });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const response = await fetch(`http://127.0.0.1:${port}/webhooks/incoming/${rawToken}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data: { id: "1", body: "should never be ingested" } }),
      });

      expect(response.status).toBe(401);

      const due = await pushInboxStore.claimDue(tenantId, container.id, new Date());
      expect(due).toHaveLength(0);
    } finally {
      await close();
    }
  });
});
