// The single real-Postgres integration suite for PgContainerIndexingPolicyStore
// (docs/plans/plan-container-indexing-policy.md Phase 1; rule-testing rules 7/10).
// Applies indexing/'s real migrations 0001 (documents), 0021, 0022, 0023.
// Business-rule coverage (truth table, batch loop) lives in unit tests; this
// proves only the adapter: round-trip, RLS isolation across two tenants,
// policy-row-first batched stamping that touches only matching rows.
//
// Requires the test Postgres: `just test-integration` (POSTGRES_DB=knowhow_test).

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { TenantResolver } from "@knowhow/tenancy";

import { PgEnrichmentLayerConfigStore } from "./pg-enrichment-layer-config-store.js";
import { COUNT_STAMPED_FOR_PAIRS_SQL, COUNT_UNSTAMPED_BY_SOURCE_SQL, MAX_STAMPED_CONTAINERS, PgContainerIndexingPolicyStore } from "./pg-container-indexing-policy-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = [
  "migrations/0001_create_documents.sql",
  "migrations/0016_create_enrichment_layer_config.sql",
  "migrations/0020_add_document_ingest_fingerprint.sql",
  "migrations/0021_create_container_indexing_policy.sql",
  "migrations/0022_create_tenant_indexing_default.sql",
  "migrations/0023_add_document_container_policy_stamp.sql",
].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "indexing_container_policy_rls_test_role";
const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

