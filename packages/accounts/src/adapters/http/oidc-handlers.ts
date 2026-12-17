// The four OIDC-config management-plane routes accounts-http-server.ts's
// dispatch wires in (`GET`/`POST`/`PUT /api/accounts/oidc-config`,
// `POST /api/accounts/oidc-config/disable` — spec-sso.md R3-R6). Mirrors
// webhook-handlers.ts's own file shape, helper-per-concern split, and
// error-mapping discipline (see that file's header comment for the
// rationale this one doesn't repeat) — D14 (thin adapter): every CASL check
// already lives in `accounts/app`/`accounts/domain`; these handlers only map
// request-shape -> use-case input and typed error -> status code. No route
// ever accepts a caller-supplied `tenantId` — every route gets it exclusively
// from `resolveAuthenticatedSession`, which reads ONLY the session cookie.
//
// Singular-per-tenant shape (unlike webhook containers, which are many-per-
// tenant and id-addressed): these routes carry no `{id}` path segment —
// `accounts.oidc_config` is `UNIQUE(tenant_id)`, so the session's own
// `tenantId` is the only addressing key any of these four routes needs.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import type { ConfigureOidc } from "../../app/configure-oidc.js";
import type { DisableOidc } from "../../app/disable-oidc.js";
import type { GetOidcConfig } from "../../app/get-oidc-config.js";
import type { UpdateOidcConfig } from "../../app/update-oidc-config.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError, OidcConfigAlreadyExistsError, OidcConfigNotFoundError, OidcDiscoveryError, OidcDomainTakenError, SsoEnforcementNotAllowedError, ValidationError } from "../../domain/errors.js";
import type { OidcConfig } from "../../domain/oidc-config.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  configureOidcRequestSchema,
  updateOidcConfigRequestSchema,
  type ErrorResponse,
  type GetOidcConfigResponse,
  type OidcConfigDto,
  type OidcConfigResponse,
} from "./contract.js";

function toOidcConfigDto(config: OidcConfig): OidcConfigDto {
  return {
    id: config.id,
    issuer: config.issuer,
    clientId: config.clientId,
    allowedEmailDomain: config.allowedEmailDomain,
    ssoEnforced: config.ssoEnforced,
    status: config.status,
    hasBeenUsedSuccessfully: config.hasBeenUsedSuccessfully,
    createdAt: config.createdAt,
    updatedAt: config.updatedAt,
  };
}

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface OidcConfigHandlerDeps {
  configureOidc: Pick<ConfigureOidc, "execute">;
  updateOidcConfig: Pick<UpdateOidcConfig, "execute">;
  disableOidc: Pick<DisableOidc, "execute">;
  getOidcConfig: Pick<GetOidcConfig, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
  /** The SSO callback URL, echoed on `GET /oidc-config` for the setup wizard. */
  oidcRedirectUri?: string;
}

export interface OidcConfigHandlerMetrics {
  /** The SAME `meter.createCounter("knowhow.accounts.rate_limit.rejections")`
   * instance every other handler file's own `*Metrics` carries — one
   * counter, every 429 site increments it, not a per-file duplicate. */
  rateLimitRejections?: Counter;
}

export interface OidcConfigRateLimiters {
  /** `OIDC_CONFIG_TENANT_LIMIT` (rate-limiter.ts) — bounds `ConfigureOidc`/
   * `UpdateOidcConfig`, each of which triggers a real outbound discovery
   * call. `DisableOidc`/`GetOidcConfig` are not gated (no outbound call). */
  oidcConfigTenant: RateLimiter;
}

export interface OidcConfigRouteContext {
  deps: OidcConfigHandlerDeps;
  rateLimiters: OidcConfigRateLimiters;
  metrics: OidcConfigHandlerMetrics;
}

// --- shared helpers (mirrors webhook-handlers.ts's own — see header comment) --

type BodyParseResult = { raw: unknown } | { failure: { status: number; body: ErrorResponse } };

async function readBodyOrFail(req: IncomingMessage): Promise<BodyParseResult> {
  try {
    const raw = await readBoundedJsonBody(req);
    return { raw };
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return { failure: { status: 413, body: { error: "payload_too_large" } } };
    }
    return { failure: { status: 400, body: { error: "invalid_argument" } } };
  }
}

function rejectRateLimited(res: ServerResponse, ctx: OidcConfigRouteContext, route: string, key: string): void {
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
}

