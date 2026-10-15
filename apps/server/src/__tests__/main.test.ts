// Phase 0 — unit coverage for the composition root (`main.ts`). Per
// docs/rules/architecture.md rule 5 ("wire dependencies at the edge...
// composition/wiring happens in one place"), this file's job is entirely
// wiring: construct the tenant pool map, load every module's config, and
// invoke `runMigrations`. That makes its "collaborators" (`pg`'s `Pool`,
// the config loaders, `initOtel`, `runMigrations`) exactly the port/SDK
// boundary docs/rules/rule-testing.md rule 4 says is fine to mock — mocking
// them here is the correct call, not a smell, because they are the thing
// this file wires together rather than logic it owns.
//
// `buildTenantPoolMap` is exported (a minimal production change) so its own
// mapping logic can be asserted directly; `main`'s behavior is asserted
// through its observable effects (which collaborators were called, and with
// what) per rule-testing rule 2, not through call-order/internals.
//
// The entry-point guard (`isEntryPoint` + `if (isEntryPoint) { main().catch(...) }`)
// runs at module-load time, so those scenarios use `vi.resetModules()` plus a
// fresh dynamic `import()` per scenario with `process.argv[1]` stubbed before
// the import, mirroring the pattern already established in
// `apps/server/src/__tests__/otel.test.ts` for module-scope side effects.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { metrics, trace, type Counter, type Meter } from "@opentelemetry/api";
// Real (unmocked) — the composition root's `RunDueSyncs`/`TriggerFullSync`
// are spy-subclassed below via `@knowhow/connectors-runtime`'s own mock
// (real behavior preserved, ctor args recorded), so this import resolves to
// that spy subclass, letting this file spy on its inherited `execute` method
// to prove main()'s scheduler callback actually invokes it (see the
// "runtimeInstances.length > 0" test below).
// `DeliverPushEvents` (plan-deliver-webhook-connector.md Phase 4, d.8b) is
// imported the SAME way for the SAME reason: its own always-on drain-loop
// scheduler shares this file's mocked `IntervalScheduler`/`RunDueSyncs`
// distinguishing technique below (see the "connectors/webhook" describe
// block).
import { DeliverManifestReconciliations, DeliverPushEvents, RunDueSyncs } from "@knowhow/connectors-runtime";
// Real (unmocked) — used by the licensing fire-and-forget test below to spy
// on `runPhoneHomeCheck` at the prototype level, exactly the way
// `RunDueSyncs.prototype.execute` is already spied on in this file. licensing/
// is a true leaf whose constructors do no I/O, so nothing here needs mocking.
import { RefreshLicenseState } from "@knowhow/licensing";
// Real (unmocked) — @knowhow/tenancy is never mocked in this file, so this
// import resolves to the actual adapter class main.ts constructs at d.15
// (`new PgTenantLister(pools.default)`), letting this file spy on its
// prototype to prove the reconciliation job's IntervalScheduler tick
// actually reaches it (see the "TenantEntitlementReconciliation" describe
// block below).
import { PgTenantLister } from "@knowhow/tenancy";
// Real (unmocked) — @knowhow/identity is never mocked in this file (none of
// its constructors do I/O); used only for an `instanceof` assertion proving
// main.ts's d.8b wiring constructs a SECOND, independent IdentityResolver
// (WebhookTokenResolver), never reusing/replacing d.2's apiKeyResolver.
// `ApiKeyResolver`/`OAuthResolver`/`DispatchingIdentityResolver` are the same
// real (unmocked) classes, used below to prove mcp-server/'s edge is wired to
// an actual `DispatchingIdentityResolver` whose `oauth` entry is genuinely
// gated by `IDENTITY_OAUTH_ENABLED` — not merely `toBeDefined()` (plan-audit
// finding on docs/plans/plan-oidc-machine-credentials.md Phase 2, the plan's
// own self-declared "highest-regression-risk phase").
import { ApiKeyResolver, DispatchingIdentityResolver, OAuthResolver, WebhookTokenResolver } from "@knowhow/identity";
import { BoundedConcurrencyReranker, MemoizingReranker } from "@knowhow/reranking";

// --- pg mock: records constructor args and returned instances so tests can
// assert both "what was `Pool` constructed with" and "is that the same
// object handed to `runMigrations`", without ever opening a real socket
// (`pg.Pool` is lazy, but we don't even want the mocked shape to pretend
// otherwise). `query` defaults to a resolved no-op (mcp-server/'s /ready
// readinessCheck calls `pools.default.query("SELECT 1")` — see main.ts d.10)
// so a test only sees a rejection if it deliberately overrides `query` on the
// specific pool instance it's asserting against. `end` is needed for the
// migration runner's own dedicated, untimed pool (main.ts's c. step), which
// this file's `.end()`s once migrations finish.
const poolInstances: Array<{
  connectionString?: string;
  query: (...args: unknown[]) => Promise<unknown>;
  end: (...args: unknown[]) => Promise<unknown>;
  connect: (...args: unknown[]) => Promise<unknown>;
}> = [];
const PoolMock = vi.fn().mockImplementation(function Pool(options: { connectionString?: string }) {
  // `connect()` backs identity/'s resolveWithRole (PgApiKeyStore/
  // PgWebhookTokenStore/PgOAuthClientStore.findByIssuerAndClientId all run
  // their resolve-time SELECT inside a BEGIN/SET LOCAL ROLE/COMMIT
  // transaction) — a fresh fake client per call, mirroring pg.Pool's own
  // "one connection per connect() call" contract closely enough for this
  // mock's purposes.
  const instance = {
    ...options,
    query: vi.fn().mockResolvedValue({ rows: [] }),
    end: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue({ query: vi.fn().mockResolvedValue({ rows: [] }), release: vi.fn() }),
  };
  poolInstances.push(instance);
  return instance;
});
vi.mock("pg", () => ({ Pool: PoolMock }));

// --- bootstrap mocks ---
const initOtelMock = vi.fn();
vi.mock("../bootstrap/otel.js", () => ({ initOtel: initOtelMock }));

const runMigrationsMock = vi.fn().mockResolvedValue(undefined);
vi.mock("../bootstrap/migrate.js", () => ({ runMigrations: runMigrationsMock }));

// --- @knowhow/embedding full (not partial) mock: NEITHER export the real
// module chain is ever loaded here, and deliberately so. Its barrel
// transitively imports `@xenova/transformers` (embedding/adapters/
// xenova-embedder.ts — architecture rule 14's "only place allowed to import
// it"), which loads the `onnxruntime-node` native addon at module-import
// time. That native addon fails to `dlopen`/self-register when this test
// file's module graph is loaded from Stryker's sandboxed/symlinked working
// directory (verified via a direct sandboxed repro: the crash is
// `Module did not self-register: '.../onnxruntime_binding.node'` /
// `ERR_DLOPEN_FAILED`, thrown from `@xenova/transformers`'s own import, NOT
// from any assertion here) — an environment/native-addon limitation of the
// mutation-testing sandbox, not a defect in `main.ts` or in this suite's
// assertions. A previous version of this mock used `importActual` to keep
// `XenovaEmbedder` "real" (its constructor does no I/O — only `embed()`
// would, and `main()` never calls it), but `importActual` unconditionally
// evaluates the real module's top-level `import "@xenova/transformers"`
// regardless of whether anything downstream ever calls `embed()`, which is
// exactly what triggered the sandboxed crash. A hand-written fake with the
// same observable shape (`model`, `dimensions`) preserves every behavior
// `main()` actually branches on — the dimension-mismatch guard at d.6 (`if
// (embedder.dimensions !== REQUIRED_EMBEDDING_DIMENSIONS)`) is exercised
// below via `setFakeEmbedderDimensions` — without ever reaching the vendor
// SDK. The real (network-fetching) tokenizer load `main()` awaits at d.7 is,
// as before, exercised by the exit-demonstration integration harness
// instead, never here (docs/rules/rule-testing.md rule 7).
const {
  xenovaTokenCounterCreateMock,
  xenovaEmbedderConstructorMock,
  FakeXenovaEmbedder,
  setFakeEmbedderDimensions,
} = vi.hoisted(() => {
  let dimensions = 384;
  const ctorMock = vi.fn();
  class FakeXenovaEmbedder {
    readonly model: string;
    readonly dimensions: number;
    constructor(model?: string) {
      ctorMock(model);
      this.model = model ?? "fake-default-embedding-model";
      this.dimensions = dimensions;
    }
  }
  return {
    xenovaTokenCounterCreateMock: vi.fn(),
    xenovaEmbedderConstructorMock: ctorMock,
    FakeXenovaEmbedder,
    setFakeEmbedderDimensions: (value: number) => {
      dimensions = value;
    },
  };
});
vi.mock("@knowhow/embedding", () => ({
  XenovaEmbedder: FakeXenovaEmbedder,
  XenovaTokenCounter: { create: xenovaTokenCounterCreateMock },
}));

// --- per-module config loader mocks: fixed fake configs, one per loader
// `main.ts` calls (architecture rule 13 — each loader reads only its own
// namespace; here that just means each gets its own trivial fake).
const loadTenancyConfigMock = vi.fn().mockReturnValue({
  defaultDbUrl: "postgres://fake-user:fake-pass@fake-host:5432/fake-default",
});
vi.mock("../config/tenancy.config.js", () => ({ loadTenancyConfig: loadTenancyConfigMock }));

const loadLlmUsageConfigMock = vi.fn().mockReturnValue({ enabled: false });
vi.mock("../config/llm-usage.config.js", () => ({ loadLlmUsageConfig: loadLlmUsageConfigMock }));

const loadLlmProviderConfigMock = vi.fn().mockReturnValue({
  provider: undefined,
  endpoint: undefined,
  lmStudio: { baseUrl: "http://fake-lm-studio:1234/v1", model: "fake-local-model" },
  bedrock: { region: undefined, modelId: "fake-bedrock-model" },
  vertex: { projectId: undefined, location: undefined, modelId: undefined },
  // Kept in sync with the real LlmProviderConfig shape (feihoa is a
  // required field, not optional) so a future test that flips to
  // provider "feihoa" without overriding this default doesn't hit
  // `config.feihoa.apiKey` on `undefined`.
  feihoa: { apiKey: undefined, baseUrl: "https://api.feihoa.com/v1", model: "Qwen3.8-27B-Uncensored" },
});
vi.mock("../config/llm-provider.config.js", () => ({
  loadLlmProviderConfig: loadLlmProviderConfigMock,
}));

const loadEmbeddingConfigMock = vi.fn().mockReturnValue({ model: undefined });
vi.mock("../config/embedding.config.js", () => ({ loadEmbeddingConfig: loadEmbeddingConfigMock }));

const loadRerankingConfigMock = vi.fn().mockReturnValue({ model: undefined, maxConcurrent: undefined });
vi.mock("../config/reranking.config.js", () => ({ loadRerankingConfig: loadRerankingConfigMock }));

const loadEnrichmentConfigMock = vi.fn().mockReturnValue({ enabled: false });
vi.mock("../config/enrichment.config.js", () => ({
  loadEnrichmentConfig: loadEnrichmentConfigMock,
}));

const loadIdentityConfigMock = vi.fn().mockReturnValue({ apiKeyHeader: undefined });
vi.mock("../config/identity.config.js", () => ({ loadIdentityConfig: loadIdentityConfigMock }));

const loadIndexingConfigMock = vi.fn().mockReturnValue({
  chunkSizeTokens: undefined,
  chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
  tokenizerModel: undefined,
  // Layer 3's RAPTOR loop (plan-phase-5.md) — disabled (empty tenantIds), so
  // main()'s real `if (indexingConfig.raptor.enabled)` branch never starts a
  // real scheduler/timer here, same reasoning as loadConnectorsConfigMock's
  // "disabled everywhere" comment above.
  raptor: { enabled: false, intervalMs: 1000, tenantIds: [] },
  // Layer 4's community-detection loop (plan-phase-5.md) — same
  // disabled-by-default reasoning as `raptor` above, so main()'s real
  // `if (indexingConfig.communityDetection.enabled)` branch never starts a
  // real scheduler/timer here either.
  communityDetection: { enabled: false, intervalMs: 1000, tenantIds: [] },
  resolution: { intervalMs: 1000, containerTimeoutMs: 1000, tenantIndexBuildTimeoutMs: 1000 },
});
vi.mock("../config/indexing.config.js", async (importActual) => {
  const actual = await importActual<typeof import("../config/indexing.config.js")>();
  return { ...actual, loadIndexingConfig: loadIndexingConfigMock };
});

const loadConnectorsConfigMock = vi.fn().mockReturnValue({
  confluence: { enabled: false, instances: [] },
  slack: { enabled: false, instances: [] },
  github: { enabled: false, instances: [] },
  code: { enabled: false, instances: [] },
  runtime: { schedulerTickIntervalMs: 60_000 },
});
// Partial mock: only `loadConnectorsConfig` is stubbed (fixed, disabled-
// everywhere config, so `main()`'s scheduler never starts for real — see
// this file's own header comment on why a live `setInterval` must never
// leak out of a unit test). The mapping helpers (`toConfluenceInstanceConfigs`
// etc.) stay REAL so `main()`'s actual (empty-array-in, empty-array-out)
// composition is exercised, not bypassed.
vi.mock("../config/connectors.config.js", async (importActual) => {
  const actual = await importActual<typeof import("../config/connectors.config.js")>();
  return { ...actual, loadConnectorsConfig: loadConnectorsConfigMock };
});

// --- connectors/webhook's own config namespace (plan-deliver-webhook-
// connector.md Phase 4) — `enabled: true`/`port: undefined` by default, so
// d.8b's "happy path" wiring (receiver constructed and started) is exercised
// by default; individual tests override this via `mockReturnValueOnce` to
// exercise the kill-switch/custom-port branches, same convention as
// `loadAccountsConfigMock` above.
const loadConnectorsWebhookConfigMock = vi.fn().mockReturnValue({
  port: undefined,
  enabled: true,
  rateLimit: { capacity: 120, refillPerSecond: 1 },
  bodySizeCapBytes: 1_048_576,
  batch: { enabled: true, maxItems: 100 },
  // plan-webhook-completion.md Phase 2 — WebhookSigningSecretCipher's
  // constructor validates this length synchronously at wiring time
  // (d.13-adjacent), so every test that doesn't override this mock needs a
  // real 32-byte key, not `undefined`.
  signingEncryptionKey: Buffer.alloc(32, 5),
  // plan-webhook-completion.md Phase 3/4 — the manifest-reconciliation
  // kill switch (gates DeliverManifestReconciliations' scheduler
  // registration) and the manifest item-count cap, both real by default so
  // d.8b's "happy path" wiring is exercised by default here too.
  manifestReconciliation: { enabled: true },
  manifest: { maxItems: 5000 },
});
vi.mock("../config/connectors-webhook.config.js", () => ({ loadConnectorsWebhookConfig: loadConnectorsWebhookConfigMock }));

// --- reconciliation/'s own config namespace (spec-reconciliation.md
// "Composition root wiring") — `enabled: true` (the kill switch's real
// default, `enabledUnlessLiterallyFalse`) but `tenantIds: []`, so main()'s
// real `if (reconciliationConfig.enabled && reconciliationConfig.tenantIds.length > 0)`
// gate never starts a real scheduler/timer by default here, same
// "disabled-by-empty-tenantIds" convention `loadIndexingConfigMock`'s own
// comment documents for raptor/communityDetection above. Individual tests
// override via `mockReturnValueOnce` to exercise the kill-switch/tenant-gate
// branches (acceptance criterion 14).
const loadReconciliationConfigMock = vi.fn().mockReturnValue({
  enabled: true,
  intervalMs: 1000,
  maxJudgmentsPerRun: 200,
  preFilterThreshold: 0.5,
  tenantIds: [],
  findCandidatesLimit: 20,
  listFactIdsPageSize: 50,
});
vi.mock("../config/reconciliation.config.js", () => ({ loadReconciliationConfig: loadReconciliationConfigMock }));

// `compactFactContextEnabled`/`toonEncodingEnabled` (docs/plans/
// plan-axi-mcp-adaptation.md Phases 2/3) — included in the default mock
// return value (code-review finding: they were previously omitted, so
// `mcpServerConfig.compactFactContextEnabled`/`.toonEncodingEnabled` in
// main.ts resolved to `undefined` in every test here, leaving that wiring
// with zero assertion coverage). `false`/`true` mirror `McpServerConfig`'s
// own documented defaults (`loadMcpServerConfig`'s doc comment).
const loadMcpServerConfigMock = vi.fn().mockReturnValue({ port: undefined, compactFactContextEnabled: false, toonEncodingEnabled: true });
vi.mock("../config/mcp-server.config.js", () => ({ loadMcpServerConfig: loadMcpServerConfigMock }));

const loadSearchConfigMock = vi.fn().mockReturnValue({
  overfetch: { factor: undefined, floor: undefined, cap: undefined },
  hydeTimeoutMs: undefined,
  defaultLimit: undefined,
  ranking: {},
});
// Partial mock: only `loadSearchConfig` is stubbed; `buildRankingWeights`
// stays REAL (same convention as `indexing.config.js`'s `buildChunkerOverrides`
// above) so main()'s actual (config-in, RankingWeights-out) composition is
// exercised, not bypassed.
vi.mock("../config/search.config.js", async (importActual) => {
  const actual = await importActual<typeof import("../config/search.config.js")>();
  return { ...actual, loadSearchConfig: loadSearchConfigMock };
});

const loadWikiConfigMock = vi.fn().mockReturnValue({
  port: undefined,
  reconcile: { window: undefined, minPersistence: undefined, jaccardMin: undefined },
  goLive: { minStableRuns: undefined, maxDriftPct: undefined },
  rateLimit: { capacity: undefined, refillPerSecond: undefined },
  // `/wiki/api/answer`'s own dedicated bucket (wiki.config.ts), independent
  // of `rateLimit` above — undefined by default here too, so main()'s real
  // fallback-to-shipped-default branch is exercised unless a test overrides
  // it (mirrors `rateLimit`'s own convention immediately above).
  answerRateLimit: { capacity: undefined, refillPerSecond: undefined },
  answerSynthesisEnabled: false,
  renderP95TargetMs: undefined,
  defaultAccessLevel: "internal",
  // docs/plans/plan-complete-wiki.md Phase 6 — disabled by default (mirrors
  // the real loader's own default-OFF kill switch), so main()'s Confluence
  // export wiring block is a no-op for every test in this file EXCEPT the
  // ones that explicitly override this mock to enable it.
  confluenceExport: { enabled: false, intervalMs: 604_800_000, encryptionKey: undefined, allowPrivateNetwork: false, requestTimeoutMs: 10_000 },
});
vi.mock("../config/wiki.config.js", () => ({ loadWikiConfig: loadWikiConfigMock }));

// --- @knowhow/mcp-server mock: `createMcpServer` is mcp-server/'s ONE owned
// adapter (its real HTTP transport — `node:http`'s `createServer` +
// `.listen()`), the exact "port/SDK boundary" this file's own header comment
// says is correct to mock rather than exercise for real — a real `main()`
// unit test must never actually bind a TCP socket (that belongs to
// mcp-server/'s own transport integration test, per rule-testing rule 7).
const mcpListenMock = vi.fn();
const createMcpServerMock = vi.fn().mockReturnValue({
  server: { listen: mcpListenMock },
  close: vi.fn().mockResolvedValue(undefined),
});
// `toonEncoder` — mcp-server/'s real `ToonEncoderPort` singleton
// (docs/plans/plan-axi-mcp-adaptation.md Phase 3; rule-testing rule 4) —
// main.ts only threads this value into `mcpServerDeps.toonEncoder` and never
// calls `.encode()` itself (that only happens inside mcp-server/'s own
// request handling, which `createMcpServer` being mocked here already
// short-circuits), so an inert stub satisfying the port shape is sufficient.
const toonEncoderMock = { encode: vi.fn(() => "") };
vi.mock("@knowhow/mcp-server", () => ({ createMcpServer: createMcpServerMock, toonEncoder: toonEncoderMock }));

