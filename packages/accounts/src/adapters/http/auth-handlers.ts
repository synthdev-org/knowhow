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

import type { CompleteOidcLogin } from "../../app/complete-oidc-login.js";
import type { Login } from "../../app/login.js";
import type { Logout } from "../../app/logout.js";
import type { RegisterAccount } from "../../app/register-account.js";
import type { ResolveLoginMethod } from "../../app/resolve-login-method.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { AlreadyRegisteredError, EmailAlreadyInUseError, InstallClaimedError, InstallUnavailableError, OidcDiscoveryError, ValidationError } from "../../domain/errors.js";
import type { GetInstallStatus } from "../../app/get-install-status.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { clientIpFrom } from "./client-ip.js";
import type {
  CsrfResponse,
  ErrorResponse,
  InstallStatusResponse,
  LoginMethodResponse,
  LoginResponse,
  RegisterResponse,
  RoleDto,
  SessionResponse,
  StartSsoResponse,
} from "./contract.js";
import { loginRequestSchema, registerRequestSchema, startSsoRequestSchema, SSO_ERROR_QUERY_PARAM } from "./contract.js";
import { csrfTokenMatches, mintCsrfToken, serializeCsrfCookie, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from "./csrf.js";
import { hashOpaqueToken } from "../../domain/hash-token.js";
import {
  parseCookieValue,
  serializeClearedSessionCookie,
  serializeClearedSsoBindingCookie,
  serializeSessionCookie,
  serializeSsoBindingCookie,
  SESSION_COOKIE_NAME,
  ssoBindingCookieName,
} from "./session-cookie.js";

/** spec-sso.md's UX section's fixed landing routes — `packages/admin`'s
 * dashboard/login screens (`docs/ops/hosting.md`'s "`/admin` and
 * `/api/accounts` same-origin" invariant is what makes a bare-path redirect
 * from THIS server land on the right origin in every deployment). Not
 * config: these are `packages/admin`'s own fixed route table
 * (`packages/admin/src/App.tsx`'s `KNOWN_ROUTES`), the same kind of
 * cross-package path constant `session-cookie.ts`'s `SESSION_COOKIE_NAME`
 * already is for a different concern. */
const ADMIN_DASHBOARD_ROUTE = "/admin";
const ADMIN_LOGIN_ROUTE = "/admin/login";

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
  /** §3.4 — used to compute the session cookie's `Max-Age`. */
  sessionTtlMs: number;
  /** D4 — `client-ip.ts`'s trust-boundary depth. */
  trustedProxyHops: number;
  /** spec-sso.md R7-R14 (plan-sso-delivery.md Phase 5) — `GET /login-method`,
   * `POST /sso/start`, `GET /sso/callback`. DELIBERATELY OPTIONAL, same
   * convention as `AccountsServerDeps.configureOidc`'s own doc comment: when
   * `ACCOUNTS_SSO_ENABLED` is `false` the composition root does not
   * construct these, and every one of the three routes answers `404` rather
   * than 500 on a missing dependency (see each handler's own presence
   * check below). `completeOidcLogin`/`oidcRedirectUri` are a matched pair —
   * either both present or both absent, mirroring how `StartOidcLogin` and
   * `CompleteOidcLogin` share the exact same composed redirect URI
   * (spec-sso.md NFR "Security" — "never caller-supplied"). */
  resolveLoginMethod?: Pick<ResolveLoginMethod, "execute">;
  completeOidcLogin?: Pick<CompleteOidcLogin, "execute" | "abandon">;
  /** `ACCOUNTS_OIDC_REDIRECT_BASE_URL` + the fixed `/api/accounts/sso/callback`
   * path — MUST equal exactly what `StartOidcLogin` built into the authorize
   * URL it sent the IdP (composed once, in `main.ts`, from the same config
   * field). */
  oidcRedirectUri?: string;
}

