// docs/plans/plan-first-run.md Phase 3: the invite-link routes
// (`GET`/`POST`/`DELETE /api/accounts/invite-link`, admin session) and the two
// public join routes (`POST /join/preview`, `POST /join`). Thin adapter (D14):
// CASL, the refusal order and the fixed `member` role live in `accounts/app`
// and the repository; this file maps request shape to use-case input and
// outcome to status. Shares member-handlers.ts's context and helpers.
//
// The token travels in the request body of the join routes (never a URL), and
// no log line carries it.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { GetInviteLinkStatus, CreateInviteLink, RevokeInviteLink } from "../../app/manage-invite-link.js";
import type { JoinViaInviteLink, PreviewInviteLink } from "../../app/join-via-invite-link.js";
import { sendJson } from "./accounts-http-server.js";
import { emitExplicitAuditEvent } from "./audit-capture.js";
import { clientIpFrom } from "./client-ip.js";
import {
  createInviteLinkRequestSchema,
  joinPreviewRequestSchema,
  joinRequestSchema,
  type CreateInviteLinkResponse,
  type ErrorResponse,
  type InviteLinkStatusResponse,
  type JoinPreviewResponse,
  type JoinResponse,
  type JoinSignInRequiredResponse,
} from "./contract.js";
import { EmailAlreadyInUseError, ValidationError } from "../../domain/errors.js";
import { defineAbilityFor } from "../../domain/authorization.js";
import { csrfTokenMatches, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from "./csrf.js";
import { readBodyOrFail, rejectRateLimited, requireSession, respondForUseCaseError, type MemberRouteContext } from "./member-handlers.js";
import { parseCookieValue, serializeSessionCookie } from "./session-cookie.js";

export interface InviteLinkUseCases {
  getInviteLinkStatus: Pick<GetInviteLinkStatus, "execute">;
  createInviteLink: Pick<CreateInviteLink, "execute">;
  revokeInviteLink: Pick<RevokeInviteLink, "execute">;
  previewInviteLink: Pick<PreviewInviteLink, "execute">;
  joinViaInviteLink: Pick<JoinViaInviteLink, "execute">;
}

const NOT_FOUND = { error: "not_found" } satisfies ErrorResponse;

function csrfOk(req: IncomingMessage): boolean {
  const header = req.headers[CSRF_HEADER_NAME];
  return csrfTokenMatches(parseCookieValue(req.headers.cookie, CSRF_COOKIE_NAME), Array.isArray(header) ? header[0] : header);
}

// --- GET /api/accounts/invite-link --------------------------------------------

export async function handleGetInviteLink(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, useCases: InviteLinkUseCases): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "invite-link");
  if (session === undefined) {
    return;
  }
  try {
    const status: InviteLinkStatusResponse = await useCases.getInviteLinkStatus.execute({ actingRole: session.role, tenantId: session.tenantId });
    sendJson(res, 200, status);
  } catch (error) {
    respondForUseCaseError(res, "invite-link", error);
  }
}

// --- POST /api/accounts/invite-link -------------------------------------------

export async function handleCreateInviteLink(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, useCases: InviteLinkUseCases): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "invite-link");
  if (session === undefined) {
    return;
  }
  // Before the per-tenant bucket: a refused member must not drain the admin's tokens.
  if (!defineAbilityFor(session.role).can("invite", "Member")) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return;
  }
  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.inviteTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, "invite-link", tenantKey);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }
  const validation = createInviteLinkRequestSchema.safeParse(parsed.raw ?? {});
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const result: CreateInviteLinkResponse = await useCases.createInviteLink.execute({
      actingUserId: session.userId,
      actingRole: session.role,
      tenantId: session.tenantId,
      allowedEmailDomain: validation.data.allowedEmailDomain,
    });
    // eslint-disable-next-line no-console
    console.info("accounts: invite link created or replaced", {
      userId: session.userId,
      tenantId: session.tenantId,
      ip: clientIpFrom(req, ctx.deps.trustedProxyHops),
    });
    sendJson(res, 201, result);
  } catch (error) {
    respondForUseCaseError(res, "invite-link", error);
  }
}

// --- DELETE /api/accounts/invite-link -----------------------------------------

export async function handleRevokeInviteLink(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, useCases: InviteLinkUseCases): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "invite-link");
  if (session === undefined) {
    return;
  }
  try {
    await useCases.revokeInviteLink.execute({ actingRole: session.role, tenantId: session.tenantId });
    // eslint-disable-next-line no-console
    console.info("accounts: invite link revoked", {
      userId: session.userId,
      tenantId: session.tenantId,
      ip: clientIpFrom(req, ctx.deps.trustedProxyHops),
    });
    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "invite-link", error);
  }
}

