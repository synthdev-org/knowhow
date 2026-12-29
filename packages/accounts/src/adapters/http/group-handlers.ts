// plan-memory-groups.md G1/D8: `/api/accounts/groups*` routes. Thin adapter (same shape as memory-costing-handlers.ts): the CASL
// checks live in the use cases, the tenant and acting user come only from the session, bodies are bounded and strict. A
// non-uuid path id answers like an absent group (404), never a 5xx and never an existence oracle.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { AddGroupMember, CreateGroup, DeleteGroup, ListGroupMembers, ListGroups, RemoveGroupMember, RenameGroup } from "../../app/groups.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError, GroupConflictError, GroupNotFoundError, ValidationError } from "../../domain/errors.js";
import type { Group, GroupSummary } from "../../domain/group.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import { addGroupMemberRequestSchema, createGroupRequestSchema, renameGroupRequestSchema, type ErrorResponse, type GroupDto, type GroupResponse, type ListGroupMembersResponse, type ListGroupsResponse } from "./contract.js";

export type GroupRoute = "list" | "mine" | "create" | "rename" | "delete" | "members" | "member_add" | "member_remove";
export type GroupOutcome = "ok" | "validation" | "forbidden" | "not_found" | "conflict" | "unauthenticated" | "unavailable";

/** Closed-enum callback only (no tenant, group or member): the composition root adapts it to a counter. */
export interface GroupHttpMetrics {
  // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info); repo typecheck is authoritative
  request(route: GroupRoute, outcome: GroupOutcome): void;
}

export interface GroupHandlerDeps {
  metrics?: GroupHttpMetrics;
  listGroups: Pick<ListGroups, "execute">;
  createGroup: Pick<CreateGroup, "execute">;
  renameGroup: Pick<RenameGroup, "execute">;
  deleteGroup: Pick<DeleteGroup, "execute">;
  listGroupMembers: Pick<ListGroupMembers, "execute">;
  addGroupMember: Pick<AddGroupMember, "execute">;
  removeGroupMember: Pick<RemoveGroupMember, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface GroupRouteContext {
  deps: GroupHandlerDeps;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toDto = (g: Group | GroupSummary): GroupDto => ({
  id: g.id,
  name: g.name,
  source: g.source,
  memberCount: "memberCount" in g ? g.memberCount : 0,
  createdAt: g.createdAt,
  updatedAt: g.updatedAt,
});

function respond(ctx: GroupRouteContext, route: GroupRoute, res: ServerResponse, outcome: GroupOutcome, status: number, body: ErrorResponse | object): void {
  ctx.deps.metrics?.request(route, outcome);
  sendJson(res, status, body);
}

function fail(ctx: GroupRouteContext, route: GroupRoute, res: ServerResponse, error: unknown): void {
  if (error instanceof ValidationError) respond(ctx, route, res, "validation", 400, { error: "validation_failed", field: error.field } satisfies ErrorResponse);
  else if (error instanceof ForbiddenError) respond(ctx, route, res, "forbidden", 403, { error: "forbidden" } satisfies ErrorResponse);
  else if (error instanceof GroupNotFoundError) respond(ctx, route, res, "not_found", 404, { error: "not_found" } satisfies ErrorResponse);
  else if (error instanceof GroupConflictError) respond(ctx, route, res, "conflict", 409, { error: error.reason } satisfies ErrorResponse);
  else {
    // eslint-disable-next-line no-console
    console.error("accounts: groups failed - use case rejected", error);
    respond(ctx, route, res, "unavailable", 503, { error: "unavailable" } satisfies ErrorResponse);
  }
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, route: GroupRoute): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) respond(ctx, route, res, "unauthenticated", error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
    else fail(ctx, route, res, error);
    return undefined;
  }
}

async function readBody(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, route: GroupRoute): Promise<unknown> {
  try {
    return await readBoundedJsonBody(req);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) respond(ctx, route, res, "validation", 413, { error: "payload_too_large" } satisfies ErrorResponse);
    else respond(ctx, route, res, "validation", 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return undefined;
  }
}

const absent = (ctx: GroupRouteContext, route: GroupRoute, res: ServerResponse): void => {
  respond(ctx, route, res, "not_found", 404, { error: "not_found" } satisfies ErrorResponse);
};

