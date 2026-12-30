// SSO routes. The open repo owns all HTTP (CSRF posture, cookies, rate limits, CASL, sessions); the SSO plugin
// only answers port calls and never sees a request or response. With no plugin loaded the ports are the no-op
// pair, so these routes answer exactly as a password-only server: login-method says "password", the callback
// bounces to the login page with a generic error, config reads say "not available".
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import type { CompleteSsoLogin } from "../../app/complete-sso-login.js";
import type { ResolveLoginMethod } from "../../app/resolve-login-method.js";
import type { ConfigureSso, DisableSso, GetSsoConfig, UpdateSsoConfig } from "../../app/sso-config.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { defineAbilityFor } from "../../domain/authorization.js";
import { ForbiddenError } from "../../domain/errors.js";
import { hashOpaqueToken } from "../../domain/hash-token.js";
import { logSafeKey } from "./rate-limit-log.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import { emitExplicitAuditEvent, type AuditCapture } from "./audit-capture.js";
import { clientIpFrom } from "./client-ip.js";
import {
  ssoConfigRequestSchema,
  SSO_ERROR_QUERY_PARAM,
  updateSsoConfigRequestSchema,
  type ErrorResponse,
  type GetSsoConfigResponse,
  type LoginMethodResponse,
  type SsoConfigDto,
  type SsoConfigResponse,
} from "./contract.js";
import { parseCookieValue, serializeClearedSsoBindingCookie, serializeSessionCookie, serializeSsoBindingCookie, ssoBindingCookieName } from "./session-cookie.js";

const BINDING_STATE_HASH = /^[0-9a-f]{16,64}$/;
const BINDING_SECRET = /^[A-Za-z0-9._~-]{1,512}$/;
const CALLBACK_PATH = "/api/accounts/sso/callback";
const ADMIN_DASHBOARD_ROUTE = "/admin";
const ADMIN_LOGIN_ROUTE = "/admin/login";

export interface SsoRouteContext {
  deps: {
    resolveLoginMethod: Pick<ResolveLoginMethod, "execute">;
    completeSsoLogin: Pick<CompleteSsoLogin, "execute" | "abandon">;
    getSsoConfig: Pick<GetSsoConfig, "execute">;
    configureSso: Pick<ConfigureSso, "execute">;
    updateSsoConfig: Pick<UpdateSsoConfig, "execute">;
    disableSso: Pick<DisableSso, "execute">;
    resolveSession: Pick<ResolveSession, "execute">;
    /** https base the IdP redirects back to; null when unset (then SSO cannot start). */
    redirectBaseUrl: string | null;
    /** False when no plugin is loaded: config writes answer 404 `sso_unavailable`. */
    available: boolean;
    sessionTtlMs: number;
    trustedProxyHops: number;
    /** Set only when an audit plugin is installed: a successful callback emits `auth.sso_login`. */
    auditCapture?: AuditCapture;
  };
  rateLimiters: { authIp: RateLimiter; ssoConfigTenant: RateLimiter; loginMethodIp: RateLimiter; loginMethodEmail: RateLimiter };
  metrics: { rateLimitRejections?: Counter; ssoLoginFailures?: Counter; ssoCallbackErrors?: Counter };
}

function redirectUri(ctx: SsoRouteContext): string | undefined {
  return ctx.deps.redirectBaseUrl === null ? undefined : `${ctx.deps.redirectBaseUrl.replace(/\/+$/, "")}${CALLBACK_PATH}`;
}

function rejectRateLimited(res: ServerResponse, ctx: SsoRouteContext, route: string, key: string): void {
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key: logSafeKey(key) });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
}

function toDto(c: { id: string; issuer: string; clientId: string; allowedEmailDomain: string; groupsClaim?: string; ssoEnforced: boolean; status: "active" | "disabled"; hasBeenUsedSuccessfully: boolean; createdAt: string; updatedAt: string }): SsoConfigDto {
  return {
    id: c.id,
    issuer: c.issuer,
    clientId: c.clientId,
    allowedEmailDomain: c.allowedEmailDomain,
    ...(c.groupsClaim === undefined ? {} : { groupsClaim: c.groupsClaim }),
    ssoEnforced: c.ssoEnforced,
    status: c.status,
    hasBeenUsedSuccessfully: c.hasBeenUsedSuccessfully,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

const REASON_STATUS = {
  already_exists: 409,
  domain_taken: 409,
  not_found: 404,
  discovery_failed: 400,
  invalid_domain: 400,
  enforcement_not_allowed: 409,
  unavailable: 503,
} as const;

const REASON_STATUS_BY_NAME: ReadonlyMap<string, number> = new Map(Object.entries(REASON_STATUS));

function sendFailure(res: ServerResponse, ctx: SsoRouteContext, reason: keyof typeof REASON_STATUS): void {
  if (reason === "unavailable" && !ctx.deps.available) {
    sendJson(res, 404, { error: "sso_unavailable" } satisfies ErrorResponse);
    return;
  }
  // A plugin built against a newer reason list must not make writeHead throw on an undefined status.
  const status = REASON_STATUS_BY_NAME.get(reason);
  sendJson(res, status ?? 503, { error: status === undefined ? "unavailable" : reason } satisfies ErrorResponse);
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    throw error;
  }
}

/** Runs a use case, mapping the two typed errors it can raise; anything else is a genuine 503. */
async function guarded<T>(res: ServerResponse, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ForbiddenError) {
      sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    } else {
      // eslint-disable-next-line no-console
      console.error("accounts: sso route failed", error);
      sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
    }
    return undefined;
  }
}

