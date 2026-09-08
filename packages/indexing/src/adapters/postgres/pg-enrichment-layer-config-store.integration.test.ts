// The per-adapter integration suite for `PgEnrichmentLayerConfigStore`
// (docs/plans/plan-improve-code-indexing.md Phase 2; docs/rules/rule-
// testing.md rule 7 — real dependency only, never a mock). Connects to the
// actual compose Postgres container and applies indexing/'s OWN real
// migration file (0016) verbatim, same convention as
// pg-reconciliation-source.integration.test.ts/pg-conflict-admin.
// integration.test.ts — `enrichment_layer_config` has no FK to any other
// table, so this suite needs no other migration in its list.
//
// Proves, per plan-improve-code-indexing.md Phase 2's own acceptance
// criteria:
//   1. `resolve()` returns the source-type default when no row exists.
//   2. `set()` then `resolve()`/`get()` round-trip an override.
//   3. `set()` with only `layer2Enabled` leaves an existing `layer4Enabled`
//      override untouched (proves the COALESCE-based upsert, not just its
//      intent).
//   4. Two concurrent `set()` calls for different fields against the same
//      (tenantId, source) both land (no lost update — proves the atomic
//      single-statement upsert actually closes the race).
//   5. MANDATORY cross-tenant RLS case (tenancy's Phase-1 template, reused
//      verbatim, same pattern pg-reconciliation-source.integration.test.ts's
//      own "fact_conflicts cross-tenant RLS" describe block uses) — proven
//      both via a raw-SQL query under a disposable, non-superuser role (the
//      real proof the POLICY itself blocks visibility, not just that the
//      adapter's own WHERE clause happens to filter correctly) and via the
//      adapter's own `resolve`/`get` methods for a second tenant.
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

import { PgEnrichmentLayerConfigStore } from "./pg-enrichment-layer-config-store.js";
import type { TenantPoolMap } from "./pg-pool.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = ["migrations/0016_create_enrichment_layer_config.sql"].map((p) => path.join(CURRENT_DIR, p));

const ROLE = "indexing_enrichment_layer_config_rls_test_role";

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