export interface AuthMetrics {
  /** `meter.createCounter("knowhow.accounts.login.failures")` (D13),
   * created once by accounts-http-server.ts's `createAccountsServer` —
   * `undefined` when no `Meter` was supplied. */
  loginFailures?: Counter;
  /** `meter.createCounter("knowhow.accounts.rate_limit.rejections")` (D13),
   * same lifecycle as {@link loginFailures}. */
  rateLimitRejections?: Counter;
  /** `knowhow.accounts.sso.login.failures{reason:"idp_error"}`. */
  ssoLoginFailures?: Counter;
  /** `knowhow.accounts.sso.callback.errors`. */
  ssoCallbackErrors?: Counter;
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
  console.warn("accounts: rate limited", { route, key });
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

/** Both login-start routes: an enforced tenant's IdP is down (P10). The
 * reason is already logged and counted by the `OidcClient` adapter. */
function respondForLoginStartError(res: ServerResponse, route: string, error: unknown): void {
  if (error instanceof OidcDiscoveryError) {
    sendJson(res, 503, { error: "idp_unavailable" } satisfies ErrorResponse);
    return;
  }
  respondForUseCaseError(res, route, error);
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

export async function handleRegister(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  // D5: checked BEFORE rate limiting/parsing — the disabled route must be
  // indistinguishable from a missing one, including in its side effects.
  if (!ctx.deps.publicSignupEnabled) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
    return;
  }

  // Same double-submit check as /login. Without it any web page could claim an
  // unclaimed install on a private network with a text/plain POST
  // (plan-first-run.md Phase 1).
  if (!csrfTokenMatches(parseCookieValue(req.headers.cookie, CSRF_COOKIE_NAME), headerValue(req.headers[CSRF_HEADER_NAME]))) {
    sendJson(res, 403, { error: "csrf" } satisfies ErrorResponse);
    return;
  }

  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "register", ip);
    return;
  }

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
    // §3.4: "POST /register composes two use cases: RegisterAccount.execute
    // then Login.execute with the same credentials, because RegisterAccount
    // does not mint a session." Pure composition — no business logic added.
    const registerResult = await ctx.deps.registerAccount.execute(input);
    const loginResult = await ctx.deps.login.execute({ email: input.adminEmail, password: input.adminPassword });
    if (!loginResult.ok) {
      // RegisterAccount just created this exact user, active, with the
      // password we're about to log in with — an immediate Login miss here
      // is not a credentials problem, it's the same class of "something
      // beneath the use-case layer is broken" as any other unrecognized
      // rejection (§3.6 "Postgres down/slow"), so it is routed there too.
      throw new Error("accounts: Login rejected immediately after RegisterAccount created the same user");
    }

    // eslint-disable-next-line no-console
    console.info("accounts: session created", { userId: registerResult.userId, tenantId: registerResult.tenantId });
    // eslint-disable-next-line no-console
    console.info("accounts: install claimed", { userId: registerResult.userId, tenantId: registerResult.tenantId, ip });

    const responseBody: RegisterResponse = { userId: registerResult.userId, tenantId: registerResult.tenantId, role: "admin" };
    sendJson(res, 201, responseBody, { "set-cookie": serializeSessionCookie(loginResult.token, ctx.deps.sessionTtlMs) });
  } catch (error) {
    if (error instanceof InstallClaimedError || error instanceof InstallUnavailableError) {
      const reason = error instanceof InstallUnavailableError ? error.reason : error.stage === "race" ? "race_lost" : "claimed";
      ctx.metrics.claimRefusals?.add(1, { reason });
      // eslint-disable-next-line no-console
      console.warn("accounts: claim refused", { reason, ip });
    }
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

export async function handleLogin(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  // §3.5 / D7: a double-submit CSRF check, this route's own — checked
  // first, per this route's "Handler specifications" order in the plan.
  const cookieCsrf = parseCookieValue(req.headers.cookie, CSRF_COOKIE_NAME);
  const headerCsrf = headerValue(req.headers[CSRF_HEADER_NAME]);
  if (!csrfTokenMatches(cookieCsrf, headerCsrf)) {
    sendJson(res, 403, { error: "csrf" } satisfies ErrorResponse);
    return;
  }

  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "login", ip);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const emailCandidate = extractEmailCandidate(parsed.raw, "email");
  if (emailCandidate !== undefined && !ctx.rateLimiters.authEmail.tryConsume(`email:${emailCandidate}`)) {
    rejectRateLimited(res, ctx, "login", `email:${emailCandidate}`);
    return;
  }

  const validation = loginRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  const input = validation.data;

  try {
    const loginResult = await ctx.deps.login.execute(input);
    if (!loginResult.ok) {
      // Every failure reason (missing user, suspended, wrong password)
      // collapses to this ONE uniform outcome (Login's own header comment)
      // — never distinguished here either, so a 401 response never leaks
      // account existence.
      ctx.metrics.loginFailures?.add(1);
      // eslint-disable-next-line no-console
      console.warn("accounts: failed login attempt", { email: input.email });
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
  };
  sendJson(res, 200, responseBody);
}

// --- SSO login flow (spec-sso.md R7-R14; plan-sso-delivery.md Phase 5) -----
//
// The HTTP dispatch Phase 4 deliberately left unassigned (main.ts's own
// inline comment) — `resolveLoginMethod`/`completeOidcLogin` were already
// constructed there, just never wired onto a route. No CSRF check on any of
// these three (mirrors `handleRegister`'s existing no-CSRF precedent, not
// `handleLogin`'s double-submit check): `GET /login-method` and
// `POST /sso/start` are both read-only lookups with no session-establishing
// side effect of their own (the OIDC `state` value itself, R8's own
// ≥128-bit-entropy CSRF-equivalent, is what protects the flow they kick
// off), and `GET /sso/callback` is a real browser top-level navigation
// driven by the IdP's own redirect (OIDC's standard response_mode=query) —
// there is no fetch/XHR call for a CSRF token to ride along with, and no
// registerable POST redirect_uri with a standards-compliant IdP in the first
// place.

/** Best-effort trim+lowercase of a query-string email, mirroring
 * `extractEmailCandidate`'s own lowercasing (shared rate-limit bucket key
 * convention) but reading a `URLSearchParams` value instead of a parsed JSON
 * body. */
function emailFromQuery(url: URL): string | undefined {
  const raw = url.searchParams.get("email");
  const trimmed = (raw ?? "").trim();
  return trimmed === "" ? undefined : trimmed.toLowerCase();
}

// --- GET /api/accounts/login-method ------------------------------------------

export async function handleLoginMethod(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  if (!ctx.deps.resolveLoginMethod) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
    return;
  }

  const url = new URL(req.url ?? "/", "https://internal");
  const email = emailFromQuery(url);
  if (email === undefined) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "login-method", ip);
    return;
  }
  if (!ctx.rateLimiters.authEmail.tryConsume(`email:${email}`)) {
    rejectRateLimited(res, ctx, "login-method", `email:${email}`);
    return;
  }

  try {
    const result = await ctx.deps.resolveLoginMethod.execute({ email });
    if (result.method === "sso") {
      // The binding secret goes in the cookie only, never in the body.
      res.setHeader("set-cookie", serializeSsoBindingCookie(result.browserBinding.stateHash, result.browserBinding.secret));
      const { startUrl, passwordAllowed } = result;
      sendJson(res, 200, { method: "sso", startUrl, passwordAllowed } satisfies LoginMethodResponse);
      return;
    }
    sendJson(res, 200, { method: "password" } satisfies LoginMethodResponse);
  } catch (error) {
    respondForLoginStartError(res, "login-method", error);
  }
}

