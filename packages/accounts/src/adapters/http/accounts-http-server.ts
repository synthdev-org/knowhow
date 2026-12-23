// The ONE adapter accounts/ owns for its HTTP surface
// (docs/plans/plan-management-plane.md §2 D2/D14, §3 "The frozen contract"),
// mirroring packages/wiki/src/adapters/http/wiki-http-server.ts's
// `createWikiServer(deps, options)` factory shape line for line: a
// dedicated `node:http` `createServer(...)`, returned for the caller to
// `.listen(port)` on — NOT mounted as a sub-route on a shared app. Bespoke
// `node:http` (D2) — no Express/Fastify/Hono anywhere in this repo.
//
// WP1 shipped `/health`, `/ready`, and 404 for everything else. WP3 added
// §3.2's five auth routes (`/csrf`, `/register`, `/login`, `/logout`,
// `/session`) as dispatch branches in `handleRequest` below (route logic in
// auth-handlers.ts), the same way wiki's own `routeAuthenticated` grew route
// by route. WP4 added the eight member/invitation/password-reset routes the
// same way (route logic in member-handlers.ts). WP5 (this revision) adds
// §3.2's remaining three `/api-keys/*` routes the same way (route logic in
// api-key-handlers.ts). Handlers are a thin request-shape -> use-case-input
// mapping (D14): all CASL/`LastAdminError`/tenant-resolution logic already
// lives in `accounts/app`/`accounts/domain`.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Meter } from "@opentelemetry/api";
import type { AcceptInvitation } from "../../app/accept-invitation.js";
import type { ChangeRole } from "../../app/change-role.js";
import type { ClearAccountConnectorQuarantine } from "../../app/clear-account-connector-quarantine.js";
import type { CompleteOidcLogin } from "../../app/complete-oidc-login.js";
import type { ConfigureOidc } from "../../app/configure-oidc.js";
import type { CreateAccountWebhookContainer } from "../../app/create-webhook-container.js";
import type { CreateWikiConfluenceExportConfig } from "../../app/create-wiki-confluence-export-config.js";
import type { DisableAccountWebhookContainer } from "../../app/disable-webhook-container.js";
import type { DisableWikiConfluenceExportConfig } from "../../app/disable-wiki-confluence-export-config.js";
import type { DisableOidc } from "../../app/disable-oidc.js";
import type { DismissConflict } from "../../app/dismiss-conflict.js";
import type { GetAccountWebhookContainerHealth } from "../../app/get-webhook-container-health.js";
import type { ExportLlmUsageCsv } from "../../app/export-llm-usage-csv.js";
import type { GetConfluencePageReport } from "../../app/get-confluence-page-report.js";
import type { GetActivity } from "../../app/get-activity.js";
import type { GetConnectorFailingDocuments } from "../../app/get-connector-failing-documents.js";
import type { GetConnectorHealth } from "../../app/get-connector-health.js";
import type { GetEnrichmentLayerConfig } from "../../app/get-enrichment-layer-config.js";
import type { GetLlmTotalCost } from "../../app/get-llm-total-cost.js";
import type { GetLlmUsageSummary } from "../../app/get-llm-usage-summary.js";
import type { GetOidcConfig } from "../../app/get-oidc-config.js";
import type { GetWebhookHealth } from "../../app/get-webhook-health.js";
import type { ListLlmUsageEntries } from "../../app/list-llm-usage-entries.js";
import {
  handleCreateInviteLink,
  handleGetInviteLink,
  handleJoin,
  handleJoinPreview,
  handleRevokeInviteLink,
  inviteLinkNotWired,
  type InviteLinkUseCases,
} from "./invite-link-handlers.js";
import type { InviteMember } from "../../app/invite-member.js";
import type { ListAccountOAuthClients } from "../../app/list-oauth-clients.js";
import type { RedeliverAccountParkedEvents } from "../../app/redeliver-account-parked-events.js";
import type { RegisterAccountOAuthClient } from "../../app/register-oauth-client.js";
import type { RetryAccountConnectorSync } from "../../app/retry-account-connector-sync.js";
import type { IssueAccountApiKey } from "../../app/issue-api-key.js";
import type { IssueWebhookToken } from "../../app/issue-webhook-token.js";
import {
  handleIssueAgentKey,
  handleListAgentKeys,
  handleRevokeAgentKey,
  type AgentKeyHandlerDeps,
  type AgentKeyRouteContext,
} from "./agent-key-handlers.js";
import type { ListAccountApiKeys } from "../../app/list-api-keys.js";
import type { ListConflicts } from "../../app/list-conflicts.js";
import type { ListMembers } from "../../app/list-members.js";
import type { ListWebhookTokens } from "../../app/list-webhook-tokens.js";
import type { Login } from "../../app/login.js";
import type { Logout } from "../../app/logout.js";
import type { GetInstallStatus } from "../../app/get-install-status.js";
import type { RegisterAccount } from "../../app/register-account.js";
import type { RemoveMember } from "../../app/remove-member.js";
import type { RequestPasswordReset } from "../../app/request-password-reset.js";
import type { ResetPassword } from "../../app/reset-password.js";
import type { ResolveLoginMethod } from "../../app/resolve-login-method.js";
import type { ResolveSession } from "../../app/resolve-session.js";
import type { RevertResolution } from "../../app/revert-resolution.js";
import type { RevokeAccountApiKey } from "../../app/revoke-api-key.js";
import type { RevokeAccountOAuthClient } from "../../app/revoke-oauth-client.js";
import type { RevokeInvitation } from "../../app/revoke-invitation.js";
import type { RevokeWebhookToken } from "../../app/revoke-webhook-token.js";
import type { UpdateAccountWebhookContainer } from "../../app/update-webhook-container.js";
import type { IndexingPolicyHandlerDeps } from "./indexing-policy-handlers.js";
import {
  handleAddProjectSource,
  handleCreateProject,
  handleDeleteProject,
  handleDisableProject,
  handleGetProject,
  handleListProjects,
  handleListRepoCandidates,
  handlePurgeProject,
  handleRemoveProjectSource,
  handleSetProjectSourcePolicy,
  handleUpdateProject,
  handleUpdateProjectSource,
} from "./project-handlers.js";
import type { ProjectHandlerDeps, ProjectRouteContext } from "./project-handlers.js";
import { handleBulkApproveConventionRules, handleDecideConventionRule, handleListConventionRules } from "./convention-rule-handlers.js";
import type { ConventionRuleHandlerDeps, ConventionRuleRouteContext } from "./convention-rule-handlers.js";
import {
  handleDisconnectGithub,
  handleGithubManifestCallback,
  handleGithubSetupCallback,
  handleListGithubConnections,
  handleListGithubRepositories,
  handleStartGithubConnection,
} from "./github-handlers.js";
import type { UpdateEnrichmentLayerConfig } from "../../app/update-enrichment-layer-config.js";
import type { UpdateOidcConfig } from "../../app/update-oidc-config.js";
import type { UpdateWikiConfluenceExportConfig } from "../../app/update-wiki-confluence-export-config.js";
import { handleIssueApiKey, handleListApiKeys, handleRevokeApiKey, type ApiKeyRouteContext } from "./api-key-handlers.js";
import {
  handleCsrf,
  handleLogin,
  handleLoginMethod,
  handleLogout,
  handleInstall,
  handleRegister,
  handleSession,
  handleSsoCallback,
  handleStartOidc,
  type AuthRouteContext,
} from "./auth-handlers.js";
import {
  handleDismissConflict,
  handleListConflicts,
  handleRevertResolution,
  type ConflictRouteContext,
} from "./conflict-handlers.js";
import {
  handleClearConnectorQuarantine,
  handleRedeliverParkedEvents,
  handleRetryConnectorSync,
  type ConnectorActionRouteContext,
} from "./connector-action-handlers.js";
import { handleGetActivity, type ActivityRouteContext } from "./activity-handlers.js";
import { handleGetConnectorFailingDocuments, handleGetConnectorHealth, handleGetWebhookHealth, type ConnectorHealthRouteContext } from "./connector-health-handlers.js";
import { handleGetConfluencePageReport, type ConfluencePageRouteContext } from "./confluence-page-handlers.js";
import {
  handleGetEnrichmentLayerConfig,
  handleUpdateEnrichmentLayerConfig,
  type EnrichmentConfigRouteContext,
} from "./enrichment-config-handlers.js";
import {
  handleDeleteIndexingPolicy,
  handleGetIndexingDefault,
  handleGetIndexingPolicies,
  handleSetIndexingDefault,
  handleSetIndexingPolicy,
  type IndexingPolicyRouteContext,
} from "./indexing-policy-handlers.js";
import {
  handleExportLlmUsageCsv,
  handleGetLlmTotalCost,
  handleGetLlmUsageSummary,
  handleListLlmUsageEntries,
  type LlmUsageRouteContext,
} from "./llm-usage-handlers.js";
import {
  handleListOAuthClients,
  handleRegisterOAuthClient,
  handleRevokeOAuthClient,
  type OAuthClientRouteContext,
} from "./oauth-client-handlers.js";
import {
  handleConfigureOidc,
  handleDisableOidc,
  handleGetOidcConfig,
  handleUpdateOidcConfig,
  type OidcConfigRouteContext,
} from "./oidc-handlers.js";
import {
  handleAcceptInvitation,
  handleChangeRole,
  handleInviteMember,
  handleListMembers,
  handleRemoveMember,
  handleRequestPasswordReset,
  handleResetPasswordConfirm,
  handleRevokeInvitation,
  type MemberRouteContext,
} from "./member-handlers.js";
import {
  APIKEY_ISSUE_TENANT_LIMIT,
  AUTH_EMAIL_LIMIT,
  AUTH_IP_LIMIT,
  CONNECTOR_ACTION_TENANT_LIMIT,
  PROJECT_DISCOVERY_LIMIT,
  INVITE_TENANT_LIMIT,
  JOIN_IP_LIMIT,
  LLM_USAGE_EXPORT_TENANT_LIMIT,
  OIDC_CONFIG_TENANT_LIMIT,
  TokenBucketRateLimiter,
  WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT,
  AGENT_KEY_ISSUE_TENANT_LIMIT,
} from "./rate-limiter.js";
import {
  handleCreateWebhookContainer,
  handleDisableWebhookContainer,
  handleGetWebhookContainerHealth,
  handleIssueWebhookToken,
  handleListWebhookTokens,
  handleRevokeWebhookToken,
  handleUpdateWebhookContainer,
  type WebhookRouteContext,
} from "./webhook-handlers.js";
import {
  handleCreateWikiConfluenceExportConfig,
  handleDisableWikiConfluenceExportConfig,
  handleUpdateWikiConfluenceExportConfig,
  type WikiExportRouteContext,
} from "./wiki-export-handlers.js";

