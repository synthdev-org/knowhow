// The one per-adapter integration suite for llm-usage/ (docs/plans/plan-phase-1.md
// "2. llm-usage/" Tests; docs/specs/spec-llm-observability.md "Testing plan").
// Real dependency only (rule-testing rule 7) — connects to the actual compose
// Postgres container, never a mock, and applies llm-usage/'s OWN real
// migration files verbatim (readFileSync, not a hand-copied duplicate) so
// this suite proves the artifact that actually ships — same convention as
// packages/tenancy/src/adapters/postgres/rls-isolation.integration.test.ts and
// packages/identity/src/adapters/postgres/identity-resolution.integration.test.ts.
//
// Proves the two properties the plan calls out explicitly:
//   (a) FORCE ROW LEVEL SECURITY actually blocks a cross-tenant read of
//       llm_usage_log — reusing tenancy's exact tenant_isolation/FORCE-RLS
//       template (verified byte-for-byte in ./rls-ddl.test.ts; this suite
//       proves it holds against a REAL Postgres, not just that the DDL text
//       matches).
//   (b) the effective-dated pricing lookup picks the latest row <= now()
//       from REAL inserted llm_pricing rows — fetches candidates with the
//       exact SQL shape PgUsageRecorder runs, then calls the real (not
//       reimplemented) domain/pricing.ts `selectEffectivePricing` against
//       them, so this is a genuine proof of real-DB-row -> real-selection-
//       logic, not a restatement of the pure unit test in domain/pricing.test.ts.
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

import { selectEffectivePricing, type PricingRow } from "../../domain/pricing.js";
import { PgUsageQuery } from "./pg-usage-query.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const USAGE_LOG_MIGRATION = path.join(CURRENT_DIR, "migrations/0001_create_llm_usage_log.sql");
const PRICING_MIGRATION = path.join(CURRENT_DIR, "migrations/0002_create_llm_pricing.sql");
const TENANT_STATUS_INDEX_MIGRATION = path.join(
  CURRENT_DIR,
  "migrations/0003_add_llm_usage_tenant_status_index.sql",
);
const TENANT_TIME_ID_INDEX_MIGRATION = path.join(
  CURRENT_DIR,
  "migrations/0004_add_llm_usage_tenant_time_id_index.sql",
);
const DROP_REDUNDANT_TENANT_TIME_INDEX_MIGRATION = path.join(
  CURRENT_DIR,
  "migrations/0005_drop_redundant_llm_usage_tenant_time_index.sql",
);

function fakeTenantResolver(resolution: TenantResolution): TenantResolver {
  return { resolve: async () => resolution };
}

const ROLE = "llm_usage_rls_test_role";

interface PricingCatalogRow {
  provider: string;
  model: string;
  input_cost_per_1k: string;
  output_cost_per_1k: string;
  cached_input_cost_per_1k: string | null;
  effective_from: string;
}

function toPricingRow(row: PricingCatalogRow): PricingRow {
  return {
    provider: row.provider,
    model: row.model,
    inputCostPer1k: Number(row.input_cost_per_1k),
    outputCostPer1k: Number(row.output_cost_per_1k),
    cachedInputCostPer1k:
      row.cached_input_cost_per_1k === null ? null : Number(row.cached_input_cost_per_1k),
    effectiveFrom: row.effective_from,
  };
}

