// `GET /api/accounts/activity` (docs/specs/spec-activity.md). Thin adapter:
// session -> GetActivity (CASL inside) -> DTO. 404 when the feature is off
// (no GetActivity wired); never cached by the browser.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { GetActivity } from "../../app/get-activity.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { sendJson } from "./accounts-http-server.js";
import { resolveAuthenticatedSession } from "./auth-handlers.js";
import type { ErrorResponse, GetActivityResponse } from "./contract.js";

export interface ActivityHandlerDeps {
  getActivity?: Pick<GetActivity, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface ActivityRouteContext {
  deps: ActivityHandlerDeps;
}

const NO_STORE = { "cache-control": "no-store" };

export async function handleGetActivity(req: IncomingMessage, res: ServerResponse, ctx: ActivityRouteContext): Promise<void> {
  const getActivity = ctx.deps.getActivity;
  if (!getActivity) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse, NO_STORE);
    return;
  }
  let session;
  try {
    session = await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse, NO_STORE);
      return;
    }
    // eslint-disable-next-line no-console
    console.error("accounts: activity read failed", { error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse, NO_STORE);
    return;
  }
  try {
    const body: GetActivityResponse = await getActivity.execute({ actingRole: session.role, tenantId: session.tenantId });
    sendJson(res, 200, body, NO_STORE);
  } catch (error) {
    if (error instanceof ForbiddenError) {
      sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse, NO_STORE);
      return;
    }
    // eslint-disable-next-line no-console
    console.error("accounts: activity read failed", { tenantId: session.tenantId, actorUserId: session.userId, error });
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse, NO_STORE);
  }
}
