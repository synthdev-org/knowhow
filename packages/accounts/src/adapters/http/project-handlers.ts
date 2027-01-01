// plan-project-onboarding.md Phase 5's management-plane routes (all under /api/accounts):
//   GET/POST /projects, GET/PUT /projects/{id}, POST /projects/{id}/disable,
//   POST /projects/{id}/sources, PUT/DELETE /projects/{id}/sources/{sid}, PUT /projects/{id}/sources/{sid}/policy,
//   GET /project-repo-candidates (rate-limited, result-capped: it walks a filesystem).
// Thin adapters (same discipline as indexing-policy-handlers.ts): every CASL check, validation and audit line lives in
// accounts/app/projects.ts and projects/'s ProjectAdminService; tenantId/userId/role come ONLY from the session. The whole
// group is absent (404) unless the composition root wires it, which it does only when PROJECTS_ENABLED is on.
// Errors never carry a path or other filesystem detail: validation answers with the field name alone.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Counter } from "@opentelemetry/api";

import {
  ProjectNotFoundError,
  ProjectSourceNotFoundError,
  ValidationError as ProjectsValidationError,
  type Project,
  type ProjectSource,
  type ProjectWithSources,
} from "@knowhow/projects";

import type {
  AddAccountProjectSource,
  CreateAccountProject,
  DeleteAccountProject,
  DisableAccountProject,
  GetAccountProject,
  GetAccountProjectSourceStatus,
  ListAccountProjects,
  ListAccountRepoCandidates,
  ListAccountSourcesWithCredential,
  PurgeAccountProjectData,
  RemoveAccountProjectSource,
  SetAccountProjectSourcePolicy,
  UpdateAccountProject,
  UpdateAccountProjectSource,
} from "../../app/projects.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import { ForbiddenError, ValidationError } from "../../domain/errors.js";
import { AccountsAuthError } from "./accounts-auth-error.js";
import { PayloadTooLargeError, readBoundedJsonBody, sendJson, type RateLimiter } from "./accounts-http-server.js";
import type { AuditCapture } from "./audit-capture.js";
import { resolveAuthenticatedSession, type AuthenticatedSession } from "./auth-handlers.js";
import {
  addProjectSourceRequestSchema,
  createProjectRequestSchema,
  setProjectSourcePolicyRequestSchema,
  updateProjectRequestSchema,
  updateProjectSourceRequestSchema,
  type ErrorResponse,
  type ListProjectsResponse,
  type ProjectDto,
  type ProjectResponse,
  type ProjectSourceDto,
  type ProjectSourceResponse,
  type PurgeProjectResponse,
  type RepoCandidatesResponse,
  type SetProjectSourcePolicyResponse,
} from "./contract.js";

import type { GithubHandlerDeps } from "./github-handlers.js";

export interface ProjectHandlerDeps {
  /** Phases 7B/7D: present only when PROJECTS_GITHUB_ENABLED or PROJECTS_GITHUB_PAT_ENABLED. */
  github?: GithubHandlerDeps;
  /** Phase 8: present only when PROJECTS_CREDENTIALED_SOURCES_ENABLED. `credentialedSources` feeds `GET /session`. */
  credentialedSources?: { confluence: boolean; slack: boolean; github: boolean };
  listAccountSourcesWithCredential?: Pick<ListAccountSourcesWithCredential, "execute">;
  createAccountProject: Pick<CreateAccountProject, "execute">;
  updateAccountProject: Pick<UpdateAccountProject, "execute">;
  disableAccountProject: Pick<DisableAccountProject, "execute">;
  deleteAccountProject: Pick<DeleteAccountProject, "execute">;
  purgeAccountProjectData: Pick<PurgeAccountProjectData, "execute">;
  addAccountProjectSource: Pick<AddAccountProjectSource, "execute">;
  updateAccountProjectSource: Pick<UpdateAccountProjectSource, "execute">;
  removeAccountProjectSource: Pick<RemoveAccountProjectSource, "execute">;
  listAccountProjects: Pick<ListAccountProjects, "execute">;
  getAccountProject: Pick<GetAccountProject, "execute">;
  listAccountRepoCandidates: Pick<ListAccountRepoCandidates, "execute">;
  setAccountProjectSourcePolicy: Pick<SetAccountProjectSourcePolicy, "execute">;
  getAccountProjectSourceStatus: Pick<GetAccountProjectSourceStatus, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
}

