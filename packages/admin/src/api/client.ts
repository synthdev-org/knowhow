// The ONE fetch wrapper every packages/admin screen uses
// (docs/plans/plan-management-plane.md WP7). Every request:
//   - targets `/api/accounts` (accounts/adapters/http's listener);
//   - sends `credentials: "include"` so the `knowhow_session`/`knowhow_csrf`
//     cookies ride along (session handshake, §3.4/§3.5);
//   - is bounded by a 10s `AbortSignal.timeout` — a hung backend must never
//     hang a screen forever;
//   - redirects to the login route on a `401` response;
//   - retries exactly once, and ONLY for `GET`, when the request never
//     reaches the server at all (network failure or the timeout firing).
//     Mutating verbs (`POST`/`PATCH`/`DELETE`) are NEVER retried — D12: no
//     idempotency keys exist, so a lost response to e.g. `POST /api-keys`
//     must not risk double-issuing a key. Screens surface the failure for
//     an explicit user-initiated retry instead.
//
// Request/response bodies are typed against `@knowhow/accounts`'s
// `./http-contract` subpath export, imported here with `import type` only —
// no zod (or any other accounts runtime code) ships in the browser bundle
// (architecture rule 14 / ADR 0005's "backend isolation is structural").
import type {
  CallSiteDto,
  ConfigureOidcRequest,
  ConfluenceExportConfigDto,
  ConflictDispositionDto,
  ConflictStatusDto,
  CreateWikiConfluenceExportConfigRequest,
  DeleteIndexingPolicyResponse,
  DismissConflictRequest,
  EnrichmentLayerConfigDto,
  EnrichmentLayerConfigResponse,
  ErrorResponse,
  GetActivityResponse,
  GetLlmTotalCostResponse,
  GetLlmUsageSummaryResponse,
  GetOidcConfigResponse,
  IndexingDefaultResponse,
  IndexingPoliciesResponse,
  ListConflictsResponse,
  ListConfluencePagesResponse,
  ListConnectorHealthResponse,
  ListFailingDocumentsResponse,
  ListLlmUsageEntriesResponse,
  ListWebhookHealthResponse,
  LlmUsageGroupByDto,
  LlmUsageStatusDto,
  OidcConfigDto,
  OidcConfigResponse,
  RedeliverParkedEventsResponse,
  RetryConnectorSyncResponse,
  RevertResolutionRequest,
  SessionResponse,
  SetIndexingPolicyRequest,
  SetIndexingPolicyResponse,
  UpdateEnrichmentLayerConfigRequest,
  UpdateOidcConfigRequest,
  UpdateWikiConfluenceExportConfigRequest,
  WikiConfluenceExportConfigResponse,
} from "@knowhow/accounts/http-contract";
import type {
  BulkApproveConventionRulesResponse,
  ConventionRuleDecisionRequest,
  DecideConventionRuleResponse,
  ListConventionRulesResponse,
} from "@knowhow/accounts/http-contract";
import type {
  CreateProjectRequest,
  GithubRepositoriesResponse,
  ListGithubConnectionsResponse,
  ListProjectsResponse,
  ProjectResponse,
  ProjectSourceDto,
  PurgeProjectResponse,
  RepoCandidatesResponse,
  SetProjectSourcePolicyResponse,
  StartGithubConnectionRequest,
  StartGithubConnectionResponse,
  UpdateProjectRequest,
} from "@knowhow/accounts/http-contract";

// Re-exported so every admin screen keeps importing DTOs from this one
// front door ("../../api/client") rather than reaching past it into
// @knowhow/accounts/http-contract directly — Phase 3
// (plan-deliver-licensing.md) landed GET /api/accounts/license on that
// contract file in this same change, so the shape below is imported, not
// hand-duplicated.
export type { IndexingPolicyDto, StampedContainerDto } from "@knowhow/accounts/http-contract";
export type { ConfluenceExportConfigDto, EnrichmentLayerConfigDto, ErrorResponse, OidcConfigDto };

export type { ConventionRuleDto, ConventionRuleConflictResponse } from "@knowhow/accounts/http-contract";
export type { CreateProjectRequest, GithubConnectionDto, ListGithubConnectionsResponse, ProjectDto, ProjectSourceDto, RepoCandidatesResponse, StartGithubConnectionResponse } from "@knowhow/accounts/http-contract";

export const API_BASE_PATH = "/api/accounts";
export const REQUEST_TIMEOUT_MS = 10_000;
export const LOGIN_ROUTE = "/admin/login";
/** The public join screen behind a shared invite link; shown like the login route. */
export const JOIN_ROUTE = "/admin/join";

type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** Thrown when the server answered with a non-2xx HTTP response. `status`
 * is always present; `body` is the parsed `ErrorResponse` when the server
 * sent one (it always does, per contract §3.6) — undefined only if the
 * response body itself failed to parse as JSON. */
export class ApiHttpError extends Error {
  readonly status: number;
  readonly body: ErrorResponse | undefined;

  constructor(status: number, body: ErrorResponse | undefined) {
    super(body?.error ?? `request failed with status ${status}`);
    this.name = "ApiHttpError";
    this.status = status;
    this.body = body;
  }
}

