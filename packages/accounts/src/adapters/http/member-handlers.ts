// docs/plans/plan-management-plane.md WP4: the eight member/invitation/
// password-reset routes accounts-http-server.ts's dispatch wires in
// (`POST /invitations/accept`, `POST /password-reset/request`,
// `POST /password-reset/confirm`, `GET /members`, `POST /members/invite`,
// `PATCH /members/{userId}/role`, `DELETE /members/{userId}`,
// `DELETE /invitations/{invitationId}`). D14 (thin adapter): every
// CASL/`LastAdminError`/tenant-resolution check already lives in
// `accounts/app`/`accounts/domain` — these handlers only map request-shape
// -> use-case input and typed error -> status code; no route here adds a
// role check of its own (a `member`-role caller hitting an admin-only route
// gets `403` purely because the faked/real use case throws `ForbiddenError`
// — never because this file inspected `session.role` itself), and no route
// ever reads a caller-supplied `tenantId`/`actingRole`/`actingUserId` from a
// body/query param — every session-auth route below gets all three
// exclusively from `resolveAuthenticatedSession` (auth-handlers.ts), which
// reads ONLY the session cookie.
//
// Mirrors auth-handlers.ts's own file shape, helper-per-concern split, and
// error-mapping discipline — see that file's header comment for the
// rationale this one doesn't repeat. Each handler file keeps its own local
// copies of small helpers (`readBodyOrFail`, `rejectRateLimited`, the error
// mapper) rather than reaching into a sibling file's unexported internals —
// only `resolveAuthenticatedSession`/`AuthenticatedSession` are shared,
// since auth-handlers.ts's own header comment names them as the intended
// reuse point for every other session-auth route in the module.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import type { AcceptInvitation } from "../../app/accept-invitation.js";
import type { ChangeRole } from "../../app/change-role.js";
import type { InviteMember } from "../../app/invite-member.js";
import type { ListMembers } from "../../app/list-members.js";
import type { RemoveMember } from "../../app/remove-member.js";
import type { RequestPasswordReset } from "../../app/request-password-reset.js";
import type { ResetPassword } from "../../app/reset-password.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { RevokeInvitation } from "../../app/revoke-invitation.js";
import { EmailAlreadyInUseError, ForbiddenError, LastAdminError, SsoUnavailableError, ValidationError } from "../../domain/errors.js";
import { defineAbilityFor } from "../../domain/authorization.js";
import { hashForLog, logSafeKey } from "./rate-limit-log.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import { emitExplicitAuditEvent, type AuditCapture } from "./audit-capture.js";
import { clientIpFrom } from "./client-ip.js";
import {
  acceptInvitationRequestSchema,
  changeRoleRequestSchema,
  inviteMemberRequestSchema,
  passwordResetConfirmBodySchema,
  passwordResetRequestBodySchema,
  type AcceptInvitationResponse,
  type JoinSignInRequiredResponse,
  type ErrorResponse,
  type InviteMemberResponse,
  type ListMembersResponse,
  type MemberDto,
} from "./contract.js";
import type { InviteLinkUseCases } from "./invite-link-handlers.js";
import { serializeSessionCookie } from "./session-cookie.js";

/** Only the use-case ports and config fields this file's handlers touch —
 * see header comment. */
export interface MemberHandlerDeps {
  /** Set only when an audit plugin is installed: registration, accepting an invitation and an invite-link join sign the user in, so each emits `auth.login` explicitly (no session exists at the edge). */
  auditCapture?: AuditCapture;
  acceptInvitation: Pick<AcceptInvitation, "execute">;
  requestPasswordReset: Pick<RequestPasswordReset, "execute">;
  resetPassword: Pick<ResetPassword, "execute">;
  listMembers: Pick<ListMembers, "execute">;
  inviteMember: Pick<InviteMember, "execute">;
  changeRole: Pick<ChangeRole, "execute">;
  removeMember: Pick<RemoveMember, "execute">;
  revokeInvitation: Pick<RevokeInvitation, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
  /** §3.4 — used to compute the session cookie's `Max-Age` on
   * `/invitations/accept` (the one route in this file that mints a
   * session). */
  sessionTtlMs: number;
  /** D4 — `client-ip.ts`'s trust-boundary depth. */
  trustedProxyHops: number;
  /** The invite-link routes (invite-link-handlers.ts); they answer 404 when absent. */
  inviteLink?: InviteLinkUseCases;
}