describe("indexing/adapters/postgres — PgEnrichmentLayerConfigStore against real Postgres", () => {
  const setupClient = new Client(PG_CONNECTION);
  const pool = new Pool(PG_CONNECTION);
  const pools: TenantPoolMap = { default: pool as unknown as TenantPoolMap["default"] };
  const tenantResolver = fakeTenantResolver({ ok: true, dbTarget: null });
  const store = new PgEnrichmentLayerConfigStore(pools, tenantResolver);

  beforeAll(async () => {
    await setupClient.connect();

    await setupClient.query("DROP TABLE IF EXISTS enrichment_layer_config CASCADE;");

    for (const migrationPath of MIGRATIONS) {
      await setupClient.query(readFileSync(migrationPath, "utf-8"));
    }

    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.query(`CREATE ROLE ${ROLE} NOLOGIN;`);
    await setupClient.query(`GRANT SELECT ON enrichment_layer_config TO ${ROLE};`);
  });

  afterAll(async () => {
    await setupClient.query("DROP TABLE IF EXISTS enrichment_layer_config CASCADE;");
    await setupClient.query(`DROP ROLE IF EXISTS ${ROLE};`);
    await setupClient.end();
    await pool.end();
  });

  describe("resolve()", () => {
    it("returns the source-type default ({false,false}) for source='code' when no row exists", async () => {
      const tenantID = randomUUID();

      const result = await store.resolve(tenantID, "code");

      expect(result).toEqual({ layer2Enabled: false, layer4Enabled: false });
    });

    it("returns the source-type default ({true,true}) for a non-code source when no row exists", async () => {
      const tenantID = randomUUID();

      const result = await store.resolve(tenantID, "confluence");

      expect(result).toEqual({ layer2Enabled: true, layer4Enabled: true });
    });

    // docs/plans/plan-code-ast-analysis.md Phase 3 — the widened `language`
    // parameter, no-override-row branch: language-tiered default applies.
    describe("widened language parameter — no override row", () => {
      it("returns layer4Enabled=true for source='code' when language is an AST-covered Tier 1 language", async () => {
        const tenantID = randomUUID();

        const result = await store.resolve(tenantID, "code", "typescript");

        expect(result).toEqual({ layer2Enabled: false, layer4Enabled: true });
      });

      it("returns layer4Enabled=false for source='code' when language is NOT AST-covered", async () => {
        const tenantID = randomUUID();

        const result = await store.resolve(tenantID, "code", "terraform");

        expect(result).toEqual({ layer2Enabled: false, layer4Enabled: false });
      });

      it("returns layer4Enabled=false for source='code' when language is omitted (backward-compatible 2-arg call)", async () => {
        const tenantID = randomUUID();

        const result = await store.resolve(tenantID, "code");

        expect(result).toEqual({ layer2Enabled: false, layer4Enabled: false });
      });

      it("a non-code source stays both-enabled regardless of language", async () => {
        const tenantID = randomUUID();

        const result = await store.resolve(tenantID, "confluence", "typescript");

        expect(result).toEqual({ layer2Enabled: true, layer4Enabled: true });
      });
    });

    // An explicit admin override row applies uniformly regardless of
    // language (PRD Decision 8) — the override branch is untouched by this
    // phase's language widening.
    describe("widened language parameter — override row present", () => {
      it("an explicit override row wins over the language-tiered default, even when language would otherwise default layer4 on", async () => {
        const tenantID = randomUUID();
        await store.set(tenantID, "code", { layer2Enabled: false, layer4Enabled: false });

        const result = await store.resolve(tenantID, "code", "typescript");

        expect(result).toEqual({ layer2Enabled: false, layer4Enabled: false });
      });

      it("an explicit override row wins over the language-tiered default, even when language would otherwise default layer4 off", async () => {
        const tenantID = randomUUID();
        await store.set(tenantID, "code", { layer2Enabled: true, layer4Enabled: true });

        const result = await store.resolve(tenantID, "code", "terraform");

        expect(result).toEqual({ layer2Enabled: true, layer4Enabled: true });
      });
    });
  });

  describe("set() then resolve()/get() — round-trip", () => {
    it("round-trips a full override through both resolve() and get()", async () => {
      const tenantID = randomUUID();

      const setResult = await store.set(tenantID, "code", { layer2Enabled: true, layer4Enabled: true });
      expect(setResult).toEqual({
        source: "code",
        layer2Enabled: true,
        layer4Enabled: true,
        layer2IsDefault: false,
        layer4IsDefault: false,
      });

      const resolved = await store.resolve(tenantID, "code");
      expect(resolved).toEqual({ layer2Enabled: true, layer4Enabled: true });

      const got = await store.get(tenantID, "code");
      expect(got).toEqual({
        source: "code",
        layer2Enabled: true,
        layer4Enabled: true,
        layer2IsDefault: false,
        layer4IsDefault: false,
      });
    });

    it("get() reports layer2IsDefault/layer4IsDefault true when no override row exists", async () => {
      const tenantID = randomUUID();

      const got = await store.get(tenantID, "code");

      expect(got).toEqual({
        source: "code",
        layer2Enabled: false,
        layer4Enabled: false,
        layer2IsDefault: true,
        layer4IsDefault: true,
      });
    });
  });

  describe("set() partial update — COALESCE-based upsert", () => {
    it("setting only layer2Enabled leaves an existing layer4Enabled override untouched", async () => {
      const tenantID = randomUUID();

      // Seed an explicit override for both fields first.
      await store.set(tenantID, "code", { layer2Enabled: true, layer4Enabled: true });

      // Now update ONLY layer2Enabled.
      const partialResult = await store.set(tenantID, "code", { layer2Enabled: false });

      expect(partialResult).toEqual({
        source: "code",
        layer2Enabled: false,
        // layer4Enabled must remain the previously-set override (true), NOT
        // reset to the source-type default (false) — this is what proves
        // the write is a genuine COALESCE-based partial upsert, not a
        // read-then-write that would have needed the caller to resupply it.
        layer4Enabled: true,
        layer2IsDefault: false,
        layer4IsDefault: false,
      });

      const resolved = await store.resolve(tenantID, "code");
      expect(resolved).toEqual({ layer2Enabled: false, layer4Enabled: true });
    });

    it("setting only layer4Enabled on a fresh (no prior row) tenant/source materializes the OTHER field at the source-type default", async () => {
      const tenantID = randomUUID();

      const result = await store.set(tenantID, "code", { layer4Enabled: true });

      expect(result).toEqual({
        source: "code",
        // layer2Enabled was never supplied and no row existed yet, so it
        // materializes at code's own default (false), not left `null`/
        // unset — the INSERT branch's COALESCE(requested, default).
        layer2Enabled: false,
        layer4Enabled: true,
        layer2IsDefault: false,
        layer4IsDefault: false,
      });
    });
  });

  describe("set() concurrency — no lost update", () => {
    it("two concurrent set() calls for different fields against the same (tenantId, source) both land", async () => {
      const tenantID = randomUUID();

      await Promise.all([
        store.set(tenantID, "code", { layer2Enabled: true }),
        store.set(tenantID, "code", { layer4Enabled: true }),
      ]);

      const resolved = await store.resolve(tenantID, "code");

      // Regardless of which write actually created the row and which one
      // hit the ON CONFLICT branch, BOTH fields must have landed true — a
      // read-then-write implementation racing these two calls could easily
      // lose one of them (whichever read stale data last wins), which the
      // single atomic UPSERT statement prevents by construction.
      expect(resolved).toEqual({ layer2Enabled: true, layer4Enabled: true });
    });
  });

  describe("cross-tenant RLS (mandatory) — reuses tenancy's Phase-1 template", () => {
    it("a raw query under a disposable non-superuser role sees only its own tenant's row (the policy itself, not just the adapter's WHERE clause)", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();

      await store.set(tenantA, "code", { layer2Enabled: true, layer4Enabled: true });
      await store.set(tenantB, "code", { layer2Enabled: false, layer4Enabled: false });

      await setupClient.query("BEGIN");
      try {
        await setupClient.query(`SET LOCAL ROLE ${ROLE};`);
        await setupClient.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);

        const { rows } = await setupClient.query<{ tenant_id: string }>(
          "SELECT tenant_id FROM enrichment_layer_config WHERE tenant_id IN ($1, $2);",
          [tenantA, tenantB],
        );

        expect(rows).toEqual([{ tenant_id: tenantA }]);
      } finally {
        await setupClient.query("COMMIT");
      }
    });

    it("a second tenant's resolve()/get() never sees the first tenant's override row", async () => {
      const tenantA = randomUUID();
      const tenantB = randomUUID();

      await store.set(tenantA, "code", { layer2Enabled: true, layer4Enabled: true });

      const resolvedB = await store.resolve(tenantB, "code");
      expect(resolvedB).toEqual({ layer2Enabled: false, layer4Enabled: false });

      const gotB = await store.get(tenantB, "code");
      expect(gotB).toEqual({
        source: "code",
        layer2Enabled: false,
        layer4Enabled: false,
        layer2IsDefault: true,
        layer4IsDefault: true,
      });
    });
  });
});