/** Thrown when the request never got a response at all — a network
 * failure, or the 10s timeout firing (possibly after one retry, for
 * `GET`). Screens render this distinctly from `ApiHttpError`: there is no
 * status/body to inspect. */
export class ApiNetworkError extends Error {
  constructor(cause: unknown) {
    super("request failed: network error or timeout");
    this.name = "ApiNetworkError";
    this.cause = cause;
  }
}

export interface ApiClientDeps {
  /** Injectable seams for tests — default to the real `fetch`/navigation. */
  fetchImpl?: typeof fetch;
  navigate?: (path: string) => void;
}

function defaultNavigate(path: string): void {
  window.location.href = path;
}

async function parseJsonSafely(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function performFetch(
  fetchImpl: typeof fetch,
  method: HttpMethod,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> | undefined,
): Promise<Response> {
  const hasBody = body !== undefined;
  const headers: Record<string, string> = { ...extraHeaders };
  if (hasBody) {
    headers["content-type"] = "application/json";
  }
  return fetchImpl(`${API_BASE_PATH}${path}`, {
    method,
    credentials: "include",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: hasBody ? JSON.stringify(body) : undefined,
  });
}

/** Issues one request against `/api/accounts`. See the module header for
 * the retry/redirect/timeout contract. `extraHeaders` — currently only the
 * login screen's `x-csrf-token` (WP8, §3.5's double-submit check) — rides
 * alongside the standard `content-type`/credentials on every attempt,
 * including the GET retry. */
async function request<TResponse>(
  method: HttpMethod,
  path: string,
  body: unknown,
  deps: ApiClientDeps,
  extraHeaders?: Record<string, string>,
): Promise<TResponse> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const navigate = deps.navigate ?? defaultNavigate;

  let response: Response;
  try {
    response = await performFetch(fetchImpl, method, path, body, extraHeaders);
  } catch (firstError) {
    if (method !== "GET") {
      // eslint-disable-next-line no-console
      console.error("admin: request failed", { method, path, cause: firstError });
      throw new ApiNetworkError(firstError);
    }
    try {
      response = await performFetch(fetchImpl, method, path, body, extraHeaders);
    } catch (secondError) {
      // eslint-disable-next-line no-console
      console.error("admin: request failed after retry", { method, path, cause: secondError });
      throw new ApiNetworkError(secondError);
    }
  }

  if (response.status === 401) {
    navigate(LOGIN_ROUTE);
    const errorBody = (await parseJsonSafely(response)) as ErrorResponse | undefined;
    throw new ApiHttpError(401, errorBody);
  }

  if (!response.ok) {
    const errorBody = (await parseJsonSafely(response)) as ErrorResponse | undefined;
    throw new ApiHttpError(response.status, errorBody);
  }

  return (await parseJsonSafely(response)) as TResponse;
}

export function apiGet<TResponse>(path: string, deps: ApiClientDeps = {}): Promise<TResponse> {
  return request<TResponse>("GET", path, undefined, deps);
}

export function apiPost<TResponse, TRequest = unknown>(
  path: string,
  body: TRequest,
  deps: ApiClientDeps = {},
  /** Extra headers layered on top of the standard ones — currently only
   * the login screen's `x-csrf-token` (WP8). */
  headers?: Record<string, string>,
): Promise<TResponse> {
  return request<TResponse>("POST", path, body, deps, headers);
}

export function apiPatch<TResponse, TRequest = unknown>(
  path: string,
  body: TRequest,
  deps: ApiClientDeps = {},
): Promise<TResponse> {
  return request<TResponse>("PATCH", path, body, deps);
}

export function apiPut<TResponse, TRequest = unknown>(
  path: string,
  body: TRequest,
  deps: ApiClientDeps = {},
): Promise<TResponse> {
  return request<TResponse>("PUT", path, body, deps);
}

export function apiDelete<TResponse = void>(path: string, deps: ApiClientDeps = {}): Promise<TResponse> {
  return request<TResponse>("DELETE", path, undefined, deps);
}

/** `POST /api/accounts/logout` — revokes the session server-side and clears
 * the HttpOnly session cookie (which script cannot do itself). */
export function logout(deps: ApiClientDeps = {}): Promise<void> {
  return apiPost<void, undefined>("/logout", undefined, deps);
}

/** Deduped across every component that calls it in the same page load — a
 *  single in-flight `GET /session` promise, shared. `AppShell` (nav-gating
 *  the admin-only "OAuth clients" link) and several wrapped screens
 *  (Members/Connectors/Conflicts/SSO/Confluence-export) each independently
 *  need the viewer's role and previously each issued their own `GET
 *  /session` request — up to two calls per navigation, racy if the session
 *  state changed between them (code-review finding). Safe as a module-level
 *  singleton specifically because this is a full-page-reload app (no
 *  client-side router anywhere in `packages/admin` — `App.tsx`'s own header
 *  comment): the whole module graph re-executes on every navigation, so this
 *  cache's lifetime is exactly one page load, the same lifetime `AppShell`
 *  and the screen it wraps both mount within — never stale across
 *  navigations.
 *
 *  Bypassed (always issues a fresh, uncached call) whenever a caller
 *  supplies its own `fetchImpl` — the test seam every screen's `apiDeps`
 *  prop already uses — so test isolation between cases is unaffected. */
let cachedSessionPromise: Promise<SessionResponse> | null = null;

