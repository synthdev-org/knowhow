// Handler-level tests for the three wiki Confluence-export-config routes
// (docs/plans/plan-complete-wiki.md Phase 4). Driven directly against the
// exported `handle*` functions (fake use cases, fake req/res) rather than
// through the full `createAccountsServer` dispatch — this phase does not
// wire these routes into `accounts-http-server.ts`'s route table (a
// composition-root/dispatch-wiring concern for the phase that actually
// starts running exports); mirrors the SAME fake-req/fake-response harness
// api-key-handlers.test.ts/webhook-handlers.test.ts use, applied one layer
// lower (handler function, not full server) — see this module's `dispatch`
// helper below for the deliberately smaller surface.

import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { ConfluenceExportConfigAlreadyExistsError, ConfluenceExportConfigNotFoundError, ExportInProgressError, ValidationError as WikiValidationError } from "@knowhow/wiki";
import type { ConfluenceExportConfig } from "@knowhow/wiki";

import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError } from "../../domain/errors.js";
import { SESSION_COOKIE_NAME } from "./session-cookie.js";
import {
  handleCreateWikiConfluenceExportConfig,
  handleDisableWikiConfluenceExportConfig,
  handleUpdateWikiConfluenceExportConfig,
  type WikiExportHandlerDeps,
  type WikiExportRouteContext,
} from "./wiki-export-handlers.js";

const SESSION_COOKIE_HEADER = { cookie: `${SESSION_COOKIE_NAME}=tok` };

function unexercisedUseCase(label: string): { execute: () => Promise<never> } {
  return {
    execute: async () => {
      throw new Error(`not exercised by this test: ${label}`);
    },
  };
}

class FakeResponse extends Writable {
  status: number | undefined;
  body = "";

  writeHead(status: number): this {
    this.status = status;
    return this;
  }

  override _write(chunk: Buffer, _encoding: string, callback: () => void): void {
    this.body += chunk.toString();
    callback();
  }
}

interface FakeReqOptions {
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

function fakeReq(opts: FakeReqOptions = {}): IncomingMessage {
  const chunks = opts.rawBody !== undefined ? [Buffer.from(opts.rawBody)] : opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))];
  const stream = Readable.from(chunks);
  return Object.assign(stream, { headers: opts.headers ?? SESSION_COOKIE_HEADER }) as unknown as IncomingMessage;
}

async function dispatch(
  handler: (req: IncomingMessage, res: ServerResponse, ctx: WikiExportRouteContext) => Promise<void>,
  ctx: WikiExportRouteContext,
  opts: FakeReqOptions = {},
): Promise<FakeResponse> {
  const res = new FakeResponse();
  const finished = new Promise<void>((resolve) => res.on("finish", resolve));
  await handler(fakeReq(opts), res as unknown as ServerResponse, ctx);
  await finished;
  return res;
}

function fakeResolvedSession(role: "admin" | "member" = "admin"): Pick<ResolveSession, "execute"> {
  return { execute: vi.fn().mockResolvedValue({ ok: true, userId: "user-1", tenantId: "tenant-1", role, sessionId: "session-1" }) };
}

const STORED_CONFIG: ConfluenceExportConfig = {
  tenantId: "tenant-1",
  baseUrl: "https://example.atlassian.net/wiki",
  spaceKey: "KB",
  rootPageId: "12345",
  apiTokenCiphertext: Buffer.from("nonce-ciphertext-authtag"),
  status: "active",
  lastExportAt: null,
  lastExportError: null,
  createdAt: "2026-08-12T00:00:00.000Z",
  updatedAt: "2026-08-12T00:00:00.000Z",
};

const VALID_CREATE_BODY = { baseUrl: "https://example.atlassian.net/wiki", spaceKey: "KB", rootPageId: "12345", apiToken: "sixteen-char-token" };
const VALID_UPDATE_BODY = { baseUrl: "https://example.atlassian.net/wiki", spaceKey: "KB", rootPageId: "12345" };

// Deliberately NOT the shipped default (`7 * 24 * 60 * 60 * 1000`) — every
// test below that asserts on `exportIntervalMs` in the response DTO would
// pass by coincidence if `toConfluenceExportConfigDto` silently fell back to
// a hardcoded default instead of actually threading this value through.
const FAKE_EXPORT_INTERVAL_MS = 12_345;

