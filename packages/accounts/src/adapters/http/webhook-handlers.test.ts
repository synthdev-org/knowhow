// Driven through the real `createAccountsServer` dispatch (fake use cases,
// no TCP socket) — mirrors api-key-handlers.test.ts's own harness and
// rationale: the routing/session/rate-limit wiring under test lives partly
// in accounts-http-server.ts's dispatch and partly in
// webhook-handlers.ts's route functions, so exercising them together
// through one real server is what actually proves the wiring.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import type { Meter } from "@opentelemetry/api";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ValidationError as WebhookValidationError, WebhookContainerNotFoundError } from "@knowhow/connectors-webhook";

import { ForbiddenError } from "../../domain/errors.js";
import { createAccountsServer, MAX_BODY_BYTES, type AccountsServerDeps } from "./accounts-http-server.js";
import { SESSION_COOKIE_NAME } from "./session-cookie.js";
import { WEBHOOK_DELETION_LIMITATION_MESSAGE } from "./webhook-handlers.js";

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

function fakeDeps(overrides: Partial<AccountsServerDeps> = {}): AccountsServerDeps {
  return {
    registerAccount: unexercisedUseCase("registerAccount"),
    login: unexercisedUseCase("login"),
    logout: unexercisedUseCase("logout"),
    resolveSession: unexercisedUseCase("resolveSession"),
    inviteMember: unexercisedUseCase("inviteMember"),
    acceptInvitation: unexercisedUseCase("acceptInvitation"),
    listMembers: unexercisedUseCase("listMembers"),
    changeRole: unexercisedUseCase("changeRole"),
    removeMember: unexercisedUseCase("removeMember"),
    revokeInvitation: unexercisedUseCase("revokeInvitation"),
    requestPasswordReset: unexercisedUseCase("requestPasswordReset"),
    resetPassword: unexercisedUseCase("resetPassword"),
    issueAccountApiKey: unexercisedUseCase("issueAccountApiKey"),
    listAccountApiKeys: unexercisedUseCase("listAccountApiKeys"),
    revokeAccountApiKey: unexercisedUseCase("revokeAccountApiKey"),
    registerAccountOAuthClient: unexercisedUseCase("registerAccountOAuthClient"),
    listAccountOAuthClients: unexercisedUseCase("listAccountOAuthClients"),
    revokeAccountOAuthClient: unexercisedUseCase("revokeAccountOAuthClient"),
    createAccountWebhookContainer: unexercisedUseCase("createAccountWebhookContainer"),
    updateAccountWebhookContainer: unexercisedUseCase("updateAccountWebhookContainer"),
    disableAccountWebhookContainer: unexercisedUseCase("disableAccountWebhookContainer"),
    issueAccountWebhookToken: unexercisedUseCase("issueAccountWebhookToken"),
    listAccountWebhookTokens: unexercisedUseCase("listAccountWebhookTokens"),
    revokeAccountWebhookToken: unexercisedUseCase("revokeAccountWebhookToken"),
    getAccountWebhookContainerHealth: unexercisedUseCase("getAccountWebhookContainerHealth"),
    listConflicts: unexercisedUseCase("listConflicts"),
    dismissConflict: unexercisedUseCase("dismissConflict"),
    revertResolution: unexercisedUseCase("revertResolution"),
    getConnectorHealth: unexercisedUseCase("getConnectorHealth"),
    getConnectorFailingDocuments: unexercisedUseCase("getConnectorFailingDocuments"),
    getWebhookHealth: unexercisedUseCase("getWebhookHealth"),
    getEnrichmentLayerConfig: unexercisedUseCase("getEnrichmentLayerConfig"),
    updateEnrichmentLayerConfig: unexercisedUseCase("updateEnrichmentLayerConfig"),
    getConfluencePageReport: unexercisedUseCase("getConfluencePageReport"),
    retryAccountConnectorSync: unexercisedUseCase("retryAccountConnectorSync"),
    clearAccountConnectorQuarantine: unexercisedUseCase("clearAccountConnectorQuarantine"),
    redeliverAccountParkedEvents: unexercisedUseCase("redeliverAccountParkedEvents"),
    getLlmUsageSummary: unexercisedUseCase("getLlmUsageSummary"),
    getLlmTotalCost: unexercisedUseCase("getLlmTotalCost"),
    listLlmUsageEntries: unexercisedUseCase("listLlmUsageEntries"),
    exportLlmUsageCsv: { execute: async function* () { throw new Error("not exercised by this test: exportLlmUsageCsv"); } },
    publicSignupEnabled: true,
    getInstallStatus: { execute: async () => ({ claimed: false }) },
    sessionTtlMs: 3_600_000,
    trustedProxyHops: 1,
    ...overrides,
  };
}