export function getSession(deps: ApiClientDeps = {}): Promise<SessionResponse> {
  if (deps.fetchImpl) {
    return apiGet<SessionResponse>("/session", deps);
  }
  if (!cachedSessionPromise) {
    cachedSessionPromise = apiGet<SessionResponse>("/session", deps).catch((error: unknown) => {
      cachedSessionPromise = null;
      throw error;
    });
  }
  return cachedSessionPromise;
}

/** `GET /api/accounts/conflicts` params (spec-reconciliation.md decision 7's
 * "Admin visibility" — `ConflictAdmin.listConflicts`'s request shape, cursor-
 * paginated). All optional; omitting `disposition`/`status` returns every
 * disposition/status (conflict-handlers.ts's own default). */
export interface ListConflictsParams {
  disposition?: ConflictDispositionDto;
  status?: ConflictStatusDto;
  limit?: number;
  cursor?: string;
}

/** `GET /api/accounts/conflicts` — available to any active member (read
 * access; the "Dismiss"/"Revert" mutations below are admin-only, enforced
 * server-side) per spec-reconciliation.md decision 7. */
export function getConflicts(
  params: ListConflictsParams = {},
  deps: ApiClientDeps = {},
): Promise<ListConflictsResponse> {
  const search = new URLSearchParams();
  if (params.disposition !== undefined) {
    search.set("disposition", params.disposition);
  }
  if (params.status !== undefined) {
    search.set("status", params.status);
  }
  if (params.limit !== undefined) {
    search.set("limit", String(params.limit));
  }
  if (params.cursor !== undefined) {
    search.set("cursor", params.cursor);
  }
  const queryString = search.toString();
  const querySuffix = queryString ? `?${queryString}` : "";
  return apiGet<ListConflictsResponse>(`/conflicts${querySuffix}`, deps);
}

/** `POST /api/accounts/conflicts/{id}/dismiss` — admin-only (CASL-enforced
 * server-side). Rejects with a 409 (`ApiHttpError.body.error ===
 * "already_resolved"`) if the target row is no longer `disposition:
 * 'unresolved', status: 'active'` — spec-reconciliation.md's "Race/already-
 * acted-on" UX rule. */
export function dismissConflict(conflictId: string, note: string, deps: ApiClientDeps = {}): Promise<void> {
  return apiPost<void, DismissConflictRequest>(`/conflicts/${conflictId}/dismiss`, { note }, deps);
}

/** `POST /api/accounts/conflicts/{id}/revert` — admin-only; same 409
 * "already resolved" contract as `dismissConflict` above. */
export function revertResolution(conflictId: string, note: string, deps: ApiClientDeps = {}): Promise<void> {
  return apiPost<void, RevertResolutionRequest>(`/conflicts/${conflictId}/revert`, { note }, deps);
}

/** `GET /api/accounts/connectors/health` — docs/specs/spec-connector-
 * health.md Decision 1/2. Available to both admin and member roles (a
 * visibility decision, like `getLicenseStatus`/`getConflicts` above) — no
 * `tenantId`/pagination params: the backend returns every configured pull
 * connector's health row for the calling tenant in one response (Decision
 * 1's signature takes only `tenantId`, resolved server-side from the
 * session — Assumption A4's ≤50-container performance ceiling covers this;
 * beyond that, `ConnectorsPanel` paginates the already-fetched list
 * client-side). */
export function getConnectorHealth(deps: ApiClientDeps = {}): Promise<ListConnectorHealthResponse> {
  return apiGet<ListConnectorHealthResponse>("/connectors/health", deps);
}

/** `GET /api/accounts/connectors/failing-documents` — admin only (a member
 * gets 403). `total` counts every failing document of the container; the
 * server caps `limit` at 50. */
export function getFailingDocuments(connectorInstance: string, containerKey: string, limit = 10, deps: ApiClientDeps = {}): Promise<ListFailingDocumentsResponse> {
  const search = new URLSearchParams({ connectorInstance, containerKey, limit: String(limit) });
  return apiGet<ListFailingDocumentsResponse>(`/connectors/failing-documents?${search.toString()}`, deps);
}

/** `GET /api/accounts/activity` — docs/specs/spec-activity.md. Both roles.
 * A `404` means the server runs with ACTIVITY_ENABLED=false (callers hide
 * the section); a `null` block in the response means that source failed. */
export function getActivity(deps: ApiClientDeps = {}): Promise<GetActivityResponse> {
  return apiGet<GetActivityResponse>("/activity", deps);
}

/** `GET /api/accounts/connectors/webhook-health` — docs/specs/spec-connector-
 * health.md Decision 1/2 (plan-deliver-connector-health.md WP3). Same
 * both-roles/no-params/client-side-pagination shape as `getConnectorHealth`
 * above — the backend returns every configured webhook container's health
 * row for the calling tenant in one response. */
export function getWebhookHealth(deps: ApiClientDeps = {}): Promise<ListWebhookHealthResponse> {
  return apiGet<ListWebhookHealthResponse>("/connectors/webhook-health", deps);
}

