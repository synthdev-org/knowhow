// docs/plans/plan-management-plane.md WP3: the five auth routes
// (`GET /csrf`, `POST /register`, `POST /login`, `POST /logout`,
// `GET /session`) accounts-http-server.ts's dispatch wires in. D14 (thin
// adapter): every CASL/`LastAdminError`/tenant-resolution check already
// lives in `accounts/app`/`accounts/domain` — these handlers only map
// request-shape -> use-case input and typed error -> status code. No route
// here ever reads a caller-supplied `tenantId` from a body/query param; the
// session-auth routes (`/logout`, `/session`) get it exclusively from
// `resolveAuthenticatedSession`, which reads ONLY the session cookie.
//
// Each handler declares its own NARROW `AuthHandlerDeps` (only the fields it
// actually needs), rather than importing accounts-http-server.ts's full
// `AccountsServerDeps` — architecture rule 14's "every consumer only
// depends on the narrow port it actually needs", applied one layer further
// in than that file's own use-case-per-field port. `AccountsServerDeps`
// (a structural superset) satisfies this type for free — no adapter object
// is ever constructed to bridge them.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import type { Login } from "../../app/login.js";
import type { Logout } from "../../app/logout.js";
import type { RegisterAccount } from "../../app/register-account.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { AlreadyRegisteredError, EmailAlreadyInUseError, InstallClaimedError, InstallUnavailableError, ValidationError } from "../../domain/errors.js";
import type { GetInstallStatus } from "../../app/get-install-status.js";
import { hashForLog, logSafeKey } from "./rate-limit-log.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { emitExplicitAuditEvent, registerAuditActor, type AuditCapture } from "./audit-capture.js";
import { clientIpFrom } from "./client-ip.js";
import type {
  CsrfResponse,
  ErrorResponse,
  InstallStatusResponse,
  LoginResponse,
  RegisterResponse,
  RoleDto,
  SessionResponse,
} from "./contract.js";
import { loginRequestSchema, registerRequestSchema, type LoginRequest } from "./contract.js";
import { csrfTokenMatches, mintCsrfToken, serializeCsrfCookie, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from "./csrf.js";
import {
  parseCookieValue,
  serializeClearedSessionCookie,
  serializeSessionCookie,
  SESSION_COOKIE_NAME,
} from "./session-cookie.js";

/** Only the use-case ports and config fields this file's handlers touch —
 * see header comment. */
export interface AuthHandlerDeps {
  registerAccount: Pick<RegisterAccount, "execute">;
  /** `GET /install` — whether the install has been claimed. */
  getInstallStatus: Pick<GetInstallStatus, "execute">;
  login: Pick<Login, "execute">;
  logout: Pick<Logout, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
  /** §3's public-signup gate (D5) — `POST /register` answers `404` (never
   * `403`) when this is `false`; `true` means "open until claimed"
   * (plan-first-run.md Q4). */
  publicSignupEnabled: boolean;
  /** Whether the Projects management plane is wired; reported on `GET /session`. */
  projectsEnabled?: boolean;
  credentialedSources?: { confluence: boolean; slack: boolean; github: boolean };
  conventionRulesEnabled?: boolean;
  agentNotesEnabled?: boolean;
  observationsEnabled?: boolean;
  /** §3.4 — used to compute the session cookie's `Max-Age`. */
  sessionTtlMs: number;
  /** D4 — `client-ip.ts`'s trust-boundary depth. */
  trustedProxyHops: number;
  /** Set only when an audit plugin is installed: `auth.login` and `auth.logout` are emitted explicitly (the edge hook cannot know the tenant before sign-in). */
  auditCapture?: AuditCapture;
}

export interface AuthMetrics {
  /** `meter.createCounter("knowhow.accounts.login.failures")` (D13),
   * created once by accounts-http-server.ts's `createAccountsServer` —
   * `undefined` when no `Meter` was supplied. */
  loginFailures?: Counter;
  /** `meter.createCounter("knowhow.accounts.rate_limit.rejections")` (D13),
   * same lifecycle as {@link loginFailures}. */
  rateLimitRejections?: Counter;
  /** `knowhow.accounts.install.claim.refusals{reason}`. */
  claimRefusals?: Counter;
}

export interface AuthRateLimiters {
  authIp: RateLimiter;
  authEmail: RateLimiter;
}

export interface AuthRouteContext {
  deps: AuthHandlerDeps;
  rateLimiters: AuthRateLimiters;
  metrics: AuthMetrics;
}

// --- session resolution (the "session middleware" of §3.4) ----------------

export interface AuthenticatedSession {
  userId: string;
  tenantId: string;
  role: RoleDto;
  sessionId: string;
}

/**
 * §3.4's session middleware, factored into a plain function every
 * session-auth route (this file's `/logout`/`/session`, and WP4/WP5's
 * member/api-key routes) calls first: read the session cookie -> missing ->
 * {@link AccountsAuthError}`("missing")`; else `ResolveSession.execute` ->
 * `{ok:false}` -> {@link AccountsAuthError}`("unauthenticated")`; else the
 * resolved `{userId, tenantId, role, sessionId}`. This is the ONLY source
 * of `tenantId` for any session-auth route — never a caller-supplied body/
 * query field (§3.6's own note: "no route ever accepts a caller-supplied
 * tenantId").
 */
export async function resolveAuthenticatedSession(req: IncomingMessage, resolveSession: Pick<ResolveSession, "execute">): Promise<AuthenticatedSession> {
  const token = parseCookieValue(req.headers.cookie, SESSION_COOKIE_NAME);
  if (token === undefined) {
    throw new AccountsAuthError("missing");
  }

  const result = await resolveSession.execute({ token });
  if (!result.ok) {
    throw new AccountsAuthError("unauthenticated");
  }

  // The edge audit hook reads the actor from here (audit-capture.ts); a request that never reaches this line has none and is not recorded.
  registerAuditActor(req, { userId: result.userId, tenantId: result.tenantId, role: result.role });
  return { userId: result.userId, tenantId: result.tenantId, role: result.role, sessionId: result.sessionId };
}

// --- shared helpers ---------------------------------------------------------

function headerValue(raw: string | string[] | undefined): string | undefined {
  return Array.isArray(raw) ? raw[0] : raw;
}

type BodyParseResult = { raw: unknown } | { failure: { status: number; body: ErrorResponse } };

/** Reads and JSON-parses a request body, mapping the two failure modes
 * `readBoundedJsonBody` can throw to their §3.6 rows — a body too large
 * (413) or malformed JSON (400) — so every POST handler below shares one
 * translation instead of repeating the try/catch. */
async function readBodyOrFail(req: IncomingMessage): Promise<BodyParseResult> {
  try {
    const raw = await readBoundedJsonBody(req);
    return { raw };
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { failure: { status: 413, body: { error: "payload_too_large" } } };
    }
    // Malformed JSON surfaces as a SyntaxError (readBoundedJsonBody's own
    // header comment) — the only other failure mode this can produce.
    return { failure: { status: 400, body: { error: "invalid_argument" } } };
  }
}

