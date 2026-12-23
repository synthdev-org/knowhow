// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). Every other module (and apps/server's composition
// root/E2E tests) reaches accounts/ only through these names, never by
// deep-importing a file under domain/ app/ adapters/ directly. Mirrors
// packages/identity/src/index.ts's barrel style: grouped by layer, type-only
// exports via `export type`/inline `type X` where the symbol is erased at
// runtime.

// --- domain/ — entities, value objects (architecture rule 4: plain data
// only, no HTTP/framework/DB types). ---
export type { Role } from "./domain/role.js";
export { toMemberSummary } from "./domain/user.js";
export type { MemberSummary, NewUser, User } from "./domain/user.js";
export type { Invitation, NewInvitation } from "./domain/invitation.js";
export { INVITE_LINK_TTL_MS } from "./domain/invite-link.js";
export type { InviteLink, InviteLinkJoin, NewInviteLink, ResolvedInviteLink } from "./domain/invite-link.js";
export type { NewSession, Session, SessionUserSnapshot, SessionWithUser } from "./domain/session.js";
export type { NewPasswordReset, PasswordReset } from "./domain/password-reset.js";

export type { Clock } from "./domain/clock.js";
export { hashOpaqueToken } from "./domain/hash-token.js";

// spec-sso.md "Domain model" (plan-sso-delivery.md Phase 2) — the OIDC
// config value object; never carries the client secret in any form (R5),
// see this file's own header comment.
export type { OidcConfig } from "./domain/oidc-config.js";

// spec-sso.md "Domain model" (plan-sso-delivery.md Phase 4) — R10's linking
// value object and R8's short-lived PKCE/state store record.
export type { OidcIdentity } from "./domain/oidc-identity.js";
export type { NewOidcLoginAttempt, OidcLoginAttempt } from "./domain/oidc-login-attempt.js";

// docs/plans/plan-sso-delivery.md Phase 1/Phase 4 — the pluggable
// AuthenticationMethod seam and its two implementations. `PasswordAuthenticationMethod`
// is constructed internally by `Login` (never needs to be wired directly at
// the composition root); `OidcAuthenticationMethod` DOES need direct
// composition-root wiring (`CompleteOidcLogin`'s own dependency), so both —
// and the shared union types every consumer dispatches on — are exported.
export {
  PasswordAuthenticationMethod,
  type AuthCredential,
  type AuthenticationMethod,
  type AuthMethodKind,
  type AuthOutcome,
  type MetricCounter,
  type PasswordAuthenticationMethodDeps,
} from "./domain/authentication-method.js";
export { OidcAuthenticationMethod, type OidcAuthenticationMethodDeps } from "./domain/oidc-authentication-method.js";

// --- domain/ — driven ports (architecture rule 3: owned by domain,
// implemented by adapters/). ---
export type { UserRepository } from "./domain/user-repository.js";
export type { InvitationRepository } from "./domain/invitation-repository.js";
export type { InviteLinkRepository } from "./domain/invite-link-repository.js";
export type { SessionStore } from "./domain/session-store.js";
export type { PasswordResetRepository } from "./domain/password-reset-repository.js";
export type { PasswordHasher } from "./domain/password-hasher.js";
export type { SecureTokenGenerator } from "./domain/secure-token-generator.js";
export type { EmailSender } from "./domain/email-sender.js";
export type { ClientSecretCipher } from "./domain/client-secret-cipher.js";
export type {
  AuthorizeUrlInput,
  DiscoveryResult,
  OidcClient,
  OidcDiscoveryDocument,
  OidcDiscoveryFailureReason,
  TokenExchangeInput,
  TokenExchangeResult,
  VerifiedIdToken,
} from "./domain/oidc-client.js";
export type {
  NewOidcConfigRecord,
  OidcConfigRepository,
  UpdateOidcConfigRecord,
} from "./domain/oidc-config-repository.js";
export type { JitProvisionResult, OidcIdentityRepository } from "./domain/oidc-identity-repository.js";
export type { OidcLoginAttemptRepository } from "./domain/oidc-login-attempt-repository.js";

