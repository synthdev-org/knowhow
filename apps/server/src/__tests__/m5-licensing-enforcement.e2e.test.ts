// The FIFTH system E2E, named `m5-licensing-enforcement` following the
// sequential-count convention m3-wiki-live-view.e2e.test.ts's own header
// comment established ("this being the THIRD E2E test file added to the
// suite ... not a reuse of that milestone name") and m4-management-plane
// .e2e.test.ts continued: the fifth E2E file this suite gains.
//
// WHY THIS FILE EXISTS (docs/plans/plan-deliver-licensing.md's own audit —
// the missing E2E acceptance criterion, and — after
// docs/plans/plan-knowhow-conversion-phase-0-1.md Phase 2 — the criterion
// this file's Scenario B now proves the OPPOSITE of):
//   * Phase 0 acceptance (spec-licensing.md "Phase 0 ... Acceptance: the E2E
//     smoke test (Testing implications — an expired token reaching `disabled`
//     through public entry points)"; Behavioral acceptance criterion #3,
//     "Long-expired token is disabled immediately, not after a fresh 30-day
//     window ... refused (`disabled`) on the very first request") — Scenario
//     A below, UNCHANGED by Phase 2: the real state machine's own behavior.
//   * Scenario B originally proved spec-licensing.md's then-current "Phase 1
//     ... an `mcp-server` tool call against a `disabled` self-hosted
//     deployment returns `LICENSE_INVALID`; a `wiki/` request returns the
//     refusal page" acceptance criterion. `docs/plans/plan-knowhow-
//     conversion-phase-0-1.md` Phase 1 supersedes that criterion (ADR 0003's
//     revision: `mcp-server`/`wiki` are core product surface, never
//     license-gated) — Scenario B below now proves the real `disabled`
//     provider from Scenario A is wired into both transports and NEVER
//     consulted, the ADR 0003 item 3a regression guard.
//
// Every licensing test that existed before this file substituted a hand-built
// `licenseStatusProvider` fake (`{ getStatus: async () => ({ state: "valid" }) }`
// — see m3/m4's own wiring comments, and mcp-server/wiki's own transport
// integration tests). That was the original gap: nothing proved the REAL
// `licensing/` state machine, over REAL Postgres, actually reaches `disabled`.
// This file still closes that gap (Scenario A); Scenario B now closes the
// mirror-image gap Phase 2 introduced — nothing proved a REAL `disabled`
// state genuinely never reaches either transport's HTTP edge.
//
// REAL dependencies (no fakes anywhere on the licensing axis):
//   - REAL Postgres 16 (docker compose `postgres` service), REAL
//     `runMigrations` (which creates `licensing.deployment_state`).
//   - REAL `licensing/`'s `JwtLicenseValidator` (against a real Ed25519
//     keypair generated in this file), `PostgresDeploymentLicenseStore`,
//     `RefreshLicenseState`, `SelfHostedTokenSource`,
//     `LicenseStatusProviderImpl`, `SYSTEM_CLOCK` — the exact self-hosted
//     composition `apps/server/src/main.ts`'s d.2b block builds, minus the
//     process-level env-var reads (values are constructed directly here).
//   - REAL `tenancy/`'s `ProvisionTenant`/`PgTenantProvisioner`/
//     `PgTenantResolver`; REAL `identity/`'s `IssueApiKey`/`PgApiKeyIssuer`/
//     `PgApiKeyStore`/`ApiKeyResolver` and `ProvisionWikiIngress`/
//     `PgWikiIngressIssuer`/`PgWikiIngressStore`/`WikiRequestResolver`; REAL
//     `wiki/`'s `OnboardWikiTenant`/`PgStructureStore`. Fixtures are always
//     seeded through the OWNING module's public management use case, never
//     raw SQL (rule-testing rule 8).
//   - REAL `mcp-server/`'s `createMcpServer` and REAL `wiki/`'s
//     `createWikiServer`, each on its own `listen(0, "127.0.0.1")` socket,
//     driven ONLY via `fetch` / the real MCP SDK client (rule-testing rule 8).
//
// THE ONE DELIBERATE FAKE, and why (rule-testing rule 4 — fakes only at
// ports): the downstream READ ports each transport depends on — `mcp-
// server`'s `search`/`getRef`/`getRelated` (`McpServerDeps`) and `wiki`'s
// `getPage`/`getStructureTree`/`search` (`WikiServerDeps`) — are call-
// RECORDING fakes here, not the real `search/app`/`wiki/app` use cases. This
// is not a shortcut around the thing under test; it IS part of the thing
// under test: Scenario B's assertions are that these ports ARE reached even
// while the real composition says `disabled` (`log.calls` contains the
// expected entry), the mirror image of what a recording fake proved before
// Phase 2 removed the gate (that a port was NOT reached). Substituting the
// real ones would drag the entire embedding/LLM/ingest stack (XenovaEmbedder's
// multi-minute model warmup, an LM Studio stub, a Confluence stub, a full
// index build — see m2/m3, which already prove that path) into a test about
// entitlement enforcement, for zero additional licensing coverage. Identity,
// tenancy and wiki tenant-config are NOT faked, because both transports still
// resolve a genuine `tenantId` before reaching these ports.
//
// NO `jose` IMPORT (unlike packages/licensing's own
// adapters/jwt/jwt-license-validator.test.ts, which signs its fixtures with
// `jose`'s `SignJWT`): `jose` is `@knowhow/licensing`'s own dependency and is
// not resolvable from `apps/server` under pnpm's isolated node_modules layout.
// Rather than widen this app's dependency set purely for a test fixture, the
// token is signed here with `node:crypto`'s synchronous Ed25519 `sign()` over
// the standard JWS compact serialization — which is precisely what `SignJWT`
// emits, and precisely what `JwtLicenseValidator` verifies (it deliberately
// checks the signature with `node:crypto`'s `verify()` too, using `jose` only
// for its synchronous `decodeProtectedHeader`/`decodeJwt` helpers). The
// resulting token is a real, externally-issuable Ed25519 license JWT, not a
// stub the validator is lenient about — the negative cases in
// jwt-license-validator.test.ts (forged key, tampered payload, unknown kid)
// are what prove that.
//
// Requires the `postgres` compose service to be up:
//   docker compose up -d --wait postgres