/** Best-effort, lenient extraction of a candidate email from a not-yet-
 * validated parsed body, so the per-email rate-limit bucket (§3's
 * `AUTH_EMAIL_LIMIT`) can be consulted BEFORE full zod validation — a
 * request with a malformed-but-email-shaped body must still be bounded per
 * email, not just per IP. Lowercased so `Foo@Example.com` and
 * `foo@example.com` share one bucket. Returns `undefined` (never bucketed
 * on this axis) for anything that isn't a non-empty string at `field`. */
function extractEmailCandidate(raw: unknown, field: string): string | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const value = (raw as Record<string, unknown>)[field];
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed === "" ? undefined : trimmed.toLowerCase();
}

function rejectRateLimited(res: ServerResponse, ctx: AuthRouteContext, route: string, key: string): void {
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key: logSafeKey(key) });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
}

/**
 * §3.6's "one mapper function" for the exception-based rows of the error
 * table: every use case this file (and WP4/WP5's sibling handler files)
 * calls only ever throws one of the domain errors enumerated below, or —
 * by elimination — rejects because the Postgres it talks to is down or
 * slow (the `503 {error:"unavailable"}` row; §3.6: "Postgres down/slow (any
 * route, incl. pre-session /register/login)"). A genuinely unexpected bug
 * in THIS transport's own code (not a use-case rejection at all) is never
 * routed through this function — it escapes to accounts-http-server.ts's
 * outer `.catch`, which is the sole source of the `500
 * {error:"internal_error"}` row.
 */
