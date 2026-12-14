// The TENTH system E2E (docs/plans/plan-complete-wiki.md Phase 6's own
// "Tests" subsection — "one new case (moved here from Phase 5 — see that
// phase's Tests section for why): seed a small KB fixture, invoke the real
// `wiki-admin-cli.ts export-confluence <tenantId>` command as a subprocess
// against Phase 5's fake Confluence server ... the actual public entry
// point, satisfying rule-testing rule 8"). Reclassified from Phase 5's own
// integration suite specifically because that suite called
// `RunConfluenceExport` directly rather than through a public entry point
// (`confluence-write-client.integration.test.ts`'s own header comment) —
// THIS file is what closes that gap: the real `wiki-admin-cli.ts` binary,
// spawned as a genuine child process (never `runWikiAdminCli` called
// in-process), driving the real use case, the real write client, and the
// real fake Confluence server's contract together.
//
// Real dependencies throughout (no fakes/mocks anywhere in this file):
//   - REAL Postgres 16 (docker compose `postgres` / `knowhow-postgres-1`).
//   - REAL `tenancy/`'s `PgTenantProvisioner`, REAL `wiki/`'s
//     `PgStructureStore`/`PgConfluenceExportConfigStore`, REAL
//     `WikiConfluenceExportCredentialCipher` (AES-256-GCM, real key).
//   - REAL `wiki/`'s fake-Confluence-server test helper
//     (`startFakeConfluenceServer`, Phase 5) — a genuine HTTP server bound to
//     127.0.0.1, not a scripted `fetch` stub.
//   - The REAL `wiki-admin-cli.ts` script, run as an actual child process via
//     `tsx` (the exact "wiki:admin" root script invocation), talking to the
//     fake Confluence server over a real TCP connection — proving the CLI's
//     own composition-root wiring (this phase's own deliverable) actually
//     works end to end, not just typechecks.
//
// Fixture scope (judgment call, mirrors this phase's own scope): the seeded
// KB fixture is two `hub`-kind pages (a parent + a child), which
// `GetPage`/`get-page.ts`'s own "hub/front_door carry no member-entity
// claims... synthesis skipped entirely" branch renders WITHOUT any
// search/app or enrichment/ call — exactly matching `wiki-admin-cli.ts`'s
// own `buildRunConfluenceExport` composition (its own doc comment: search/
// getRelated/pageSynthesizer are faked at the port boundary there, since
// this ops CLI has no real Embedder/QueryRewriter/PageSynthesizer/ChatModel
// wiring and none of that machinery is needed to prove THIS phase's actual
// new surface — the CLI command, the scheduler's sibling composition-root
// wiring, and RunConfluenceExport/the write client/the fake server's
// contract composing correctly).
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PgTenantProvisioner, PgTenantResolver, type TenantResolver } from "@knowhow/tenancy";
import {
  PgConfluenceExportConfigStore,
  PgStructureStore,
  WikiConfluenceExportCredentialCipher,
  startFakeConfluenceServer,
  type FakeConfluenceServer,
} from "@knowhow/wiki";

import { runMigrations } from "../bootstrap/migrate.js";
import {
  acquireSchemaResetLock,
  dropModuleSchemas,
  releaseSchemaResetLock,
  teardownStep,
} from "./support/schema-reset.js";

/**
 * A throwaway, self-signed TLS cert/key pair, generated once via the system
 * `openssl` binary (no new npm dependency for one test-only fixture). Needed
 * because `wiki-admin-cli.ts`'s real composition-root wiring always uses the
 * REAL, unmodified `isAllowedConfluenceBaseUrlInProduction` guard
 * (net-guards's `isAllowedHostInProduction`, whose `url.protocol !== "https:"`
 * check is unconditional — true even with `WIKI_CONFLUENCE_EXPORT_ALLOW_
 * PRIVATE_NETWORK=true`, see that file's own header comment) — so the fake
 * Confluence server must actually speak TLS for this E2E to exercise the
 * real CLI unmodified, not a weakened stand-in. The subprocess is told to
 * skip certificate-chain verification (`NODE_TLS_REJECT_UNAUTHORIZED=0`) —
 * scoped to this one throwaway child process's environment only, never the
 * parent test process or any production code path — since a self-signed
 * cert has no real CA to validate against; this only stands in for the
 * "handshake succeeds, protocol really is https" property the guard checks,
 * never for the private/loopback-range check (still exercised for real via
 * `WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK=true` below).
 */