export interface ProjectRouteContext {
  deps: ProjectHandlerDeps;
  rateLimiters: { projectDiscovery: RateLimiter };
  metrics: { rateLimitRejections?: Counter };
  /** Set only when an audit plugin is installed: the GitHub App callbacks (GET, yet state-changing) emit explicit events through it. */
  auditCapture?: AuditCapture;
}

/** Members see only the display fields; host paths, connection ids and token expiry stay admin-only. */
function visibleConfig(config: Readonly<Record<string, unknown>>, role: string): Record<string, unknown> {
  if (role === "admin") return { ...config };
  return Object.fromEntries(["repo", "branch"].filter((k) => k in config).map((k) => [k, config[k]]));
}

function toSourceDto(s: ProjectSource, role: string, runtimeStatus: string | undefined, mirror?: ProjectSourceDto["mirror"], hasCredential = false): ProjectSourceDto {
  return {
    id: s.id,
    source: s.source,
    containerKey: s.containerKey,
    config: visibleConfig(s.config, role),
    scopes: [...s.scopes],
    trustTier: s.trustTier,
    sensitivity: s.sensitivity,
    status: s.status,
    ...(hasCredential && role === "admin" ? { hasCredential: true as const } : {}),
    ...(runtimeStatus !== undefined ? { runtimeStatus } : {}),
    ...(mirror ? { mirror } : {}),
  };
}

type StatusInfo = { status: string; mirror?: ProjectSourceDto["mirror"] };

function toProjectDto(p: Project, sources: readonly ProjectSource[], role: string, statuses: ReadonlyMap<string, StatusInfo>, withCredential: ReadonlySet<string> = new Set()): ProjectDto {
  return {
    id: p.id,
    name: p.name,
    status: p.status,
    policy: { ...p.policy },
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    sources: sources.map((s) => toSourceDto(s, role, statuses.get(s.id)?.status, statuses.get(s.id)?.mirror, withCredential.has(s.id))),
  };
}

/** A status failure degrades the screen (no runtimeStatus), it never fails the read (a source must not vanish because health could not be read). */
async function loadStatuses(ctx: ProjectRouteContext, session: AuthenticatedSession): Promise<ReadonlyMap<string, StatusInfo>> {
  try {
    const rows = await ctx.deps.getAccountProjectSourceStatus.execute({ actingRole: session.role, tenantId: session.tenantId });
    return new Map(rows.map((r) => [r.sourceId, { status: r.status, ...(r.mirror ? { mirror: r.mirror } : {}) }]));
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn("accounts: project source status unavailable", error instanceof Error ? error.name : "error");
    return new Map();
  }
}

/** A failure degrades the flag (no "Credential saved"), never the read. */
async function loadCredentialIds(ctx: ProjectRouteContext, session: AuthenticatedSession): Promise<ReadonlySet<string>> {
  if (!ctx.deps.listAccountSourcesWithCredential) return new Set();
  try {
    return await ctx.deps.listAccountSourcesWithCredential.execute({ actingRole: session.role, tenantId: session.tenantId });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn("accounts: project credential flags unavailable", error instanceof Error ? error.name : "error");
    return new Set();
  }
}

function respondForError(res: ServerResponse, route: string, error: unknown): void {
  if (error instanceof ProjectsValidationError || error instanceof ValidationError) {
    sendJson(res, 400, { error: "validation_failed", field: error.field } satisfies ErrorResponse);
  } else if (error instanceof ForbiddenError) {
    sendJson(res, 403, { error: "forbidden" } satisfies ErrorResponse);
  } else if (error instanceof ProjectNotFoundError || error instanceof ProjectSourceNotFoundError) {
    sendJson(res, 404, { error: "not_found" } satisfies ErrorResponse);
  } else {
    // eslint-disable-next-line no-console
    console.error(`accounts: ${route} failed — use case rejected`, error);
    sendJson(res, 503, { error: "unavailable" } satisfies ErrorResponse);
  }
}