class FakeResponse extends Writable {
  status: number | undefined;
  headers: Record<string, string> | undefined;
  body = "";
  headersSent = false;

  writeHead(status: number, headers?: Record<string, string>): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.body += chunk.toString();
    callback();
  }
}

interface FakeReqOptions {
  url: string;
  method?: string;
  headers?: Record<string, string | string[]>;
  body?: unknown;
  /** Bypasses `JSON.stringify(body)` to send an already-serialized (and
   * possibly malformed, or oversized) payload verbatim — used to exercise
   * `readBodyOrFail`'s catch branches directly, which a well-formed `body`
   * value can never reach for the malformed-JSON case. */
  rawBody?: string;
  remoteAddress?: string;
}

function fakeReq(opts: FakeReqOptions): IncomingMessage {
  const chunks = opts.rawBody !== undefined ? [Buffer.from(opts.rawBody)] : opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
  const stream = Readable.from(chunks);
  return Object.assign(stream, {
    url: opts.url,
    method: opts.method ?? "GET",
    headers: opts.headers ?? {},
    socket: { remoteAddress: opts.remoteAddress ?? "203.0.113.1" },
  }) as unknown as IncomingMessage;
}

async function dispatch(server: ReturnType<typeof createAccountsServer>["server"], opts: FakeReqOptions): Promise<FakeResponse> {
  const listener = server.listeners("request")[0] as (req: IncomingMessage, res: ServerResponse) => void;
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  listener(fakeReq(opts), res as unknown as ServerResponse);
  await finished;
  return res;
}

function fakeResolvedSession(overrides: { userId?: string; tenantId?: string; role?: "admin" | "member"; sessionId?: string } = {}) {
  return {
    execute: vi.fn().mockResolvedValue({
      ok: true,
      userId: overrides.userId ?? "user-1",
      tenantId: overrides.tenantId ?? "tenant-1",
      role: overrides.role ?? "admin",
      sessionId: overrides.sessionId ?? "session-1",
    }),
  };
}

/** A fake `Meter` recording every `Counter` it creates, keyed by name, so a
 * test can assert on `.add` calls without a real OTel SDK (rule-testing
 * rule 4 — fakes/mocks only at ports; `Meter` is exactly that port here).
 * Mirrors auth-handlers.test.ts's own `fakeMeter`. */
function fakeMeter(): Meter & { counters: Map<string, { add: ReturnType<typeof vi.fn> }> } {
  const counters = new Map<string, { add: ReturnType<typeof vi.fn> }>();
  return {
    createCounter: (name: string) => {
      const counter = { add: vi.fn() };
      counters.set(name, counter);
      return counter;
    },
    counters,
  } as unknown as Meter & { counters: Map<string, { add: ReturnType<typeof vi.fn> }> };
}

const SESSION_COOKIE_HEADER = { cookie: `${SESSION_COOKIE_NAME}=tok` };

