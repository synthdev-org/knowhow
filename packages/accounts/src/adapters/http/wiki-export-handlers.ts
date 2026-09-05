// The three wiki Confluence-export-config management-plane routes
// (`POST /wiki/confluence-export-config`, `PUT /wiki/confluence-export-config`,
// `POST /wiki/confluence-export-config/disable`) — docs/plans/
// plan-complete-wiki.md Phase 4. Mirrors webhook-handlers.ts's own
// Zod-validated route shape and error-mapping discipline exactly (see that
// file's own header comment for the rationale this one doesn't repeat).
//
// D14 (thin adapter, same discipline as every other handler file in this
// directory): every CASL check already lives in `accounts/app`/
// `accounts/domain` — these handlers only map request-shape -> use-case
// input and typed error -> status code; no route here inspects
// `session.role` itself. No route ever accepts a caller-supplied `tenantId`
// — every session-auth route below gets it exclusively from
// `resolveAuthenticatedSession` (auth-handlers.ts), which reads ONLY the
// session cookie.
//
// The API token is NEVER echoed back on any response — `toConfluenceExportConfigDto`
// returns `hasApiToken: boolean` only, mirroring `toWebhookContainerDto`'s
// `hasSigningSecret` convention exactly (spec-accounts.md Decision log #26).
// `wiki-export-handlers.test.ts`'s own dedicated case asserts this directly
// against the response body, the same way `webhook-handlers.test.ts` already
// does for `hasSigningSecret`.
import type { IncomingMessage, ServerResponse } from "node:http";

import { ConfluenceExportConfigAlreadyExistsError, ConfluenceExportConfigNotFoundError, ExportInProgressError, ValidationError as WikiValidationError } from "@knowhow/wiki";
import type { ConfluenceExportConfig } from "@knowhow/wiki";

import type { CreateWikiConfluenceExportConfig } from "../../app/create-wiki-confluence-export-config.js";
import type { DisableWikiConfluenceExportConfig } from "../../app/disable-wiki-confluence-export-config.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { UpdateWikiConfluenceExportConfig } from "../../app/update-wiki-confluence-export-config.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  createWikiConfluenceExportConfigRequestSchema,
  updateWikiConfluenceExportConfigRequestSchema,
  type ConfluenceExportConfigDto,
  type ErrorResponse,
  type WikiConfluenceExportConfigResponse,
} from "./contract.js";

function toConfluenceExportConfigDto(config: ConfluenceExportConfig, exportIntervalMs: number): ConfluenceExportConfigDto {
  return {
    baseUrl: config.baseUrl,
    spaceKey: config.spaceKey,
    rootPageId: config.rootPageId,
    status: config.status,
    // NEVER the token/ciphertext itself — only whether one is configured
    // (mirrors toWebhookContainerDto's hasSigningSecret convention exactly;
    // see this file's own header comment). Always `true` in practice —
    // `ConfluenceExportConfig.apiTokenCiphertext` is never absent (the
    // underlying column is NOT NULL, `@knowhow/wiki`'s own doc comment) —
    // kept boolean-shaped rather than hardcoded so the DTO shape matches
    // `WebhookContainerDto.hasSigningSecret`'s exactly and stays correct if
    // that invariant is ever relaxed.
    hasApiToken: config.apiTokenCiphertext.length > 0,
    lastExportAt: config.lastExportAt,
    lastExportError: config.lastExportError,
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
    // Not a field of `ConfluenceExportConfig` itself — a global, boot-time
    // value (`WikiExportHandlerDeps.exportIntervalMs` below), passed in by
    // the caller rather than read off `config`. See `ConfluenceExportConfigDto
    // .exportIntervalMs`'s own doc comment in contract.ts for why this closes
    // the admin staleness-badge gap.
    exportIntervalMs,
  };
}

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface WikiExportHandlerDeps {
  createWikiConfluenceExportConfig: Pick<CreateWikiConfluenceExportConfig, "execute">;
  updateWikiConfluenceExportConfig: Pick<UpdateWikiConfluenceExportConfig, "execute">;
  disableWikiConfluenceExportConfig: Pick<DisableWikiConfluenceExportConfig, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
  /** The composition root's real `wikiConfig.confluenceExport.intervalMs`
   * (`apps/server/src/config/wiki.config.ts`) — a plain config value, not a
   * use-case port, same convention `auth-handlers.ts`'s `AuthHandlerDeps`
   * already uses for `sessionTtlMs`/`trustedProxyHops`. Wired into these
   * routes' dispatch entries in `accounts-http-server.ts` and constructed
   * from the real config in `apps/server/src/main.ts`, rather than letting
   * `toConfluenceExportConfigDto` fall back to a guessed default. */
  exportIntervalMs: number;
}

export interface WikiExportRouteContext {
  deps: WikiExportHandlerDeps;
}

// --- shared helpers (mirrors webhook-handlers.ts's own) ---------------------

type BodyParseResult = { raw: unknown } | { failure: { status: number; body: ErrorResponse } };

