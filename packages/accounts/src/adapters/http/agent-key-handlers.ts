// The three agent-key management routes (`POST|GET /api/accounts/agent-keys`,
// `DELETE /api/accounts/agent-keys/{id}`; spec-agent-notes.md D13). Thin
// adapter, same discipline as webhook-handlers.ts: authorization and
// ownership live in the use cases; tenantId and userId come only from the
// session; the raw token is returned once and never logged.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import { AgentKeyLimitReachedError, type AgentKeySummary } from "@knowhow/identity";

import type { DeleteAgentNoteByRef } from "../../app/delete-agent-note-by-ref.js";
import type { IssueAgentKey } from "../../app/issue-agent-key.js";
import type { ListAgentKeys } from "../../app/list-agent-keys.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { RevokeAgentKey } from "../../app/revoke-agent-key.js";
import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  agentNoteRefParamsSchema,
  issueAgentKeyRequestSchema,
  type AgentKeyDto,
  type ErrorResponse,
  type IssueAgentKeyResponse,
  type ListAgentKeysResponse,
} from "./contract.js";

export interface AgentKeyHandlerDeps {
  issueAgentKey: Pick<IssueAgentKey, "execute">;
  listAgentKeys: Pick<ListAgentKeys, "execute">;
  revokeAgentKey: Pick<RevokeAgentKey, "execute">;
  /** D6 admin delete-by-ref; absent (route 404s) unless agent notes are enabled. */
  deleteAgentNote?: Pick<DeleteAgentNoteByRef, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface AgentKeyRouteContext {
  deps: AgentKeyHandlerDeps;
  rateLimiters: { agentKeyIssueTenant: RateLimiter };
  metrics: { rateLimitRejections?: Counter };
}

function toDto(summary: AgentKeySummary): AgentKeyDto {
  return {
    id: summary.id,
    userId: summary.userId,
    displayName: summary.displayName,
    status: summary.status,
    createdAt: summary.createdAt,
    expiresAt: summary.expiresAt,
    lastUsedAt: summary.lastUsedAt,
    memoryWrite: summary.memoryWrite,
  };
}

function respondForUseCaseError(res: ServerResponse, route: string, error: unknown): void {
  if (error instanceof ValidationError) {
    sendJson(res, 400, { error: "validation_failed", field: error.field } satisfies ErrorResponse);
  } else if (error instanceof ForbiddenError) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
  } else if (error instanceof AgentKeyLimitReachedError) {
    sendJson(res, 409, { error: "agent_key_limit_reached" } satisfies ErrorResponse);
  } else {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed — use case rejected`, error);
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
  }
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: AgentKeyRouteContext): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForUseCaseError(res, "agent-keys", error);
    return undefined;
  }
}

export async function handleIssueAgentKey(req: IncomingMessage, res: ServerResponse, ctx: AgentKeyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }

  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.agentKeyIssueTenant.tryConsume(tenantKey)) {
    ctx.metrics.rateLimitRejections?.add(1, { route: "agent-keys" });
    // eslint-disable-next-line no-console
    console.warn("accounts: rate limited", { route: "agent-keys", key: tenantKey });
    sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
    return;
  }

  let raw: unknown;
  try {
    raw = await readBoundedJsonBody(req);
  } catch (error) {
    sendJson(res, error instanceof PayloadTooLargeError ? 413 : 400, { error: error instanceof PayloadTooLargeError ? "payload_too_large" : "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  const validation = issueAgentKeyRequestSchema.safeParse(raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const issued = await ctx.deps.issueAgentKey.execute({
      actingRole: session.role,
      actingUserId: session.userId,
      tenantId: session.tenantId,
      displayName: validation.data.displayName,
      memoryWrite: validation.data.memoryWrite,
    });
    const body: IssueAgentKeyResponse = { id: issued.id, token: issued.token, displayName: issued.displayName, expiresAt: issued.expiresAt, memoryWrite: issued.memoryWrite };
    sendJson(res, 201, body);
  } catch (error) {
    respondForUseCaseError(res, "agent-keys", error);
  }
}

export async function handleListAgentKeys(req: IncomingMessage, res: ServerResponse, ctx: AgentKeyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }
  try {
    const summaries = await ctx.deps.listAgentKeys.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId });
    sendJson(res, 200, { agentKeys: summaries.map(toDto) } satisfies ListAgentKeysResponse);
  } catch (error) {
    respondForUseCaseError(res, "agent-keys", error);
  }
}

export async function handleRevokeAgentKey(req: IncomingMessage, res: ServerResponse, ctx: AgentKeyRouteContext, keyId: string): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }
  try {
    await ctx.deps.revokeAgentKey.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, keyId });
    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "agent-keys", error);
  }
}

/** Never reads the request body; the note ref comes from the path only, the tenant from the session. */
export async function handleDeleteAgentNote(req: IncomingMessage, res: ServerResponse, ctx: AgentKeyRouteContext, authorUuid: string, key: string): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }
  const deleteAgentNote = ctx.deps.deleteAgentNote;
  if (deleteAgentNote === undefined) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
    return;
  }
  const params = agentNoteRefParamsSchema.safeParse({ authorUuid, key });
  if (!params.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  try {
    await deleteAgentNote.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, ...params.data });
    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "agent-notes", error);
  }
}