/** The maximum number of request-body bytes this transport will buffer
 * before answering `413` (§3.6's "Body over size cap" row) — deliberately
 * NOT copying wiki's `readJsonBody`, which buffers unbounded. 64 KiB is
 * generously above every real request shape in §3.3's DTO table (the
 * largest bodies are `register`/`invite` — a handful of short strings). */
export const MAX_BODY_BYTES = 65_536;

/** Thrown by {@link readBoundedJsonBody} once the accumulated body exceeds
 * {@link MAX_BODY_BYTES}. A route handler (WP3+) catches this and answers
 * the `413 {error:"payload_too_large"}` row of §3.6 — this module itself
 * throws no HTTP status, only a typed signal, per architecture rule 4 (no
 * transport types leaking into the thing that reads the stream). */
export class PayloadTooLargeError extends Error {
  constructor() {
    super(`accounts/adapters/http: request body exceeds MAX_BODY_BYTES (${MAX_BODY_BYTES})`);
    this.name = "PayloadTooLargeError";
  }
}

/** Reads and JSON-parses a request body, bounded by {@link MAX_BODY_BYTES}
 * (throws {@link PayloadTooLargeError} once exceeded — checked per chunk, so
 * an oversized body is rejected before it is ever fully buffered). Returns
 * `undefined` for an empty body, mirroring wiki's `readJsonBody` for that
 * one case. Malformed JSON propagates as `SyntaxError` — the caller maps
 * that to the `400 {error:"invalid_argument"}` row of §3.6, same as wiki
 * does for its own `parseSearchRequestBody` catch site. */
export async function readBoundedJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

/** Structural — a real `TokenBucketRateLimiter` (WP3's
 * `accounts/adapters/http/rate-limiter.ts`, copying wiki's own shape)
 * satisfies this; so does any fake a test constructs (rule-testing rule 4).
 */
export interface RateLimiter {
  tryConsume(key: string): boolean;
}

/** The four named buckets §3's WP3/WP4/WP5 sections fix
 * (`AUTH_IP_LIMIT`/`AUTH_EMAIL_LIMIT`/`INVITE_TENANT_LIMIT`/
 * `APIKEY_ISSUE_TENANT_LIMIT`) — each overridable independently so a test
 * can, e.g., starve just the invite-tenant bucket without touching the
 * others. WP1 declares the shape only; WP3-WP5 wire real defaults and
 * consume these from request handling. */
export interface AccountsRateLimiters {
  authIp?: RateLimiter;
  authEmail?: RateLimiter;
  inviteTenant?: RateLimiter;
  /** The invite-link join routes' per-IP bucket (`JOIN_IP_LIMIT`). */
  joinIp?: RateLimiter;
  apiKeyIssueTenant?: RateLimiter;
  webhookTokenIssueTenant?: RateLimiter;
  /** spec-agent-notes.md D13 — `POST /agent-keys` issuance. */
  agentKeyIssueTenant?: RateLimiter;
  /** docs/specs/spec-connector-health.md Decision 3 — shared by `POST
   * /connectors/{instance}/{container}/retry` (WP5) and (WP6) `POST
   * /webhook-containers/{id}/redeliver`; `clear-quarantine` never consumes
   * it. */
  connectorActionTenant?: RateLimiter;
  /** plan-project-onboarding.md Phase 5 — `GET /project-repo-candidates` (filesystem walk). */
  projectDiscovery?: RateLimiter;
  /** spec-sso.md R4 — `POST`/`PUT /oidc-config`'s discovery-triggering
   * issuance limit. */
  oidcConfigTenant?: RateLimiter;
  /** docs/specs/spec-llm-usage-dashboard.md Decision 3 — `GET /llm-usage/
   * entries/export.csv`'s repeated-request resource-exhaustion limit. */
  llmUsageExportTenant?: RateLimiter;
}

/**
 * One structural `{execute(input): Promise<output>}` field per §3.1's
 * use-case inventory, typed via `Pick<Class, "execute">` (an adapter may
 * import `app/` types, architecture rule 3's exemption for ports) — mirrors
 * `packages/wiki/src/adapters/http/ports.ts`'s own `GetPagePort`-style
 * convention exactly. The composition root's real use-case instances
 * satisfy these structurally, and so does any fake a unit test constructs.
 */