/** `GET /api/accounts/confluence-pages` params — docs/specs/spec-manage-
 * confluence-index.md Decision 3 (plan-manage-confluence-index.md WP3/WP4).
 * `limit` is omitted by `ConfluencePagesScreen`'s own call site (the server
 * clamps to its own default of 50 either way — Decision 3), kept optional
 * here only so a future/other caller isn't forced to pass it. */
export interface ListConfluencePagesParams {
  cursor?: string;
  limit?: number;
  needsAttentionOnly?: boolean;
  search?: string;
}

/** `GET /api/accounts/confluence-pages` — docs/specs/spec-manage-confluence-
 * index.md Decision 3 (plan-manage-confluence-index.md WP3/WP4). Available
 * to both admin and member roles (same visibility posture as
 * `getConnectorHealth`/`getConflicts` above). Unlike `getConnectorHealth`,
 * this report IS server-side cursor-paginated with two server-side filters
 * (Performance NFR: a tenant's Confluence page count can reach into the
 * thousands) — closer to `listLlmUsageEntries`'s `URLSearchParams`-building
 * shape than to `getConnectorHealth`'s no-param call. An empty `search`
 * string is treated as "no filter" (mirrors the server's own
 * `emptyToUndefined` — never sent as `search=` at all), so a cleared search
 * box returns to the unfiltered result exactly like omitting the param. */
export function listConfluencePages(params: ListConfluencePagesParams = {}, deps: ApiClientDeps = {}): Promise<ListConfluencePagesResponse> {
  const search = new URLSearchParams();
  if (params.cursor !== undefined) {
    search.set("cursor", params.cursor);
  }
  if (params.limit !== undefined) {
    search.set("limit", String(params.limit));
  }
  if (params.needsAttentionOnly) {
    search.set("needsAttentionOnly", "true");
  }
  if (params.search !== undefined && params.search !== "") {
    search.set("search", params.search);
  }
  const queryString = search.toString();
  const querySuffix = queryString ? `?${queryString}` : "";
  return apiGet<ListConfluencePagesResponse>(`/confluence-pages${querySuffix}`, deps);
}

/** `POST /api/accounts/connectors/{instance}/{container}/retry` —
 * docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
 * health.md WP5). Admin-only (CASL-enforced server-side); the returned
 * `{status: 'requested'}` acknowledges the enqueue only — it never claims
 * the sync itself has completed (this SPA has zero polling anywhere; the
 * real outcome is only visible on the caller's next reload). Rate-limited
 * per tenant server-side (`CONNECTOR_ACTION_TENANT_LIMIT`) — a `429`
 * surfaces as an ordinary `ApiHttpError`, handled by the caller like any
 * other action failure. */
export function retryConnectorSync(connectorInstance: string, containerKey: string, deps: ApiClientDeps = {}): Promise<RetryConnectorSyncResponse> {
  return apiPost<RetryConnectorSyncResponse, undefined>(
    `/connectors/${encodeURIComponent(connectorInstance)}/${encodeURIComponent(containerKey)}/retry`,
    undefined,
    deps,
  );
}

/** `POST /api/accounts/connectors/{instance}/{container}/clear-quarantine`
 * — docs/specs/spec-connector-health.md Decision 3. Admin-only; SYNCHRONOUS
 * (unlike `retryConnectorSync` above) — resolves once the field write has
 * actually completed, so the caller can refresh the row's real state
 * immediately. Deliberately NOT rate-limited server-side (Decision 3's
 * explicit exclusion — a single fast idempotent DB write). */
export function clearConnectorQuarantine(connectorInstance: string, containerKey: string, deps: ApiClientDeps = {}): Promise<void> {
  return apiPost<void, undefined>(
    `/connectors/${encodeURIComponent(connectorInstance)}/${encodeURIComponent(containerKey)}/clear-quarantine`,
    undefined,
    deps,
  );
}

/** `POST /api/accounts/webhook-containers/{id}/redeliver` — docs/specs/spec-
 * connector-health.md Decision 3 (plan-deliver-connector-health.md WP6).
 * Admin-only; ASYNCHRONOUS (same shape as `retryConnectorSync` above) — the
 * returned `{status: 'requested'}` acknowledges the enqueue only, never the
 * redelivery's actual outcome (the real outcome is only visible on the
 * caller's next reload). Rate-limited per tenant server-side, sharing the
 * SAME `CONNECTOR_ACTION_TENANT_LIMIT` bucket `retryConnectorSync` consumes
 * (Decision 3: one shared bucket, not two) — a `429` surfaces as an
 * ordinary `ApiHttpError`, handled by the caller like any other action
 * failure. */
export function redeliverParkedEvents(containerId: string, deps: ApiClientDeps = {}): Promise<RedeliverParkedEventsResponse> {
  return apiPost<RedeliverParkedEventsResponse, undefined>(`/webhook-containers/${encodeURIComponent(containerId)}/redeliver`, undefined, deps);
}

/** `GET /api/accounts/oidc-config` — spec-sso.md R3-R6 (plan-sso-delivery.md
 * Phase 3). Available to any active member (read access; the mutations
 * below are admin-only, enforced server-side) — `oidcConfig` is `null` when
 * the tenant has never configured OIDC (not an error; spec's UX
 * "Empty/first-use"). */
export function getOidcConfig(deps: ApiClientDeps = {}): Promise<GetOidcConfigResponse> {
  return apiGet<GetOidcConfigResponse>("/oidc-config", deps);
}

