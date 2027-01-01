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
import type { CreateAccountWebhookContainer } from "../../app/create-webhook-container.js";
import type { CreateWikiConfluenceExportConfig } from "../../app/create-wiki-confluence-export-config.js";
import type { DisableAccountWebhookContainer } from "../../app/disable-webhook-container.js";
import type { DisableWikiConfluenceExportConfig } from "../../app/disable-wiki-confluence-export-config.js";
import type { DismissConflict } from "../../app/dismiss-conflict.js";
import type { GetAccountWebhookContainerHealth } from "../../app/get-webhook-container-health.js";
import type { ExportLlmUsageCsv } from "../../app/export-llm-usage-csv.js";
import type { GetConfluencePageReport } from "../../app/get-confluence-page-report.js";
import type { GetActivity } from "../../app/get-activity.js";
import type { GetConnectorFailingDocuments } from "../../app/get-connector-failing-documents.js";
import type { GetConnectorHealth } from "../../app/get-connector-health.js";
import {
  handleAddGroupMember,
  handleCreateGroup,
  handleDeleteGroup,
  handleListGroupMembers,
  handleListGroups,
  handleRemoveGroupMember,
  handleRenameGroup,
  type GroupHandlerDeps,
  type GroupRouteContext,
} from "./group-handlers.js";
import { handleGetMemoryCosting, handleGetMemoryCostingSpend, handleUpdateMemoryCosting, type MemoryCostingHandlerDeps, type MemoryCostingRouteContext } from "./memory-costing-handlers.js";
import type { GetEnrichmentLayerConfig } from "../../app/get-enrichment-layer-config.js";
import type { GetLlmTotalCost } from "../../app/get-llm-total-cost.js";
import type { GetLlmUsageSummary } from "../../app/get-llm-usage-summary.js";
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
  handleDeleteAgentNote,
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
import type { UpdateWikiConfluenceExportConfig } from "../../app/update-wiki-confluence-export-config.js";
import { handleIssueApiKey, handleListApiKeys, handleRevokeApiKey, type ApiKeyRouteContext } from "./api-key-handlers.js";
import {
  handleCsrf,
  handleLogin,
  handleLogout,
  handleInstall,
  handleRegister,
  handleSession,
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
  LOGIN_METHOD_EMAIL_LIMIT,
  LOGIN_METHOD_IP_LIMIT,
  LLM_USAGE_EXPORT_TENANT_LIMIT,
  SSO_CONFIG_TENANT_LIMIT,
  AUDIT_EXPORT_TENANT_LIMIT,
  AUDIT_READ_TENANT_LIMIT,
  AUDIT_SIEM_DELETE_TENANT_LIMIT,
  AUDIT_TENANT_LIMIT,
  TokenBucketRateLimiter,
  WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT,
  AGENT_KEY_ISSUE_TENANT_LIMIT,
} from "./rate-limiter.js";
import { routeSsoRoutes, type SsoRouteContext } from "./sso-handlers.js";
import type { AuditAdminPort } from "@knowhow/tier1-ports";
import type { AuditEmitter } from "../../domain/audit-emitter.js";
import type { MetricCounter } from "../../domain/authentication-method.js";
import { AUDIT_EXPORT_OUTCOMES, AUDIT_REPLY_RESULTS, routeAuditRoutes, type AuditRouteContext } from "./audit-handlers.js";
import { AUDIT_ADMIN_METHODS } from "../../app/audit-admin-guard.js";
import { watchForAudit, type AuditCapture } from "./audit-capture.js";
import { NoOpSsoAdminPort } from "../../domain/sso-noop.js";
import { ConfigureSso, DisableSso, GetSsoConfig, UpdateSsoConfig } from "../../app/sso-config.js";
import { ResolveLoginMethod } from "../../app/resolve-login-method.js";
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
  /** docs/specs/spec-llm-usage-dashboard.md Decision 3 — `GET /llm-usage/
   * entries/export.csv`'s repeated-request resource-exhaustion limit. */
  llmUsageExportTenant?: RateLimiter;
  /** SSO config writes (`SSO_CONFIG_TENANT_LIMIT`). */
  ssoConfigTenant?: RateLimiter;
  /** Audit config writes (`PUT siem`, `PUT retention`) and the SIEM test (`AUDIT_TENANT_LIMIT`). */
  auditTenant?: RateLimiter;
  /** The NDJSON export alone (`AUDIT_EXPORT_TENANT_LIMIT`). */
  auditExportTenant?: RateLimiter;
  /** Audit reads: events page, status, GET siem, GET retention (`AUDIT_READ_TENANT_LIMIT`). */
  auditReadTenant?: RateLimiter;
  /** `DELETE siem` alone (`AUDIT_SIEM_DELETE_TENANT_LIMIT`), so no other admin write can lock it. */
  auditSiemDeleteTenant?: RateLimiter;
  /** `GET /login-method` discovery, separate from the login buckets (`LOGIN_METHOD_IP_LIMIT`/`LOGIN_METHOD_EMAIL_LIMIT`). */
  loginMethodIp?: RateLimiter;
  loginMethodEmail?: RateLimiter;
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
   * `DELETE /api/accounts/oauth-clients/{id}`. Unlike the wiki-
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
   * `undefined`, unlike the wiki-export-config trio
   * below) — this feature carries no optional-provisioning gate. */
  getEnrichmentLayerConfig: Pick<GetEnrichmentLayerConfig, "execute">;
  updateEnrichmentLayerConfig: Pick<UpdateEnrichmentLayerConfig, "execute">;
  /** docs/plans/plan-container-indexing-policy.md Phase 4 — `/api/accounts/indexing-policies`
   * and `/indexing-default`. One optional group: absent => those routes 404 (like the
   * wiki-export group below); the composition root always wires it. */
  indexingPolicy?: Omit<IndexingPolicyHandlerDeps, "resolveSession">;
  /** docs/plans/plan-agent-notes.md Phase 2 — `/api/accounts/agent-keys*`. One optional group: absent => those routes 404. */
  agentKeys?: Omit<AgentKeyHandlerDeps, "resolveSession">;
  /** docs/plans/plan-agent-memory.md Phase 4 - `/api/accounts/memory-costing*`. One optional group: the composition root wires it only when
   * shared-memory observations are enabled; absent => those routes 404 and `GET /session` reports `observationsEnabled: false`. */
  memoryCosting?: Omit<MemoryCostingHandlerDeps, "resolveSession">;
  /** docs/plans/plan-memory-groups.md G1 - `/api/accounts/groups*`. One optional group: the composition root always wires it (owner decision 2026-12-29);
   * absent (an embedding that omits it) => those routes 404. */
  groups?: Omit<GroupHandlerDeps, "resolveSession">;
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

  /** docs/plans/plan-complete-wiki.md Phase 4 (spec-accounts.md's
   * amendment, Decision log #26) — the three wiki Confluence-export-config
   * management-plane use cases behind `/api/accounts/wiki/confluence-
   * export-config`. DELIBERATELY OPTIONAL, WIKI_CONFLUENCE_EXPORT_
   * ENABLED-gated — per
   * apps/server/src/config/wiki.config.ts, the AES-256-GCM encryption key
   * `ConfluenceExportConfigAdminService` needs to store an API token only
   * exists when `WIKI_CONFLUENCE_EXPORT_ENABLED=true`, so the composition
   * root does not construct these at all when it's off, and the three
   * wiki/confluence-export-config routes answer `404` rather than `500` on
   * a missing dependency (see `handleRequest`'s own per-route presence
   * check below). In practice all three are always present or all three
   * are always absent (one composition-root gate). */
  createWikiConfluenceExportConfig?: Pick<CreateWikiConfluenceExportConfig, "execute">;
  updateWikiConfluenceExportConfig?: Pick<UpdateWikiConfluenceExportConfig, "execute">;
  disableWikiConfluenceExportConfig?: Pick<DisableWikiConfluenceExportConfig, "execute">;
  /** The composition root's real `wikiConfig.confluenceExport.intervalMs`
   * (`apps/server/src/config/wiki.config.ts`) — a plain config value, not a
   * use-case port, same convention as `sessionTtlMs`/`trustedProxyHops`
   * below. Kept OPTIONAL (unlike those two) so every OTHER construction
   * site of `AccountsServerDeps` (every existing test fixture) doesn't need
   * to widen just for this one route group — Folded into `wikiExportRouteContext`'s
   * own presence check alongside the three use cases above: all four are
   * always present or all four are always absent. */
  confluenceExportIntervalMs?: number;

  /** §3's public-signup gate (D5) — `POST /register` answers `404` (never
   * `403`) when this is `false`. */
  publicSignupEnabled: boolean;
  /** §3.4 — used to compute the session cookie's `Max-Age`. */
  sessionTtlMs: number;
  /**
   * The SSO use cases behind `/login-method`, `/sso/callback` and `/sso-config`. OPTIONAL: when absent the
   * routes are still mounted, backed by the no-op ports (password-only), so a server without an SSO plugin
   * answers exactly as before.
   */
  sso?: {
    resolveLoginMethod: Pick<ResolveLoginMethod, "execute">;
    completeSsoLogin: SsoRouteContext["deps"]["completeSsoLogin"];
    getSsoConfig: Pick<GetSsoConfig, "execute">;
    configureSso: Pick<ConfigureSso, "execute">;
    updateSsoConfig: Pick<UpdateSsoConfig, "execute">;
    disableSso: Pick<DisableSso, "execute">;
    /** `KNOWHOW_SSO_REDIRECT_BASE_URL`; null when no plugin is configured. */
    redirectBaseUrl: string | null;
    /** True only when a plugin is loaded. */
    available: boolean;
  };

  /**
   * Audit recording and export (docs/tenant-guides/audit-export.md). OPTIONAL and present only when an installed plugin has an audit facet:
   * absent means no edge hook is registered, nothing is emitted, and `/api/accounts/audit/*` answers 404 `audit_unavailable`.
   * `admin` is expected to be wrapped fail-closed already (`guardAuditAdmin`).
   */
  audit?: { emitter: AuditEmitter; admin: AuditAdminPort; /** The emit counter, shared with the capture hook for `capture_failed`. */ emitCounter?: MetricCounter; exportLimits?: { maxEvents: number; maxMs: number; stallMs?: number } };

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