import { generateKeyPairSync, randomUUID, sign as signEd25519, type KeyObject } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as PgClient, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ApiKeyResolver,
  IssueApiKey,
  PgApiKeyIssuer,
  PgApiKeyStore,
  PgWikiIngressIssuer,
  PgWikiIngressStore,
  ProvisionWikiIngress,
  WikiRequestResolver,
  type IdentityResolver,
} from "@knowhow/identity";
import {
  JwtLicenseValidator,
  LicenseStatusProviderImpl,
  PostgresDeploymentLicenseStore,
  RefreshLicenseState,
  SelfHostedTokenSource,
  SYSTEM_CLOCK as LICENSING_SYSTEM_CLOCK,
  type JwtLicenseValidatorKeys,
  type LicenseCheckClient,
  type LicenseStatusProvider,
} from "@knowhow/licensing";
import { createMcpServer, type McpServerDeps } from "@knowhow/mcp-server";
import { PgTenantProvisioner, PgTenantResolver, ProvisionTenant, type TenantResolver } from "@knowhow/tenancy";
import { createWikiServer, OnboardWikiTenant, PgStructureStore, type WikiServerDeps } from "@knowhow/wiki";

import { runMigrations } from "../bootstrap/migrate.js";
import { TEST_TOON_MCP_DEPS } from "./support/mcp-server-deps-fixture.js";
import { acquireSchemaResetLock, dropModuleSchemas, releaseSchemaResetLock, teardownStep } from "./support/schema-reset.js";