// --- @knowhow/wiki partial mock: `createWikiServer` is wiki/'s ONE owned
// HTTP-transport adapter — same "must never actually bind a TCP socket in a
// unit test" reasoning as `@knowhow/mcp-server` above. Everything else
// main.ts imports from `@knowhow/wiki` (`GetPage`/`GetStructureTree`/
// `Search`/`PgStructureStore`) stays REAL — none of their constructors do
// I/O (mirrors the `@knowhow/embedding` partial-mock convention above), so
// main()'s actual wiring composition is exercised, not bypassed.
const wikiListenMock = vi.fn();
const createWikiServerMock = vi.fn().mockReturnValue({
  server: { listen: wikiListenMock },
  close: vi.fn().mockResolvedValue(undefined),
});
vi.mock("@knowhow/wiki", async (importActual) => {
  const actual = await importActual<typeof import("@knowhow/wiki")>();
  return { ...actual, createWikiServer: createWikiServerMock };
});

const loadMarketingConfigMock = vi.fn().mockReturnValue({ port: undefined, staticDir: "/tmp/marketing-static" });
vi.mock("../config/marketing.config.js", () => ({ loadMarketingConfig: loadMarketingConfigMock }));

// --- ./bootstrap/marketing-server.js mock: `createMarketingServer` is the
// marketing site's ONE owned HTTP-transport adapter (a plain node:http
// static-file server — docs/adr/0002) — same "must never actually bind a
// TCP socket in a unit test" reasoning as @knowhow/mcp-server/@knowhow/wiki
// above. It's a local bootstrap/ module rather than a package barrel (see
// its own header comment for why: packages/marketing has no
// backend-importable code), so it's mocked directly by path, not via
// importActual partial-mock.
const marketingListenMock = vi.fn();
const marketingServerOnMock = vi.fn();
const createMarketingServerMock = vi.fn().mockReturnValue({
  server: { listen: marketingListenMock, on: marketingServerOnMock },
  close: vi.fn().mockResolvedValue(undefined),
});
vi.mock("../bootstrap/marketing-server.js", () => ({ createMarketingServer: createMarketingServerMock }));

// --- WP10 config mocks (docs/plans/plan-management-plane.md "Composition-
// root wiring + build pipeline") — same fixed-fake-config convention as
// every other loader mock above. `transportEnabled`/`publicSignupEnabled`/
// `uiEnabled` default `true` here, matching each loader's own real default
// (D9/D5), so the "happy path" wiring at d.13/d.14 is exercised by default;
// individual tests override these via `vi.mocked(...).mockReturnValueOnce`
// to exercise the gated-off and skip-on-throw branches.
const loadAccountsConfigMock = vi.fn().mockReturnValue({
  port: undefined,
  transportEnabled: true,
  publicSignupEnabled: true,
  sessionTtlMs: 3_600_000,
  invitationTtlMs: 86_400_000,
  passwordResetTtlMs: 3_600_000,
  trustedProxyHops: 1,
});
vi.mock("../config/accounts.config.js", () => ({ loadAccountsConfig: loadAccountsConfigMock }));

const loadAdminConfigMock = vi.fn().mockReturnValue({ port: undefined, uiEnabled: true, staticDir: "/tmp/admin-static" });
vi.mock("../config/admin.config.js", () => ({ loadAdminConfig: loadAdminConfigMock }));

// --- @knowhow/accounts partial mock: `createAccountsServer` is accounts/'s
// ONE owned HTTP-transport adapter — same "must never actually bind a TCP
// socket in a unit test" reasoning as @knowhow/mcp-server/@knowhow/wiki
// above. Everything else main.ts imports from `@knowhow/accounts`
// (`RegisterAccount`/`Login`/.../`PgUserRepository`/etc.) stays REAL — none
// of their constructors do I/O (mirrors the `@knowhow/wiki` partial-mock
// convention above), so main()'s actual d.13 wiring composition (which
// use-case gets which dependency) is exercised, not bypassed.
// `OidcLoginAttemptPurgeScheduler` (a real-timer fake-class exception, same
// reasoning as `RaptorScheduler`/`CommunityDetectionScheduler`/
// `ReconciliationScheduler` below) was deleted along with the rest of the
// pre-Phase-4 in-repo OIDC adapters (plan-knowhow-phase-3.md Phase 4) —
// nothing in main.ts constructs a real-timer scheduler for SSO anymore.
const accountsListenMock = vi.fn();
const accountsServerOnMock = vi.fn();
const createAccountsServerMock = vi.fn().mockReturnValue({
  server: { listen: accountsListenMock, on: accountsServerOnMock },
  close: vi.fn().mockResolvedValue(undefined),
});
vi.mock("@knowhow/accounts", async (importActual) => {
  const actual = await importActual<typeof import("@knowhow/accounts")>();
  return {
    ...actual,
    createAccountsServer: createAccountsServerMock,
  };
});

// --- ./bootstrap/admin-server.js mock: `createAdminServer` is
// packages/admin's ONE owned HTTP-transport adapter (a plain node:http
// static-file server, mirroring bootstrap/marketing-server.js — docs/adr/
// 0005) — same "must never actually bind a TCP socket in a unit test"
// reasoning as the marketing-server mock above. It's a local bootstrap/
// module rather than a package barrel (see its own header comment for why:
// packages/admin has no backend-importable code), so it's mocked directly
// by path, not via importActual partial-mock.
const adminListenMock = vi.fn();
const adminServerOnMock = vi.fn();
const createAdminServerMock = vi.fn().mockReturnValue({
  server: { listen: adminListenMock, on: adminServerOnMock },
  close: vi.fn().mockResolvedValue(undefined),
});
vi.mock("../bootstrap/admin-server.js", () => ({ createAdminServer: createAdminServerMock }));

// --- @knowhow/indexing spy-subclass mock: `importActual` keeps every real
// class's actual behavior (main()'s own header comment already establishes
// that none of these constructors do I/O), so wrapping a handful of them in
// a subclass that calls `super(...)` then records the constructor args
// preserves the REAL wiring behavior while making it observable — a
// finer-grained version of the same "mock only the collaborator boundary"
// judgment call this file's other mocks already make. `RaptorScheduler`/
// `CommunityDetectionScheduler` are the one exception (full fakes, not
// spy-subclasses): both own a real interval-loop side effect (`.start()` ->
// `setInterval`, defaulting to a real timer since main() never injects a
// custom `ScheduleTick`) that must never fire for real in a unit test
// (rule-testing rule 6), mirroring exactly why `@knowhow/mcp-server`'s/
// `@knowhow/wiki`'s own transports are fully faked above.
const {
  documentIngestServiceCtorMock,
  umapGmmClusterEngineCtorMock,
  buildRaptorTreeCtorMock,
  detectCommunitiesCtorMock,
  raptorSchedulerCtorMock,
  raptorSchedulerStartMock,
  communityDetectionSchedulerCtorMock,
  communityDetectionSchedulerStartMock,
  resolveCrossFileEdgesCtorMock,
  resolutionSchedulerCtorMock,
  resolutionSchedulerStartMock,
} = vi.hoisted(() => ({
  documentIngestServiceCtorMock: vi.fn(),
  umapGmmClusterEngineCtorMock: vi.fn(),
  buildRaptorTreeCtorMock: vi.fn(),
  detectCommunitiesCtorMock: vi.fn(),
  raptorSchedulerCtorMock: vi.fn(),
  raptorSchedulerStartMock: vi.fn(),
  communityDetectionSchedulerCtorMock: vi.fn(),
  communityDetectionSchedulerStartMock: vi.fn(),
  // docs/plans/plan-code-ast-analysis.md Phase 4 — `ResolveCrossFileEdges`
  // is spy-subclassed (real behavior, recorded ctor args, same rationale as
  // `DetectCommunities`/`BuildRaptorTree` above); `ResolutionScheduler` is a
  // full fake for the identical real-timer reason `RaptorScheduler`/
  // `CommunityDetectionScheduler` are faked (own `.start()` -> a real
  // `setInterval`, since main() never injects a custom `scheduleTick`).
  resolveCrossFileEdgesCtorMock: vi.fn(),
  resolutionSchedulerCtorMock: vi.fn(),
  resolutionSchedulerStartMock: vi.fn(),
}));

vi.mock("@knowhow/indexing", async (importActual) => {
  const actual = await importActual<Record<string, any>>();

  class SpyDocumentIngestService extends actual.DocumentIngestService {
    constructor(...args: any[]) {
      super(...(args as [any]));
      documentIngestServiceCtorMock(...args);
    }
  }
  class SpyUmapGmmClusterEngine extends actual.UmapGmmClusterEngine {
    constructor(...args: any[]) {
      super(...(args as [any]));
      umapGmmClusterEngineCtorMock(...args);
    }
  }
  class SpyBuildRaptorTree extends actual.BuildRaptorTree {
    constructor(...args: any[]) {
      super(...(args as [any]));
      buildRaptorTreeCtorMock(...args);
    }
  }
  class SpyDetectCommunities extends actual.DetectCommunities {
    constructor(...args: any[]) {
      super(...(args as [any]));
      detectCommunitiesCtorMock(...args);
    }
  }
  class FakeRaptorScheduler {
    constructor(opts: unknown) {
      raptorSchedulerCtorMock(opts);
    }
    start() {
      raptorSchedulerStartMock();
    }
  }
  class FakeCommunityDetectionScheduler {
    constructor(opts: unknown) {
      communityDetectionSchedulerCtorMock(opts);
    }
    start() {
      communityDetectionSchedulerStartMock();
    }
  }
  class SpyResolveCrossFileEdges extends actual.ResolveCrossFileEdges {
    constructor(...args: any[]) {
      super(...(args as [any]));
      resolveCrossFileEdgesCtorMock(...args);
    }
  }
  class FakeResolutionScheduler {
    constructor(opts: unknown) {
      resolutionSchedulerCtorMock(opts);
    }
    start() {
      resolutionSchedulerStartMock();
    }
  }

  return {
    ...actual,
    DocumentIngestService: SpyDocumentIngestService,
    UmapGmmClusterEngine: SpyUmapGmmClusterEngine,
    BuildRaptorTree: SpyBuildRaptorTree,
    DetectCommunities: SpyDetectCommunities,
    RaptorScheduler: FakeRaptorScheduler,
    CommunityDetectionScheduler: FakeCommunityDetectionScheduler,
    ResolveCrossFileEdges: SpyResolveCrossFileEdges,
    ResolutionScheduler: FakeResolutionScheduler,
  };
});

// --- @knowhow/reconciliation spy-subclass + fake mock (acceptance criterion
// 14): `ReconciliationSweep` is spy-subclassed (real behavior, recorded ctor
// args — same rationale as `DetectCommunities` above). `ReconciliationScheduler`
// is a full fake, not a spy-subclass, for the identical real-timer reason
// `RaptorScheduler`/`CommunityDetectionScheduler` are faked above — main()
// never injects a custom `scheduleTick`, so a spy-subclass would still start
// a real `setInterval`.
const { reconciliationSweepCtorMock, reconciliationSchedulerCtorMock, reconciliationSchedulerStartMock } = vi.hoisted(
  () => ({
    reconciliationSweepCtorMock: vi.fn(),
    reconciliationSchedulerCtorMock: vi.fn(),
    reconciliationSchedulerStartMock: vi.fn(),
  }),
);

vi.mock("@knowhow/reconciliation", async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  class SpyReconciliationSweep extends actual.ReconciliationSweep {
    constructor(...args: any[]) {
      super(...(args as [any]));
      reconciliationSweepCtorMock(...args);
    }
  }
  class FakeReconciliationScheduler {
    constructor(opts: unknown) {
      reconciliationSchedulerCtorMock(opts);
    }
    start() {
      reconciliationSchedulerStartMock();
    }
  }
  return {
    ...actual,
    ReconciliationSweep: SpyReconciliationSweep,
    ReconciliationScheduler: FakeReconciliationScheduler,
  };
});

// --- connector-plugin spy-subclass mocks: same "importActual + subclass to
// record ctor args" rationale as `@knowhow/indexing` above. Each of these
// four barrels exports exactly ONE class (the composition root's "one
// registration line" per connector — see main.ts's own d.8 comment), so
// wrapping it is a one-class edit per package.
const {
  confluenceConnectorCtorMock,
  slackConnectorCtorMock,
  githubConnectorCtorMock,
  codeConnectorCtorMock,
} = vi.hoisted(() => ({
  confluenceConnectorCtorMock: vi.fn(),
  slackConnectorCtorMock: vi.fn(),
  githubConnectorCtorMock: vi.fn(),
  codeConnectorCtorMock: vi.fn(),
}));

vi.mock("@knowhow/connectors-confluence", async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  class SpyConfluenceConnector extends actual.ConfluenceConnector {
    constructor(...args: any[]) {
      super(...(args as [any]));
      confluenceConnectorCtorMock(...args);
    }
  }
  return { ...actual, ConfluenceConnector: SpyConfluenceConnector };
});

vi.mock("@knowhow/connectors-slack", async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  class SpySlackConnector extends actual.SlackConnector {
    constructor(...args: any[]) {
      super(...(args as [any]));
      slackConnectorCtorMock(...args);
    }
  }
  return { ...actual, SlackConnector: SpySlackConnector };
});

vi.mock("@knowhow/connectors-github", async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  class SpyGitHubConnector extends actual.GitHubConnector {
    constructor(...args: any[]) {
      super(...(args as [any]));
      githubConnectorCtorMock(...args);
    }
  }
  return { ...actual, GitHubConnector: SpyGitHubConnector };
});

vi.mock("@knowhow/connectors-code", async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  class SpyCodeConnector extends actual.CodeConnector {
    constructor(...args: any[]) {
      super(...(args as [any]));
      codeConnectorCtorMock(...args);
    }
  }
  return { ...actual, CodeConnector: SpyCodeConnector };
});

// --- @knowhow/connectors-runtime spy-subclass + fake mock: `RunDueSyncs`/
// `TriggerFullSync` are spy-subclassed (real behavior, recorded ctor args —
// same rationale as `@knowhow/indexing` above) so this suite can assert
// exactly what `connectorRuntimeDeps` (main.ts d.8) contained, including the
// connector-registry Map's real keys/values. `IntervalScheduler` is a full
// fake, not a spy-subclass, for the same real-timer reason RaptorScheduler/
// CommunityDetectionScheduler are faked above — main() never injects a
// custom `ScheduleTick`, so a spy-subclass would still start a real
// `setInterval`.
const {
  runDueSyncsCtorMock,
  triggerFullSyncCtorMock,
  intervalSchedulerCtorMock,
  intervalSchedulerStartMock,
  ingestPushEventCtorMock,
  deliverPushEventsCtorMock,
} = vi.hoisted(() => ({
  runDueSyncsCtorMock: vi.fn(),
  triggerFullSyncCtorMock: vi.fn(),
  intervalSchedulerCtorMock: vi.fn(),
  intervalSchedulerStartMock: vi.fn(),
  // plan-deliver-webhook-connector.md Phase 4 (d.8b) — same ctor-arg-capture
  // rationale as runDueSyncsCtorMock/triggerFullSyncCtorMock above.
  ingestPushEventCtorMock: vi.fn(),
  deliverPushEventsCtorMock: vi.fn(),
}));

vi.mock("@knowhow/connectors-runtime", async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  class SpyRunDueSyncs extends actual.RunDueSyncs {
    constructor(...args: any[]) {
      super(...(args as [any]));
      runDueSyncsCtorMock(...args);
    }
  }
  class SpyTriggerFullSync extends actual.TriggerFullSync {
    constructor(...args: any[]) {
      super(...(args as [any]));
      triggerFullSyncCtorMock(...args);
    }
  }
  // plan-deliver-webhook-connector.md Phase 4 (d.8b) — spy-subclassed the
  // SAME way as SpyRunDueSyncs/SpyTriggerFullSync above: real behavior kept
  // (constructor delegates via `super`), ctor args recorded for assertions,
  // and `.prototype.execute` stays spy-able via `vi.spyOn` (neither subclass
  // overrides `execute`, so the inherited method is reachable/shadowable the
  // same way `RunDueSyncs.prototype.execute` already is in this file's
  // "starts the connector interval scheduler..." test).
  class SpyIngestPushEvent extends actual.IngestPushEvent {
    constructor(...args: any[]) {
      super(...(args as [any]));
      ingestPushEventCtorMock(...args);
    }
  }
  class SpyDeliverPushEvents extends actual.DeliverPushEvents {
    constructor(...args: any[]) {
      super(...(args as [any]));
      deliverPushEventsCtorMock(...args);
    }
  }
  class FakeIntervalScheduler {
    private readonly opts: unknown;
    constructor(opts: unknown) {
      this.opts = opts;
      intervalSchedulerCtorMock(opts);
    }
    start() {
      // Passes this instance's own ctor `opts` through, so a test can tell
      // WHICH scheduler instance's start() was called (by its distinguishing
      // `intervalMs`) instead of only knowing that some IntervalScheduler,
      // out of however many main() constructs, had start() called at least
      // once (rule-testing rule 2 — the interaction being specified here is
      // "this specific scheduler started", not "a scheduler started").
      intervalSchedulerStartMock(this.opts);
    }
  }
  return {
    ...actual,
    RunDueSyncs: SpyRunDueSyncs,
    TriggerFullSync: SpyTriggerFullSync,
    IngestPushEvent: SpyIngestPushEvent,
    DeliverPushEvents: SpyDeliverPushEvents,
    IntervalScheduler: FakeIntervalScheduler,
  };
});

// --- @knowhow/connectors-webhook partial mock (plan-deliver-webhook-
// connector.md Phase 4, d.8b): `createWebhookReceiverServer` is
// connectors/webhook's ONE owned HTTP-transport adapter — same "must never
// actually bind a TCP socket in a unit test" reasoning as
// @knowhow/mcp-server/@knowhow/wiki/@knowhow/accounts above. `ReceiveWebhook`
// is spy-subclassed (real behavior, recorded ctor args) — same rationale as
// `RunDueSyncs`/`TriggerFullSync` above — so this suite can assert exactly
// what d.8b constructed it with. `PgWebhookContainerStore`/
// `TokenBucketRateLimiter` stay REAL (neither does I/O in its constructor).
const webhookListenMock = vi.fn();
const webhookServerOnMock = vi.fn();
const createWebhookReceiverServerMock = vi.fn().mockReturnValue({
  server: { listen: webhookListenMock, on: webhookServerOnMock },
  close: vi.fn().mockResolvedValue(undefined),
});
const receiveWebhookCtorMock = vi.fn();
vi.mock("@knowhow/connectors-webhook", async (importActual) => {
  const actual = await importActual<Record<string, any>>();
  class SpyReceiveWebhook extends actual.ReceiveWebhook {
    constructor(...args: any[]) {
      super(...(args as [any]));
      receiveWebhookCtorMock(...args);
    }
  }
  return { ...actual, ReceiveWebhook: SpyReceiveWebhook, createWebhookReceiverServer: createWebhookReceiverServerMock };
});

// Dynamic (not static top-level) import of the real (mocked-dependencies)
// module for the `buildTenantPoolMap` / `main()` behavior tests below. This
// must be dynamic and deferred to `beforeAll` rather than a static
// `import ... from "../main.js"`: a static import is itself hoisted above
// this file's own `const ...Mock = vi.fn()...` declarations, so by the time
// it pulled in `pg`'s mocked factory the referenced `PoolMock` etc. would
// still be in the temporal dead zone. Deferring to `beforeAll` runs it after
// this file's top-level code has finished, avoiding that.
//
// At the time this import runs, `process.argv[1]` is whatever the test
// runner's own argv[1] is, which never matches this file's resolved URL, so
// the entry-point guard stays inert here — `main()` is not auto-invoked by
// this import.
let mainModule: typeof import("../main.js");

// The shipped defaults `TokenBucketRateLimiter` (and `createWikiServer`'s
// own fallback) fall back to when a WIKI_*RATE_LIMIT* env var is unset —
// used below to prove main()'s wiring preserves that exact fallback
// behavior when wikiConfig.rateLimit/answerRateLimit are undefined. Same
// dynamic-import-deferred-to-beforeAll reasoning as `mainModule` above: a
// static top-level `import ... from "@knowhow/wiki"` would eagerly trigger
// this file's own `vi.mock("@knowhow/wiki", ...)` factory (which references
// `createWikiServerMock`) before that `const` has initialized, throwing a
// TDZ ReferenceError.
let wikiRateLimitDefaults: {
  DEFAULT_RATE_LIMIT_CAPACITY: number;
  DEFAULT_RATE_LIMIT_REFILL_PER_SECOND: number;
  DEFAULT_ANSWER_RATE_LIMIT_CAPACITY: number;
  DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND: number;
};