export interface AccountsServerDeps {
  registerAccount: Pick<RegisterAccount, "execute">;
  getInstallStatus: Pick<GetInstallStatus, "execute">;
  login: Pick<Login, "execute">;
  logout: Pick<Logout, "execute">;
  resolveSession: Pick<ResolveSession, "execute">;
  inviteMember: Pick<InviteMember, "execute">;
  acceptInvitation: Pick<AcceptInvitation, "execute">;
  listMembers: Pick<ListMembers, "execute">;
  changeRole: Pick<ChangeRole, "execute">;
  removeMember: Pick<RemoveMember, "execute">;
  revokeInvitation: Pick<RevokeInvitation, "execute">;
  /** plan-first-run.md Phase 3 — the shareable invite link and its two public
   * join routes. Optional so existing fixtures stay valid; the routes answer
   * `404` when absent. The composition root always wires it. */
  inviteLink?: InviteLinkUseCases;
  requestPasswordReset: Pick<RequestPasswordReset, "execute">;
  resetPassword: Pick<ResetPassword, "execute">;
  issueAccountApiKey: Pick<IssueAccountApiKey, "execute">;
  listAccountApiKeys: Pick<ListAccountApiKeys, "execute">;
  revokeAccountApiKey: Pick<RevokeAccountApiKey, "execute">;
  /** docs/plans/plan-oidc-machine-credentials.md Phase 3 —
   * `GET`/`POST /api/accounts/oauth-clients`,
   * `DELETE /api/accounts/oauth-clients/{id}`. Unlike the OIDC-config/wiki-
   * export-config quartets/trios below, these three are NOT optional — same
   * always-wired shape as the ApiKey trio immediately above (this feature
   * carries no kill-switch-gated management surface; only the resolve-time
   * `oauth` credential path is gated by `IDENTITY_OAUTH_ENABLED`). */
  registerAccountOAuthClient: Pick<RegisterAccountOAuthClient, "execute">;
  listAccountOAuthClients: Pick<ListAccountOAuthClients, "execute">;
  revokeAccountOAuthClient: Pick<RevokeAccountOAuthClient, "execute">;
  /** The composition root's real `IDENTITY_OAUTH_ENABLED` (code-review
   * finding — see this file's `oauthClientRouteContext`/contract.ts's
   * `ListOAuthClientsResponse` doc comment): surfaced on `GET
   * /oauth-clients` so the admin UI can warn that a client registered while
   * this is `false` can never actually authenticate, without gating
   * registration itself (comment immediately above: NOT kill-switch-gated).
   * OPTIONAL (defaults to `false`), same "don't widen every other
   * construction site" convention `confluenceExportIntervalMs` above already
   * uses — every existing test fixture stays valid unchanged. */
  oauthResolutionEnabled?: boolean;
  /** spec-webhook-connector.md's amendment to spec-accounts.md — six thin
   * wrappers over connectors/webhook's `WebhookContainerAdmin` and
   * identity/'s webhook-token trio. */
  createAccountWebhookContainer: Pick<CreateAccountWebhookContainer, "execute">;
  updateAccountWebhookContainer: Pick<UpdateAccountWebhookContainer, "execute">;
  disableAccountWebhookContainer: Pick<DisableAccountWebhookContainer, "execute">;
  issueAccountWebhookToken: Pick<IssueWebhookToken, "execute">;
  listAccountWebhookTokens: Pick<ListWebhookTokens, "execute">;
  revokeAccountWebhookToken: Pick<RevokeWebhookToken, "execute">;
  getAccountWebhookContainerHealth: Pick<GetAccountWebhookContainerHealth, "execute">;
  /** spec-reconciliation.md decision 7 — `GET /api/accounts/conflicts`,
   * `POST /api/accounts/conflicts/{id}/dismiss`,
   * `POST /api/accounts/conflicts/{id}/revert`; three thin wrappers over
   * indexing/'s `ConflictAdmin` port. */
  listConflicts: Pick<ListConflicts, "execute">;
  dismissConflict: Pick<DismissConflict, "execute">;
  revertResolution: Pick<RevertResolution, "execute">;
  /** docs/specs/spec-connector-health.md Decision 1/2 —
   * `GET /api/accounts/connectors/health`. */
  getConnectorHealth: Pick<GetConnectorHealth, "execute">;
  /** docs/specs/spec-connector-health.md diagnostic amendment — admin-only
   * `GET /api/accounts/connectors/failing-documents`. */
  getConnectorFailingDocuments: Pick<GetConnectorFailingDocuments, "execute">;
  /** docs/specs/spec-activity.md — `GET /api/accounts/activity`; absent
   * (ACTIVITY_ENABLED=false) means the route answers 404. */
  getActivity?: Pick<GetActivity, "execute">;
  /** docs/specs/spec-connector-health.md Decision 1/2 (plan-deliver-
   * connector-health.md WP3) — `GET /api/accounts/connectors/webhook-health`. */
  getWebhookHealth: Pick<GetWebhookHealth, "execute">;
  /** docs/plans/plan-improve-code-indexing.md Phase 3 — `GET`/`PUT
   * /api/accounts/enrichment-config`, thin wrappers over indexing/'s
   * `EnrichmentLayerConfigAdmin` port. Always wired (no kill-switch-gated
   * `undefined`, unlike the OIDC-config/wiki-export-config quartets/trios
   * below) — this feature carries no optional-provisioning gate. */
  getEnrichmentLayerConfig: Pick<GetEnrichmentLayerConfig, "execute">;
  updateEnrichmentLayerConfig: Pick<UpdateEnrichmentLayerConfig, "execute">;
  /** docs/plans/plan-container-indexing-policy.md Phase 4 — `/api/accounts/indexing-policies`
   * and `/indexing-default`. One optional group: absent => those routes 404 (like the
   * OIDC-config/wiki-export groups below); the composition root always wires it. */
  indexingPolicy?: Omit<IndexingPolicyHandlerDeps, "resolveSession">;
  /** docs/plans/plan-agent-notes.md Phase 2 — `/api/accounts/agent-keys*`. One optional group: absent => those routes 404. */
  agentKeys?: Omit<AgentKeyHandlerDeps, "resolveSession">;
  /** Reported on `GET /session` so the admin nav shows Agent keys only when the notes endpoint is on (AGENT_NOTES_ENABLED). Routes stay wired so keys remain revocable. */
  agentNotesEnabled?: boolean;
  /** docs/plans/plan-project-onboarding.md Phase 5 — `/api/accounts/projects*` and `/project-repo-candidates`.
   * One optional group: the composition root wires it only when PROJECTS_ENABLED is on; absent => those routes 404. */
  projects?: Omit<ProjectHandlerDeps, "resolveSession">;
  /** docs/plans/plan-conventions-sourced-rules.md Phase 3 - `/api/accounts/convention-rules*`. One optional group: the composition root wires it only when
   * CONVENTIONS_RULES_ENABLED is on; absent => those routes 404. */
  conventionRules?: Omit<ConventionRuleHandlerDeps, "resolveSession">;
  /** docs/specs/spec-manage-confluence-index.md Decision 3 (plan-manage-
   * confluence-index.md WP3) — `GET /api/accounts/confluence-pages`. */
  getConfluencePageReport: Pick<GetConfluencePageReport, "execute">;
  /** docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
   * health.md WP5) — `POST /api/accounts/connectors/{instance}/{container}/
   * retry` and `.../clear-quarantine`. */
  retryAccountConnectorSync: Pick<RetryAccountConnectorSync, "execute">;
  clearAccountConnectorQuarantine: Pick<ClearAccountConnectorQuarantine, "execute">;
  /** docs/specs/spec-connector-health.md Decision 3 (plan-deliver-connector-
   * health.md WP6) — `POST /api/accounts/webhook-containers/{id}/redeliver`. */
  redeliverAccountParkedEvents: Pick<RedeliverAccountParkedEvents, "execute">;

  /** docs/specs/spec-llm-usage-dashboard.md Decision 2 (plan-llm-usage-
   * dashboard.md WP2) — `GET /api/accounts/llm-usage/summary`,
   * `/total-cost`, `/entries`, `/entries/export.csv`. */
  getLlmUsageSummary: Pick<GetLlmUsageSummary, "execute">;
  getLlmTotalCost: Pick<GetLlmTotalCost, "execute">;
  listLlmUsageEntries: Pick<ListLlmUsageEntries, "execute">;
  exportLlmUsageCsv: Pick<ExportLlmUsageCsv, "execute">;

  /** spec-sso.md R3-R6 (plan-sso-delivery.md Phase 2) — the four OIDC-config
   * management-plane use cases behind `/api/accounts/oidc-config`.
   * DELIBERATELY OPTIONAL, unlike every other use-case field above: per
   * spec-sso.md's "Compatibility & rollout" section, when
   * `ACCOUNTS_SSO_ENABLED` is `false` the composition root does not
   * construct these at all, and the four oidc-config routes answer `404`
   * rather than 500 on an absent dependency (see `handleRequest`'s own
   * per-route presence check below) — "the new routes 404 and the
   * OIDC-config use cases are not wired at the composition root at all,
   * letting a self-hosted operator opt out entirely without a code change." */
  configureOidc?: Pick<ConfigureOidc, "execute">;
  updateOidcConfig?: Pick<UpdateOidcConfig, "execute">;
  disableOidc?: Pick<DisableOidc, "execute">;
  getOidcConfig?: Pick<GetOidcConfig, "execute">;

  /** spec-sso.md R7-R14 (plan-sso-delivery.md Phase 5) — `GET /login-method`,
   * `POST /sso/start`, `GET /sso/callback`. DELIBERATELY OPTIONAL, same
   * `ACCOUNTS_SSO_ENABLED`-gated convention as `configureOidc` above (see
   * `auth-handlers.ts`'s own `AuthHandlerDeps` doc comment — these three
   * fields flow straight through to it, this interface being a structural
   * superset). */
  resolveLoginMethod?: Pick<ResolveLoginMethod, "execute">;
  completeOidcLogin?: Pick<CompleteOidcLogin, "execute" | "abandon">;
  oidcRedirectUri?: string;

  /** docs/plans/plan-complete-wiki.md Phase 4 (spec-accounts.md's
   * amendment, Decision log #26) — the three wiki Confluence-export-config
   * management-plane use cases behind `/api/accounts/wiki/confluence-
   * export-config`. DELIBERATELY OPTIONAL, same WIKI_CONFLUENCE_EXPORT_
   * ENABLED-gated convention as `configureOidc` above — per
   * apps/server/src/config/wiki.config.ts, the AES-256-GCM encryption key
   * `ConfluenceExportConfigAdminService` needs to store an API token only
   * exists when `WIKI_CONFLUENCE_EXPORT_ENABLED=true`, so the composition
   * root does not construct these at all when it's off, and the three
   * wiki/confluence-export-config routes answer `404` rather than `500` on
   * a missing dependency (see `handleRequest`'s own per-route presence
   * check below). In practice all three are always present or all three
   * are always absent (one composition-root gate), same as the OIDC
   * quartet. */
  createWikiConfluenceExportConfig?: Pick<CreateWikiConfluenceExportConfig, "execute">;
  updateWikiConfluenceExportConfig?: Pick<UpdateWikiConfluenceExportConfig, "execute">;
  disableWikiConfluenceExportConfig?: Pick<DisableWikiConfluenceExportConfig, "execute">;
  /** The composition root's real `wikiConfig.confluenceExport.intervalMs`
   * (`apps/server/src/config/wiki.config.ts`) — a plain config value, not a
   * use-case port, same convention as `sessionTtlMs`/`trustedProxyHops`
   * below. Kept OPTIONAL (unlike those two) so every OTHER construction
   * site of `AccountsServerDeps` (every existing test fixture) doesn't need
   * to widen just for this one route group — mirrors `oidcRedirectUri`'s
   * own optional-plain-value treatment. Folded into `wikiExportRouteContext`'s
   * own presence check alongside the three use cases above: all four are
   * always present or all four are always absent. */
  confluenceExportIntervalMs?: number;

  /** §3's public-signup gate (D5) — `POST /register` answers `404` (never
   * `403`) when this is `false`. */
  publicSignupEnabled: boolean;
  /** §3.4 — used to compute the session cookie's `Max-Age`. */
  sessionTtlMs: number;
  /** §3's D4 — `client-ip.ts` (WP3)'s `trustedProxyHops` parameter, threaded
   * through so every rate-limit bucket key derives from the same trust
   * boundary. */
  trustedProxyHops: number;
  /** Overrides for tests; defaults to real `TokenBucketRateLimiter`
   * instances (WP3) when a given bucket is omitted — never a no-op stub. */
  rateLimiters?: AccountsRateLimiters;
  /** The already-bootstrapped global Meter (D13 — two OTel counters: failed
   * logins, rate-limit rejections). Type-only import from
   * `@opentelemetry/api`; omitted in tests that don't assert on metrics. */
  meter?: Meter;
  /** Clock seam for deterministic tests (rule-testing rule 6 — no
   * sleep-based waits; a fake clock instead). Defaults to `Date.now`. */
  now?: () => number;
}