describe("indexing/adapters/postgres — PgContainerIndexingPolicyStore against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools = { default: pool } as unknown as TenantPoolMap;
  const tenantResolver: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
  const store = new PgContainerIndexingPolicyStore(pools, tenantResolver, { stampBatchSize: 2 });

  async function insertDoc(tenant: string, source: string, sourceId: string, containerKey: string | null): Promise<void> {
    await setupClient.query("BEGIN");
    await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    await setupClient.query(
      "INSERT INTO documents (tenant_id, source, source_id, content, container_key) VALUES ($1, $2, $3, 'x', $4)",
      [tenant, source, sourceId, containerKey],
    );
    await setupClient.query("COMMIT");
  }

  async function flags(tenant: string): Promise<Record<string, boolean>> {
    await setupClient.query("BEGIN");
    await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenant]);
    const { rows } = // Explicit tenant filter: setupClient is a superuser and bypasses RLS.
    await setupClient.query("SELECT source_id, llm_enrichment FROM documents WHERE tenant_id = $1", [tenant]);
    await setupClient.query("COMMIT");
    return Object.fromEntries(rows.map((r: { source_id: string; llm_enrichment: boolean }) => [r.source_id, r.llm_enrichment]));
  }

  beforeAll(async () => {
    await setupClient.connect();
    await setupClient.query("DROP TABLE IF EXISTS documents, container_indexing_policy, tenant_indexing_default, enrichment_layer_config CASCADE;");
    for (const migration of MIGRATIONS) {
      await setupClient.query(readFileSync(migration, "utf-8"));
    }
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT ON container_indexing_policy, tenant_indexing_default TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS documents, container_indexing_policy, tenant_indexing_default, enrichment_layer_config CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
    await pool.end();
  });

  it("round-trips a policy, resolves it ahead of the tenant default, and deletes it", async () => {
    const tenant = randomUUID();
    await store.setTenantDefault(tenant, false);

    expect((await store.resolve({ tenantId: tenant, source: "code", containerKey: "chaptered" })).llmEnrichment).toBe(false);

    const { policy } = await store.set(tenant, "code", " chaptered ", { llmEnrichment: true });
    expect(policy).toMatchObject({ containerKey: "chaptered", llmEnrichment: true, layer2Enabled: null });
    expect(await store.list(tenant)).toHaveLength(1);
    expect((await store.resolve({ tenantId: tenant, source: "code", containerKey: "chaptered" })).llmEnrichment).toBe(true);
    // exact match only: a different case does not inherit the override
    expect((await store.resolve({ tenantId: tenant, source: "code", containerKey: "Chaptered" })).llmEnrichment).toBe(false);

    await store.delete(tenant, "code", "chaptered");
    expect(await store.get(tenant, "code", "chaptered")).toBeNull();
  });

  it("isolates policies, tenant defaults and stamping between two tenants (RLS)", async () => {
    const a = randomUUID();
    const b = randomUUID();
    await insertDoc(b, "code", "b-doc", "shared-key");
    await store.set(a, "code", "shared-key", { llmEnrichment: false });
    await store.setTenantDefault(a, false);

    expect(await store.list(b)).toEqual([]);
    expect(await store.getTenantDefault(b)).toEqual({ llmEnrichmentDefault: true });
    expect(await flags(b)).toEqual({ "b-doc": true });

    // Raw-SQL proof the POLICY (not just the adapter's WHERE) hides tenant A's row.
    await setupClient.query("BEGIN");
    await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
    await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [b]);
    const { rows } = await setupClient.query("SELECT * FROM container_indexing_policy");
    await setupClient.query("ROLLBACK");
    expect(rows).toEqual([]);
  });

  it("stamps only matching documents, in batches of 2 over 5 rows, and reports no pending stamps", async () => {
    const tenant = randomUUID();
    const other = randomUUID();
    for (let i = 0; i < 5; i++) {
      await insertDoc(tenant, "code", `hit-${i}`, "chaptered");
    }
    await insertDoc(tenant, "code", "other-container", "other");
    await insertDoc(tenant, "github", "other-source", "chaptered");
    await insertDoc(tenant, "code", "unstamped", null);
    await insertDoc(other, "code", "other-tenant", "chaptered");

    const { stampsPending } = await store.set(tenant, "code", "chaptered", { llmEnrichment: false });

    expect(stampsPending).toBe(false);
    const stamped = await flags(tenant);
    expect(Object.entries(stamped).filter(([, v]) => !v).map(([k]) => k).sort()).toEqual(["hit-0", "hit-1", "hit-2", "hit-3", "hit-4"]);
    expect(stamped["other-container"]).toBe(true);
    expect(stamped["other-source"]).toBe(true);
    expect(stamped["unstamped"]).toBe(true);
    expect(await flags(other)).toEqual({ "other-tenant": true });
    expect(await store.countUnstampedBySource(tenant)).toEqual({ code: 1 });
    expect(await store.countUnstampedBySource(randomUUID())).toEqual({});
    expect(await store.listStampedContainers(tenant)).toEqual({
      containers: [
        { source: "code", containerKey: "chaptered", documentCount: 5 },
        { source: "code", containerKey: "other", documentCount: 1 },
        { source: "github", containerKey: "chaptered", documentCount: 1 },
      ],
      truncated: false,
    });
    expect((await store.listStampedContainers(other)).containers).toEqual([{ source: "code", containerKey: "chaptered", documentCount: 1 }]);
  });

  it("setTenantDefault re-stamps every document without its own policy (incl. legacy NULL key), leaves policy containers alone, and delete re-stamps to the default", async () => {
    const tenant = randomUUID();
    const other = randomUUID();
    for (let i = 0; i < 5; i++) await insertDoc(tenant, "code", `free-${i}`, "unpoliced");
    await insertDoc(tenant, "code", "legacy", null);
    await insertDoc(tenant, "code", "allowed-1", "allowed");
    await insertDoc(tenant, "code", "inherit-1", "inherit");
    await insertDoc(other, "code", "other-tenant", "unpoliced");
    await store.set(tenant, "code", "allowed", { llmEnrichment: true });
    await store.set(tenant, "code", "inherit", { layer2Enabled: false });

    const off = await store.setTenantDefault(tenant, false);

    expect(off).toEqual({ llmEnrichmentDefault: false, stampsPending: false });
    const stamped = await flags(tenant);
    expect(Object.entries(stamped).filter(([, v]) => !v).map(([k]) => k).sort()).toEqual(["free-0", "free-1", "free-2", "free-3", "free-4", "inherit-1", "legacy"]);
    expect(stamped["allowed-1"]).toBe(true);
    expect(await flags(other)).toEqual({ "other-tenant": true });

    await store.delete(tenant, "code", "allowed");
    expect((await flags(tenant))["allowed-1"]).toBe(false);

    expect((await store.setTenantDefault(tenant, true)).stampsPending).toBe(false);
    expect(Object.values(await flags(tenant)).every(Boolean)).toBe(true);
  });

  it("writes the policy row even when an ON re-stamp fails, and reports stampsPending (a pending ON is merely conservative)", async () => {
    const tenant = randomUUID();
    await insertDoc(tenant, "code", "d", "k");
    await store.set(tenant, "code", "k", { llmEnrichment: false });
    const failing = new PgContainerIndexingPolicyStore(pools, tenantResolver, { onStampError: () => {} });
    failing.stampBatch = async () => {
      throw new Error("boom");
    };

    const result = await failing.set(tenant, "code", "k", { llmEnrichment: true });

    expect(result.stampsPending).toBe(true);
    expect((await store.get(tenant, "code", "k"))?.llmEnrichment).toBe(true);
    expect(await flags(tenant)).toEqual({ d: false });
  });

  it("flips to OFF are atomic with the policy write: no pending window even with a zero budget, a failing batch path or a tiny batch size", async () => {
    const tenant = randomUUID();
    for (let i = 0; i < 5; i++) await insertDoc(tenant, "code", `k-${i}`, "k");
    for (let i = 0; i < 3; i++) await insertDoc(tenant, "code", `free-${i}`, "free");
    await insertDoc(tenant, "code", "allowed", "allowed");
    await store.set(tenant, "code", "allowed", { llmEnrichment: true });
    const hostile = new PgContainerIndexingPolicyStore(pools, tenantResolver, { stampBatchSize: 1, stampBudgetMs: 0, onStampError: () => {} });
    hostile.stampBatch = async () => {
      throw new Error("batch path must not be used for OFF");
    };

    expect(await hostile.set(tenant, "code", "k", { llmEnrichment: false })).toMatchObject({ stampsPending: false });
    expect(await hostile.setTenantDefault(tenant, false)).toEqual({ llmEnrichmentDefault: false, stampsPending: false });
    expect(await hostile.delete(tenant, "code", "allowed")).toEqual({ stampsPending: false });

    expect(Object.values(await flags(tenant)).some(Boolean)).toBe(false);
  });

  it("clears ingest_fingerprint only on rows flipped ON (set, delete, tenant default); a flip OFF keeps it; matching rows are untouched", async () => {
    const tenant = randomUUID();
    const fp = async (id: string): Promise<string | null> => {
      const { rows } = await setupClient.query("SELECT ingest_fingerprint FROM documents WHERE tenant_id = $1 AND source_id = $2", [tenant, id]);
      return rows[0].ingest_fingerprint;
    };
    const reset = () => setupClient.query("UPDATE documents SET ingest_fingerprint = 'fp' WHERE tenant_id = $1", [tenant]);
    for (const id of ["a", "b", "c"]) await insertDoc(tenant, "code", id, id === "c" ? "other" : "k");
    await reset();

    await store.set(tenant, "code", "k", { llmEnrichment: false }); // a, b flip OFF: no re-ingest needed
    expect(await flags(tenant)).toEqual({ a: false, b: false, c: true });
    expect([await fp("a"), await fp("b"), await fp("c")]).toEqual(["fp", "fp", "fp"]);

    await store.delete(tenant, "code", "k"); // back to default true: a, b flip ON
    expect([await fp("a"), await fp("b"), await fp("c")]).toEqual([null, null, "fp"]);

    await reset();
    await store.setTenantDefault(tenant, false); // all three flip OFF
    expect([await fp("a"), await fp("c")]).toEqual(["fp", "fp"]);

    await store.setTenantDefault(tenant, true); // all three flip ON
    expect([await fp("a"), await fp("c")]).toEqual([null, null]);
  });

  it("MERGES a partial set(): layer2-only keeps a saved llmEnrichment=false (the exposure scenario); explicit null clears; booleans set", async () => {
    const tenant = randomUUID();
    await insertDoc(tenant, "code", "d", "k");
    await store.set(tenant, "code", "k", { llmEnrichment: false });
    expect(await flags(tenant)).toEqual({ d: false });

    const { policy } = await store.set(tenant, "code", "k", { layer2Enabled: true });
    expect(policy).toMatchObject({ llmEnrichment: false, layer2Enabled: true, layer4Enabled: null });
    expect(await flags(tenant)).toEqual({ d: false }); // still protected
    expect((await store.resolve({ tenantId: tenant, source: "code", containerKey: "k" })).llmEnrichment).toBe(false);

    const cleared = await store.set(tenant, "code", "k", { llmEnrichment: null });
    expect(cleared.policy).toMatchObject({ llmEnrichment: null, layer2Enabled: true });
    expect(await flags(tenant)).toEqual({ d: true }); // inherits the tenant default (true)

    const set = await store.set(tenant, "code", "k", { layer4Enabled: false, layer2Enabled: false });
    expect(set.policy).toMatchObject({ llmEnrichment: null, layer2Enabled: false, layer4Enabled: false });
  });

  it("deletes the row (and re-stamps to the inherited value) when a merge leaves all three overrides NULL; an all-null creation stores nothing", async () => {
    const tenant = randomUUID();
    await insertDoc(tenant, "code", "d", "k");
    await store.set(tenant, "code", "k", { llmEnrichment: false });
    expect(await flags(tenant)).toEqual({ d: false });

    const result = await store.set(tenant, "code", "k", { llmEnrichment: null });
    expect(result.policy).toBeNull();
    expect(await store.get(tenant, "code", "k")).toBeNull();
    expect(await flags(tenant)).toEqual({ d: true });

    expect((await store.set(tenant, "code", "never", { layer2Enabled: null })).policy).toBeNull();
    expect(await store.list(tenant)).toEqual([]);
  });

  it("an all-null creation never counts against the cap", async () => {
    const tenant = randomUUID();
    const capped = new PgContainerIndexingPolicyStore(pools, tenantResolver, { maxPoliciesPerTenant: 1 });
    await capped.set(tenant, "code", "k0", { llmEnrichment: false });
    await expect(capped.set(tenant, "code", "k1", { llmEnrichment: null })).resolves.toMatchObject({ policy: null });
  });

  it("countStampedForContainer counts exactly one (source, container) and agrees with the per-pair counts", async () => {
    const tenant = randomUUID();
    for (const [id, key] of [["a", "k"], ["b", "k"], ["c", "other"]] as const) await insertDoc(tenant, "code", id, key);
    await insertDoc(tenant, "slack", "s", "k");
    expect(await store.countStampedForContainer(tenant, "code", " k ")).toBe(2);
    expect(await store.countStampedForContainer(tenant, "code", "nope")).toBe(0);
    const pairs = await store.countStampedForContainers(tenant, [{ source: "code", containerKey: "k" }, { source: "code", containerKey: "nope" }]);
    expect(pairs).toEqual([{ source: "code", containerKey: "k", documentCount: 2 }, { source: "code", containerKey: "nope", documentCount: 0 }]);
    expect(await store.countStampedForContainers(tenant, [])).toEqual([]);
  });

  it("resolve() reads the container row, tenant default and tenant layer 2/4 override in one statement, falling back to the source default", async () => {
    const tenant = randomUUID();
    const queries: string[] = [];
    const spy = new Proxy(pool, {
      get(target, prop, receiver) {
        if (prop !== "connect") return Reflect.get(target, prop, receiver);
        return async () => {
          const client = await target.connect();
          const original = client.query.bind(client) as (...args: unknown[]) => unknown;
          (client as unknown as { query: unknown }).query = (sql: unknown, ...rest: unknown[]) => {
            if (typeof sql === "string") queries.push(sql);
            return original(sql, ...rest);
          };
          return client;
        };
      },
    });
    const spied = new PgContainerIndexingPolicyStore({ default: spy } as unknown as TenantPoolMap, tenantResolver);

    // No rows at all: source default for code (layer2 off) and tenant default true.
    const none = await spied.resolve({ tenantId: tenant, source: "code", containerKey: "k", language: "typescript" });
    expect(none).toMatchObject({ llmEnrichment: true, layer2Enabled: false, layer4Enabled: true });
    const touching = queries.filter((q) => /container_indexing_policy|tenant_indexing_default|enrichment_layer_config/.test(q));
    expect(touching).toHaveLength(1); // one statement, not three round trips
    expect(touching[0]).toMatch(/container_indexing_policy[\s\S]*enrichment_layer_config/);
    expect(touching[0]).toMatch(/tenant_indexing_default/);

    // Tenant layer override row + container override + tenant default.
    await setupClient.query("INSERT INTO enrichment_layer_config (tenant_id, source, layer2_enabled, layer4_enabled) VALUES ($1, 'code', true, false)", [tenant]);
    await store.setTenantDefault(tenant, true);
    expect(await store.resolve({ tenantId: tenant, source: "code", containerKey: "k", language: "typescript" })).toMatchObject({ llmEnrichment: true, layer2Enabled: true, layer4Enabled: false });
    await store.set(tenant, "code", "k", { llmEnrichment: false });
    expect(await store.resolve({ tenantId: tenant, source: "code", containerKey: "k" })).toMatchObject({ llmEnrichment: false, layer2Enabled: false });
    // Key-less document: matches no policy row.
    expect((await store.resolve({ tenantId: tenant, source: "code" })).llmEnrichment).toBe(true);
  });

  it("parity: RESOLVE_SQL's tenant layer 2/4 equals PgEnrichmentLayerConfigStore.resolve for several (source, language, row present/absent) cases", async () => {
    const reference = new PgEnrichmentLayerConfigStore(pools, tenantResolver);
    const tenant = randomUUID();
    const cases: Array<[string, string | null | undefined]> = [
      ["code", "typescript"], ["code", "klingon"], ["code", null], ["code", undefined], ["slack", undefined], ["confluence", null], ["github", "go"],
    ];
    const check = async (label: string) => {
      for (const [source, language] of cases) {
        const expected = await reference.resolve(tenant, source, language);
        const actual = await store.resolve({ tenantId: tenant, source, containerKey: "none", language });
        expect({ label, source, language, l2: actual.layer2Requested, l4: actual.layer4Requested }).toEqual({
          label, source, language, l2: expected.layer2Enabled, l4: expected.layer4Enabled,
        });
      }
    };
    await check("no rows");
    for (const [source, l2, l4] of [["code", true, false], ["slack", false, false], ["github", false, true]] as const) {
      await setupClient.query("INSERT INTO enrichment_layer_config (tenant_id, source, layer2_enabled, layer4_enabled) VALUES ($1, $2, $3, $4)", [tenant, source, l2, l4]);
    }
    await check("override rows");
  });

  it("caps the stamped-container suggestion list at MAX_STAMPED_CONTAINERS and flags truncation; per-container counts are bounded", async () => {
    const tenant = randomUUID();
    await setupClient.query(
      "INSERT INTO documents (tenant_id, source, source_id, content, container_key) SELECT $1, 'code', 'd' || g, 'x', 'c' || lpad(g::text, 4, '0') FROM generate_series(1, $2::int) g",
      [tenant, MAX_STAMPED_CONTAINERS + 5],
    );
    const { containers, truncated } = await store.listStampedContainers(tenant);
    expect(containers).toHaveLength(MAX_STAMPED_CONTAINERS);
    expect(truncated).toBe(true);
    expect(containers[0]).toEqual({ source: "code", containerKey: "c0001", documentCount: 1 });
  });

  it("the admin count queries are served by indexes (EXPLAIN: partial idx_documents_unstamped and idx_documents_container_policy, no Seq Scan on documents)", async () => {
    const tenant = randomUUID();
    await setupClient.query(
      "INSERT INTO documents (tenant_id, source, source_id, content, container_key) SELECT $1, 'code', 's' || g, 'x', CASE WHEN g <= 5 THEN NULL ELSE 'k' || (g % 50) END FROM generate_series(1, 20000) g",
      [tenant],
    );
    await setupClient.query("ANALYZE documents");
    const plan = async (sql: string, params: unknown[]) =>
      (await setupClient.query(`EXPLAIN ${sql}`, params)).rows.map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n");

    const unstamped = await plan(COUNT_UNSTAMPED_BY_SOURCE_SQL, [tenant]);
    expect(unstamped).toMatch(/idx_documents_unstamped/);
    expect(unstamped).not.toMatch(/Seq Scan on documents/);

    const pairs = await plan(COUNT_STAMPED_FOR_PAIRS_SQL, [tenant, ["code"], ["k1"]]);
    expect(pairs).toMatch(/idx_documents_container_policy/);
    expect(pairs).not.toMatch(/Seq Scan on documents/);
    expect(await store.countUnstampedBySource(tenant)).toEqual({ code: 5 });
  });

  it("stamps a padded document key via the trimmed-key policy and normalises on write", async () => {
    const tenant = randomUUID();
    await insertDoc(tenant, "code", "d", "foo");
    await store.set(tenant, "code", "  foo ", { llmEnrichment: false });
    expect(await flags(tenant)).toEqual({ d: false });
  });

  it("enforces the per-tenant cap atomically: concurrent creations at cap-1 admit exactly one; updates still pass", async () => {
    const tenant = randomUUID();
    const capped = new PgContainerIndexingPolicyStore(pools, tenantResolver, { maxPoliciesPerTenant: 3 });
    await capped.set(tenant, "code", "k0", { llmEnrichment: false });
    await capped.set(tenant, "code", "k1", { llmEnrichment: false });

    const results = await Promise.allSettled(
      ["k2", "k3", "k4", "k5"].map((k) => capped.set(tenant, "code", k, { llmEnrichment: false })),
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((x) => x.status === "rejected")) {
      expect((r as PromiseRejectedResult).reason).toMatchObject({ code: "CONTAINER_POLICY_LIMIT", limit: 3 });
    }
    expect(await capped.list(tenant)).toHaveLength(3);
    await expect(capped.set(tenant, "code", "k0", { llmEnrichment: true })).resolves.toBeDefined();
  });
});