// --- POST /api/accounts/sso/start ---------------------------------------------

export async function handleStartOidc(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  if (!ctx.deps.resolveLoginMethod) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
    return;
  }

  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "sso-start", ip);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = startSsoRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  const email = validation.data.email.trim().toLowerCase();

  if (!ctx.rateLimiters.authEmail.tryConsume(`email:${email}`)) {
    rejectRateLimited(res, ctx, "sso-start", `email:${email}`);
    return;
  }

  try {
    const result = await ctx.deps.resolveLoginMethod.execute({ email });
    if (result.method === "password" && result.idpUnavailable) {
      sendJson(res, 503, { error: "idp_unavailable" } satisfies ErrorResponse);
      return;
    }
    if (result.method === "password") {
      // Not an error taxonomy `spec-sso.md` names explicitly — this route's
      // whole point is "start an SSO attempt," so an email with no matching
      // SSO config is this route's own 400, distinct from `/login-method`'s
      // uniform 200 (which folds the "no SSO for you" case into
      // `{method:'password'}` rather than an error, since IT serves both
      // paths at once).
      sendJson(res, 400, { error: "sso_not_configured" } satisfies ErrorResponse);
      return;
    }
    res.setHeader("set-cookie", serializeSsoBindingCookie(result.browserBinding.stateHash, result.browserBinding.secret));
    const responseBody: StartSsoResponse = { startUrl: result.startUrl };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForLoginStartError(res, "sso-start", error);
  }
}

// --- GET /api/accounts/sso/callback -------------------------------------------