async function readJson(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
  try {
    // An empty body reads as undefined, which callers take to mean "already answered": map it to null so the schema answers 400.
    return (await readBoundedJsonBody(req)) ?? null;
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: "payload_too_large" } satisfies ErrorResponse);
    } else {
      sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    }
    return undefined;
  }
}

// --- GET /api/accounts/login-method?email= ------------------------------------

/** Discovery has its own buckets: the form calls it before every POST /login, which draws from authIp/authEmail. */
function consumeLoginMethodBuckets(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext, email: string): boolean {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.loginMethodIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "login-method", ip);
    return false;
  }
  // Keyed by client IP plus email (`email:<ip>:<email>`, not per email alone): an email-only bucket could be drained by anyone, which would 429 the victim's discovery.
  const emailKey = `email:${ip}:${email}`;
  if (!ctx.rateLimiters.loginMethodEmail.tryConsume(emailKey)) {
    rejectRateLimited(res, ctx, "login-method", emailKey);
    return false;
  }
  return true;
}

/** The binding cookie of an `sso` answer, or undefined when the answer is not an `sso` one or the binding is outside the contract. */
function ssoBindingCookie(result: Awaited<ReturnType<ResolveLoginMethod["execute"]>>): string | undefined {
  const binding = result.method === "sso" ? result.browserBinding : undefined;
  if (typeof binding?.stateHash === "string" && BINDING_STATE_HASH.test(binding.stateHash) && typeof binding.secret === "string" && BINDING_SECRET.test(binding.secret)) {
    return serializeSsoBindingCookie(binding.stateHash, binding.secret);
  }
  return undefined;
}