function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof OidcDiscoveryError) {
    // R4 — an unreachable/malformed issuer is rejected typed, never silently
    // saved; `field: "issuer"` lets a form-driven caller point the error at
    // the right input, same convention `ValidationError`'s own `field`
    // carries elsewhere in this module.
    return { status: 400, body: { error: "discovery_failed", field: "issuer" } };
  }
  if (error instanceof OidcConfigAlreadyExistsError) {
    return { status: 409, body: { error: "already_exists" } };
  }
  if (error instanceof OidcDomainTakenError) {
    return { status: 409, body: { error: "domain_taken", field: "allowedEmailDomain" } };
  }
  if (error instanceof ValidationError) {
    return { status: 400, body: { error: "invalid_argument", field: error.field } };
  }
  if (error instanceof SsoEnforcementNotAllowedError) {
    // R11 — plan-sso-delivery.md Phase 5's own guard-propagation gap: a
    // typed 400 (not a raw 503), `field: "ssoEnforced"` so a form-driven
    // caller can point the error at the right control, same convention
    // `OidcDiscoveryError`'s own `field: "issuer"` mapping above uses.
    return { status: 400, body: { error: "sso_enforcement_not_allowed", field: "ssoEnforced" } };
  }
  if (error instanceof OidcConfigNotFoundError) {
    return { status: 404, body: { error: "not_found" } };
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

/** Audit trail for domain-squatting attempts and mistakes. */
function logRefusedDomainClaim(error: unknown, session: AuthenticatedSession, domain: string): void {
  if (error instanceof OidcDomainTakenError || (error instanceof ValidationError && error.field === "allowedEmailDomain")) {
    // eslint-disable-next-line no-console
    console.warn("accounts: OIDC domain claim refused", { userId: session.userId, tenantId: session.tenantId, domain });
  }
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

// --- GET /api/accounts/oidc-config -------------------------------------------

export async function handleGetOidcConfig(req: IncomingMessage, res: ServerResponse, ctx: OidcConfigRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "oidc-config");
  if (session === undefined) {
    return;
  }

  try {
    const config = await ctx.deps.getOidcConfig.execute({ actingRole: session.role, tenantId: session.tenantId });
    const responseBody: GetOidcConfigResponse = { oidcConfig: config ? toOidcConfigDto(config) : null, redirectUri: ctx.deps.oidcRedirectUri };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "oidc-config", error);
  }
}

// --- POST /api/accounts/oidc-config -------------------------------------------

export async function handleConfigureOidc(req: IncomingMessage, res: ServerResponse, ctx: OidcConfigRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "oidc-config");
  if (session === undefined) {
    return;
  }

  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.oidcConfigTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, "oidc-config", tenantKey);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = configureOidcRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const config = await ctx.deps.configureOidc.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      issuer: validation.data.issuer,
      clientId: validation.data.clientId,
      clientSecret: validation.data.clientSecret,
      allowedEmailDomain: validation.data.allowedEmailDomain,
    });

    // The client secret is deliberately NOT logged — same "shown once,
    // never logged" discipline handleIssueWebhookToken's own comment states.
    // eslint-disable-next-line no-console
    console.info("accounts: OIDC configured", { tenantId: session.tenantId, userId: session.userId, issuer: config.issuer });

    const responseBody: OidcConfigResponse = { oidcConfig: toOidcConfigDto(config) };
    sendJson(res, 201, responseBody);
  } catch (error) {
    logRefusedDomainClaim(error, session, validation.data.allowedEmailDomain);
    respondForUseCaseError(res, "oidc-config", error);
  }
}

// --- PUT /api/accounts/oidc-config --------------------------------------------

export async function handleUpdateOidcConfig(req: IncomingMessage, res: ServerResponse, ctx: OidcConfigRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "oidc-config");
  if (session === undefined) {
    return;
  }

  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.oidcConfigTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, "oidc-config", tenantKey);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = updateOidcConfigRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const config = await ctx.deps.updateOidcConfig.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      issuer: validation.data.issuer,
      clientId: validation.data.clientId,
      clientSecret: validation.data.clientSecret,
      allowedEmailDomain: validation.data.allowedEmailDomain,
      // plan-sso-delivery.md Phase 5 — the first phase where
      // `hasBeenUsedSuccessfully` can ever actually become `true` (via a
      // completed login round trip), and so the first phase where this
      // field's own R11 guard is genuinely exercisable end to end.
      // Omitted (not just `undefined`-vs-`false`) leaves the stored value
      // unchanged (UpdateOidcConfigInput's own doc comment).
      ssoEnforced: validation.data.ssoEnforced,
    });

    // eslint-disable-next-line no-console
    console.info("accounts: OIDC config updated", {
      tenantId: session.tenantId,
      userId: session.userId,
      issuer: config.issuer,
      ssoEnforced: config.ssoEnforced,
      // Whether one was sent, never the secret itself.
      clientSecretSubmitted: validation.data.clientSecret !== undefined,
    });

    const responseBody: OidcConfigResponse = { oidcConfig: toOidcConfigDto(config) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    logRefusedDomainClaim(error, session, validation.data.allowedEmailDomain);
    respondForUseCaseError(res, "oidc-config", error);
  }
}

// --- POST /api/accounts/oidc-config/disable -----------------------------------

export async function handleDisableOidc(req: IncomingMessage, res: ServerResponse, ctx: OidcConfigRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "oidc-config");
  if (session === undefined) {
    return;
  }

  try {
    await ctx.deps.disableOidc.execute({ actingRole: session.role, tenantId: session.tenantId });

    // eslint-disable-next-line no-console
    console.info("accounts: OIDC config disabled", { tenantId: session.tenantId, userId: session.userId });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "oidc-config", error);
  }
}