export interface AccountsHttpServerOptions {
  /** `GET /ready` returns 200 only once this resolves `true` — mirrors
   * `createWikiServer`'s own `readinessCheck` option. Defaults to
   * always-ready. */
  readinessCheck?: () => Promise<boolean>;
}

/** `extraHeaders` (added WP3) lets a route set additional response headers
 * — namely `Set-Cookie` (session/CSRF cookies) — in the same call that
 * writes the JSON body, without depending on `res.setHeader` (kept off this
 * signature deliberately: `writeHead`'s own `headers` argument already
 * merges with anything set via `setHeader` beforehand, but every caller of
 * this function so far only ever needs to add headers, never call
 * `setHeader` separately — one call site, one code path). */
export function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

/** Strict positive-integer format for a `?limit=` query param: no leading
 * zero, no decimal point, no garbage suffix. `Number.parseInt` alone
 * silently truncates non-integer/garbage-suffixed input like "5.9" or
 * "5abc" to 5 instead of rejecting it (code-review finding) — this shared
 * helper is the single source of that grammar so `conflict-handlers.ts` and
 * `llm-usage-handlers.ts` can't drift from each other the way their
 * hand-copied constants previously did. Returns `null` for anything that
 * doesn't match; callers apply their own route-specific upper bound. */
export function parsePositiveIntParam(value: string): number | null {
  return /^[1-9][0-9]*$/.test(value) ? Number.parseInt(value, 10) : null;
}

/** `?<param>=` with an empty value must mean "no filter", same as omitting
 * the param entirely — `URLSearchParams.get` only maps a MISSING param to
 * `undefined` via `?? undefined`, not an empty string, so without this an
 * empty-value query param would pass `""` through to the downstream filter
 * and silently return zero rows instead of the unfiltered result the same
 * request without the param would give. Shared here (code-review finding)
 * after `llm-usage-handlers.ts` and `confluence-page-handlers.ts`
 * independently hand-copied the identical helper. */
export function emptyToUndefined(value: string | null): string | undefined {
  return value === null || value === "" ? undefined : value;
}