export async function handleLoginMethod(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<void> {
  const url = new URL(req.url ?? "/", "https://internal");
  const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
  // 254 is the longest valid address (RFC 5321); longer input never reaches the rate-limit key or the plugin.
  if (email === "" || email.length > 254) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  if (!consumeLoginMethodBuckets(req, res, ctx, email)) {
    return;
  }

  const uri = redirectUri(ctx);
  // Without a plugin or a redirect base SSO cannot start; the answer is the password form.
  const result = uri === undefined || !ctx.deps.available ? ({ method: "password" } as const) : await ctx.deps.resolveLoginMethod.execute({ email, redirectUri: uri });
  const cookie = ssoBindingCookie(result);
  // The cookie name and value come from the plugin: anything outside the contract answers as the password form.
  // Optional chaining: a plugin answering `sso` without a binding object must read as the password form, not throw.
  // typeof checks: RegExp.test coerces `undefined` to the string "undefined", which BINDING_SECRET accepts.
  if (result.method === "sso" && cookie !== undefined) {
    // The binding secret goes in the cookie only, never in the body.
    res.setHeader("set-cookie", cookie);
    res.setHeader("cache-control", "no-store");
    const { startUrl, passwordAllowed } = result;
    sendJson(res, 200, { method: "sso", startUrl, passwordAllowed } satisfies LoginMethodResponse);
    return;
  }
  sendJson(res, 200, { method: "password" } satisfies LoginMethodResponse);
}

// --- GET /api/accounts/sso/callback -------------------------------------------

type FailureReason = "idp_unavailable" | "domain_not_allowed" | "email_not_verified" | "invalid_or_expired_attempt" | "binding_mismatch" | "unauthenticated";

/** The three named copies pass through; every other reason folds into one generic value. */
function ssoErrorValue(reason: FailureReason): string {
  return reason === "idp_unavailable" || reason === "domain_not_allowed" || reason === "email_not_verified" ? reason : "sign_in_failed";
}

// The callback URL carries code/state: keep it out of caches and out of any Referer the next page sends.
const CALLBACK_REDIRECT_HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;

function redirectToLogin(res: ServerResponse, errorValue: string, cookies: string[] = []): void {
  res.writeHead(302, { ...CALLBACK_REDIRECT_HEADERS, location: `${ADMIN_LOGIN_ROUTE}?${SSO_ERROR_QUERY_PARAM}=${errorValue}`, ...(cookies.length > 0 ? { "set-cookie": cookies } : {}) });
  res.end();
}

async function abandonRefusedAttempt(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext, state: string, idpError: string): Promise<void> {
  // eslint-disable-next-line no-console
  console.warn("accounts: sso callback returned an IdP error", { error: idpError.slice(0, 64) });
  const stateHash = hashOpaqueToken(state).toString("hex");
  const binding = parseCookieValue(req.headers.cookie, ssoBindingCookieName(stateHash)) ?? null;
  try {
    // Matched attempts are real IdP refusals; unmatched ones (expired, bad binding, forged state) are counted apart so neither hides the other.
    const matched = await ctx.deps.completeSsoLogin.abandon({ state, browserBinding: binding });
    ctx.metrics.ssoLoginFailures?.add(1, { reason: matched ? "idp_error" : "idp_error_unmatched" });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error("accounts: sso callback could not end the refused attempt", error);
    ctx.metrics.ssoCallbackErrors?.add(1);
  }
  redirectToLogin(res, "sign_in_failed", [serializeClearedSsoBindingCookie(stateHash)]);
}

/** The callback's code, state and redirect URI, or undefined once a refusal or a malformed callback has been answered. */
async function readCallback(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<{ code: string; state: string; uri: string } | undefined> {
  const uri = redirectUri(ctx);
  const url = new URL(req.url ?? "/", "https://internal");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (code && state && uri !== undefined) return { code, state, uri };
  // The IdP sent the browser back with a refusal (RFC 6749 4.1.2.1), or this is not a real callback. Caller-controlled, so truncated.
  const idpError = url.searchParams.get("error");
  if (idpError && state) await abandonRefusedAttempt(req, res, ctx, state, idpError);
  else redirectToLogin(res, "sign_in_failed");
  return undefined;
}

/** The session carries no role, so it is resolved once more for the event; a failure here only means no event. */
async function emitSsoLogin(req: IncomingMessage, ctx: SsoRouteContext, token: string): Promise<void> {
  if (ctx.deps.auditCapture === undefined) return;
  try {
    const resolved = await ctx.deps.resolveSession.execute({ token });
    if (resolved.ok) emitExplicitAuditEvent(ctx.deps.auditCapture, req, { userId: resolved.userId, tenantId: resolved.tenantId, role: resolved.role }, "auth.sso_login", 302);
  } catch {
    // an audit gap, counted nowhere on the host: the request has already been answered
  }
}

export async function handleSsoCallback(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<void> {
  const ip = clientIpFrom(req, ctx.deps.trustedProxyHops);
  if (!ctx.rateLimiters.authIp.tryConsume(ip)) {
    rejectRateLimited(res, ctx, "sso-callback", ip);
    return;
  }
  if (!ctx.deps.available) {
    // No plugin: nothing can have started an attempt, so there is nothing to complete or abandon.
    redirectToLogin(res, "sign_in_failed");
    return;
  }
  const callback = await readCallback(req, res, ctx);
  if (callback === undefined) return;
  const { code, state, uri } = callback;

  const stateHash = hashOpaqueToken(state).toString("hex");
  const clearBinding = serializeClearedSsoBindingCookie(stateHash);
  try {
    const result = await ctx.deps.completeSsoLogin.execute({
      state,
      authorizationCode: code,
      redirectUri: uri,
      browserBinding: parseCookieValue(req.headers.cookie, ssoBindingCookieName(stateHash)) ?? null,
    });
    if (!result.ok) {
      // eslint-disable-next-line no-console
      console.warn("accounts: sso callback rejected", { reason: result.reason });
      redirectToLogin(res, ssoErrorValue(result.reason), [clearBinding]);
      return;
    }
    // eslint-disable-next-line no-console
    console.info("accounts: sso session created", { userId: result.session.userId, tenantId: result.session.tenantId });
    res.writeHead(302, { ...CALLBACK_REDIRECT_HEADERS, location: ADMIN_DASHBOARD_ROUTE, "set-cookie": [serializeSessionCookie(result.token, ctx.deps.sessionTtlMs), clearBinding] });
    res.end();
    await emitSsoLogin(req, ctx, result.token);
  } catch (error) {
    // A real top-level navigation: no JSON to answer with, so fold an infra failure into the generic redirect.
    // eslint-disable-next-line no-console
    console.error("accounts: sso callback failed", error);
    ctx.metrics.ssoCallbackErrors?.add(1);
    redirectToLogin(res, "sign_in_failed", [clearBinding]);
  }
}

// --- /api/accounts/sso-config -------------------------------------------------

export async function handleGetSsoConfig(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }
  const result = await guarded(res, () => ctx.deps.getSsoConfig.execute({ actingRole: session.role, tenantId: session.tenantId }));
  if (result === undefined) {
    return;
  }
  if (!result.ok) {
    sendFailure(res, ctx, result.reason);
    return;
  }
  sendJson(res, 200, { config: result.config ? toDto(result.config) : null, available: ctx.deps.available, redirectUri: redirectUri(ctx) } satisfies GetSsoConfigResponse);
}

type ConfigRoute = "configure" | "update";

function admitWrite(res: ServerResponse, ctx: SsoRouteContext, session: AuthenticatedSession): boolean {
  // Before the shared per-tenant bucket: otherwise any member's refused writes would drain the admin's tokens (one refill per hour).
  if (!defineAbilityFor(session.role).can("manage", "SsoConfig")) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return false;
  }
  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.ssoConfigTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, "sso-config", tenantKey);
    return false;
  }
  return true;
}