const PG_CONNECTION = {
  host: process.env.POSTGRES_HOST ?? "localhost",
  port: Number(process.env.POSTGRES_PORT ?? 5432),
  database: process.env.POSTGRES_DB,
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** Decision 3's grace window is 30 days; 31 days past `notAfter` is the
 * first day on which `disabled` is reachable on a FIRST-EVER boot — exactly
 * Behavioral acceptance criterion #3's "31+ days ago". */
const DAYS_EXPIRED = 31;
const KEY_VERSION = "m5-key-v1";
/** Stands in for the build-time HMAC secret `LICENSING_STATE_INTEGRITY_TAG_SECRET`
 * supplies in production (Decision 3's anti-tamper mechanism). Its value is
 * irrelevant to this test as long as every `RefreshLicenseState` sharing the
 * one `licensing.deployment_state` row uses the same one — which is what makes
 * the "restart" case below a genuine round-trip rather than a tag mismatch. */
const STATE_INTEGRITY_TAG_SECRET = "m5-e2e-state-integrity-tag-secret";

/** Phone-home is NOT what this test exercises — self-hosted's boot-time check
 * is deliberately LOCAL-only (`RefreshLicenseState.runCheck` never calls this
 * port; only `runPhoneHomeCheck` does, and this test never invokes it). A
 * no-op that reports `unreachable` is therefore both inert and the honest
 * stand-in for "no vendor endpoint reachable from a test process". */
const noopLicenseCheckClient: LicenseCheckClient = {
  check: async () => ({ result: "unreachable" as const }),
};

interface Ed25519KeyPair {
  publicKeyPem: string;
  privateKey: KeyObject;
}

function generateEd25519KeyPair(): Ed25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(), privateKey };
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/**
 * Signs a REAL Ed25519 license JWT — the same JWS compact serialization
 * `jose`'s `SignJWT().setProtectedHeader({alg:"EdDSA", kid}).setNotBefore()
 * .setExpirationTime().sign()` produces, built with `node:crypto` only (see
 * this file's header comment for why `jose` isn't imported here). The claim
 * set is exactly what `JwtLicenseValidator` requires: `licenseId`,
 * `licenseeName`, numeric-seconds `nbf`/`exp`, and `products` (defaults to
 * `["knowhow"]` — docs/plans/plan-knowhow-conversion-phase-0-1.md Phase 3 —
 * for every call site in this file, none of which cares about this
 * dimension).
 */
function signLicenseToken(options: {
  privateKey: KeyObject;
  kid: string;
  licenseId: string;
  notBefore: Date;
  notAfter: Date;
  products?: string[];
}): string {
  const header = base64url(JSON.stringify({ alg: "EdDSA", kid: options.kid }));
  const payload = base64url(
    JSON.stringify({
      licenseId: options.licenseId,
      licenseeName: "M5 E2E Licensee",
      nbf: Math.floor(options.notBefore.getTime() / 1000),
      exp: Math.floor(options.notAfter.getTime() / 1000),
      products: options.products ?? ["knowhow"],
    }),
  );
  // `null` algorithm — Ed25519 carries its own hash; node:crypto rejects an
  // explicit digest name for this key type (same call JwtLicenseValidator
  // makes on the verifying side).
  const signature = signEd25519(null, Buffer.from(`${header}.${payload}`, "utf8"), options.privateKey);
  return `${header}.${payload}.${signature.toString("base64url")}`;
}

/**
 * Builds the REAL self-hosted licensing composition — the same object graph
 * `apps/server/src/main.ts`'s d.2b `if (process.env.LICENSING_MODE !==
 * "managed")` branch constructs — and runs ONE `runCheck()`, which is
 * literally what main.ts does at boot ("the first offline verification runs
 * SYNCHRONOUSLY at boot"). Every component here is real; only the inert
 * phone-home client is a stand-in.
 */
async function bootSelfHostedLicensing(options: {
  keys: JwtLicenseValidatorKeys;
  licenseToken: string | undefined;
  deploymentLicenseStore: PostgresDeploymentLicenseStore;
}): Promise<LicenseStatusProvider> {
  const refreshLicenseState = new RefreshLicenseState({
    licenseValidator: new JwtLicenseValidator(options.keys),
    licenseCheckClient: noopLicenseCheckClient,
    deploymentLicenseStore: options.deploymentLicenseStore,
    clock: LICENSING_SYSTEM_CLOCK,
    licenseToken: options.licenseToken,
    stateIntegrityTagSecret: STATE_INTEGRITY_TAG_SECRET,
  });

  await refreshLicenseState.runCheck();

  return new LicenseStatusProviderImpl({
    licenseSource: new SelfHostedTokenSource(refreshLicenseState),
    clock: LICENSING_SYSTEM_CLOCK,
  });
}

/** Records whether the gated downstream read ports were reached — see this
 * file's header comment ("THE ONE DELIBERATE FAKE") for why this is the
 * assertion the gate's contract actually calls for. */
interface CallLog {
  calls: string[];
}

function buildMcpDeps(identityResolver: IdentityResolver, log: CallLog): McpServerDeps {
  return {
    identityResolver,
    search: {
      execute: async () => {
        log.calls.push("search");
        return {
          results: [],
          plan: { strategy: "raw" as const, hydeFallback: false, rerank: { applied: false, fallback: false }, inference: { outcome: "nothing" as const, widened: false, componentsApplied: false } },
        };
      },
    },
    getRef: {
      execute: async () => {
        log.calls.push("getRef");
        return { kind: "NotFound" as const };
      },
    },
    getRelated: {
      execute: async () => {
        log.calls.push("getRelated");
        return { kind: "NotFound" as const };
      },
    },
    ...TEST_TOON_MCP_DEPS,
  };
}

