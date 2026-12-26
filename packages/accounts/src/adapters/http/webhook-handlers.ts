// The six webhook management-plane routes accounts-http-server.ts's dispatch
// wires in (`POST /webhook-containers`, `PUT /webhook-containers/{id}`,
// `POST /webhook-containers/{id}/disable`, `POST /webhook-tokens`,
// `GET /webhook-tokens`, `DELETE /webhook-tokens/{id}`) — closes a gap an
// independent audit of the webhook connector delivery found: the six
// accounts/app wrapper use cases (create/update/disable-webhook-container,
// issue/list/revoke-webhook-token) existed with full unit coverage but were
// never wired to any actual HTTP route, so spec-webhook-connector.md's
// Testing plan Acceptance scenario 2 (a real `400 validation_failed` HTTP
// response) was unbuilt and unverifiable at the transport layer.
//
// D14 (thin adapter, same discipline as every other handler file in this
// directory): every CASL check already lives in `accounts/app`/
// `accounts/domain` — these handlers only map request-shape -> use-case
// input and typed error -> status code; no route here inspects
// `session.role` itself. No route ever accepts a caller-supplied `tenantId`
// — every session-auth route below gets it exclusively from
// `resolveAuthenticatedSession` (auth-handlers.ts), which reads ONLY the
// session cookie.
//
// Error taxonomy (spec-webhook-connector.md "Management-call error
// taxonomy"): "these calls carry no taxonomy of their own — they reuse
// accounts/adapters/http's existing shared error contract verbatim." The one
// wrinkle that section didn't spell out: `connectors/webhook`'s own
// `ValidationError`/`WebhookContainerNotFoundError` (domain/errors.ts's own
// header comment: "mirrors packages/accounts/src/domain/errors.ts's
// ValidationError shape exactly — NOT imported from there... this module
// only needs to carry the right shape... for that later mapping") are a
// DIFFERENT class from accounts/domain's own `ValidationError` — this file's
// `mapUseCaseError` is where that later mapping actually happens, checking
// both modules' error classes against the SAME response shape
// member-handlers.ts's own `mapUseCaseError` already produces for its
// `ValidationError`/`ForbiddenError` cases, so the wire contract is
// byte-for-byte the one the spec names, even though two different classes
// feed it.
//
// Mirrors api-key-handlers.ts's own file shape, helper-per-concern split,
// and error-mapping discipline — see that file's header comment for the
// rationale this one doesn't repeat.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import { sanitizeLastError, ValidationError as WebhookValidationError, WebhookContainerNotFoundError } from "@knowhow/connectors-webhook";
import type { WebhookContainer } from "@knowhow/connectors-webhook";
import type { WebhookTokenSummary } from "@knowhow/identity";

import type { CreateAccountWebhookContainer } from "../../app/create-webhook-container.js";
import type { DisableAccountWebhookContainer } from "../../app/disable-webhook-container.js";
import type { GetAccountWebhookContainerHealth } from "../../app/get-webhook-container-health.js";
import type { IssueWebhookToken } from "../../app/issue-webhook-token.js";
import type { ListWebhookTokens } from "../../app/list-webhook-tokens.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { RevokeWebhookToken } from "../../app/revoke-webhook-token.js";
import type { UpdateAccountWebhookContainer } from "../../app/update-webhook-container.js";
import { ForbiddenError } from "../../domain/errors.js";
import { defineAbilityFor } from "../../domain/authorization.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  createWebhookContainerRequestSchema,
  issueWebhookTokenRequestSchema,
  updateWebhookContainerRequestSchema,
  type ErrorResponse,
  type IssueWebhookTokenResponse,
  type ListWebhookTokensResponse,
  type WebhookContainerDto,
  type WebhookContainerHealthResponse,
  type WebhookContainerResponse,
  type WebhookTokenDto,
} from "./contract.js";

/** spec-webhook-connector.md "Deletion correctness" — the explicit-delete-
 * only limitation, surfaced at container-creation time per that section's
 * normative "(a) at container creation" requirement (one of three places the
 * spec requires this stated; the other two are the container health surface
 * and tenant-facing docs, neither this file's concern). Reproduced here
 * verbatim from the spec's own wording rather than paraphrased, so the two
 * never drift silently. */
export const WEBHOOK_DELETION_LIMITATION_MESSAGE =
  'Deletions are detected only when your automation sends an explicit delete-shaped event (eventTypePath resolving to "delete"). Anything removed upstream with no automation wired to notice it stays indexed and searchable indefinitely.';