export function createAccountsServer(deps: AccountsServerDeps, options: AccountsHttpServerOptions = {}): { server: Server; close: () => Promise<void> } {
  const readinessCheck = options.readinessCheck ?? (() => Promise.resolve(true));

  // Resolved ONCE per server instance (not per request) — mirrors
  // `createWikiServer`'s own `const rateLimiter = deps.rateLimiter ?? new
  // TokenBucketRateLimiter(...)`. `deps.now` is the "clock seam for
  // deterministic tests" this file's own `AccountsServerDeps` doc comment
  // promises; threading it through here is what makes that promise real for
  // the two buckets WP3 actually consumes (`AUTH_IP_LIMIT`/
  // `AUTH_EMAIL_LIMIT`) when a test doesn't override `rateLimiters` directly.
  const clock = deps.now ?? (() => Date.now());
  const authRateLimiters = {
    authIp: deps.rateLimiters?.authIp ?? new TokenBucketRateLimiter(AUTH_IP_LIMIT, clock),
    authEmail: deps.rateLimiters?.authEmail ?? new TokenBucketRateLimiter(AUTH_EMAIL_LIMIT, clock),
  };
  // WP4's own bucket — the IP/email buckets above are shared with
  // member-handlers.ts (rate-limiter.ts's own header comment: AUTH_IP_LIMIT
  // is "shared across ... /password-reset/*, /invitations/accept"), so only
  // this one is new here.
  const inviteTenantRateLimiter = deps.rateLimiters?.inviteTenant ?? new TokenBucketRateLimiter(INVITE_TENANT_LIMIT, clock);
  // WP5's own bucket — api-key-handlers.ts's `POST /api-keys` issuance limit.
  const joinIpRateLimiter = deps.rateLimiters?.joinIp ?? new TokenBucketRateLimiter(JOIN_IP_LIMIT, clock);
  const apiKeyIssueTenantRateLimiter = deps.rateLimiters?.apiKeyIssueTenant ?? new TokenBucketRateLimiter(APIKEY_ISSUE_TENANT_LIMIT, clock);
  // webhook-handlers.ts's own bucket — `POST /webhook-tokens` issuance limit.
  const webhookTokenIssueTenantRateLimiter = deps.rateLimiters?.webhookTokenIssueTenant ?? new TokenBucketRateLimiter(WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT, clock);
  // connector-action-handlers.ts's own bucket — shared by `POST .../retry`
  // (WP5) and (WP6) `POST /webhook-containers/{id}/redeliver`; Decision 3's
  // ONE shared tenant-scoped bucket, not two.
  const projectDiscoveryRateLimiter = deps.rateLimiters?.projectDiscovery ?? new TokenBucketRateLimiter(PROJECT_DISCOVERY_LIMIT, clock);
  const agentKeyIssueTenantRateLimiter = deps.rateLimiters?.agentKeyIssueTenant ?? new TokenBucketRateLimiter(AGENT_KEY_ISSUE_TENANT_LIMIT, clock);
  const connectorActionTenantRateLimiter = deps.rateLimiters?.connectorActionTenant ?? new TokenBucketRateLimiter(CONNECTOR_ACTION_TENANT_LIMIT, clock);
  // oidc-handlers.ts's own bucket — `POST`/`PUT /oidc-config`'s discovery-
  // triggering issuance limit (spec-sso.md R4). Constructed unconditionally
  // like every other bucket here, even though it only ever gets consumed
  // when SSO is actually wired (see `AccountsServerDeps.configureOidc`'s own
  // doc comment) — harmless to construct if unused.
  const oidcConfigTenantRateLimiter = deps.rateLimiters?.oidcConfigTenant ?? new TokenBucketRateLimiter(OIDC_CONFIG_TENANT_LIMIT, clock);
  // llm-usage-handlers.ts's own bucket — `GET /llm-usage/entries/
  // export.csv`'s repeated-request resource-exhaustion limit
  // (docs/specs/spec-llm-usage-dashboard.md Decision 3; Assumption A5) — a
  // DIFFERENT threat model than connectorActionTenantRateLimiter above (see
  // rate-limiter.ts's own doc comment on LLM_USAGE_EXPORT_TENANT_LIMIT).
  const llmUsageExportTenantRateLimiter = deps.rateLimiters?.llmUsageExportTenant ?? new TokenBucketRateLimiter(LLM_USAGE_EXPORT_TENANT_LIMIT, clock);

  // D13: "Counters, created once in createAccountsServer when deps.meter is
  // present" — never per-request (OTel's own SDK dedupes repeated
  // createCounter calls with the same name, but there is no reason to pay
  // that lookup on every call either, same reasoning as
  // InstrumentedChatModel's histograms).
  const authMetrics = {
    loginFailures: deps.meter?.createCounter("knowhow.accounts.login.failures"),
    rateLimitRejections: deps.meter?.createCounter("knowhow.accounts.rate_limit.rejections"),
    ssoLoginFailures: deps.meter?.createCounter("knowhow.accounts.sso.login.failures"),
    ssoCallbackErrors: deps.meter?.createCounter("knowhow.accounts.sso.callback.errors"),
    claimRefusals: deps.meter?.createCounter("knowhow.accounts.install.claim.refusals"),
    joinOutcomes: deps.meter?.createCounter("knowhow.accounts.invite_link.join.outcomes"),
  };

  const authRouteContext: AuthRouteContext = { deps: { ...deps, projectsEnabled: deps.projects !== undefined, credentialedSources: deps.projects?.credentialedSources, conventionRulesEnabled: deps.conventionRules !== undefined, agentNotesEnabled: deps.agentNotesEnabled === true }, rateLimiters: authRateLimiters, metrics: authMetrics };
  // The SAME rate-limit-rejections counter as authRouteContext's own
  // metrics (D13 — one counter, every 429 site increments it) and the SAME
  // authIp/authEmail bucket instances — only inviteTenant is member-
  // handlers-specific.
  const memberRouteContext: MemberRouteContext = {
    deps,
    rateLimiters: { authIp: authRateLimiters.authIp, authEmail: authRateLimiters.authEmail, inviteTenant: inviteTenantRateLimiter, joinIp: joinIpRateLimiter },
    metrics: { rateLimitRejections: authMetrics.rateLimitRejections, joinOutcomes: authMetrics.joinOutcomes },
  };
  // The SAME rate-limit-rejections counter as the two contexts above (D13)
  // — only apiKeyIssueTenant is api-key-handlers-specific.
  const apiKeyRouteContext: ApiKeyRouteContext = {
    deps,
    rateLimiters: { apiKeyIssueTenant: apiKeyIssueTenantRateLimiter },
    metrics: { rateLimitRejections: authMetrics.rateLimitRejections },
  };
  // No rate limiter/metrics of its own — a read with no request body, same
  // as `GET /members`'s own no-bucket treatment.
  // No rate limiter/metrics of its own — a `plan-review` finding removed an
  // earlier draft's dedicated tenant-scoped bucket here (oauth-client-
  // handlers.ts's own header comment); same "no bucket needed" treatment as
  const oauthClientRouteContext: OAuthClientRouteContext = { deps, oauthResolutionEnabled: deps.oauthResolutionEnabled ?? false };
  // No rate limiter/metrics of its own — same "no bucket needed" treatment
  const conflictRouteContext: ConflictRouteContext = { deps };
  // No rate limiter/metrics of its own — same "no bucket needed" treatment
  const connectorHealthRouteContext: ConnectorHealthRouteContext = { deps };
  // No rate limiter/metrics of its own — same "no bucket needed" treatment
  // as connectorHealthRouteContext above.
  const confluencePageRouteContext: ConfluencePageRouteContext = { deps };
  // No rate limiter/metrics of its own — same "no bucket needed" treatment
  // as connectorHealthRouteContext/confluencePageRouteContext above.
  const enrichmentConfigRouteContext: EnrichmentConfigRouteContext = { deps };
  const indexingPolicyRouteContext: IndexingPolicyRouteContext | undefined = deps.indexingPolicy
    ? { deps: { ...deps.indexingPolicy, resolveSession: deps.resolveSession } }
    : undefined;
  const conventionRuleRouteContext: ConventionRuleRouteContext | undefined = deps.conventionRules ? { deps: { ...deps.conventionRules, resolveSession: deps.resolveSession } } : undefined;
  const projectRouteContext: ProjectRouteContext | undefined = deps.projects
    ? {
        deps: { ...deps.projects, resolveSession: deps.resolveSession },
        rateLimiters: { projectDiscovery: projectDiscoveryRateLimiter },
        metrics: { rateLimitRejections: authMetrics.rateLimitRejections },
      }
    : undefined;
  // The SAME rate-limit-rejections counter as every other context above
  // (D13) — only webhookTokenIssueTenant is webhook-handlers-specific.
  const webhookRouteContext: WebhookRouteContext = {
    deps,
    rateLimiters: { webhookTokenIssueTenant: webhookTokenIssueTenantRateLimiter },
    metrics: { rateLimitRejections: authMetrics.rateLimitRejections },
  };
  const agentKeyRouteContext: AgentKeyRouteContext | undefined = deps.agentKeys
    ? {
        deps: { ...deps.agentKeys, resolveSession: deps.resolveSession },
        rateLimiters: { agentKeyIssueTenant: agentKeyIssueTenantRateLimiter },
        metrics: { rateLimitRejections: authMetrics.rateLimitRejections },
      }
    : undefined;
  // The SAME rate-limit-rejections counter as every other context above
  // (D13) — only connectorActionTenant is connector-action-handlers-specific.
  const connectorActionRouteContext: ConnectorActionRouteContext = {
    deps,
    rateLimiters: { connectorActionTenant: connectorActionTenantRateLimiter },
    metrics: { rateLimitRejections: authMetrics.rateLimitRejections },
  };
  // The SAME rate-limit-rejections counter as every other context above
  // (D13) — only llmUsageExportTenant is llm-usage-handlers-specific, and
  // only handleExportLlmUsageCsv consumes it (the other three llm-usage
  // routes carry no bucket of their own, same "no bucket needed" treatment
  // as connectorHealthRouteContext above).
  const llmUsageRouteContext: LlmUsageRouteContext = {
    deps,
    rateLimiters: { llmUsageExportTenant: llmUsageExportTenantRateLimiter },
    metrics: { rateLimitRejections: authMetrics.rateLimitRejections },
  };
  // Built ONLY when every one of the four OIDC-config use cases is present
  // (see `AccountsServerDeps.configureOidc`'s own doc comment) — `undefined`
  // when SSO isn't wired, so `handleRequest`'s four oidc-config route
  // branches can 404 rather than call a handler with a missing dependency.
  // In practice all four are always present or all four are always absent
  // (the composition root wires them together, one `ssoEnabled` sub-gate),
  // but checking each independently costs nothing and needs no assumption
  // about how the caller constructed `deps`.
  const oidcConfigRouteContext: OidcConfigRouteContext | undefined =
    deps.configureOidc && deps.updateOidcConfig && deps.disableOidc && deps.getOidcConfig
      ? {
          deps: {
            configureOidc: deps.configureOidc,
            updateOidcConfig: deps.updateOidcConfig,
            disableOidc: deps.disableOidc,
            getOidcConfig: deps.getOidcConfig,
            resolveSession: deps.resolveSession,
            oidcRedirectUri: deps.oidcRedirectUri,
          },
          rateLimiters: { oidcConfigTenant: oidcConfigTenantRateLimiter },
          metrics: { rateLimitRejections: authMetrics.rateLimitRejections },
        }
      : undefined;
  // Built ONLY when every one of the three wiki Confluence-export-config use
  // cases (plus the plain `confluenceExportIntervalMs` config value) is
  // present — see `AccountsServerDeps.createWikiConfluenceExportConfig`'s
  // own doc comment. `undefined` when the export feature's encryption key
  // isn't provisioned (WIKI_CONFLUENCE_EXPORT_ENABLED=false), so
  // `handleRequest`'s three wiki/confluence-export-config route branches can
  // 404 rather than call a handler with a missing dependency — the exact
  // same `oidcConfigRouteContext` pattern immediately above, applied to a
  // different optional route group. No rate limiter/metrics of its own —
  // conflictRouteContext above (these three routes carry no dedicated
  // tenant-scoped bucket of their own, unlike webhook-tokens/oidc-config).
  const wikiExportRouteContext: WikiExportRouteContext | undefined =
    deps.createWikiConfluenceExportConfig &&
    deps.updateWikiConfluenceExportConfig &&
    deps.disableWikiConfluenceExportConfig &&
    deps.confluenceExportIntervalMs !== undefined
      ? {
          deps: {
            createWikiConfluenceExportConfig: deps.createWikiConfluenceExportConfig,
            updateWikiConfluenceExportConfig: deps.updateWikiConfluenceExportConfig,
            disableWikiConfluenceExportConfig: deps.disableWikiConfluenceExportConfig,
            resolveSession: deps.resolveSession,
            exportIntervalMs: deps.confluenceExportIntervalMs,
          },
        }
      : undefined;

  const httpServer = createServer((req, res) => {
    handleRequest(req, res, deps, readinessCheck, {
      auth: authRouteContext,
      member: memberRouteContext,
      apiKey: apiKeyRouteContext,
      oauthClient: oauthClientRouteContext,
      webhook: webhookRouteContext,
      agentKeys: agentKeyRouteContext,
      conflict: conflictRouteContext,
      connectorHealth: connectorHealthRouteContext,
      confluencePage: confluencePageRouteContext,
      enrichmentConfig: enrichmentConfigRouteContext,
      indexingPolicy: indexingPolicyRouteContext,
      projects: projectRouteContext,
      conventionRules: conventionRuleRouteContext,
      connectorAction: connectorActionRouteContext,
      llmUsage: llmUsageRouteContext,
      oidcConfig: oidcConfigRouteContext,
      wikiExport: wikiExportRouteContext,
    }).catch((cause: unknown) => {
      // A malformed %-escape in a path segment is the caller's mistake, not a server fault.
      if (cause instanceof URIError && !res.headersSent) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      }
      // eslint-disable-next-line no-console
      console.error("accounts: unhandled error handling request", cause);
    });
  });

  return {
    server: httpServer,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

// Bundles every route-group context `handleRequest` dispatches to — kept as
// a single object parameter (rather than one positional param per group) so
// the dispatch function's own arity stays readable as new route groups are
// added (WP5+).
interface RouteContexts {
  auth: AuthRouteContext;
  member: MemberRouteContext;
  apiKey: ApiKeyRouteContext;
  oauthClient: OAuthClientRouteContext;
  webhook: WebhookRouteContext;
  agentKeys: AgentKeyRouteContext | undefined;
  conflict: ConflictRouteContext;
  connectorHealth: ConnectorHealthRouteContext;
  confluencePage: ConfluencePageRouteContext;
  enrichmentConfig: EnrichmentConfigRouteContext;
  indexingPolicy: IndexingPolicyRouteContext | undefined;
  projects: ProjectRouteContext | undefined;
  conventionRules: ConventionRuleRouteContext | undefined;
  connectorAction: ConnectorActionRouteContext;
  llmUsage: LlmUsageRouteContext;
  oidcConfig: OidcConfigRouteContext | undefined;
  wikiExport: WikiExportRouteContext | undefined;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  // `deps`/`readinessCheck` are unused by the /health, /ready, and 404
  // branches — kept as parameters since every route below (and WP5's
  // still-to-come api-key routes) hangs off this same dispatch function,
  // per this file's own header comment.
  deps: AccountsServerDeps,
  readinessCheck: () => Promise<boolean>,
  routeContexts: RouteContexts,
): Promise<void> {
  const {
    auth: authRouteContext,
    member: memberRouteContext,
    apiKey: apiKeyRouteContext,
    oauthClient: oauthClientRouteContext,
    webhook: webhookRouteContext,
    agentKeys: agentKeyRouteContext,
    conflict: conflictRouteContext,
    connectorHealth: connectorHealthRouteContext,
    confluencePage: confluencePageRouteContext,
    enrichmentConfig: enrichmentConfigRouteContext,
    indexingPolicy: indexingPolicyRouteContext,
    projects: projectRouteContext,
    conventionRules: conventionRuleRouteContext,
    connectorAction: connectorActionRouteContext,
    llmUsage: llmUsageRouteContext,
    oidcConfig: oidcConfigRouteContext,
    wikiExport: wikiExportRouteContext,
  } = routeContexts;
  const url = new URL(req.url ?? "/", "https://internal");
  const method = req.method ?? "GET";

  if (url.pathname === "/health" && method === "GET") {
    sendJson(res, 200, { status: "ok" });
    return;
  }

  if (url.pathname === "/ready" && method === "GET") {
    const ready = await readinessCheck().catch(() => false);
    sendJson(res, ready ? 200 : 503, { ready });
    return;
  }

  // Each route group below is a self-contained "matches, dispatches, and
  // returns true" helper (mirrors `wiki-http-server.ts`'s own
  // `routeJsonApi`/`routeDisplayApp` shape) so this dispatcher stays a flat,
  // low-complexity sequence of group tries rather than one long chain of
  // per-route `if`s — every one of §3.2's/WP3-WP6's original route branches
  // still lives in exactly one of the group functions below, unchanged.
  if (await routeAuthRoutes(req, res, url, method, authRouteContext)) {
    return;
  }
  if (await routeMemberAndApiKeyRoutes(req, res, url, method, memberRouteContext, apiKeyRouteContext)) {
    return;
  }
  if (
    await routeManagementReadRoutes(req, res, url, method, {
      oauthClient: oauthClientRouteContext,
      connectorHealth: connectorHealthRouteContext,
      activity: { deps },
      confluencePage: confluencePageRouteContext,
      llmUsage: llmUsageRouteContext,
    })
  ) {
    return;
  }
  if (await routeWebhookRoutes(req, res, url, method, webhookRouteContext)) {
    return;
  }
  if (agentKeyRouteContext !== undefined && (await routeAgentKeyRoutes(req, res, url, method, agentKeyRouteContext))) {
    return;
  }
  if (await routeConflictAndConnectorActionRoutes(req, res, url, method, conflictRouteContext, connectorActionRouteContext)) {
    return;
  }
  if (await routeEnrichmentConfigRoutes(req, res, url, method, enrichmentConfigRouteContext)) {
    return;
  }
  if (indexingPolicyRouteContext !== undefined && (await routeIndexingPolicyRoutes(req, res, url, method, indexingPolicyRouteContext))) {
    return;
  }
  if (projectRouteContext !== undefined && (await routeProjectRoutes(req, res, url, method, projectRouteContext))) {
    return;
  }
  if (conventionRuleRouteContext !== undefined && (await routeConventionRuleRoutes(req, res, url, method, conventionRuleRouteContext))) {
    return;
  }
  if (await routeOptionalConfigRoutes(req, res, url, method, oidcConfigRouteContext, wikiExportRouteContext)) {
    return;
  }

  sendJson(res, 404, { error: "not_found" });
}

/** §3.2's five auth routes (WP3) plus spec-sso.md R7-R14's three login-flow
 * routes (plan-sso-delivery.md Phase 5). `deps` itself structurally
 * satisfies `AuthHandlerDeps`/every other narrow `*HandlerDeps` this
 * dispatch serves — no adapter object is built to bridge them. Returns
 * `true` iff a route matched (and therefore a response was already sent). */
async function routeAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  authRouteContext: AuthRouteContext,
): Promise<boolean> {
  if (await routeAuthCoreRoutes(req, res, url, method, authRouteContext)) {
    return true;
  }
  return routeSsoAuthRoutes(req, res, url, method, authRouteContext);
}