export interface MemberMetrics {
  /** The SAME `meter.createCounter("knowhow.accounts.rate_limit.rejections")`
   * instance auth-handlers.ts's `AuthMetrics` carries (created once by
   * accounts-http-server.ts's `createAccountsServer`) — one counter, every
   * 429 site across the whole transport increments it (D13), not a
   * per-file duplicate. */
  rateLimitRejections?: Counter;
  /** `knowhow.accounts.invite_link.join.outcomes{route,outcome,cause?}`. */
  joinOutcomes?: Counter;
}

export interface MemberRateLimiters {
  /** §3's `AUTH_IP_LIMIT` — the SAME bucket instance auth-handlers.ts
   * consumes (rate-limiter.ts's own header comment: "shared across
   * /register, /login, /password-reset/*, /invitations/accept, /csrf"). */
  authIp: RateLimiter;
  /** §3's `AUTH_EMAIL_LIMIT` — the SAME bucket instance auth-handlers.ts
   * consumes, here for `/password-reset/request`. */
  authEmail: RateLimiter;
  /** §3's `INVITE_TENANT_LIMIT`, keyed `tenant:<id>` — this WP's own
   * bucket, bounding email-bombing from a hijacked admin session. */
  inviteTenant: RateLimiter;
  /** `JOIN_IP_LIMIT`, the invite-link join routes' own per-IP bucket
   * (plan-first-run.md Phase 3). */
  joinIp: RateLimiter;
}

export interface MemberRouteContext {
  deps: MemberHandlerDeps;
  rateLimiters: MemberRateLimiters;
  metrics: MemberMetrics;
}

// --- shared helpers (mirrors auth-handlers.ts's own — see header comment) --

export type BodyParseResult = { raw: unknown } | { failure: { status: number; body: ErrorResponse } };

/** Reads and JSON-parses a request body, mapping `readBoundedJsonBody`'s two
 * failure modes to their §3.6 rows — identical shape to auth-handlers.ts's
 * own `readBodyOrFail`. */
export async function readBodyOrFail(req: IncomingMessage): Promise<BodyParseResult> {
  try {
    const raw = await readBoundedJsonBody(req);
    return { raw };
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { failure: { status: 413, body: { error: "payload_too_large" } } };
    }
    // Malformed JSON surfaces as a SyntaxError — the only other failure mode
    // readBoundedJsonBody can produce.
    return { failure: { status: 400, body: { error: "invalid_argument" } } };
  }
}

/** Best-effort, lenient extraction of a candidate email from a not-yet-
 * validated parsed body, so `/password-reset/request`'s per-email bucket
 * (§3's `AUTH_EMAIL_LIMIT`) can be consulted BEFORE full zod validation —
 * mirrors auth-handlers.ts's own `extractEmailCandidate`, hardcoded to the
 * one field name this route's body ever has. */
function extractEmailCandidate(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const value = (raw as Record<string, unknown>).email;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed === "" ? undefined : trimmed.toLowerCase();
}

export function rejectRateLimited(res: ServerResponse, ctx: MemberRouteContext, route: string, key: string): void {
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key: logSafeKey(key) });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
}

/**
 * §3.6's error mapper for this file's own set of use-case failures (mirrors
 * auth-handlers.ts's own `mapUseCaseError` one-for-one, extended with the
 * two error types only this file's handlers ever see —
 * `ForbiddenError`/`LastAdminError`). Every use case this file calls only
 * ever throws one of the domain errors enumerated below, or — by
 * elimination — rejects because Postgres is down/slow (the 503 row). A
 * genuinely unexpected bug in THIS transport's own code never routes
 * through here — it escapes to accounts-http-server.ts's outer `.catch`,
 * the sole source of the `500 {error:"internal_error"}` row.
 */