// --- domain/ — typed errors (architecture rule 12: port/use-case failures
// handled explicitly via instanceof/`.name`, never raw/opaque errors). ---
export {
  AlreadyRegisteredError,
  EmailAlreadyInUseError,
  ForbiddenError,
  AgentKeyRevokeAllFailedError,
  InstallClaimedError,
  InstallUnavailableError,
  LastAdminError,
  OidcConfigAlreadyExistsError,
  OidcConfigNotFoundError,
  OidcDomainTakenError,
  OidcDiscoveryError,
  SsoEnforcementNotAllowedError,
  ValidationError,
} from "./domain/errors.js";

// --- domain/ — CASL authorization (design principle 3: pure logic, no
// port/adapter pair — docs/adr/0004-rbac-library-casl.md). ---
export { assertCan, defineAbilityFor, type AppAbility } from "./domain/authorization.js";

// --- app/ — use cases orchestrating domain + ports (spec-accounts.md
// "Position and dependencies"). One class per use case, each paired with its
// own `Deps`/`Input`/`Result` types where the use case declares them. ---
export { RegisterAccount, type RegisterAccountDeps, type RegisterAccountInput, type RegisterAccountResult } from "./app/register-account.js";
export { GetInstallStatus } from "./app/get-install-status.js";
export { Login, type LoginDeps, type LoginInput, type LoginResult } from "./app/login.js";
export { Logout, type LogoutDeps, type LogoutInput } from "./app/logout.js";
export { InviteMember, type InviteMemberDeps, type InviteMemberInput, type InviteMemberResult } from "./app/invite-member.js";
export {
  AcceptInvitation,
  type AcceptInvitationDeps,
  type AcceptInvitationInput,
  type AcceptInvitationResult,
} from "./app/accept-invitation.js";
export {
  CreateInviteLink,
  GetInviteLinkStatus,
  RevokeInviteLink,
  type CreateInviteLinkDeps,
  type CreateInviteLinkInput,
  type CreateInviteLinkResult,
  type InviteLinkStatus,
  type RevokeInviteLinkInput,
} from "./app/manage-invite-link.js";
export {
  JoinViaInviteLink,
  PreviewInviteLink,
  type JoinViaInviteLinkDeps,
  type JoinViaInviteLinkResult,
  type PreviewInviteLinkDeps,
  type PreviewInviteLinkResult,
} from "./app/join-via-invite-link.js";
export { ListMembers, type ListMembersDeps, type ListMembersInput } from "./app/list-members.js";
export { ChangeRole, type ChangeRoleDeps, type ChangeRoleInput } from "./app/change-role.js";
export { RemoveMember, type RemoveMemberDeps, type RemoveMemberInput } from "./app/remove-member.js";
export { RevokeInvitation, type RevokeInvitationDeps, type RevokeInvitationInput } from "./app/revoke-invitation.js";
export {
  RequestPasswordReset,
  type RequestPasswordResetDeps,
  type RequestPasswordResetInput,
} from "./app/request-password-reset.js";
export {
  ResetPassword,
  type ResetPasswordDeps,
  type ResetPasswordInput,
  type ResetPasswordResult,
} from "./app/reset-password.js";
export {
  ResolveSession,
  type ResolveSessionDeps,
  type ResolveSessionInput,
  type ResolveSessionResult,
} from "./app/resolve-session.js";

// docs/specs/spec-llm-usage-dashboard.md Decision 2 — four thin wrappers
// around llm-usage/app's GetUsageSummary/GetTotalCost/ListUsageEntries (plus
// ExportLlmUsageCsv's own CSV formatting over ListUsageEntries). No naming
// collision with llm-usage/'s own barrel class names (verified — Assumption
// A3), so these keep the PRD's literal names, same as GetConnectorHealth
// below.
export {
  GetLlmUsageSummary,
  type GetLlmUsageSummaryDeps,
  type GetLlmUsageSummaryInput,
} from "./app/get-llm-usage-summary.js";
export {
  GetLlmTotalCost,
  type GetLlmTotalCostDeps,
  type GetLlmTotalCostInput,
} from "./app/get-llm-total-cost.js";
export {
  ListLlmUsageEntries,
  type ListLlmUsageEntriesDeps,
  type ListLlmUsageEntriesInput,
} from "./app/list-llm-usage-entries.js";
export {
  ExportLlmUsageCsv,
  formatCsvFooter,
  formatCsvHeader,
  formatCsvRow,
  type ExportLlmUsageCsvDeps,
  type ExportLlmUsageCsvInput,
} from "./app/export-llm-usage-csv.js";

