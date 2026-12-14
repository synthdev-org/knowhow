// docs/plans/plan-container-indexing-policy.md Phase 4's management-plane routes:
// `GET/PUT/DELETE /api/accounts/indexing-policies` and `GET/PUT
// /api/accounts/indexing-default`. Thin adapters (same conventions as
// enrichment-config-handlers.ts): CASL, validation and audit logging live in the
// accounts/app use cases; tenantId/userId/role come only from the session cookie.
import type { IncomingMessage, ServerResponse } from "node:http";

import type {
  DeleteContainerIndexingPolicy,
  GetIndexingPolicies,
  GetTenantIndexingDefault,
  SetContainerIndexingPolicy,
  SetTenantIndexingDefault,
} from "../../app/indexing-policy.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  deleteIndexingPolicyRequestSchema,
  setIndexingDefaultRequestSchema,
  setIndexingPolicyRequestSchema,
  type DeleteIndexingPolicyResponse,
  type ErrorResponse,
  type IndexingDefaultResponse,
  type IndexingPoliciesResponse,
  type SetIndexingPolicyResponse,
} from "./contract.js";

export interface IndexingPolicyHandlerDeps {
  getIndexingPolicies: Pick<GetIndexingPolicies, "execute">;
  setContainerIndexingPolicy: Pick<SetContainerIndexingPolicy, "execute">;
  deleteContainerIndexingPolicy: Pick<DeleteContainerIndexingPolicy, "execute">;
  getTenantIndexingDefault: Pick<GetTenantIndexingDefault, "execute">;
  setTenantIndexingDefault: Pick<SetTenantIndexingDefault, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface IndexingPolicyRouteContext {
  deps: IndexingPolicyHandlerDeps;
}

function respondForUseCaseError(res: ServerResponse, route: string, error: unknown): void {
  if (error instanceof ValidationError) {
    sendJson(res, 400, { error: "validation_failed", field: error.field } satisfies ErrorResponse);
  } else if (error instanceof ForbiddenError) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
  } else {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed — use case rejected`, error);
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
  }
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: IndexingPolicyRouteContext, route: string): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForUseCaseError(res, route, error);
    return undefined;
  }
}

/** Reads + validates a JSON body; sends the 4xx itself and returns undefined on failure. */
async function readBody<T>(req: IncomingMessage, res: ServerResponse, parse: (raw: unknown) => { success: true; data: T } | { success: false }): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await readBoundedJsonBody(req);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: "payload_too_large" } satisfies ErrorResponse);
    } else {
      sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    }
    return undefined;
  }
  const parsed = parse(raw);
  if (!parsed.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return undefined;
  }
  return parsed.data;
}

export async function handleGetIndexingPolicies(req: IncomingMessage, res: ServerResponse, ctx: IndexingPolicyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "indexing-policies");
  if (session === undefined) return;
  try {
    const result = await ctx.deps.getIndexingPolicies.execute({ actingRole: session.role, tenantId: session.tenantId });
    sendJson(res, 200, result satisfies IndexingPoliciesResponse);
  } catch (error) {
    respondForUseCaseError(res, "indexing-policies", error);
  }
}

export async function handleSetIndexingPolicy(req: IncomingMessage, res: ServerResponse, ctx: IndexingPolicyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "indexing-policies");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => setIndexingPolicyRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const result = await ctx.deps.setContainerIndexingPolicy.execute({
      actingRole: session.role,
      actingUserId: session.userId,
      tenantId: session.tenantId,
      source: body.source,
      containerKey: body.containerKey,
      llmEnrichment: body.llmEnrichment,
      layer2Enabled: body.layer2Enabled,
      layer4Enabled: body.layer4Enabled,
    });
    sendJson(res, 200, result satisfies SetIndexingPolicyResponse);
  } catch (error) {
    respondForUseCaseError(res, "indexing-policies", error);
  }
}

export async function handleDeleteIndexingPolicy(req: IncomingMessage, res: ServerResponse, ctx: IndexingPolicyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "indexing-policies");
  if (session === undefined) return;
  const params = new URL(req.url ?? "/", "https://internal").searchParams;
  const validation = deleteIndexingPolicyRequestSchema.safeParse({ source: params.get("source"), containerKey: params.get("containerKey") });
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  try {
    const result = await ctx.deps.deleteContainerIndexingPolicy.execute({
      actingRole: session.role,
      actingUserId: session.userId,
      tenantId: session.tenantId,
      ...validation.data,
    });
    sendJson(res, 200, result satisfies DeleteIndexingPolicyResponse);
  } catch (error) {
    respondForUseCaseError(res, "indexing-policies", error);
  }
}

export async function handleGetIndexingDefault(req: IncomingMessage, res: ServerResponse, ctx: IndexingPolicyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "indexing-default");
  if (session === undefined) return;
  try {
    const result = await ctx.deps.getTenantIndexingDefault.execute({ actingRole: session.role, tenantId: session.tenantId });
    sendJson(res, 200, result satisfies IndexingDefaultResponse);
  } catch (error) {
    respondForUseCaseError(res, "indexing-default", error);
  }
}

export async function handleSetIndexingDefault(req: IncomingMessage, res: ServerResponse, ctx: IndexingPolicyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "indexing-default");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => setIndexingDefaultRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const result = await ctx.deps.setTenantIndexingDefault.execute({
      actingRole: session.role,
      actingUserId: session.userId,
      tenantId: session.tenantId,
      llmEnrichmentDefault: body.llmEnrichmentDefault,
    });
    sendJson(res, 200, result satisfies IndexingDefaultResponse);
  } catch (error) {
    respondForUseCaseError(res, "indexing-default", error);
  }
}