async function handleWrite(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext, route: ConfigRoute): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }
  if (!admitWrite(res, ctx, session)) {
    return;
  }
  const raw = await readJson(req, res);
  if (raw === undefined) {
    return;
  }
  const validation = (route === "configure" ? ssoConfigRequestSchema : updateSsoConfigRequestSchema).safeParse(raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  const base = { actingRole: session.role, tenantId: session.tenantId, ...validation.data };
  const result = await guarded(res, () =>
    route === "configure" ? ctx.deps.configureSso.execute(base) : ctx.deps.updateSsoConfig.execute(base),
  );
  if (result === undefined) {
    return;
  }
  if (!result.ok) {
    if (result.reason === "domain_taken") {
      // eslint-disable-next-line no-console
      console.warn("accounts: SSO domain claim refused", { userId: session.userId, tenantId: session.tenantId });
    }
    sendFailure(res, ctx, result.reason);
    return;
  }
  // The client secret is never logged. groupsClaimSet (a boolean) makes a silent clear-on-PUT visible to operators.
  // eslint-disable-next-line no-console
  console.info(`accounts: SSO ${route}d`, { tenantId: session.tenantId, userId: session.userId, issuer: result.config.issuer, groupsClaimSet: result.config.groupsClaim !== undefined });
  sendJson(res, route === "configure" ? 201 : 200, { config: toDto(result.config) } satisfies SsoConfigResponse);
}

export const handleConfigureSso = (req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<void> => handleWrite(req, res, ctx, "configure");
export const handleUpdateSsoConfig = (req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<void> => handleWrite(req, res, ctx, "update");

export async function handleDisableSso(req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx);
  if (session === undefined) {
    return;
  }
  const result = await guarded(res, () => ctx.deps.disableSso.execute({ actingRole: session.role, tenantId: session.tenantId }));
  if (result === undefined) {
    return;
  }
  if (!result.ok) {
    sendFailure(res, ctx, result.reason);
    return;
  }
  // eslint-disable-next-line no-console
  console.info("accounts: SSO disabled", { tenantId: session.tenantId, userId: session.userId });
  res.writeHead(204);
  res.end();
}

/** Mounted unconditionally (no plugin means the no-op ports answer). Returns true when a route matched. */
export async function routeSsoRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: SsoRouteContext): Promise<boolean> {
  const handler = pickHandler(url.pathname, method);
  if (handler === undefined) {
    return false;
  }
  await handler(req, res, ctx);
  return true;
}

// eslint-disable-next-line no-unused-vars -- parameter names in a function type
type Handler = (req: IncomingMessage, res: ServerResponse, ctx: SsoRouteContext) => Promise<void>;

const ROUTES: ReadonlyMap<string, ReadonlyMap<string, Handler>> = new Map([
  ["/api/accounts/login-method", new Map([["GET", handleLoginMethod]])],
  [CALLBACK_PATH, new Map([["GET", handleSsoCallback]])],
  ["/api/accounts/sso-config", new Map([["GET", handleGetSsoConfig], ["POST", handleConfigureSso], ["PUT", handleUpdateSsoConfig]])],
  ["/api/accounts/sso-config/disable", new Map([["POST", handleDisableSso]])],
]);

function pickHandler(pathname: string, method: string): Handler | undefined {
  return ROUTES.get(pathname)?.get(method);
}