// `accounts/app`'s thin authorize-then-delegate wrappers around wiki/'s
// ConfluenceExportConfigAdmin port (docs/plans/plan-complete-wiki.md Phase 4;
// spec-accounts.md's amendment, Decision log #26) — the composition root's
// only way to reach these three use cases (apps/server/src/main.ts). No
// naming collision with wiki/'s own barrel (its
// CreateConfluenceExportConfig/UpdateConfluenceExportConfig/
// DisableConfluenceExportConfig are differently named), so these keep their
// literal names, same as the OIDC-config quartet below.
export {
  CreateWikiConfluenceExportConfig,
  type CreateWikiConfluenceExportConfigDeps,
  type CreateWikiConfluenceExportConfigInput,
} from "./app/create-wiki-confluence-export-config.js";
export {
  UpdateWikiConfluenceExportConfig,
  type UpdateWikiConfluenceExportConfigDeps,
  type UpdateWikiConfluenceExportConfigInput,
} from "./app/update-wiki-confluence-export-config.js";
export {
  DisableWikiConfluenceExportConfig,
  type DisableWikiConfluenceExportConfigDeps,
  type DisableWikiConfluenceExportConfigInput,
} from "./app/disable-wiki-confluence-export-config.js";

// spec-sso.md R3-R6 (plan-sso-delivery.md Phase 2) — the four OIDC-config
// management-plane use cases. No naming collision with any other module's
// barrel (this port is owned entirely by accounts/ itself), so these keep
// the spec's literal names — unlike the ApiKey/WebhookContainer trios below,
// which delegate to another module's port and are renamed to avoid a clash.
export { ConfigureOidc, type ConfigureOidcDeps, type ConfigureOidcInput } from "./app/configure-oidc.js";
export { UpdateOidcConfig, type UpdateOidcConfigDeps, type UpdateOidcConfigInput } from "./app/update-oidc-config.js";
export { DisableOidc, type DisableOidcDeps, type DisableOidcInput } from "./app/disable-oidc.js";
export { GetOidcConfig, type GetOidcConfigDeps, type GetOidcConfigInput } from "./app/get-oidc-config.js";

// spec-sso.md R7-R13 (plan-sso-delivery.md Phase 4) — the OIDC login flow's
// three use cases.
export {
  ResolveLoginMethod,
  type ResolveLoginMethodDeps,
  type ResolveLoginMethodInput,
  type ResolveLoginMethodResult,
} from "./app/resolve-login-method.js";
export {
  StartOidcLogin,
  type StartOidcLoginDeps,
  type StartOidcLoginInput,
  type StartOidcLoginResult,
} from "./app/start-oidc-login.js";
export {
  CompleteOidcLogin,
  type CompleteOidcLoginDeps,
  type CompleteOidcLoginInput,
  type CompleteOidcLoginResult,
} from "./app/complete-oidc-login.js";

// spec-connector-health.md Decision 2 — thin wrapper around connectors/
// runtime's ListConnectorHealth. No naming collision with that module's own
// barrel (unlike the mutating wrappers a later work package adds), so this
// keeps the PRD's literal name.
export {
  GetConnectorFailingDocuments,
  type GetConnectorFailingDocumentsDeps,
  type GetConnectorFailingDocumentsInput,
} from "./app/get-connector-failing-documents.js";
export {
  GetConnectorHealth,
  type GetConnectorHealthDeps,
  type GetConnectorHealthInput,
} from "./app/get-connector-health.js";