const STORED_CONTAINER = {
  id: "container-1",
  name: "Zapier feed",
  fieldMapping: { sourceId: "data.id", content: "data.body" },
  format: "markdown" as const,
  scopes: ["ops"],
  trustTier: 2 as const,
  sensitivity: "internal" as const,
  status: "active" as const,
  signingSecretCiphertext: null,
  signingHeaderName: null,
  signingToleranceSeconds: 300,
  fullSyncEnabled: false,
  lastReconciliationAt: null,
  lastReconciliationDeletedCount: null,
  lastReconciliationError: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const STORED_CONTAINER_WITH_SECRET = {
  ...STORED_CONTAINER,
  signingSecretCiphertext: Buffer.from("fake-nonce-ciphertext-authtag"),
  signingHeaderName: "x-webhook-signature",
};

const RAW_WEBHOOK_TOKEN = "kh_webhook_super-secret-shown-once-token";

// --- POST /api/accounts/webhook-containers ------------------------------------

describe("POST /api/accounts/webhook-containers", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    expect(res.status).toBe(401);
    expect(JSON.parse(res.body)).toEqual({ error: "unauthenticated" });
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("calls CreateAccountWebhookContainer with actingRole/tenantId from the session and the body fields, defaulting omitted trustTier/sensitivity to 3/'internal'", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER) };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "Zapier feed", fieldMapping: { sourceId: "data.id", content: "data.body" }, format: "markdown", scopes: ["ops"] },
    });

    expect(createAccountWebhookContainer.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-7",
      name: "Zapier feed",
      fieldMapping: { sourceId: "data.id", content: "data.body" },
      format: "markdown",
      scopes: ["ops"],
      trustTier: 3,
      sensitivity: "internal",
    });
    expect(res.status).toBe(201);
  });

  it("passes explicit trustTier/sensitivity through unchanged, never overriding a caller-supplied value with the default", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER) };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: {
        name: "Zapier feed",
        fieldMapping: { sourceId: "data.id", content: "data.body" },
        format: "markdown",
        scopes: ["ops"],
        trustTier: 1,
        sensitivity: "restricted",
      },
    });

    expect(createAccountWebhookContainer.execute).toHaveBeenCalledWith(expect.objectContaining({ trustTier: 1, sensitivity: "restricted" }));
  });

  it("includes the deletion-limitation message on the returned container (spec 'Deletion correctness' — surfaced at creation)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER) };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    const parsed = JSON.parse(res.body) as { webhookContainer: { deletionLimitation: string } };
    // Asserts the literal spec wording directly (not via the imported
    // WEBHOOK_DELETION_LIMITATION_MESSAGE constant) — comparing against the
    // same constant the production code exports would trivially pass even
    // if that constant's value were mangled, since both sides of the
    // comparison would change together.
    expect(parsed.webhookContainer.deletionLimitation).toBe(
      'Deletions are detected only when your automation sends an explicit delete-shaped event (eventTypePath resolving to "delete"). Anything removed upstream with no automation wired to notice it stays indexed and searchable indefinitely.',
    );
    expect(parsed.webhookContainer.deletionLimitation).toBe(WEBHOOK_DELETION_LIMITATION_MESSAGE);
  });

  it("maps connectors/webhook's own ValidationError to 400 validation_failed, naming the offending field (spec Acceptance scenario 2)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = {
      execute: vi.fn().mockRejectedValue(new WebhookValidationError("fieldMapping.sourceId", "must be a non-empty dot-path")),
    };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      // Schema-valid shape (the zod schema only checks syntactic presence,
      // not dot-path semantics) — the ValidationError this test asserts on
      // comes from the MOCKED use case, proving the transport's error
      // mapping, not re-testing field-mapping.ts's own validation rules
      // (already covered by that file's own unit suite).
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "validation_failed", field: "fieldMapping.sourceId" });
  });

  it("returns 400 invalid_argument for a request body that fails the zod schema, without ever calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n" }, // missing fieldMapping/format/scopes
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(createAccountWebhookContainer.execute).not.toHaveBeenCalled();
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ role: "member" });
    const createAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "WebhookContainer")) };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
    // A 403 is never the `mapped.status === 503` branch, so it must never
    // log — proves that branch actually gates the console.error call
    // rather than firing on every error (see the dedicated 503 test above).
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("returns the full webhookContainer DTO — fieldMapping and scopes included verbatim, not stripped", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER) };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    expect(JSON.parse(res.body)).toEqual({
      webhookContainer: {
        id: STORED_CONTAINER.id,
        name: STORED_CONTAINER.name,
        fieldMapping: STORED_CONTAINER.fieldMapping,
        format: STORED_CONTAINER.format,
        scopes: STORED_CONTAINER.scopes,
        trustTier: STORED_CONTAINER.trustTier,
        sensitivity: STORED_CONTAINER.sensitivity,
        status: STORED_CONTAINER.status,
        createdAt: STORED_CONTAINER.createdAt,
        updatedAt: STORED_CONTAINER.updatedAt,
        deletionLimitation: WEBHOOK_DELETION_LIMITATION_MESSAGE,
        hasSigningSecret: false,
        fullSyncEnabled: false,
        lastReconciliationAt: null,
        lastReconciliationDeletedCount: null,
        lastReconciliationError: null,
      },
    });
  });

  // plan-webhook-completion.md Phase 2 — the raw secret must never appear in
  // the Create response, only hasSigningSecret: true.
  it("passes signingSecret/signingHeaderName through to the use case and never echoes the secret back — only hasSigningSecret: true", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER_WITH_SECRET) };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);
    const RAW_SECRET = "sixteen-character-secret-value";

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: {
        name: "n",
        fieldMapping: { sourceId: "id", content: "body" },
        format: "markdown",
        scopes: ["ops"],
        signingSecret: RAW_SECRET,
        signingHeaderName: "x-webhook-signature",
      },
    });

    expect(createAccountWebhookContainer.execute).toHaveBeenCalledWith(
      expect.objectContaining({ signingSecret: RAW_SECRET, signingHeaderName: "x-webhook-signature" }),
    );
    expect(res.status).toBe(201);
    const parsed = JSON.parse(res.body) as { webhookContainer: { hasSigningSecret: boolean } };
    expect(parsed.webhookContainer.hasSigningSecret).toBe(true);
    expect(parsed.webhookContainer).not.toHaveProperty("signingSecret");
    expect(res.body).not.toContain(RAW_SECRET);
  });

  // plan-webhook-completion.md Phase 4 — fullSyncEnabled pass-through.
  it("passes fullSyncEnabled through to the use case, and surfaces it plus the reconciliation health fields on the response", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = {
      execute: vi.fn().mockResolvedValue({ ...STORED_CONTAINER_WITH_SECRET, fullSyncEnabled: true }),
    };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: {
        name: "n",
        fieldMapping: { sourceId: "id", content: "body" },
        format: "markdown",
        scopes: ["ops"],
        signingSecret: "sixteen-character-secret-value",
        signingHeaderName: "x-webhook-signature",
        fullSyncEnabled: true,
      },
    });

    expect(createAccountWebhookContainer.execute).toHaveBeenCalledWith(expect.objectContaining({ fullSyncEnabled: true }));
    const parsed = JSON.parse(res.body) as { webhookContainer: { fullSyncEnabled: boolean } };
    expect(parsed.webhookContainer.fullSyncEnabled).toBe(true);
  });

  it("sanitizes lastReconciliationError through sanitizeLastError before returning it — same read-boundary redaction as lastError", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = {
      execute: vi.fn().mockResolvedValue({
        ...STORED_CONTAINER,
        lastReconciliationError: "GET https://indexing.example.com/documents failed: Authorization: Bearer abc123.def456-ghi789",
      }),
    };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    const parsed = JSON.parse(res.body) as { webhookContainer: { lastReconciliationError: string | null } };
    expect(parsed.webhookContainer.lastReconciliationError).not.toContain("abc123.def456-ghi789");
    expect(parsed.webhookContainer.lastReconciliationError).toContain("Authorization: [REDACTED]");
  });

  it("returns 400 invalid_argument for a signingSecret shorter than 16 characters, without ever calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: {
        name: "n",
        fieldMapping: { sourceId: "id", content: "body" },
        format: "markdown",
        scopes: ["ops"],
        signingSecret: "too-short",
        signingHeaderName: "x-webhook-signature",
      },
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(createAccountWebhookContainer.execute).not.toHaveBeenCalled();
  });

  it("returns 413 payload_too_large for a body exceeding MAX_BODY_BYTES, never calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      rawBody: JSON.stringify({ name: "n".repeat(MAX_BODY_BYTES + 1_000) }),
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
    expect(createAccountWebhookContainer.execute).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_argument for malformed JSON in the body, never calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const createAccountWebhookContainer = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      rawBody: "{not valid json",
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(createAccountWebhookContainer.execute).not.toHaveBeenCalled();
  });

  it("returns 503 unavailable and logs the route name when the use case rejects with an untyped error (not 403/400/404)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const boom = new Error("connection terminated");
    const createAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, createAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"] },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });
});