function fakeDeps(overrides: Partial<WikiExportHandlerDeps> = {}): WikiExportHandlerDeps {
  return {
    createWikiConfluenceExportConfig: unexercisedUseCase("createWikiConfluenceExportConfig"),
    updateWikiConfluenceExportConfig: unexercisedUseCase("updateWikiConfluenceExportConfig"),
    disableWikiConfluenceExportConfig: unexercisedUseCase("disableWikiConfluenceExportConfig"),
    resolveSession: fakeResolvedSession(),
    exportIntervalMs: FAKE_EXPORT_INTERVAL_MS,
    ...overrides,
  };
}

describe("handleCreateWikiConfluenceExportConfig", () => {
  // docs/plans/plan-complete-wiki.md Phase 4's own named "never echo the
  // token" requirement — the raw apiToken passed to the use case must never
  // appear anywhere in the response body, only `hasApiToken: true`.
  it("passes apiToken through to the use case and NEVER echoes it back on create — only hasApiToken: true", async () => {
    const execute = vi.fn(async () => STORED_CONFIG);
    const deps = fakeDeps({ createWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleCreateWikiConfluenceExportConfig, { deps }, { body: VALID_CREATE_BODY });

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ actingRole: "admin", tenantId: "tenant-1", apiToken: "sixteen-char-token" }),
    );
    expect(res.status).toBe(201);
    expect(res.body).not.toContain("sixteen-char-token");
    const parsed = JSON.parse(res.body) as { confluenceExportConfig: { hasApiToken: boolean } };
    expect(parsed.confluenceExportConfig.hasApiToken).toBe(true);
    expect(parsed.confluenceExportConfig).not.toHaveProperty("apiToken");
    expect(parsed.confluenceExportConfig).not.toHaveProperty("apiTokenCiphertext");
  });

  // Closes the admin staleness-badge gap: the response DTO must carry the
  // composition root's REAL configured interval (`WikiExportHandlerDeps
  // .exportIntervalMs`), not a value `toConfluenceExportConfigDto` invents or
  // defaults on its own.
  it("includes the configured exportIntervalMs on the response DTO", async () => {
    const execute = vi.fn(async () => STORED_CONFIG);
    const deps = fakeDeps({ createWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleCreateWikiConfluenceExportConfig, { deps }, { body: VALID_CREATE_BODY });

    const parsed = JSON.parse(res.body) as { confluenceExportConfig: { exportIntervalMs: number } };
    expect(parsed.confluenceExportConfig.exportIntervalMs).toBe(FAKE_EXPORT_INTERVAL_MS);
  });

  it("returns 400 invalid_argument for an apiToken shorter than the minimum, without ever calling the use case", async () => {
    const execute = vi.fn();
    const deps = fakeDeps({ createWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleCreateWikiConfluenceExportConfig, { deps }, { body: { ...VALID_CREATE_BODY, apiToken: "short" } });

    expect(res.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  it("maps a use-case ValidationError to 400 validation_failed with the offending field", async () => {
    const execute = vi.fn(async () => {
      throw new WikiValidationError("baseUrl", "must be a valid https:// URL");
    });
    const deps = fakeDeps({ createWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleCreateWikiConfluenceExportConfig, { deps }, { body: VALID_CREATE_BODY });

    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toEqual({ error: "validation_failed", field: "baseUrl" });
  });

  it("maps a use-case ForbiddenError to 403", async () => {
    const execute = vi.fn(async () => {
      throw new ForbiddenError("manage", "WikiConfluenceExportConfig");
    });
    const deps = fakeDeps({ createWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleCreateWikiConfluenceExportConfig, { deps }, { body: VALID_CREATE_BODY });

    expect(res.status).toBe(403);
  });

  // `ConfluenceExportConfigStore.insert`'s own documented contract (domain/
  // confluence-export-config.ts) throws this on the `tenant_id` primary-key
  // violation whenever a tenant that already has a row hits `create` again —
  // an unavoidable path today since there is no `GET` route for this
  // singleton-per-tenant config (WikiExportSettingsScreen.tsx's own header
  // comment: the admin UI always starts from `config === null` and can only
  // ever call `create`, never `update`, once a row already exists from an
  // earlier session). Mirrors oidc-handlers.ts's identical
  // OidcConfigAlreadyExistsError -> 409 already_exists mapping for the same
  // singleton-per-tenant shape — this file's own `mapUseCaseError` was
  // missing the equivalent case, so this error fell through to the generic
  // 503 bucket (a false "server unavailable" reading of a well-defined,
  // expected state conflict, plus a spurious console.error).
  it("maps a use-case ConfluenceExportConfigAlreadyExistsError to 409 already_exists", async () => {
    const execute = vi.fn(async () => {
      throw new ConfluenceExportConfigAlreadyExistsError("tenant-1");
    });
    const deps = fakeDeps({ createWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleCreateWikiConfluenceExportConfig, { deps }, { body: VALID_CREATE_BODY });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "already_exists" });
  });
});

describe("handleUpdateWikiConfluenceExportConfig", () => {
  it("passes apiToken/clearApiToken through to the use case and NEVER echoes the token back on update — only hasApiToken: true", async () => {
    const execute = vi.fn(async () => STORED_CONFIG);
    const deps = fakeDeps({ updateWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(
      handleUpdateWikiConfluenceExportConfig,
      { deps },
      { body: { ...VALID_UPDATE_BODY, apiToken: "brand-new-sixteen-char" } },
    );

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ apiToken: "brand-new-sixteen-char" }));
    expect(res.status).toBe(200);
    expect(res.body).not.toContain("brand-new-sixteen-char");
    const parsed = JSON.parse(res.body) as { confluenceExportConfig: { hasApiToken: boolean } };
    expect(parsed.confluenceExportConfig.hasApiToken).toBe(true);
    expect(parsed.confluenceExportConfig).not.toHaveProperty("apiToken");
  });

  it("includes the configured exportIntervalMs on the response DTO", async () => {
    const execute = vi.fn(async () => STORED_CONFIG);
    const deps = fakeDeps({ updateWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleUpdateWikiConfluenceExportConfig, { deps }, { body: VALID_UPDATE_BODY });

    const parsed = JSON.parse(res.body) as { confluenceExportConfig: { exportIntervalMs: number } };
    expect(parsed.confluenceExportConfig.exportIntervalMs).toBe(FAKE_EXPORT_INTERVAL_MS);
  });

  it("passes clearApiToken through unchanged", async () => {
    const execute = vi.fn(async () => ({ ...STORED_CONFIG, status: "disabled" as const }));
    const deps = fakeDeps({ updateWikiConfluenceExportConfig: { execute } });

    await dispatch(handleUpdateWikiConfluenceExportConfig, { deps }, { body: { ...VALID_UPDATE_BODY, clearApiToken: true } });

    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ clearApiToken: true }));
  });

  it("maps a use-case ConfluenceExportConfigNotFoundError to 404 not_found", async () => {
    const execute = vi.fn(async () => {
      throw new ConfluenceExportConfigNotFoundError("tenant-1");
    });
    const deps = fakeDeps({ updateWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleUpdateWikiConfluenceExportConfig, { deps }, { body: VALID_UPDATE_BODY });

    expect(res.status).toBe(404);
    expect(JSON.parse(res.body)).toEqual({ error: "not_found" });
  });

  // docs/plans/plan-complete-wiki.md Phase 5: a destination-changing update
  // rejected because the tenant's export lease is currently held — "a 409
  // -shaped response at the HTTP edge" (that phase's own wording).
  it("maps a use-case ExportInProgressError to 409 export_in_progress", async () => {
    const execute = vi.fn(async () => {
      throw new ExportInProgressError("tenant-1");
    });
    const deps = fakeDeps({ updateWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleUpdateWikiConfluenceExportConfig, { deps }, { body: VALID_UPDATE_BODY });

    expect(res.status).toBe(409);
    expect(JSON.parse(res.body)).toEqual({ error: "export_in_progress" });
  });

  it("returns 400 invalid_argument for a body missing required fields, never calling the use case", async () => {
    const execute = vi.fn();
    const deps = fakeDeps({ updateWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleUpdateWikiConfluenceExportConfig, { deps }, { body: { baseUrl: "https://example.atlassian.net" } });

    expect(res.status).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("handleDisableWikiConfluenceExportConfig", () => {
  it("returns 204 with an empty body on success", async () => {
    const execute = vi.fn(async () => {});
    const deps = fakeDeps({ disableWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleDisableWikiConfluenceExportConfig, { deps });

    expect(execute).toHaveBeenCalledWith({ actingRole: "admin", tenantId: "tenant-1" });
    expect(res.status).toBe(204);
    expect(res.body).toBe("");
  });

  it("maps a use-case ConfluenceExportConfigNotFoundError to 404 not_found", async () => {
    const execute = vi.fn(async () => {
      throw new ConfluenceExportConfigNotFoundError("tenant-1");
    });
    const deps = fakeDeps({ disableWikiConfluenceExportConfig: { execute } });

    const res = await dispatch(handleDisableWikiConfluenceExportConfig, { deps });

    expect(res.status).toBe(404);
  });
});
