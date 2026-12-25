// docs/plans/plan-management-plane.md WP5: the three API-key routes
// (`GET /api-keys`, `POST /api-keys`, `DELETE /api-keys/{keyId}`)
// accounts-http-server.ts's dispatch wires in, wrapping
// `ListAccountApiKeys`/`IssueAccountApiKey`/`RevokeAccountApiKey`. D14 (thin
// adapter): every CASL check already lives in `accounts/app`/
// `accounts/domain` — these handlers only map request-shape -> use-case
// input and typed error -> status code; no route here inspects
// `session.role` itself (a `member`-role caller gets `403` purely because
// the real/faked use case throws `ForbiddenError`).
//
// The raw shown-once key (identity's `IssuedApiKey.token`) appears ONLY in
// `POST /api-keys`'s response body — never logged, never echoed by
// `GET /api-keys` (`ApiKeySummary` carries no token/hash field to begin
// with). `GET /api-keys` maps `ApiKeySummary` -> `ApiKeyDto` field-by-field,
// dropping `tenantId` (never caller-supplied, redundant with the session)
// and never forwarding a hash field (there isn't one to forward).
//
// Mirrors member-handlers.ts's own file shape, helper-per-concern split,
// and error-mapping discipline — see that file's header comment for the
// rationale this one doesn't repeat. This file keeps its own local copies
// of the small helpers (`readBodyOrFail`, `rejectRateLimited`, the error
// mapper) rather than reaching into a sibling file's unexported internals —
// only `resolveAuthenticatedSession`/`AuthenticatedSession` are shared, per
// auth-handlers.ts's own header comment naming them as the intended reuse
// point for every session-auth route in the module.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import type { IssueAccountApiKey } from "../../app/issue-api-key.js";
import type { ListAccountApiKeys } from "../../app/list-api-keys.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { RevokeAccountApiKey } from "../../app/revoke-api-key.js";
import { normalizeDefaultScopes } from "@knowhow/identity";
import { ForbiddenError } from "../../domain/errors.js";
import { defineAbilityFor } from "../../domain/authorization.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import { issueApiKeyRequestSchema, type ApiKeyDto, type ErrorResponse, type IssueApiKeyResponse, type ListApiKeysResponse } from "./contract.js";

/** Only the use-case ports and config fields this file's handlers touch —
 * see header comment. */
export interface ApiKeyHandlerDeps {
  listAccountApiKeys: Pick<ListAccountApiKeys, "execute">;
  issueAccountApiKey: Pick<IssueAccountApiKey, "execute">;
  revokeAccountApiKey: Pick<RevokeAccountApiKey, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface ApiKeyMetrics {
  /** The SAME `meter.createCounter("knowhow.accounts.rate_limit.rejections")`
   * instance auth-handlers.ts's `AuthMetrics`/member-handlers.ts's
   * `MemberMetrics` carry (created once by accounts-http-server.ts's
   * `createAccountsServer`) — one counter, every 429 site increments it
   * (D13), not a per-file duplicate. */
  rateLimitRejections?: Counter;
}

export interface ApiKeyRateLimiters {
  /** §3's `APIKEY_ISSUE_TENANT_LIMIT`, keyed `tenant:<id>` — this WP's own
   * bucket, bounding key-issuance from a hijacked admin session. */
  apiKeyIssueTenant: RateLimiter;
}

export interface ApiKeyRouteContext {
  deps: ApiKeyHandlerDeps;
  rateLimiters: ApiKeyRateLimiters;
  metrics: ApiKeyMetrics;
}

// --- shared helpers (mirrors auth-handlers.ts/member-handlers.ts's own) ----

type BodyParseResult = { raw: unknown } | { failure: { status: number; body: ErrorResponse } };

/** Reads and JSON-parses a request body, mapping `readBoundedJsonBody`'s two
 * failure modes to their §3.6 rows — identical shape to member-handlers.ts's
 * own `readBodyOrFail`. */
async function readBodyOrFail(req: IncomingMessage): Promise<BodyParseResult> {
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

function rejectRateLimited(res: ServerResponse, ctx: ApiKeyRouteContext, route: string, key: string): void {
  ctx.metrics.rateLimitRejections?.add(1, { route });
  // eslint-disable-next-line no-console
  console.warn("accounts: rate limited", { route, key });
  sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
}

/**
 * §3.6's error mapper for this file's own set of use-case failures (mirrors
 * auth-handlers.ts/member-handlers.ts's own `mapUseCaseError` one-for-one).
 * `IssueAccountApiKey`/`ListAccountApiKeys`/`RevokeAccountApiKey` only ever
 * throw `ForbiddenError`, or — by elimination — reject because Postgres is
 * down/slow (the 503 row). A genuinely unexpected bug in THIS transport's
 * own code never routes through here — it escapes to
 * accounts-http-server.ts's outer `.catch`, the sole source of the `500
 * {error:"internal_error"}` row.
 */
function mapUseCaseError(error: unknown): { status: number; body: ErrorResponse } {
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

/** Every session-auth route in this file shares this: resolve the session
 * via auth-handlers.ts's `resolveAuthenticatedSession`, or answer `401`
 * uniformly and return `undefined` to signal "already responded, stop."
 * A genuine `ResolveSession` rejection (Postgres down/slow) is routed
 * through this file's own `respondForUseCaseError` — the 503 row, not a 401
 * and not the transport's own 500 — since §3.6 draws no exception for
 * session-authenticated routes. */
async function requireSession(req: IncomingMessage, res: ServerResponse, resolveSession: Pick<ResolveSession, "execute">): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForUseCaseError(res, "api-keys", error);
    return undefined;
  }
}

// --- GET /api/accounts/api-keys ---------------------------------------------

export async function handleListApiKeys(req: IncomingMessage, res: ServerResponse, ctx: ApiKeyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return;
  }