/** `POST /api/accounts/oidc-config` — creates the tenant's first OIDC
 * configuration (R3). Admin-only (CASL-enforced server-side); rejected
 * typed (409 `already_exists`) if one already exists for this tenant —
 * `updateOidcConfig` below is used instead once one does. The issuer's
 * discovery document is validated server-side before the row is written
 * (R4) — this IS "Test connection," no separate dry-run endpoint. */
export function configureOidc(input: ConfigureOidcRequest, deps: ApiClientDeps = {}): Promise<OidcConfigResponse> {
  return apiPost<OidcConfigResponse, ConfigureOidcRequest>("/oidc-config", input, deps);
}

/** `PUT /api/accounts/oidc-config` — replaces the tenant's existing OIDC
 * configuration wholesale (an omitted `clientSecret` keeps the stored one,
 * per `contract.ts`'s own header comment on
 * `updateOidcConfigRequestSchema`). Admin-only; same discovery-validation
 * gate as `configureOidc` above. */
export function updateOidcConfig(input: UpdateOidcConfigRequest, deps: ApiClientDeps = {}): Promise<OidcConfigResponse> {
  return apiPut<OidcConfigResponse, UpdateOidcConfigRequest>("/oidc-config", input, deps);
}

/** `POST /api/accounts/wiki/confluence-export-config` — docs/plans/
 * plan-complete-wiki.md Phase 4. Creates the tenant's first Confluence
 * export configuration. Admin-only (CASL-enforced server-side); `apiToken`
 * is required on create — the underlying `api_token_ciphertext` column has
 * no "unconfigured" state (`@knowhow/wiki`'s `CreateConfluenceExportConfigInput`
 * doc comment). There is no `GET` counterpart in this phase — the calling
 * screen tracks whichever config it already knows about (from a create/
 * update response earlier in the same session) locally, deciding create vs.
 * `updateWikiConfluenceExportConfig` below the same way `SsoSettingsScreen`
 * decides `configureOidc` vs. `updateOidcConfig`, from local state rather
 * than a fetch. */
export function createWikiConfluenceExportConfig(
  input: CreateWikiConfluenceExportConfigRequest,
  deps: ApiClientDeps = {},
): Promise<WikiConfluenceExportConfigResponse> {
  return apiPost<WikiConfluenceExportConfigResponse, CreateWikiConfluenceExportConfigRequest>("/wiki/confluence-export-config", input, deps);
}

/** `PUT /api/accounts/wiki/confluence-export-config` — full-replaces
 * `baseUrl`/`spaceKey`/`rootPageId`; `apiToken` follows the omitted-means-
 * unchanged / `clearApiToken: true`-means-clear-and-disable / explicit-
 * value-means-rotate three-way convention `UpdateWikiConfluenceExportConfigRequest`'s
 * own doc comment documents (contract.ts). Admin-only; 404s
 * (`ApiHttpError.body.error === "not_found"`) if the tenant has no config
 * yet — the calling screen only ever issues this after a successful create
 * response. */
export function updateWikiConfluenceExportConfig(
  input: UpdateWikiConfluenceExportConfigRequest,
  deps: ApiClientDeps = {},
): Promise<WikiConfluenceExportConfigResponse> {
  return apiPut<WikiConfluenceExportConfigResponse, UpdateWikiConfluenceExportConfigRequest>("/wiki/confluence-export-config", input, deps);
}

/** `POST /api/accounts/wiki/confluence-export-config/disable` — the pause
 * switch (mirrors `WebhookContainerAdmin.disable`'s identical role):
 * idempotent, sets `status: 'disabled'` without touching the stored
 * credential. Admin-only. No request body; the `204` response carries no
 * body either (see `wiki-export-handlers.ts`'s own handler), hence
 * `Promise<void>`. */
export function disableWikiConfluenceExportConfig(deps: ApiClientDeps = {}): Promise<void> {
  return apiPost<void, undefined>("/wiki/confluence-export-config/disable", undefined, deps);
}

/** `GET /api/accounts/enrichment-config?source=<source>` — docs/plans/
 * plan-improve-code-indexing.md Phase 3/4. Available to any active member
 * (`read EnrichmentLayerConfig` is granted unconditionally; the mutation
 * below is admin-only, enforced server-side) — always resolves to a real
 * `EnrichmentLayerConfigDto`, falling back to the source-type default when
 * no per-tenant override row exists yet (unlike `getOidcConfig`, there is no
 * `null`/"never configured" state here). */
export function getEnrichmentLayerConfig(source: string, deps: ApiClientDeps = {}): Promise<EnrichmentLayerConfigResponse> {
  const search = new URLSearchParams({ source });
  return apiGet<EnrichmentLayerConfigResponse>(`/enrichment-config?${search.toString()}`, deps);
}

/** `PUT /api/accounts/enrichment-config` — admin-only. Partial: only the
 * provided field(s) are written (`UpdateEnrichmentLayerConfigRequest`'s own
 * `.refine` requires at least one of `layer2Enabled`/`layer4Enabled`, per
 * `contract.ts`). */
export function updateEnrichmentLayerConfig(input: UpdateEnrichmentLayerConfigRequest, deps: ApiClientDeps = {}): Promise<EnrichmentLayerConfigResponse> {
  return apiPut<EnrichmentLayerConfigResponse, UpdateEnrichmentLayerConfigRequest>("/enrichment-config", input, deps);
}

