// docs/plans/plan-improve-code-indexing.md Phase 3's two enrichment-layer-
// config management-plane routes (`GET /api/accounts/enrichment-config`,
// `PUT /api/accounts/enrichment-config`) — mirrors wiki-export-handlers.ts's
// handler-shape conventions exactly (D14, thin adapter): the CASL check
// already lives in GetEnrichmentLayerConfig/UpdateEnrichmentLayerConfig
// (accounts/app/accounts/domain) — these handlers only map request-shape ->
// use-case input and typed error -> status code; no route here inspects
// `session.role` itself. No route ever accepts a caller-supplied `tenantId`
// — every route below gets it exclusively from `resolveAuthenticatedSession`
// (auth-handlers.ts), which reads ONLY the session cookie.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { EnrichmentLayerConfigView } from "@knowhow/indexing";

import type { GetEnrichmentLayerConfig } from "../../app/get-enrichment-layer-config.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { UpdateEnrichmentLayerConfig } from "../../app/update-enrichment-layer-config.js";
import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  getEnrichmentLayerConfigRequestSchema,
  updateEnrichmentLayerConfigRequestSchema,
  type EnrichmentLayerConfigDto,
  type EnrichmentLayerConfigResponse,
  type ErrorResponse,
} from "./contract.js";

function toEnrichmentLayerConfigDto(view: EnrichmentLayerConfigView): EnrichmentLayerConfigDto {
  return {
    source: view.source,
    layer2Enabled: view.layer2Enabled,
    layer4Enabled: view.layer4Enabled,
    layer2IsDefault: view.layer2IsDefault,
    layer4IsDefault: view.layer4IsDefault,
  };
}

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface EnrichmentConfigHandlerDeps {
  getEnrichmentLayerConfig: Pick<GetEnrichmentLayerConfig, "execute">;
  updateEnrichmentLayerConfig: Pick<UpdateEnrichmentLayerConfig, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

/** No rate limiter/metrics of its own — same "no bucket needed" treatment as
 * connectorHealthRouteContext/confluencePageRouteContext in
 * accounts-http-server.ts. */
export interface EnrichmentConfigRouteContext {
  deps: EnrichmentConfigHandlerDeps;
}

function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ValidationError) {
    return { status: 400, body: { error: "validation_failed", field: error.field } };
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

// --- GET /api/accounts/enrichment-config ------------------------------------

export async function handleGetEnrichmentLayerConfig(req: IncomingMessage, res: ServerResponse, ctx: EnrichmentConfigRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "enrichment-config");
  if (session === undefined) {
    return;
  }

  const url = new URL(req.url ?? "/", "https://internal");
  const validation = getEnrichmentLayerConfigRequestSchema.safeParse({ source: url.searchParams.get("source") });
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument", field: "source" } satisfies ErrorResponse);
    return;
  }

  try {
    const view = await ctx.deps.getEnrichmentLayerConfig.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      source: validation.data.source,
    });
    const responseBody: EnrichmentLayerConfigResponse = { enrichmentLayerConfig: toEnrichmentLayerConfigDto(view) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "enrichment-config", error);
  }
}

// --- PUT /api/accounts/enrichment-config ------------------------------------

export async function handleUpdateEnrichmentLayerConfig(req: IncomingMessage, res: ServerResponse, ctx: EnrichmentConfigRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "enrichment-config");
  if (session === undefined) {
    return;
  }

  let raw: unknown;
  try {
    raw = await readBoundedJsonBody(req);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: "payload_too_large" } satisfies ErrorResponse);
      return;
    }
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  const validation = updateEnrichmentLayerConfigRequestSchema.safeParse(raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const view = await ctx.deps.updateEnrichmentLayerConfig.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      source: validation.data.source,
      layer2Enabled: validation.data.layer2Enabled,
      layer4Enabled: validation.data.layer4Enabled,
    });
    const responseBody: EnrichmentLayerConfigResponse = { enrichmentLayerConfig: toEnrichmentLayerConfigDto(view) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "enrichment-config", error);
  }
}
