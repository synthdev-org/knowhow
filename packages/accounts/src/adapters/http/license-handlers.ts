// spec-licensing.md Decision 5: the one route accounts/adapters/http adds
// for licensing/ — `GET /api/accounts/license`, wrapping `GetLicenseStatus`.
// D14 (thin adapter): the CASL check already lives in `accounts/app`/
// `accounts/domain` — this handler only maps the resolved session's role to
// `GetLicenseStatus`'s input and maps the returned `LicenseStatus` domain
// union to the pinned `LicenseStatusResponse` DTO (contract.ts); no route
// here inspects `session.role` itself.
//
// Mirrors api-key-handlers.ts's own file shape (the simplest sibling: no
// request body, no bespoke rate-limit bucket) — see that file's header
// comment for the rationale this one doesn't repeat. Only
// `resolveAuthenticatedSession`/`AuthenticatedSession` are shared with the
// other handler files, per auth-handlers.ts's own header comment naming
// them as the intended reuse point.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { GetLicenseStatus } from "../../app/get-license-status.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession } from "./auth-handlers.js";
import type { ErrorResponse, LicenseStatusResponse } from "./contract.js";

/** Only the use-case ports this file's handler touches — see header comment. */
export interface LicenseHandlerDeps {
  getLicenseStatus: Pick<GetLicenseStatus, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface LicenseRouteContext {
  deps: LicenseHandlerDeps;
}

/**
 * §3.6-style error mapper for this file's own use case (mirrors every other
 * handler file's own `mapUseCaseError`). `GetLicenseStatus` only ever throws
 * `ForbiddenError`, or — by elimination — rejects because the underlying
 * `LicenseStatusProvider` is unavailable (the 503 row). A genuinely
 * unexpected bug in THIS transport's own code never routes through here —
 * it escapes to accounts-http-server.ts's outer `.catch`, the sole source
 * of the `500 {error:"internal_error"}` row.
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

// --- GET /api/accounts/license ------------------------------------------------

export async function handleGetLicenseStatus(req: IncomingMessage, res: ServerResponse, ctx: LicenseRouteContext): Promise<void> {
  let session;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return;
    }
    respondForUseCaseError(res, "license", error);
    return;
  }

  try {
    const status = await ctx.deps.getLicenseStatus.execute({ actingRole: session.role, tenantId: session.tenantId });

    // Field-by-field map (contract.ts's own `LicenseStatusResponse` header
    // comment: PINNED shape, packages/admin builds against it verbatim) —
    // `reason`/`notValidSince` only present outside `"valid"`, `disablesAt`
    // only present for `"warning"` (a `"disabled"` status carries no future
    // disable date — it already happened).
    let responseBody: LicenseStatusResponse;
    if (status.state === "valid") {
      responseBody = { state: "valid" };
    } else if (status.state === "warning") {
      responseBody = {
        state: "warning",
        reason: status.reason,
        notValidSince: status.notValidSince.toISOString(),
        disablesAt: status.disablesAt.toISOString(),
      };
    } else {
      responseBody = {
        state: "disabled",
        reason: status.reason,
        notValidSince: status.notValidSince.toISOString(),
      };
    }

    sendJson(res, 200, responseBody);
  } catch (error) {
    respondForUseCaseError(res, "license", error);
  }
}
