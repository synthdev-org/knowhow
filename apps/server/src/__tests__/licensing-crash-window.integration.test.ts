// The crash-window safety net, proven against real Postgres on BOTH sides
// (docs/plans/plan-deliver-licensing.md §9's "`RegisterAccount` crash window
// ↔ reconciliation alert" row, Phase 3; spec-licensing.md Decision 4's
// `licensing_tenant_state_missing_total` metric and Decision 5's accepted
// crash-window edge case).
//
// WHAT THIS COVERS, AND WHAT IT DELIBERATELY DOES NOT. §8.5's pass-3 split
// narrowed this scenario into two halves:
//   - Half 1 — the DECISION: what `RegisterAccount` does when `grantTrial`
//     rejects (completes anyway, does not roll back the committed
//     tenant/user, logs rather than silently swallowing). That is a unit
//     test against a faked writer and already lives in
//     packages/accounts/src/app/register-account.test.ts. It is NOT
//     re-simulated here — re-testing it against real Postgres would be the
//     "integration tests duplicating unit-test assertions" red flag
//     rule-testing.md names.
//   - Half 2 — the ALERT, this file: a real `tenancy.tenant` row that got
//     past the one-hour window with no matching `licensing.tenant_state`
//     row is actually flagged by the real reconciliation job, wired to real
//     adapters on both sides of the module boundary.
//
// INTEGRATION, NOT E2E (rule-testing rule 7 vs. rule 8), and named
// accordingly: the crash this exercises is by definition a state no public
// entry point can produce — `RegisterAccount` always calls `grantTrial`
// after committing the tenant, so the only way to reach "tenant committed,
// entitlement never written" is to write the `tenancy.tenant` row directly,
// exactly as a process killed between those two steps would leave it. Every
// dependency is real (rule 7): real Postgres, real `PgTenantLister`, real
// `PostgresTenantStateAuditor`, real `TenantEntitlementWriterImpl` /
// `PostgresTenantLicenseStore`, and the real
// `TenantEntitlementReconciliation` job apps/server/src/main.ts's d.15
// composes. The only injected seam is `onOrphanedTenant` — a callback the
// job's own contract requires the composition root to supply (it exists so
// the job never imports @opentelemetry/api), so capturing it here is
// observing the job's real output, not stubbing a collaborator.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { randomUUID } from "node:crypto";

import {
  PostgresTenantLicenseStore,
  SYSTEM_CLOCK as LICENSING_SYSTEM_CLOCK,
  TenantEntitlementWriterImpl,
  PostgresTenantStateAuditor,
} from "@knowhow/licensing";
import { PgTenantLister, type TenantSummary } from "@knowhow/tenancy";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runMigrations } from "../bootstrap/migrate.js";
import { TenantEntitlementReconciliation } from "../jobs/tenant-entitlement-reconciliation.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

/** spec-licensing.md Decision 4: "a tenancy.tenant row older than one hour
 * with no matching row" — the same value main.ts's d.15 passes. */
const MIN_AGE_MS = 60 * 60 * 1000;
const TRIAL_DURATION_MS = 14 * 24 * 60 * 60 * 1000;

describe("licensing crash window — the real reconciliation job flags a real orphaned tenancy.tenant row", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  // Seeded in beforeAll; see each insert's own comment for what it stands in
  // for.
  const crashedTenantId = randomUUID();
  const healthyTenantId = randomUUID();
  const youngTenantId = randomUUID();

  const orphansReported: Array<{ tenant: TenantSummary; ageBucket: string }> = [];

  let reconciliation: TenantEntitlementReconciliation;
  let entitlementWriter: TenantEntitlementWriterImpl;

  async function insertTenant(id: string, label: string, ageMs: number): Promise<void> {
    // Raw INSERT rather than tenancy/'s own `PgTenantProvisioner`: this
    // suite must control `created_at` (the provisioner always defaults it to
    // now()), and the whole point of the scenario is a half-finished write
    // no use case can produce. See this file's header for why that is
    // legitimate here and would not be in an E2E.
    await setupClient.query(
      "INSERT INTO tenancy.tenant (id, key, name, created_at) VALUES ($1, $2, $3, now() - ($4 || ' milliseconds')::interval);",
      [id, `crash-window-${label}-${id}`, `Crash Window ${label}`, String(ageMs)],
    );
  }

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    // The same defensive reset every suite in this repo that calls the real,
    // tracked `runMigrations` performs — see support/schema-reset.ts for the
    // full rationale, and m4-management-plane.e2e.test.ts for the identical
    // public-schema companion drops (schema-reset.ts's own "NOT covered
    // here" note).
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
    await runMigrations(setupClient);

    // THE CRASH WINDOW: `RegisterAccount`'s steps 1-3 committed (tenant row
    // exists) two hours ago, then the process died before step 4's
    // `grantTrial` — so no `licensing.tenant_state` row was ever written.
    await insertTenant(crashedTenantId, "crashed", 2 * 60 * 60 * 1000);
    // CONTROL 1: same age, but registration completed — its trial grant is
    // written below through the REAL writer, so it must never be reported.
    await insertTenant(healthyTenantId, "healthy", 2 * 60 * 60 * 1000);
    // CONTROL 2: no state row either, but only a minute old — inside the
    // one-hour window a registration still legitimately in flight occupies,
    // so it must never be reported (that window is precisely why Decision
    // 4 specifies a minimum age at all).
    await insertTenant(youngTenantId, "young", 60 * 1000);

    const tenantLicenseStore = new PostgresTenantLicenseStore(pool);
    entitlementWriter = new TenantEntitlementWriterImpl(pool, tenantLicenseStore);
    await entitlementWriter.grantTrial(healthyTenantId, new Date(Date.now() + TRIAL_DURATION_MS));

    reconciliation = new TenantEntitlementReconciliation({
      tenantLister: new PgTenantLister(pool),
      tenantStateAuditor: new PostgresTenantStateAuditor(pool),
      clock: LICENSING_SYSTEM_CLOCK,
      minAgeMs: MIN_AGE_MS,
      onOrphanedTenant: (tenant, ageBucket) => {
        orphansReported.push({ tenant, ageBucket });
      },
    });
  });

  afterAll(async () => {
    // Restores the "database ends empty" invariant every integration/E2E
    // suite in this repo relies on — symmetric with beforeAll above.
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

  it("reports the tenant left behind by a crash between the tenant commit and the trial grant, and only that one", async () => {
    await reconciliation.run();

    expect(orphansReported.map((reported) => reported.tenant.id)).toEqual([crashedTenantId]);
    // Decision 4's bucketed metric label — a two-hour-old tenant falls in
    // the first bucket.
    expect(orphansReported[0]?.ageBucket).toBe("1h-1d");
    expect(orphansReported[0]?.tenant.createdAt).toBeInstanceOf(Date);
  });

  it("stops reporting that tenant once the missed trial grant lands through the real TenantEntitlementWriter", async () => {
    // The heal: whatever eventually writes the entitlement (an operator, a
    // retry) goes through the same real writer registration would have. Runs
    // after the test above deliberately — the alert clearing is only
    // meaningful once it has been observed firing.
    orphansReported.length = 0;
    await entitlementWriter.grantTrial(crashedTenantId, new Date(Date.now() + TRIAL_DURATION_MS));

    await reconciliation.run();

    expect(orphansReported).toEqual([]);
  });
});