type Bucket = RateLimiter;

/** Every rate-limit bucket, resolved ONCE per server instance (not per request): a test override wins,
 * otherwise a real `TokenBucketRateLimiter` on the injected clock (`deps.now`) — never a no-op stub. */
function buildBuckets(deps: AccountsServerDeps, clock: () => number) {
  const o = deps.rateLimiters;
  const mk = (override: Bucket | undefined, limit: ConstructorParameters<typeof TokenBucketRateLimiter>[0]): Bucket => override ?? new TokenBucketRateLimiter(limit, clock);
  return {
    authIp: mk(o?.authIp, AUTH_IP_LIMIT),
    authEmail: mk(o?.authEmail, AUTH_EMAIL_LIMIT),
    inviteTenant: mk(o?.inviteTenant, INVITE_TENANT_LIMIT),
    joinIp: mk(o?.joinIp, JOIN_IP_LIMIT),
    apiKeyIssueTenant: mk(o?.apiKeyIssueTenant, APIKEY_ISSUE_TENANT_LIMIT),
    webhookTokenIssueTenant: mk(o?.webhookTokenIssueTenant, WEBHOOK_TOKEN_ISSUE_TENANT_LIMIT),
    projectDiscovery: mk(o?.projectDiscovery, PROJECT_DISCOVERY_LIMIT),
    agentKeyIssueTenant: mk(o?.agentKeyIssueTenant, AGENT_KEY_ISSUE_TENANT_LIMIT),
    // ONE shared tenant-scoped bucket for connector retry + webhook redeliver (Decision 3).
    connectorActionTenant: mk(o?.connectorActionTenant, CONNECTOR_ACTION_TENANT_LIMIT),
    // A different threat model than connectorActionTenant (see LLM_USAGE_EXPORT_TENANT_LIMIT's doc comment).
    llmUsageExportTenant: mk(o?.llmUsageExportTenant, LLM_USAGE_EXPORT_TENANT_LIMIT),
    ssoConfigTenant: mk(o?.ssoConfigTenant, SSO_CONFIG_TENANT_LIMIT),
    auditTenant: mk(o?.auditTenant, AUDIT_TENANT_LIMIT),
    auditExportTenant: mk(o?.auditExportTenant, AUDIT_EXPORT_TENANT_LIMIT),
    auditReadTenant: mk(o?.auditReadTenant, AUDIT_READ_TENANT_LIMIT),
    auditSiemDeleteTenant: mk(o?.auditSiemDeleteTenant, AUDIT_SIEM_DELETE_TENANT_LIMIT),
    loginMethodIp: mk(o?.loginMethodIp, LOGIN_METHOD_IP_LIMIT),
    loginMethodEmail: mk(o?.loginMethodEmail, LOGIN_METHOD_EMAIL_LIMIT),
  };
}
type Buckets = ReturnType<typeof buildBuckets>;