const ORIGINAL_ARGV = process.argv;
const ORIGINAL_EXIT_CODE = process.exitCode;

beforeAll(async () => {
  mainModule = await import("../main.js");
  const wikiModule = await import("@knowhow/wiki");
  wikiRateLimitDefaults = {
    DEFAULT_RATE_LIMIT_CAPACITY: wikiModule.DEFAULT_RATE_LIMIT_CAPACITY,
    DEFAULT_RATE_LIMIT_REFILL_PER_SECOND: wikiModule.DEFAULT_RATE_LIMIT_REFILL_PER_SECOND,
    DEFAULT_ANSWER_RATE_LIMIT_CAPACITY: wikiModule.DEFAULT_ANSWER_RATE_LIMIT_CAPACITY,
    DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND: wikiModule.DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  poolInstances.length = 0;
  loadTenancyConfigMock.mockReturnValue({
    defaultDbUrl: "postgres://fake-user:fake-pass@fake-host:5432/fake-default",
  });
  // Fake, instantly-resolved token counter — see the `@knowhow/embedding`
  // mock above for why this exists.
  xenovaTokenCounterCreateMock.mockResolvedValue({ countTokens: (text: string) => text.length });
  // Reset the fake embedder back to the schema-fixed width so every test
  // that doesn't deliberately exercise the mismatch guard (d.6) gets a
  // passing `main()` run.
  setFakeEmbedderDimensions(384);
});

afterEach(() => {
  process.argv = ORIGINAL_ARGV;
  process.exitCode = ORIGINAL_EXIT_CODE;
});

describe("selectRawChatModel", () => {
  it("selects LmStudioChatModel with the pinned defaults when provider is undefined", () => {
    const result = mainModule.selectRawChatModel({
      provider: undefined,
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    } as never);

    expect(result.provider).toBe("lm-studio");
    expect(result.host).toBe("http://localhost:1234/v1");
    expect(result.model).toBe("local-model");
  });

  it("selects LmStudioChatModel with provider explicitly set to 'lm-studio'", () => {
    const result = mainModule.selectRawChatModel({
      provider: "lm-studio",
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    } as never);

    expect(result.provider).toBe("lm-studio");
  });

  it("uses config.lmStudio.baseUrl/model verbatim when both are set, instead of the built-in defaults", () => {
    const result = mainModule.selectRawChatModel({
      provider: "lm-studio",
      endpoint: undefined,
      lmStudio: { baseUrl: "http://custom-host:9999/v1", model: "custom-model-id" },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    } as never);

    expect(result.host).toBe("http://custom-host:9999/v1");
    expect(result.model).toBe("custom-model-id");
  });

  it("falls back to the built-in default base URL only, when only baseUrl is unset", () => {
    const result = mainModule.selectRawChatModel({
      provider: "lm-studio",
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: "custom-model-id" },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    } as never);

    expect(result.host).toBe("http://localhost:1234/v1");
    expect(result.model).toBe("custom-model-id");
  });

  it("falls back to the built-in default model only, when only model is unset", () => {
    const result = mainModule.selectRawChatModel({
      provider: "lm-studio",
      endpoint: undefined,
      lmStudio: { baseUrl: "http://custom-host:9999/v1", model: undefined },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    } as never);

    expect(result.host).toBe("http://custom-host:9999/v1");
    expect(result.model).toBe("local-model");
  });

  it("falls back to the lm-studio branch for an unrecognized provider string", () => {
    const result = mainModule.selectRawChatModel({
      provider: "totally-bogus-provider",
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    } as never);

    expect(result.provider).toBe("lm-studio");
  });

  it("throws the exact BEDROCK_REGION message when provider is bedrock and region is unset", () => {
    expect(() =>
      mainModule.selectRawChatModel({
        provider: "bedrock",
        endpoint: undefined,
        lmStudio: { baseUrl: undefined, model: undefined },
        bedrock: { region: undefined, modelId: "claude-model" },
        vertex: { projectId: undefined, location: undefined, modelId: undefined },
      } as never),
    ).toThrow("BEDROCK_REGION is required when LLM_PROVIDER=bedrock");
  });

  it("selects BedrockChatModel with the exact region/modelId when provider is bedrock and region is set", () => {
    const result = mainModule.selectRawChatModel({
      provider: "bedrock",
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      bedrock: { region: "us-east-1", modelId: "claude-model-x" },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
    } as never);

    expect(result.provider).toBe("bedrock");
    expect(result.host).toBe("us-east-1");
    expect(result.model).toBe("claude-model-x");
  });

  it("throws the exact VERTEX_* message when provider is vertex and only projectId is unset", () => {
    expect(() =>
      mainModule.selectRawChatModel({
        provider: "vertex",
        endpoint: undefined,
        lmStudio: { baseUrl: undefined, model: undefined },
        bedrock: { region: undefined, modelId: undefined },
        vertex: { projectId: undefined, location: "us-central1", modelId: "gemini-x" },
      } as never),
    ).toThrow(
      "VERTEX_PROJECT_ID, VERTEX_LOCATION, and VERTEX_MODEL_ID are all required when LLM_PROVIDER=vertex",
    );
  });

  it("throws the exact VERTEX_* message when provider is vertex and only location is unset", () => {
    expect(() =>
      mainModule.selectRawChatModel({
        provider: "vertex",
        endpoint: undefined,
        lmStudio: { baseUrl: undefined, model: undefined },
        bedrock: { region: undefined, modelId: undefined },
        vertex: { projectId: "my-project", location: undefined, modelId: "gemini-x" },
      } as never),
    ).toThrow(
      "VERTEX_PROJECT_ID, VERTEX_LOCATION, and VERTEX_MODEL_ID are all required when LLM_PROVIDER=vertex",
    );
  });

  it("throws the exact VERTEX_* message when provider is vertex and only modelId is unset", () => {
    expect(() =>
      mainModule.selectRawChatModel({
        provider: "vertex",
        endpoint: undefined,
        lmStudio: { baseUrl: undefined, model: undefined },
        bedrock: { region: undefined, modelId: undefined },
        vertex: { projectId: "my-project", location: "us-central1", modelId: undefined },
      } as never),
    ).toThrow(
      "VERTEX_PROJECT_ID, VERTEX_LOCATION, and VERTEX_MODEL_ID are all required when LLM_PROVIDER=vertex",
    );
  });

  it("selects VertexChatModel with the exact projectId/location/modelId when all three are set", () => {
    const result = mainModule.selectRawChatModel({
      provider: "vertex",
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: "my-project", location: "us-central1", modelId: "gemini-x" },
    } as never);

    expect(result.provider).toBe("vertex");
    expect(result.host).toBe("us-central1");
    expect(result.model).toBe("gemini-x");
  });

  // docs/plans/plan-feihoa-indexing-provider.md Phase 4; ADR 0008.
  it("throws the exact FEIHOA_API_KEY message when provider is feihoa and apiKey is unset", () => {
    expect(() =>
      mainModule.selectRawChatModel({
        provider: "feihoa",
        endpoint: undefined,
        lmStudio: { baseUrl: undefined, model: undefined },
        bedrock: { region: undefined, modelId: undefined },
        vertex: { projectId: undefined, location: undefined, modelId: undefined },
        feihoa: { apiKey: undefined, baseUrl: "https://api.feihoa.com/v1", model: "Qwen3.8-27B-Uncensored" },
      } as never),
    ).toThrow("FEIHOA_API_KEY is required when LLM_PROVIDER=feihoa");
  });

  it("selects FeihoaChatModel with the exact baseUrl/model when provider is feihoa and apiKey is set", () => {
    const result = mainModule.selectRawChatModel({
      provider: "feihoa",
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
      feihoa: {
        apiKey: "feihoa-secret",
        baseUrl: "https://custom.feihoa.example/v1",
        model: "custom-feihoa-model",
        maxQueueWaitMs: 60000,
        requestTimeoutMs: 5000,
      },
    } as never);

    expect(result.provider).toBe("feihoa");
    expect(result.host).toBe("https://custom.feihoa.example/v1");
    expect(result.model).toBe("custom-feihoa-model");
  });

  it("passes an optional meter through to FeihoaChatModel so its retry counter can be created, when one is supplied", () => {
    const createCounter = vi.fn(() => ({ add: vi.fn() }));
    const meter = { createCounter } as unknown as Meter;

    mainModule.selectRawChatModel(
      {
        provider: "feihoa",
        endpoint: undefined,
        lmStudio: { baseUrl: undefined, model: undefined },
        bedrock: { region: undefined, modelId: undefined },
        vertex: { projectId: undefined, location: undefined, modelId: undefined },
        feihoa: { apiKey: "feihoa-secret", baseUrl: "https://api.feihoa.com/v1", model: "Qwen3.8-27B-Uncensored" },
      } as never,
      meter,
    );

    expect(createCounter).toHaveBeenCalledWith(
      "knowhow.llm_provider.feihoa.retry_total",
      expect.objectContaining({ unit: "{retry}" }),
    );
  });

  it("does not throw when meter is omitted for a feihoa provider (metrics are optional)", () => {
    expect(() =>
      mainModule.selectRawChatModel({
        provider: "feihoa",
        endpoint: undefined,
        lmStudio: { baseUrl: undefined, model: undefined },
        bedrock: { region: undefined, modelId: undefined },
        vertex: { projectId: undefined, location: undefined, modelId: undefined },
        feihoa: { apiKey: "feihoa-secret", baseUrl: "https://api.feihoa.com/v1", model: "Qwen3.8-27B-Uncensored" },
      } as never),
    ).not.toThrow();
  });

  it("works correctly when invoked with an overridden provider (Phase 5's indexing-scoped call shape), reading only config.feihoa.* regardless of config.provider's own value", () => {
    // Simulates Phase 5's `selectRawChatModel({ ...llmProviderConfig, provider: indexingProvider })`
    // call shape ahead of that phase landing — proves this branch never
    // re-reads `config.provider` after the switch dispatched on it.
    const result = mainModule.selectRawChatModel({
      provider: "feihoa",
      endpoint: undefined,
      lmStudio: { baseUrl: undefined, model: undefined },
      bedrock: { region: undefined, modelId: undefined },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
      feihoa: { apiKey: "feihoa-secret", baseUrl: "https://api.feihoa.com/v1", model: "Qwen3.8-27B-Uncensored" },
    } as never);

    expect(result.provider).toBe("feihoa");
  });
});