async function readBodyOrFail(req: IncomingMessage): Promise<BodyParseResult> {
  try {
    const raw = await readBoundedJsonBody(req);
    return { raw };
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { failure: { status: 413, body: { error: "payload_too_large" } } };
    }
    return { failure: { status: 400, body: { error: "invalid_argument" } } };
  }
}

/**
 * See this file's header comment for why `@knowhow/wiki`'s own
 * `ValidationError`/`ConfluenceExportConfigNotFoundError` (a DIFFERENT class
 * from accounts/domain's own `ValidationError` — same "own copy of the same
 * convention" reasoning `connectors/webhook/domain/errors.ts`'s header
 * comment gives) feed the SAME `400 validation_failed`/`404 not_found` rows
 * `mapUseCaseError` in webhook-handlers.ts/member-handlers.ts already
 * produce.
 */
function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof WikiValidationError) {
    return { status: 400, body: { error: "validation_failed", field: error.field } };
  }
  if (error instanceof ConfluenceExportConfigNotFoundError) {
    return { status: 404, body: { error: "not_found" } };
  }
  // `ConfluenceExportConfigStore.insert`'s own documented contract (domain/
  // confluence-export-config.ts) — the tenant_id PRIMARY KEY unique-violation
  // a `create` for a tenant that already has a row hits. Mirrors
  // oidc-handlers.ts's identical OidcConfigAlreadyExistsError -> 409
  // already_exists mapping for the same singleton-per-tenant shape (this
  // file's header comment's own "409-for-a-state-conflict" precedent list) —
  // without this case the error fell through to the generic 503 branch
  // below, misreporting a well-defined state conflict as "server
  // unavailable."
  if (error instanceof ConfluenceExportConfigAlreadyExistsError) {
    return { status: 409, body: { error: "already_exists" } };
  }
  // docs/plans/plan-complete-wiki.md Phase 5: a destination-changing update
  // rejected because the tenant's export lease is currently held —
  // mirrors this file's sibling handlers' own 409-for-a-state-conflict
  // convention (auth-handlers.ts's already_registered/email_in_use,
  // member-handlers.ts's last_admin, oidc-handlers.ts's already_exists).
  if (error instanceof ExportInProgressError) {
    return { status: 409, body: { error: "export_in_progress" } };
  }
  if (error instanceof ForbiddenError) {
    return { status: 403, body: { error: "forbidden" } };
  }
  return { status: 503, body: { error: "unavailable" } };
}

function respondForUseCaseError(res: ServerResponse, route: string, error: unknown): void {
  const mapped = mapUseCaseError(error);
  if (mapped.status === 503) {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed — use case rejected`, error);
  }
  sendJson(res, mapped.status, mapped.body);
}

async function requireSession(req: IncomingMessage, res: ServerResponse, resolveSession: Pick<ResolveSession, "execute">, route: string): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForUseCaseError(res, route, error);
    return undefined;
  }
}

// --- POST /api/accounts/wiki/confluence-export-config -----------------------

export async function handleCreateWikiConfluenceExportConfig(req: IncomingMessage, res: ServerResponse, ctx: WikiExportRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "wiki/confluence-export-config");
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = createWikiConfluenceExportConfigRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const config = await ctx.deps.createWikiConfluenceExportConfig.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      baseUrl: validation.data.baseUrl,
      spaceKey: validation.data.spaceKey,
      rootPageId: validation.data.rootPageId,
      apiToken: validation.data.apiToken,
    });

    const responseBody: WikiConfluenceExportConfigResponse = { confluenceExportConfig: toConfluenceExportConfigDto(config, ctx.deps.exportIntervalMs) };
    sendJson(res, 201, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "wiki/confluence-export-config", error);
  }
}

// --- PUT /api/accounts/wiki/confluence-export-config -------------------------

export async function handleUpdateWikiConfluenceExportConfig(req: IncomingMessage, res: ServerResponse, ctx: WikiExportRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "wiki/confluence-export-config");
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = updateWikiConfluenceExportConfigRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const config = await ctx.deps.updateWikiConfluenceExportConfig.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      baseUrl: validation.data.baseUrl,
      spaceKey: validation.data.spaceKey,
      rootPageId: validation.data.rootPageId,
      apiToken: validation.data.apiToken,
      clearApiToken: validation.data.clearApiToken,
    });

    const responseBody: WikiConfluenceExportConfigResponse = { confluenceExportConfig: toConfluenceExportConfigDto(config, ctx.deps.exportIntervalMs) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "wiki/confluence-export-config", error);
  }
}

// --- POST /api/accounts/wiki/confluence-export-config/disable ---------------

export async function handleDisableWikiConfluenceExportConfig(req: IncomingMessage, res: ServerResponse, ctx: WikiExportRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "wiki/confluence-export-config");
  if (session === undefined) {
    return;
  }

  try {
    await ctx.deps.disableWikiConfluenceExportConfig.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
    });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "wiki/confluence-export-config", error);
  }
}
