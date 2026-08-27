// The three OAuth-client management-plane routes accounts-http-server.ts's
// dispatch wires in (`GET`/`POST /api/accounts/oauth-clients`,
// `DELETE /api/accounts/oauth-clients/{id}` —
// docs/plans/plan-oidc-machine-credentials.md Phase 3;
// spec-oidc-machine-credentials.md Decision 8). Mirrors api-key-handlers.ts's
// exact structure (D14, thin adapter): every CASL check already lives in
// `accounts/app`/`accounts/domain` — these handlers only map request-shape ->
// use-case input and typed error -> status code; no route here inspects
// `session.role` itself. No route ever accepts a caller-supplied `tenantId`
// — every route gets it exclusively from `resolveAuthenticatedSession`,
// which reads ONLY the session cookie.
//
// Registration failure taxonomy is DIFFERENT from every sibling handler
// file: `RegisterAccountOAuthClient.execute()` never throws a typed error
// for a registration failure — it resolves a typed `RegisterOutcome` union
// (`{ok:true,record} | {ok:false,reason}`), reusing the SAME
// `OAuthClientRegistrar` port `identity/app`'s `RegisterOAuthClient` already
// returns (PRD Decision 9's own composition). `mapRegisterFailure` below maps
// each of the five distinct reasons (unreachable / host_not_allowed /
// malformed_document / proof_token_invalid / conflict) to its own wire
// `error` code, per the UX & Design section's "distinct copy per reason, not
// one generic failure" requirement — the reason string IS the wire error
// code, so Phase 4's UI can switch on it directly. Register's own
// success/failure logging + `identity_oauth_registration_total` counting
// already happens inside `identity/app`'s `RegisterOAuthClient` (Phase 1) —
// this handler adds NO console log of its own for register outcomes, so the
// same event is never logged twice (this file's own Observability note).
//
// Revoke logging IS new at this layer (Observability note): success logs
// `console.info` after mutation (matches api-key-handlers.ts's own
// convention); a genuine adapter/DB failure (503) logs a single
// `console.warn` before mapping to the HTTP response. An ordinary 403 (CASL
// denial) is NOT logged (code-review finding: an earlier draft warned on
// EVERY failure including 403s — inconsistent with api-key-handlers.ts's/
// webhook-token-handlers.ts's `respondForUseCaseError`, which only logs at
// 503, and needlessly noisy since a 403 here is routine, expected authz
// enforcement, not an untraced event). `OAuthClientRevoker.revoke()` (Phase
// 1, mirrors `ApiKeyRevoker`/`WebhookTokenRevoker` exactly) is idempotent BY
// DESIGN — a never-issued or already-revoked `id` resolves `void`, never
// rejects — so in practice the only way this use case's `execute()` ever
// rejects is a genuine authorization failure (`ForbiddenError`) or a real
// adapter/DB error; `reason` in the logged warn is the mapped wire error
// code (`unavailable`), not a separate not-found signal the real idempotent
// port contract has no way to produce.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { OAuthClientRecord } from "@knowhow/identity";

import type { ListAccountOAuthClients } from "../../app/list-oauth-clients.js";
import type { RegisterAccountOAuthClient } from "../../app/register-oauth-client.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { RevokeAccountOAuthClient } from "../../app/revoke-oauth-client.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  registerOAuthClientRequestSchema,
  type ErrorResponse,
  type ListOAuthClientsResponse,
  type OAuthClientDto,
  type RegisterOAuthClientResponse,
} from "./contract.js";

function toOAuthClientDto(record: OAuthClientRecord): OAuthClientDto {
  return {
    id: record.id,
    issuer: record.issuer,
    clientId: record.clientId,
    accessLevel: record.accessLevel,
    status: record.status,
    createdAt: record.createdAt,
    // OAuthClientRecord's own doc comment: only PgOAuthClientLister.list()
    // actually populates these two fields — undefined maps to null here,
    // never omitted (contract.ts's own OAuthClientDto doc comment).
    lastVerificationError: record.lastVerificationError ?? null,
    lastVerificationErrorAt: record.lastVerificationErrorAt ?? null,
  };
}

/** Only the use-case ports this file's handlers touch — see header comment. */
export interface OAuthClientHandlerDeps {
  listAccountOAuthClients: Pick<ListAccountOAuthClients, "execute">;
  registerAccountOAuthClient: Pick<RegisterAccountOAuthClient, "execute">;
  revokeAccountOAuthClient: Pick<RevokeAccountOAuthClient, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

/** No rate limiter/metrics of its own — a `plan-review` finding caught an
 * earlier draft adding a dedicated tenant-scoped bucket here by analogy to
 * `oidcConfigTenantRateLimiter`; removed, since the PRD's own Non-goals are
 * explicit that no new rate-limit concept is introduced by this feature (see
 * the plan's own Phase 3 bullet and Security review section). Same "no
 * bucket needed" treatment `licenseRouteContext`/`conflictRouteContext` get
 * in accounts-http-server.ts. */
export interface OAuthClientRouteContext {
  deps: OAuthClientHandlerDeps;
  /** The composition root's real `IDENTITY_OAUTH_ENABLED` (code-review
   * finding — see `ListOAuthClientsResponse`'s own doc comment in
   * contract.ts). Surfaced on every list response, AND on a successful
   * register response (`RegisterOAuthClientResponse` — code-review finding:
   * a caller driving this route directly, never re-listing afterward,
   * otherwise got no warning at all), so any caller can tell that
   * registration currently leads nowhere, without gating registration
   * itself (this file's header comment: registration is NOT kill-switch-gated). */
  oauthResolutionEnabled: boolean;
}

// --- shared helpers (mirrors conflict-handlers.ts's/api-key-handlers.ts's own —
// see header comment) --------------------------------------------------------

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

async function requireSession(req: IncomingMessage, res: ServerResponse, resolveSession: Pick<ResolveSession, "execute">): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForUseCaseError(res, "oauth-clients", error);
    return undefined;
  }
}

