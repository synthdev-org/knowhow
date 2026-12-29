// The "push-inbox integration test" (plan-deliver-webhook-connector.md Phase
// 1b — "Kernel's existing integration test gains inbox coverage (insert/
// claim/reschedule/delete/RLS)"). Kept as its OWN file, not folded into
// sync-state.integration.test.ts — that file's own header scopes it
// specifically to connector_sync_state ("Sync-state Postgres adapter ...
// against a real Postgres"), a clearly-separated concern from this table.
// Real dependency only (rule-testing rule 7) — connects to the actual
// compose Postgres container and applies this module's OWN real migration
// file verbatim (readFileSync, not a hand-copied duplicate), same convention
// as sync-state.integration.test.ts.
//
// Proves:
//   1. The migration applies; `connector_push_inbox` has FORCE ROW LEVEL
//      SECURITY.
//   2. `PgPushInboxStore.enqueue`/`claimDue`/`reschedule`/`delete` behave per
//      their port doc comments: claimDue only returns due rows, ordered by
//      receivedAt; reschedule persists a full replacement of
//      attempts/nextAttemptAt/lastError; delete removes the row.
//   3. `listPendingContainerRefs` — the deliberately-unscoped method — sees
//      rows across tenants when run through a superuser connection (this
//      suite's own PG_CONNECTION, same role sync-state.integration.test.ts's
//      setupClient already relies on being superuser).
//   4. MANDATORY cross-tenant RLS case (tenancy's Phase-1 template, reused
//      verbatim): a missing `SET LOCAL` fails closed — never another
//      tenant's rows.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolution, TenantResolver } from "@knowhow/tenancy";
import { SET_LOCAL_TENANT_ID_SQL } from "@knowhow/tenancy";

import { DeliverPushEvents } from "../../app/deliver-push-events.js";
import { fakeDocumentIngest, fixedClock, fixedRandomSource } from "../../app/test-support.js";
import { qualifySourceId } from "../../domain/instance-identity.js";
import type { SyncEvent } from "../../domain/spi.js";
import { PARKED_NEXT_ATTEMPT_AT } from "../../domain/push-inbox-store.js";
import { PushInboxStatusReader } from "../../app/push-inbox-status-reader.js";
import { DELETE_OLDER_FOR_SOURCE_SQL, PgPushInboxStore } from "./pg-push-inbox-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0005_create_connector_push_inbox.sql");
const SOURCE_DOCUMENT_INDEX_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0009_push_inbox_source_document_index.sql");
const SCOPES_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0011_push_inbox_scopes.sql");
const VISIBILITY_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0012_push_inbox_visibility.sql");
const SHARED_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0013_push_inbox_shared.sql");
const EXPIRES_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0014_push_inbox_expires_at.sql");
const GROUP_MIGRATION_PATH = path.join(CURRENT_DIR, "migrations/0015_push_inbox_group_id.sql");

const ROLE = "connector_push_inbox_rls_test_role";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

// Used wherever a test needs to claim a row it just enqueued (which relies
// on the column's own `DEFAULT now()`) as due "right now". A bare `new
// Date()` here would compare the TEST PROCESS's wall clock against the DB
// SERVER's `now()` — two independently-clocked machines in a containerized
// environment, observed directly to drift enough to make a freshly-inserted
// row spuriously appear "not yet due" (rule-testing rule 6: no reliance on
// real-clock comparisons in a test; rule 5: a flaky test is a bug, fix it).
// Comfortably in the future relative to any real insert, comfortably before
// PARKED_NEXT_ATTEMPT_AT's year-9999 sentinel.
const DEFINITELY_DUE = new Date("2099-01-01T00:00:00.000Z");

const UPSERT_EVENT: SyncEvent = {
  type: "upsert",
  document: {
    sourceId: "doc-1",
    sourceUrl: null,
    title: null,
    content: "hello",
    format: "plaintext",
    assertedAt: "2026-08-01T00:00:00.000Z",
    metadata: {},
  },
};