// docs/adr/0009-tier1-plugin-loading-mechanism.md — Gate 1/Gate 2 unit
// coverage (PL2/PL4/PL9/PL11's own boot-time acceptance criteria), exercised
// directly against `resolveTier1SsoProvider` (main.ts's own exported
// composition-root helper, same `selectRawChatModel`/`buildTenantPoolMap`
// precedent above) rather than against a full `main()` boot — no real
// `@knowhow/enterprise` build exists to import in this repo (PL1/PL2), so
// `importEnterpriseModule` is faked here; Phase 5's E2E is the full-boot
// proof once that package exists.
describe("resolveTier1SsoProvider", () => {
  function fakeCounter(): Pick<Counter, "add"> & { calls: Array<[number, Record<string, string> | undefined]> } {
    const calls: Array<[number, Record<string, string> | undefined]> = [];
    return {
      calls,
      add: (value: number, attributes?: Record<string, string>) => {
        calls.push([value, attributes]);
      },
    };
  }

  function fakeLicenseStatusProvider(
    status: Awaited<ReturnType<import("@knowhow/licensing").LicenseStatusProvider["getStatus"]>> | (() => never),
  ): Pick<import("@knowhow/licensing").LicenseStatusProvider, "getStatus"> {
    const getStatus: import("@knowhow/licensing").LicenseStatusProvider["getStatus"] = vi.fn(async () => {
      if (typeof status === "function") {
        return status();
      }
      return status;
    });
    return { getStatus };
  }

  it("PL11: TIER1_PLUGIN_ENABLED=false short-circuits to NoOpSsoProvider before Gate 1's import is even attempted, regardless of license state", async () => {
    const loadTotalCounter = fakeCounter();
    const importEnterpriseModule = vi.fn();

    const provider = await mainModule.resolveTier1SsoProvider({
      tier1PluginEnabled: false,
      isManagedMode: false,
      licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
      loadTotalCounter,
      importEnterpriseModule,
    });

    expect(importEnterpriseModule).not.toHaveBeenCalled();
    expect(loadTotalCounter.calls).toEqual([[1, { outcome: "absent" }]]);
    // Behavioral proof, not just an instanceof check — this is the fail-
    // closed contract PL10/PL11 actually care about.
    await expect(provider.resolveLoginMethod({ email: "a@b.test" })).resolves.toEqual({ method: "password" });
  });

  it("PL2: a module-not-found import() resolves to NoOpSsoProvider, outcome absent, with no console.error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const loadTotalCounter = fakeCounter();
      const provider = await mainModule.resolveTier1SsoProvider({
        tier1PluginEnabled: true,
        isManagedMode: false,
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
        loadTotalCounter,
        importEnterpriseModule: () => Promise.reject(new Error("Cannot find module '@knowhow/enterprise'")),
      });

      expect(loadTotalCounter.calls).toEqual([[1, { outcome: "absent" }]]);
      expect(errorSpy).not.toHaveBeenCalled();
      await expect(provider.resolveLoginMethod({ email: "a@b.test" })).resolves.toEqual({ method: "password" });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("Gate 1: an import() failure that is NOT module-not-found (a corrupted -enterprise build throwing during its own init) still resolves to NoOpSsoProvider/outcome absent, but IS logged via console.error — unlike the PL2 module-not-found case above (code-review finding, fixed 2026-09-10)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const loadTotalCounter = fakeCounter();
      const provider = await mainModule.resolveTier1SsoProvider({
        tier1PluginEnabled: true,
        isManagedMode: false,
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
        loadTotalCounter,
        importEnterpriseModule: () => Promise.reject(new Error("SyntaxError: unexpected token in corrupted bundle")),
      });

      expect(loadTotalCounter.calls).toEqual([[1, { outcome: "absent" }]]);
      expect(errorSpy).toHaveBeenCalledWith(
        "tier1-plugin: @knowhow/enterprise import failed with an unexpected error",
        expect.objectContaining({ reason: "SyntaxError: unexpected token in corrupted bundle", imageVariant: "self-hosted" }),
      );
      await expect(provider.resolveLoginMethod({ email: "a@b.test" })).resolves.toEqual({ method: "password" });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it.each([
    ["valid", { state: "valid" }],
    ["warning", { state: "warning", reason: "subscription_lapsed", notValidSince: new Date(), disablesAt: new Date() }],
  ] as const)("PL4: self-hosted + %s license activates the real provider (outcome loaded)", async (_label, status) => {
    const loadTotalCounter = fakeCounter();
    const realProvider = { resolveLoginMethod: async () => ({ method: "sso", startUrl: "https://idp/authorize" }) };
    const createTier1SsoProvider = vi.fn().mockReturnValue(realProvider);

    const provider = await mainModule.resolveTier1SsoProvider({
      tier1PluginEnabled: true,
      isManagedMode: false,
      licenseStatusProvider: fakeLicenseStatusProvider(status as never),
      loadTotalCounter,
      importEnterpriseModule: async () => ({ createTier1SsoProvider }),
    });

    expect(provider).toBe(realProvider);
    expect(loadTotalCounter.calls).toEqual([[1, { outcome: "loaded" }]]);
  });

  it.each([
    ["disabled", { state: "disabled", reason: "expired", notValidSince: new Date() }],
    ["error (getStatus throws)", () => { throw new Error("boom"); }],
  ] as const)("PL4: self-hosted + %s license keeps NoOpSsoProvider wired (outcome absent), never constructing the real provider", async (_label, status) => {
    const loadTotalCounter = fakeCounter();
    const createTier1SsoProvider = vi.fn();

    const provider = await mainModule.resolveTier1SsoProvider({
      tier1PluginEnabled: true,
      isManagedMode: false,
      licenseStatusProvider: fakeLicenseStatusProvider(status as never),
      loadTotalCounter,
      importEnterpriseModule: async () => ({ createTier1SsoProvider }),
    });

    expect(createTier1SsoProvider).not.toHaveBeenCalled();
    expect(loadTotalCounter.calls).toEqual([[1, { outcome: "absent" }]]);
    await expect(provider.resolveLoginMethod({ email: "a@b.test" })).resolves.toEqual({ method: "password" });
  });

  it("PL5: managed mode always attempts activation once the module resolves — never calls licenseStatusProvider.getStatus at boot", async () => {
    const loadTotalCounter = fakeCounter();
    const licenseStatusProvider = fakeLicenseStatusProvider({ state: "disabled", reason: "expired", notValidSince: new Date() });
    const realProvider = { resolveLoginMethod: async () => ({ method: "password" }) };
    const createTier1SsoProvider = vi.fn().mockReturnValue(realProvider);

    const provider = await mainModule.resolveTier1SsoProvider({
      tier1PluginEnabled: true,
      isManagedMode: true,
      licenseStatusProvider,
      loadTotalCounter,
      importEnterpriseModule: async () => ({ createTier1SsoProvider }),
    });

    expect(provider).toBe(realProvider);
    expect(licenseStatusProvider.getStatus).not.toHaveBeenCalled();
    expect(loadTotalCounter.calls).toEqual([[1, { outcome: "loaded" }]]);
  });

  it("load_failed: the module resolves and Gate 2 says it should activate, but construction throws — falls back to NoOpSsoProvider, logs a structured console.error with no registry/license material, and does not propagate", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const loadTotalCounter = fakeCounter();
      const createTier1SsoProvider = vi.fn(() => {
        throw new Error("plugin construction exploded");
      });

      const provider = await mainModule.resolveTier1SsoProvider({
        tier1PluginEnabled: true,
        isManagedMode: true,
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
        loadTotalCounter,
        importEnterpriseModule: async () => ({ createTier1SsoProvider }),
      });

      expect(loadTotalCounter.calls).toEqual([[1, { outcome: "load_failed" }]]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const [message, payload] = errorSpy.mock.calls[0] as [string, Record<string, unknown>];
      expect(message).toBe("tier1-plugin: failed to load @knowhow/enterprise");
      expect(payload).toEqual({ reason: "plugin construction exploded", imageVariant: "managed" });
      expect(JSON.stringify(payload)).not.toMatch(/token|secret|license/i);
      await expect(provider.resolveLoginMethod({ email: "a@b.test" })).resolves.toEqual({ method: "password" });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("load_failed: the module resolves but has no createTier1SsoProvider export — falls back to NoOpSsoProvider, outcome load_failed", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const loadTotalCounter = fakeCounter();

      const provider = await mainModule.resolveTier1SsoProvider({
        tier1PluginEnabled: true,
        isManagedMode: true,
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
        loadTotalCounter,
        importEnterpriseModule: async () => ({}),
      });

      expect(loadTotalCounter.calls).toEqual([[1, { outcome: "load_failed" }]]);
      await expect(provider.resolveLoginMethod({ email: "a@b.test" })).resolves.toEqual({ method: "password" });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("onEnterpriseModuleLoaded fires exactly once with the resolved module, only on the loaded outcome", async () => {
    const loadTotalCounter = fakeCounter();
    const realProvider = { resolveLoginMethod: async () => ({ method: "password" }) };
    const createTier1SsoProvider = vi.fn().mockReturnValue(realProvider);
    const enterpriseModule = { createTier1SsoProvider };
    const onEnterpriseModuleLoaded = vi.fn();

    await mainModule.resolveTier1SsoProvider({
      tier1PluginEnabled: true,
      isManagedMode: true,
      licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
      loadTotalCounter,
      importEnterpriseModule: async () => enterpriseModule,
      onEnterpriseModuleLoaded,
    });

    expect(onEnterpriseModuleLoaded).toHaveBeenCalledTimes(1);
    expect(onEnterpriseModuleLoaded).toHaveBeenCalledWith(enterpriseModule);
  });

  it("onEnterpriseModuleLoaded is never called on the absent outcome (TIER1_PLUGIN_ENABLED=false)", async () => {
    const loadTotalCounter = fakeCounter();
    const onEnterpriseModuleLoaded = vi.fn();

    await mainModule.resolveTier1SsoProvider({
      tier1PluginEnabled: false,
      isManagedMode: false,
      licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
      loadTotalCounter,
      importEnterpriseModule: vi.fn(),
      onEnterpriseModuleLoaded,
    });

    expect(onEnterpriseModuleLoaded).not.toHaveBeenCalled();
  });

  it("onEnterpriseModuleLoaded is never called on the load_failed outcome (construction throws)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const loadTotalCounter = fakeCounter();
      const onEnterpriseModuleLoaded = vi.fn();
      const createTier1SsoProvider = vi.fn(() => {
        throw new Error("plugin construction exploded");
      });

      await mainModule.resolveTier1SsoProvider({
        tier1PluginEnabled: true,
        isManagedMode: true,
        licenseStatusProvider: fakeLicenseStatusProvider({ state: "valid" }),
        loadTotalCounter,
        importEnterpriseModule: async () => ({ createTier1SsoProvider }),
        onEnterpriseModuleLoaded,
      });

      expect(onEnterpriseModuleLoaded).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("TIER1_BOOT_TENANT_ID's literal value can never collide with a real tenant id's shape (UUID, per tenancy/'s own migration)", () => {
    const REAL_TENANT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    expect(mainModule.TIER1_BOOT_TENANT_ID).not.toMatch(REAL_TENANT_ID_SHAPE);
  });
});

describe("startTier1SsoLoginAttemptPurgeScheduler", () => {
  it("does nothing when enterpriseModule is undefined (absent/load_failed outcome)", () => {
    expect(() =>
      mainModule.startTier1SsoLoginAttemptPurgeScheduler({
        enterpriseModule: undefined,
        pool: {},
        intervalMs: 300_000,
      }),
    ).not.toThrow();
  });

  it("does nothing but warns when the loaded module has no createTier1SsoLoginAttemptPurgeScheduler export (code-review finding, fixed 2026-09-10)", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(() =>
        mainModule.startTier1SsoLoginAttemptPurgeScheduler({
          enterpriseModule: { createTier1SsoProvider: vi.fn() },
          pool: {},
          intervalMs: 300_000,
        }),
      ).not.toThrow();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("createTier1SsoLoginAttemptPurgeScheduler"));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does NOT warn when enterpriseModule is undefined — the expected absent/load_failed case", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mainModule.startTier1SsoLoginAttemptPurgeScheduler({ enterpriseModule: undefined, pool: {}, intervalMs: 300_000 });
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("constructs the scheduler with {pool, intervalMs} and calls start() exactly once when the export is present", () => {
    const start = vi.fn();
    const createTier1SsoLoginAttemptPurgeScheduler = vi.fn().mockReturnValue({ start, stop: vi.fn() });
    const pool = {};

    mainModule.startTier1SsoLoginAttemptPurgeScheduler({
      enterpriseModule: { createTier1SsoLoginAttemptPurgeScheduler },
      pool,
      intervalMs: 300_000,
    });

    expect(createTier1SsoLoginAttemptPurgeScheduler).toHaveBeenCalledWith({ pool, intervalMs: 300_000 });
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("buildTenantPoolMap", () => {
  it("constructs a 'default' pool using tenancy config's connection string", () => {
    loadTenancyConfigMock.mockReturnValue({ defaultDbUrl: "postgres://user:pass@host/db" });

    const pools = mainModule.buildTenantPoolMap();

    expect(PoolMock).toHaveBeenCalledWith({
      connectionString: "postgres://user:pass@host/db",
      connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
      query_timeout: 30_000,
    });
    expect(pools.default).toBe(poolInstances[0]);
    expect(Object.keys(pools)).toEqual(["default"]);
  });

  it("passes through an undefined connection string as-is (no silent default)", () => {
    loadTenancyConfigMock.mockReturnValue({ defaultDbUrl: undefined });

    mainModule.buildTenantPoolMap();

    expect(PoolMock).toHaveBeenCalledWith({
      connectionString: undefined,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
      query_timeout: 30_000,
    });
  });

  it("sets connection/statement/query timeouts so a down-or-slow Postgres fails closed rather than hanging (docs/plans/plan-management-plane.md §2 D8)", () => {
    loadTenancyConfigMock.mockReturnValue({ defaultDbUrl: "postgres://user:pass@host/db" });

    mainModule.buildTenantPoolMap();

    const [callArgs] = PoolMock.mock.calls[0] as [{ connectionTimeoutMillis: number; statement_timeout: number; query_timeout: number }];
    expect(callArgs.connectionTimeoutMillis).toBe(5_000);
    expect(callArgs.statement_timeout).toBe(30_000);
    expect(callArgs.query_timeout).toBe(30_000);
  });
});

describe("main", () => {
  it("initializes OTel, builds the tenant pool map, and runs migrations against their own dedicated pool — NOT pools.default", async () => {
    await mainModule.main();

    expect(initOtelMock).toHaveBeenCalledTimes(1);
    // Two Pool constructions: pools.default (app-wide, timed) and the
    // migration runner's own dedicated, untimed pool (main.ts's c. step —
    // see that step's comment for why they must be separate).
    expect(PoolMock).toHaveBeenCalledTimes(2);
    expect(PoolMock).toHaveBeenNthCalledWith(1, {
      connectionString: "postgres://fake-user:fake-pass@fake-host:5432/fake-default",
      connectionTimeoutMillis: 5_000,
      statement_timeout: 30_000,
      query_timeout: 30_000,
    });
    // The migration pool uses the SAME connection string but deliberately
    // carries no statement_timeout/query_timeout — a schema migration can
    // legitimately run longer than the request-serving pool's 30s fail-
    // closed bound.
    expect(PoolMock).toHaveBeenNthCalledWith(2, {
      connectionString: "postgres://fake-user:fake-pass@fake-host:5432/fake-default",
      connectionTimeoutMillis: 5_000,
    });
    expect(runMigrationsMock).toHaveBeenCalledTimes(1);
    expect(runMigrationsMock).toHaveBeenCalledWith(poolInstances[1]);
    expect(runMigrationsMock).not.toHaveBeenCalledWith(poolInstances[0]);
    // The migration pool is closed once migrations finish — it must not
    // linger as a second, unused open connection pool for the rest of the
    // process's lifetime.
    expect(poolInstances[1]?.end).toHaveBeenCalledTimes(1);
  });

  it("propagates a rejection from runMigrations instead of swallowing it, and still closes the migration pool", async () => {
    const boomError = new Error("migration runner exploded");
    runMigrationsMock.mockRejectedValueOnce(boomError);

    await expect(mainModule.main()).rejects.toThrow("migration runner exploded");

    expect(poolInstances[1]?.end).toHaveBeenCalledTimes(1);
  });

  it("wires mcp-server/'s Search/GetRef/GetRelated use cases and its ApiKeyResolver at the request edge, then starts the transport", async () => {
    await mainModule.main();

    expect(createMcpServerMock).toHaveBeenCalledTimes(1);
    const [deps, options] = createMcpServerMock.mock.calls[0] as [
      { search: unknown; getRef: unknown; getRelated: unknown; identityResolver: unknown },
      { readinessCheck?: () => Promise<boolean> },
    ];
    expect(deps.search).toBeDefined();
    expect(deps.getRef).toBeDefined();
    expect(deps.getRelated).toBeDefined();
    // access_level/tenant_id must be server-resolved, never caller-supplied
    // (spec-mcp-server.md principle 4) — this is the ONE ApiKeyResolver
    // instance, backed by the same tenantResolver every other tenant-owning
    // module above shares.
    expect(deps.identityResolver).toBeDefined();

    // /ready gates on Postgres reachability (plan-phase-4.md risk note).
    await expect(options.readinessCheck?.()).resolves.toBe(true);
    // The exact probe query, not just "some query ran" — pins the literal
    // SQL text `main.ts`'s readinessCheck sends.
    expect(poolInstances[0]?.query).toHaveBeenCalledWith("SELECT 1");

    expect(mcpListenMock).toHaveBeenCalledWith(3600);
  });

  // docs/plans/plan-axi-mcp-adaptation.md Phases 2/3 — regression coverage
  // for a config field silently dropped or swapped in main.ts's
  // `mcpServerDeps` construction (code-review finding: the module-level
  // `loadMcpServerConfigMock` used to omit both fields entirely, so this
  // wiring — and the two new OTel counters built alongside it — had zero
  // assertion coverage; a bug here would compile and pass every other test
  // in this file since the resulting `undefined`s are never asserted on).
  it("wires mcp-server/'s compactFactContextEnabled/toonEncodingEnabled/toonEncoder from the exact configured values, plus the two new observability callbacks", async () => {
    loadMcpServerConfigMock.mockReturnValueOnce({ port: undefined, compactFactContextEnabled: true, toonEncodingEnabled: false });

    await mainModule.main();

    const [deps] = createMcpServerMock.mock.calls[0] as [
      {
        compactFactContextEnabled: unknown;
        toonEncodingEnabled: unknown;
        toonEncoder: unknown;
        onFullContextRequested: unknown;
        onResponseFormatOutcome: unknown;
      },
      unknown,
    ];
    // The exact configured values, not just "defined" — proves the config
    // fields feed the matching `mcpServerDeps` fields, not swapped.
    expect(deps.compactFactContextEnabled).toBe(true);
    expect(deps.toonEncodingEnabled).toBe(false);
    // The real `ToonEncoderPort` singleton (mcp-server/'s own `toonEncoder`),
    // not a re-constructed or undefined value.
    expect(deps.toonEncoder).toBe(toonEncoderMock);
    // Both are counter-backed callbacks (`mcp_full_context_requests_total`/
    // `mcp_response_format_requests_total`) — calling them must not throw,
    // proving they actually reach a constructed OTel counter's `.add()`
    // rather than being `undefined` or a broken closure.
    expect(typeof deps.onFullContextRequested).toBe("function");
    expect(typeof deps.onResponseFormatOutcome).toBe("function");
    expect(() => (deps.onFullContextRequested as () => void)()).not.toThrow();
    expect(() => (deps.onResponseFormatOutcome as (format: string, outcome: string) => void)("toon", "success")).not.toThrow();
  });

  it("wires mcp-server/'s identityResolver as a real DispatchingIdentityResolver, not merely a defined value", async () => {
    await mainModule.main();

    const [deps] = createMcpServerMock.mock.calls[0] as [{ identityResolver: unknown }, unknown];

    expect(deps.identityResolver).toBeInstanceOf(DispatchingIdentityResolver);
  });

  it("routes an api_key-kind credential to the real ApiKeyResolver regardless of IDENTITY_OAUTH_ENABLED", async () => {
    const apiKeyResolveSpy = vi.spyOn(ApiKeyResolver.prototype, "resolve");

    await mainModule.main();

    const [deps] = createMcpServerMock.mock.calls[0] as [
      { identityResolver: { resolve: (credential: { kind: string; token: string }) => Promise<unknown> } },
      unknown,
    ];
    await deps.identityResolver.resolve({ kind: "api_key", token: "some-api-key-token" });

    expect(apiKeyResolveSpy).toHaveBeenCalledTimes(1);
  });

  it("does NOT route an oauth-kind credential to OAuthResolver when IDENTITY_OAUTH_ENABLED is unset (loadIdentityConfigMock's own default)", async () => {
    const oauthResolveSpy = vi.spyOn(OAuthResolver.prototype, "resolve");

    await mainModule.main();

    const [deps] = createMcpServerMock.mock.calls[0] as [
      { identityResolver: { resolve: (credential: { kind: string; token: string }) => Promise<{ ok: boolean; reason?: string }> } },
      unknown,
    ];
    // main()'s own boot sequence already issues unrelated licensing queries
    // against pools.default before this point — capture the call count here
    // so the assertion below proves no NEW query was issued by resolve(),
    // rather than requiring zero queries ever, which boot-time licensing
    // work would already violate regardless of this wiring.
    const queryCallsBeforeResolve = (poolInstances[0]?.query as ReturnType<typeof vi.fn> | undefined)?.mock.calls.length ?? 0;
    const result = await deps.identityResolver.resolve({ kind: "oauth", token: "header.payload.signature" });

    // DispatchingIdentityResolver's own undefined-resolver branch, never
    // OAuthResolver's `malformed_token`/`unregistered_or_revoked` branches —
    // this is the concrete proof the `oauth` entry is genuinely ABSENT from
    // the dispatch map when the flag is off (Phase 2's own rollback claim),
    // not merely that it resolves to the same `unauthenticated` outcome by
    // coincidence.
    expect(oauthResolveSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "unauthenticated" });
    // No NEW pool queries — proves DispatchingIdentityResolver short-circuits
    // before any DB lookup, not just before returning a particular reason.
    expect((poolInstances[0]?.query as ReturnType<typeof vi.fn> | undefined)?.mock.calls.length ?? 0).toBe(queryCallsBeforeResolve);
  });

  it("DOES route an oauth-kind credential to the real OAuthResolver when IDENTITY_OAUTH_ENABLED=true", async () => {
    loadIdentityConfigMock.mockReturnValueOnce({ apiKeyHeader: undefined, oauthEnabled: true });
    const oauthResolveSpy = vi.spyOn(OAuthResolver.prototype, "resolve");

    await mainModule.main();

    const [deps] = createMcpServerMock.mock.calls[0] as [
      { identityResolver: { resolve: (credential: { kind: string; token: string }) => Promise<unknown> } },
      unknown,
    ];
    await deps.identityResolver.resolve({ kind: "oauth", token: "not-a-real-jwt" });

    // Reaching OAuthResolver.resolve() at all (regardless of its own
    // internal outcome) proves the `oauth` entry IS present in the dispatch
    // map when the flag is on — the mirror-image proof to the flag-off case
    // above.
    expect(oauthResolveSpy).toHaveBeenCalledTimes(1);
  });

  it("listens on MCP_SERVER_PORT when set, instead of the default port", async () => {
    loadMcpServerConfigMock.mockReturnValueOnce({ port: 4200 });

    await mainModule.main();

    expect(mcpListenMock).toHaveBeenCalledWith(4200);
  });

  it("/ready reports not-ready when the default pool is unreachable", async () => {
    await mainModule.main();

    const [, options] = createMcpServerMock.mock.calls[0] as [
      unknown,
      { readinessCheck?: () => Promise<boolean> },
    ];
    const pool = poolInstances[0];
    if (pool === undefined) {
      throw new Error("expected the default pool to have been constructed");
    }
    pool.query = vi.fn().mockRejectedValue(new Error("connection refused"));

    await expect(options.readinessCheck?.()).resolves.toBe(false);
  });

  it("wires wiki/'s WikiContent use cases and its WikiRequestResolver at the request edge, then starts wiki/'s own transport", async () => {
    await mainModule.main();

    expect(createWikiServerMock).toHaveBeenCalledTimes(1);
    const [deps, options] = createWikiServerMock.mock.calls[0] as [
      {
        getPage: unknown;
        getStructureTree: unknown;
        search: unknown;
        structureStore: unknown;
        wikiIngressStore: unknown;
        identityResolver: unknown;
        rateLimiter: unknown;
        answerRateLimiter: unknown;
      },
      { readinessCheck?: () => Promise<boolean> },
    ];
    expect(deps.getPage).toBeDefined();
    expect(deps.getStructureTree).toBeDefined();
    expect(deps.search).toBeDefined();
    expect(deps.structureStore).toBeDefined();
    expect(deps.wikiIngressStore).toBeDefined();
    // tenant_id/access_level must be server-resolved, never caller-supplied
    // (same non-negotiable rule as mcp-server/'s own edge) — this is the ONE
    // WikiRequestResolver instance, backed by the same tenantResolver every
    // other tenant-owning module above shares.
    expect(deps.identityResolver).toBeDefined();
    // Config-driven, not left for createWikiServer's own hardcoded-default
    // fallback — see the dedicated "constructs wiki's two rate limiters..."
    // and "falls back to @knowhow/wiki's own shipped DEFAULT_..." tests below
    // for the actual capacity/refill behavioral proof.
    expect(deps.rateLimiter).toBeDefined();
    expect(deps.answerRateLimiter).toBeDefined();

    await expect(options.readinessCheck?.()).resolves.toBe(true);
    // The exact probe query, not just "some query ran".
    expect(poolInstances[0]?.query).toHaveBeenCalledWith("SELECT 1");

    // wiki/'s own dedicated HTTP server — mounted on its own port, never on
    // mcp-server/'s (they are two separate node:http servers).
    expect(wikiListenMock).toHaveBeenCalledWith(3610);
  });

  it("wiki's /ready reports not-ready when the default pool is unreachable", async () => {
    await mainModule.main();

    const [, options] = createWikiServerMock.mock.calls[0] as [
      unknown,
      { readinessCheck?: () => Promise<boolean> },
    ];
    const pool = poolInstances[0];
    if (pool === undefined) {
      throw new Error("expected the default pool to have been constructed");
    }
    pool.query = vi.fn().mockRejectedValue(new Error("connection refused"));

    await expect(options.readinessCheck?.()).resolves.toBe(false);
  });

  it("listens on WIKI_HTTP_PORT when set, instead of the default port", async () => {
    loadWikiConfigMock.mockReturnValueOnce({
      port: 4300,
      reconcile: {},
      goLive: {},
      rateLimit: {},
      answerRateLimit: {},
      answerSynthesisEnabled: false,
      renderP95TargetMs: undefined,
      defaultAccessLevel: "internal",
      confluenceExport: { enabled: false, intervalMs: 604_800_000, encryptionKey: undefined, allowPrivateNetwork: false, requestTimeoutMs: 10_000 },
    });

    await mainModule.main();

    expect(wikiListenMock).toHaveBeenCalledWith(4300);
  });

  // Plan-audit gap fix: `loadWikiConfig()`'s `rateLimit`/`answerRateLimit`
  // fields (WIKI_RATE_LIMIT_CAPACITY/_REFILL_PER_SEC and
  // WIKI_ANSWER_RATE_LIMIT_CAPACITY/_REFILL_PER_SEC) previously reached
  // nothing — main() never read them, so `createWikiServer` always fell back
  // to its own hardcoded defaults regardless of the env vars. These two
  // tests drive real (unmocked) `TokenBucketRateLimiter` behavior through
  // `deps.rateLimiter`/`deps.answerRateLimiter` to prove the configured
  // numbers actually reach the constructed limiter instances, per
  // rule-testing rule 2 ("assert on... observable state", not on
  // constructor-call arguments the class happens to store privately).
  it("constructs wiki's two rate limiters from wikiConfig.rateLimit/answerRateLimit when both are set, not createWikiServer's hardcoded defaults", async () => {
    loadWikiConfigMock.mockReturnValueOnce({
      port: undefined,
      reconcile: {},
      goLive: {},
      rateLimit: { capacity: 2, refillPerSecond: 0 },
      answerRateLimit: { capacity: 1, refillPerSecond: 0 },
      answerSynthesisEnabled: false,
      renderP95TargetMs: undefined,
      defaultAccessLevel: "internal",
      confluenceExport: { enabled: false, intervalMs: 604_800_000, encryptionKey: undefined, allowPrivateNetwork: false, requestTimeoutMs: 10_000 },
    });

    await mainModule.main();

    const [deps] = createWikiServerMock.mock.calls[0] as [
      { rateLimiter: { tryConsume: (key: string) => boolean }; answerRateLimiter: { tryConsume: (key: string) => boolean } },
    ];

    // capacity 2, refillPerSecond 0 — the third consecutive consume on the
    // SAME key must be rejected; a leftover hardcoded default (60) would
    // never reject this early.
    expect(deps.rateLimiter.tryConsume("k")).toBe(true);
    expect(deps.rateLimiter.tryConsume("k")).toBe(true);
    expect(deps.rateLimiter.tryConsume("k")).toBe(false);

    // capacity 1, refillPerSecond 0 — the second consume must be rejected; a
    // leftover hardcoded default (12) would never reject this early.
    expect(deps.answerRateLimiter.tryConsume("k")).toBe(true);
    expect(deps.answerRateLimiter.tryConsume("k")).toBe(false);
  });

  it("falls back to @knowhow/wiki's own shipped DEFAULT_RATE_LIMIT_*/DEFAULT_ANSWER_RATE_LIMIT_* constants when wikiConfig.rateLimit/answerRateLimit are unset (unchanged behavior)", async () => {
    await mainModule.main();

    const [deps] = createWikiServerMock.mock.calls[0] as [
      { rateLimiter: { tryConsume: (key: string) => boolean }; answerRateLimiter: { tryConsume: (key: string) => boolean } },
    ];

    for (let i = 0; i < wikiRateLimitDefaults.DEFAULT_RATE_LIMIT_CAPACITY; i++) {
      expect(deps.rateLimiter.tryConsume("default-bucket")).toBe(true);
    }
    expect(deps.rateLimiter.tryConsume("default-bucket")).toBe(false);

    for (let i = 0; i < wikiRateLimitDefaults.DEFAULT_ANSWER_RATE_LIMIT_CAPACITY; i++) {
      expect(deps.answerRateLimiter.tryConsume("answer-bucket")).toBe(true);
    }
    expect(deps.answerRateLimiter.tryConsume("answer-bucket")).toBe(false);

    // Exercise both DEFAULT_*_REFILL_PER_SECOND constants too (otherwise
    // unused), documenting that a non-zero refill rate is the shipped
    // default, not a starved-forever bucket.
    expect(wikiRateLimitDefaults.DEFAULT_RATE_LIMIT_REFILL_PER_SECOND).toBeGreaterThan(0);
    expect(wikiRateLimitDefaults.DEFAULT_ANSWER_RATE_LIMIT_REFILL_PER_SECOND).toBeGreaterThan(0);
  });

  it("wires accounts/'s twenty-two use cases (including the seven spec-webhook-connector.md management-plane wrappers) and starts its own transport (d.13)", async () => {
    await mainModule.main();

    expect(createAccountsServerMock).toHaveBeenCalledTimes(1);
    const [deps, options] = createAccountsServerMock.mock.calls[0] as [
      {
        registerAccount: unknown;
        login: unknown;
        logout: unknown;
        resolveSession: unknown;
        inviteMember: unknown;
        acceptInvitation: unknown;
        listMembers: unknown;
        changeRole: unknown;
        removeMember: unknown;
        revokeInvitation: unknown;
        requestPasswordReset: unknown;
        resetPassword: unknown;
        issueAccountApiKey: unknown;
        listAccountApiKeys: unknown;
        revokeAccountApiKey: unknown;
        registerAccountOAuthClient: unknown;
        listAccountOAuthClients: unknown;
        revokeAccountOAuthClient: unknown;
        createAccountWebhookContainer: unknown;
        updateAccountWebhookContainer: unknown;
        disableAccountWebhookContainer: unknown;
        issueAccountWebhookToken: unknown;
        listAccountWebhookTokens: unknown;
        revokeAccountWebhookToken: unknown;
        getAccountWebhookContainerHealth: unknown;
        publicSignupEnabled: boolean;
        sessionTtlMs: number;
        trustedProxyHops: number;
        meter: unknown;
      },
      { readinessCheck?: () => Promise<boolean> },
    ];
    // Every one of §3.1's fifteen use cases (docs/plans/plan-management-plane.md).
    expect(deps.registerAccount).toBeDefined();
    expect(deps.login).toBeDefined();
    expect(deps.logout).toBeDefined();
    expect(deps.resolveSession).toBeDefined();
    expect(deps.inviteMember).toBeDefined();
    expect(deps.acceptInvitation).toBeDefined();
    expect(deps.listMembers).toBeDefined();
    expect(deps.changeRole).toBeDefined();
    expect(deps.removeMember).toBeDefined();
    expect(deps.revokeInvitation).toBeDefined();
    expect(deps.requestPasswordReset).toBeDefined();
    expect(deps.resetPassword).toBeDefined();
    expect(deps.issueAccountApiKey).toBeDefined();
    expect(deps.listAccountApiKeys).toBeDefined();
    expect(deps.revokeAccountApiKey).toBeDefined();
    // docs/plans/plan-oidc-machine-credentials.md Phase 3 — the three
    // OAuth-client management-plane wrappers, always wired (no kill-switch
    // gate on the management surface itself — only the resolve-time
    // credential path is gated by IDENTITY_OAUTH_ENABLED).
    expect(deps.registerAccountOAuthClient).toBeDefined();
    expect(deps.listAccountOAuthClients).toBeDefined();
    expect(deps.revokeAccountOAuthClient).toBeDefined();
    // spec-webhook-connector.md's amendment to spec-accounts.md — six
    // management-plane wrappers (webhook containers + webhook tokens) plus
    // the health-surface read, all wired to the real Postgres-backed
    // identity/connectors-webhook instances (d.8b above in main.ts), not
    // left as stubs.
    expect(deps.createAccountWebhookContainer).toBeDefined();
    expect(deps.updateAccountWebhookContainer).toBeDefined();
    expect(deps.disableAccountWebhookContainer).toBeDefined();
    expect(deps.issueAccountWebhookToken).toBeDefined();
    expect(deps.listAccountWebhookTokens).toBeDefined();
    expect(deps.revokeAccountWebhookToken).toBeDefined();
    expect(deps.getAccountWebhookContainerHealth).toBeDefined();
    expect(deps.publicSignupEnabled).toBe(true);
    expect(deps.sessionTtlMs).toBe(3_600_000);
    expect(deps.trustedProxyHops).toBe(1);
    expect(deps.meter).toBeDefined();

    // Same default-pool "SELECT 1" readiness as mcp-server/'s and wiki/'s own.
    await expect(options.readinessCheck?.()).resolves.toBe(true);

    expect(accountsListenMock).toHaveBeenCalledWith(3630);
  });

  it("does NOT wire the four OIDC-config use cases when ssoEnabled is falsy (loadAccountsConfigMock's own default — spec-sso.md 'Compatibility & rollout')", async () => {
    await mainModule.main();

    const [deps] = createAccountsServerMock.mock.calls[0] as [
      { configureOidc: unknown; updateOidcConfig: unknown; disableOidc: unknown; getOidcConfig: unknown },
      unknown,
    ];
    expect(deps.configureOidc).toBeUndefined();
    expect(deps.updateOidcConfig).toBeUndefined();
    expect(deps.disableOidc).toBeUndefined();
    expect(deps.getOidcConfig).toBeUndefined();
  });

  it("wires and exposes the four OIDC-config use cases on accountsServerDeps when ssoEnabled is true (spec-sso.md R3-R6; plan-sso-delivery.md Phase 2)", async () => {
    loadAccountsConfigMock.mockReturnValueOnce({
      port: undefined,
      transportEnabled: true,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
      ssoEnabled: true,
      oidcRedirectBaseUrl: "https://accounts.example.com/api/accounts/sso/callback",
    });

    await mainModule.main();

    const [deps] = createAccountsServerMock.mock.calls[0] as [
      { configureOidc: unknown; updateOidcConfig: unknown; disableOidc: unknown; getOidcConfig: unknown },
      unknown,
    ];
    expect(deps.configureOidc).toBeDefined();
    expect(deps.updateOidcConfig).toBeDefined();
    expect(deps.disableOidc).toBeDefined();
    expect(deps.getOidcConfig).toBeDefined();
  });

  it("logs and skips (never throws) when ssoEnabled is true but oidcRedirectBaseUrl wasn't loaded — main()'s own fail-fast throw inside the ssoEnabled sub-gate, caught by the surrounding try/catch that disables the accounts transport rather than crashing the whole process", async () => {
    loadAccountsConfigMock.mockReturnValueOnce({
      port: undefined,
      transportEnabled: true,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
      ssoEnabled: true,
      oidcRedirectBaseUrl: undefined,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(mainModule.main()).resolves.toBeUndefined();

      expect(accountsListenMock).not.toHaveBeenCalled();
      // The listeners wired earlier in main() must still have started —
      // same "already-bound surfaces stay up" contract as the existing
      // "logs and skips ... when accounts/'s transport fails to construct"
      // test above.
      expect(mcpListenMock).toHaveBeenCalledWith(3600);
      expect(wikiListenMock).toHaveBeenCalledWith(3610);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("listens on ACCOUNTS_HTTP_PORT when set, instead of the default port", async () => {
    loadAccountsConfigMock.mockReturnValueOnce({
      port: 4400,
      transportEnabled: true,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
    });

    await mainModule.main();

    expect(accountsListenMock).toHaveBeenCalledWith(4400);
  });

  it("does not construct or start accounts/'s transport when transportEnabled is false (D9 kill switch)", async () => {
    loadAccountsConfigMock.mockReturnValueOnce({
      port: undefined,
      transportEnabled: false,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
    });

    await mainModule.main();

    expect(createAccountsServerMock).not.toHaveBeenCalled();
    expect(accountsListenMock).not.toHaveBeenCalled();
  });

  it("warns the ACCOUNTS_PUBLIC_SIGNUP_ENABLED line when the signup flag is off (D5)", async () => {
    loadAccountsConfigMock.mockReturnValueOnce({
      port: undefined,
      transportEnabled: true,
      publicSignupEnabled: false,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await mainModule.main();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("ACCOUNTS_PUBLIC_SIGNUP_ENABLED=false"));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not warn the ACCOUNTS_PUBLIC_SIGNUP_ENABLED line when the signup flag is on (default, D5)", async () => {
    // loadAccountsConfigMock's own default already sets publicSignupEnabled:
    // true (matching the real loader's D5 default), so this exercises the
    // `if (!accountsConfig.publicSignupEnabled)` branch's false path without
    // any override.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await mainModule.main();

      // Other startup warnings may legitimately fire elsewhere in main()'s
      // boot path (rule-testing rule 2) — assert only that THIS specific
      // signup-flag warning wasn't among them, not that warn was never
      // called at all.
      expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("ACCOUNTS_PUBLIC_SIGNUP_ENABLED=false"));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("attaches an 'error' listener to marketingHttpServer BEFORE calling listen(), and that listener logs (never throws) on a post-bind failure like EADDRINUSE — same reasoning as accountsHttpServer's/adminHttpServer's own 'error' listeners, but for d.12's marketing server, which previously had no such listener and would crash the whole process on a bind failure", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await mainModule.main();

      expect(marketingServerOnMock).toHaveBeenCalledWith("error", expect.any(Function));
      // .on('error', ...) must be wired BEFORE .listen() is called — a bind
      // failure can fire on the very next tick after listen() starts.
      const onCallOrder = marketingServerOnMock.mock.invocationCallOrder[0];
      const listenCallOrder = marketingListenMock.mock.invocationCallOrder[0];
      expect(onCallOrder).toBeLessThan(listenCallOrder as number);

      const registeredHandler = marketingServerOnMock.mock.calls[0]?.[1] as (error: Error) => void;
      const bindError = new Error("listen EADDRINUSE: address already in use :::3620");
      expect(() => registeredHandler(bindError)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledWith("marketing: transport failed after starting — surface disabled", bindError);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs and skips (never throws) when accounts/'s transport fails to construct — the already-bound mcp/wiki listeners must stay up", async () => {
    const boomError = new Error("accounts boot boom");
    createAccountsServerMock.mockImplementationOnce(() => {
      throw boomError;
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(mainModule.main()).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith("accounts: failed to start transport — surface disabled", boomError);
      expect(accountsListenMock).not.toHaveBeenCalled();
      // The listeners wired earlier in main() must still have started.
      expect(mcpListenMock).toHaveBeenCalledWith(3600);
      expect(wikiListenMock).toHaveBeenCalledWith(3610);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("attaches an 'error' listener to accountsHttpServer BEFORE calling listen(), and that listener logs (never throws) on a post-bind failure like EADDRINUSE — regression: a bind failure fires asynchronously as the server's own 'error' event, which the surrounding try/catch (see the previous test) cannot see because it has already returned by the time that event fires", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await mainModule.main();

      expect(accountsServerOnMock).toHaveBeenCalledWith("error", expect.any(Function));
      // .on('error', ...) must be wired BEFORE .listen() is called — a bind
      // failure can fire on the very next tick after listen() starts.
      const onCallOrder = accountsServerOnMock.mock.invocationCallOrder[0];
      const listenCallOrder = accountsListenMock.mock.invocationCallOrder[0];
      expect(onCallOrder).toBeLessThan(listenCallOrder as number);

      const registeredHandler = accountsServerOnMock.mock.calls[0]?.[1] as (error: Error) => void;
      const bindError = new Error("listen EADDRINUSE: address already in use :::3630");
      expect(() => registeredHandler(bindError)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledWith("accounts: transport failed after starting — surface disabled", bindError);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("wires packages/admin's static-file server and starts its own transport (d.14)", async () => {
    await mainModule.main();

    expect(createAdminServerMock).toHaveBeenCalledWith({ staticDir: "/tmp/admin-static" });
    expect(adminListenMock).toHaveBeenCalledWith(3640);
  });

  it("listens on ADMIN_HTTP_PORT when set, instead of the default port", async () => {
    loadAdminConfigMock.mockReturnValueOnce({ port: 4500, uiEnabled: true, staticDir: "/tmp/admin-static" });

    await mainModule.main();

    expect(adminListenMock).toHaveBeenCalledWith(4500);
  });

  it("does not start packages/admin's transport when ADMIN_UI_ENABLED is false", async () => {
    loadAdminConfigMock.mockReturnValueOnce({ port: undefined, uiEnabled: false, staticDir: "/tmp/admin-static" });

    await mainModule.main();

    expect(createAdminServerMock).not.toHaveBeenCalled();
    expect(adminListenMock).not.toHaveBeenCalled();
  });

  it("does not start packages/admin's transport when accounts/'s transport is disabled, even if ADMIN_UI_ENABLED is true (D9 — 'inert when ACCOUNTS_HTTP_TRANSPORT_ENABLED is off')", async () => {
    loadAccountsConfigMock.mockReturnValueOnce({
      port: undefined,
      transportEnabled: false,
      publicSignupEnabled: true,
      sessionTtlMs: 3_600_000,
      invitationTtlMs: 86_400_000,
      passwordResetTtlMs: 3_600_000,
      trustedProxyHops: 1,
    });

    await mainModule.main();

    expect(createAdminServerMock).not.toHaveBeenCalled();
    expect(adminListenMock).not.toHaveBeenCalled();
  });

  it("logs and skips (never throws) when packages/admin's transport fails to construct — the already-bound mcp/wiki/accounts listeners must stay up", async () => {
    const boomError = new Error("admin boot boom");
    createAdminServerMock.mockImplementationOnce(() => {
      throw boomError;
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(mainModule.main()).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledWith("admin: failed to start transport — surface disabled", boomError);
      expect(adminListenMock).not.toHaveBeenCalled();
      expect(accountsListenMock).toHaveBeenCalledWith(3630);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("attaches an 'error' listener to adminHttpServer BEFORE calling listen(), and that listener logs (never throws) on a post-bind failure — same reasoning as accountsHttpServer's own 'error' listener above", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await mainModule.main();

      expect(adminServerOnMock).toHaveBeenCalledWith("error", expect.any(Function));
      const onCallOrder = adminServerOnMock.mock.invocationCallOrder[0];
      const listenCallOrder = adminListenMock.mock.invocationCallOrder[0];
      expect(onCallOrder).toBeLessThan(listenCallOrder as number);

      const registeredHandler = adminServerOnMock.mock.calls[0]?.[1] as (error: Error) => void;
      const bindError = new Error("listen EADDRINUSE: address already in use :::3640");
      expect(() => registeredHandler(bindError)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledWith("admin: transport failed after starting — surface disabled", bindError);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("obtains llm-provider's Tracer/Meter using the fixed '@knowhow/llm-provider' instrumentation name", async () => {
    const getTracerSpy = vi.spyOn(trace, "getTracer");
    const getMeterSpy = vi.spyOn(metrics, "getMeter");
    try {
      await mainModule.main();

      expect(getTracerSpy).toHaveBeenCalledWith("@knowhow/llm-provider");
      expect(getMeterSpy).toHaveBeenCalledWith("@knowhow/llm-provider");
    } finally {
      getTracerSpy.mockRestore();
      getMeterSpy.mockRestore();
    }
  });

  it("rejects with the exact schema-width mismatch message when the embedder's dimensions don't match vector(384)", async () => {
    setFakeEmbedderDimensions(123);

    await expect(mainModule.main()).rejects.toThrow(
      "fatal: embedder.dimensions (123) does not match the schema-fixed vector(384) column width",
    );
  });

  it("does not reject on the dimension guard when the embedder's dimensions match vector(384) exactly", async () => {
    setFakeEmbedderDimensions(384);

    await expect(mainModule.main()).resolves.toBeUndefined();
  });

  it("loads the tokenizer against indexingConfig.tokenizerModel when set, not the embedding model", async () => {
    loadIndexingConfigMock.mockReturnValueOnce({
      chunkSizeTokens: undefined,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: "custom-tokenizer-model",
      raptor: { enabled: false, intervalMs: 1000, tenantIds: [] },
      communityDetection: { enabled: false, intervalMs: 1000, tenantIds: [] },
      resolution: { intervalMs: 1000, containerTimeoutMs: 1000, tenantIndexBuildTimeoutMs: 1000 },
    });
    loadEmbeddingConfigMock.mockReturnValueOnce({ model: "custom-embedding-model" });

    await mainModule.main();

    expect(xenovaTokenCounterCreateMock).toHaveBeenCalledWith("custom-tokenizer-model");
  });

  it("falls back to embeddingConfig.model for the tokenizer when indexingConfig.tokenizerModel is unset", async () => {
    loadIndexingConfigMock.mockReturnValueOnce({
      chunkSizeTokens: undefined,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: undefined,
      raptor: { enabled: false, intervalMs: 1000, tenantIds: [] },
      communityDetection: { enabled: false, intervalMs: 1000, tenantIds: [] },
      resolution: { intervalMs: 1000, containerTimeoutMs: 1000, tenantIndexBuildTimeoutMs: 1000 },
    });
    loadEmbeddingConfigMock.mockReturnValueOnce({ model: "custom-embedding-model" });

    await mainModule.main();

    expect(xenovaTokenCounterCreateMock).toHaveBeenCalledWith("custom-embedding-model");
  });

  it("wires DocumentIngestService/UmapGmmClusterEngine/BuildRaptorTree with the shared enricher/embedder instances", async () => {
    // Explicit, distinct numeric values (not `undefined`) — `undefined`-valued
    // keys would make `toHaveBeenCalledWith({ ...: undefined })` pass even
    // against a mutant that drops the object entirely (`{}`), since
    // structural equality treats a missing key the same as an explicit
    // `undefined` value.
    loadIndexingConfigMock.mockReturnValueOnce({
      chunkSizeTokens: undefined,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: undefined,
      raptor: { enabled: false, intervalMs: 1000, tenantIds: [], membershipThreshold: 0.42, globalNNeighbors: 11, localNNeighbors: 3 },
      communityDetection: { enabled: false, intervalMs: 1000, tenantIds: [] },
      resolution: { intervalMs: 1000, containerTimeoutMs: 1000, tenantIndexBuildTimeoutMs: 1000 },
    });

    await mainModule.main();

    expect(documentIngestServiceCtorMock).toHaveBeenCalledTimes(1);
    const [documentIngestDeps] = documentIngestServiceCtorMock.mock.calls[0] as [
      { chunker: unknown; enricher: unknown; embedder: unknown; tenantResolver: unknown; documentStore: unknown; graphStore: unknown },
    ];
    expect(documentIngestDeps.chunker).toBeDefined();
    expect(documentIngestDeps.enricher).toBeDefined();
    expect(documentIngestDeps.embedder).toBeDefined();
    expect(documentIngestDeps.tenantResolver).toBeDefined();
    expect(documentIngestDeps.documentStore).toBeDefined();
    expect(documentIngestDeps.graphStore).toBeDefined();

    expect(umapGmmClusterEngineCtorMock).toHaveBeenCalledTimes(1);
    expect(umapGmmClusterEngineCtorMock).toHaveBeenCalledWith({
      membershipThreshold: 0.42,
      globalNNeighbors: 11,
      localNNeighbors: 3,
    });

    expect(buildRaptorTreeCtorMock).toHaveBeenCalledTimes(1);
    const [buildRaptorTreeDeps] = buildRaptorTreeCtorMock.mock.calls[0] as [
      { raptorStore: unknown; clusterEngine: unknown; enricher: unknown; embedder: unknown },
    ];
    expect(buildRaptorTreeDeps.raptorStore).toBeDefined();
    expect(buildRaptorTreeDeps.clusterEngine).toBeDefined();
    // The SAME enricher/embedder instances DocumentIngestService got above —
    // not a second construction (main.ts's own d.7b comment).
    expect(buildRaptorTreeDeps.enricher).toBe(documentIngestDeps.enricher);
    expect(buildRaptorTreeDeps.embedder).toBe(documentIngestDeps.embedder);
  });

  it("does not start the RAPTOR scheduler when indexingConfig.raptor.enabled is false", async () => {
    await mainModule.main();

    expect(raptorSchedulerCtorMock).not.toHaveBeenCalled();
    expect(raptorSchedulerStartMock).not.toHaveBeenCalled();
  });

  it("starts the RAPTOR scheduler with the configured interval/tenantIds when indexingConfig.raptor.enabled is true", async () => {
    loadIndexingConfigMock.mockReturnValueOnce({
      chunkSizeTokens: undefined,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: undefined,
      raptor: { enabled: true, intervalMs: 5000, tenantIds: ["tenant-a"] },
      communityDetection: { enabled: false, intervalMs: 1000, tenantIds: [] },
      resolution: { intervalMs: 1000, containerTimeoutMs: 1000, tenantIndexBuildTimeoutMs: 1000 },
    });

    await mainModule.main();

    expect(raptorSchedulerCtorMock).toHaveBeenCalledTimes(1);
    const [opts] = raptorSchedulerCtorMock.mock.calls[0] as [
      { intervalMs: unknown; tenantIds: unknown; buildRaptorTree: unknown },
    ];
    expect(opts.intervalMs).toBe(5000);
    expect(opts.tenantIds).toEqual(["tenant-a"]);
    expect(opts.buildRaptorTree).toBeDefined();
    expect(raptorSchedulerStartMock).toHaveBeenCalledTimes(1);
  });

  // docs/plans/plan-code-ast-analysis.md Phase 4 — the resolution scheduler
  // deliberately reuses `indexingConfig.raptor`'s own `enabled`/`tenantIds`
  // (not a separate `INDEXING_RESOLUTION_TENANT_IDS`), so it is gated by the
  // SAME `indexingConfig.raptor.enabled` flag the two tests above exercise.
  it("does not start the resolution scheduler when indexingConfig.raptor.enabled is false", async () => {
    await mainModule.main();

    expect(resolutionSchedulerCtorMock).not.toHaveBeenCalled();
    expect(resolutionSchedulerStartMock).not.toHaveBeenCalled();
  });

  it("starts the resolution scheduler with resolution's own interval/containerTimeoutMs/tenantIndexBuildTimeoutMs and RAPTOR's tenantIds when indexingConfig.raptor.enabled is true", async () => {
    loadIndexingConfigMock.mockReturnValueOnce({
      chunkSizeTokens: undefined,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: undefined,
      raptor: { enabled: true, intervalMs: 5000, tenantIds: ["tenant-a"] },
      communityDetection: { enabled: false, intervalMs: 1000, tenantIds: [] },
      resolution: { intervalMs: 9000, containerTimeoutMs: 4000, tenantIndexBuildTimeoutMs: 8000 },
    });

    await mainModule.main();

    expect(resolveCrossFileEdgesCtorMock).toHaveBeenCalledTimes(1);
    expect(resolutionSchedulerCtorMock).toHaveBeenCalledTimes(1);
    const [opts] = resolutionSchedulerCtorMock.mock.calls[0] as [
      {
        intervalMs: unknown;
        tenantIds: unknown;
        containerTimeoutMs: unknown;
        tenantIndexBuildTimeoutMs: unknown;
        resolveCrossFileEdges: unknown;
        containerDiscovery: unknown;
        // AMENDED (Decision 16, docs/plans/plan-workstream-d.md Phase 1/2, 2026-09-26).
        tenantCandidateIndexBuilder: unknown;
      },
    ];
    expect(opts.intervalMs).toBe(9000);
    expect(opts.containerTimeoutMs).toBe(4000);
    expect(opts.tenantIndexBuildTimeoutMs).toBe(8000);
    // REUSES raptor's own tenantIds — never a separate config list.
    expect(opts.tenantIds).toEqual(["tenant-a"]);
    expect(opts.resolveCrossFileEdges).toBeDefined();
    expect(opts.containerDiscovery).toBeDefined();
    expect(opts.tenantCandidateIndexBuilder).toBeDefined();
    expect(resolutionSchedulerStartMock).toHaveBeenCalledTimes(1);
  });

  it("wires DetectCommunities with the shared graphStore/enricher/embedder instances", async () => {
    await mainModule.main();

    expect(detectCommunitiesCtorMock).toHaveBeenCalledTimes(1);
    const [deps] = detectCommunitiesCtorMock.mock.calls[0] as [
      { graphStore: unknown; communityStore: unknown; enricher: unknown; embedder: unknown },
    ];
    expect(deps.graphStore).toBeDefined();
    expect(deps.communityStore).toBeDefined();
    expect(deps.enricher).toBeDefined();
    expect(deps.embedder).toBeDefined();
  });

  it("does not start the community-detection scheduler when indexingConfig.communityDetection.enabled is false", async () => {
    await mainModule.main();

    expect(communityDetectionSchedulerCtorMock).not.toHaveBeenCalled();
    expect(communityDetectionSchedulerStartMock).not.toHaveBeenCalled();
  });

  it("starts the community-detection scheduler with the configured interval/tenantIds when enabled is true", async () => {
    loadIndexingConfigMock.mockReturnValueOnce({
      chunkSizeTokens: undefined,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: undefined,
      raptor: { enabled: false, intervalMs: 1000, tenantIds: [] },
      communityDetection: { enabled: true, intervalMs: 7000, tenantIds: ["tenant-b"] },
      resolution: { intervalMs: 1000, containerTimeoutMs: 1000, tenantIndexBuildTimeoutMs: 1000 },
    });

    await mainModule.main();

    expect(communityDetectionSchedulerCtorMock).toHaveBeenCalledTimes(1);
    const [opts] = communityDetectionSchedulerCtorMock.mock.calls[0] as [
      { intervalMs: unknown; tenantIds: unknown; detectCommunities: unknown },
    ];
    expect(opts.intervalMs).toBe(7000);
    expect(opts.tenantIds).toEqual(["tenant-b"]);
    expect(opts.detectCommunities).toBeDefined();
    expect(communityDetectionSchedulerStartMock).toHaveBeenCalledTimes(1);
  });

  it("does not start the reconciliation scheduler when reconciliationConfig.enabled is false, even with tenants configured (acceptance criterion 14 — kill switch)", async () => {
    loadReconciliationConfigMock.mockReturnValueOnce({
      enabled: false,
      intervalMs: 1000,
      maxJudgmentsPerRun: 200,
      preFilterThreshold: 0.5,
      tenantIds: ["tenant-x"],
      findCandidatesLimit: 20,
      listFactIdsPageSize: 50,
    });

    await mainModule.main();

    expect(reconciliationSchedulerCtorMock).not.toHaveBeenCalled();
    expect(reconciliationSchedulerStartMock).not.toHaveBeenCalled();
  });

  it("does not start the reconciliation scheduler when no tenants are configured, even though enabled is true", async () => {
    loadReconciliationConfigMock.mockReturnValueOnce({
      enabled: true,
      intervalMs: 1000,
      maxJudgmentsPerRun: 200,
      preFilterThreshold: 0.5,
      tenantIds: [],
      findCandidatesLimit: 20,
      listFactIdsPageSize: 50,
    });

    await mainModule.main();

    expect(reconciliationSchedulerCtorMock).not.toHaveBeenCalled();
    expect(reconciliationSchedulerStartMock).not.toHaveBeenCalled();
  });

  it("starts the reconciliation scheduler with the configured interval/tenantIds/runSweep when enabled AND at least one tenant is configured", async () => {
    loadReconciliationConfigMock.mockReturnValueOnce({
      enabled: true,
      intervalMs: 9000,
      maxJudgmentsPerRun: 50,
      preFilterThreshold: 0.7,
      tenantIds: ["tenant-c"],
      findCandidatesLimit: 20,
      listFactIdsPageSize: 50,
    });

    await mainModule.main();

    expect(reconciliationSchedulerCtorMock).toHaveBeenCalledTimes(1);
    const [opts] = reconciliationSchedulerCtorMock.mock.calls[0] as [
      { intervalMs: unknown; tenantIds: unknown; runSweep: unknown },
    ];
    expect(opts.intervalMs).toBe(9000);
    expect(opts.tenantIds).toEqual(["tenant-c"]);
    expect(opts.runSweep).toBeDefined();
    expect(reconciliationSchedulerStartMock).toHaveBeenCalledTimes(1);

    expect(reconciliationSweepCtorMock).toHaveBeenCalledTimes(1);
    const [sweepDeps] = reconciliationSweepCtorMock.mock.calls[0] as [
      { maxJudgmentsPerRun: unknown; preFilterThreshold: unknown },
    ];
    expect(sweepDeps.maxJudgmentsPerRun).toBe(50);
    expect(sweepDeps.preFilterThreshold).toBe(0.7);
  });

  it("wires ConflictAdmin-backed listConflicts/dismissConflict/revertResolution into accounts regardless of the reconciliation scheduler's kill switch (acceptance criterion 14 — ConflictAdmin remains fully queryable/revertable when the scheduler is disabled)", async () => {
    loadReconciliationConfigMock.mockReturnValueOnce({
      enabled: false,
      intervalMs: 1000,
      maxJudgmentsPerRun: 200,
      preFilterThreshold: 0.5,
      tenantIds: [],
      findCandidatesLimit: 20,
      listFactIdsPageSize: 50,
    });

    await mainModule.main();

    expect(reconciliationSchedulerCtorMock).not.toHaveBeenCalled();

    expect(createAccountsServerMock).toHaveBeenCalledTimes(1);
    const [deps] = createAccountsServerMock.mock.calls[0] as [
      { listConflicts: unknown; dismissConflict: unknown; revertResolution: unknown },
    ];
    // `conflictAdmin` (d.9c) is constructed unconditionally, ahead of the
    // `if (reconciliationConfig.enabled && ...)` gate — the scheduler's kill
    // switch must never affect these three read/dismiss/revert wrappers.
    expect(deps.listConflicts).toBeDefined();
    expect(deps.dismissConflict).toBeDefined();
    expect(deps.revertResolution).toBeDefined();
  });

  it("registers all four connector plugins under their exact source-name keys, regardless of enabled state", async () => {
    await mainModule.main();

    // Always constructed for all four sources, even disabled ones (main.ts's
    // own d.8 comment: "so TriggerFullSync can still reach it deliberately").
    expect(confluenceConnectorCtorMock).toHaveBeenCalledWith([]);
    expect(slackConnectorCtorMock).toHaveBeenCalledWith([]);
    expect(githubConnectorCtorMock).toHaveBeenCalledWith([]);
    // CodeConnector alone also takes an optional trailing `meter` (its own
    // data-file-skipped counter) — the third arg here is the real
    // `@opentelemetry/api` no-op Meter this test suite doesn't mock.
    expect(codeConnectorCtorMock).toHaveBeenCalledWith([], undefined, expect.anything());

    expect(runDueSyncsCtorMock).toHaveBeenCalledTimes(1);
    const [runDueSyncsDeps] = runDueSyncsCtorMock.mock.calls[0] as [
      { connectorRegistry: Map<string, unknown> },
    ];
    const registry = runDueSyncsDeps.connectorRegistry;
    expect(Array.from(registry.keys())).toEqual(["confluence", "slack", "github", "code"]);
    expect(registry.get("confluence")).toBeDefined();
    expect(registry.get("slack")).toBeDefined();
    expect(registry.get("github")).toBeDefined();
    expect(registry.get("code")).toBeDefined();
  });

  it("wires connectorRuntimeDeps with the real instances/clock/backfillThrottle, shared by RunDueSyncs and TriggerFullSync", async () => {
    await mainModule.main();

    expect(runDueSyncsCtorMock).toHaveBeenCalledTimes(1);
    expect(triggerFullSyncCtorMock).toHaveBeenCalledTimes(1);
    const [runDueSyncsDeps] = runDueSyncsCtorMock.mock.calls[0] as [
      { documentIngest: unknown; tenantResolver: unknown; instances: unknown[]; backfillThrottle: unknown },
    ];
    const [triggerFullSyncDeps] = triggerFullSyncCtorMock.mock.calls[0] as [
      { documentIngest: unknown; tenantResolver: unknown; instances: unknown[]; backfillThrottle: unknown },
    ];
    // Every connectors config instance is disabled by default, so the
    // scheduler-facing instances list is empty — but it must still be the
    // real (mapped, not omitted) array, and BOTH use cases must share the
    // exact same deps object's collaborators (never re-constructed).
    expect(runDueSyncsDeps.instances).toEqual([]);
    expect(runDueSyncsDeps.documentIngest).toBeDefined();
    expect(runDueSyncsDeps.tenantResolver).toBeDefined();
    expect(runDueSyncsDeps.backfillThrottle).toBeDefined();
    expect(triggerFullSyncDeps.documentIngest).toBe(runDueSyncsDeps.documentIngest);
    expect(triggerFullSyncDeps.tenantResolver).toBe(runDueSyncsDeps.tenantResolver);
    expect(triggerFullSyncDeps.backfillThrottle).toBe(runDueSyncsDeps.backfillThrottle);
  });

  it("does not start the connector POLL scheduler when no source has an enabled, configured instance", async () => {
    // NOTE: `IntervalScheduler` is now ALSO used by licensing/'s self-hosted
    // weekly refresh loop (plan-deliver-licensing.md, default LICENSING_MODE
    // in this test's env is 'self_hosted') AND, as of
    // plan-deliver-webhook-connector.md Phase 4 (d.8b), connectors/webhook's
    // OWN always-on `DeliverPushEvents` drain-loop scheduler, AND (plan-
    // webhook-completion.md Phase 4) `DeliverManifestReconciliations`'
    // drain-loop scheduler — both deliberately reuse this SAME
    // `connectorsConfig.runtime.schedulerTickIntervalMs` cadence (60_000 by
    // this file's default mock; rule 13's "its config lives with its owner"
    // rule), so filtering by `intervalMs` alone no longer uniquely
    // identifies the connector POLL scheduler. Distinguish it by BEHAVIOR
    // instead: fire every 60_000ms scheduler's tick and assert
    // `RunDueSyncs.execute` specifically is never reached (the drain loops'
    // own ticks reach `DeliverPushEvents.execute`/
    // `DeliverManifestReconciliations.execute` instead — see the
    // "connectors/webhook" describe block below for those assertions).
    const runDueSyncsExecuteSpy = vi.spyOn(RunDueSyncs.prototype, "execute").mockResolvedValue(undefined);
    const deliverPushEventsExecuteSpy = vi.spyOn(DeliverPushEvents.prototype, "execute").mockResolvedValue(undefined);
    const deliverManifestReconciliationsExecuteSpy = vi.spyOn(DeliverManifestReconciliations.prototype, "execute").mockResolvedValue(undefined);
    try {
      await mainModule.main();

      const sixtySecondSchedulerCalls = intervalSchedulerCtorMock.mock.calls.filter(
        (call) => (call[0] as { intervalMs: unknown }).intervalMs === 60_000,
      );
      for (const call of sixtySecondSchedulerCalls) {
        await (call[0] as { runDueSyncs: () => Promise<void> }).runDueSyncs();
      }
      expect(runDueSyncsExecuteSpy).not.toHaveBeenCalled();
    } finally {
      runDueSyncsExecuteSpy.mockRestore();
      deliverPushEventsExecuteSpy.mockRestore();
      deliverManifestReconciliationsExecuteSpy.mockRestore();
    }
  });

  it("starts the connector POLL scheduler, whose tick invokes RunDueSyncs.execute, when a source has an enabled instance", async () => {
    const executeSpy = vi.spyOn(RunDueSyncs.prototype, "execute").mockResolvedValue(undefined);
    // The drain-loop schedulers (d.8b — DeliverPushEvents AND, plan-webhook-
    // completion.md Phase 4, DeliverManifestReconciliations) reuse this SAME
    // schedulerTickIntervalMs override too (see the "does not start..."
    // sibling test's own NOTE above) — spied and restored here purely so
    // invoking every 45_000ms scheduler's tick below (to find the poll one)
    // never rejects.
    const deliverPushEventsExecuteSpy = vi.spyOn(DeliverPushEvents.prototype, "execute").mockResolvedValue(undefined);
    const deliverManifestReconciliationsExecuteSpy = vi.spyOn(DeliverManifestReconciliations.prototype, "execute").mockResolvedValue(undefined);
    try {
      loadConnectorsConfigMock.mockReturnValueOnce({
        confluence: { enabled: false, instances: [] },
        slack: { enabled: false, instances: [] },
        github: { enabled: false, instances: [] },
        code: {
          enabled: true,
          instances: [
            {
              connectorInstance: "code-1",
              tenantId: "tenant-a",
              trustTier: "verified",
              sensitivity: "internal",
              syncIntervalMs: 60_000,
              sweepIntervalMs: 3_600_000,
              backfillMaxPagesPerHour: 100,
              containers: [],
            },
          ],
        },
        runtime: { schedulerTickIntervalMs: 45_000 },
      });

      await mainModule.main();

      // NOTE: licensing's self-hosted weekly refresh loop uses a distinct
      // (7-day) interval, so it never collides with this 45_000 filter; BOTH
      // drain-loop schedulers DO (see above), so this filter now yields
      // THREE scheduler instances — the poll one and the two drain ones —
      // distinguished below by which one's tick reaches which real
      // `execute` spy.
      const schedulerCallsAtThisInterval = intervalSchedulerCtorMock.mock.calls.filter(
        (call) => (call[0] as { intervalMs: unknown }).intervalMs === 45_000,
      );
      expect(schedulerCallsAtThisInterval).toHaveLength(3);
      const startCallsAtThisInterval = intervalSchedulerStartMock.mock.calls.filter(
        (call) => (call[0] as { intervalMs: unknown } | undefined)?.intervalMs === 45_000,
      );
      expect(startCallsAtThisInterval).toHaveLength(3);

      // The exact tick callbacks main.ts wires — invoking ALL THREE must
      // reach RunDueSyncs.execute() exactly once (the poll scheduler),
      // DeliverPushEvents.execute() exactly once (the push-inbox drain
      // scheduler), and DeliverManifestReconciliations.execute() exactly
      // once (the manifest-reconciliation drain scheduler), not just resolve
      // on their own.
      expect(executeSpy).not.toHaveBeenCalled();
      for (const call of schedulerCallsAtThisInterval) {
        await (call[0] as { runDueSyncs: () => Promise<void> }).runDueSyncs();
      }
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(deliverPushEventsExecuteSpy).toHaveBeenCalledTimes(1);
      expect(deliverManifestReconciliationsExecuteSpy).toHaveBeenCalledTimes(1);
    } finally {
      executeSpy.mockRestore();
      deliverPushEventsExecuteSpy.mockRestore();
      deliverManifestReconciliationsExecuteSpy.mockRestore();
    }
  });

  it("logs (rather than silently swallows) a connector POLL scheduler tick that rejects outside RunDueSyncs's own per-container/per-source isolation — e.g. a batched connector_sync_state read throwing before any per-container try/catch is even reached", async () => {
    // Regression: main.ts's connector-scheduler IntervalScheduler used to be
    // constructed WITHOUT an `onTickError` (unlike every other
    // IntervalScheduler in this file — reconciliationScheduler,
    // weeklyLicenseRefreshScheduler, the two drain-loop schedulers — all of
    // which pass one). `IntervalScheduler.tick()`
    // (adapters/scheduler/interval-scheduler.ts) only reports a rejected
    // `runDueSyncs()` via `this.options.onTickError?.(error)` — with no
    // callback wired, a rejection reaching the scheduler (anything NOT
    // already caught inside RunDueSyncs's own per-container/per-source
    // try/catch, e.g. a `syncStateStore.listByInstance` throwing before that
    // loop even starts) vanished with zero trace, tick after tick, forever.
    const rejection = new Error("boom — connector_sync_state read failed for this tick");
    const runDueSyncsExecuteSpy = vi.spyOn(RunDueSyncs.prototype, "execute").mockRejectedValue(rejection);
    const deliverPushEventsExecuteSpy = vi.spyOn(DeliverPushEvents.prototype, "execute").mockResolvedValue(undefined);
    const deliverManifestReconciliationsExecuteSpy = vi.spyOn(DeliverManifestReconciliations.prototype, "execute").mockResolvedValue(undefined);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Also asserts the schedulerTickFailures counter (added alongside the
    // pre-existing console.error above). main.ts calls `metrics.getMeter`
    // many times for many different modules' own counters/histograms during
    // boot — this fake keys `.add` spies by counter NAME (not by meter
    // instance) so this test observes only the one counter it cares about,
    // regardless of what else main() wires up.
    const counterAddsByName = new Map<string, ReturnType<typeof vi.fn>>();
    const fakeMeter = {
      createCounter: vi.fn((name: string) => {
        const add = vi.fn();
        counterAddsByName.set(name, add);
        return { add };
      }),
      createHistogram: vi.fn(() => ({ record: vi.fn() })),
      createGauge: vi.fn(() => ({ record: vi.fn() })),
    } as unknown as Meter;
    const getMeterSpy = vi.spyOn(metrics, "getMeter").mockReturnValue(fakeMeter);
    try {
      loadConnectorsConfigMock.mockReturnValueOnce({
        confluence: { enabled: false, instances: [] },
        slack: { enabled: false, instances: [] },
        github: { enabled: false, instances: [] },
        code: {
          enabled: true,
          instances: [
            {
              connectorInstance: "code-1",
              tenantId: "tenant-a",
              trustTier: "verified",
              sensitivity: "internal",
              syncIntervalMs: 60_000,
              sweepIntervalMs: 3_600_000,
              backfillMaxPagesPerHour: 100,
              containers: [],
            },
          ],
        },
        runtime: { schedulerTickIntervalMs: 45_000 },
      });

      await mainModule.main();

      // Same behavior-based discrimination as the sibling test above (three
      // schedulers share this interval): find the ONE whose `runDueSyncs`
      // reaches `RunDueSyncs.execute`, by checking the spy's call count
      // before/after invoking each candidate in turn (rejections are caught
      // locally — this loop is purely identifying which scheduler is the
      // poll one, not yet exercising `onTickError`).
      const schedulerCallsAtThisInterval = intervalSchedulerCtorMock.mock.calls.filter(
        (call) => (call[0] as { intervalMs: unknown }).intervalMs === 45_000,
      );
      expect(schedulerCallsAtThisInterval).toHaveLength(3);
      let pollSchedulerOpts: { onTickError?: (error: unknown) => void; runDueSyncs: () => Promise<void> } | undefined;
      for (const call of schedulerCallsAtThisInterval) {
        const opts = call[0] as { onTickError?: (error: unknown) => void; runDueSyncs: () => Promise<void> };
        const callsBefore = runDueSyncsExecuteSpy.mock.calls.length;
        await opts.runDueSyncs().catch(() => {});
        if (runDueSyncsExecuteSpy.mock.calls.length > callsBefore) {
          pollSchedulerOpts = opts;
        }
      }
      expect(pollSchedulerOpts?.onTickError).toBeInstanceOf(Function);

      // The real IntervalScheduler.tick() catches the rejection and routes
      // it to onTickError — exercise that exact contract, not just "a
      // callback was passed somewhere".
      const schedulerTickFailureCounterAdd = counterAddsByName.get(
        "knowhow.connectors_runtime.scheduler_tick_failures_total",
      );
      expect(schedulerTickFailureCounterAdd).toBeDefined();
      expect(schedulerTickFailureCounterAdd).not.toHaveBeenCalled();

      pollSchedulerOpts?.onTickError?.(rejection);

      expect(consoleErrorSpy).toHaveBeenCalledWith("connectors/runtime: scheduler tick failed", rejection);
      // The scheduler tick's own failure counter — distinct from any
      // per-container/per-source connector_sync_state signal
      // (spec-connector-health.md) — so a dead scheduler is directly
      // observable, not indistinguishable from "every source is failing".
      expect(schedulerTickFailureCounterAdd).toHaveBeenCalledTimes(1);
      expect(schedulerTickFailureCounterAdd).toHaveBeenCalledWith(1);
    } finally {
      runDueSyncsExecuteSpy.mockRestore();
      deliverPushEventsExecuteSpy.mockRestore();
      deliverManifestReconciliationsExecuteSpy.mockRestore();
      consoleErrorSpy.mockRestore();
      getMeterSpy.mockRestore();
    }
  });

  // plan-deliver-webhook-connector.md Phase 4 (d.8b) — composition-root
  // wiring for connectors/webhook/. Boot-time wiring coverage only (route
  // registered/kill-switch honored/scheduler always active): the module's own
  // request-mapping/durability behavior is already covered by Phase 2's
  // webhook-connector.e2e.test.ts, so this suite does not re-derive it
  // (docs/rules/rule-testing.md's "integration tests duplicating unit-test
  // assertions instead of verifying wiring" red flag).
  describe("connectors/webhook — composition-root wiring (d.8b)", () => {
    it("wires ReceiveWebhook with a SECOND, independent IdentityResolver (WebhookTokenResolver) and starts the receiver's own dedicated transport when enabled (default)", async () => {
      await mainModule.main();

      expect(createWebhookReceiverServerMock).toHaveBeenCalledTimes(1);
      const [deps, options] = createWebhookReceiverServerMock.mock.calls[0] as [
        {
          receiveWebhook: unknown;
          rateLimiter: { tryConsume: (key: string) => boolean };
          metrics: { recordRequest: (code: number) => void; recordRateLimited: (ref: string) => void };
        },
        { readinessCheck?: () => Promise<boolean> },
      ];
      expect(deps.receiveWebhook).toBeDefined();
      expect(deps.rateLimiter).toBeDefined();
      expect(deps.metrics.recordRequest).toBeInstanceOf(Function);
      expect(deps.metrics.recordRateLimited).toBeInstanceOf(Function);

      expect(receiveWebhookCtorMock).toHaveBeenCalledTimes(1);
      const [receiveWebhookDeps] = receiveWebhookCtorMock.mock.calls[0] as [
        { identityResolver: unknown; webhookContainerStore: unknown; ingestPushEvent: unknown; clock: unknown },
      ];
      // A SECOND IdentityResolver instance, independent of d.2's
      // apiKeyResolver (never reused/replaced — mcp-server/'s own wiring test
      // above already proves apiKeyResolver is what IT gets).
      expect(receiveWebhookDeps.identityResolver).toBeInstanceOf(WebhookTokenResolver);
      expect(receiveWebhookDeps.webhookContainerStore).toBeDefined();
      expect(receiveWebhookDeps.ingestPushEvent).toBeDefined();
      expect(receiveWebhookDeps.clock).toBeDefined();

      expect(ingestPushEventCtorMock).toHaveBeenCalledTimes(1);
      const [ingestPushEventDeps] = ingestPushEventCtorMock.mock.calls[0] as [{ pushInboxStore: unknown }];
      expect(ingestPushEventDeps.pushInboxStore).toBeDefined();

      // Same default-pool "SELECT 1" readiness as every other dedicated
      // listener this file already covers (mcp-server/wiki/accounts).
      await expect(options.readinessCheck?.()).resolves.toBe(true);

      expect(webhookListenMock).toHaveBeenCalledWith(3650);
    });

    it("listens on CONNECTORS_WEBHOOK_HTTP_PORT when set, instead of the default port", async () => {
      loadConnectorsWebhookConfigMock.mockReturnValueOnce({
        port: 4600,
        enabled: true,
        rateLimit: { capacity: 120, refillPerSecond: 1 },
        bodySizeCapBytes: 1_048_576,
        batch: { enabled: true, maxItems: 100 },
        signingEncryptionKey: Buffer.alloc(32, 5),
        manifestReconciliation: { enabled: true },
        manifest: { maxItems: 5000 },
      });

      await mainModule.main();

      expect(webhookListenMock).toHaveBeenCalledWith(4600);
    });

    it("does not construct or start the receiver's transport when CONNECTORS_WEBHOOK_ENABLED is false (kill switch) — a disabled receiver must answer a plain 404 from the absence of any registered route, never a 401/503 from inside the module", async () => {
      loadConnectorsWebhookConfigMock.mockReturnValueOnce({
        port: undefined,
        enabled: false,
        rateLimit: { capacity: 120, refillPerSecond: 1 },
        bodySizeCapBytes: 1_048_576,
        batch: { enabled: true, maxItems: 100 },
        signingEncryptionKey: Buffer.alloc(32, 5),
        manifestReconciliation: { enabled: true },
        manifest: { maxItems: 5000 },
      });

      await mainModule.main();

      expect(createWebhookReceiverServerMock).not.toHaveBeenCalled();
      expect(webhookListenMock).not.toHaveBeenCalled();
    });

    it("logs and skips (never throws) when the receiver's transport fails to construct — the already-bound mcp/wiki/marketing/accounts/admin listeners must stay up", async () => {
      createWebhookReceiverServerMock.mockImplementationOnce(() => {
        throw new Error("boom");
      });
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      try {
        await expect(mainModule.main()).resolves.toBeUndefined();
        expect(webhookListenMock).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
          "connectors/webhook: failed to start transport — surface disabled",
          expect.any(Error),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("attaches an 'error' listener to the receiver's http server BEFORE calling listen(), and that listener logs (never throws) on a post-bind failure like EADDRINUSE", async () => {
      await mainModule.main();

      const listenCallOrder = webhookListenMock.mock.invocationCallOrder[0] as number;
      const onCallOrder = webhookServerOnMock.mock.invocationCallOrder[0] as number;
      expect(onCallOrder).toBeLessThan(listenCallOrder);

      const [eventName, handler] = webhookServerOnMock.mock.calls[0] as [string, (error: unknown) => void];
      expect(eventName).toBe("error");

      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        expect(() => handler(new Error("EADDRINUSE"))).not.toThrow();
        expect(errorSpy).toHaveBeenCalledWith(
          "connectors/webhook: transport failed after starting — surface disabled",
          expect.any(Error),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("starts the DeliverPushEvents drain-loop scheduler unconditionally at connectorsConfig.runtime.schedulerTickIntervalMs, whose tick invokes DeliverPushEvents.execute, regardless of the receiver's kill switch", async () => {
      const executeSpy = vi.spyOn(DeliverPushEvents.prototype, "execute").mockResolvedValue(undefined);
      // plan-webhook-completion.md Phase 4 — DeliverManifestReconciliations'
      // OWN drain-loop scheduler shares this SAME 60_000ms interval (rule
      // 13); spied so this test can tell the two schedulers apart by which
      // one's tick reaches which real `execute`.
      const manifestExecuteSpy = vi.spyOn(DeliverManifestReconciliations.prototype, "execute").mockResolvedValue(undefined);
      loadConnectorsWebhookConfigMock.mockReturnValueOnce({
        port: undefined,
        enabled: false, // kill switch OFF — the drain loop must still run (spec: "DeliverPushEvents ... is unaffected by this flag")
        rateLimit: { capacity: 120, refillPerSecond: 1 },
        bodySizeCapBytes: 1_048_576,
        batch: { enabled: true, maxItems: 100 },
        signingEncryptionKey: Buffer.alloc(32, 5),
        manifestReconciliation: { enabled: true },
        manifest: { maxItems: 5000 },
      });

      try {
        await mainModule.main();

        // Isolated by intervalMs (60_000, this file's default
        // connectorsConfig.runtime.schedulerTickIntervalMs mock) — the
        // connector POLL scheduler never starts by default (no source is
        // enabled) and licensing's self-hosted weekly refresh uses a 7-day
        // interval, so this filter uniquely identifies the TWO drain
        // schedulers (push-inbox + manifest-reconciliation) in THIS test's
        // configuration.
        const drainSchedulerCalls = intervalSchedulerCtorMock.mock.calls.filter(
          (call) => (call[0] as { intervalMs: unknown }).intervalMs === 60_000,
        );
        expect(drainSchedulerCalls).toHaveLength(2);

        const drainSchedulerStartCalls = intervalSchedulerStartMock.mock.calls.filter(
          (call) => (call[0] as { intervalMs: unknown } | undefined)?.intervalMs === 60_000,
        );
        expect(drainSchedulerStartCalls).toHaveLength(2);

        expect(executeSpy).not.toHaveBeenCalled();
        expect(manifestExecuteSpy).not.toHaveBeenCalled();
        for (const [opts] of drainSchedulerCalls as [{ intervalMs: unknown; runDueSyncs: () => Promise<void> }][]) {
          await opts.runDueSyncs();
        }
        expect(executeSpy).toHaveBeenCalledTimes(1);
        expect(manifestExecuteSpy).toHaveBeenCalledTimes(1);

        expect(deliverPushEventsCtorMock).toHaveBeenCalledTimes(1);
        const [deliverPushEventsDeps] = deliverPushEventsCtorMock.mock.calls[0] as [
          { documentIngest: unknown; pushInboxStore: unknown; resolveContextDefaults: unknown; clock: unknown; randomSource: unknown },
        ];
        expect(deliverPushEventsDeps.documentIngest).toBeDefined();
        expect(deliverPushEventsDeps.pushInboxStore).toBeDefined();
        expect(deliverPushEventsDeps.resolveContextDefaults).toBeInstanceOf(Function);
        expect(deliverPushEventsDeps.clock).toBeDefined();
        expect(deliverPushEventsDeps.randomSource).toBeDefined();

        // The kill switch gates ONLY the receiver's own transport — the
        // drain loop's scheduler was still constructed/started above.
        expect(createWebhookReceiverServerMock).not.toHaveBeenCalled();
        expect(webhookListenMock).not.toHaveBeenCalled();
      } finally {
        executeSpy.mockRestore();
        manifestExecuteSpy.mockRestore();
      }
    });

    // plan-webhook-completion.md Phase 3's own Tests spec, closed here in
    // Phase 4 (the first phase that actually constructs
    // DeliverManifestReconciliations/registers its scheduler — Phase 3 only
    // added the config key, with no live reader yet, so this assertion was
    // impossible to write correctly before now): the manifest-reconciliation
    // kill switch gates scheduler REGISTRATION itself, independent of the
    // receiver's own CONNECTORS_WEBHOOK_ENABLED flag and of any
    // per-container fullSyncEnabled setting.
    it("does not construct or start the DeliverManifestReconciliations scheduler when CONNECTORS_WEBHOOK_MANIFEST_RECONCILIATION_ENABLED is false, independent of the receiver's own kill switch", async () => {
      const executeSpy = vi.spyOn(DeliverPushEvents.prototype, "execute").mockResolvedValue(undefined);
      const manifestExecuteSpy = vi.spyOn(DeliverManifestReconciliations.prototype, "execute").mockResolvedValue(undefined);
      loadConnectorsWebhookConfigMock.mockReturnValueOnce({
        port: undefined,
        enabled: true, // the receiver's OWN kill switch stays ON — proves independence
        rateLimit: { capacity: 120, refillPerSecond: 1 },
        bodySizeCapBytes: 1_048_576,
        batch: { enabled: true, maxItems: 100 },
        signingEncryptionKey: Buffer.alloc(32, 5),
        manifestReconciliation: { enabled: false },
        manifest: { maxItems: 5000 },
      });

      try {
        await mainModule.main();

        // Only the push-inbox drain scheduler exists at this interval — the
        // manifest-reconciliation one was never constructed at all (not
        // merely constructed-but-not-started).
        const drainSchedulerCalls = intervalSchedulerCtorMock.mock.calls.filter(
          (call) => (call[0] as { intervalMs: unknown }).intervalMs === 60_000,
        );
        expect(drainSchedulerCalls).toHaveLength(1);

        const drainSchedulerStartCalls = intervalSchedulerStartMock.mock.calls.filter(
          (call) => (call[0] as { intervalMs: unknown } | undefined)?.intervalMs === 60_000,
        );
        expect(drainSchedulerStartCalls).toHaveLength(1);

        const [opts] = drainSchedulerCalls[0] as [{ runDueSyncs: () => Promise<void> }];
        await opts.runDueSyncs();
        expect(executeSpy).toHaveBeenCalledTimes(1);
        expect(manifestExecuteSpy).not.toHaveBeenCalled();

        // Rows already pending stay durably queued and resume once
        // re-enabled — this switch never drops data, only pauses the drain
        // loop (Assumptions) — so nothing about the receiver's OWN transport
        // is affected either way.
        expect(createWebhookReceiverServerMock).toHaveBeenCalled();
      } finally {
        executeSpy.mockRestore();
        manifestExecuteSpy.mockRestore();
      }
    });
  });

  // audit item P2.11 / plan-deliver-licensing.md §8.7 task #16 —
  // TenantEntitlementReconciliation is deliberately scheduler-free (see its
  // own module doc); main.ts's d.15 step wraps it in its OWN
  // `IntervalScheduler` instance, mirroring the connector scheduler test
  // pair immediately above. Same fake-tick technique: `IntervalScheduler` is
  // a full fake here (this file's `@knowhow/connectors-runtime` mock), so
  // "firing a tick" means invoking the exact `runDueSyncs` closure main.ts
  // handed to its constructor — no real timer, no sleep (rule-testing rule
  // 6) — and observing that it reaches the real job's real first
  // collaborator (`PgTenantLister`, never mocked in this file).
  it("does not start the licensing reconciliation scheduler when LICENSING_MODE is not 'managed' (self-hosted default)", async () => {
    const originalLicensingMode = process.env.LICENSING_MODE;
    delete process.env.LICENSING_MODE;

    try {
      await mainModule.main();

      const reconciliationSchedulerCalls = intervalSchedulerCtorMock.mock.calls.filter(
        (call) => (call[0] as { intervalMs: unknown }).intervalMs === 60 * 60 * 1000,
      );
      expect(reconciliationSchedulerCalls).toHaveLength(0);
    } finally {
      if (originalLicensingMode === undefined) {
        delete process.env.LICENSING_MODE;
      } else {
        process.env.LICENSING_MODE = originalLicensingMode;
      }
    }
  });

  it("starts the licensing reconciliation interval scheduler when LICENSING_MODE=managed, whose tick invokes the real TenantEntitlementReconciliation.run() through to the real PgTenantLister (spec-licensing.md Decision 4, plan-deliver-licensing.md §8.7 d.15)", async () => {
    const originalLicensingMode = process.env.LICENSING_MODE;
    process.env.LICENSING_MODE = "managed";
    // Spies (not a full mock) — calls through to the real implementation,
    // which resolves against this file's mocked `pg.Pool` (query defaults to
    // `{ rows: [] }`), so `reconciliation.run()` completes without needing a
    // real Postgres connection, exactly like the rest of this file's "real
    // collaborator, mocked SDK boundary" convention.
    const listCreatedBeforeSpy = vi.spyOn(PgTenantLister.prototype, "listCreatedBefore");

    try {
      await mainModule.main();

      // Isolated by intervalMs: main.ts sets the reconciliation job's
      // interval to exactly one hour (spec-licensing.md Decision 4's
      // default), distinct from the connector scheduler's 60s test default
      // and from the self-hosted weekly refresh scheduler (which this
      // branch does not construct at all, being mutually exclusive with the
      // managed-mode branch — see main.ts's d.2b if/else).
      const reconciliationSchedulerCalls = intervalSchedulerCtorMock.mock.calls.filter(
        (call) => (call[0] as { intervalMs: unknown }).intervalMs === 60 * 60 * 1000,
      );
      expect(reconciliationSchedulerCalls).toHaveLength(1);
      const [opts] = reconciliationSchedulerCalls[0] as [
        { intervalMs: unknown; runDueSyncs: () => Promise<void> },
      ];
      // Tied to THIS scheduler instance specifically — see the sibling
      // connector-scheduler test's own comment on the equivalent assertion.
      const reconciliationSchedulerStartCalls = intervalSchedulerStartMock.mock.calls.filter(
        (call) => (call[0] as { intervalMs: unknown } | undefined)?.intervalMs === 60 * 60 * 1000,
      );
      expect(reconciliationSchedulerStartCalls).toHaveLength(1);

      // The exact tick callback main.ts wires (`runDueSyncs: () =>
      // reconciliation.run()`) — invoking it (a fake tick, zero real timers)
      // must reach the real job's real first collaborator, not just resolve
      // on its own.
      expect(listCreatedBeforeSpy).not.toHaveBeenCalled();
      await opts.runDueSyncs();
      expect(listCreatedBeforeSpy).toHaveBeenCalledTimes(1);
    } finally {
      listCreatedBeforeSpy.mockRestore();
      if (originalLicensingMode === undefined) {
        delete process.env.LICENSING_MODE;
      } else {
        process.env.LICENSING_MODE = originalLicensingMode;
      }
    }
  });

  it("wires search/'s Search/GetRef/GetRelated use cases with the exact configured overfetch/HyDE/limit/rerank values", async () => {
    loadSearchConfigMock.mockReturnValueOnce({
      hydeTimeoutMs: 4321,
      overfetch: { factor: 2.5, floor: 10, cap: 200 },
      defaultLimit: 25,
      rerankEnabled: true,
      rerankTopN: 30,
      rerankTimeoutMs: 250,
      ranking: {},
    });
    loadRerankingConfigMock.mockReturnValueOnce({ model: undefined, maxConcurrent: 7 });

    await mainModule.main();

    const [deps] = createMcpServerMock.mock.calls[0] as [{ search: any; getRef: any; getRelated: any }];
    // `deps` accessed via bracket notation: TS `private readonly deps` is not
    // JS-runtime-private — the same "assert on constructor DI, not internal
    // call order" judgment this suite's other tests already make for
    // spy-subclassed collaborators, applied here to a REAL (unmocked)
    // search/app class instead.
    const searchDeps = (deps.search as { deps: Record<string, unknown> }).deps;
    expect(searchDeps.hydeTimeoutMs).toBe(4321);
    expect(searchDeps.overfetchFactor).toBe(2.5);
    expect(searchDeps.overfetchFloor).toBe(10);
    expect(searchDeps.overfetchCap).toBe(200);
    expect(searchDeps.defaultLimit).toBe(25);
    expect(searchDeps.embedder).toBeDefined();
    expect(searchDeps.queryRewriter).toBeDefined();
    expect(searchDeps.indexQuery).toBeDefined();
    expect(searchDeps.queryPlanner).toBeDefined();
    expect(searchDeps.rankingPolicy).toBeDefined();

    // Stage 4.5 (Rerank) — docs/plans/plan-cross-encoder-reranking.md Phase
    // 3/4. Regression coverage for a config field silently dropped or
    // swapped in main.ts's Search construction (e.g. rerankEnabled wired to
    // the wrong config field) shipping undetected.
    expect(searchDeps.rerankEnabled).toBe(true);
    expect(searchDeps.rerankTopN).toBe(30);
    expect(searchDeps.rerankTimeoutMs).toBe(250);
    expect(typeof searchDeps.onRerankOutcome).toBe("function");

    // `reranker` is a `MemoizingReranker` (plan-audit finding, fixed
    // 2026-08-13 — avoids recomputing identical rerank calls across
    // pagination pages) wrapping a `BoundedConcurrencyReranker` wrapping the
    // real `XenovaReranker` (architecture rule 8/14 — the concurrency cap
    // belongs to this shared resource, wired once here, not to Search
    // itself). Both `inner`/`maxConcurrent` accessed via the same
    // bracket-notation judgment call as `deps`/`search` above.
    expect(searchDeps.reranker).toBeInstanceOf(MemoizingReranker);
    const boundedReranker = (searchDeps.reranker as unknown as { inner: unknown }).inner;
    expect(boundedReranker).toBeInstanceOf(BoundedConcurrencyReranker);
    expect((boundedReranker as unknown as { maxConcurrent: number }).maxConcurrent).toBe(7);

    const getRefDeps = (deps.getRef as { deps: Record<string, unknown> }).deps;
    expect(getRefDeps.indexQuery).toBe(searchDeps.indexQuery);

    const getRelatedDeps = (deps.getRelated as { deps: Record<string, unknown> }).deps;
    expect(getRelatedDeps.indexQuery).toBe(searchDeps.indexQuery);
  });

  // --- licensing/'s boot wiring (docs/plans/plan-deliver-licensing.md task
  // #14). Decision 2 splits the two checks deliberately: the OFFLINE
  // `runCheck()` is awaited synchronously (it is the readiness gate), while
  // the NETWORK `runPhoneHomeCheck()` is fire-and-forget
  // (`void ....catch(...)`). The unit-level proof that the class itself never
  // blocks lives in packages/licensing/src/app/refresh-license-state.test.ts;
  // these two pin the composition root's half of that contract.
  it("does not block boot on the initial phone-home check — main() completes and the transports bind even when the phone-home never resolves", async () => {
    const hangingPhoneHome = vi
      .spyOn(RefreshLicenseState.prototype, "runPhoneHomeCheck")
      .mockImplementation(() => new Promise<never>(() => undefined));

    try {
      // If main() awaited the phone-home rather than `void`-ing it, this
      // await would never settle and the test would fail on the runner's own
      // timeout rather than reaching any assertion below.
      await expect(mainModule.main()).resolves.toBeUndefined();

      expect(hangingPhoneHome).toHaveBeenCalledTimes(1);
      // The readiness-bearing side effects still happened, in full.
      expect(mcpListenMock).toHaveBeenCalledWith(3600);
      expect(wikiListenMock).toHaveBeenCalledWith(3610);
      expect(accountsListenMock).toHaveBeenCalledWith(3630);
    } finally {
      hangingPhoneHome.mockRestore();
    }
  });

  it("logs (never crashes the boot) when the fire-and-forget phone-home rejects", async () => {
    const boomError = new Error("phone-home DNS failure");
    const rejectingPhoneHome = vi
      .spyOn(RefreshLicenseState.prototype, "runPhoneHomeCheck")
      .mockRejectedValue(boomError);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(mainModule.main()).resolves.toBeUndefined();

      // The `.catch(...)` attached to the voided promise runs on a later
      // microtask than main()'s own completion — poll rather than sleep
      // (rule-testing rule 6).
      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalledWith("licensing: initial phone-home check failed", boomError);
      });
      expect(mcpListenMock).toHaveBeenCalledWith(3600);
    } finally {
      rejectingPhoneHome.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("wires wiki/'s GetPage/GetStructureTree/Search use cases against the same structureStore/search/getRelated instances", async () => {
    await mainModule.main();

    const [deps] = createWikiServerMock.mock.calls[0] as [
      { getPage: any; getStructureTree: any; search: any; structureStore: unknown },
    ];
    const getPageDeps = (deps.getPage as { deps: Record<string, unknown> }).deps;
    expect(getPageDeps.structureStore).toBe(deps.structureStore);
    expect(getPageDeps.search).toBeDefined();
    expect(getPageDeps.getRelated).toBeDefined();
    // wiki/'s ONLY LLM path is the SAME `LlmEnricher` instance already
    // constructed for indexing/search — never a second construction
    // (main.ts's own d.11 comment).
    expect(getPageDeps.pageSynthesizer).toBeDefined();

    const getStructureTreeDeps = (deps.getStructureTree as { deps: Record<string, unknown> }).deps;
    expect(getStructureTreeDeps.structureStore).toBe(deps.structureStore);

    const wikiSearchDeps = (deps.search as { deps: Record<string, unknown> }).deps;
    expect(wikiSearchDeps.search).toBe(getPageDeps.search);
  });

  // Plan-audit gap fix (docs/plans/plan-complete-wiki.md Phase 2): the
  // composition-root construction of `SynthesizeAnswer`/`WikiAnswer` had no
  // dedicated test proving it — same DI-argument-identity convention as the
  // sibling test above, applied to the answer-synthesis wiring:
  // `SynthesizeAnswer` must reuse the SAME `Search` instance every other
  // wiki/search consumer is wired to, and the SAME `LlmEnricher` instance as
  // its `answerSynthesizer` (main.ts's own d.9 comment — "never a second
  // construction of either"). `WikiAnswer` itself has no `Search` dependency
  // of its own — `SynthesizeAnswer` resolves each citation's fact_context
  // from the one `Search` call it already makes (answer.ts's own header
  // comment).
  it("wires wiki/'s Answer use case to reuse the same Search/LlmEnricher instances as every other consumer", async () => {
    await mainModule.main();

    const [deps] = createWikiServerMock.mock.calls[0] as [{ getPage: any; search: any; answer: any }];
    const getPageDeps = (deps.getPage as { deps: Record<string, unknown> }).deps;
    const wikiSearchDeps = (deps.search as { deps: Record<string, unknown> }).deps;

    const wikiAnswerDeps = (deps.answer as { deps: Record<string, unknown> }).deps;
    expect(wikiAnswerDeps.answer).toBeDefined();

    const synthesizeAnswerDeps = (wikiAnswerDeps.answer as { deps: Record<string, unknown> }).deps;
    expect(synthesizeAnswerDeps.search).toBe(wikiSearchDeps.search);
    // Same `enricher` instance backing `getPageDeps.pageSynthesizer` — proves
    // `answerSynthesizer: enricher` really is the shared instance, not a
    // second `LlmEnricher` construction.
    expect(synthesizeAnswerDeps.answerSynthesizer).toBe(getPageDeps.pageSynthesizer);
    // `onOutcome` is the closure wired to `search_answer_synthesis_total`
    // (main.ts d.9) — asserting it's a real function is as far as this can
    // go without exporting the OTel counter for inspection; the counter's
    // own label values are covered at the unit level in
    // packages/search/src/app/synthesize-answer.test.ts.
    expect(typeof synthesizeAnswerDeps.onOutcome).toBe("function");
  });

  // Regression-safety net ahead of docs/plans/plan-feihoa-indexing-provider.md
  // Phase 5, which splits DocumentIngestService/BuildRaptorTree/
  // DetectCommunities onto a SECOND `indexingEnricher` instance while
  // queryRewriter/answerSynthesizer/pageSynthesizer/conflictJudge stay on the
  // original shared one. Today, ALL SEVEN consumers share exactly one
  // `LlmEnricher` instance, but no existing test asserted that as a single
  // fact — coverage was two disjoint `.toBe()` pairs (BuildRaptorTree <->
  // DocumentIngestService above; answerSynthesizer <-> pageSynthesizer in the
  // wiki-Answer test above), with DetectCommunities/queryRewriter/
  // conflictJudge never compared against anything. Split into two group
  // invariants deliberately, not one "all seven identical" assertion: the
  // first group (the eventual indexing-only consumers) and the second group
  // (the eventual non-indexing consumers) are each expected to keep passing
  // untouched after Phase 5 lands, since within-group sharing is preserved
  // even though the two groups diverge onto separate `LlmEnricher` instances
  // — exactly the invariant a partial/incomplete migration (e.g. only two of
  // the three indexing consumers rewired) would violate.
  it("shares one LlmEnricher instance across DocumentIngestService/BuildRaptorTree/DetectCommunities (today's baseline — expected to stay a group invariant after these three move to indexing's own instance)", async () => {
    await mainModule.main();

    const [documentIngestDeps] = documentIngestServiceCtorMock.mock.calls[0] as [{ enricher: unknown }];
    const [buildRaptorTreeDeps] = buildRaptorTreeCtorMock.mock.calls[0] as [{ enricher: unknown }];
    const [detectCommunitiesDeps] = detectCommunitiesCtorMock.mock.calls[0] as [{ enricher: unknown }];

    expect(documentIngestDeps.enricher).toBeDefined();
    expect(buildRaptorTreeDeps.enricher).toBe(documentIngestDeps.enricher);
    expect(detectCommunitiesDeps.enricher).toBe(documentIngestDeps.enricher);
  });

  it("shares one LlmEnricher instance across queryRewriter/answerSynthesizer/pageSynthesizer/conflictJudge (must hold both before and after the indexing-only split)", async () => {
    await mainModule.main();

    const [mcpDeps] = createMcpServerMock.mock.calls[0] as [{ search: any }];
    const queryRewriter = ((mcpDeps.search as { deps: Record<string, unknown> }).deps).queryRewriter;

    const [wikiDeps] = createWikiServerMock.mock.calls[0] as [{ getPage: any; answer: any }];
    const pageSynthesizer = (wikiDeps.getPage as { deps: Record<string, unknown> }).deps.pageSynthesizer;
    const wikiAnswerDeps = (wikiDeps.answer as { deps: Record<string, unknown> }).deps;
    const synthesizeAnswerDeps = (wikiAnswerDeps.answer as { deps: Record<string, unknown> }).deps;
    const answerSynthesizer = synthesizeAnswerDeps.answerSynthesizer;

    const [reconciliationSweepDeps] = reconciliationSweepCtorMock.mock.calls[0] as [{ conflictJudge: unknown }];

    expect(queryRewriter).toBeDefined();
    expect(pageSynthesizer).toBe(queryRewriter);
    expect(answerSynthesizer).toBe(queryRewriter);
    expect(reconciliationSweepDeps.conflictJudge).toBe(queryRewriter);
  });

  // docs/plans/plan-feihoa-indexing-provider.md Phase 5; ADR 0008 — the
  // composition-root split itself. `INDEXING_LLM_PROVIDER` is unset here
  // (loadIndexingConfigMock's default `llmProvider: undefined`), so the
  // indexing-scoped trio falls back to the same `llmProviderConfig.provider`
  // ("lm-studio") the general trio uses — but Phase 5's unconditional
  // construction (no identity-comparison short-circuit, deliberately
  // rejected as unnecessary complexity) still produces a SECOND, DISTINCT
  // `LlmEnricher` instance for indexing's three consumers.
  it("gives DocumentIngestService/BuildRaptorTree/DetectCommunities a DISTINCT LlmEnricher instance from queryRewriter/answerSynthesizer/pageSynthesizer/conflictJudge when INDEXING_LLM_PROVIDER is unset", async () => {
    await mainModule.main();

    const [documentIngestDeps] = documentIngestServiceCtorMock.mock.calls[0] as [{ enricher: unknown }];
    const [buildRaptorTreeDeps] = buildRaptorTreeCtorMock.mock.calls[0] as [{ enricher: unknown }];
    const [detectCommunitiesDeps] = detectCommunitiesCtorMock.mock.calls[0] as [{ enricher: unknown }];

    const [mcpDeps] = createMcpServerMock.mock.calls[0] as [{ search: any }];
    const queryRewriter = ((mcpDeps.search as { deps: Record<string, unknown> }).deps).queryRewriter;

    expect(documentIngestDeps.enricher).toBeDefined();
    expect(queryRewriter).toBeDefined();
    expect(documentIngestDeps.enricher).not.toBe(queryRewriter);
    expect(buildRaptorTreeDeps.enricher).not.toBe(queryRewriter);
    expect(detectCommunitiesDeps.enricher).not.toBe(queryRewriter);
  });

  // Same split, but with `INDEXING_LLM_PROVIDER=feihoa` while the general
  // `LLM_PROVIDER` stays `lm-studio` — proves the two trios don't just land
  // on distinct `LlmEnricher` instances, they route through genuinely
  // different `RawChatModel` providers, per ADR 0008's whole point. A fake
  // `FEIHOA_API_KEY` is supplied in the mocked config (not real env) so
  // `selectRawChatModel`'s fail-fast check for a missing key never fires.
  it("routes indexing's enricher through feihoa's RawChatModel while the general enricher stays on lm-studio, when INDEXING_LLM_PROVIDER=feihoa and LLM_PROVIDER=lm-studio", async () => {
    loadLlmProviderConfigMock.mockReturnValueOnce({
      provider: "lm-studio",
      endpoint: undefined,
      lmStudio: { baseUrl: "http://fake-lm-studio:1234/v1", model: "fake-local-model" },
      bedrock: { region: undefined, modelId: "fake-bedrock-model" },
      vertex: { projectId: undefined, location: undefined, modelId: undefined },
      feihoa: {
        apiKey: "fake-feihoa-api-key",
        baseUrl: "https://fake-feihoa.example/v1",
        model: "fake-feihoa-model",
        maxQueueWaitMs: undefined,
        requestTimeoutMs: undefined,
      },
    });
    loadIndexingConfigMock.mockReturnValueOnce({
      chunkSizeTokens: undefined,
      chunker: { targetTokens: undefined, prefixReserveTokens: undefined, overlapTokens: undefined },
      tokenizerModel: undefined,
      raptor: { enabled: false, intervalMs: 1000, tenantIds: [] },
      communityDetection: { enabled: false, intervalMs: 1000, tenantIds: [] },
      resolution: { intervalMs: 1000, containerTimeoutMs: 1000, tenantIndexBuildTimeoutMs: 1000 },
      llmProvider: "feihoa",
    });

    await mainModule.main();

    const [documentIngestDeps] = documentIngestServiceCtorMock.mock.calls[0] as [{ enricher: unknown }];
    const [buildRaptorTreeDeps] = buildRaptorTreeCtorMock.mock.calls[0] as [{ enricher: unknown }];
    const [detectCommunitiesDeps] = detectCommunitiesCtorMock.mock.calls[0] as [{ enricher: unknown }];

    const [mcpDeps] = createMcpServerMock.mock.calls[0] as [{ search: any }];
    const queryRewriter = ((mcpDeps.search as { deps: Record<string, unknown> }).deps).queryRewriter;

    // The instance-split still holds under feihoa, and indexing's three
    // consumers still share exactly one instance among themselves.
    expect(documentIngestDeps.enricher).not.toBe(queryRewriter);
    expect(buildRaptorTreeDeps.enricher).toBe(documentIngestDeps.enricher);
    expect(detectCommunitiesDeps.enricher).toBe(documentIngestDeps.enricher);

    // `LlmEnricher`'s private `chatModel` field and `InstrumentedChatModel`'s
    // public `provider` field are both plain instance properties at runtime
    // (TS `private`/`readonly` erase at compile time) — same bracket-notation
    // access to a "private" field this suite already uses elsewhere (e.g.
    // `deps.search`/`deps.getRef` above) to inspect DI wiring without a
    // dedicated accessor.
    const indexingChatModel = (documentIngestDeps.enricher as { chatModel: { provider: string } }).chatModel;
    const generalChatModel = (queryRewriter as { chatModel: { provider: string } }).chatModel;
    expect(indexingChatModel.provider).toBe("feihoa");
    expect(generalChatModel.provider).toBe("lm-studio");
  });
});

describe("entry-point guard", () => {
  // Matches this file's own resolved absolute path from main.ts's
  // perspective — main.ts's `import.meta.url` resolves to
  // `file:///.../apps/server/src/main.ts` regardless of which module
  // imports it, so this is the value `process.argv[1]` must equal (without
  // the `file://` prefix) for `isEntryPoint` to be true.
  const MAIN_TS_PATH = new URL("../main.ts", import.meta.url).pathname;

  it("does not run main() when argv[1] is undefined (not invoked directly)", async () => {
    vi.resetModules();
    process.argv = [process.argv[0] ?? "node"];

    await import("../main.js");

    expect(initOtelMock).not.toHaveBeenCalled();
    expect(runMigrationsMock).not.toHaveBeenCalled();
  });

  it("does not run main() when argv[1] does not match this module's resolved path", async () => {
    vi.resetModules();
    process.argv = [process.argv[0] ?? "node", "/not/the/right/entry-point.js"];

    await import("../main.js");

    expect(initOtelMock).not.toHaveBeenCalled();
    expect(runMigrationsMock).not.toHaveBeenCalled();
  });

  it("runs main() when argv[1] matches this module's resolved path (executed directly)", async () => {
    vi.resetModules();
    process.argv = [process.argv[0] ?? "node", MAIN_TS_PATH];

    await import("../main.js");

    // main() runs asynchronously after the module body finishes evaluating
    // (the `if` block calls it and attaches `.catch` synchronously, but the
    // body itself awaits `runMigrations`), so poll for the observable
    // effect instead of a fixed sleep (rule-testing rule 6).
    await vi.waitFor(() => {
      expect(runMigrationsMock).toHaveBeenCalled();
    });
    expect(initOtelMock).toHaveBeenCalledTimes(1);
    // pools.default + the migration runner's own dedicated pool.
    expect(PoolMock).toHaveBeenCalledTimes(2);
  });

  it("logs the failure and terminates the process (exit code 1) when main() rejects as the entry point", async () => {
    vi.resetModules();
    process.argv = [process.argv[0] ?? "node", MAIN_TS_PATH];
    const boomError = new Error("fatal boot failure");
    runMigrationsMock.mockRejectedValueOnce(boomError);
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // `process.exit` is mocked to a no-op: letting it run for real would
    // kill the test runner. The assertion below pins that main.ts calls it
    // at all — a pending `process.exitCode` alone would leave already-bound
    // listeners (mcp/wiki `.listen`) holding the event loop open, serving a
    // half-booted process forever.
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    try {
      await import("../main.js");

      await vi.waitFor(() => {
        expect(consoleErrorSpy).toHaveBeenCalled();
      });
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        "fatal: composition root failed to boot",
        boomError,
      );
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      consoleErrorSpy.mockRestore();
      exitSpy.mockRestore();
    }
  });
});