// --- public join routes -------------------------------------------------------

/** The shared front of both public routes: CSRF, then the join IP bucket. */
function admitJoinRequest(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, route: string): string | undefined {
  if (!csrfOk(req)) {
    sendJson(res, 403, { error: "csrf" } satisfies ErrorResponse);
    return undefined;
  }
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.joinIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, route, ip);
    return undefined;
  }
  return ip;
}

/** One count per request on the public routes. Labels are a closed set: never the token, email or domain. */
function countJoin(ctx: MemberRouteContext, route: "preview" | "join", outcome: string, cause?: string): void {
  ctx.metrics.joinOutcomes?.add(1, cause === undefined ? { route, outcome } : { route, outcome, cause });
}

function joinErrorOutcome(error: unknown): string | undefined {
  if (error instanceof EmailAlreadyInUseError) {
    return "email_in_use";
  }
  return error instanceof ValidationError ? "weak_password" : undefined;
}

const GONE = { error: "invalid_or_expired_link" } satisfies ErrorResponse;

// --- POST /api/accounts/join/preview ------------------------------------------

export async function handleJoinPreview(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, useCases: InviteLinkUseCases): Promise<void> {
  if (admitJoinRequest(req, res, ctx, "join/preview") === undefined) {
    return;
  }
  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }
  const validation = joinPreviewRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  try {
    const result = await useCases.previewInviteLink.execute(validation.data);
    if (!result.ok) {
      countJoin(ctx, "preview", result.reason, result.cause);
      sendJson(res, 410, GONE);
      return;
    }
    countJoin(ctx, "preview", "previewed");
    const body: JoinPreviewResponse = result.method === "sso" ? { method: "sso" } : { method: "password", domain: result.domain };
    sendJson(res, 200, body);
  } catch (error) {
    respondForUseCaseError(res, "join/preview", error);
  }
}

// --- POST /api/accounts/join --------------------------------------------------

function sendJoinFailure(res: ServerResponse, reason: string): void {
  switch (reason) {
    case "sso_required":
      sendJson(res, 403, { error: "sso_required" } satisfies ErrorResponse);
      return;
    case "joined_sign_in_required":
      sendJson(res, 202, { outcome: "joined_sign_in_required" } satisfies JoinSignInRequiredResponse);
      return;
    case "domain_not_allowed":
      sendJson(res, 400, { error: "domain_not_allowed" } satisfies ErrorResponse);
      return;
    default:
      sendJson(res, 410, GONE);
  }
}

export async function handleJoin(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, useCases: InviteLinkUseCases): Promise<void> {
  const ip = admitJoinRequest(req, res, ctx, "join");
  if (ip === undefined) {
    return;
  }
  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }
  const validation = joinRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  // Own key prefix: a tokenless caller must not drain the bucket /login uses for the same address.
  const emailKey = `join-email:${validation.data.email.toLowerCase()}`;
  if (!ctx.rateLimiters.authEmail.tryConsume(emailKey)) {
    rejectRateLimited(res, ctx, "join", emailKey);
    return;
  }

  try {
    const result = await useCases.joinViaInviteLink.execute(validation.data);
    if (!result.ok) {
      countJoin(ctx, "join", result.reason, result.reason === "invalid_or_expired_link" ? result.cause : undefined);
      sendJoinFailure(res, result.reason);
      return;
    }
    countJoin(ctx, "join", "joined");
    const { userId, tenantId } = result.session;
    // eslint-disable-next-line no-console
    console.info("accounts: invite link joined", { userId, tenantId, ip });
    const body: JoinResponse = { userId, tenantId, role: "member" };
    sendJson(res, 201, body, { "set-cookie": serializeSessionCookie(result.token, ctx.deps.sessionTtlMs) });
    emitExplicitAuditEvent(ctx.deps.auditCapture, req, { userId, tenantId, role: "member" }, "auth.login", 201);
  } catch (error) {
    const outcome = joinErrorOutcome(error);
    if (outcome !== undefined) {
      countJoin(ctx, "join", outcome);
    }
    respondForUseCaseError(res, "join", error);
  }
}

/** Dispatch helper: the whole group answers 404 when the use cases are not wired. */
export function inviteLinkNotWired(res: ServerResponse): void {
  sendJson(res, 404, NOT_FOUND);
}