/** D13: counters are created once here when `deps.meter` is present — never per request. */
function buildMetrics(deps: AccountsServerDeps) {
  const counter = (name: string) => deps.meter?.createCounter(name);
  return {
    loginFailures: counter("knowhow.accounts.login.failures"),
    rateLimitRejections: counter("knowhow.accounts.rate_limit.rejections"),
    claimRefusals: counter("knowhow.accounts.install.claim.refusals"),
    joinOutcomes: counter("knowhow.accounts.invite_link.join.outcomes"),
    ssoLoginFailures: counter("knowhow.accounts.sso.login.failures"),
    ssoCallbackErrors: counter("knowhow.accounts.sso.callback.errors"),
    ...buildAuditMetrics(deps),
  };
}

/** Audit export and reply instruments, created once with their closed series seeded at 0 (docs/tenant-guides/audit-export.md "Metrics"). */
function buildAuditMetrics(deps: AccountsServerDeps): Pick<AuditRouteContext["metrics"], "auditExport" | "auditExportDuration" | "auditExportEvents" | "auditExportInFlight" | "auditReply"> {
  const meter = deps.audit === undefined ? undefined : deps.meter;
  if (meter === undefined) return {};
  const auditExport = meter.createCounter("knowhow.accounts.audit.export", { description: "audit export requests by outcome" });
  const auditReply = meter.createCounter("knowhow.accounts.audit.admin.reply", { description: "audit admin port replies the host judged, by method and result (a guard throw or timeout is a plugin_unavailable here and also counts in knowhow.accounts.audit.admin)" });
  for (const outcome of AUDIT_EXPORT_OUTCOMES) auditExport.add(0, { outcome });
  for (const method of AUDIT_ADMIN_METHODS) for (const result of AUDIT_REPLY_RESULTS) auditReply.add(0, { method, result });
  const auditExportEvents = meter.createCounter("knowhow.accounts.audit.export.events", { description: "events written to audit exports" });
  auditExportEvents.add(0);
  return {
    auditExport,
    auditReply,
    auditExportEvents,
    auditExportInFlight: meter.createUpDownCounter("knowhow.accounts.audit.export.in_flight", { description: "audit exports past the admin check that have not finished" }),
    auditExportDuration: meter.createHistogram("knowhow.accounts.audit.export.duration", { description: "audit export request duration by outcome", unit: "s", advice: { explicitBucketBoundaries: [0.1, 0.5, 1, 5, 15, 60, 300, 600] } }),
  };
}
type Metrics = ReturnType<typeof buildMetrics>;