async function routeAuthCoreRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  authRouteContext: AuthRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/csrf" && method === "GET") {
    await handleCsrf(req, res, authRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/install" && method === "GET") {
    await handleInstall(req, res, authRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/register" && method === "POST") {
    await handleRegister(req, res, authRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/login" && method === "POST") {
    await handleLogin(req, res, authRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/logout" && method === "POST") {
    await handleLogout(req, res, authRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/session" && method === "GET") {
    await handleSession(req, res, authRouteContext);
    return true;
  }
  return false;
}

/** `authRouteContext.deps.resolveLoginMethod`/`completeOidcLogin` are
 * `undefined` when SSO isn't wired (ACCOUNTS_SSO_ENABLED=false); each
 * handler 404s on that internally (AuthHandlerDeps's own doc comment), same
 * per-handler-presence-check convention rather than an
 * `oidcConfigRouteContext`-style dispatch-level `undefined` context object,
 * since these three routes share `authRouteContext` with every other auth
 * route. */
async function routeSsoAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  authRouteContext: AuthRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/login-method" && method === "GET") {
    await handleLoginMethod(req, res, authRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/sso/start" && method === "POST") {
    await handleStartOidc(req, res, authRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/sso/callback" && method === "GET") {
    await handleSsoCallback(req, res, authRouteContext);
    return true;
  }
  return false;
}

/** §3.2's member/invitation/password-reset routes (WP4) plus §3.2's three
 * API-key routes (WP5) — grouped together since both share the same
 * "identity management" shape (session-authenticated tenant self-service).
 */
async function routeMemberAndApiKeyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  memberRouteContext: MemberRouteContext,
  apiKeyRouteContext: ApiKeyRouteContext,
): Promise<boolean> {
  if (await routeMemberCoreRoutes(req, res, url, method, memberRouteContext)) {
    return true;
  }
  if (await routeMemberMutationRoutes(req, res, url, method, memberRouteContext)) {
    return true;
  }
  return routeApiKeyRoutes(req, res, url, method, apiKeyRouteContext);
}

async function routeMemberCoreRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  memberRouteContext: MemberRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/invitations/accept" && method === "POST") {
    await handleAcceptInvitation(req, res, memberRouteContext);
    return true;
  }
  if (await routeInviteLinkRoutes(req, res, url, method, memberRouteContext)) {
    return true;
  }
  if (url.pathname === "/api/accounts/password-reset/request" && method === "POST") {
    await handleRequestPasswordReset(req, res, memberRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/password-reset/confirm" && method === "POST") {
    await handleResetPasswordConfirm(req, res, memberRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/members" && method === "GET") {
    await handleListMembers(req, res, memberRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/members/invite" && method === "POST") {
    await handleInviteMember(req, res, memberRouteContext);
    return true;
  }
  return false;
}

/** plan-first-run.md Phase 3's invite-link routes. */
async function routeInviteLinkRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  memberRouteContext: MemberRouteContext,
): Promise<boolean> {
  const handlers: Record<string, Partial<Record<string, typeof handleJoin>>> = {
    "/api/accounts/invite-link": { GET: handleGetInviteLink, POST: handleCreateInviteLink, DELETE: handleRevokeInviteLink },
    "/api/accounts/join/preview": { POST: handleJoinPreview },
    "/api/accounts/join": { POST: handleJoin },
  };
  const handler = handlers[url.pathname]?.[method];
  if (!handler) {
    return false;
  }
  const useCases = memberRouteContext.deps.inviteLink;
  if (useCases === undefined) {
    inviteLinkNotWired(res);
  } else {
    await handler(req, res, memberRouteContext, useCases);
  }
  return true;
}

/** The three parameterized member/invitation mutation routes — anchored
 * regexes for pulling a path segment out, same shape as
 * `wiki-http-server.ts`'s own `/^\/wiki\/api\/page\/(.+)$/.exec(...)`. */
async function routeMemberMutationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  memberRouteContext: MemberRouteContext,
): Promise<boolean> {
  const changeRoleMatch = /^\/api\/accounts\/members\/([^/]+)\/role$/.exec(url.pathname);
  if (changeRoleMatch && method === "PATCH") {
    await handleChangeRole(req, res, memberRouteContext, decodeURIComponent(changeRoleMatch[1]!));
    return true;
  }
  const removeMemberMatch = /^\/api\/accounts\/members\/([^/]+)$/.exec(url.pathname);
  if (removeMemberMatch && method === "DELETE") {
    await handleRemoveMember(req, res, memberRouteContext, decodeURIComponent(removeMemberMatch[1]!));
    return true;
  }
  const revokeInvitationMatch = /^\/api\/accounts\/invitations\/([^/]+)$/.exec(url.pathname);
  if (revokeInvitationMatch && method === "DELETE") {
    await handleRevokeInvitation(req, res, memberRouteContext, decodeURIComponent(revokeInvitationMatch[1]!));
    return true;
  }
  return false;
}

async function routeApiKeyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  apiKeyRouteContext: ApiKeyRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/api-keys" && method === "GET") {
    await handleListApiKeys(req, res, apiKeyRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/api-keys" && method === "POST") {
    await handleIssueApiKey(req, res, apiKeyRouteContext);
    return true;
  }
  const revokeApiKeyMatch = /^\/api\/accounts\/api-keys\/([^/]+)$/.exec(url.pathname);
  if (revokeApiKeyMatch && method === "DELETE") {
    await handleRevokeApiKey(req, res, apiKeyRouteContext, decodeURIComponent(revokeApiKeyMatch[1]!));
    return true;
  }
  return false;
}

/** Bundles `routeManagementReadRoutes`'s five route-group contexts into one
 * object parameter (S107 — nine positional params was one too many). */
interface ManagementReadRouteContexts {
  oauthClient: OAuthClientRouteContext;
  connectorHealth: ConnectorHealthRouteContext;
  activity: ActivityRouteContext;
  confluencePage: ConfluencePageRouteContext;
  llmUsage: LlmUsageRouteContext;
}

/** Every read-only management route with no dedicated rate-limit bucket of
 * its own (license, OAuth clients, connector/webhook health, confluence-page
 * report) plus the four LLM-usage read routes — grouped together since none
 * of these five sub-groups is individually large enough to need its own
 * mid-level dispatcher. */