/** `GET /api/accounts/indexing-policies` — docs/plans/plan-container-indexing-
 * policy.md Phase 4. Any member may read; mutations are admin-only. */
export function getIndexingPolicies(deps: ApiClientDeps = {}): Promise<IndexingPoliciesResponse> {
  return apiGet<IndexingPoliciesResponse>("/indexing-policies", deps);
}

/** `PUT /api/accounts/indexing-policies` — admin-only; MERGES into the row (an
 * omitted field keeps its stored value, `null` = inherit). */
export function setIndexingPolicy(input: SetIndexingPolicyRequest, deps: ApiClientDeps = {}): Promise<SetIndexingPolicyResponse> {
  return apiPut<SetIndexingPolicyResponse, SetIndexingPolicyRequest>("/indexing-policies", input, deps);
}

/** `DELETE /api/accounts/indexing-policies?source=&containerKey=` — admin-only. */
export function deleteIndexingPolicy(source: string, containerKey: string, deps: ApiClientDeps = {}): Promise<DeleteIndexingPolicyResponse> {
  const search = new URLSearchParams({ source, containerKey });
  return apiDelete<DeleteIndexingPolicyResponse>(`/indexing-policies?${search.toString()}`, deps);
}

/** `GET /api/accounts/indexing-default` — the tenant's default for containers with no policy row. */
export function getIndexingDefault(deps: ApiClientDeps = {}): Promise<IndexingDefaultResponse> {
  return apiGet<IndexingDefaultResponse>("/indexing-default", deps);
}

/** `PUT /api/accounts/indexing-default` — admin-only. */
export function setIndexingDefault(llmEnrichmentDefault: boolean, deps: ApiClientDeps = {}): Promise<IndexingDefaultResponse> {
  return apiPut<IndexingDefaultResponse, { llmEnrichmentDefault: boolean }>("/indexing-default", { llmEnrichmentDefault }, deps);
}

/** `GET /api/accounts/llm-usage/summary` params — docs/specs/spec-llm-usage-
 * dashboard.md Decision 3. `from`/`to` are ISO timestamps (`to` exclusive,
 * matching `UsageRangeOpts`'s own convention); `groupBy` is required, no
 * server-side default (`llm-usage-handlers.ts`'s `handleGetLlmUsageSummary`
 * 400s on a missing/invalid value). */
export interface GetLlmUsageSummaryParams {
  from: string;
  to: string;
  groupBy: LlmUsageGroupByDto;
}

/** `GET /api/accounts/llm-usage/summary` — docs/specs/spec-llm-usage-
 * dashboard.md Decision 1-3 (plan-llm-usage-dashboard.md WP3). Available to
 * both admin and member roles (`read, "LlmUsage"` — Decision 2, ungated by
 * role, same visibility posture as `getConnectorHealth`/`getConflicts`
 * above). Server-side rejects `to - from > 90 days` with a `400`
 * (Decision 4) — surfaces as an ordinary `ApiHttpError`, handled by the
 * caller like any other fetch failure. */
export function getLlmUsageSummary(params: GetLlmUsageSummaryParams, deps: ApiClientDeps = {}): Promise<GetLlmUsageSummaryResponse> {
  const search = new URLSearchParams({ from: params.from, to: params.to, groupBy: params.groupBy });
  return apiGet<GetLlmUsageSummaryResponse>(`/llm-usage/summary?${search.toString()}`, deps);
}

/** `GET /api/accounts/llm-usage/total-cost` params — same `from`/`to`
 * convention as `GetLlmUsageSummaryParams` above. 90-day-capped server-side
 * (`llm-usage-handlers.ts`'s own header comment, code-review finding — the
 * route stays unrate-limited only because it's a single bounded query,
 * which requires the bound to actually be enforced), and the calling screen
 * only ever requests the same client-side-capped range the picker itself
 * enforces anyway. */
export interface GetLlmTotalCostParams {
  from: string;
  to: string;
}

/** `GET /api/accounts/llm-usage/total-cost` — docs/specs/spec-llm-usage-
 * dashboard.md Decision 1-3 (plan-llm-usage-dashboard.md WP3). Same both-
 * roles visibility as `getLlmUsageSummary` above. */
export function getLlmTotalCost(params: GetLlmTotalCostParams, deps: ApiClientDeps = {}): Promise<GetLlmTotalCostResponse> {
  const search = new URLSearchParams({ from: params.from, to: params.to });
  return apiGet<GetLlmTotalCostResponse>(`/llm-usage/total-cost?${search.toString()}`, deps);
}

/** `GET /api/accounts/llm-usage/entries` params — docs/specs/spec-llm-usage-
 * dashboard.md Decision 1/3 (plan-llm-usage-dashboard.md WP4). `provider`/
 * `model`/`callSite`/`status` mirror `UsageEntryFilters` (all optional,
 * combinable); `cursor`/`limit` are the same opaque-cursor convention as
 * `getConflicts` above. Server-side rejects `limit > 50` with a `400`
 * (Assumption A9) and `to - from > 90 days` with a `400` (Decision 4) —
 * both surface as an ordinary `ApiHttpError`. */