function buildAuditCapture(deps: AccountsServerDeps): AuditCapture | undefined {
  return deps.audit === undefined ? undefined : { emitter: deps.audit.emitter, trustedProxyHops: deps.trustedProxyHops, now: deps.now ?? (() => Date.now()), ...(deps.audit.emitCounter && { counter: deps.audit.emitCounter }) };
}

function buildAuditContext(deps: AccountsServerDeps, b: Buckets, m: Metrics, capture: AuditCapture | undefined): AuditRouteContext {
  return {
    deps: { resolveSession: deps.resolveSession, admin: deps.audit?.admin, capture, now: deps.now ?? (() => Date.now()), ...(deps.audit?.exportLimits && { exportLimits: deps.audit.exportLimits }) },
    rateLimiters: { auditTenant: b.auditTenant, auditExportTenant: b.auditExportTenant, auditReadTenant: b.auditReadTenant, auditSiemDeleteTenant: b.auditSiemDeleteTenant },
    metrics: { rateLimitRejections: m.rateLimitRejections, auditExport: m.auditExport, auditExportDuration: m.auditExportDuration, auditExportEvents: m.auditExportEvents, auditExportInFlight: m.auditExportInFlight, auditReply: m.auditReply },
  };
}

function buildSsoContext(deps: AccountsServerDeps, b: Buckets, m: Metrics, capture: AuditCapture | undefined): SsoRouteContext {
  const noopAdmin = { admin: NoOpSsoAdminPort };
  const sso = deps.sso ?? {
    resolveLoginMethod: new ResolveLoginMethod(),
    completeSsoLogin: { execute: () => Promise.resolve({ ok: false, reason: "idp_unavailable" } as const), abandon: () => Promise.resolve(true) },
    getSsoConfig: new GetSsoConfig(noopAdmin),
    configureSso: new ConfigureSso(noopAdmin),
    updateSsoConfig: new UpdateSsoConfig(noopAdmin),
    disableSso: new DisableSso(noopAdmin),
    redirectBaseUrl: null,
    available: false,
  };
  return {
    deps: { ...sso, resolveSession: deps.resolveSession, sessionTtlMs: deps.sessionTtlMs, trustedProxyHops: deps.trustedProxyHops, ...(capture && { auditCapture: capture }) },
    rateLimiters: { authIp: b.authIp, ssoConfigTenant: b.ssoConfigTenant, loginMethodIp: b.loginMethodIp, loginMethodEmail: b.loginMethodEmail },
    metrics: { rateLimitRejections: m.rateLimitRejections, ssoLoginFailures: m.ssoLoginFailures, ssoCallbackErrors: m.ssoCallbackErrors },
  };
}

/** Route contexts that always exist. Every 429 site increments the SAME rate-limit-rejections counter (D13). */
function buildCoreContexts(deps: AccountsServerDeps, b: Buckets, m: Metrics, capture: AuditCapture | undefined) {
  const rejections = { rateLimitRejections: m.rateLimitRejections };
  return {
    auth: {
      deps: { ...deps, projectsEnabled: deps.projects !== undefined, credentialedSources: deps.projects?.credentialedSources, conventionRulesEnabled: deps.conventionRules !== undefined, agentNotesEnabled: deps.agentNotesEnabled === true, observationsEnabled: deps.memoryCosting !== undefined, ...(capture && { auditCapture: capture }) },
      rateLimiters: { authIp: b.authIp, authEmail: b.authEmail },
      metrics: { loginFailures: m.loginFailures, rateLimitRejections: m.rateLimitRejections, claimRefusals: m.claimRefusals },
    } satisfies AuthRouteContext,
    member: {
      deps: capture === undefined ? deps : { ...deps, auditCapture: capture },
      rateLimiters: { authIp: b.authIp, authEmail: b.authEmail, inviteTenant: b.inviteTenant, joinIp: b.joinIp },
      metrics: { ...rejections, joinOutcomes: m.joinOutcomes },
    } satisfies MemberRouteContext,
    apiKey: { deps, rateLimiters: { apiKeyIssueTenant: b.apiKeyIssueTenant }, metrics: rejections } satisfies ApiKeyRouteContext,
    webhook: { deps, rateLimiters: { webhookTokenIssueTenant: b.webhookTokenIssueTenant }, metrics: rejections } satisfies WebhookRouteContext,
    connectorAction: { deps, rateLimiters: { connectorActionTenant: b.connectorActionTenant }, metrics: rejections } satisfies ConnectorActionRouteContext,
    llmUsage: { deps, rateLimiters: { llmUsageExportTenant: b.llmUsageExportTenant }, metrics: rejections } satisfies LlmUsageRouteContext,
    // No rate limiter/metrics of their own: reads with no request body, no dedicated bucket needed.
    oauthClient: { deps, oauthResolutionEnabled: deps.oauthResolutionEnabled ?? false } satisfies OAuthClientRouteContext,
    conflict: { deps } satisfies ConflictRouteContext,
    connectorHealth: { deps } satisfies ConnectorHealthRouteContext,
    confluencePage: { deps } satisfies ConfluencePageRouteContext,
    enrichmentConfig: { deps } satisfies EnrichmentConfigRouteContext,
  };
}