async function routeManagementReadRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  contexts: ManagementReadRouteContexts,
): Promise<boolean> {
  const { oauthClient, connectorHealth, activity, confluencePage, llmUsage } = contexts;
  if (await routeOAuthClientRoutes(req, res, url, method, oauthClient)) {
    return true;
  }
  // docs/specs/spec-connector-health.md Decision 1/2's read routes.
  if (url.pathname === "/api/accounts/connectors/health" && method === "GET") {
    await handleGetConnectorHealth(req, res, connectorHealth);
    return true;
  }
  if (url.pathname === "/api/accounts/connectors/failing-documents" && method === "GET") {
    await handleGetConnectorFailingDocuments(req, res, connectorHealth);
    return true;
  }
  if (url.pathname === "/api/accounts/activity" && method === "GET") {
    await handleGetActivity(req, res, activity);
    return true;
  }
  if (url.pathname === "/api/accounts/connectors/webhook-health" && method === "GET") {
    await handleGetWebhookHealth(req, res, connectorHealth);
    return true;
  }
  // docs/specs/spec-manage-confluence-index.md Decision 3's read route
  // (plan-manage-confluence-index.md WP3).
  if (url.pathname === "/api/accounts/confluence-pages" && method === "GET") {
    await handleGetConfluencePageReport(req, res, confluencePage);
    return true;
  }
  return routeLlmUsageRoutes(req, res, url, method, llmUsage);
}

/** docs/plans/plan-oidc-machine-credentials.md Phase 3's three OAuth-client
 * routes. Exact-path branches first, then the one anchored regex for the
 * parameterized `DELETE` path. */
async function routeOAuthClientRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  oauthClientRouteContext: OAuthClientRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/oauth-clients" && method === "GET") {
    await handleListOAuthClients(req, res, oauthClientRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/oauth-clients" && method === "POST") {
    await handleRegisterOAuthClient(req, res, oauthClientRouteContext);
    return true;
  }
  const revokeOAuthClientMatch = /^\/api\/accounts\/oauth-clients\/([^/]+)$/.exec(url.pathname);
  if (revokeOAuthClientMatch && method === "DELETE") {
    await handleRevokeOAuthClient(req, res, oauthClientRouteContext, decodeURIComponent(revokeOAuthClientMatch[1]!));
    return true;
  }
  return false;
}

/** docs/specs/spec-llm-usage-dashboard.md Decision 3's four read routes
 * (plan-llm-usage-dashboard.md WP2); `export.csv` last since it's the one
 * route in this group that streams instead of `sendJson`ing. */
async function routeLlmUsageRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  llmUsageRouteContext: LlmUsageRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/llm-usage/summary" && method === "GET") {
    await handleGetLlmUsageSummary(req, res, llmUsageRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/llm-usage/total-cost" && method === "GET") {
    await handleGetLlmTotalCost(req, res, llmUsageRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/llm-usage/entries" && method === "GET") {
    await handleListLlmUsageEntries(req, res, llmUsageRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/llm-usage/entries/export.csv" && method === "GET") {
    await handleExportLlmUsageCsv(req, res, llmUsageRouteContext);
    return true;
  }
  return false;
}

/** spec-webhook-connector.md's six management-plane routes, split into the
 * four container-lifecycle routes and the three token-lifecycle routes. */
async function routeWebhookRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  webhookRouteContext: WebhookRouteContext,
): Promise<boolean> {
  if (await routeWebhookContainerRoutes(req, res, url, method, webhookRouteContext)) {
    return true;
  }
  return routeWebhookTokenRoutes(req, res, url, method, webhookRouteContext);
}

async function routeWebhookContainerRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  webhookRouteContext: WebhookRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/webhook-containers" && method === "POST") {
    await handleCreateWebhookContainer(req, res, webhookRouteContext);
    return true;
  }
  const updateWebhookContainerMatch = /^\/api\/accounts\/webhook-containers\/([^/]+)$/.exec(url.pathname);
  if (updateWebhookContainerMatch && method === "PUT") {
    await handleUpdateWebhookContainer(req, res, webhookRouteContext, decodeURIComponent(updateWebhookContainerMatch[1]!));
    return true;
  }
  const disableWebhookContainerMatch = /^\/api\/accounts\/webhook-containers\/([^/]+)\/disable$/.exec(url.pathname);
  if (disableWebhookContainerMatch && method === "POST") {
    await handleDisableWebhookContainer(req, res, webhookRouteContext, decodeURIComponent(disableWebhookContainerMatch[1]!));
    return true;
  }
  const webhookContainerHealthMatch = /^\/api\/accounts\/webhook-containers\/([^/]+)\/health$/.exec(url.pathname);
  if (webhookContainerHealthMatch && method === "GET") {
    await handleGetWebhookContainerHealth(req, res, webhookRouteContext, decodeURIComponent(webhookContainerHealthMatch[1]!));
    return true;
  }
  return false;
}

async function routeWebhookTokenRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  webhookRouteContext: WebhookRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/webhook-tokens" && method === "POST") {
    await handleIssueWebhookToken(req, res, webhookRouteContext);
    return true;
  }
  if (url.pathname === "/api/accounts/webhook-tokens" && method === "GET") {
    await handleListWebhookTokens(req, res, webhookRouteContext);
    return true;
  }
  const revokeWebhookTokenMatch = /^\/api\/accounts\/webhook-tokens\/([^/]+)$/.exec(url.pathname);
  if (revokeWebhookTokenMatch && method === "DELETE") {
    await handleRevokeWebhookToken(req, res, webhookRouteContext, decodeURIComponent(revokeWebhookTokenMatch[1]!));
    return true;
  }
  return false;
}

/** spec-agent-notes.md D13's three agent-key routes. */
async function routeAgentKeyRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: AgentKeyRouteContext): Promise<boolean> {
  if (url.pathname === "/api/accounts/agent-keys" && method === "POST") {
    await handleIssueAgentKey(req, res, ctx);
    return true;
  }
  if (url.pathname === "/api/accounts/agent-keys" && method === "GET") {
    await handleListAgentKeys(req, res, ctx);
    return true;
  }
  const revokeMatch = /^\/api\/accounts\/agent-keys\/([^/]+)$/.exec(url.pathname);
  if (revokeMatch && method === "DELETE") {
    await handleRevokeAgentKey(req, res, ctx, decodeURIComponent(revokeMatch[1]!));
    return true;
  }
  return false;
}

/** spec-reconciliation.md decision 7's three conflict routes plus
 * docs/specs/spec-connector-health.md Decision 3's three remediation routes
 * — grouped together since neither sub-group is individually large enough to
 * need its own mid-level dispatcher. */
async function routeConflictAndConnectorActionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  conflictRouteContext: ConflictRouteContext,
  connectorActionRouteContext: ConnectorActionRouteContext,
): Promise<boolean> {
  if (await routeConflictRoutes(req, res, url, method, conflictRouteContext)) {
    return true;
  }
  return routeConnectorActionRoutes(req, res, url, method, connectorActionRouteContext);
}

async function routeConflictRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  conflictRouteContext: ConflictRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/conflicts" && method === "GET") {
    await handleListConflicts(req, res, conflictRouteContext);
    return true;
  }
  const dismissConflictMatch = /^\/api\/accounts\/conflicts\/([^/]+)\/dismiss$/.exec(url.pathname);
  if (dismissConflictMatch && method === "POST") {
    await handleDismissConflict(req, res, conflictRouteContext, decodeURIComponent(dismissConflictMatch[1]!));
    return true;
  }
  const revertConflictMatch = /^\/api\/accounts\/conflicts\/([^/]+)\/revert$/.exec(url.pathname);
  if (revertConflictMatch && method === "POST") {
    await handleRevertResolution(req, res, conflictRouteContext, decodeURIComponent(revertConflictMatch[1]!));
    return true;
  }
  return false;
}

/** docs/specs/spec-connector-health.md Decision 3's two pull-connector
 * remediation routes (plan-deliver-connector-health.md WP5) plus its webhook
 * remediation route (WP6) — all three share `connectorActionRouteContext`
 * (and its `CONNECTOR_ACTION_TENANT_LIMIT` bucket). */
async function routeConnectorActionRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  connectorActionRouteContext: ConnectorActionRouteContext,
): Promise<boolean> {
  const retryConnectorSyncMatch = /^\/api\/accounts\/connectors\/([^/]+)\/([^/]+)\/retry$/.exec(url.pathname);
  if (retryConnectorSyncMatch && method === "POST") {
    await handleRetryConnectorSync(
      req,
      res,
      connectorActionRouteContext,
      decodeURIComponent(retryConnectorSyncMatch[1]!),
      decodeURIComponent(retryConnectorSyncMatch[2]!),
    );
    return true;
  }
  const clearConnectorQuarantineMatch = /^\/api\/accounts\/connectors\/([^/]+)\/([^/]+)\/clear-quarantine$/.exec(url.pathname);
  if (clearConnectorQuarantineMatch && method === "POST") {
    await handleClearConnectorQuarantine(
      req,
      res,
      connectorActionRouteContext,
      decodeURIComponent(clearConnectorQuarantineMatch[1]!),
      decodeURIComponent(clearConnectorQuarantineMatch[2]!),
    );
    return true;
  }
  const redeliverParkedEventsMatch = /^\/api\/accounts\/webhook-containers\/([^/]+)\/redeliver$/.exec(url.pathname);
  if (redeliverParkedEventsMatch && method === "POST") {
    await handleRedeliverParkedEvents(req, res, connectorActionRouteContext, decodeURIComponent(redeliverParkedEventsMatch[1]!));
    return true;
  }
  return false;
}