// --- PUT /api/accounts/webhook-containers/{id} --------------------------------

describe("PUT /api/accounts/webhook-containers/{id}", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      body: { name: "renamed", fieldMapping: { sourceId: "id", content: "body" }, format: "plaintext", scopes: ["ops"], trustTier: 2, sensitivity: "public" },
    });

    expect(res.status).toBe(401);
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "renamed", fieldMapping: { sourceId: "id", content: "body" }, format: "plaintext", scopes: ["ops"], trustTier: 2, sensitivity: "public" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("calls UpdateAccountWebhookContainer with the id from the path and actingRole/tenantId from the session", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const updateAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER) };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "renamed", fieldMapping: { sourceId: "id", content: "body" }, format: "plaintext", scopes: ["ops"], trustTier: 2, sensitivity: "public" },
    });

    expect(updateAccountWebhookContainer.execute).toHaveBeenCalledWith({
      actingRole: "admin",
      tenantId: "tenant-7",
      id: "container-1",
      name: "renamed",
      fieldMapping: { sourceId: "id", content: "body" },
      format: "plaintext",
      scopes: ["ops"],
      trustTier: 2,
      sensitivity: "public",
    });
    expect(res.status).toBe(200);
  });

  it("maps WebhookContainerNotFoundError to 404 not_found", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const updateAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(new WebhookContainerNotFoundError("unknown-id")) };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/unknown-id",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "n", fieldMapping: { sourceId: "id", content: "body" }, format: "markdown", scopes: ["ops"], trustTier: 3, sensitivity: "internal" },
    });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  // Regression test: an earlier version of this route reused
  // createWebhookContainerRequestSchema verbatim, which made trustTier/
  // sensitivity OPTIONAL and silently defaulted an omitted value to 3/
  // 'internal' — since WebhookContainerAdmin.update is a full replacement
  // (never a merge/patch), that meant a PUT that simply forgot to resend an
  // existing container's trustTier/sensitivity would silently DOWNGRADE its
  // classification (e.g. 'confidential' -> 'internal') with no error. This
  // proves the fix: both fields are now required on this route, so an
  // incomplete body fails validation instead.
  it("rejects a PUT body that omits trustTier/sensitivity with 400 invalid_argument, never silently defaulting them (regression: update must never merge/patch)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const updateAccountWebhookContainer = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "renamed", fieldMapping: { sourceId: "id", content: "body" }, format: "plaintext", scopes: ["ops"] },
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(updateAccountWebhookContainer.execute).not.toHaveBeenCalled();
  });

  it("returns the full webhookContainer DTO in the response body, not just a bare 200", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const updateAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER) };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "renamed", fieldMapping: { sourceId: "id", content: "body" }, format: "plaintext", scopes: ["ops"], trustTier: 2, sensitivity: "public" },
    });

    expect(JSON.parse(res.body)).toEqual({
      webhookContainer: {
        id: STORED_CONTAINER.id,
        name: STORED_CONTAINER.name,
        fieldMapping: STORED_CONTAINER.fieldMapping,
        format: STORED_CONTAINER.format,
        scopes: STORED_CONTAINER.scopes,
        trustTier: STORED_CONTAINER.trustTier,
        sensitivity: STORED_CONTAINER.sensitivity,
        status: STORED_CONTAINER.status,
        createdAt: STORED_CONTAINER.createdAt,
        updatedAt: STORED_CONTAINER.updatedAt,
        deletionLimitation: WEBHOOK_DELETION_LIMITATION_MESSAGE,
        hasSigningSecret: false,
        fullSyncEnabled: false,
        lastReconciliationAt: null,
        lastReconciliationDeletedCount: null,
        lastReconciliationError: null,
      },
    });
  });

  // plan-webhook-completion.md Phase 2 — the raw secret must never appear in
  // the Update response, only hasSigningSecret: true.
  it("passes signingSecret through to the use case and never echoes it back on update — only hasSigningSecret: true", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const updateAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(STORED_CONTAINER_WITH_SECRET) };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);
    const RAW_SECRET = "sixteen-character-secret-value";

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: {
        name: "renamed",
        fieldMapping: { sourceId: "id", content: "body" },
        format: "plaintext",
        scopes: ["ops"],
        trustTier: 2,
        sensitivity: "public",
        signingSecret: RAW_SECRET,
        signingHeaderName: "x-webhook-signature",
      },
    });

    expect(updateAccountWebhookContainer.execute).toHaveBeenCalledWith(
      expect.objectContaining({ signingSecret: RAW_SECRET, signingHeaderName: "x-webhook-signature" }),
    );
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { webhookContainer: { hasSigningSecret: boolean } };
    expect(parsed.webhookContainer.hasSigningSecret).toBe(true);
    expect(parsed.webhookContainer).not.toHaveProperty("signingSecret");
    expect(res.body).not.toContain(RAW_SECRET);
  });

  // plan-webhook-completion.md Phase 4 — fullSyncEnabled/clearSigningSecret
  // pass-through on update.
  it("passes fullSyncEnabled/clearSigningSecret through to the use case unchanged", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const updateAccountWebhookContainer = { execute: vi.fn().mockResolvedValue({ ...STORED_CONTAINER, fullSyncEnabled: false }) };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: {
        name: "renamed",
        fieldMapping: { sourceId: "id", content: "body" },
        format: "plaintext",
        scopes: ["ops"],
        trustTier: 2,
        sensitivity: "public",
        clearSigningSecret: true,
        fullSyncEnabled: false,
      },
    });

    expect(updateAccountWebhookContainer.execute).toHaveBeenCalledWith(
      expect.objectContaining({ clearSigningSecret: true, fullSyncEnabled: false }),
    );
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const updateAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "WebhookContainer")) };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "renamed", fieldMapping: { sourceId: "id", content: "body" }, format: "plaintext", scopes: ["ops"], trustTier: 2, sensitivity: "public" },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 unavailable and logs the route name when the use case rejects with an untyped error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const boom = new Error("connection terminated");
    const updateAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      body: { name: "renamed", fieldMapping: { sourceId: "id", content: "body" }, format: "plaintext", scopes: ["ops"], trustTier: 2, sensitivity: "public" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("returns 413 payload_too_large for a body exceeding MAX_BODY_BYTES, never calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const updateAccountWebhookContainer = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, updateAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1",
      method: "PUT",
      headers: SESSION_COOKIE_HEADER,
      rawBody: JSON.stringify({ name: "n".repeat(MAX_BODY_BYTES + 1_000) }),
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
    expect(updateAccountWebhookContainer.execute).not.toHaveBeenCalled();
  });
});