export interface ListLlmUsageEntriesParams {
  from: string;
  to: string;
  provider?: string;
  model?: string;
  callSite?: CallSiteDto;
  status?: LlmUsageStatusDto;
  cursor?: string;
  limit?: number;
}

/** `GET /api/accounts/llm-usage/entries` — docs/specs/spec-llm-usage-
 * dashboard.md Decision 1-3 (plan-llm-usage-dashboard.md WP4). Same both-
 * roles visibility as `getLlmUsageSummary` above — backs the drill-down
 * table (`UsageEntriesTable.tsx`). */
// Shared by `listLlmUsageEntries` and `buildExportLlmUsageCsvUrl` below
// (code-review finding — the two had drifted into two copies of the
// identical provider/model/callSite/status param-building block; the export
// URL must never silently diverge from what the table's filters request).
function appendUsageEntryFilterParams(search: URLSearchParams, params: Pick<ListLlmUsageEntriesParams, "provider" | "model" | "callSite" | "status">): void {
  if (params.provider !== undefined) {
    search.set("provider", params.provider);
  }
  if (params.model !== undefined) {
    search.set("model", params.model);
  }
  if (params.callSite !== undefined) {
    search.set("callSite", params.callSite);
  }
  if (params.status !== undefined) {
    search.set("status", params.status);
  }
}

export function listLlmUsageEntries(params: ListLlmUsageEntriesParams, deps: ApiClientDeps = {}): Promise<ListLlmUsageEntriesResponse> {
  const search = new URLSearchParams({ from: params.from, to: params.to });
  appendUsageEntryFilterParams(search, params);
  if (params.cursor !== undefined) {
    search.set("cursor", params.cursor);
  }
  if (params.limit !== undefined) {
    search.set("limit", String(params.limit));
  }
  return apiGet<ListLlmUsageEntriesResponse>(`/llm-usage/entries?${search.toString()}`, deps);
}

/** `GET /api/accounts/llm-usage/entries/export.csv` params — docs/specs/
 * spec-llm-usage-dashboard.md Decision 1/3 (plan-llm-usage-dashboard.md
 * WP5). Deliberately the SAME shape as `ListLlmUsageEntriesParams` minus
 * `cursor`/`limit` — the export always cursor-follows the entire filtered/
 * date-ranged result set server-side (Decision 1/`ExportLlmUsageCsv`'s own
 * internal pagination), it never accepts a page size from the caller. */
export interface ExportLlmUsageCsvParams {
  from: string;
  to: string;
  provider?: string;
  model?: string;
  callSite?: CallSiteDto;
  status?: LlmUsageStatusDto;
}

/** Builds the same-origin export URL from exactly the given params — no
 * other input. Exported (and used by `exportLlmUsageCsv` below) so
 * `UsageEntriesTable`'s own "the export URL is built from exactly the
 * table's current filter/date-range state" unit test (WP5's Tests
 * subsection) can assert on the URL directly without touching the DOM. */
export function buildExportLlmUsageCsvUrl(params: ExportLlmUsageCsvParams): string {
  const search = new URLSearchParams({ from: params.from, to: params.to });
  appendUsageEntryFilterParams(search, params);
  return `${API_BASE_PATH}/llm-usage/entries/export.csv?${search.toString()}`;
}

export interface ExportLlmUsageCsvDeps {
  /** Injectable seam for tests — defaults to `defaultTriggerDownload`
   * below. Given the same-origin export URL, resolves once the browser has
   * started the download. Note this can't distinguish a successful
   * download start from a same-origin error response (e.g. a 403/429/503
   * JSON error body instead of a CSV, per Assumption A4's "CASL/rate-limit
   * checks complete before any byte is written" ordering) — both fire the
   * iframe's `load` event identically; only a true network-level failure
   * (offline, DNS) fires `error` and rejects. The button's own loading
   * state (`UsageEntriesTable.tsx`) therefore always returns to normal on
   * resolution — a rejected/blocked export is only detectable, per the
   * Reliability NFR, by the missing CSV download itself, not by this
   * promise. */
  triggerDownload?: (url: string) => Promise<void>;
}

/** Browser-native download, NOT a fetch-then-blob dance (WP5's own text) —
 * the response already carries `Content-Disposition: attachment`
 * (Decision 3), so simply navigating a hidden `<iframe>` to the same-origin
 * URL rides the existing `knowhow_session` cookie (`credentials: "include"`
 * is `fetch`-only; a plain navigation already sends same-origin cookies)
 * and lets the browser's own download machinery take over — no manual
 * blob/`<a download>` construction, no risk of buffering the whole
 * (potentially large, cursor-followed) CSV in page memory first.
 *
 * The iframe's `load` event is the closest same-origin-navigation signal to
 * "the browser has started the download" available without `fetch` —
 * resolves the promise there, satisfying the button's "loading state until
 * the browser reports the download started" requirement (WP5/spec Flows).
 * The iframe is removed shortly after, once the browser has had time to
 * hand the response off to its download handling. */
function defaultTriggerDownload(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const iframe = document.createElement("iframe");
    iframe.style.display = "none";
    iframe.addEventListener("load", () => {
      resolve();
      window.setTimeout(() => iframe.remove(), 1000);
    });
    iframe.addEventListener("error", (event) => {
      reject(new ApiNetworkError(event));
      iframe.remove();
    });
    document.body.appendChild(iframe);
    iframe.src = url;
  });
}

