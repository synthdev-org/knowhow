// plan-agent-memory.md Phase 4's memory-costing routes: GET/PUT /api/accounts/memory-costing and GET
// /api/accounts/memory-costing/spend. Same thin-adapter shape as enrichment-config-handlers.ts: the CASL checks live in the
// use cases, the tenant comes only from the session, the PUT body is bounded and strict (unknown keys and a tenant id are 400).
import type { IncomingMessage, ServerResponse } from "node:http";

import type { MemoryCostingView } from "@knowhow/indexing";

import type { GetMemoryCosting } from "../../app/get-memory-costing.js";
import type { GetMemoryCostingSpend } from "../../app/get-memory-costing-spend.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { UpdateMemoryCosting } from "../../app/update-memory-costing.js";
import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import { updateMemoryCostingRequestSchema, type ErrorResponse, type MemoryCostingDto, type MemoryCostingResponse, type MemoryCostingSpendResponse } from "./contract.js";

export type MemoryCostingRoute = "get" | "put" | "spend";
export type MemoryCostingOutcome = "ok" | "validation" | "forbidden" | "unauthenticated" | "unavailable";
export type MemoryCostingAction = "read" | "update" | "spend_read";

/** Closed-enum callbacks only (no tenant, no values): the composition root adapts them to counters. */
export interface MemoryCostingHttpMetrics {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  request(route: MemoryCostingRoute, outcome: MemoryCostingOutcome): void;
}

export interface MemoryCostingLogger {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  warn(event: string, fields: Record<string, unknown>): void;
}

function actionOf(route: MemoryCostingRoute): MemoryCostingAction {
  switch (route) {
    case "get":
      return "read";
    case "put":
      return "update";
    case "spend":
      return "spend_read";
  }
}

export interface MemoryCostingHandlerDeps {
  metrics?: MemoryCostingHttpMetrics;
  logger?: MemoryCostingLogger;
  getMemoryCosting: Pick<GetMemoryCosting, "execute">;
  updateMemoryCosting: Pick<UpdateMemoryCosting, "execute">;
  getMemoryCostingSpend: Pick<GetMemoryCostingSpend, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface MemoryCostingRouteContext {
  deps: MemoryCostingHandlerDeps;
}

const toDto = (v: MemoryCostingView): MemoryCostingDto => ({
  observationsEnabled: v.observationsEnabled,
  captureAllowed: v.captureAllowed,
  spendLimitMicroUsd: v.spendLimitMicroUsd,
  period: v.period,
  perRunTokenCap: v.perRunTokenCap,
  modelTier: v.modelTier,
  groupingModelTier: v.groupingModelTier,
  beliefModelTier: v.beliefModelTier,
  clusterSizeCap: v.clusterSizeCap,
  minIntervalMinutes: v.minIntervalMinutes,
  defaultTtlDays: v.defaultTtlDays,
  llmConcurrency: v.llmConcurrency,
  alertPct: v.alertPct,
  reflectEnabled: v.reflectEnabled,
  reflectSpendLimitMicroUsd: v.reflectSpendLimitMicroUsd,
  reflectMemberRatePerMin: v.reflectMemberRatePerMin,
  isDefault: v.isDefault,
  lastRunAt: v.lastRunAt,
  lastStopReason: v.lastStopReason,
  lastRunNotesProcessed: v.lastRunNotesProcessed,
});

function respond(ctx: MemoryCostingRouteContext, route: MemoryCostingRoute, res: ServerResponse, outcome: MemoryCostingOutcome, status: number, body: ErrorResponse | object): void {
  ctx.deps.metrics?.request(route, outcome);
  sendJson(res, status, body);
}

function respondForUseCaseError(res: ServerResponse, error: unknown, ctx: MemoryCostingRouteContext, route: MemoryCostingRoute, who?: { tenantId: string; userId: string }): void {
  if (error instanceof ValidationError) {
    // Field name only, never the rejected value.
    ctx.deps.logger?.warn("accounts.memory_costing_rejected", { route, field: error.field, ...(who && { tenantId: who.tenantId, actingUserId: who.userId }) });
    respond(ctx, route, res, "validation", 400, { error: "validation_failed", field: error.field } satisfies ErrorResponse);
  } else if (error instanceof ForbiddenError) {
    ctx.deps.logger?.warn("accounts.memory_costing_denied", { action: actionOf(route), ...(who && { tenantId: who.tenantId, actingUserId: who.userId }) });
    respond(ctx, route, res, "forbidden", 403, { error: "forbidden" } satisfies ErrorResponse);
  } else {
    // eslint-disable-next-line no-console
    console.error("accounts: memory-costing failed - use case rejected", error);
    respond(ctx, route, res, "unavailable", 503, { error: "unavailable" } satisfies ErrorResponse);
  }
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: MemoryCostingRouteContext, route: MemoryCostingRoute): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      respond(ctx, route, res, "unauthenticated", error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
    } else {
      respondForUseCaseError(res, error, ctx, route);
    }
    return undefined;
  }
}

export async function handleGetMemoryCosting(req: IncomingMessage, res: ServerResponse, ctx: MemoryCostingRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "get");
  if (session === undefined) return;
  try {
    const view = await ctx.deps.getMemoryCosting.execute({ actingRole: session.role, tenantId: session.tenantId });
    respond(ctx, "get", res, "ok", 200, { memoryCosting: toDto(view) } satisfies MemoryCostingResponse);
  } catch (error) {
    respondForUseCaseError(res, error, ctx, "get", session);
  }
}

export async function handleUpdateMemoryCosting(req: IncomingMessage, res: ServerResponse, ctx: MemoryCostingRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "put");
  if (session === undefined) return;
  let raw: unknown;
  try {
    raw = await readBoundedJsonBody(req);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      respond(ctx, "put", res, "validation", 413, { error: "payload_too_large" } satisfies ErrorResponse);
      return;
    }
    respond(ctx, "put", res, "validation", 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  const validation = updateMemoryCostingRequestSchema.safeParse(raw);
  if (!validation.success) {
    ctx.deps.logger?.warn("accounts.memory_costing_rejected", { route: "put", tenantId: session.tenantId, actingUserId: session.userId, field: "body" });
    respond(ctx, "put", res, "validation", 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  try {
    const view = await ctx.deps.updateMemoryCosting.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, patch: validation.data });
    respond(ctx, "put", res, "ok", 200, { memoryCosting: toDto(view) } satisfies MemoryCostingResponse);
  } catch (error) {
    respondForUseCaseError(res, error, ctx, "put", session);
  }
}

export async function handleGetMemoryCostingSpend(req: IncomingMessage, res: ServerResponse, ctx: MemoryCostingRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "spend");
  if (session === undefined) return;
  try {
    const spend = await ctx.deps.getMemoryCostingSpend.execute({ actingRole: session.role, tenantId: session.tenantId });
    respond(ctx, "spend", res, "ok", 200, { spend } satisfies MemoryCostingSpendResponse);
  } catch (error) {
    respondForUseCaseError(res, error, ctx, "spend", session);
  }
}