function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ValidationError) {
    return { status: 400, body: { error: "validation_failed", field: error.field } };
  }
  if (error instanceof ForbiddenError) {
    return { status: 403, body: { error: "forbidden" } };
  }
  if (error instanceof LastAdminError) {
    return { status: 409, body: { error: "last_admin" } };
  }
  if (error instanceof EmailAlreadyInUseError) {
    return { status: 409, body: { error: "email_in_use" } };
  }
  if (error instanceof SsoUnavailableError) {
    return { status: 503, body: { error: "sso_unavailable" } };
  }
  return { status: 503, body: { error: "unavailable" } };
}

export function respondForUseCaseError(res: ServerResponse, route: string, error: unknown): void {
  const mapped = mapUseCaseError(error);
  if (mapped.status === 503) {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed — use case rejected`, error);
  }
  sendJson(res, mapped.status, mapped.body);
}

/** Every session-auth route in this file shares this: resolve the session
 * via auth-handlers.ts's `resolveAuthenticatedSession`, or answer `401`
 * uniformly and return `undefined` to signal "already responded, stop."
 * A genuine `ResolveSession` rejection (Postgres down/slow) is routed
 * through this file's own `respondForUseCaseError` — the 503 row, not a 401
 * and not the transport's own 500 — since §3.6 draws no exception for
 * session-authenticated routes. */
export async function requireSession(req: IncomingMessage, res: ServerResponse, resolveSession: Pick<ResolveSession, "execute">, route: string): Promise<AuthenticatedSession | undefined> {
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

// --- POST /api/accounts/invitations/accept ----------------------------------

export async function handleAcceptInvitation(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext): Promise<void> {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "invitations/accept", ip);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = acceptInvitationRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const result = await ctx.deps.acceptInvitation.execute(validation.data);
    if (!result.ok && result.reason === "joined_sign_in_required") {
      sendJson(res, 202, { outcome: "joined_sign_in_required" } satisfies JoinSignInRequiredResponse);
      return;
    }
    if (!result.ok) {
      sendJson(res, result.reason === "sso_required" ? 403 : 401, { error: result.reason } satisfies ErrorResponse);
      return;
    }

    // AcceptInvitationResult has no `role` (as LoginResult); reuse ResolveSession to get it.
    const resolved = await ctx.deps.resolveSession.execute({ token: result.token });
    if (!resolved.ok) {
      throw new Error("accounts: ResolveSession rejected a session AcceptInvitation just minted");
    }

    // eslint-disable-next-line no-console
    console.info("accounts: invitation accepted", { userId: resolved.userId, tenantId: resolved.tenantId });
    // eslint-disable-next-line no-console
    console.info("accounts: session created", { userId: resolved.userId, tenantId: resolved.tenantId });

    const responseBody: AcceptInvitationResponse = { userId: resolved.userId, tenantId: resolved.tenantId, role: resolved.role };
    sendJson(res, 200, responseBody, { "set-cookie": serializeSessionCookie(result.token, ctx.deps.sessionTtlMs) });
    // Accepting an invitation signs the member in, and no session exists at the edge: one explicit `auth.login`, only after success.
    emitExplicitAuditEvent(ctx.deps.auditCapture, req, { userId: resolved.userId, tenantId: resolved.tenantId, role: resolved.role }, "auth.login", 200);
  } catch (error) {
    respondForUseCaseError(res, "invitations/accept", error);
  }
}

// --- POST /api/accounts/password-reset/request -------------------------------

export async function handleRequestPasswordReset(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext): Promise<void> {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "password-reset/request", ip);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const emailCandidate = extractEmailCandidate(parsed.raw);
  if (emailCandidate !== undefined && !ctx.rateLimiters.authEmail.tryConsume(`email:${emailCandidate}`)) {
    rejectRateLimited(res, ctx, "password-reset/request", `email:${emailCandidate}`);
    return;
  }

  const validation = passwordResetRequestBodySchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    await ctx.deps.requestPasswordReset.execute(validation.data);
  } catch (error) {
    respondForUseCaseError(res, "password-reset/request", error);
    return;
  }

  // WP4 brief: "reset-request always 204 regardless of email existence" —
  // RequestPasswordReset's own no-existence-leak contract (its header
  // comment) means there is only ever this one observable outcome once the
  // use case doesn't reject outright (the 503 branch above).
  // eslint-disable-next-line no-console
  console.info("accounts: password-reset requested", { emailHash: hashForLog(validation.data.email.toLowerCase()) });
  res.writeHead(204);
  res.end();
}

// --- POST /api/accounts/password-reset/confirm -------------------------------

export async function handleResetPasswordConfirm(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext): Promise<void> {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "password-reset/confirm", ip);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = passwordResetConfirmBodySchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const result = await ctx.deps.resetPassword.execute(validation.data);
    if (!result.ok) {
      sendJson(res, 401, { error: "invalid_or_expired_token" } satisfies ErrorResponse);
      return;
    }
  } catch (error) {
    respondForUseCaseError(res, "password-reset/confirm", error);
    return;
  }

  // eslint-disable-next-line no-console
  console.info("accounts: password reset completed");
  res.writeHead(204);
  res.end();
}

// --- GET /api/accounts/members ------------------------------------------------

export async function handleListMembers(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "members");
  if (session === undefined) {
    return;
  }

  try {
    const members = await ctx.deps.listMembers.execute({ actingRole: session.role, tenantId: session.tenantId });
    // Field-by-field map, dropping `tenantId` (contract.ts's own
    // `MemberDto` header comment: never caller-supplied, redundant with the
    // session it was resolved from) — never passing `MemberSummary` through
    // whole.
    const memberDtos: MemberDto[] = members.map((member) => ({
      id: member.id,
      email: member.email,
      role: member.role,
      status: member.status,
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
    }));
    const responseBody: ListMembersResponse = { members: memberDtos };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "members", error);
  }
}

// --- POST /api/accounts/members/invite -----------------------------------------

export async function handleInviteMember(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "members/invite");
  if (session === undefined) {
    return;
  }

  // Before the per-tenant bucket: a refused member must not drain the admin's tokens.
  if (!defineAbilityFor(session.role).can("invite", "Member")) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return;
  }
  // §3.2: per-tenant bucket bounds email-bombing from a hijacked admin session.
  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.inviteTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, "members/invite", tenantKey);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = inviteMemberRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    // acting identity and tenantId come ONLY from the session, never the body (§3.6).
    const result = await ctx.deps.inviteMember.execute({
      actingUserId: session.userId,
      actingRole: session.role,
      tenantId: session.tenantId,
      email: validation.data.email,
      role: validation.data.role,
    });

    // eslint-disable-next-line no-console
    console.info("accounts: member invited", { tenantId: session.tenantId, invitationId: result.invitationId });

    const responseBody: InviteMemberResponse = { invitationId: result.invitationId };
    sendJson(res, 201, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "members/invite", error);
  }
}

// --- PATCH /api/accounts/members/{userId}/role ----------------------------------

export async function handleChangeRole(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, targetUserId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "members/role");
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = changeRoleRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    // actingRole/tenantId from the session; targetUserId from the path —
    // never a body/query-supplied tenantId (§3.6).
    await ctx.deps.changeRole.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      targetUserId,
      newRole: validation.data.role,
    });

    // eslint-disable-next-line no-console
    console.info("accounts: member role changed", { tenantId: session.tenantId, targetUserId, newRole: validation.data.role });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "members/role", error);
  }
}

// --- DELETE /api/accounts/members/{userId} --------------------------------------

export async function handleRemoveMember(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, targetUserId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "members/remove");
  if (session === undefined) {
    return;
  }

  try {
    await ctx.deps.removeMember.execute({ actingRole: session.role, tenantId: session.tenantId, targetUserId });

    // eslint-disable-next-line no-console
    console.info("accounts: member removed", { tenantId: session.tenantId, targetUserId });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "members/remove", error);
  }
}

// --- DELETE /api/accounts/invitations/{invitationId} ----------------------------

export async function handleRevokeInvitation(req: IncomingMessage, res: ServerResponse, ctx: MemberRouteContext, invitationId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "invitations/revoke");
  if (session === undefined) {
    return;
  }

  try {
    await ctx.deps.revokeInvitation.execute({ actingRole: session.role, tenantId: session.tenantId, invitationId });

    // eslint-disable-next-line no-console
    console.info("accounts: invitation revoked", { tenantId: session.tenantId, invitationId });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "invitations/revoke", error);
  }
}