function toWebhookContainerDto(container: WebhookContainer): WebhookContainerDto {
  return {
    id: container.id,
    name: container.name,
    fieldMapping: { ...container.fieldMapping },
    format: container.format,
    scopes: [...container.scopes],
    trustTier: container.trustTier,
    sensitivity: container.sensitivity,
    status: container.status,
    createdAt: container.createdAt,
    updatedAt: container.updatedAt,
    deletionLimitation: WEBHOOK_DELETION_LIMITATION_MESSAGE,
    // plan-webhook-completion.md Phase 2 — never the secret/ciphertext
    // itself, only whether one is configured.
    hasSigningSecret: container.signingSecretCiphertext !== null,
    // plan-webhook-completion.md Phase 4 — surfaced directly from the entity
    // (these four live on webhook_container itself, unlike the health
    // surface's reconciliationQuarantinedCount, which is composed at read
    // time from a different table — see WebhookContainerHealthDto's own doc
    // comment).
    fullSyncEnabled: container.fullSyncEnabled,
    lastReconciliationAt: container.lastReconciliationAt,
    lastReconciliationDeletedCount: container.lastReconciliationDeletedCount,
    // Same read-boundary redaction as lastError elsewhere (Decision 3) —
    // this field is written from raw indexing/DeleteDocument error messages
    // (deliver-manifest-reconciliations.ts), never pre-sanitized at write time.
    lastReconciliationError: sanitizeLastError(container.lastReconciliationError),
  };
}

function toWebhookTokenDto(summary: WebhookTokenSummary): WebhookTokenDto {
  return {
    id: summary.id,
    containerId: summary.containerId,
    status: summary.status,
    createdAt: summary.createdAt,
    lastUsedAt: summary.lastUsedAt,
  };
}

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface WebhookHandlerDeps {
  createAccountWebhookContainer: Pick<CreateAccountWebhookContainer, "execute">;
  updateAccountWebhookContainer: Pick<UpdateAccountWebhookContainer, "execute">;
  disableAccountWebhookContainer: Pick<DisableAccountWebhookContainer, "execute">;
  issueAccountWebhookToken: Pick<IssueWebhookToken, "execute">;
  listAccountWebhookTokens: Pick<ListWebhookTokens, "execute">;
  revokeAccountWebhookToken: Pick<RevokeWebhookToken, "execute">;
  getAccountWebhookContainerHealth: Pick<GetAccountWebhookContainerHealth, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface WebhookHandlerMetrics {
  /** The SAME `meter.createCounter("knowhow.accounts.rate_limit.rejections")`
   * instance every other handler file's own `*Metrics` carries (created once
   * by accounts-http-server.ts's `createAccountsServer`) — one counter,
   * every 429 site increments it, not a per-file duplicate. */
  rateLimitRejections?: Counter;
}

export interface WebhookRateLimiters {
  /** Issuance bucketed per tenant, same shape as `api-key-handlers.ts`'s own
   * `apiKeyIssueTenant` — bounding token-issuance from a hijacked admin
   * session. */
  webhookTokenIssueTenant: RateLimiter;
}

export interface WebhookRouteContext {
  deps: WebhookHandlerDeps;
  rateLimiters: WebhookRateLimiters;
  metrics: WebhookHandlerMetrics;
}

// --- shared helpers (mirrors api-key-handlers.ts's own — see header comment) --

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

function rejectRateLimited(res: ServerResponse, ctx: WebhookRouteContext, route: string, key: string): void {
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
}

/**
 * See this file's header comment for why TWO different `ValidationError`
 * classes (accounts/domain's own is never thrown by these six use cases, but
 * checking for it too costs nothing and keeps this mapper structurally
 * identical to member-handlers.ts's) feed the SAME `400 validation_failed`
 * row.
 */
function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
  if (error instanceof WebhookValidationError) {
    return { status: 400, body: { error: "validation_failed", field: error.field } };
  }
  if (error instanceof WebhookContainerNotFoundError) {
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

// --- POST /api/accounts/webhook-containers ----------------------------------

export async function handleCreateWebhookContainer(req: IncomingMessage, res: ServerResponse, ctx: WebhookRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "webhook-containers");
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = createWebhookContainerRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const container = await ctx.deps.createAccountWebhookContainer.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      name: validation.data.name,
      fieldMapping: validation.data.fieldMapping,
      format: validation.data.format,
      scopes: validation.data.scopes,
      // Write-time defaults (spec "Container config": "Trust default: 3
      // ... Sensitivity defaults to internal") — applied HERE, the one place
      // in the whole delivery a caller can omit them; every use case below
      // this boundary requires both fields (no fallback of its own).
      trustTier: validation.data.trustTier ?? 3,
      sensitivity: validation.data.sensitivity ?? "internal",
      signingSecret: validation.data.signingSecret,
      signingHeaderName: validation.data.signingHeaderName,
      signingToleranceSeconds: validation.data.signingToleranceSeconds,
      fullSyncEnabled: validation.data.fullSyncEnabled,
    });

    const responseBody: WebhookContainerResponse = { webhookContainer: toWebhookContainerDto(container) };
    sendJson(res, 201, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "webhook-containers", error);
  }
}

// --- PUT /api/accounts/webhook-containers/{id} -------------------------------