function generateSelfSignedCert(): { cert: string; key: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "m10-confluence-export-tls-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    certPath,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
  ]);
  const cert = readFileSync(certPath, "utf-8");
  const key = readFileSync(keyPath, "utf-8");
  return { cert, key, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const SPACE_KEY = "KB";
const ROOT_PAGE_ID = "root-1";
const CONFLUENCE_EXPORT_ENCRYPTION_KEY = randomBytes(32);

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Spawns the REAL `wiki-admin-cli.ts` as a genuine child process — the
 * repo's own "wiki:admin" script invocation (`tsx apps/server/src/tooling/
 * wiki-admin-cli.ts`) — rather than importing/calling `runWikiAdminCli` in
 * process (rule-testing rule 8: E2E only exercises public entry points).
 * `cwd: process.cwd()` mirrors how `pnpm test:unit`/`pnpm test:integration`
 * are always invoked from the repo root. */
function runWikiAdminCliSubprocess(args: string[], envOverrides: Record<string, string>): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("pnpm", ["exec", "tsx", "apps/server/src/tooling/wiki-admin-cli.ts", ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...envOverrides },
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("M10 Confluence export CLI — real wiki-admin-cli.ts export-confluence subprocess against the fake Confluence server", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);
  let fakeConfluenceServer: FakeConfluenceServer;
  let tenantResolver: TenantResolver;
  let tlsCert: { cert: string; key: string; cleanup: () => void };

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    // Same defensive reset every integration/E2E suite in this repo applies
    // (support/schema-reset.ts's own header comment).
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

    tenantResolver = new PgTenantResolver(pool);
    tlsCert = generateSelfSignedCert();
    fakeConfluenceServer = await startFakeConfluenceServer({ tls: { cert: tlsCert.cert, key: tlsCert.key } });
  }, 120_000);

  afterAll(async () => {
    await teardownStep("fakeConfluenceServer.close", () => fakeConfluenceServer.close());
    tlsCert?.cleanup();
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

  it("seeds a small KB fixture, invokes the real CLI as a subprocess, and asserts the resulting Confluence page tree/content", async () => {
    const tenantProvisioner = new PgTenantProvisioner(pool);
    const { tenant } = await tenantProvisioner.provision({ key: `m10-confluence-export-${randomUUID()}`, name: "M10 Confluence Export Tenant" });
    const tenantId = tenant.id;

    const pools = { default: pool };
    const structureStore = new PgStructureStore(pools, tenantResolver);
    await structureStore.upsertTenantConfig(tenantId, "internal", "active");
    await structureStore.upsertPage(tenantId, {
      slug: "parent",
      title: "Parent Page",
      kind: "hub",
      memberEntityIds: [],
      sidebarPath: "",
      status: "published",
      origin: "manual",
    });
    await structureStore.upsertPage(tenantId, {
      slug: "child",
      title: "Child Page",
      kind: "hub",
      memberEntityIds: [],
      sidebarPath: "parent",
      status: "published",
      origin: "manual",
    });

    const confluenceExportConfigStore = new PgConfluenceExportConfigStore(pools, tenantResolver);
    const cipher = new WikiConfluenceExportCredentialCipher({ key: CONFLUENCE_EXPORT_ENCRYPTION_KEY });
    await confluenceExportConfigStore.insert({
      tenantId,
      baseUrl: fakeConfluenceServer.baseUrl,
      spaceKey: SPACE_KEY,
      rootPageId: ROOT_PAGE_ID,
      apiTokenCiphertext: cipher.encrypt("m10-e2e-test-token"),
    });

    const result = await runWikiAdminCliSubprocess(["export-confluence", tenantId], {
      POSTGRES_HOST: PG_CONNECTION.host,
      POSTGRES_PORT: String(PG_CONNECTION.port),
      POSTGRES_DB: PG_CONNECTION.database ?? "",
      POSTGRES_USER: PG_CONNECTION.user ?? "",
      POSTGRES_PASSWORD: PG_CONNECTION.password ?? "",
      WIKI_CONFLUENCE_EXPORT_ENABLED: "true",
      WIKI_CONFLUENCE_EXPORT_ENCRYPTION_KEY: CONFLUENCE_EXPORT_ENCRYPTION_KEY.toString("base64"),
      // The fake server binds to 127.0.0.1 — a private/loopback address —
      // so the write client's SSRF guard must be told this is expected
      // (confluence-base-url-guard.ts's own escape-hatch, same as every
      // other suite in this repo that talks to a local fake server).
      WIKI_CONFLUENCE_EXPORT_ALLOW_PRIVATE_NETWORK: "true",
      // The self-signed cert has no real CA — see generateSelfSignedCert's
      // own doc comment for exactly what this does and doesn't weaken.
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
    });

    // Node itself prints a benign advisory line to stderr whenever
    // NODE_TLS_REJECT_UNAUTHORIZED=0 is set (see generateSelfSignedCert's
    // own doc comment for why the subprocess needs it) — assert there's no
    // OTHER, unexpected stderr output rather than requiring it be empty.
    expect(result.stderr.replace(/.*NODE_TLS_REJECT_UNAUTHORIZED.*\n?/g, "").replace(/.*--trace-warnings.*\n?/g, "").trim()).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`export-confluence for tenant "${tenantId}"`);
    expect(result.stdout).toContain("outcome=completed");
    expect(result.stdout).toContain("created=2");
    expect(result.stdout).toContain("updated=0");
    expect(result.stdout).toContain("failed=0");

    const pages = [...fakeConfluenceServer.pages.values()];
    const parent = pages.find((page) => page.title === "Parent Page");
    const child = pages.find((page) => page.title === "Child Page");

    expect(parent).toBeDefined();
    expect(parent?.parentId).toBe(ROOT_PAGE_ID);
    expect(parent?.storageHtml).toContain("Parent Page");

    expect(child).toBeDefined();
    expect(child?.parentId).toBe(parent?.id);
    expect(child?.storageHtml).toContain("Child Page");
  }, 60_000);
});