async function requireSession(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, route: string): Promise<AuthenticatedSession | undefined> {
  try {
    return await resolveAuthenticatedSession(req, ctx.deps.resolveSession);
  } catch (error) {
    if (error instanceof AccountsAuthError) {
      sendJson(res, error.httpStatus, { error: "unauthenticated" } satisfies ErrorResponse);
      return undefined;
    }
    respondForError(res, route, error);
    return undefined;
  }
}

/** Reads a size-capped JSON body and parses it; sends the 4xx itself and returns undefined on failure. */
async function readBody<T>(req: IncomingMessage, res: ServerResponse, parse: (raw: unknown) => { success: true; data: T } | { success: false; error: { issues: readonly { path: readonly PropertyKey[] }[] } }): Promise<T | undefined> {
  let raw: unknown;
  try {
    raw = await readBoundedJsonBody(req);
  } catch (error) {
    sendJson(res, error instanceof PayloadTooLargeError ? 413 : 400, { error: error instanceof PayloadTooLargeError ? "payload_too_large" : "invalid_argument" } satisfies ErrorResponse);
    return undefined;
  }
  const parsed = parse(raw);
  if (!parsed.success) {
    // Field name only (first path segment): never the offending value or a path.
    const field = String(parsed.error.issues[0]?.path[0] ?? "body");
    sendJson(res, 400, { error: "validation_failed", field } satisfies ErrorResponse);
    return undefined;
  }
  return parsed.data;
}

const acting = (s: AuthenticatedSession) => ({ actingRole: s.role, actingUserId: s.userId, tenantId: s.tenantId });

async function withSession(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, route: string, run: (session: AuthenticatedSession) => Promise<void>): Promise<void> {
  const session = await requireSession(req, res, ctx, route);
  if (session === undefined) return;
  try {
    await run(session);
  } catch (error) {
    respondForError(res, route, error);
  }
}

export function handleListProjects(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext): Promise<void> {
  return withSession(req, res, ctx, "projects", async (session) => {
    const [projects, statuses, creds] = await Promise.all([ctx.deps.listAccountProjects.execute({ actingRole: session.role, tenantId: session.tenantId }), loadStatuses(ctx, session), loadCredentialIds(ctx, session)]);
    sendJson(res, 200, { projects: projects.map((p) => toProjectDto(p.project, p.sources, session.role, statuses, creds)) } satisfies ListProjectsResponse);
  });
}

export function handleGetProject(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string): Promise<void> {
  return withSession(req, res, ctx, "projects", async (session) => {
    const [p, statuses, creds] = await Promise.all([ctx.deps.getAccountProject.execute({ actingRole: session.role, tenantId: session.tenantId, projectId }), loadStatuses(ctx, session), loadCredentialIds(ctx, session)]);
    sendJson(res, 200, { project: toProjectDto(p.project, p.sources, session.role, statuses, creds) } satisfies ProjectResponse);
  });
}

export async function handleCreateProject(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext): Promise<void> {
  const session = await requireSession(req, res, ctx, "projects");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => createProjectRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const created: ProjectWithSources = await ctx.deps.createAccountProject.execute({ ...acting(session), ...body });
    sendJson(res, 201, { project: toProjectDto(created.project, created.sources, session.role, new Map(), await loadCredentialIds(ctx, session)) } satisfies ProjectResponse);
  } catch (error) {
    respondForError(res, "projects", error);
  }
}

export async function handleUpdateProject(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "projects");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => updateProjectRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    await ctx.deps.updateAccountProject.execute({ ...acting(session), projectId, ...body });
    const p = await ctx.deps.getAccountProject.execute({ actingRole: session.role, tenantId: session.tenantId, projectId });
    sendJson(res, 200, { project: toProjectDto(p.project, p.sources, session.role, await loadStatuses(ctx, session), await loadCredentialIds(ctx, session)) } satisfies ProjectResponse);
  } catch (error) {
    respondForError(res, "projects", error);
  }
}