/** docs/plans/plan-improve-code-indexing.md Phase 3's two enrichment-layer-
 * config routes — same `isBasePath`-style pathname check `routeWikiExportRoutes`
 * below uses, but always wired (no kill-switch-gated `undefined` context —
 * `EnrichmentLayerConfigAdmin` carries no optional-provisioning gate the way
 * wiki's export-config encryption key does). */
async function routeEnrichmentConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  enrichmentConfigRouteContext: EnrichmentConfigRouteContext,
): Promise<boolean> {
  if (url.pathname !== "/api/accounts/enrichment-config") {
    return false;
  }
  if (method === "GET") {
    await handleGetEnrichmentLayerConfig(req, res, enrichmentConfigRouteContext);
    return true;
  }
  if (method === "PUT") {
    await handleUpdateEnrichmentLayerConfig(req, res, enrichmentConfigRouteContext);
    return true;
  }
  return false;
}

/** docs/plans/plan-project-onboarding.md Phase 5's project routes (unmatched method/path falls through to 404). */
async function routeProjectRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  ctx: ProjectRouteContext,
): Promise<boolean> {
  const path = url.pathname;
  if (ctx.deps.github !== undefined && (await routeGithubRoutes(req, res, url, method, ctx))) return true;
  if (path === "/api/accounts/project-repo-candidates" && method === "GET") {
    await handleListRepoCandidates(req, res, ctx);
    return true;
  }
  if (path === "/api/accounts/projects") {
    if (method === "GET") await handleListProjects(req, res, ctx);
    else if (method === "POST") await handleCreateProject(req, res, ctx);
    else return false;
    return true;
  }
  const m = /^\/api\/accounts\/projects\/([^/]+)(?:\/(disable|purge|sources)(?:\/([^/]+)(\/policy)?)?)?$/.exec(path);
  if (!m) return false;
  const [, rawId, tail, rawSid, policy] = m;
  const id = decodeURIComponent(rawId!);
  const sid = rawSid === undefined ? undefined : decodeURIComponent(rawSid);
  if (tail === undefined) {
    if (method === "GET") await handleGetProject(req, res, ctx, id);
    else if (method === "PUT") await handleUpdateProject(req, res, ctx, id);
    else if (method === "DELETE") await handleDeleteProject(req, res, ctx, id, url.searchParams.get("purge") === "true");
    else return false;
  } else if (tail === "disable" && sid === undefined && method === "POST") {
    await handleDisableProject(req, res, ctx, id);
  } else if (tail === "purge" && sid === undefined && method === "POST") {
    await handlePurgeProject(req, res, ctx, id);
  } else if (tail === "sources" && sid === undefined && method === "POST") {
    await handleAddProjectSource(req, res, ctx, id);
  } else if (tail === "sources" && sid !== undefined && policy === undefined && method === "PUT") {
    await handleUpdateProjectSource(req, res, ctx, id, sid);
  } else if (tail === "sources" && sid !== undefined && policy === undefined && method === "DELETE") {
    await handleRemoveProjectSource(req, res, ctx, id, sid);
  } else if (tail === "sources" && sid !== undefined && policy !== undefined && method === "PUT") {
    await handleSetProjectSourcePolicy(req, res, ctx, id, sid);
  } else {
    return false;
  }
  return true;
}

/** docs/plans/plan-conventions-sourced-rules.md Phase 3's routes (unmatched method/path falls through to 404). */
async function routeConventionRuleRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: ConventionRuleRouteContext): Promise<boolean> {
  const path = url.pathname;
  if (path === "/api/accounts/convention-rules" && method === "GET") {
    await handleListConventionRules(req, res, ctx, url);
    return true;
  }
  if (path === "/api/accounts/convention-rules/bulk-approve" && method === "POST") {
    await handleBulkApproveConventionRules(req, res, ctx);
    return true;
  }
  const m = /^\/api\/accounts\/convention-rules\/([^/]+)\/decision$/.exec(path);
  if (m && method === "POST") {
    await handleDecideConventionRule(req, res, ctx, decodeURIComponent(m[1]!));
    return true;
  }
  return false;
}

/** Phases 7B/7D's GitHub routes; only reached when `projects.github` is wired. */
async function routeGithubRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: ProjectRouteContext): Promise<boolean> {
  const path = url.pathname;
  if (path === "/api/accounts/github/connections" && method === "GET") await handleListGithubConnections(req, res, ctx);
  else if (path === "/api/accounts/github/connections/start" && method === "POST") await handleStartGithubConnection(req, res, ctx);
  else if (path === "/api/accounts/github/manifest-callback" && method === "GET") await handleGithubManifestCallback(req, res, ctx, url);
  else if (path === "/api/accounts/github/setup-callback" && method === "GET") await handleGithubSetupCallback(req, res, ctx, url);
  else {
    const m = /^\/api\/accounts\/github\/connections\/([^/]+)(\/repositories)?$/.exec(path);
    if (!m || m[1] === "start") return false;
    const id = decodeURIComponent(m[1]!);
    if (m[2] === undefined && method === "DELETE") await handleDisconnectGithub(req, res, ctx, id);
    else if (m[2] !== undefined && method === "GET") await handleListGithubRepositories(req, res, ctx, id);
    else return false;
  }
  return true;
}

/** docs/plans/plan-container-indexing-policy.md Phase 4's five indexing-policy routes. */
async function routeIndexingPolicyRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  ctx: IndexingPolicyRouteContext,
): Promise<boolean> {
  if (url.pathname === "/api/accounts/indexing-policies") {
    if (method === "GET") await handleGetIndexingPolicies(req, res, ctx);
    else if (method === "PUT") await handleSetIndexingPolicy(req, res, ctx);
    else if (method === "DELETE") await handleDeleteIndexingPolicy(req, res, ctx);
    else return false;
    return true;
  }
  if (url.pathname === "/api/accounts/indexing-default") {
    if (method === "GET") await handleGetIndexingDefault(req, res, ctx);
    else if (method === "PUT") await handleSetIndexingDefault(req, res, ctx);
    else return false;
    return true;
  }
  return false;
}

/** spec-sso.md R3-R6's four OIDC-config routes plus docs/plans/plan-complete-
 * wiki.md Phase 4's three wiki Confluence-export-config routes — both are
 * "singular per tenant" (no `{id}` segment) management-plane route groups
 * that are entirely absent (their context is `undefined`) unless a
 * composition-root kill switch wires every one of their use cases. */
async function routeOptionalConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  oidcConfigRouteContext: OidcConfigRouteContext | undefined,
  wikiExportRouteContext: WikiExportRouteContext | undefined,
): Promise<boolean> {
  if (await routeOidcConfigRoutes(req, res, url, method, oidcConfigRouteContext)) {
    return true;
  }
  return routeWikiExportRoutes(req, res, url, method, wikiExportRouteContext);
}

/** `oidcConfigRouteContext` is `undefined` when SSO isn't wired
 * (ACCOUNTS_SSO_ENABLED=false) — every one of the four routes answers `404`
 * rather than reaching a handler with a missing dependency, per
 * `AccountsServerDeps.configureOidc`'s own doc comment. Checking the context
 * once (rather than per-branch, the original WP3-era shape) is behaviorally
 * identical: a request whose path matches but whose method doesn't fell
 * through to the same generic `{error:"not_found"}` 404 either way. */
async function routeOidcConfigRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  oidcConfigRouteContext: OidcConfigRouteContext | undefined,
): Promise<boolean> {
  const isDisablePath = url.pathname === "/api/accounts/oidc-config/disable";
  const isBasePath = url.pathname === "/api/accounts/oidc-config";
  if (!isBasePath && !isDisablePath) {
    return false;
  }
  if (!oidcConfigRouteContext) {
    sendJson(res, 404, { error: "not_found" });
    return true;
  }
  if (isBasePath && method === "GET") {
    await handleGetOidcConfig(req, res, oidcConfigRouteContext);
    return true;
  }
  if (isBasePath && method === "POST") {
    await handleConfigureOidc(req, res, oidcConfigRouteContext);
    return true;
  }
  if (isBasePath && method === "PUT") {
    await handleUpdateOidcConfig(req, res, oidcConfigRouteContext);
    return true;
  }
  if (isDisablePath && method === "POST") {
    await handleDisableOidc(req, res, oidcConfigRouteContext);
    return true;
  }
  return false;
}

/** `wikiExportRouteContext` is `undefined` when the export feature's
 * encryption key isn't provisioned (WIKI_CONFLUENCE_EXPORT_ENABLED=false) —
 * same context-presence-gates-all-routes shape as `routeOidcConfigRoutes`
 * immediately above, applied to a different optional route group. */
async function routeWikiExportRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  wikiExportRouteContext: WikiExportRouteContext | undefined,
): Promise<boolean> {
  const isDisablePath = url.pathname === "/api/accounts/wiki/confluence-export-config/disable";
  const isBasePath = url.pathname === "/api/accounts/wiki/confluence-export-config";
  if (!isBasePath && !isDisablePath) {
    return false;
  }
  if (!wikiExportRouteContext) {
    sendJson(res, 404, { error: "not_found" });
    return true;
  }
  if (isBasePath && method === "POST") {
    await handleCreateWikiConfluenceExportConfig(req, res, wikiExportRouteContext);
    return true;
  }
  if (isBasePath && method === "PUT") {
    await handleUpdateWikiConfluenceExportConfig(req, res, wikiExportRouteContext);
    return true;
  }
  if (isDisablePath && method === "POST") {
    await handleDisableWikiConfluenceExportConfig(req, res, wikiExportRouteContext);
    return true;
  }
  return false;
}
