// plan-project-onboarding.md Phases 7B/7D's GitHub routes (all under /api/accounts), admin-only, present only when the
// composition root wires `projects.github` (PROJECTS_GITHUB_ENABLED and/or PROJECTS_GITHUB_PAT_ENABLED):
//   GET    /github/connections                       list (+ which paths are on)
//   POST   /github/connections/start                 begin the manifest flow (or resume at the install page)
//   GET    /github/manifest-callback?code&state      GitHub -> browser -> here; redirects on to the install page
//   GET    /github/setup-callback?installation_id&code&state   proves ownership, records the installation, redirects to the UI
//   DELETE /github/connections/{id}                  disconnect: deletes that connection's sealed secrets only
//   GET    /github/connections/{id}/repositories     the repo picker's list
// Thin adapters (as project-handlers.ts): CASL, validation and audit live in accounts/app/github-connections.ts and projects/.
// The two callbacks are browser navigations: they authenticate with the session cookie (SameSite=Lax sends it on a top-level
// GET) and are protected by the single-use, session-bound `state`. They never put a code, state or token in a redirect.
import type { IncomingMessage, ServerResponse } from "node:http";

import { GithubApiError, InstallationRevokedError, type GithubConnection } from "@knowhow/projects";

import type {
  CompleteAccountGithubInstall,
  CompleteAccountGithubManifest,
  DisconnectAccountGithub,
  ListAccountGithubConnections,
  ListAccountGithubRepositories,
  StartAccountGithubConnection,
} from "../../app/github-connections.js";
import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { ValidationError as ProjectsValidationError, SecretOpenError } from "@knowhow/projects";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { readBoundedJsonBody, sendJson, PayloadTooLargeError } from "./accounts-http-server.js";
import { emitExplicitAuditEvent } from "./audit-capture.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import { startGithubConnectionRequestSchema, type ErrorResponse, type GithubConnectionDto, type GithubRepositoriesResponse, type ListGithubConnectionsResponse, type StartGithubConnectionResponse } from "./contract.js";
import type { ProjectRouteContext } from "./project-handlers.js";

export interface GithubHandlerDeps {
  startAccountGithubConnection: Pick<StartAccountGithubConnection, "execute">;
  completeAccountGithubManifest: Pick<CompleteAccountGithubManifest, "execute">;
  completeAccountGithubInstall: Pick<CompleteAccountGithubInstall, "execute">;
  listAccountGithubConnections: Pick<ListAccountGithubConnections, "execute">;
  disconnectAccountGithub: Pick<DisconnectAccountGithub, "execute">;
  listAccountGithubRepositories: Pick<ListAccountGithubRepositories, "execute">;
  /** Which GitHub paths the deployment enabled; shown to the UI so it offers only what works. */
  flags: { app: boolean; pat: boolean };
}

const LOGIN_ROUTE = "/admin/login";
/** Where the browser lands after a GitHub redirect. A fixed value per outcome: no code, state or detail travels in it. */
const back = (outcome: "connected" | "error" | "requested") => `/admin/projects?github=${outcome}`;

const toDto = (c: GithubConnection): GithubConnectionDto => ({ id: c.id, accountLogin: c.accountLogin, accountType: c.accountType, appSlug: c.appSlug, status: c.status, createdAt: c.createdAt });
const acting = (s: AuthenticatedSession) => ({ actingRole: s.role, actingUserId: s.userId, tenantId: s.tenantId, sessionId: s.sessionId });

// A GET never reaches the edge audit hook, so the two callbacks that record a GitHub App say so themselves.
// The browser sees a redirect either way; a rejected callback is recorded as the 400 it amounts to, or the 403 (denied) when the caller was not allowed, as the edge hook would.
const REJECTED = 400;
const FORBIDDEN = 403;
const rejectionStatus = (error: unknown): number => (error instanceof ForbiddenError ? FORBIDDEN : REJECTED);
function audited(ctx: ProjectRouteContext, req: IncomingMessage, s: AuthenticatedSession, action: string, status: number): void {
  emitExplicitAuditEvent(ctx.auditCapture, req, { userId: s.userId, tenantId: s.tenantId, role: s.role }, action, status);
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
}

/**
 * Sends the callback's redirect, then records the one event. A redirect that cannot be written (a socket that died, a throwing `writeHead`)
 * falls back to the error redirect and is recorded as the rejection it amounts to: the status is what was actually sent, never the success that was not.
 */
function finishCallback(ctx: ProjectRouteContext, req: IncomingMessage, res: ServerResponse, s: AuthenticatedSession, action: string, outcome: { status: number; location: string }): void {
  let { status } = outcome;
  try {
    redirect(res, outcome.location);
  } catch {
    status = outcome.status === 302 ? REJECTED : outcome.status;
    try {
      redirect(res, back("error"));
    } catch {
      // Nothing can be written: close the connection so the browser is not left waiting. The event below still says nothing succeeded.
      res.destroy();
    }
  }
  audited(ctx, req, s, action, status);
}