// spec-connector-health.md Decision 2 — thin wrapper around connectors/
// webhook's ListWebhookContainerHealth (plan-deliver-connector-health.md
// WP3). No naming collision with that module's own barrel (its
// `GetWebhookContainerHealth` is a different, single-container class), so
// this keeps the PRD's literal name too.
export {
  GetWebhookHealth,
  type GetWebhookHealthDeps,
  type GetWebhookHealthInput,
} from "./app/get-webhook-health.js";

// docs/specs/spec-manage-confluence-index.md Decision 3 (docs/plans/plan-
// manage-confluence-index.md WP3) — a thin wrapper composing connectors/
// runtime's ListDocumentStatus with indexing/'s DocumentSummaryReader,
// merged in application code (no live cross-module SQL join). New
// territory for this module: the first accounts/app use case composing
// TWO cross-module ports in one call (Ground truth).
export {
  GetConfluencePageReport,
  type ConfluencePageReportRow,
  type GetConfluencePageReportDeps,
  type GetConfluencePageReportInput,
  type GetConfluencePageReportPage,
} from "./app/get-confluence-page-report.js";

// spec-connector-health.md Decision 2/3 (plan-deliver-connector-health.md
// WP5) — thin authorize-then-delegate wrappers around connectors/runtime's
// RetryConnectorSync/ClearConnectorQuarantine. Named
// RetryAccountConnectorSync/ClearAccountConnectorQuarantine, NOT the
// connector module's own class names (Assumption A5) — connectors/runtime's
// barrel already exports classes of those exact names, so re-using them here
// would collide the same way GetAccountWebhookContainerHealth was renamed to
// avoid colliding with connectors/webhook's own GetWebhookContainerHealth.
export {
  RetryAccountConnectorSync,
  type RetryAccountConnectorSyncDeps,
  type RetryAccountConnectorSyncInput,
} from "./app/retry-account-connector-sync.js";
export {
  ClearAccountConnectorQuarantine,
  type ClearAccountConnectorQuarantineDeps,
  type ClearAccountConnectorQuarantineInput,
} from "./app/clear-account-connector-quarantine.js";

// spec-connector-health.md Decision 2/3 (plan-deliver-connector-health.md
// WP6) — thin authorize-then-delegate wrapper around connectors/webhook's
// RedeliverParkedEvents. Named RedeliverAccountParkedEvents, NOT the
// connector module's own class name (Assumption A5) — same collision-
// avoidance rename as RetryAccountConnectorSync/ClearAccountConnectorQuarantine
// immediately above.
export {
  RedeliverAccountParkedEvents,
  type RedeliverAccountParkedEventsDeps,
  type RedeliverAccountParkedEventsInput,
} from "./app/redeliver-account-parked-events.js";

// `accounts/app`'s thin authorize-then-delegate wrappers around indexing/'s
// EnrichmentLayerConfigAdmin port (docs/plans/plan-improve-code-indexing.md
// Phase 3). No naming collision with indexing/'s own barrel (it exports only
// the port/adapter, no same-named app-layer classes), so these keep their
// literal names, same as ListConflicts/DismissConflict/RevertResolution
// below.
export {
  GetEnrichmentLayerConfig,
  type GetEnrichmentLayerConfigDeps,
  type GetEnrichmentLayerConfigInput,
} from "./app/get-enrichment-layer-config.js";
export {
  UpdateEnrichmentLayerConfig,
  type UpdateEnrichmentLayerConfigDeps,
  type UpdateEnrichmentLayerConfigInput,
} from "./app/update-enrichment-layer-config.js";

// IndexingPolicy wrappers over indexing/'s ContainerIndexingPolicyAdmin port
// (docs/plans/plan-container-indexing-policy.md Phase 4).
export {
  DeleteContainerIndexingPolicy,
  GetIndexingPolicies,
  GetTenantIndexingDefault,
  INDEXING_POLICY_SOURCES,
  normalizeIndexingPolicyContainerKey,
  SetContainerIndexingPolicy,
  SetTenantIndexingDefault,
  type GetIndexingPoliciesResult,
  type IndexingPolicyAuditLog,
  type SetContainerIndexingPolicyInput,
} from "./app/indexing-policy.js";