/** Route contexts that exist only when the corresponding optional feature deps are wired; `undefined` makes
 * `handleRequest` 404 those routes. */
function buildOptionalContexts(deps: AccountsServerDeps, b: Buckets, m: Metrics, capture: AuditCapture | undefined) {
  const session = { resolveSession: deps.resolveSession };
  const projects: ProjectRouteContext | undefined = deps.projects
    ? { deps: { ...deps.projects, ...session }, rateLimiters: { projectDiscovery: b.projectDiscovery }, metrics: { rateLimitRejections: m.rateLimitRejections }, ...(capture && { auditCapture: capture }) }
    : undefined;
  const agentKeys: AgentKeyRouteContext | undefined = deps.agentKeys
    ? { deps: { ...deps.agentKeys, ...session }, rateLimiters: { agentKeyIssueTenant: b.agentKeyIssueTenant }, metrics: { rateLimitRejections: m.rateLimitRejections } }
    : undefined;
  const indexingPolicy: IndexingPolicyRouteContext | undefined = deps.indexingPolicy ? { deps: { ...deps.indexingPolicy, ...session } } : undefined;
  const memoryCosting: MemoryCostingRouteContext | undefined = deps.memoryCosting ? { deps: { ...deps.memoryCosting, ...session } } : undefined;
  const groups: GroupRouteContext | undefined = deps.groups ? { deps: { ...deps.groups, ...session } } : undefined;
  const conventionRules: ConventionRuleRouteContext | undefined = deps.conventionRules ? { deps: { ...deps.conventionRules, ...session } } : undefined;
  return { projects, agentKeys, indexingPolicy, memoryCosting, groups, conventionRules };
}

/** Built ONLY when every wiki Confluence-export-config use case (plus `confluenceExportIntervalMs`) is present
 * — see `AccountsServerDeps.createWikiConfluenceExportConfig`. No dedicated bucket. */
function buildWikiExportContext(deps: AccountsServerDeps): WikiExportRouteContext | undefined {
  if (!deps.createWikiConfluenceExportConfig || !deps.updateWikiConfluenceExportConfig || !deps.disableWikiConfluenceExportConfig || deps.confluenceExportIntervalMs === undefined) {
    return undefined;
  }
  return {
    deps: {
      createWikiConfluenceExportConfig: deps.createWikiConfluenceExportConfig,
      updateWikiConfluenceExportConfig: deps.updateWikiConfluenceExportConfig,
      disableWikiConfluenceExportConfig: deps.disableWikiConfluenceExportConfig,
      resolveSession: deps.resolveSession,
      exportIntervalMs: deps.confluenceExportIntervalMs,
    },
  };
}

function buildRouteContexts(deps: AccountsServerDeps): RouteContexts {
  const buckets = buildBuckets(deps, deps.now ?? (() => Date.now()));
  const metrics = buildMetrics(deps);
  const capture = buildAuditCapture(deps);
  return {
    ...buildCoreContexts(deps, buckets, metrics, capture),
    ...buildOptionalContexts(deps, buckets, metrics, capture),
    sso: buildSsoContext(deps, buckets, metrics, capture),
    audit: buildAuditContext(deps, buckets, metrics, capture),
    auditCapture: capture,
    wikiExport: buildWikiExportContext(deps),
  };
}