/** Maps each of `RegisterOutcome`'s five distinct failure reasons to its own
 * wire `error` code — the UX & Design section's "the admin needs to know
 * whether to fix a typo or that their internal IdP genuinely isn't
 * reachable" requirement, never one generic failure. `field` points a
 * form-driven caller at the right input, same convention `oidc-handlers.ts`'s
 * own `OidcDiscoveryError` mapping uses. */
function mapRegisterFailure(reason: "unreachable" | "host_not_allowed" | "malformed_document" | "proof_token_invalid" | "conflict"): { status: number; body: ErrorResponse } {
  switch (reason) {
    case "conflict":
      // UX & Design: "the message doesn't disclose WHICH tenant, to avoid
      // cross-tenant enumeration" — the wire error code carries no more than
      // the reason string itself.
      return { status: 409, body: { error: "conflict" } };
    case "proof_token_invalid":
      return { status: 400, body: { error: "proof_token_invalid", field: "proofToken" } };
    case "unreachable":
    case "host_not_allowed":
    case "malformed_document":
      return { status: 400, body: { error: reason, field: "issuer" } };
  }
}

// --- GET /api/accounts/oauth-clients ------------------------------------------

export async function handleListOAuthClients(req: IncomingMessage, res: ServerResponse, ctx: OAuthClientRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return;
  }

  try {
    const records = await ctx.deps.listAccountOAuthClients.execute({ actingRole: session.role, tenantId: session.tenantId });
    const responseBody: ListOAuthClientsResponse = {
      oauthClients: records.map(toOAuthClientDto),
      oauthResolutionEnabled: ctx.oauthResolutionEnabled,
    };
    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "oauth-clients", error);
  }
}

// --- POST /api/accounts/oauth-clients -----------------------------------------

export async function handleRegisterOAuthClient(req: IncomingMessage, res: ServerResponse, ctx: OAuthClientRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return;
  }

  const parsed = await readBodyOrFail(req);
  if ("failure" in parsed) {
    sendJson(res, parsed.failure.status, parsed.failure.body);
    return;
  }

  const validation = registerOAuthClientRequestSchema.safeParse(parsed.raw);
  if (!validation.success) {
    sendJson(res, 400, { error: "invalid_argument" } satisfies ErrorResponse);
    return;
  }

  try {
    // actingRole/tenantId come ONLY from the resolved session — never from
    // the request body (same "no route ever accepts a caller-supplied
    // tenantId" discipline as every sibling handler file).
    const outcome = await ctx.deps.registerAccountOAuthClient.execute({
      actingRole: session.role,
      tenantId: session.tenantId,
      issuer: validation.data.issuer,
      clientId: validation.data.clientId,
      accessLevel: validation.data.accessLevel,
      proofToken: validation.data.proofToken,
    });

    if (!outcome.ok) {
      const mapped = mapRegisterFailure(outcome.reason);
      sendJson(res, mapped.status, mapped.body);
      return;
    }

    const responseBody: RegisterOAuthClientResponse = {
      oauthClient: toOAuthClientDto(outcome.record),
      oauthResolutionEnabled: ctx.oauthResolutionEnabled,
    };
    sendJson(res, 201, responseBody);
  } catch (error) {
    // Only ForbiddenError (the CASL gate) and a genuine adapter/DB rejection
    // reach here — every registration-specific failure is the typed
    // `RegisterOutcome` branch above, not a throw.
    respondForUseCaseError(res, "oauth-clients", error);
  }
}

// --- DELETE /api/accounts/oauth-clients/{id} ----------------------------------

export async function handleRevokeOAuthClient(req: IncomingMessage, res: ServerResponse, ctx: OAuthClientRouteContext, id: string): Promise<void> {
  const session = await requireSession(req, res, ctx.deps.resolveSession);
  if (session === undefined) {
    return;
  }

  try {
    // `RevokeAccountOAuthClient` is idempotent (OAuthClientRevoker's own
    // domain contract) — a never-registered or already-revoked `id` still
    // resolves `void` and this route still answers `204`, same as
    // api-key-handlers.ts's `handleRevokeApiKey`.
    await ctx.deps.revokeAccountOAuthClient.execute({ actingRole: session.role, tenantId: session.tenantId, id });

    // eslint-disable-next-line no-console
    console.info("accounts: oauth client revoked", { id });

    res.writeHead(204);
    res.end();
  } catch (error) {
    // This file's own header comment / plan Observability note: a genuine
    // adapter/DB revoke failure previously had zero server-side trace —
    // logged once here as a single warn (not also a second console.error
    // from respondForUseCaseError, which would double-log the same event).
    // An ordinary 403 is NOT logged — aligned with api-key-handlers.ts's/
    // webhook-token-handlers.ts's respondForUseCaseError (this file's own
    // header comment, code-review finding).
    const mapped = mapUseCaseError(error);
    if (mapped.status !== 403) {
      // eslint-disable-next-line no-console
      console.warn("accounts: oauth client revoke failed", { id, reason: mapped.body.error });
    }
    sendJson(res, mapped.status, mapped.body);
  }
}