function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof ValidationError) {
    return { status: 400, body: { error: "validation_failed", field: error.field } };
  }
  if (error instanceof AlreadyRegisteredError) {
    return { status: 409, body: { error: "already_registered" } };
  }
  if (error instanceof InstallClaimedError) {
    return { status: 409, body: { error: "install_claimed" } };
  }
  if (error instanceof InstallUnavailableError) {
    return { status: 409, body: { error: "install_unavailable" } };
  }
  if (error instanceof EmailAlreadyInUseError) {
    return { status: 409, body: { error: "email_in_use" } };
  }
  return { status: 503, body: { error: "unavailable" } };
}

/** Maps a use-case rejection to its response AND, only for the 503 branch
 * (the one row that represents an actual infra failure worth an operator's
 * attention), logs it — mirrors accounts-http-server.ts's own
 * `console.error("accounts: unhandled error handling request", cause)`
 * convention, one level down. */
function respondForUseCaseError(res: ServerResponse, route: string, error: unknown): void {
  const mapped = mapUseCaseError(error);
  if (mapped.status === 503) {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed — use case rejected`, error);
  }
  sendJson(res, mapped.status, mapped.body);
}

// --- GET /api/accounts/csrf --------------------------------------------------

export async function handleCsrf(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "csrf", ip);
    return;
  }

  const token = mintCsrfToken();
  const body: CsrfResponse = { csrfToken: token };
  sendJson(res, 200, body, { "set-cookie": serializeCsrfCookie(token) });
}

// --- POST /api/accounts/register --------------------------------------------

/** Pre-checks for /register; returns true (response already sent) when the request was refused. */
function refuseRegisterEarly(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext, ip: string): boolean {
  // D5: checked BEFORE rate limiting/parsing — the disabled route must be
  // indistinguishable from a missing one, including in its side effects.
  if (!ctx.deps.publicSignupEnabled) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
    return true;
  }
  // Same double-submit check as /login. Without it any web page could claim an
  // unclaimed install on a private network with a text/plain POST
  // (plan-first-run.md Phase 1).
  if (!csrfTokenMatches(parseCookieValue(req.headers.cookie, CSRF_COOKIE_NAME), headerValue(req.headers[CSRF_HEADER_NAME]))) {
    sendJson(res, 403, { error: "csrf" } satisfies ErrorResponse);
    return true;
  }
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "register", ip);
    return true;
  }
  return false;
}

function logClaimRefusal(ctx: AuthRouteContext, error: unknown, ip: string): void {
  if (!(error instanceof InstallClaimedError || error instanceof InstallUnavailableError)) return;
  const reason = error instanceof InstallUnavailableError ? error.reason : error.stage === "race" ? "race_lost" : "claimed";
  ctx.metrics.claimRefusals?.add(1, { reason });
  // eslint-disable-next-line no-console
  console.warn("accounts: claim refused", { reason, ip });
}

export async function handleRegister(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (refuseRegisterEarly(req, res, ctx, ip)) return;

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const emailCandidate = extractEmailCandidate(parsed.raw, "adminEmail");
  if (emailCandidate !== undefined && !ctx.rateLimiters.authEmail.tryConsume(`email:${emailCandidate}`)) {
    rejectRateLimited(res, ctx, "register", `email:${emailCandidate}`);
    return;
  }

  const validation = registerRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  const input = validation.data;

  // eslint-disable-next-line no-console
  console.info("accounts: registration attempt", { companyKey: input.companyKey });

  try {
    // §3.4: compose RegisterAccount then Login (RegisterAccount mints no session).
    const registerResult = await ctx.deps.registerAccount.execute(input);
    const loginResult = await ctx.deps.login.execute({ email: input.adminEmail, password: input.adminPassword }, { skipSsoCheck: true });
    if (!loginResult.ok) {
      // An immediate Login miss is not a credentials problem: something beneath the use-case layer is broken (§3.6).
      throw new Error("accounts: Login rejected immediately after RegisterAccount created the same user");
    }

    // eslint-disable-next-line no-console
    console.info("accounts: session created", { userId: registerResult.userId, tenantId: registerResult.tenantId });
    // eslint-disable-next-line no-console
    console.info("accounts: install claimed", { userId: registerResult.userId, tenantId: registerResult.tenantId, ip });

    const responseBody: RegisterResponse = { userId: registerResult.userId, tenantId: registerResult.tenantId, role: "admin" };
    sendJson(res, 201, responseBody, { "set-cookie": serializeSessionCookie(loginResult.token, ctx.deps.sessionTtlMs) });
    // Registration signs the new admin in, and no session exists at the edge: one explicit `auth.login`, only after success (a refused attempt records nothing).
    emitExplicitAuditEvent(ctx.deps.auditCapture, req, { userId: registerResult.userId, tenantId: registerResult.tenantId, role: "admin" }, "auth.login", 201);
  } catch (error) {
    logClaimRefusal(ctx, error, ip);
    respondForUseCaseError(res, "register", error);
  }
}

// --- GET /api/accounts/install -----------------------------------------------

/** Two booleans for the claim screen; nothing else about the install. */
export async function handleInstall(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "install", ip);
    return;
  }
  try {
    const { claimed } = await ctx.deps.getInstallStatus.execute();
    const body: InstallStatusResponse = { claimed, signupEnabled: ctx.deps.publicSignupEnabled };
    sendJson(res, 200, body);
  } catch (error) {
    respondForUseCaseError(res, "install", error);
  }
}

// --- POST /api/accounts/login ------------------------------------------------

/** Everything before the use case runs (CSRF, rate limits, body, schema); undefined once a response was sent. */
async function readLoginInput(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<LoginRequest | undefined> {
  // §3.5 / D7: a double-submit CSRF check, this route's own — checked
  // first, per this route's "Handler specifications" order in the plan.
  const cookieCsrf = parseCookieValue(req.headers.cookie, CSRF_COOKIE_NAME);
  const headerCsrf = headerValue(req.headers[CSRF_HEADER_NAME]);
  if (!csrfTokenMatches(cookieCsrf, headerCsrf)) {
    sendJson(res, 403, { error: "csrf" } satisfies ErrorResponse);
    return undefined;
  }

  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "login", ip);
    return undefined;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return undefined;
  }

  const emailCandidate = extractEmailCandidate(parsed.raw, "email");
  if (emailCandidate !== undefined && !ctx.rateLimiters.authEmail.tryConsume(`email:${emailCandidate}`)) {
    rejectRateLimited(res, ctx, "login", `email:${emailCandidate}`);
    return undefined;
  }

  const validation = loginRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return undefined;
  }
  return validation.data;
}

export async function handleLogin(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  const input = await readLoginInput(req, res, ctx);
  if (input === undefined) {
    return;
  }

  try {
    const loginResult = await ctx.deps.login.execute(input);
    if (!loginResult.ok && loginResult.reason !== "unauthenticated") {
      // Only reachable after a VERIFIED password, so distinguishing these leaks nothing about account existence.
      ctx.metrics.loginFailures?.add(1);
      sendJson(res, loginResult.reason === "sso_required" ? 403 : 503, { error: loginResult.reason } satisfies ErrorResponse);
      return;
    }
    if (!loginResult.ok) {
      // Every failure reason (missing user, suspended, wrong password)
      // collapses to this ONE uniform outcome (Login's own header comment)
      // — never distinguished here either, so a 401 response never leaks
      // account existence.
      ctx.metrics.loginFailures?.add(1);
      // eslint-disable-next-line no-console
      console.warn("accounts: failed login attempt", { emailHash: hashForLog(input.email.toLowerCase()) });
      sendJson(res, 401, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }

    // `Login`'s own result carries no `role` (its `session` mirrors
    // `accounts.session` 1:1 — no user fields at all); `ResolveSession` is
    // the use case that already joins session -> owning user's role in one
    // round trip (its own header comment), so it is reused here rather than
    // guessing at a shape `LoginResult` doesn't expose (WP3 brief: "map
    // field-by-field, never guess").
    const resolved = await ctx.deps.resolveSession.execute({ token: loginResult.token });
    if (!resolved.ok) {
      throw new Error("accounts: ResolveSession rejected a session Login just minted");
    }

    // eslint-disable-next-line no-console
    console.info("accounts: session created", { userId: resolved.userId, tenantId: resolved.tenantId });

    const responseBody: LoginResponse = { userId: resolved.userId, tenantId: resolved.tenantId, role: resolved.role };
    sendJson(res, 200, responseBody, { "set-cookie": serializeSessionCookie(loginResult.token, ctx.deps.sessionTtlMs) });
    emitExplicitAuditEvent(ctx.deps.auditCapture, req, { userId: resolved.userId, tenantId: resolved.tenantId, role: resolved.role }, "auth.login", 200);
  } catch (error) {
    respondForUseCaseError(res, "login", error);
  }
}

// --- POST /api/accounts/logout ------------------------------------------------

export async function handleLogout(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  let session: AuthenticatedSession;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }
    // A genuine ResolveSession rejection (Postgres down/slow) is a 503, not
    // a 401 and not the transport's own 500 — §3.6 draws no exception for
    // session-authenticated routes ("Postgres down/slow (any route...)").
    respondForUseCaseError(res, "logout", error);
    return;
  }

  try {
    // tenantId/sessionId come ONLY from the resolved session above — never
    // from the request body, even if one is present (§3.6's "no route ever
    // accepts a caller-supplied tenantId").
    await ctx.deps.logout.execute({ tenantId: session.tenantId, sessionId: session.sessionId });
  } catch (error) {
    respondForUseCaseError(res, "logout", error);
    return;
  }

  // eslint-disable-next-line no-console
  console.info("accounts: session revoked", { userId: session.userId, tenantId: session.tenantId, sessionId: session.sessionId });
  res.writeHead(204, { "set-cookie": serializeClearedSessionCookie() });
  res.end();
  emitExplicitAuditEvent(ctx.deps.auditCapture, req, session, "auth.logout", 204);
}

// --- GET /api/accounts/session ------------------------------------------------

export async function handleSession(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  let session: AuthenticatedSession;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }
    // See handleLogout's identical note: a genuine ResolveSession rejection
    // is the 503 row, not a 401 and not the transport's own 500.
    respondForUseCaseError(res, "session", error);
    return;
  }

  const responseBody: SessionResponse = {
    userId: session.userId,
    tenantId: session.tenantId,
    role: session.role,
    projectsEnabled: ctx.deps.projectsEnabled === true,
    ...(ctx.deps.credentialedSources ? { credentialedSources: ctx.deps.credentialedSources } : {}),
    conventionRulesEnabled: ctx.deps.conventionRulesEnabled === true,
    agentNotesEnabled: ctx.deps.agentNotesEnabled === true,
    observationsEnabled: ctx.deps.observationsEnabled === true,
  };
  sendJson(res, 200, responseBody);
}