// --- POST /api/accounts/webhook-containers/{id}/disable -----------------------

describe("POST /api/accounts/webhook-containers/{id}/disable", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/webhook-containers/container-1/disable", method: "POST" });

    expect(res.status).toBe(401);
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1/disable",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("calls DisableAccountWebhookContainer with the id from the path, returning 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const disableAccountWebhookContainer = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, disableAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1/disable",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(disableAccountWebhookContainer.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7", id: "container-1" });
    expect(res.status).toBe(204);
  });

  it("maps WebhookContainerNotFoundError to 404 not_found", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const disableAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(new WebhookContainerNotFoundError("unknown-id")) };
    const deps = fakeDeps({ resolveSession, disableAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/unknown-id/disable",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const disableAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "WebhookContainer")) };
    const deps = fakeDeps({ resolveSession, disableAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1/disable",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 unavailable and logs the route name when the use case rejects with an untyped error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const boom = new Error("connection terminated");
    const disableAccountWebhookContainer = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, disableAccountWebhookContainer });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-containers/container-1/disable",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });
});

// --- POST /api/accounts/webhook-tokens ----------------------------------------

describe("POST /api/accounts/webhook-tokens", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens", method: "POST", body: { containerId: "container-1" } });

    expect(res.status).toBe(401);
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-tokens failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("returns 413 payload_too_large for a body exceeding MAX_BODY_BYTES, never calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountWebhookToken = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      rawBody: JSON.stringify({ containerId: "c".repeat(MAX_BODY_BYTES + 1_000) }),
    });

    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "payload_too_large" });
    expect(issueAccountWebhookToken.execute).not.toHaveBeenCalled();
  });

  it("calls IssueWebhookToken with actingRole/tenantId from the session and containerId from the body", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountWebhookToken = {
      execute: vi.fn().mockResolvedValue({ id: "token-1", token: RAW_WEBHOOK_TOKEN, tenantId: "tenant-7", containerId: "container-1" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(issueAccountWebhookToken.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7", containerId: "container-1" });
    expect(res.status).toBe(201);
  });

  it("returns the raw token exactly once in the response body, and no console log line contains it", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountWebhookToken = {
      execute: vi.fn().mockResolvedValue({ id: "token-1", token: RAW_WEBHOOK_TOKEN, tenantId: "tenant-7", containerId: "container-1" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(res.status).toBe(201);
    expect(res.body.split(RAW_WEBHOOK_TOKEN).length - 1).toBe(1);

    const allLoggedArgs = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls];
    for (const args of allLoggedArgs) {
      for (const arg of args) {
        expect(JSON.stringify(arg)).not.toContain(RAW_WEBHOOK_TOKEN);
      }
    }
  });

  it("refuses a member with 403 without draining the tenant's issuance bucket", async () => {
    const role = { current: "member" as "admin" | "member" };
    const resolveSession = { execute: vi.fn(async () => ({ ok: true as const, userId: "user-1", tenantId: "tenant-drain", role: role.current, sessionId: "session-1" })) };
    const issueAccountWebhookToken = { execute: vi.fn().mockResolvedValue({ id: "token-x", token: RAW_WEBHOOK_TOKEN, tenantId: "tenant-drain", containerId: "container-1" }) };
    const { server } = createAccountsServer(fakeDeps({ resolveSession, issueAccountWebhookToken, now: () => 0 }));
    const post = () => dispatch(server, { url: "/api/accounts/webhook-tokens", method: "POST", headers: SESSION_COOKIE_HEADER, body: { containerId: "container-1" } });

    for (let i = 0; i < 30; i++) {
      expect((await post()).status).toBe(403);
    }
    expect(issueAccountWebhookToken.execute).not.toHaveBeenCalled();

    role.current = "admin";
    for (let i = 0; i < 20; i++) {
      expect((await post()).status).toBe(201);
    }
    expect((await post()).status).toBe(429);
  });

  it("returns 429 once the per-tenant issuance bucket (WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT, capacity 20) is exhausted", async () => {
    let now = 0;
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-issue", role: "admin" });
    const issueAccountWebhookToken = {
      execute: vi.fn().mockResolvedValue({ id: "token-x", token: RAW_WEBHOOK_TOKEN, tenantId: "tenant-issue", containerId: "container-1" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken, now: () => now });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      const res = await dispatch(server, {
        url: "/api/accounts/webhook-tokens",
        method: "POST",
        headers: SESSION_COOKIE_HEADER,
        body: { containerId: "container-1" },
      });
      expect(res.status).toBe(201);
    }

    const exhausted = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(exhausted.status).toBe(429);
    expect(JSON.parse(exhausted.body)).toEqual({ error: "rate_limited" });
    expect(issueAccountWebhookToken.execute).toHaveBeenCalledTimes(20);
  });

  it("increments the rate-limit-rejections counter and warns with the tenant-scoped key on a 429", async () => {
    let now = 0;
    const consoleWarnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const meter = fakeMeter();
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-issue", role: "admin" });
    const issueAccountWebhookToken = {
      execute: vi.fn().mockResolvedValue({ id: "token-x", token: RAW_WEBHOOK_TOKEN, tenantId: "tenant-issue", containerId: "container-1" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken, now: () => now, meter });
    const { server } = createAccountsServer(deps);

    for (let i = 0; i < 20; i++) {
      await dispatch(server, {
        url: "/api/accounts/webhook-tokens",
        method: "POST",
        headers: SESSION_COOKIE_HEADER,
        body: { containerId: "container-1" },
      });
    }
    const exhausted = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(exhausted.status).toBe(429);
    expect(meter.counters.get("knowhow.accounts.rate_limit.rejections")?.add).toHaveBeenCalledWith(1, { route: "webhook-tokens" });
    expect(consoleWarnSpy).toHaveBeenCalledWith("accounts: rate limited", { route: "webhook-tokens", key: "tenant:tenant-issue" });
  });

  it("returns 400 invalid_argument for a request body that fails the zod schema (missing containerId), without ever calling the use case", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountWebhookToken = { execute: vi.fn() };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: {},
    });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "invalid_argument" });
    expect(issueAccountWebhookToken.execute).not.toHaveBeenCalled();
  });

  it("logs exactly the documented {tokenId, containerId} shape on successful issuance — no extra fields", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const issueAccountWebhookToken = {
      execute: vi.fn().mockResolvedValue({ id: "token-1", token: RAW_WEBHOOK_TOKEN, tenantId: "tenant-7", containerId: "container-1" }),
    };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(res.status).toBe(201);
    expect(infoSpy).toHaveBeenCalledWith("accounts: webhook token issued", { tokenId: "token-1", containerId: "container-1" });
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const issueAccountWebhookToken = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "WebhookToken")) };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 unavailable and logs the route name when the use case rejects with an untyped error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const boom = new Error("connection terminated");
    const issueAccountWebhookToken = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, issueAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, {
      url: "/api/accounts/webhook-tokens",
      method: "POST",
      headers: SESSION_COOKIE_HEADER,
      body: { containerId: "container-1" },
    });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-tokens failed — use case rejected", boom);
    errorSpy.mockRestore();
  });
});