function buildWikiDeps(
  identityResolver: IdentityResolver,
  structureStore: PgStructureStore,
  wikiIngressStore: PgWikiIngressStore,
  log: CallLog,
): WikiServerDeps {
  return {
    identityResolver,
    structureStore,
    wikiIngressStore,
    getPage: {
      execute: async () => {
        log.calls.push("getPage");
        return {
          ref: "wikipage:1",
          slug: "anything",
          title: "M5 E2E Page",
          body: "# M5 E2E Page\nServed normally regardless of license state.",
          citations: [],
          memberEntities: [],
          breadcrumbs: [],
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
      },
    },
    getStructureTree: {
      execute: async () => {
        log.calls.push("getStructureTree");
        return { nodes: [] };
      },
    },
    search: {
      execute: async () => {
        log.calls.push("search");
        return { results: [] };
      },
    },
    answer: {
      execute: async () => {
        log.calls.push("answer");
        return { status: "no_results" };
      },
    },
    // docs/plans/plan-complete-wiki.md Phase 3 — irrelevant to this E2E's own
    // concern (whether license state reaches wiki's HTTP edge at all, which
    // it no longer does), left on so any WikiContent method this suite does
    // exercise is still recorded via `log.calls`.
    answerSynthesisEnabled: true,
  };
}

async function listen(handle: { server: Server; close: () => Promise<void> }): Promise<{ baseURL: URL; close: () => Promise<void> }> {
  await new Promise<void>((resolve) => handle.server.listen(0, "127.0.0.1", resolve));
  const address = handle.server.address() as AddressInfo;
  return { baseURL: new URL(`http://127.0.0.1:${address.port}/`), close: handle.close };
}

describe("M5 licensing enforcement — a real expired Ed25519 license token reaching `disabled` through the real mcp-server and wiki HTTP entry points", () => {
  const pool = new Pool(PG_CONNECTION);
  const setupClient = new PgClient(PG_CONNECTION);

  const keys: JwtLicenseValidatorKeys = {};
  let keyPair: Ed25519KeyPair;
  let expiredToken: string;
  let deploymentLicenseStore: PostgresDeploymentLicenseStore;

  let tenantId: string;
  let apiKeyToken: string;
  let ingressKey: string;

  let disabledLicenseStatusProvider: LicenseStatusProvider;
  let validLicenseStatusProvider: LicenseStatusProvider;

  const mcpDisabledLog: CallLog = { calls: [] };
  const mcpValidLog: CallLog = { calls: [] };
  const wikiDisabledLog: CallLog = { calls: [] };
  const wikiValidLog: CallLog = { calls: [] };

  let mcpDisabled: { baseURL: URL; close: () => Promise<void> };
  let mcpValid: { baseURL: URL; close: () => Promise<void> };
  let wikiDisabled: { baseURL: URL; close: () => Promise<void> };
  let wikiValid: { baseURL: URL; close: () => Promise<void> };

  beforeAll(async () => {
    await setupClient.connect();
    // Real, cross-process mutual exclusion for the whole-schema reset below —
    // see acquireSchemaResetLock's doc comment (support/schema-reset.ts) for why
    // this has to wrap the suite's entire lifetime, not just this step.
    await acquireSchemaResetLock(setupClient);
    // Same defensive reset every integration/E2E suite in this repo that
    // calls the real, TRACKED `runMigrations` applies — see
    // support/schema-reset.ts for the full rationale. `runMigrations` walks
    // the FULL module graph, so the public-schema tables other modules own
    // are dropped alongside the schema-scoped ones (mirrors m4's own
    // beforeAll).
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

    // --- Fixtures, each seeded through its OWNING module's public
    // management use case (rule-testing rule 8) — never raw SQL. ---
    const tenantResolver: TenantResolver = new PgTenantResolver(pool);
    const provisioned = await new ProvisionTenant({ tenantProvisioner: new PgTenantProvisioner(pool) }).execute({
      key: `m5-licensing-e2e-tenant-${randomUUID()}`,
      name: "M5 Licensing E2E Tenant",
    });
    tenantId = provisioned.tenant.id;
    expect(provisioned.tenant.status).toBe("active");

    const issued = await new IssueApiKey({ apiKeyIssuer: new PgApiKeyIssuer(pool) }).execute({
      tenantId,
      accessLevel: "internal",
      subject: "m5-licensing-e2e-agent",
    });
    apiKeyToken = issued.token;

    const structureStore = new PgStructureStore({ default: pool }, tenantResolver);
    await new OnboardWikiTenant({ structureStore }).execute(tenantId, "internal", "active");

    ingressKey = `m5-licensing-e2e-${randomUUID()}`;
    await new ProvisionWikiIngress({ wikiIngressIssuer: new PgWikiIngressIssuer(pool) }).execute({ tenantId, ingressKey });

    const wikiIngressStore = new PgWikiIngressStore(pool);
    const apiKeyResolver: IdentityResolver = new ApiKeyResolver(new PgApiKeyStore(pool), tenantResolver);
    const wikiRequestResolver: IdentityResolver = new WikiRequestResolver(wikiIngressStore, tenantResolver);

    // --- The real Ed25519 keypair + two real signed license tokens. ---
    keyPair = generateEd25519KeyPair();
    keys[KEY_VERSION] = { publicKeyPem: keyPair.publicKeyPem, revoked: false };

    const now = Date.now();
    const validToken = signLicenseToken({
      privateKey: keyPair.privateKey,
      kid: KEY_VERSION,
      licenseId: `m5-valid-${randomUUID()}`,
      notBefore: new Date(now - DAY_MS),
      notAfter: new Date(now + 365 * DAY_MS),
    });
    expiredToken = signLicenseToken({
      privateKey: keyPair.privateKey,
      kid: KEY_VERSION,
      licenseId: `m5-expired-${randomUUID()}`,
      notBefore: new Date(now - 400 * DAY_MS),
      notAfter: new Date(now - DAYS_EXPIRED * DAY_MS),
    });

    // `licensing.deployment_state` holds a SINGLETON row (id = true), so the
    // two boots below share one store and run in sequence, valid first —
    // leaving the expired/`disabled` state as the persisted one, which is
    // what the "simulated restart" test asserts is read back correctly. Each
    // `RefreshLicenseState` keeps its OWN in-memory cache (the thing
    // `SelfHostedTokenSource` reads on every request), so the two providers
    // stay independent after their respective `runCheck()`s.
    deploymentLicenseStore = new PostgresDeploymentLicenseStore(pool);
    validLicenseStatusProvider = await bootSelfHostedLicensing({ keys, licenseToken: validToken, deploymentLicenseStore });
    disabledLicenseStatusProvider = await bootSelfHostedLicensing({ keys, licenseToken: expiredToken, deploymentLicenseStore });

    // --- The REAL transports, one per (transport x license state). Neither
    // `McpServerDeps` nor `WikiServerDeps` takes a `licenseStatusProvider`
    // any more (docs/plans/plan-knowhow-conversion-phase-0-1.md Phase 2) —
    // `disabledLicenseStatusProvider`/`validLicenseStatusProvider` above
    // still prove the real state machine reaches each state (Scenario A);
    // Scenario B below proves that state no longer reaches either transport
    // at all. ---
    mcpDisabled = await listen(createMcpServer(buildMcpDeps(apiKeyResolver, mcpDisabledLog)));
    mcpValid = await listen(createMcpServer(buildMcpDeps(apiKeyResolver, mcpValidLog)));
    wikiDisabled = await listen(
      createWikiServer(buildWikiDeps(wikiRequestResolver, structureStore, wikiIngressStore, wikiDisabledLog)),
    );
    wikiValid = await listen(
      createWikiServer(buildWikiDeps(wikiRequestResolver, structureStore, wikiIngressStore, wikiValidLog)),
    );
  });

  afterAll(async () => {
    await mcpDisabled.close();
    await mcpValid.close();
    await wikiDisabled.close();
    await wikiValid.close();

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

  // ---------------------------------------------------------------------
  // Scenario A — Phase 0 acceptance: the REAL state machine reaches
  // `disabled` for a 31-days-expired token on a first-ever boot.
  // ---------------------------------------------------------------------

  it("a real 31-day-expired Ed25519 token reaches `disabled` — reason `expired`, dated at the token's own notAfter — through the real JwtLicenseValidator + PostgresDeploymentLicenseStore + RefreshLicenseState + LicenseStatusProviderImpl", async () => {
    const status = await disabledLicenseStatusProvider.getStatus(tenantId);

    // `disabled` on the FIRST boot — never a fresh 30-day warning window
    // (spec-licensing.md Decision 3's dating rule: an expired token's clock
    // starts at the token's own `notAfter`, not at first observation;
    // Behavioral acceptance criterion #3).
    expect(status.state).toBe("disabled");
    if (status.state !== "disabled") {
      throw new Error("unreachable — narrowed by the assertion above");
    }
    expect(status.reason).toBe("expired");
    const expectedNotValidSince = Date.now() - DAYS_EXPIRED * DAY_MS;
    // Signing truncates exp to whole seconds, so allow a one-minute window
    // rather than an exact instant — this asserts the DATING RULE (the
    // token's notAfter), not clock precision.
    expect(Math.abs(status.notValidSince.getTime() - expectedNotValidSince)).toBeLessThan(60_000);
  });

  it("a valid, unexpired real token yields `valid` through the same real composition — proving the state machine is not simply refusing everything", async () => {
    const status = await validLicenseStatusProvider.getStatus(tenantId);
    expect(status).toEqual({ state: "valid" });
  });

  it("the expired state survives a simulated process restart — a fresh RefreshLicenseState re-reads the real licensing.deployment_state row and still derives `disabled`", async () => {
    // A brand-new object graph over the SAME real Postgres row: this is the
    // only assertion in the file that can only pass if
    // PostgresDeploymentLicenseStore genuinely round-trips (Decision 3's
    // "never reset by a restart").
    const restarted = await bootSelfHostedLicensing({ keys, licenseToken: expiredToken, deploymentLicenseStore });
    const status = await restarted.getStatus(tenantId);
    expect(status.state).toBe("disabled");
  });

  // ---------------------------------------------------------------------
  // Scenario B — Phase 2 acceptance (docs/plans/plan-knowhow-conversion-
  // phase-0-1.md, superseding this file's original Phase 1 refusal
  // assertions): that same REAL `disabled` provider is now wired into the
  // REAL mcp-server and wiki HTTP transports and NEVER consulted — both
  // serve normally regardless of license state. ADR 0003 item 3a regression
  // guard: "a self-hosted deployment with no license installed serves wiki
  // pages and MCP tool calls normally, indefinitely."
  // ---------------------------------------------------------------------

  it("mcp-server serves a real authenticated /mcp knowhow_search tool call normally even when the real licensing composition says `disabled` — mcp-server is core product surface, never license-gated", async () => {
    const client = new McpClient({ name: "m5-e2e-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", mcpDisabled.baseURL), {
      requestInit: { headers: { Authorization: `Bearer ${apiKeyToken}` } },
    });

    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "knowhow_search", arguments: { query: "anything" } });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
    expect(mcpDisabledLog.calls).toContain("search");
  });

  it("mcp-server serves a real knowhow_search tool call normally against the same real composition holding a valid token", async () => {
    const client = new McpClient({ name: "m5-e2e-client", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL("/mcp", mcpValid.baseURL), {
      requestInit: { headers: { Authorization: `Bearer ${apiKeyToken}` } },
    });

    await client.connect(transport);
    try {
      const result = await client.callTool({ name: "knowhow_search", arguments: { query: "anything" } });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
    expect(mcpValidLog.calls).toContain("search");
  });

  it("wiki renders a real page for a real authenticated /wiki request normally even when the real licensing composition says `disabled` — wiki is core product surface, never license-gated", async () => {
    const response = await fetch(new URL("/wiki/page/anything", wikiDisabled.baseURL), {
      headers: { "x-wiki-ingress-key": ingressKey },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await response.text();
    expect(html).toContain("M5 E2E Page");
    expect(html).not.toContain("License disabled");
    expect(html).not.toContain("License warning");
    expect(wikiDisabledLog.calls).toContain("getPage");
  });

  it("wiki's JSON API also serves normally (not just the HTML display route) while `disabled`", async () => {
    const response = await fetch(new URL("/wiki/api/search", wikiDisabled.baseURL), {
      method: "POST",
      headers: { "x-wiki-ingress-key": ingressKey, "content-type": "application/json" },
      body: JSON.stringify({ query: "anything" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
    expect(wikiDisabledLog.calls).toContain("search");
  });

  it("wiki serves normally against the same real composition holding a valid token", async () => {
    const response = await fetch(new URL("/wiki/api/search", wikiValid.baseURL), {
      method: "POST",
      headers: { "x-wiki-ingress-key": ingressKey, "content-type": "application/json" },
      body: JSON.stringify({ query: "anything" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
    expect(wikiValidLog.calls).toEqual(["search"]);
  });
});