function respondForError(res: ServerResponse, route: string, error: unknown): void {
  if (error instanceof ProjectsValidationError || error instanceof ValidationError) {
    sendJson(res, 400, { error: "validation_failed", field: error.field } satisfies ErrorResponse);
  } else if (error instanceof ForbiddenError) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
  } else if (error instanceof InstallationRevokedError) {
    sendJson(res, 409, { error: "github_connection_revoked" } satisfies ErrorResponse);
  } else if (error instanceof GithubApiError) {
    sendJson(res, 502, { error: "github_unavailable" } satisfies ErrorResponse);
  } else {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed`, error instanceof SecretOpenError ? error.name : error);
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
  }
}

async function session(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, route: string, onUnauthenticated?: () => void): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      if (onUnauthenticated) onUnauthenticated();
      else sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForError(res, route, error);
    return undefined;
  }
}

const github = (ctx: ProjectRouteContext) => ctx.deps.github!;

export async function handleListGithubConnections(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext): Promise<void> {
  const s = await session(req, res, ctx, "github-connections");
  if (!s) return;
  try {
    const connections = github(ctx).flags.app ? await github(ctx).listAccountGithubConnections.execute({ actingRole: s.role, tenantId: s.tenantId }) : [];
    sendJson(res, 200, { appEnabled: github(ctx).flags.app, patEnabled: github(ctx).flags.pat, connections: connections.map(toDto) } satisfies ListGithubConnectionsResponse);
  } catch (error) {
    respondForError(res, "github-connections", error);
  }
}

export async function handleStartGithubConnection(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext): Promise<void> {
  const s = await session(req, res, ctx, "github-connections");
  if (!s) return;
  let raw: unknown;
  try {
    raw = await readBoundedJsonBody(req);
  } catch (error) {
    sendJson(res, error instanceof PayloadTooLargeError ? 413 : 400, { error: error instanceof PayloadTooLargeError ? "payload_too_large" : "invalid_argument" } satisfies ErrorResponse);
    return;
  }
  const parsed = startGithubConnectionRequestSchema.safeParse(raw);
  if (!parsed.success) {
    sendJson(res, 400, { error: "validation_failed", field: String(parsed.error.issues[0]?.path[0] ?? "body") } satisfies ErrorResponse);
    return;
  }
  try {
    sendJson(res, 200, (await github(ctx).startAccountGithubConnection.execute({ ...acting(s), ...parsed.data })) satisfies StartGithubConnectionResponse);
  } catch (error) {
    respondForError(res, "github-connections", error);
  }
}

/** `code` and `state` are opaque tokens; bound their size before they go anywhere. */
const param = (url: URL, name: string): string => {
  const value = url.searchParams.get(name) ?? "";
  return value.length <= 512 ? value : "";
};

export async function handleGithubManifestCallback(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, url: URL): Promise<void> {
  const s = await session(req, res, ctx, "github-manifest-callback", () => redirect(res, LOGIN_ROUTE));
  if (!s) return;
  // One status, one event: `finishCallback` emits it once, after the redirect, so nothing that throws later can add a second.
  let status = REJECTED;
  let location = back("error");
  try {
    const { installUrl } = await github(ctx).completeAccountGithubManifest.execute({ ...acting(s), code: param(url, "code"), state: param(url, "state") });
    status = 302;
    location = installUrl;
  } catch (error) {
    status = rejectionStatus(error);
    // eslint-disable-next-line no-console
    console.warn("accounts: github manifest callback rejected", error instanceof Error ? error.name : "error");
  }
  finishCallback(ctx, req, res, s, "integrations.github_app.manifest_callback", { status, location });
}

export async function handleGithubSetupCallback(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, url: URL): Promise<void> {
  const s = await session(req, res, ctx, "github-setup-callback", () => redirect(res, LOGIN_ROUTE));
  if (!s) return;
  // A non-owner asking an owner to install sends `setup_action=request` and no installation: nothing to record.
  if (url.searchParams.get("setup_action") === "request") {
    redirect(res, back("requested"));
    return;
  }
  let status = REJECTED;
  let location = back("error");
  try {
    await github(ctx).completeAccountGithubInstall.execute({
      ...acting(s),
      installationId: Number(param(url, "installation_id")),
      code: param(url, "code"),
      state: param(url, "state"),
    });
    status = 302;
    location = back("connected");
  } catch (error) {
    status = rejectionStatus(error);
    // eslint-disable-next-line no-console
    console.warn("accounts: github setup callback rejected", error instanceof Error ? error.name : "error");
  }
  finishCallback(ctx, req, res, s, "integrations.github_app.setup_callback", { status, location });
}

export async function handleDisconnectGithub(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, connectionId: string): Promise<void> {
  const s = await session(req, res, ctx, "github-connections");
  if (!s) return;
  try {
    await github(ctx).disconnectAccountGithub.execute({ ...acting(s), connectionId });
    sendJson(res, 200, {});
  } catch (error) {
    respondForError(res, "github-connections", error);
  }
}

export async function handleListGithubRepositories(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, connectionId: string): Promise<void> {
  const s = await session(req, res, ctx, "github-repositories");
  if (!s) return;
  // Each call reaches GitHub: share the discovery route's per-user bucket.
  if (!ctx.rateLimiters.projectDiscovery.tryConsume(`github-repos:${s.tenantId}:${s.userId}`)) {
    ctx.metrics.rateLimitRejections?.add(1, { route: "github-repositories" });
    sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
    return;
  }
  try {
    const repositories = await github(ctx).listAccountGithubRepositories.execute({ actingRole: s.role, tenantId: s.tenantId, connectionId });
    sendJson(res, 200, { repositories: repositories.map((r) => ({ owner: r.owner, name: r.name, defaultBranch: r.defaultBranch, private: r.private })) } satisfies GithubRepositoriesResponse);
  } catch (error) {
    respondForError(res, "github-repositories", error);
  }
}
