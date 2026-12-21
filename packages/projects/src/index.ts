// Barrel (architecture rule 14): the module's importable surface is exactly these names.

// --- domain/ ---
export {
  projectInstanceKey,
  type Project,
  type ProjectPolicy,
  type ProjectSensitivity,
  type ProjectSource,
  type ProjectSourceStatus,
  type ProjectStatus,
  type ProjectTrustTier,
  type ProjectWithSources,
} from "./domain/project.js";
export { ProjectNotFoundError, ProjectSourceNotFoundError, ValidationError, type RejectionReason } from "./domain/errors.js";
export { branchNameProblem } from "./domain/branch-name.js";
export { validateRepoPath, isInsideRoot, MAX_REPO_PATH_LENGTH, type RealPath, type RepoPathResult } from "./domain/validate-repo-path.js";
export { deriveContainerKey } from "./domain/container-key.js";
export {
  deriveSourceRuntimeStatus,
  type ProjectSourceRuntimeStatus,
  type SourceHealthInput,
  type SourceRuntimeStatusInput,
} from "./domain/source-runtime-status.js";

// --- domain/ ports ---
export type {
  DiscoveredRepo,
  DiscoveryLimits,
  GitRepoDiscovery,
  ContainerPolicyClearer,
  NewProjectSource,
  ProjectPolicyReader,
  ProjectPatch,
  ProjectSourcePatch,
  ProjectStore,
  ProbeOutcome,
  ProjectsLogger,
  ProjectsMetrics,
  RepoInspection,
  ReservedContainerKeys,
  SourceDocumentPurger,
  SourceCredentialOpener,
  SourceMirrorRemover,
  SourceProbe,
  SyncRetrier,
  SourceTypeDescriptor,
  SyncStateForgetter,
  SourceValidationContext,
  ValidatedSourceConfig,
} from "./domain/ports.js";
export type {
  AddProjectSourceInput,
  CreateProjectInput,
  ProjectAdmin,
  PurgeResult,
  SourceInput,
  UpdateProjectInput,
  UpdateProjectSourceInput,
} from "./domain/project-admin.js";

export {
  InstallationRevokedError,
  GithubApiError,
  NOOP_GITHUB_METRICS,
  type ConnectState,
  type ConnectStatePurpose,
  type GithubAccountType,
  type GithubApi,
  type GithubConnection,
  type GithubConnectionAdmin,
  type GithubConnectionStatus,
  type GithubConnectionStore,
  type GithubMetrics,
  type GithubRepoSummary,
  type InstallationToken,
  type ManifestConversion,
  type NewGithubConnection,
  type RepoTokenSource,
  type StartConnectionResult,
  type TokenOutcome,
} from "./domain/github.js";
export {
  NOOP_SECRET_METRICS,
  SOURCE_SECRET_KIND,
  SecretOpenError,
  type AppJwtSigner,
  type AppKeyRef,
  type SealedSecret,
  type SealedSecretRef,
  type SealedSecretStore,
  type SecretContext,
  type SecretKind,
  type SecretMetrics,
  type SecretProtector,
} from "./domain/secrets.js";

// --- app/ ---
export { ProjectAdminService, type ProjectAdminServiceDeps } from "./app/project-admin-service.js";
export { CodeSourceDescriptor, type CodeSourceDescriptorDeps } from "./app/code-source-descriptor.js";
export { ConfluenceSourceDescriptor, normalizeConfluenceBaseUrl, type ConfluenceSourceDescriptorDeps } from "./app/confluence-source-descriptor.js";
export { SlackSourceDescriptor, isSlackChannelId, type SlackSourceDescriptorDeps } from "./app/slack-source-descriptor.js";
export { GithubIssuesSourceDescriptor, normalizeGithubIssuesRepo, type GithubIssuesSourceDescriptorDeps } from "./app/github-issues-source-descriptor.js";
export { GithubRepoSourceDescriptor, isGithubRepoName, type GithubRepoSourceDescriptorDeps } from "./app/github-repo-source-descriptor.js";
export { GithubConnectionService, hashState, type GithubConnectionServiceDeps } from "./app/github-connection-service.js";
export { GithubTokenService, type GithubTokenServiceDeps } from "./app/github-token-service.js";
export { GITHUB_APP_PERMISSIONS, buildManifest, isGithubLogin } from "./app/github-manifest.js";
export { ProjectSourceCredentialOpener, type ProjectSourceCredentialOpenerDeps } from "./app/source-credential-opener.js";
export { ProjectRepoTokenSource, type ProjectRepoTokenSourceDeps } from "./app/repo-token-source.js";
export { RewrapSecrets, type RewrapResult, type RewrapSecretsDeps } from "./app/rewrap-secrets.js";
export { ListActiveProjectSources, type ListActiveProjectSourcesDeps, type ProjectTenantIds } from "./app/list-active-project-sources.js";
export { NotifyingProjectStore } from "./app/notifying-project-store.js";
export { DEFAULT_MAX_PROJECTS_PER_TENANT, DEFAULT_MAX_SOURCES_PER_TENANT } from "./app/validation.js";

// --- adapters/postgres/ (the tenant-scoped helper stays internal) ---
export type { PgConnection, PgPool, PgPoolClient, TenantPoolMap } from "./adapters/postgres/pg-pool.js";
export { PgProjectStore, type PgProjectStoreDeps } from "./adapters/postgres/pg-project-store.js";
export { PgGithubConnectionStore, PgSealedSecretStore, type PgGithubConnectionStoreDeps } from "./adapters/postgres/pg-github-connection-store.js";
export { AesGcmSecretProtector, keyIdOf, type AesGcmSecretProtectorDeps } from "./adapters/crypto/aes-gcm-secret-protector.js";
export { RsaAppJwtSigner, type RsaAppJwtSignerDeps } from "./adapters/crypto/rsa-app-jwt-signer.js";
export { FetchGithubApi, GITHUB_API_BASE, GITHUB_WEB_BASE, type FetchGithubApiDeps } from "./adapters/github/fetch-github-api.js";
export { PgProjectTenantIds } from "./adapters/postgres/pg-project-tenant-ids.js";