// Project wrappers over projects/'s ProjectAdmin port and indexing/'s container-policy admin
// (docs/plans/plan-project-onboarding.md Phase 5).
export {
  AddAccountProjectSource,
  CreateAccountProject,
  DeleteAccountProject,
  DisableAccountProject,
  GetAccountProject,
  GetAccountProjectSourceStatus,
  ListAccountProjects,
  ListAccountSourcesWithCredential,
  ListAccountRepoCandidates,
  MAX_REPO_CANDIDATES,
  PurgeAccountProjectData,
  RemoveAccountProjectSource,
  SetAccountProjectSourcePolicy,
  UpdateAccountProject,
  UpdateAccountProjectSource,
  type ProjectAuditLog,
  type ProjectSourceStatusRow,
  type RepoCandidate,
} from "./app/projects.js";
export {
  CompleteAccountGithubInstall,
  CompleteAccountGithubManifest,
  DisconnectAccountGithub,
  ListAccountGithubConnections,
  ListAccountGithubRepositories,
  StartAccountGithubConnection,
} from "./app/github-connections.js";

// `accounts/app`'s thin authorize-then-delegate wrappers around indexing/'s
// ConflictAdmin port (spec-reconciliation.md decision 7). Unlike the
// ApiKey/WebhookContainer trios above, indexing/ exports no same-named
// app-layer classes for `ConflictAdmin`'s three methods (only the port
// itself and its Postgres adapter), so no disambiguating prefix is needed
// here — same reasoning as issue-webhook-token.ts's own header comment for
// the WebhookToken trio.
export { ListConflicts, type ListConflictsDeps, type ListConflictsInput, type ListConflictsResult } from "./app/list-conflicts.js";
export { DismissConflict, type DismissConflictDeps, type DismissConflictInput } from "./app/dismiss-conflict.js";
export { RevertResolution, type RevertResolutionDeps, type RevertResolutionInput } from "./app/revert-resolution.js";

// `accounts/app`'s thin authorize-then-delegate wrappers around identity/'s
// ApiKeyIssuer/ApiKeyLister/ApiKeyRevoker ports (spec-accounts.md amendment
// 2). Named IssueAccountApiKey/ListAccountApiKeys/RevokeAccountApiKey — NOT
// IssueApiKey/ListApiKeys/RevokeApiKey — to avoid colliding with identity/'s
// own same-named classes when both modules' barrels are imported side by
// side (e.g. apps/server/src/__tests__/accounts-management.integration.test.ts).
export {
  IssueAccountApiKey,
  type IssueAccountApiKeyDeps,
  type IssueAccountApiKeyInput,
} from "./app/issue-api-key.js";
export {
  ListAccountApiKeys,
  type ListAccountApiKeysDeps,
  type ListAccountApiKeysInput,
} from "./app/list-api-keys.js";
export {
  RevokeAccountApiKey,
  type RevokeAccountApiKeyDeps,
  type RevokeAccountApiKeyInput,
} from "./app/revoke-api-key.js";

// `accounts/app`'s thin authorize-then-delegate wrappers around identity/'s
// OAuthClientRegistrar/OAuthClientLister/OAuthClientRevoker ports
// (docs/plans/plan-oidc-machine-credentials.md Phase 3;
// spec-oidc-machine-credentials.md Decision 8). Named
// RegisterAccountOAuthClient/ListAccountOAuthClients/
// RevokeAccountOAuthClient — NOT RegisterOAuthClient/ListOAuthClients/
// RevokeOAuthClient — identity/'s own barrel already exports a class named
// `RegisterOAuthClient` with a different shape, same collision-avoidance
// rationale as the ApiKey trio above.
export {
  RegisterAccountOAuthClient,
  type RegisterAccountOAuthClientDeps,
  type RegisterAccountOAuthClientInput,
} from "./app/register-oauth-client.js";
export {
  ListAccountOAuthClients,
  type ListAccountOAuthClientsDeps,
  type ListAccountOAuthClientsInput,
} from "./app/list-oauth-clients.js";
export {
  RevokeAccountOAuthClient,
  type RevokeAccountOAuthClientDeps,
  type RevokeAccountOAuthClientInput,
} from "./app/revoke-oauth-client.js";

