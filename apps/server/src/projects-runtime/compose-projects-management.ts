// Composition of Phase 5's management plane (rule 5: the one place projects/, indexing/ and connectors/code meet accounts/).
// PROJECTS_ENABLED off returns undefined, so accounts' `/projects*` routes 404 and no write path exists; the read-only
// policy tier (Phase 4) is wired elsewhere and is NOT affected by this flag.

import type { AccountsServerDeps } from "@knowhow/accounts";
import {
  AddAccountProjectSource,
  CompleteAccountGithubInstall,
  CompleteAccountGithubManifest,
  CreateAccountProject,
  DeleteAccountProject,
  DisableAccountProject,
  DisconnectAccountGithub,
  GetAccountProject,
  GetAccountProjectSourceStatus,
  ListAccountGithubConnections,
  ListAccountGithubRepositories,
  ListAccountProjects,
  ListAccountSourcesWithCredential,
  ListAccountRepoCandidates,
  PurgeAccountProjectData,
  RemoveAccountProjectSource,
  SetAccountProjectSourcePolicy,
  StartAccountGithubConnection,
  UpdateAccountProject,
  UpdateAccountProjectSource,
} from "@knowhow/accounts";
import type { ContainerIndexingPolicyAdmin } from "@knowhow/indexing";
import {
  CodeSourceDescriptor,
  ProjectAdminService,
  type GitRepoDiscovery,
  type ProjectsLogger,
  type ProjectsMetrics,
  type ProjectStore,
  type RealPath,
  type SourceDocumentPurger,
  type SourceTypeDescriptor,
  type SyncRetrier,
  type SyncStateForgetter,
  type SourceHealthInput,
} from "@knowhow/projects";

import type { ProjectsConfig } from "../config/projects.config.js";
import type { ProjectsCredentialedWiring } from "./compose-projects-credentialed.js";
import type { ProjectsGithubWiring } from "./compose-projects-github.js";
import type { EnvContainerClaim } from "./composite-instance-source.js";
import { ListProjectSourceStatuses } from "./project-source-statuses.js";
import { toContainerPolicyClearer } from "./project-policy-wiring.js";

export interface ProjectsManagementDeps {
  readonly config: ProjectsConfig;
  /** The runtime's notifying store, so edits reach the runtime on the next tick. */
  readonly store: ProjectStore;
  readonly containerPolicyAdmin: Pick<ContainerIndexingPolicyAdmin, "get" | "set" | "delete" | "restamp">;
  /** Phase 6: connectors/runtime's `ForgetContainerSyncState`, as projects/'s port. */
  readonly syncState: SyncStateForgetter;
  /** Phase 6: purgers by source type (indexing-backed; `code` only until Phase 8). */
  readonly purgers: ReadonlyMap<string, SourceDocumentPurger>;
  readonly discovery: GitRepoDiscovery;
  readonly allowedRoots: (tenantId: string) => readonly string[];
  readonly realpath: RealPath;
  readonly isValidGlob: (pattern: string) => boolean;
  readonly envClaims: () => readonly EnvContainerClaim[];
  readonly isShadowed: (claim: EnvContainerClaim) => boolean;
  /** Is a source type runnable in this process? Absent = all (rows of an unregistered type then show "unavailable"). */
  readonly isSupportedSource?: (source: string) => boolean;
  readonly health: (tenantId: string) => Promise<ReadonlyArray<SourceHealthInput & { connectorInstance: string; containerKey: string }>>;
  /** Phases 7A-7D: present only when PROJECTS_GITHUB_ENABLED or PROJECTS_GITHUB_PAT_ENABLED. */
  readonly github?: ProjectsGithubWiring;
  /** Phase 8: present only when PROJECTS_CREDENTIALED_SOURCES_ENABLED. */
  readonly credentialed?: ProjectsCredentialedWiring;
  /** Phase 8 (R14): clears a replaced credential's quarantine and retries the sync. */
  readonly syncRetrier?: SyncRetrier;
  readonly metrics?: ProjectsMetrics;
  readonly logger?: ProjectsLogger;
}

export function composeProjectsManagement(deps: ProjectsManagementDeps): AccountsServerDeps["projects"] {
  if (!deps.config.enabled) return undefined;
  const admin = new ProjectAdminService({
    store: deps.store,
    descriptors: new Map<string, SourceTypeDescriptor>([
      [
        "code",
        new CodeSourceDescriptor({ allowedRoots: deps.allowedRoots, realpath: deps.realpath, discovery: deps.discovery, isValidGlob: deps.isValidGlob, github: deps.github?.descriptor }),
      ],
      ...(deps.credentialed?.descriptors ?? []),
    ]),
    reservedKeys: { list: async (tenantId, source) => deps.envClaims().filter((c) => c.tenantId === tenantId && c.source === source).map((c) => c.containerKey) },
    containerPolicy: toContainerPolicyClearer(deps.containerPolicyAdmin),
    syncState: deps.syncState,
    purgers: deps.purgers,
    secrets: deps.github?.protector ?? deps.credentialed?.protector,
    retrier: deps.syncRetrier,
    mirrors: deps.github?.mirrorRemover,
    metrics: deps.metrics,
    logger: deps.logger,
  });
  const statuses = new ListProjectSourceStatuses({ store: deps.store, health: deps.health, isShadowed: deps.isShadowed, runtimeEnabled: true, isSupported: deps.isSupportedSource, mirrorStatus: deps.github?.board.get });
  return {
    createAccountProject: new CreateAccountProject({ admin }),
    updateAccountProject: new UpdateAccountProject({ admin }),
    disableAccountProject: new DisableAccountProject({ admin }),
    deleteAccountProject: new DeleteAccountProject({ admin }),
    purgeAccountProjectData: new PurgeAccountProjectData({ admin }),
    addAccountProjectSource: new AddAccountProjectSource({ admin }),
    updateAccountProjectSource: new UpdateAccountProjectSource({ admin }),
    removeAccountProjectSource: new RemoveAccountProjectSource({ admin }),
    listAccountProjects: new ListAccountProjects({ admin }),
    getAccountProject: new GetAccountProject({ admin }),
    listAccountRepoCandidates: new ListAccountRepoCandidates({ discover: async (tenantId) => deps.discovery.discover(deps.allowedRoots(tenantId)) }),
    setAccountProjectSourcePolicy: new SetAccountProjectSourcePolicy({ admin, policyAdmin: deps.containerPolicyAdmin }),
    getAccountProjectSourceStatus: new GetAccountProjectSourceStatus({ statuses }),
    ...(deps.credentialed ? { credentialedSources: deps.credentialed.capabilities, listAccountSourcesWithCredential: new ListAccountSourcesWithCredential({ admin }) } : {}),
    ...(deps.github
      ? {
          github: {
            startAccountGithubConnection: new StartAccountGithubConnection({ admin: deps.github.connections }),
            completeAccountGithubManifest: new CompleteAccountGithubManifest({ admin: deps.github.connections }),
            completeAccountGithubInstall: new CompleteAccountGithubInstall({ admin: deps.github.connections }),
            listAccountGithubConnections: new ListAccountGithubConnections({ admin: deps.github.connections }),
            disconnectAccountGithub: new DisconnectAccountGithub({ admin: deps.github.connections }),
            listAccountGithubRepositories: new ListAccountGithubRepositories({ admin: deps.github.connections }),
            flags: deps.github.flags,
          },
        }
      : {}),
  };
}