// --- GET /api/accounts/webhook-tokens -----------------------------------------

describe("GET /api/accounts/webhook-tokens", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens" });

    expect(res.status).toBe(401);
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-tokens failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("maps WebhookTokenSummary to WebhookTokenDto with no tenantId field, never the raw token", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const listAccountWebhookTokens = {
      execute: vi.fn().mockResolvedValue([
        { id: "token-1", tenantId: "tenant-7", containerId: "container-1", status: "active", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null },
      ]),
    };
    const deps = fakeDeps({ resolveSession, listAccountWebhookTokens });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens", headers: SESSION_COOKIE_HEADER });

    expect(listAccountWebhookTokens.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7" });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body) as { webhookTokens: Record<string, unknown>[] };
    expect(parsed).toEqual({
      webhookTokens: [{ id: "token-1", containerId: "container-1", status: "active", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null }],
    });
    for (const token of parsed.webhookTokens) {
      expect(token).not.toHaveProperty("tenantId");
      expect(token).not.toHaveProperty("keyHash");
      expect(token).not.toHaveProperty("token");
    }
  });

  it("returns 503 unavailable and logs the route name when the use case rejects with an untyped error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const boom = new Error("connection terminated");
    const listAccountWebhookTokens = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, listAccountWebhookTokens });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-tokens failed — use case rejected", boom);
    errorSpy.mockRestore();
  });
});