  try {
    const summaries = await ctx.deps.listAccountApiKeys.execute({ actingRole: session.role, tenantId: session.tenantId });
    // Field-by-field map (contract.ts's own `ApiKeyDto` header comment: NO
    // `tenantId`, NO `keyHash`) — never passing `ApiKeySummary` through
    // whole, even though `ApiKeySummary` itself carries no hash field to
    // begin with.
    const apiKeyDtos: ApiKeyDto[] = summaries.map((summary) => ({
      id: summary.id,
      accessLevel: summary.accessLevel,
      subject: summary.subject,
      status: summary.status,
      createdAt: summary.createdAt,
      lastUsedAt: summary.lastUsedAt,
      ...(summary.defaultScopes ? { defaultScopes: summary.defaultScopes } : {}),
    }));
    const responseBody: ListApiKeysResponse = { apiKeys: apiKeyDtos };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "api-keys", error);
  }
}

// --- POST /api/accounts/api-keys --------------------------------------------

export async function handleIssueApiKey(req: IncomingMessage, res: ServerResponse, ctx: ApiKeyRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return;
  }

  // Before the per-tenant bucket: a refused member must not drain the admin's tokens.
  if (!defineAbilityFor(session.role).can("manage", "ApiKey")) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
    return;
  }
  // §3.2 / plan WP5: "issuance bucketed per tenant (APIKEY_ISSUE_TENANT_LIMIT)".
  const tenantKey = `tenant:${session.tenantId}`;
  if (!ctx.rateLimiters.apiKeyIssueTenant.tryConsume(tenantKey)) {
    rejectRateLimited(res, ctx, "api-keys", tenantKey);
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = issueApiKeyRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    // actingRole/tenantId come ONLY from the resolved session — never from
    // the request body (§3.6's "no route ever accepts a caller-supplied
    // tenantId").
    const issued = await ctx.deps.issueAccountApiKey.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      accessLevel: validation.data.accessLevel,
      subject: validation.data.subject,
      ...(validation.data.defaultScopes ? { defaultScopes: normalizeDefaultScopes(validation.data.defaultScopes) } : {}),
    });

    // The raw token is deliberately NOT included in this log line — only
    // `keyId`/`subject` (D13: "No raw credential [...] shown-once API key is
    // EVER logged").
    // eslint-disable-next-line no-console
    console.info("accounts: api key issued", { keyId: issued.id, subject: issued.subject });

    // `token` here is the ONLY place the raw key ever appears in this
    // transport (this file's own header comment) — never re-served by
    // `GET /api-keys`, never logged above.
    const responseBody: IssueApiKeyResponse = { id: issued.id, token: issued.token, accessLevel: issued.accessLevel, subject: issued.subject };
    sendJson(res, 201, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "api-keys", error);
  }
}

// --- DELETE /api/accounts/api-keys/{keyId} ------------------------------------

export async function handleRevokeApiKey(req: IncomingMessage, res: ServerResponse, ctx: ApiKeyRouteContext, keyId: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return;
  }

  try {
    // `RevokeAccountApiKey` is idempotent (ground truth table: "Revoke is
    // idempotent, throws nothing typed [for an unknown id]") — a
    // never-issued or already-revoked `keyId` still resolves `void` and
    // this route still answers `204`, same as member-handlers.ts's
    // `handleRevokeInvitation`.
    await ctx.deps.revokeAccountApiKey.execute({ actingRole: session.role, tenantId: session.tenantId, keyId });

    // eslint-disable-next-line no-console
    console.info("accounts: api key revoked", { keyId });

    res.writeHead(204);
    res.end();
  } catch (error) {
    respondForUseCaseError(res, "api-keys", error);
  }
}