/** `GET /api/accounts/llm-usage/entries/export.csv` — docs/specs/spec-llm-
 * usage-dashboard.md Decision 1/3 (plan-llm-usage-dashboard.md WP5). Same
 * both-roles visibility as `listLlmUsageEntries` above; rate-limited
 * server-side by `LLM_USAGE_EXPORT_TENANT_LIMIT` (Decision 3/Assumption
 * A5) — an exhausted bucket surfaces to the caller as a rejected promise
 * once the browser reports the resulting error response, handled by the
 * caller like any other action failure. */
export function exportLlmUsageCsv(params: ExportLlmUsageCsvParams, deps: ExportLlmUsageCsvDeps = {}): Promise<void> {
  const url = buildExportLlmUsageCsvUrl(params);
  const trigger = deps.triggerDownload ?? defaultTriggerDownload;
  return trigger(url);
}

// --- projects (docs/plans/plan-project-onboarding.md Phase 7) --------------------------------

export const listProjects = (deps: ApiClientDeps = {}) => apiGet<ListProjectsResponse>("/projects", deps);
export const createProject = (input: CreateProjectRequest, deps: ApiClientDeps = {}) =>
  apiPost<ProjectResponse, CreateProjectRequest>("/projects", input, deps);
export const updateProject = (id: string, input: UpdateProjectRequest, deps: ApiClientDeps = {}) =>
  apiPut<ProjectResponse, UpdateProjectRequest>(`/projects/${encodeURIComponent(id)}`, input, deps);
export const disableProject = (id: string, deps: ApiClientDeps = {}) =>
  apiPost<ProjectResponse, undefined>(`/projects/${encodeURIComponent(id)}/disable`, undefined, deps);
export const deleteProject = (id: string, purge: boolean, deps: ApiClientDeps = {}) =>
  apiDelete<unknown>(`/projects/${encodeURIComponent(id)}${purge ? "?purge=true" : ""}`, deps);
export const purgeProject = (id: string, deps: ApiClientDeps = {}) =>
  apiPost<PurgeProjectResponse, undefined>(`/projects/${encodeURIComponent(id)}/purge`, undefined, deps);
export const setProjectSourcePolicy = (
  projectId: string,
  sourceId: string,
  policy: { llmEnrichment?: boolean | null; layer2Enabled?: boolean | null; layer4Enabled?: boolean | null },
  deps: ApiClientDeps = {},
) => apiPut<SetProjectSourcePolicyResponse>(`/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/policy`, policy, deps);
/** Phase 8: replaces a source's pasted credential. The token is only ever sent here and in a create body, never read back. */
export const replaceProjectSourceCredential = (projectId: string, sourceId: string, token: string, deps: ApiClientDeps = {}) =>
  apiPut<{ source: ProjectSourceDto }>(`/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}`, { config: { token } }, deps);
export const getRepoCandidates = (deps: ApiClientDeps = {}) => apiGet<RepoCandidatesResponse>("/project-repo-candidates", deps);

// --- GitHub connections (plan-project-onboarding.md Phases 7B/7D). A pasted token is only ever sent inside a create/update body. ---

export const listGithubConnections = (deps: ApiClientDeps = {}) => apiGet<ListGithubConnectionsResponse>("/github/connections", deps);
export const startGithubConnection = (input: StartGithubConnectionRequest, deps: ApiClientDeps = {}) =>
  apiPost<StartGithubConnectionResponse, StartGithubConnectionRequest>("/github/connections/start", input, deps);
export const disconnectGithub = (id: string, deps: ApiClientDeps = {}) => apiDelete<unknown>(`/github/connections/${encodeURIComponent(id)}`, deps);
export const listGithubRepositories = (id: string, deps: ApiClientDeps = {}) =>
  apiGet<GithubRepositoriesResponse>(`/github/connections/${encodeURIComponent(id)}/repositories`, deps);

// --- conventions sourced rules (docs/plans/plan-conventions-sourced-rules.md Phase 4). Admin-only; the routes 404 unless CONVENTIONS_RULES_ENABLED. ---
export interface ListConventionRulesParams {
  profileId?: string;
  status?: "pending" | "approved" | "rejected" | "suspended" | "stale";
  cursor?: string;
  limit?: number;
}
export function listConventionRules(params: ListConventionRulesParams = {}, deps: ApiClientDeps = {}): Promise<ListConventionRulesResponse> {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
  const query = search.toString();
  return apiGet<ListConventionRulesResponse>(`/convention-rules${query ? `?${query}` : ""}`, deps);
}
export const decideConventionRule = (ruleId: string, input: ConventionRuleDecisionRequest, deps: ApiClientDeps = {}) =>
  apiPost<DecideConventionRuleResponse, ConventionRuleDecisionRequest>(`/convention-rules/${encodeURIComponent(ruleId)}/decision`, input, deps);
export const bulkApproveConventionRules = (profileId: string, sourceClass: string, deps: ApiClientDeps = {}) =>
  apiPost<BulkApproveConventionRulesResponse>("/convention-rules/bulk-approve", { profileId, sourceClass }, deps);