// --- DELETE /api/accounts/webhook-tokens/{id} ---------------------------------

describe("DELETE /api/accounts/webhook-tokens/{id}", () => {
  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens/token-42", method: "DELETE" });

    expect(res.status).toBe(401);
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens/token-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-tokens failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("calls RevokeWebhookToken with actingRole/tenantId from the session and tokenId from the path, returning 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountWebhookToken = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens/token-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(revokeAccountWebhookToken.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1", tokenId: "token-42" });
    expect(res.status).toBe(204);
  });

  it("is idempotent: revoking an unknown/already-revoked tokenId still resolves void and returns 204", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountWebhookToken = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const first = await dispatch(server, { url: "/api/accounts/webhook-tokens/never-issued", method: "DELETE", headers: SESSION_COOKIE_HEADER });
    const second = await dispatch(server, { url: "/api/accounts/webhook-tokens/never-issued", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(revokeAccountWebhookToken.execute).toHaveBeenCalledTimes(2);
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const revokeAccountWebhookToken = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "WebhookToken")) };
    const deps = fakeDeps({ resolveSession, revokeAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens/token-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("logs exactly the documented {tokenId} shape on successful revoke — no extra fields", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const revokeAccountWebhookToken = { execute: vi.fn().mockResolvedValue(undefined) };
    const deps = fakeDeps({ resolveSession, revokeAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens/token-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(204);
    expect(infoSpy).toHaveBeenCalledWith("accounts: webhook token revoked", { tokenId: "token-42" });
  });

  it("returns 503 unavailable and logs the route name when the use case rejects with an untyped error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-1", role: "admin" });
    const boom = new Error("connection terminated");
    const revokeAccountWebhookToken = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, revokeAccountWebhookToken });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-tokens/token-42", method: "DELETE", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-tokens failed — use case rejected", boom);
    errorSpy.mockRestore();
  });
});