describe("connectors/runtime adapters/postgres — connector_push_inbox, real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);

  beforeAll(async () => {
    await setupClient.connect();

    // connectors/runtime owns exactly this table (architecture rule 11) —
    // drop only its own table for idempotency across repeated local runs.
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query(readFileSync(MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(SOURCE_DOCUMENT_INDEX_MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(SCOPES_MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(VISIBILITY_MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(SHARED_MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(EXPIRES_MIGRATION_PATH, "utf-8"));
    await setupClient.query(readFileSync(GROUP_MIGRATION_PATH, "utf-8"));

    // Disposable, NOLOGIN role for the RLS-enforcement section below —
    // reached only via SET LOCAL ROLE from this superuser connection, same
    // convention as sync-state.integration.test.ts's own suite.
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON connector_push_inbox TO ${ROLE};`,
    );
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS connector_push_inbox CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
  });

  describe("schema", () => {
    it("creates connector_push_inbox with FORCE ROW LEVEL SECURITY", async () => {
      const { rows } = await setupClient.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relname = 'connector_push_inbox';`,
      );

      expect(rows).toHaveLength(1);
      expect(rows[0]?.relrowsecurity).toBe(true);
      expect(rows[0]?.relforcerowsecurity).toBe(true);
    });
  });

  describe("PgPushInboxStore — behavior against real Postgres", () => {
    const pool = new Pool(PG_CONNECTION);
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const store = new PgPushInboxStore(pools, tenantResolver);

    const tenantID = randomUUID();

    afterAll(async () => {
      await pool.end();
    });

    it("enqueue inserts a durable row; claimDue returns it once due", async () => {
      const containerRef = `container-${randomUUID()}`;

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, event: UPSERT_EVENT });

      const due = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(due).toHaveLength(1);
      expect(due[0]?.event).toEqual(UPSERT_EVENT);
      expect(due[0]?.attempts).toBe(0);
      expect(due[0]?.source).toBe("webhook");
    });

    it("claimDue excludes a row whose nextAttemptAt is still in the future", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, event: UPSERT_EVENT });

      const due = await store.claimDue(tenantID, containerRef, new Date("2000-01-01T00:00:00.000Z"));
      expect(due).toHaveLength(0);
    });

    it("claimDue orders due rows by receivedAt ascending", async () => {
      const containerRef = `container-${randomUUID()}`;
      // Insert out of order via raw SQL so receivedAt is deterministic
      // (enqueue's own DEFAULT now() can't be controlled from the port).
      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, received_at)
         VALUES ($1, 'webhook', $2, $3, '2026-08-02T00:00:00.000Z'),
                ($1, 'webhook', $2, $3, '2026-08-01T00:00:00.000Z');`,
        [tenantID, containerRef, JSON.stringify(UPSERT_EVENT)],
      );

      const due = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(due.map((row) => row.receivedAt)).toEqual([
        new Date("2026-08-01T00:00:00.000Z").toISOString(),
        new Date("2026-08-02T00:00:00.000Z").toISOString(),
      ]);
    });

    it("deleteOlderForSource removes only strictly-older rows of the same tenant+container+document, never newer/others, and is idempotent", async () => {
      const containerRef = `container-${randomUUID()}`;
      const otherTenant = randomUUID();
      const up = (sourceId: string): SyncEvent => ({ type: "upsert", document: { ...UPSERT_EVENT.document, sourceId } as never });
      const del: SyncEvent = { type: "delete", sourceId: "x" };
      const ins = async (tenant: string, container: string, event: SyncEvent, receivedAt: string) => {
        const { rows } = await setupClient.query<{ id: string }>(
          `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, received_at)
           VALUES ($1, 'webhook', $2, $3, $4) RETURNING id;`,
          [tenant, container, JSON.stringify(event), receivedAt],
        );
        return rows[0]!.id;
      };
      const older1 = await ins(tenantID, containerRef, up("x"), "2026-08-01T00:00:00.000000Z");
      const older2 = await ins(tenantID, containerRef, del, "2026-08-01T00:00:00.000100Z"); // same ms, older by microseconds
      const newest = await ins(tenantID, containerRef, up("x"), "2026-08-01T00:00:00.000200Z");
      const newerThanNewest = await ins(tenantID, containerRef, up("x"), "2026-08-02T00:00:00.000000Z");
      const otherDoc = await ins(tenantID, containerRef, up("y"), "2026-07-01T00:00:00.000000Z");
      const otherContainer = await ins(tenantID, `${containerRef}-b`, up("x"), "2026-07-01T00:00:00.000000Z");
      const otherTenantRow = await ins(otherTenant, containerRef, up("x"), "2026-07-01T00:00:00.000000Z");

      const due = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      const newestRow = due.find((r) => r.id === newest)!;

      expect(await store.deleteOlderForSource(newestRow)).toBe(2);
      expect(await store.deleteOlderForSource(newestRow)).toBe(0); // idempotent

      const { rows } = await setupClient.query<{ id: string }>(
        "SELECT id FROM connector_push_inbox WHERE container_ref IN ($1, $2);",
        [containerRef, `${containerRef}-b`],
      );
      const left = new Set(rows.map((r) => r.id));
      expect(left.has(older1) || left.has(older2)).toBe(false);
      for (const id of [newest, newerThanNewest, otherDoc, otherContainer, otherTenantRow]) expect(left.has(id)).toBe(true);
    });

    it("deleteOlderForSource's DELETE is planned on the source-document index, not a scan of the container's backlog", async () => {
      const containerRef = `container-${randomUUID()}`;
      // A big backlog of distinct documents plus one anchor, then fresh statistics so the planner has a real choice.
      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, received_at)
         SELECT $1, 'webhook', $2,
                jsonb_build_object('type', 'upsert', 'document', jsonb_build_object('sourceId', 'doc-' || g)),
                now() - make_interval(secs => g)
           FROM generate_series(1, 5000) AS g;`,
        [tenantID, containerRef],
      );
      await setupClient.query("ANALYZE connector_push_inbox;");
      const { rows: anchors } = await setupClient.query<{ id: string }>(
        "SELECT id FROM connector_push_inbox WHERE tenant_id = $1 AND container_ref = $2 LIMIT 1;",
        [tenantID, containerRef],
      );

      const client = new Client(PG_CONNECTION);
      await client.connect();
      try {
        await client.query("BEGIN;");
        await client.query(SET_LOCAL_TENANT_ID_SQL, [tenantID]);
        // Non-superuser path is covered elsewhere; here only the plan shape matters, so the planner is
        // pushed off a seq scan to make the index choice (or its absence) decisive.
        await client.query("SET LOCAL enable_seqscan = off;");
        const { rows } = await client.query<{ "QUERY PLAN": string }>(
          `EXPLAIN (COSTS OFF) ${DELETE_OLDER_FOR_SOURCE_SQL}`,
          [tenantID, containerRef, "webhook", "doc-1", anchors[0]!.id],
        );
        await client.query("ROLLBACK;");
        const plan = rows.map((r) => r["QUERY PLAN"]).join("\n");
        expect(plan).toContain("idx_connector_push_inbox_source_document");
      } finally {
        await client.end();
      }
    });

    it("reschedule persists a full replacement of attempts/nextAttemptAt/lastError, and the row survives (not deleted)", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, event: UPSERT_EVENT });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);

      await store.reschedule({
        tenantId: tenantID,
        id: row!.id,
        attempts: 3,
        nextAttemptAt: "2099-01-01T00:00:00.000Z",
        lastError: "transient blip",
      });

      // Not due any more (rescheduled far in the future) — proves the write
      // actually landed, not just that the call didn't throw.
      const dueNow = await store.claimDue(tenantID, containerRef, new Date());
      expect(dueNow).toHaveLength(0);

      const dueInFuture = await store.claimDue(tenantID, containerRef, new Date("2100-01-01T00:00:00.000Z"));
      expect(dueInFuture).toHaveLength(1);
      expect(dueInFuture[0]?.attempts).toBe(3);
      expect(dueInFuture[0]?.lastError).toBe("transient blip");
    });

    it("delete removes the row — it is never returned by claimDue again", async () => {
      const containerRef = `container-${randomUUID()}`;
      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, event: UPSERT_EVENT });
      const [row] = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);

      await store.delete(tenantID, row!.id);

      const dueAfterDelete = await store.claimDue(tenantID, containerRef, new Date());
      expect(dueAfterDelete).toHaveLength(0);
    });

    it("listPendingContainerRefs sees rows across multiple tenants (deliberately unscoped — see push-inbox-store.ts's doc comment)", async () => {
      const otherTenantID = randomUUID();
      const containerA = `container-a-${randomUUID()}`;
      const containerB = `container-b-${randomUUID()}`;

      await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef: containerA, event: UPSERT_EVENT });
      await store.enqueue({
        tenantId: otherTenantID,
        source: "webhook",
        containerRef: containerB,
        event: UPSERT_EVENT,
      });

      const pending = await store.listPendingContainerRefs();
      const pendingSet = new Set(pending.map((p) => `${p.tenantId}|${p.containerRef}`));

      expect(pendingSet.has(`${tenantID}|${containerA}`)).toBe(true);
      expect(pendingSet.has(`${otherTenantID}|${containerB}`)).toBe(true);
    });

    it("countParked counts only rows at the PARKED_NEXT_ATTEMPT_AT sentinel for this (tenant, containerRef), never a due or merely-backed-off row", async () => {
      const containerRef = `container-${randomUUID()}`;

      // A parked row (the sentinel), a due row, and a backed-off-but-not-
      // parked row — countParked must see only the first.
      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, next_attempt_at)
         VALUES ($1, 'webhook', $2, $3, $4),
                ($1, 'webhook', $2, $3, now()),
                ($1, 'webhook', $2, $3, now() + interval '1 hour');`,
        [tenantID, containerRef, JSON.stringify(UPSERT_EVENT), PARKED_NEXT_ATTEMPT_AT],
      );

      expect(await store.countParked(tenantID, containerRef)).toBe(1);
    });

    it("countParked is scoped to the given (tenant, containerRef) — a parked row for a different container or tenant never counts", async () => {
      const containerRef = `container-${randomUUID()}`;
      const otherContainerRef = `container-${randomUUID()}`;
      const otherTenantID = randomUUID();

      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, next_attempt_at)
         VALUES ($1, 'webhook', $2, $4, $3),
                ($1, 'webhook', $5, $4, $3),
                ($6, 'webhook', $2, $4, $3);`,
        [tenantID, containerRef, PARKED_NEXT_ATTEMPT_AT, JSON.stringify(UPSERT_EVENT), otherContainerRef, otherTenantID],
      );

      expect(await store.countParked(tenantID, containerRef)).toBe(1);
    });

    it("countParked returns 0 for a container with no rows at all", async () => {
      expect(await store.countParked(tenantID, `container-${randomUUID()}`)).toBe(0);
    });

    // The N+1 fix's own real-adapter proof (code review finding —
    // connectors/health WP7): countParkedByTenant returns every container's
    // parked count for the calling tenant in ONE query, the SAME values
    // countParked would return per-container, scoped to the calling tenant
    // only — a container with zero parked rows is simply absent from the map.
    it("countParkedByTenant returns every container's parked count for the calling tenant in one call, and no other tenant's rows", async () => {
      const parkedContainer = `container-${randomUUID()}`;
      const dueContainer = `container-${randomUUID()}`;
      const otherTenantID = randomUUID();

      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, next_attempt_at)
         VALUES ($1, 'webhook', $2, $5, $4),
                ($1, 'webhook', $2, $5, $4),
                ($1, 'webhook', $3, $5, now()),
                ($6, 'webhook', $2, $5, $4);`,
        [tenantID, parkedContainer, dueContainer, PARKED_NEXT_ATTEMPT_AT, JSON.stringify(UPSERT_EVENT), otherTenantID],
      );

      const counts = await store.countParkedByTenant(tenantID);

      expect(counts.get(parkedContainer)).toBe(2);
      expect(counts.has(dueContainer)).toBe(false);
      expect(counts.has(`container-${randomUUID()}`)).toBe(false);
    });

    it("countParkedByTenant returns an empty map for a tenant with nothing parked", async () => {
      expect((await store.countParkedByTenant(randomUUID())).size).toBe(0);
    });

    it("isolates two tenants' rows through the real store — claimDue for one tenant never surfaces the other's rows", async () => {
      const sharedContainerRef = `shared-${randomUUID()}`;
      const otherTenantID = randomUUID();

      await store.enqueue({
        tenantId: tenantID,
        source: "webhook",
        containerRef: sharedContainerRef,
        event: UPSERT_EVENT,
      });
      await store.enqueue({
        tenantId: otherTenantID,
        source: "webhook",
        containerRef: sharedContainerRef,
        event: { type: "delete", sourceId: "other-tenants-doc" },
      });

      const tenantARows = await store.claimDue(tenantID, sharedContainerRef, DEFINITELY_DUE);
      const tenantBRows = await store.claimDue(otherTenantID, sharedContainerRef, DEFINITELY_DUE);

      expect(tenantARows).toHaveLength(1);
      expect(tenantARows[0]?.event).toEqual(UPSERT_EVENT);
      expect(tenantBRows).toHaveLength(1);
      expect(tenantBRows[0]?.event).toEqual({ type: "delete", sourceId: "other-tenants-doc" });
    });

    // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-
    // connector-health.md WP6) — unparkContainer against real Postgres.
    it("unparkContainer resets attempts/nextAttemptAt for exactly the PARKED rows of this (tenant, containerRef) — claimDue picks them back up", async () => {
      const containerRef = `container-${randomUUID()}`;

      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, attempts, next_attempt_at)
         VALUES ($1, 'webhook', $2, $3, 7, $4);`,
        [tenantID, containerRef, JSON.stringify(UPSERT_EVENT), PARKED_NEXT_ATTEMPT_AT],
      );

      // Not due before unparking — still sitting at the far-future sentinel.
      expect(await store.claimDue(tenantID, containerRef, DEFINITELY_DUE)).toHaveLength(0);

      const resetCount = await store.unparkContainer(tenantID, containerRef, new Date());
      expect(resetCount).toBe(1);

      const due = await store.claimDue(tenantID, containerRef, DEFINITELY_DUE);
      expect(due).toHaveLength(1);
      expect(due[0]?.attempts).toBe(0);
    });

    it("unparkContainer never touches a due/backed-off row that was never parked, or another container's/tenant's parked rows", async () => {
      const containerRef = `container-${randomUUID()}`;
      const otherContainerRef = `container-${randomUUID()}`;
      const otherTenantID = randomUUID();

      // A due row and a merely-backed-off (not parked) row for THIS
      // container — unparkContainer's WHERE predicate must leave both
      // exactly as they were (same attempts count, same nextAttemptAt).
      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, attempts, next_attempt_at)
         VALUES ($1, 'webhook', $2, $3, 1, now()),
                ($1, 'webhook', $2, $3, 2, now() + interval '1 hour');`,
        [tenantID, containerRef, JSON.stringify(UPSERT_EVENT)],
      );
      // A genuinely PARKED row belonging to a DIFFERENT container (same
      // tenant) and another belonging to a DIFFERENT tenant (same
      // containerRef) — neither must be reset by a call scoped to
      // (tenantID, containerRef).
      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, attempts, next_attempt_at)
         VALUES ($1, 'webhook', $2, $4, 9, $3),
                ($5, 'webhook', $6, $4, 9, $3);`,
        [tenantID, otherContainerRef, PARKED_NEXT_ATTEMPT_AT, JSON.stringify(UPSERT_EVENT), otherTenantID, containerRef],
      );

      const resetCount = await store.unparkContainer(tenantID, containerRef, new Date());
      expect(resetCount).toBe(0);

      // The other container's parked row is still parked.
      expect(await store.countParked(tenantID, otherContainerRef)).toBe(1);
      // The other tenant's parked row (same containerRef string) is still
      // parked too.
      expect(await store.countParked(otherTenantID, containerRef)).toBe(1);
    });

    it("unparkContainer returns 0 for a container with nothing parked — a safe, idempotent no-op", async () => {
      expect(await store.unparkContainer(tenantID, `container-${randomUUID()}`, new Date())).toBe(0);
    });

    // Concurrency correctness fix (code review finding — connectors/health
    // WP7): claimDue is an atomic UPDATE ... RETURNING claim, not a
    // side-effect-free SELECT (push-inbox-store.ts's CLAIM_LEASE_MS doc
    // comment). Proves the exact hazard the fix closes: two concurrent
    // claimDue calls for the same (tenant, containerRef) — e.g. the
    // scheduler's own tick overlapping an admin-triggered
    // RedeliverParkedEvents call — must never both claim the same row,
    // which a plain SELECT would allow.
    it("two concurrent claimDue calls for the same (tenant, containerRef) never both claim the same row", async () => {
      const containerRef = `container-${randomUUID()}`;
      const ROW_COUNT = 10;

      for (let i = 0; i < ROW_COUNT; i += 1) {
        await store.enqueue({ tenantId: tenantID, source: "webhook", containerRef, event: UPSERT_EVENT });
      }

      const [firstClaim, secondClaim] = await Promise.all([
        store.claimDue(tenantID, containerRef, DEFINITELY_DUE),
        store.claimDue(tenantID, containerRef, DEFINITELY_DUE),
      ]);

      const firstIds = firstClaim.map((row) => row.id);
      const secondIds = secondClaim.map((row) => row.id);
      const overlap = firstIds.filter((id) => secondIds.includes(id));

      expect(overlap).toEqual([]);
      expect(firstIds.length + secondIds.length).toBe(ROW_COUNT);

      // Nothing left claimable — every row was claimed by exactly one of the
      // two concurrent calls, none silently dropped.
      expect(await store.claimDue(tenantID, containerRef, DEFINITELY_DUE)).toHaveLength(0);
    });

    // docs/specs/spec-connector-health.md Decision 3 (plan-deliver-
    // connector-health.md WP6) — unparkContainer + a REAL DeliverPushEvents
    // drain, proving one container's redelivery does not touch another
    // container's parked rows (Unit 6's own acceptance criterion).
    it("unparkContainer + a real DeliverPushEvents drain delivers exactly the un-parked container's rows, leaving another container's parked rows untouched", async () => {
      const containerRef = `container-${randomUUID()}`;
      const otherContainerRef = `container-${randomUUID()}`;

      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, attempts, next_attempt_at)
         VALUES ($1, 'webhook', $2, $4, 5, $3),
                ($1, 'webhook', $5, $4, 5, $3);`,
        [tenantID, containerRef, PARKED_NEXT_ATTEMPT_AT, JSON.stringify(UPSERT_EVENT), otherContainerRef],
      );

      expect(await store.countParked(tenantID, containerRef)).toBe(1);
      expect(await store.countParked(tenantID, otherContainerRef)).toBe(1);

      // A realistic, fixed "now" (not DEFINITELY_DUE's far-future 2099
      // sentinel) — proving unparkContainer's own `asOf` fix (code review
      // finding — connectors/health WP7: it used to reset next_attempt_at to
      // the DATABASE's own now(), not this app-injected value, so a test
      // needed a far-future sentinel clock to reliably observe the
      // just-unparked row as "due" regardless of any DB/app clock skew).
      // With `asOf` explicitly threaded through, an ordinary "moments later"
      // clock is now enough.
      const unparkAsOf = new Date("2026-08-05T00:00:00.000Z");
      await store.unparkContainer(tenantID, containerRef, unparkAsOf);

      const documentIngest = fakeDocumentIngest();
      const deliverPushEvents = new DeliverPushEvents({
        pushInboxStore: store,
        documentIngest,
        resolveContextDefaults: async () => ({ scopes: ["global"], trustTier: 2, sensitivity: "internal" }),
        clock: fixedClock(new Date(unparkAsOf.getTime() + 1000).toISOString()),
        randomSource: fixedRandomSource(),
        onInboxDrainTick: () => {},
        onRowParked: () => {},
      });

      // drainContainer (not the tenant-wide execute()) — the SAME scoped
      // entry point RedeliverParkedEvents itself now calls (code review
      // finding — connectors/health WP7), so this integration test exercises
      // the real production path and, as a side effect, no longer needs to
      // filter delivered calls down from a whole-database sweep.
      await deliverPushEvents.drainContainer(tenantID, containerRef);

      // The un-parked container's row was delivered (indexed + removed from
      // the inbox) — no longer parked, nothing left claimable either.
      expect(await store.countParked(tenantID, containerRef)).toBe(0);
      expect(await store.claimDue(tenantID, containerRef, DEFINITELY_DUE)).toHaveLength(0);
      expect(documentIngest.indexDocumentCalls).toEqual([
        expect.objectContaining({ tenantId: tenantID, sourceID: qualifySourceId(containerRef, UPSERT_EVENT.document.sourceId) }),
      ]);

      // The OTHER container's row was never touched — drainContainer only
      // ever claims the ONE (tenantID, containerRef) it was scoped to.
      expect(await store.countParked(tenantID, otherContainerRef)).toBe(1);
    });

    describe("sourced push (spec-agent-notes.md)", () => {
      const NOTES_REF = "agent-notes";
      const noteEvent = (id: string): SyncEvent => ({ type: "upsert", document: { ...UPSERT_EVENT.document, sourceId: id } as never });
      const insertRaw = async (tenant: string, source: string, ref: string, event: SyncEvent, receivedAt: string, parked = false, scopes: string[] | null = null) => {
        await setupClient.query(
          `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event, received_at, next_attempt_at, scopes)
           VALUES ($1, $2, $3, $4, $5, $6, $7);`,
          [tenant, source, ref, JSON.stringify(event), receivedAt, parked ? PARKED_NEXT_ATTEMPT_AT : "2000-01-01T00:00:00Z", scopes],
        );
      };

      it("round-trips scopes through enqueue and claimDue; a row enqueued without scopes reads back null", async () => {
        const t = randomUUID();
        const ref = `container-${randomUUID()}`;
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("a/1"), scopes: ["note:repo"] });
        await store.enqueue({ tenantId: t, source: "webhook", containerRef: ref, event: noteEvent("w/1") });

        const due = await store.claimDue(t, ref, DEFINITELY_DUE);

        expect(due.map((r) => [r.source, r.scopes])).toEqual(expect.arrayContaining([["agent-notes", ["note:repo"]], ["webhook", null]]));
      });

      it("round-trips visibility and owner_subject through enqueue and claimDue; a webhook row reads back null/null", async () => {
        const t = randomUUID();
        const ref = `container-${randomUUID()}`;
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("a/1"), scopes: ["note:repo"], visibility: "private", ownerSubject: "user:u1" });
        await store.enqueue({ tenantId: t, source: "webhook", containerRef: ref, event: noteEvent("w/1") });

        const due = await store.claimDue(t, ref, DEFINITELY_DUE);

        expect(due.map((r) => [r.source, r.visibility, r.ownerSubject])).toEqual(
          expect.arrayContaining([["agent-notes", "private", "user:u1"], ["webhook", null, null]]),
        );
      });

      it("round-trips shared_by and shared_at; a row without a stamp reads back null/null", async () => {
        const t = randomUUID();
        const ref = `container-${randomUUID()}`;
        const sharedAt = "2026-12-27T10:00:00.000Z";
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("a/1"), scopes: ["note:repo"], visibility: "org", ownerSubject: "user:u1", sharedBy: "user:u1", sharedAt });
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("a/2"), scopes: ["note:repo"], visibility: "org", ownerSubject: "user:u1" });

        const due = await store.claimDue(t, ref, DEFINITELY_DUE);

        expect(due.map((r) => [r.sharedBy, r.sharedAt])).toEqual(expect.arrayContaining([["user:u1", sharedAt], [null, null]]));
      });

      it("claimDue with a limit returns at most that many oldest notes rows and the other tenant's webhook claim is unaffected", async () => {
        const t = randomUUID();
        const other = randomUUID();
        const webhookRef = `container-${randomUUID()}`;
        for (let i = 0; i < 50; i += 1) {
          await insertRaw(t, "agent-notes", NOTES_REF, noteEvent(`a/${i}`), new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), false, ["note:_"]);
        }
        await insertRaw(other, "webhook", webhookRef, noteEvent("w/1"), "2026-01-01T00:00:00Z");

        const capped = await store.claimDue(t, NOTES_REF, DEFINITELY_DUE, { limit: 20 });
        const again = await store.claimDue(t, NOTES_REF, DEFINITELY_DUE, { limit: 20 });
        const webhook = await store.claimDue(other, webhookRef, DEFINITELY_DUE);

        expect(capped).toHaveLength(20);
        expect(capped.map((r) => r.receivedAt)).toEqual([...capped.map((r) => r.receivedAt)].sort());
        expect(new Set([...capped, ...again].map((r) => r.id)).size).toBe(40);
        expect(webhook).toHaveLength(1);
      });

      it("purgeParked deletes only parked rows of the source older than the cutoff, across tenants", async () => {
        const t1 = randomUUID();
        const t2 = randomUUID();
        await insertRaw(t1, "agent-notes", NOTES_REF, noteEvent("old1"), "2026-01-01T00:00:00Z", true);
        await insertRaw(t2, "agent-notes", NOTES_REF, noteEvent("old2"), "2026-01-02T00:00:00Z", true);
        await insertRaw(t1, "agent-notes", NOTES_REF, noteEvent("edge"), "2026-02-01T00:00:00Z", true);
        await insertRaw(t1, "agent-notes", NOTES_REF, noteEvent("young"), "2026-03-01T00:00:00Z", true);
        await insertRaw(t1, "agent-notes", NOTES_REF, noteEvent("pending-old"), "2026-01-01T00:00:00Z", false);
        await insertRaw(t1, "webhook", "wh", noteEvent("webhook-old"), "2026-01-01T00:00:00Z", true);

        const removed = await store.purgeParked("agent-notes", new Date("2026-02-01T00:00:00Z"));

        const { rows } = await setupClient.query<{ id: string }>(
          `SELECT COALESCE(event->'document'->>'sourceId', event->>'sourceId') AS id FROM connector_push_inbox
           WHERE tenant_id = ANY($1) ORDER BY 1;`,
          [[t1, t2]],
        );
        expect(removed).toBe(2);
        expect(rows.map((r) => r.id)).toEqual(["edge", "pending-old", "webhook-old", "young"]);
      });

      it("deleteUpsertsForDocument removes pending and parked upserts of that key only, not deletes, other keys or other sources", async () => {
        const t = randomUUID();
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("a/k"), "2026-01-01T00:00:00Z", false);
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("a/k"), "2026-01-02T00:00:00Z", true);
        await insertRaw(t, "agent-notes", NOTES_REF, { type: "delete", sourceId: "a/k" }, "2026-01-03T00:00:00Z", false);
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("a/other"), "2026-01-01T00:00:00Z", false);
        await insertRaw(t, "webhook", NOTES_REF, noteEvent("a/k"), "2026-01-01T00:00:00Z", false);

        const removed = await store.deleteUpsertsForDocument(t, NOTES_REF, "agent-notes", "a/k");

        const { rows } = await setupClient.query<{ n: number }>(`SELECT count(*)::int AS n FROM connector_push_inbox WHERE tenant_id = $1;`, [t]);
        expect(removed).toBe(2);
        expect(rows[0]!.n).toBe(3);
      });

      it("deleteUpsertsForPrefix removes only matching pending/parked upserts of that tenant and container, leaving deletes, other prefixes, containers, sources and tenants", async () => {
        const t = randomUUID();
        const other = randomUUID();
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("u1/a"), "2026-01-01T00:00:00Z", false);
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("u1/b"), "2026-01-01T00:00:00Z", true);
        await insertRaw(t, "agent-notes", NOTES_REF, { type: "delete", sourceId: "u1/a" }, "2026-01-02T00:00:00Z", false);
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("u10/a"), "2026-01-01T00:00:00Z", false);
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("u2/a"), "2026-01-01T00:00:00Z", false);
        await insertRaw(t, "agent-notes", "other-container", noteEvent("u1/a"), "2026-01-01T00:00:00Z", false);
        await insertRaw(t, "webhook", NOTES_REF, noteEvent("u1/a"), "2026-01-01T00:00:00Z", false);
        await insertRaw(other, "agent-notes", NOTES_REF, noteEvent("u1/a"), "2026-01-01T00:00:00Z", false);

        const removed = await store.deleteUpsertsForPrefix(t, NOTES_REF, "agent-notes", "u1/");
        const none = await store.deleteUpsertsForPrefix(t, NOTES_REF, "agent-notes", "u%");

        const { rows } = await setupClient.query<{ n: number }>(`SELECT count(*)::int AS n FROM connector_push_inbox WHERE tenant_id = ANY($1);`, [[t, other]]);
        expect(removed).toBe(2);
        expect(none).toBe(0); // literal prefix, not a LIKE pattern
        expect(rows[0]!.n).toBe(6);
      });

      it("deleteUpsertsForPrefix with a visibility removes only that visibility's pending upserts (member removal drops private, keeps org)", async () => {
        const t = randomUUID();
        const ref = `container-${randomUUID()}`;
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("u1/priv"), scopes: ["note:_"], visibility: "private" });
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("u1/org"), scopes: ["note:_"], visibility: "org" });
        expect(await store.deleteUpsertsForPrefix(t, ref, "agent-notes", "u1/", "private")).toBe(1);
        const left = await store.claimDue(t, ref, DEFINITELY_DUE);
        expect(left.map((r) => r.visibility)).toEqual(["org"]);
      });

      it("round-trips expires_at through enqueue and claimDue; a row enqueued without it reads back null", async () => {
        const t = randomUUID();
        const ref = `container-${randomUUID()}`;
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("a/1"), scopes: ["note:_"], expiresAt: "2027-01-01T00:00:00.000Z" });
        await store.enqueue({ tenantId: t, source: "agent-notes", containerRef: ref, event: noteEvent("a/2"), scopes: ["note:_"] });
        const rows = await store.claimDue(t, ref, DEFINITELY_DUE);
        expect(rows.map((r) => r.expiresAt)).toEqual(["2027-01-01T00:00:00.000Z", null]);
      });

      it("PushInboxStatusReader reports pending, parked and none from the real table, scoped to its tenant", async () => {
        const t = randomUUID();
        const other = randomUUID();
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("a/pending"), "2026-01-01T00:00:00Z");
        await insertRaw(t, "agent-notes", NOTES_REF, noteEvent("a/parked"), "2026-01-01T00:00:00Z", true);
        await insertRaw(other, "agent-notes", NOTES_REF, noteEvent("a/pending"), "2026-01-01T00:00:00Z");
        const reader = new PushInboxStatusReader({
          pushInboxStore: store,
          source: "agent-notes",
          containerRef: NOTES_REF,
          clock: fixedClock("2026-01-01T00:01:00.000Z"),
        });

        expect(await reader.pendingCount(t)).toBe(1);
        expect(await reader.pendingCount(t, "a/")).toBe(1);
        expect(await reader.pendingCount(t, "b/")).toBe(0);
        expect(await reader.pendingCount(t, "a%")).toBe(0); // literal prefix, not a LIKE pattern
        expect(await reader.oldestPendingAgeSeconds(t)).toBe(60);
        expect(await reader.statusOf(t, "a/pending")).toEqual({ state: "pending" });
        expect(await reader.statusOf(t, "a/parked")).toEqual({ state: "parked", reason: "delivery_failed" });
        expect(await reader.statusOf(t, "a/none")).toEqual({ state: "none" });
      });
    });
  });

  describe("cross-tenant RLS case (mandatory) — reuses tenancy's Phase-1 template", () => {
    const tenantA = randomUUID();
    const tenantB = randomUUID();

    beforeAll(async () => {
      await setupClient.query(
        `INSERT INTO connector_push_inbox (tenant_id, source, container_ref, event)
         VALUES ($1, 'webhook', 'rls-container', $3::jsonb),
                ($2, 'webhook', 'rls-container', $3::jsonb);`,
        [tenantA, tenantB, JSON.stringify(UPSERT_EVENT)],
      );
    });

    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantA]);

        const { rows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM connector_push_inbox WHERE container_ref = 'rls-container';",
        );

        expect(rows).toEqual([{ tenant_id: tenantA }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      // Same physical connection as the previous test — the reused-pooled-
      // connection hazard: a transaction that forgets to scope itself must
      // not inherit the prior transaction's tenant and must not see anyone's
      // rows.
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(
          setupClient.query("SELECT tenant_id FROM connector_push_inbox WHERE container_ref = 'rls-container';"),
        ).rejects.toThrow(/invalid input syntax for type uuid/);
      } finally {
        await setupClient.query("ROLLBACK");
      }
    });

    it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query(SET_LOCAL_TENANT_ID_SQL, [tenantB]);

        const { rows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM connector_push_inbox WHERE container_ref = 'rls-container';",
        );

        expect(rows).toEqual([{ tenant_id: tenantB }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });
  });
});