// `accounts/app`'s thin authorize-then-delegate wrappers around
// connectors/webhook's WebhookContainerAdmin port
// (plan-deliver-webhook-connector.md "Phase 3"). Named
// CreateAccountWebhookContainer/UpdateAccountWebhookContainer/
// DisableAccountWebhookContainer — NOT CreateWebhookContainer/
// UpdateWebhookContainer/DisableWebhookContainer — to avoid colliding with
// connectors/webhook's own same-named classes when both modules' barrels are
// imported side by side, same rationale as the ApiKey trio above.
export {
  CreateAccountWebhookContainer,
  type CreateAccountWebhookContainerDeps,
  type CreateAccountWebhookContainerInput,
} from "./app/create-webhook-container.js";
export {
  UpdateAccountWebhookContainer,
  type UpdateAccountWebhookContainerDeps,
  type UpdateAccountWebhookContainerInput,
} from "./app/update-webhook-container.js";
export {
  DisableAccountWebhookContainer,
  type DisableAccountWebhookContainerDeps,
  type DisableAccountWebhookContainerInput,
} from "./app/disable-webhook-container.js";
// The health-surface read (spec-webhook-connector.md "Durable inbox") —
// named GetAccountWebhookContainerHealth for the same collision reason as
// the three container-admin wrappers above.
export {
  GetAccountWebhookContainerHealth,
  type GetAccountWebhookContainerHealthDeps,
  type GetAccountWebhookContainerHealthInput,
} from "./app/get-webhook-container-health.js";

// `accounts/app`'s thin authorize-then-delegate wrappers around identity/'s
// WebhookTokenIssuer/WebhookTokenLister/WebhookTokenRevoker ports
// (plan-deliver-webhook-connector.md "Phase 3"). Unlike the ApiKey trio
// above, identity/ exports no same-named app-layer classes for these ports
// (only the ports themselves and their Postgres adapters), so no
// disambiguating prefix is needed here — see issue-webhook-token.ts's header
// comment.
export {
  IssueWebhookToken,
  type IssueWebhookTokenDeps,
  type IssueWebhookTokenInput,
} from "./app/issue-webhook-token.js";
export {
  ListWebhookTokens,
  type ListWebhookTokensDeps,
  type ListWebhookTokensInput,
} from "./app/list-webhook-tokens.js";
export {
  RevokeWebhookToken,
  type RevokeWebhookTokenDeps,
  type RevokeWebhookTokenInput,
} from "./app/revoke-webhook-token.js";

// spec-agent-notes.md D13 / plan-agent-notes.md Phase 2 — agent-key management wrappers.
export { IssueAgentKey, type IssueAgentKeyDeps, type IssueAgentKeyInput } from "./app/issue-agent-key.js";
export { ListAgentKeys, type ListAgentKeysDeps, type ListAgentKeysInput } from "./app/list-agent-keys.js";
export { RevokeAgentKey, type RevokeAgentKeyDeps, type RevokeAgentKeyInput } from "./app/revoke-agent-key.js";
export {
  RevokeAllAgentKeysForUser,
  type RevokeAllAgentKeysForUserDeps,
  type RevokeAllAgentKeysForUserInput,
} from "./app/revoke-all-agent-keys-for-user.js";

// --- adapters/crypto/ — PasswordHasher, SecureTokenGenerator, EmailSender,
// Clock implementations (architecture rule 3). ---
export { CryptoSecureTokenGenerator } from "./adapters/crypto/crypto-secure-token-generator.js";
export { HashWasmPasswordHasher } from "./adapters/crypto/hash-wasm-password-hasher.js";
export { LoggingEmailSender } from "./adapters/crypto/logging-email-sender.js";
export { SYSTEM_CLOCK } from "./adapters/crypto/system-clock.js";
export {
  OidcClientSecretCipher,
  OIDC_ENCRYPTION_KEY_BYTES,
  type OidcClientSecretCipherDeps,
} from "./adapters/crypto/oidc-client-secret-cipher.js";