export function createAccountsServer(deps: AccountsServerDeps, options: AccountsHttpServerOptions = {}): { server: Server; close: () => Promise<void> } {
  const readinessCheck = options.readinessCheck ?? (() => Promise.resolve(true));
  const contexts = buildRouteContexts(deps);

  const httpServer = createServer((req, res) => {
    handleRequest(req, res, deps, readinessCheck, contexts).catch((cause: unknown) => {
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
  sso: SsoRouteContext;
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
  memoryCosting: MemoryCostingRouteContext | undefined;
  groups: GroupRouteContext | undefined;
  connectorAction: ConnectorActionRouteContext;
  llmUsage: LlmUsageRouteContext;
  wikiExport: WikiExportRouteContext | undefined;
  audit: AuditRouteContext;
  /** Undefined with no audit plugin: the request is then never watched. */
  auditCapture: AuditCapture | undefined;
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
    sso: ssoRouteContext,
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
    memoryCosting: memoryCostingRouteContext,
    groups: groupRouteContext,
    connectorAction: connectorActionRouteContext,
    llmUsage: llmUsageRouteContext,
    wikiExport: wikiExportRouteContext,
    audit: auditRouteContext,
    auditCapture,
  } = routeContexts;
  const url = new URL(req.url ?? "/", "https://internal");
  const method = req.method ?? "GET";
  watchForAudit(auditCapture, req, res, method, url.pathname);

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
  if (await routeSsoRoutes(req, res, url, method, ssoRouteContext)) {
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
  if (memoryCostingRouteContext !== undefined && (await routeMemoryCostingRoutes(req, res, url, method, memoryCostingRouteContext))) {
    return;
  }
  if (groupRouteContext !== undefined && (await routeGroupRoutes(req, res, url, method, groupRouteContext))) {
    return;
  }
  if (await routeWikiExportRoutes(req, res, url, method, wikiExportRouteContext)) {
    return;
  }
  if (await routeAuditRoutes(req, res, url, method, auditRouteContext)) {
    return;
  }

  sendJson(res, 404, { error: "not_found" });
}

const AUTH_ROUTES: ReadonlyMap<string, (req: IncomingMessage, res: ServerResponse, ctx: AuthRouteContext) => Promise<void>> = new Map([
  ["GET /api/accounts/csrf", handleCsrf],
  ["GET /api/accounts/install", handleInstall],
  ["POST /api/accounts/register", handleRegister],
  ["POST /api/accounts/login", handleLogin],
  ["POST /api/accounts/logout", handleLogout],
  ["GET /api/accounts/session", handleSession],
]);

/** §3.2's auth routes (WP3). `deps` itself structurally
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
  const handler = AUTH_ROUTES.get(`${method} ${url.pathname}`);
  if (handler === undefined) {
    return false;
  }
  await handler(req, res, authRouteContext);
  return true;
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
  const exact = new Map([
    ["POST /api/accounts/invitations/accept", handleAcceptInvitation],
    ["POST /api/accounts/password-reset/request", handleRequestPasswordReset],
    ["POST /api/accounts/password-reset/confirm", handleResetPasswordConfirm],
    ["GET /api/accounts/members", handleListMembers],
    ["POST /api/accounts/members/invite", handleInviteMember],
  ]);
  const handler = exact.get(`${method} ${url.pathname}`);
  if (handler) {
    await handler(req, res, memberRouteContext);
    return true;
  }
  return routeInviteLinkRoutes(req, res, url, method, memberRouteContext);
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
    await handleChangeRole(req, res, memberRouteContext, decodeURIComponent(changeRoleMatch[1]));
    return true;
  }
  const removeMemberMatch = /^\/api\/accounts\/members\/([^/]+)$/.exec(url.pathname);
  if (removeMemberMatch && method === "DELETE") {
    await handleRemoveMember(req, res, memberRouteContext, decodeURIComponent(removeMemberMatch[1]));
    return true;
  }
  const revokeInvitationMatch = /^\/api\/accounts\/invitations\/([^/]+)$/.exec(url.pathname);
  if (revokeInvitationMatch && method === "DELETE") {
    await handleRevokeInvitation(req, res, memberRouteContext, decodeURIComponent(revokeInvitationMatch[1]));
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
    await handleRevokeApiKey(req, res, apiKeyRouteContext, decodeURIComponent(revokeApiKeyMatch[1]));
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
  // spec-connector-health.md Decision 1/2's read routes, the activity route and
  // spec-manage-confluence-index.md Decision 3's read route.
  const exact = new Map<string, () => Promise<void>>([
    ["/api/accounts/connectors/health", () => handleGetConnectorHealth(req, res, connectorHealth)],
    ["/api/accounts/connectors/failing-documents", () => handleGetConnectorFailingDocuments(req, res, connectorHealth)],
    ["/api/accounts/activity", () => handleGetActivity(req, res, activity)],
    ["/api/accounts/connectors/webhook-health", () => handleGetWebhookHealth(req, res, connectorHealth)],
    ["/api/accounts/confluence-pages", () => handleGetConfluencePageReport(req, res, confluencePage)],
  ]);
  const handler = method === "GET" ? exact.get(url.pathname) : undefined;
  if (handler) {
    await handler();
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
    await handleRevokeOAuthClient(req, res, oauthClientRouteContext, decodeURIComponent(revokeOAuthClientMatch[1]));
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
    await handleUpdateWebhookContainer(req, res, webhookRouteContext, decodeURIComponent(updateWebhookContainerMatch[1]));
    return true;
  }
  const disableWebhookContainerMatch = /^\/api\/accounts\/webhook-containers\/([^/]+)\/disable$/.exec(url.pathname);
  if (disableWebhookContainerMatch && method === "POST") {
    await handleDisableWebhookContainer(req, res, webhookRouteContext, decodeURIComponent(disableWebhookContainerMatch[1]));
    return true;
  }
  const webhookContainerHealthMatch = /^\/api\/accounts\/webhook-containers\/([^/]+)\/health$/.exec(url.pathname);
  if (webhookContainerHealthMatch && method === "GET") {
    await handleGetWebhookContainerHealth(req, res, webhookRouteContext, decodeURIComponent(webhookContainerHealthMatch[1]));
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
    await handleRevokeWebhookToken(req, res, webhookRouteContext, decodeURIComponent(revokeWebhookTokenMatch[1]));
    return true;
  }
  return false;
}

async function routeDeleteAgentNote(req: IncomingMessage, res: ServerResponse, ctx: AgentKeyRouteContext, rawAuthor: string, rawKey: string): Promise<void> {
  let authorUuid: string;
  let key: string;
  try {
    authorUuid = decodeURIComponent(rawAuthor);
    key = decodeURIComponent(rawKey);
  } catch {
    sendJson(res, 400, { error: "invalid_argument" });
    return;
  }
  await handleDeleteAgentNote(req, res, ctx, authorUuid, key);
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
    await handleRevokeAgentKey(req, res, ctx, decodeURIComponent(revokeMatch[1]));
    return true;
  }
  const noteMatch = ctx.deps.deleteAgentNote !== undefined ? /^\/api\/accounts\/agent-notes\/([^/]+)\/(.+)$/.exec(url.pathname) : null;
  if (noteMatch && method === "DELETE") {
    await routeDeleteAgentNote(req, res, ctx, noteMatch[1], noteMatch[2]);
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
    await handleDismissConflict(req, res, conflictRouteContext, decodeURIComponent(dismissConflictMatch[1]));
    return true;
  }
  const revertConflictMatch = /^\/api\/accounts\/conflicts\/([^/]+)\/revert$/.exec(url.pathname);
  if (revertConflictMatch && method === "POST") {
    await handleRevertResolution(req, res, conflictRouteContext, decodeURIComponent(revertConflictMatch[1]));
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
      decodeURIComponent(retryConnectorSyncMatch[1]),
      decodeURIComponent(retryConnectorSyncMatch[2]),
    );
    return true;
  }
  const clearConnectorQuarantineMatch = /^\/api\/accounts\/connectors\/([^/]+)\/([^/]+)\/clear-quarantine$/.exec(url.pathname);
  if (clearConnectorQuarantineMatch && method === "POST") {
    await handleClearConnectorQuarantine(
      req,
      res,
      connectorActionRouteContext,
      decodeURIComponent(clearConnectorQuarantineMatch[1]),
      decodeURIComponent(clearConnectorQuarantineMatch[2]),
    );
    return true;
  }
  const redeliverParkedEventsMatch = /^\/api\/accounts\/webhook-containers\/([^/]+)\/redeliver$/.exec(url.pathname);
  if (redeliverParkedEventsMatch && method === "POST") {
    await handleRedeliverParkedEvents(req, res, connectorActionRouteContext, decodeURIComponent(redeliverParkedEventsMatch[1]));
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
const PROJECT_PATH_PREFIX = "/api/accounts/projects/";
const PROJECT_TAILS: ReadonlySet<string> = new Set(["disable", "purge", "sources"]);

/** Splits `<id>[/<tail>[/<sid>[/policy]]]` after the prefix; undefined when the path is not a project-item path. */
function parseProjectPath(path: string): { rawId: string; tail?: string; rawSid?: string; policy?: string } | undefined {
  if (!path.startsWith(PROJECT_PATH_PREFIX)) return undefined;
  const parts = path.slice(PROJECT_PATH_PREFIX.length).split("/");
  if (parts.length > 4 || parts.some((p) => p === "")) return undefined;
  /* eslint-disable @typescript-eslint/no-unnecessary-condition -- Codacy lacks noUncheckedIndexedAccess, so it thinks the destructured parts are never undefined */
  const [rawId, tail, rawSid, policy]: (string | undefined)[] = parts;
  if (rawId === undefined || (tail !== undefined && !PROJECT_TAILS.has(tail))) return undefined;
  if (policy !== undefined && policy !== "policy") return undefined;
  return { rawId, tail, rawSid, policy: policy === undefined ? undefined : "/policy" };
  /* eslint-enable @typescript-eslint/no-unnecessary-condition */
}

async function routeProjectRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  ctx: ProjectRouteContext,
): Promise<boolean> {
  const path = url.pathname;
  if (ctx.deps.github !== undefined && (await routeGithubRoutes(req, res, url, method, ctx))) return true;
  const collection = await routeProjectCollection(req, res, path, method, ctx);
  if (collection !== undefined) return collection;
  const m = parseProjectPath(path);
  if (m === undefined) return false;
  const { rawId, tail, rawSid, policy } = m;
  const id = decodeURIComponent(rawId);
  if (tail === undefined) return routeProjectItem(req, res, url, method, ctx, id);
  const handler = PROJECT_SUB_ROUTES.get(projectSubRouteKey(method, tail, rawSid, policy));
  if (handler === undefined) return false;
  await handler(req, res, ctx, id, decodeURIComponent(rawSid ?? ""));
  return true;
}

function projectSubRouteKey(method: string, tail: string, sid: string | undefined, policy: string | undefined): string {
  return `${method} ${tail}${sid === undefined ? "" : ":sid"}${policy === undefined ? "" : ":policy"}`;
}

async function routeProjectCollection(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  method: string,
  ctx: ProjectRouteContext,
): Promise<boolean | undefined> {
  if (path === "/api/accounts/project-repo-candidates" && method === "GET") {
    await handleListRepoCandidates(req, res, ctx);
    return true;
  }
  if (path !== "/api/accounts/projects") return undefined;
  if (method === "GET") await handleListProjects(req, res, ctx);
  else if (method === "POST") await handleCreateProject(req, res, ctx);
  else return false;
  return true;
}

async function routeProjectItem(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  method: string,
  ctx: ProjectRouteContext,
  id: string,
): Promise<boolean> {
  if (method === "GET") await handleGetProject(req, res, ctx, id);
  else if (method === "PUT") await handleUpdateProject(req, res, ctx, id);
  else if (method === "DELETE") await handleDeleteProject(req, res, ctx, id, url.searchParams.get("purge") === "true");
  else return false;
  return true;
}

type ProjectSubHandler = (req: IncomingMessage, res: ServerResponse, ctx: ProjectRouteContext, id: string, sid: string) => Promise<void>;

/** Keyed "METHOD tail[:sid][:policy]"; unmatched combinations fall through to 404. */
const PROJECT_SUB_ROUTES = new Map<string, ProjectSubHandler>([
  ["POST disable", (req, res, ctx, id) => handleDisableProject(req, res, ctx, id)],
  ["POST purge", (req, res, ctx, id) => handlePurgeProject(req, res, ctx, id)],
  ["POST sources", (req, res, ctx, id) => handleAddProjectSource(req, res, ctx, id)],
  ["PUT sources:sid", handleUpdateProjectSource],
  ["DELETE sources:sid", handleRemoveProjectSource],
  ["PUT sources:sid:policy", handleSetProjectSourcePolicy],
]);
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
    await handleDecideConventionRule(req, res, ctx, decodeURIComponent(m[1]));
    return true;
  }
  return false;
}

type GroupRouteHandler = (req: IncomingMessage, res: ServerResponse, ctx: GroupRouteContext, ids: string[]) => Promise<void>;
// First match wins; a method/path pair matching no row falls through to 404.
const GROUP_ROUTES: readonly (readonly [method: string, pattern: RegExp, handler: GroupRouteHandler])[] = [
  ["GET", /^\/api\/accounts\/groups$/, (req, res, ctx) => handleListGroups(req, res, ctx, false)],
  ["POST", /^\/api\/accounts\/groups$/, (req, res, ctx) => handleCreateGroup(req, res, ctx)],
  ["GET", /^\/api\/accounts\/groups\/mine$/, (req, res, ctx) => handleListGroups(req, res, ctx, true)],
  ["PATCH", /^\/api\/accounts\/groups\/([^/]+)$/, (req, res, ctx, [id]) => handleRenameGroup(req, res, ctx, id)],
  ["DELETE", /^\/api\/accounts\/groups\/([^/]+)$/, (req, res, ctx, [id]) => handleDeleteGroup(req, res, ctx, id)],
  ["GET", /^\/api\/accounts\/groups\/([^/]+)\/members$/, (req, res, ctx, [id]) => handleListGroupMembers(req, res, ctx, id)],
  ["POST", /^\/api\/accounts\/groups\/([^/]+)\/members$/, (req, res, ctx, [id]) => handleAddGroupMember(req, res, ctx, id)],
  ["DELETE", /^\/api\/accounts\/groups\/([^/]+)\/members\/([^/]+)$/, (req, res, ctx, [id, userId]) => handleRemoveGroupMember(req, res, ctx, id, userId)],
];

/** plan-memory-groups.md G1's group routes (unmatched method/path falls through to 404). */
async function routeGroupRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: GroupRouteContext): Promise<boolean> {
  for (const [routeMethod, pattern, handler] of GROUP_ROUTES) {
    const hit = routeMethod === method ? pattern.exec(url.pathname) : null;
    if (hit) {
      await handler(req, res, ctx, hit.slice(1).map((part) => decodeURIComponent(part)));
      return true;
    }
  }
  return false;
}