// --- GET /api/accounts/webhook-containers/{id}/health --------------------------

describe("GET /api/accounts/webhook-containers/{id}/health", () => {
  const HEALTH = {
    lastReceivedAt: "2026-08-05T00:00:00.000Z",
    lastDeliveredAt: "2026-08-05T00:00:05.000Z",
    lastError: null,
    lastErrorAt: null,
    parkedCount: 2,
  };

  it("returns 401 when no session cookie is present", async () => {
    const { server } = createAccountsServer(fakeDeps());

    const res = await dispatch(server, { url: "/api/accounts/webhook-containers/container-1/health" });

    expect(res.status).toBe(401);
  });

  it("returns 503 (not 500, not 401) when ResolveSession itself rejects (Postgres down/slow)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("connection terminated");
    const resolveSession = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-containers/container-1/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });

  it("calls GetAccountWebhookContainerHealth with the id from the path and returns it verbatim", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const getAccountWebhookContainerHealth = { execute: vi.fn().mockResolvedValue(HEALTH) };
    const deps = fakeDeps({ resolveSession, getAccountWebhookContainerHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-containers/container-1/health", headers: SESSION_COOKIE_HEADER });

    expect(getAccountWebhookContainerHealth.execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-7", containerId: "container-1" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ webhookContainerHealth: HEALTH });
  });

  it("returns 404 not_found when the use case resolves null (unknown container)", async () => {
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const getAccountWebhookContainerHealth = { execute: vi.fn().mockResolvedValue(null) };
    const deps = fakeDeps({ resolveSession, getAccountWebhookContainerHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-containers/unknown-id/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  it("maps ForbiddenError to 403 — the adapter adds no role check of its own (D14)", async () => {
    const resolveSession = fakeResolvedSession({ role: "member" });
    const getAccountWebhookContainerHealth = { execute: vi.fn().mockRejectedValue(new ForbiddenError("manage", "WebhookContainer")) };
    const deps = fakeDeps({ resolveSession, getAccountWebhookContainerHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-containers/container-1/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toEqual({ error: "forbidden" });
  });

  it("returns 503 unavailable and logs the route name when the use case rejects with an untyped error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolveSession = fakeResolvedSession({ tenantId: "tenant-7", role: "admin" });
    const boom = new Error("connection terminated");
    const getAccountWebhookContainerHealth = { execute: vi.fn().mockRejectedValue(boom) };
    const deps = fakeDeps({ resolveSession, getAccountWebhookContainerHealth });
    const { server } = createAccountsServer(deps);

    const res = await dispatch(server, { url: "/api/accounts/webhook-containers/container-1/health", headers: SESSION_COOKIE_HEADER });

    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ error: "unavailable" });
    expect(errorSpy).toHaveBeenCalledWith("accounts: webhook-containers failed — use case rejected", boom);
    errorSpy.mockRestore();
  });
});