export function handleDisableProject(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string): Promise<void> {
  return withSession(req, res, ctx, "projects", async (session) => {
    await ctx.deps.disableAccountProject.execute({ ...acting(session), projectId });
    const p = await ctx.deps.getAccountProject.execute({ actingRole: session.role, tenantId: session.tenantId, projectId });
    sendJson(res, 200, { project: toProjectDto(p.project, p.sources, session.role, await loadStatuses(ctx, session), await loadCredentialIds(ctx, session)) } satisfies ProjectResponse);
  });
}

/** `DELETE /projects/{id}[?purge=true]`: the project goes; indexed data stays unless the caller asks for the purge. */
export function handleDeleteProject(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string, purge: boolean): Promise<void> {
  return withSession(req, res, ctx, "projects", async (session) => {
    await ctx.deps.deleteAccountProject.execute({ ...acting(session), projectId, purge });
    sendJson(res, 200, {});
  });
}

/** `POST /projects/{id}/purge`: irreversible; the UI puts a separate confirm in front of it. */
export function handlePurgeProject(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string): Promise<void> {
  return withSession(req, res, ctx, "projects", async (session) => {
    const result = await ctx.deps.purgeAccountProjectData.execute({ ...acting(session), projectId });
    sendJson(res, 200, result satisfies PurgeProjectResponse);
  });
}

export async function handleAddProjectSource(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "project-sources");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => addProjectSourceRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const source = await ctx.deps.addAccountProjectSource.execute({ ...acting(session), projectId, ...body });
    sendJson(res, 201, { source: toSourceDto(source, session.role, undefined, undefined, (await loadCredentialIds(ctx, session)).has(source.id)) } satisfies ProjectSourceResponse);
  } catch (error) {
    respondForError(res, "project-sources", error);
  }
}

export async function handleUpdateProjectSource(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string, sourceId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "project-sources");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => updateProjectSourceRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const source = await ctx.deps.updateAccountProjectSource.execute({ ...acting(session), projectId, sourceId, ...body });
    sendJson(res, 200, { source: toSourceDto(source, session.role, undefined, undefined, (await loadCredentialIds(ctx, session)).has(source.id)) } satisfies ProjectSourceResponse);
  } catch (error) {
    respondForError(res, "project-sources", error);
  }
}

export function handleRemoveProjectSource(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string, sourceId: string): Promise<void> {
  return withSession(req, res, ctx, "project-sources", async (session) => {
    await ctx.deps.removeAccountProjectSource.execute({ ...acting(session), projectId, sourceId });
    sendJson(res, 200, {});
  });
}

export async function handleSetProjectSourcePolicy(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, projectId: string, sourceId: string): Promise<void> {
  const session = await requireSession(req, res, ctx, "project-source-policy");
  if (session === undefined) return;
  const body = await readBody(req, res, (raw) => setProjectSourcePolicyRequestSchema.safeParse(raw));
  if (body === undefined) return;
  try {
    const result = await ctx.deps.setAccountProjectSourcePolicy.execute({ ...acting(session), projectId, sourceId, ...body });
    sendJson(res, 200, result satisfies SetProjectSourcePolicyResponse);
  } catch (error) {
    respondForError(res, "project-source-policy", error);
  }
}

export function handleListRepoCandidates(req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext): Promise<void> {
  return withSession(req, res, ctx, "project-repo-candidates", async (session) => {
    const key = `project-discovery:${session.tenantId}:${session.userId}`;
    if (!ctx.rateLimiters.projectDiscovery.tryConsume(key)) {
      ctx.metrics.rateLimitRejections?.add(1, { route: "project-repo-candidates" });
      // eslint-disable-next-line no-console
      console.warn("accounts: rate limited", { route: "project-repo-candidates", key });
      sendJson(res, 429, { error: "rate_limited" } satisfies ErrorResponse);
      return;
    }
    const result = await ctx.deps.listAccountRepoCandidates.execute({ actingRole: session.role, tenantId: session.tenantId });
    sendJson(res, 200, result satisfies RepoCandidatesResponse);
  });
}