export async function handleListGroups(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, mineOnly: boolean): Promise<void> {
  const route: GroupRoute = mineOnly ? "mine" : "list";
  const session = await requireSession(req, res, ctx, route);
  if (session === undefined) return;
  try {
    const groups = await ctx.deps.listGroups.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, mineOnly });
    respond(ctx, route, res, "ok", 200, { groups: groups.map(toDto) } satisfies ListGroupsResponse);
  } catch (error) {
    fail(ctx, route, res, error);
  }
}

export async function handleCreateGroup(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "create");
  if (session === undefined) return;
  const raw = await readBody(req, res, ctx, "create");
  if (raw === undefined) return;
  const parsed = createGroupRequestSchema.safeParse(raw);
  if (!parsed.success) {
    respond(ctx, "create", res, "validation", 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  try {
    const group = await ctx.deps.createGroup.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, name: parsed.data.name });
    respond(ctx, "create", res, "ok", 201, { group: toDto(group) } satisfies GroupResponse);
  } catch (error) {
    fail(ctx, "create", res, error);
  }
}

export async function handleRenameGroup(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, groupId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "rename");
  if (session === undefined) return;
  const raw = await readBody(req, res, ctx, "rename");
  if (raw === undefined) return;
  const parsed = renameGroupRequestSchema.safeParse(raw);
  if (!parsed.success) {
    respond(ctx, "rename", res, "validation", 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  if (!UUID.test(groupId)) {
    absent(ctx, "rename", res);
    return;
  }
  try {
    const group = await ctx.deps.renameGroup.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, groupId, name: parsed.data.name });
    respond(ctx, "rename", res, "ok", 200, { group: toDto(group) } satisfies GroupResponse);
  } catch (error) {
    fail(ctx, "rename", res, error);
  }
}

export async function handleDeleteGroup(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, groupId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "delete");
  if (session === undefined) return;
  if (!UUID.test(groupId)) {
    absent(ctx, "delete", res);
    return;
  }
  try {
    await ctx.deps.deleteGroup.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, groupId });
    ctx.deps.metrics?.request("delete", "ok");
    res.writeHead(204);
    res.end();
  } catch (error) {
    fail(ctx, "delete", res, error);
  }
}

export async function handleListGroupMembers(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, groupId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "members");
  if (session === undefined) return;
  if (!UUID.test(groupId)) {
    absent(ctx, "members", res);
    return;
  }
  try {
    const members = await ctx.deps.listGroupMembers.execute({ actingRole: session.role, tenantId: session.tenantId, groupId });
    respond(ctx, "members", res, "ok", 200, { members: members.map((m) => ({ userId: m.userId, email: m.email, source: m.source, addedAt: m.addedAt })) } satisfies ListGroupMembersResponse);
  } catch (error) {
    fail(ctx, "members", res, error);
  }
}

export async function handleAddGroupMember(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, groupId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "member_add");
  if (session === undefined) return;
  const raw = await readBody(req, res, ctx, "member_add");
  if (raw === undefined) return;
  const parsed = addGroupMemberRequestSchema.safeParse(raw);
  if (!parsed.success) {
    respond(ctx, "member_add", res, "validation", 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  if (!UUID.test(groupId)) {
    absent(ctx, "member_add", res);
    return;
  }
  try {
    const outcome = await ctx.deps.addGroupMember.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, groupId, userId: parsed.data.userId });
    respond(ctx, "member_add", res, "ok", outcome === "added" ? 201 : 200, { outcome });
  } catch (error) {
    fail(ctx, "member_add", res, error);
  }
}

export async function handleRemoveGroupMember(req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, groupId: string, userId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "member_remove");
  if (session === undefined) return;
  if (!UUID.test(groupId) || !UUID.test(userId)) {
    absent(ctx, "member_remove", res);
    return;
  }
  try {
    await ctx.deps.removeGroupMember.execute({ actingRole: session.role, actingUserId: session.userId, tenantId: session.tenantId, groupId, userId });
    ctx.deps.metrics?.request("member_remove", "ok");
    res.writeHead(204);
    res.end();
  } catch (error) {
    fail(ctx, "member_remove", res, error);
  }
}