export async function handleUpdateWebhookContainer(req: IncomingMessage, res: ServerResponse, ctx: WebhookRouteContext, containerId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "webhook-containers");
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = updateWebhookContainerRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const container = await ctx.deps.updateAccountWebhookContainer.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      id: containerId,
      name: validation.data.name,
      fieldMapping: validation.data.fieldMapping,
      format: validation.data.format,
      scopes: validation.data.scopes,
      // NO fallback here — WebhookContainerAdmin.update is a full
      // replacement (see updateWebhookContainerRequestSchema's own doc
      // comment); trustTier/sensitivity are required by the schema above,
      // so a caller that omits them already failed validation.
      trustTier: validation.data.trustTier,
      sensitivity: validation.data.sensitivity,
      signingSecret: validation.data.signingSecret,
      signingHeaderName: validation.data.signingHeaderName,
      signingToleranceSeconds: validation.data.signingToleranceSeconds,
      clearSigningSecret: validation.data.clearSigningSecret,
      fullSyncEnabled: validation.data.fullSyncEnabled,
    });

    const responseBody: WebhookContainerResponse = { webhookContainer: toWebhookContainerDto(container) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "webhook-containers", error);
  }
}

// --- POST /api/accounts/webhook-containers/{id}/disable ----------------------

export async function handleDisableWebhookContainer(req: IncomingMessage, res: ServerResponse, ctx: WebhookRouteContext, containerId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "webhook-containers");
  if (session === undefined) {
    return;
  }

  try {
    // Idempotent (WebhookContainerAdmin.disable's own doc comment) — an
    // already-disabled container still succeeds; a never-existed id is the
    // one case that DOES throw (WebhookContainerNotFoundError -> 404), since
    // unlike disable-on-an-existing-row there is no row to have already
    // reached the target state.
    await ctx.deps.disableAccountWebhookContainer.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      id: containerId,
    });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "webhook-containers", error);
  }
}

// --- POST /api/accounts/webhook-tokens ----------------------------------------

export async function handleIssueWebhookToken(req: IncomingMessage, res: ServerResponse, ctx: WebhookRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "webhook-tokens");
  if (session === undefined) {
    return;
  }

  // Before the per-tenant bucket: a refused member must not drain the admin's tokens.
  if (!defineAbilityFor(session.role).can("manage", "WebhookToken")) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return;
  }
  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.webhookTokenIssueTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, "webhook-tokens", tenantKey);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = issueWebhookTokenRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    const issued = await ctx.deps.issueAccountWebhookToken.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      containerId: validation.data.containerId,
    });

    // The raw token is deliberately NOT logged (same rule
    // api-key-handlers.ts's own `handleIssueApiKey` follows) — only
    // `id`/`containerId`.
    // eslint-disable-next-line no-console
    console.info("accounts: webhook token issued", { tokenId: issued.id, containerId: issued.containerId });

    const responseBody: IssueWebhookTokenResponse = { id: issued.id, token: issued.token, containerId: issued.containerId };
    sendJson(res, 201, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "webhook-tokens", error);
  }
}

// --- GET /api/accounts/webhook-tokens -----------------------------------------

export async function handleListWebhookTokens(req: IncomingMessage, res: ServerResponse, ctx: WebhookRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "webhook-tokens");
  if (session === undefined) {
    return;
  }

  try {
    const summaries = await ctx.deps.listAccountWebhookTokens.execute({ actingRole: session.role, tenantId: session.tenantId });
    const responseBody: ListWebhookTokensResponse = { webhookTokens: summaries.map(toWebhookTokenDto) };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "webhook-tokens", error);
  }
}

// --- DELETE /api/accounts/webhook-tokens/{id} ---------------------------------

export async function handleRevokeWebhookToken(req: IncomingMessage, res: ServerResponse, ctx: WebhookRouteContext, tokenId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "webhook-tokens");
  if (session === undefined) {
    return;
  }

  try {
    // Idempotent (WebhookTokenRevoker.revoke's own doc comment) — an
    // unknown or already-revoked tokenId still resolves `void` and this
    // route still answers `204`, same as handleRevokeApiKey.
    await ctx.deps.revokeAccountWebhookToken.execute({ actingRole: session.role, tenantId: session.tenantId, tokenId });

    // eslint-disable-next-line no-console
    console.info("accounts: webhook token revoked", { tokenId });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "webhook-tokens", error);
  }
}

// --- GET /api/accounts/webhook-containers/{id}/health -------------------------

export async function handleGetWebhookContainerHealth(req: IncomingMessage, res: ServerResponse, ctx: WebhookRouteContext, containerId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession, "webhook-containers");
  if (session === undefined) {
    return;
  }

  try {
    const health = await ctx.deps.getAccountWebhookContainerHealth.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      containerId,
    });

    if (health === null) {
      sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
      return;
    }

    const responseBody: WebhookContainerHealthResponse = { webhookContainerHealth: health };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "webhook-containers", error);
  }
}