/** Maps `CompleteOidcLoginResult`'s failure reasons to the `ssoError` query
 * value `LoginScreen` reads on mount. `idp_unavailable`/`domain_not_allowed`/
 * `email_not_verified` are spec-sso.md's own three named UX copies (passed
 * through verbatim); `invalid_or_expired_attempt`/`unauthenticated` have no
 * spec'd bespoke copy (a stale/replayed callback, or an identity resolved to
 * a suspended/removed user) — both fold into ONE generic "sign-in didn't
 * complete" value rather than inventing unspec'd copy, mirroring how
 * `handleLogin`'s own 401 already collapses multiple reasons into one
 * generic response for the same "don't invent an unstated taxonomy" reason. */
function ssoErrorQueryValue(reason: "idp_unavailable" | "domain_not_allowed" | "email_not_verified" | "invalid_or_expired_attempt" | "unauthenticated"): string {
  if (reason === "idp_unavailable" || reason === "domain_not_allowed" || reason === "email_not_verified") {
    return reason;
  }
  return "sign_in_failed";
}

export async function handleSsoCallback(req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext): Promise<void> {
  if (!ctx.deps.completeOidcLogin || ctx.deps.oidcRedirectUri === undefined) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
    return;
  }

  // Only `authIp` — this route carries no email until AFTER a successful
  // exchange (Security review's own "sso/callback gap named rather than
  // implied away": the unguessable `state` value, R8's >=128-bit-entropy
  // requirement, is what actually protects this endpoint from brute force,
  // not a per-email bucket it has no email to key on).
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "sso-callback", ip);
    return;
  }

  const url = new URL(req.url ?? "/", "https://internal");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    // The IdP sent the browser back with a refusal (RFC 6749 4.1.2.1), e.g.
    // the user is not assigned to the app. Caller-controlled, so truncated.
    const idpError = url.searchParams.get("error");
    if (idpError && state) {
      // eslint-disable-next-line no-console
      console.warn("accounts: sso callback returned an IdP error", { error: idpError.slice(0, 64) });
      try {
        const stateHash = hashOpaqueToken(state).toString("hex");
        const binding = parseCookieValue(req.headers.cookie, ssoBindingCookieName(stateHash));
        if (await ctx.deps.completeOidcLogin.abandon(state, binding)) {
          res.setHeader("set-cookie", serializeClearedSsoBindingCookie(stateHash));
          ctx.metrics.ssoLoginFailures?.add(1, { reason: "idp_error" });
        }
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error("accounts: sso callback could not end the refused attempt", error);
        ctx.metrics.ssoCallbackErrors?.add(1);
      }
    }
    res.writeHead(302, { location: `${ADMIN_LOGIN_ROUTE}?${SSO_ERROR_QUERY_PARAM}=sign_in_failed` });
    res.end();
    return;
  }

  const stateHash = hashOpaqueToken(state).toString("hex");
  const clearBinding = serializeClearedSsoBindingCookie(stateHash);

  try {
    const result = await ctx.deps.completeOidcLogin.execute({
      state,
      authorizationCode: code,
      redirectUri: ctx.deps.oidcRedirectUri,
      browserBinding: parseCookieValue(req.headers.cookie, ssoBindingCookieName(stateHash)),
    });

    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.warn("accounts: sso callback rejected", { reason: result.reason });
      res.writeHead(302, { location: `${ADMIN_LOGIN_ROUTE}?${SSO_ERROR_QUERY_PARAM}=${ssoErrorQueryValue(result.reason)}`, "set-cookie": clearBinding });
      res.end();
      return;
    }

    // eslint-disable-next-line no-console
    console.info("accounts: sso session created", { userId: result.session.userId, tenantId: result.session.tenantId });
    res.writeHead(302, { location: ADMIN_DASHBOARD_ROUTE, "set-cookie": [serializeSessionCookie(result.token, ctx.deps.sessionTtlMs), clearBinding] });
    res.end();
  } catch (error) {
    // A genuine infra failure (Postgres down/slow, or any other rejection
    // this file's `mapUseCaseError` would otherwise turn into a JSON 503) —
    // this route is a real top-level browser navigation, so there is no JSON
    // body to answer with; fold it into the same generic redirect the
    // unrecognized-reason branch above uses, after logging the real cause
    // server-side for diagnosis (mirrors `respondForUseCaseError`'s own
    // "log only the 503-class branch" discipline).
    // eslint-disable-next-line no-console
    console.error("accounts: sso callback failed — use case rejected", error);
    ctx.metrics.ssoCallbackErrors?.add(1);
    res.writeHead(302, { location: `${ADMIN_LOGIN_ROUTE}?${SSO_ERROR_QUERY_PARAM}=sign_in_failed`, "set-cookie": clearBinding });
    res.end();
  }
}