/** plan-agent-memory.md Phase 4's memory-costing routes (unmatched method/path falls through to 404). */
async function routeMemoryCostingRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: MemoryCostingRouteContext): Promise<boolean> {
  if (url.pathname === "/api/accounts/memory-costing" && method === "GET") await handleGetMemoryCosting(req, res, ctx);
  else if (url.pathname === "/api/accounts/memory-costing" && method === "PUT") await handleUpdateMemoryCosting(req, res, ctx);
  else if (url.pathname === "/api/accounts/memory-costing/spend" && method === "GET") await handleGetMemoryCostingSpend(req, res, ctx);
  else return false;
  return true;
}

/** Phases 7B/7D's GitHub routes; only reached when `projects.github` is wired. */
async function routeGithubRoutes(req: IncomingMessage, res: ServerResponse, url: URL, method: string, ctx: ProjectRouteContext): Promise<boolean> {
  const path = url.pathname;
  if (path === "/api/accounts/github/connections" && method === "GET") await handleListGithubConnections(req, res, ctx);
  else if (path === "/api/accounts/github/connections/start" && method === "POST") await handleStartGithubConnection(req, res, ctx);
  else if (path === "/api/accounts/github/manifest-callback" && method === "GET") await handleGithubManifestCallback(req, res, ctx, url);
  else if (path === "/api/accounts/github/setup-callback" && method === "GET") await handleGithubSetupCallback(req, res, ctx, url);
  else return routeGithubConnectionRoutes(req, res, path, method, ctx);
  return true;
}

async function routeGithubConnectionRoutes(req: IncomingMessage, res: ServerResponse, path: string, method: string, ctx: ProjectRouteContext): Promise<boolean> {
  const m = /^\/api\/accounts\/github\/connections\/([^/]+)(\/repositories)?$/.exec(path);
  if (!m || m[1] === "start") return false;
  const id = decodeURIComponent(m[1]);
  if (m[2] === undefined && method === "DELETE") await handleDisconnectGithub(req, res, ctx, id);
  else if (m[2] !== undefined && method === "GET") await handleListGithubRepositories(req, res, ctx, id);
  else return false;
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

/** `wikiExportRouteContext` is `undefined` when the export feature's
 * encryption key isn't provisioned (WIKI_CONFLUENCE_EXPORT_ENABLED=false) —
 * the context's presence gates all three routes. */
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