// docs/plans/plan-sso-delivery.md Phase 4 — the hand-rolled purge-sweep
// scheduler for expired `accounts.oidc_login_attempt` rows (deliberately NOT
// a reuse of connectors/runtime's or reconciliation's own scheduler classes
// — see this file's own header comment for why).
export {
  OidcLoginAttemptPurgeScheduler,
  nodeOidcLoginAttemptPurgeIntervalTick,
  type OidcLoginAttemptPurgeSchedulerOptions,
  type OidcLoginAttemptPurger,
  type ScheduleOidcLoginAttemptPurgeTick,
  type ScheduledOidcLoginAttemptPurgeTick,
} from "./adapters/scheduler/oidc-login-attempt-purge-scheduler.js";

// --- adapters/postgres/ — UserRepository/InvitationRepository/SessionStore/
// PasswordResetRepository implementations, sole owners of the `accounts`
// schema (architecture rule 11). `PgClient`/`PgPool`/`PgPoolClient` are the
// minimal connection shapes the composition root hands these adapters —
// mirrors identity/'s and tenancy/'s own copies of this exact shape (each
// module defines its own rather than importing another's, architecture rule
// 5/7). `withManagementConnection`/`isUniqueViolationError`
// (adapters/postgres/tenant-scoped.ts) are deliberately NOT exported — a
// module-internal helper reused by the four repository adapters above, not
// part of this module's public surface. ---
export type { PgClient } from "./adapters/postgres/pg-client.js";
export type { PgConnection, PgPool, PgPoolClient } from "./adapters/postgres/pg-pool.js";
export { PgUserRepository } from "./adapters/postgres/pg-user-repository.js";
export { PgInvitationRepository } from "./adapters/postgres/pg-invitation-repository.js";
export { PgInviteLinkRepository } from "./adapters/postgres/pg-invite-link-repository.js";
export { PgSessionStore } from "./adapters/postgres/pg-session-store.js";
export { PgPasswordResetRepository } from "./adapters/postgres/pg-password-reset-repository.js";
export { PgOidcConfigRepository } from "./adapters/postgres/pg-oidc-config-repository.js";
export { PgOidcIdentityRepository } from "./adapters/postgres/pg-oidc-identity-repository.js";
export { PgOidcLoginAttemptRepository } from "./adapters/postgres/pg-oidc-login-attempt-repository.js";

// --- adapters/http/ — the accounts/ module's own HTTP transport
// (docs/plans/plan-management-plane.md WP1: `createAccountsServer`, the
// `createXServer` factory shape mirroring `@knowhow/wiki`'s
// `createWikiServer`). DTOs live under the separate `./http-contract`
// export subpath (package.json), imported with `import type` only by
// `packages/admin` — never re-exported from this barrel, since this barrel
// is the backend-only surface and the contract must stay zod-runtime-free
// for the browser bundle. ---
export { createAccountsServer, type AccountsHttpServerOptions, type AccountsServerDeps } from "./adapters/http/accounts-http-server.js";
export { AccountsAuthError } from "./adapters/http/accounts-auth-error.js";

// spec-sso.md R4 (plan-sso-delivery.md Phase 2) — the one real `OidcClient`
// adapter (discover() only in this phase — see that file's header comment)
// plus its injectable SSRF host-allowance predicate, both exported so the
// composition root can wire production instances and tests can construct a
// permissive one for a local mock server.
export { HttpOidcClient, type HttpOidcClientDeps } from "./adapters/http/oidc-client-http.js";
export { isAllowedIssuerHostInProduction, type IsAllowedIssuerHost } from "./adapters/http/issuer-host-guard.js";

// docs/plans/plan-conventions-sourced-rules.md Phase 3: thin wrappers over conventions/'s ConventionRuleAdmin port (admin-only `read`/`manage` ConventionRule).
export { BulkApproveAccountConventionRules, DecideAccountConventionRule, ListAccountConventionRules, type ConventionRuleAuditLog } from "./app/convention-rules.js";
// docs/specs/spec-activity.md — admin Home "what is happening now" read model.
export { GetActivity, type GetActivityDeps, type GetActivityInput, type GetActivityResult, type QueryActivitySource } from "./app/get-activity.js";