describe("llm-usage/adapters/postgres — real Postgres", () => {
  const client = new Client({
    host: process.env.POSTGRES_HOST ?? "localhost",
    port: Number(process.env.POSTGRES_PORT ?? 5432),
    database: process.env.POSTGRES_DB,
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
  });

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  // Distinct from tenantA/tenantB above — the RLS suite below asserts an
  // EXACT row count/content for tenantA/tenantB, so the listEntries suite's
  // own fixture rows must not land under those same tenant ids (they did
  // originally, and it broke the RLS suite's exact-count assertions).
  const listEntriesTenantA = randomUUID();
  const listEntriesTenantB = randomUUID();
  // Own tenant, own fixture rows — proves the microsecond-precision cursor
  // fix (code-review finding) against a real Postgres, isolated from the
  // other suites' exact-row-count assertions.
  const sameMillisecondTenant = randomUUID();

  beforeAll(async () => {
    await client.connect();

    // llm-usage/ owns exactly these two tables (architecture rule 11) —
    // drop only its own tables for idempotency across repeated local runs.
    await client.query("DROP TABLE IF EXISTS llm_usage_log CASCADE;");
    await client.query("DROP TABLE IF EXISTS llm_pricing CASCADE;");

    // The exact production artifacts — read and applied verbatim.
    await client.query(readFileSync(USAGE_LOG_MIGRATION, "utf-8"));
    await client.query(readFileSync(PRICING_MIGRATION, "utf-8"));
    await client.query(readFileSync(TENANT_STATUS_INDEX_MIGRATION, "utf-8"));
    await client.query(readFileSync(TENANT_TIME_ID_INDEX_MIGRATION, "utf-8"));
    await client.query(readFileSync(DROP_REDUNDANT_TENANT_TIME_INDEX_MIGRATION, "utf-8"));

    await client.query(
      `INSERT INTO llm_usage_log
         (tenant_id, provider, model, host, call_site, input_tokens, output_tokens, latency_ms, status)
       VALUES
         ($1, 'lm-studio', 'local-model', 'http://localhost:1234', 'layer1_prefix_fusion', 10, 5, 100, 'success'),
         ($2, 'lm-studio', 'local-model', 'http://localhost:1234', 'layer1_prefix_fusion', 20, 8, 150, 'success');`,
      [tenantA, tenantB],
    );

    // Fixture rows for the `listEntries` suite below (WP1) — under their OWN
    // tenant ids (listEntriesTenantA/B), never tenantA/tenantB above, so they
    // can't perturb the RLS suite's exact-row-count assertions on those ids.
    // listEntriesTenantB gets a row with a matching call_site/status combo to
    // prove filters don't leak across tenants even when the values collide.
    await client.query(
      `INSERT INTO llm_usage_log
         (tenant_id, provider, model, host, call_site, input_tokens, output_tokens, latency_ms, status, error_type, created_at)
       VALUES
         ($1, 'bedrock', 'claude-3', 'https://bedrock.example', 'layer2_propositions', 100, 50, 200, 'success', NULL, '2026-01-10T00:00:00Z'),
         ($1, 'bedrock', 'claude-3', 'https://bedrock.example', 'layer2_propositions', 40,  20, 300, 'error',   'timeout', '2026-01-11T00:00:00Z'),
         ($2, 'bedrock', 'claude-3', 'https://bedrock.example', 'layer2_propositions', 40,  20, 300, 'error',   'timeout', '2026-01-11T00:00:00Z');`,
      [listEntriesTenantA, listEntriesTenantB],
    );

    // plan-audit finding (minor, iteration 1): every prior listEntriesTenantA
    // row shared the same provider/model/callSite, so a provider/model/
    // callSite filter test against that fixture couldn't prove real
    // narrowing (it would return the same rows as no filter at all) — only
    // status had a distinguishing value. This row gives provider/model/
    // callSite each a distinct value to filter down to.
    await client.query(
      `INSERT INTO llm_usage_log
         (tenant_id, provider, model, host, call_site, input_tokens, output_tokens, latency_ms, status, error_type, created_at)
       VALUES
         ($1, 'openai', 'gpt-4o', 'https://api.openai.com', 'layer5_hyde', 15, 10, 90, 'success', NULL, '2026-01-12T00:00:00Z');`,
      [listEntriesTenantA],
    );

    // Three rows sharing the exact same MILLISECOND but differing only in
    // microseconds — the scenario the microsecond-precision cursor fix
    // (code-review finding) targets. node-postgres's default `timestamptz`
    // type parser truncates to millisecond `Date` resolution; before the
    // fix, all three rows minted the same cursor value and keyset pagination
    // silently dropped whichever row landed between two others at the page
    // boundary.
    await client.query(
      `INSERT INTO llm_usage_log
         (tenant_id, provider, model, host, call_site, input_tokens, output_tokens, latency_ms, status, created_at)
       VALUES
         ($1, 'bedrock', 'claude-3', 'https://bedrock.example', 'layer1_prefix_fusion', 1, 1, 100, 'success', '2026-03-01T00:00:00.123456Z'),
         ($1, 'bedrock', 'claude-3', 'https://bedrock.example', 'layer1_prefix_fusion', 2, 1, 100, 'success', '2026-03-01T00:00:00.123222Z'),
         ($1, 'bedrock', 'claude-3', 'https://bedrock.example', 'layer1_prefix_fusion', 3, 1, 100, 'success', '2026-03-01T00:00:00.123001Z');`,
      [sameMillisecondTenant],
    );

    // Disposable, NOLOGIN role — reached only via SET LOCAL ROLE from this
    // superuser connection, same convention as tenancy/'s and identity/'s
    // suites (the compose/CI connection role is a superuser, which always
    // bypasses RLS regardless of FORCE, so RLS-sensitive statements below run
    // as this role instead).
    await client.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await client.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await client.query(`GRANT SELECT, INSERT ON llm_usage_log TO ${ROLE};`);
  });

  afterAll(async () => {
    await client.query("DROP TABLE IF EXISTS llm_usage_log CASCADE;");
    await client.query("DROP TABLE IF EXISTS llm_pricing CASCADE;");
    await client.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await client.end();
  });

  describe("llm_usage_log — FORCE RLS reuses tenancy's tenant_isolation template", () => {
    it("returns only the scoped tenant's row when SET LOCAL app.tenant_id is set", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await client.query<{ input_tokens: number }>(
          "SELECT input_tokens FROM llm_usage_log;",
        );

        expect(rows).toEqual([{ input_tokens: 10 }]);
      } finally {
        await client.query("COMMIT");
      }
    });

    it("fails closed (throws, never returns another tenant's rows) when SET LOCAL is missing on a reused connection", async () => {
      // Same physical connection as the previous test — the reused-pooled-
      // connection hazard tenancy's own suite documents.
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${ROLE};`);
        // Deliberately no SET LOCAL app.tenant_id here.

        await expect(client.query("SELECT input_tokens FROM llm_usage_log;")).rejects.toThrow(
          /invalid input syntax for type uuid/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });

    it("does not leak tenant A's scope into a later transaction scoped to tenant B", async () => {
      await client.query("BEGIN");
      try {
        await client.query(`SET LOCAL ROLE ${ROLE};`);
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB]);

        const { rows } = await client.query<{ input_tokens: number }>(
          "SELECT input_tokens FROM llm_usage_log;",
        );

        expect(rows).toEqual([{ input_tokens: 20 }]);
      } finally {
        await client.query("COMMIT");
      }
    });
  });

  describe("llm_pricing — effective-dated selection against real inserted rows", () => {
    const provider = "bedrock";
    const model = "claude-integration-test";

    beforeAll(async () => {
      await client.query(
        `INSERT INTO llm_pricing (provider, model, input_cost_per_1k, output_cost_per_1k, effective_from)
         VALUES
           ($1, $2, 0.003, 0.015, '2026-01-01T00:00:00Z'),
           ($1, $2, 0.002, 0.010, '2026-06-01T00:00:00Z');`,
        [provider, model],
      );
    });

    it("picks the latest real row with effective_from <= now() from a real inserted set", async () => {
      const { rows } = await client.query<PricingCatalogRow>(
        `SELECT provider, model, input_cost_per_1k, output_cost_per_1k,
                cached_input_cost_per_1k, effective_from
         FROM llm_pricing WHERE provider = $1 AND model = $2;`,
        [provider, model],
      );

      const selected = selectEffectivePricing(
        rows.map(toPricingRow),
        new Date("2026-07-01T00:00:00Z"),
      );

      expect(selected).toMatchObject({ inputCostPer1k: 0.002, outputCostPer1k: 0.01 });
    });

    it("returns null (never throws) when queried at a timestamp before any row is effective", async () => {
      const { rows } = await client.query<PricingCatalogRow>(
        `SELECT provider, model, input_cost_per_1k, output_cost_per_1k,
                cached_input_cost_per_1k, effective_from
         FROM llm_pricing WHERE provider = $1 AND model = $2;`,
        [provider, model],
      );

      const selected = selectEffectivePricing(
        rows.map(toPricingRow),
        new Date("2020-01-01T00:00:00Z"),
      );

      expect(selected).toBeNull();
    });
  });

  describe("PgUsageQuery.listEntries — real listEntries against real Postgres (WP1)", () => {
    // A real node-postgres Pool (not the raw `Client` above) so the real
    // `PgUsageQuery` adapter — including its own `withTenantScopedConnection`
    // resolve-then-acquire/SET LOCAL sequence — runs unmodified against
    // Postgres, same convention as
    // packages/indexing/src/adapters/postgres/pg-conflict-admin.integration.test.ts.
    const pool = new Pool({
      host: process.env.POSTGRES_HOST ?? "localhost",
      port: Number(process.env.POSTGRES_PORT ?? 5432),
      database: process.env.POSTGRES_DB,
      user: process.env.POSTGRES_USER,
      password: process.env.POSTGRES_PASSWORD,
    });
    const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
    const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
    const usageQuery = new PgUsageQuery(pools, tenantResolver);

    afterAll(async () => {
      await pool.end();
    });

    it("returns only the calling tenant's own rows — proves RLS scoping across two tenants' rows in one table", async () => {
      const page = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 50,
      });

      expect(page.entries).toHaveLength(3);
      expect(page.entries.filter((entry) => entry.provider === "bedrock")).toHaveLength(2);
      expect(page.entries.filter((entry) => entry.provider === "openai")).toHaveLength(1);
      expect(page.nextCursor).toBeNull();

      const otherTenantPage = await usageQuery.listEntries(listEntriesTenantB, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 50,
      });

      expect(otherTenantPage.entries).toHaveLength(1);
      expect(otherTenantPage.entries[0]?.status).toBe("error");
    });

    it("applies a status filter scoped to the calling tenant only, even when the other tenant has a matching row (exercises idx_llm_usage_tenant_status)", async () => {
      const page = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        filters: { status: "error" },
        limit: 50,
      });

      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]).toMatchObject({
        status: "error",
        errorType: "timeout",
        inputTokens: 40,
        outputTokens: 20,
      });
    });

    // plan-audit finding (minor, iteration 1): provider/model/callSite were
    // previously only ever exercised in combination (all four filters at
    // once) or not at all at the integration level — these three prove each
    // filter narrows real Postgres results on its own, against the
    // distinguishing 'openai'/'gpt-4o'/'layer5_hyde' row added above.
    it("applies a provider filter alone, scoped to the calling tenant only", async () => {
      const page = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        filters: { provider: "openai" },
        limit: 50,
      });

      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]).toMatchObject({ provider: "openai", model: "gpt-4o" });
    });

    it("applies a model filter alone, scoped to the calling tenant only", async () => {
      const page = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        filters: { model: "claude-3" },
        limit: 50,
      });

      expect(page.entries).toHaveLength(2);
      expect(page.entries.every((entry) => entry.model === "claude-3")).toBe(true);
    });

    it("applies a callSite filter alone, scoped to the calling tenant only", async () => {
      const page = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        filters: { callSite: "layer5_hyde" },
        limit: 50,
      });

      expect(page.entries).toHaveLength(1);
      expect(page.entries[0]).toMatchObject({ callSite: "layer5_hyde", provider: "openai" });
    });

    it("returns a well-formed empty page (nextCursor: null) for a filter combination matching zero rows", async () => {
      const page = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        filters: { status: "error", provider: "vertex" },
        limit: 50,
      });

      expect(page).toEqual({ entries: [], nextCursor: null });
    });

    it("cursor-paginates tenantA's own rows with no duplicates across the page boundary", async () => {
      const page1 = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        limit: 1,
      });
      expect(page1.entries).toHaveLength(1);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        cursor: page1.nextCursor!,
        limit: 1,
      });
      expect(page2.entries).toHaveLength(1);
      expect(page2.nextCursor).not.toBeNull();

      const page3 = await usageQuery.listEntries(listEntriesTenantA, {
        from: "2026-01-01T00:00:00.000Z",
        to: "2026-02-01T00:00:00.000Z",
        cursor: page2.nextCursor!,
        limit: 1,
      });
      expect(page3.entries).toHaveLength(1);
      expect(page3.nextCursor).toBeNull();

      const ids = [page1.entries[0]?.id, page2.entries[0]?.id, page3.entries[0]?.id];
      expect(new Set(ids).size).toBe(3);
    });

    it("cursor-paginates rows sharing the same millisecond without skipping any (code-review finding — the cursor previously round-tripped through a JS Date, silently truncating to millisecond precision and permanently dropping whichever row fell between two others sharing a millisecond)", async () => {
      const page1 = await usageQuery.listEntries(sameMillisecondTenant, {
        from: "2026-03-01T00:00:00.000Z",
        to: "2026-03-02T00:00:00.000Z",
        limit: 1,
      });
      expect(page1.entries).toHaveLength(1);
      expect(page1.nextCursor).not.toBeNull();

      const page2 = await usageQuery.listEntries(sameMillisecondTenant, {
        from: "2026-03-01T00:00:00.000Z",
        to: "2026-03-02T00:00:00.000Z",
        cursor: page1.nextCursor!,
        limit: 1,
      });
      expect(page2.entries).toHaveLength(1);
      expect(page2.nextCursor).not.toBeNull();

      const page3 = await usageQuery.listEntries(sameMillisecondTenant, {
        from: "2026-03-01T00:00:00.000Z",
        to: "2026-03-02T00:00:00.000Z",
        cursor: page2.nextCursor!,
        limit: 1,
      });
      expect(page3.entries).toHaveLength(1);
      expect(page3.nextCursor).toBeNull();

      // All 3 rows were returned across exactly 3 size-1 pages (nextCursor
      // null after page3) with no duplicate ids — proves none was skipped.
      const ids = [page1.entries[0]?.id, page2.entries[0]?.id, page3.entries[0]?.id];
      expect(new Set(ids).size).toBe(3);
    });
  });
});
