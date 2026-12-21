// Composition of Phase 3's runtime wiring, kept out of main.ts so the flag-off equivalence is testable: with
// PROJECTS_ENABLED off the runtime gets the env source and env code resolver untouched, and writes are not observed.

import type { CodeContainerResolver, RepoMirror } from "@knowhow/connectors-code";
import type { ConnectorInstanceSource } from "@knowhow/connectors-runtime";
import type { ConfluenceInstanceResolver } from "@knowhow/connectors-confluence";
import type { GitHubInstanceResolver } from "@knowhow/connectors-github";
import type { SlackInstanceResolver } from "@knowhow/connectors-slack";
import {
  type SourceCredentialOpener,
  ListActiveProjectSources,
  NotifyingProjectStore,
  type ProjectStore,
  type ProjectTenantIds,
  type RealPath,
} from "@knowhow/projects";

import type { ProjectsConfig } from "../config/projects.config.js";
import type { MirrorStatusBoard } from "./mirror-status-board.js";
import { CompositeConnectorInstanceSource, type EnvContainerClaim } from "./composite-instance-source.js";
import { CompositeCodeContainerResolver, ProjectCodeContainerResolver } from "./project-code-container-resolver.js";
import { CompositeConfluenceInstanceResolver, ProjectConfluenceResolver } from "./project-confluence-resolver.js";
import { CompositeGitHubInstanceResolver, ProjectGitHubIssuesResolver } from "./project-github-issues-resolver.js";
import { CompositeSlackInstanceResolver, ProjectSlackResolver } from "./project-slack-resolver.js";
import { ProjectsConnectorInstanceSource, type ProjectSchedule, type ProjectsRuntimeMetrics } from "./projects-instance-source.js";

export interface ProjectsRuntimeDeps {
  readonly config: ProjectsConfig;
  readonly envSource: ConnectorInstanceSource;
  readonly envCodeResolver: CodeContainerResolver;
  readonly envClaims: () => readonly EnvContainerClaim[];
  readonly store: ProjectStore;
  readonly tenants: ProjectTenantIds;
  readonly allowedRoots: (tenantId: string) => readonly string[];
  readonly realpath: RealPath;
  readonly now: () => number;
  readonly metrics?: ProjectsRuntimeMetrics;
  readonly schedule?: ProjectSchedule;
  /** Source types this process can run (`code`, plus the credentialed types whose descriptor is registered). Default: `code` only. */
  readonly supportedSources?: ReadonlySet<string>;
  /** Phase 7C: the repo mirror for GitHub sources. Absent = GitHub sources do not resolve (flags off). */
  readonly github?: { readonly mirror: RepoMirror; readonly board: MirrorStatusBoard };
  /** Phase 8B: with both present (PROJECTS_CREDENTIALED_SOURCES_ENABLED) Slack project sources resolve; absent = the env array form is used untouched. */
  readonly envSlackResolver?: SlackInstanceResolver;
  /** Phase 8C: same contract as `envSlackResolver`. */
  readonly envConfluenceResolver?: ConfluenceInstanceResolver;
  /** Phase 8D: same contract as `envSlackResolver`. */
  readonly envGitHubResolver?: GitHubInstanceResolver;
  readonly credentialOpener?: SourceCredentialOpener;
  readonly warn?: (event: string, fields: Readonly<Record<string, string | number>>) => void;
}

export interface ProjectsRuntime {
  readonly instanceSource: ConnectorInstanceSource;
  readonly codeResolver: CodeContainerResolver;
  /** Undefined unless credentialed sources are on: the connector then keeps its env array form. */
  readonly slackResolver?: SlackInstanceResolver;
  /** Undefined unless credentialed sources are on (the connector then keeps its env array form). */
  readonly confluenceResolver?: ConfluenceInstanceResolver;
  /** Undefined unless credentialed sources are on (the connector then keeps its env array form). */
  readonly githubResolver?: GitHubInstanceResolver;
  /** The store the management plane must write through, so edits reach the runtime on the next tick. */
  readonly store: ProjectStore;
  readonly isShadowed: (claim: EnvContainerClaim) => boolean;
}

export function composeProjectsRuntime(deps: ProjectsRuntimeDeps): ProjectsRuntime {
  if (!deps.config.enabled) {
    return { instanceSource: deps.envSource, codeResolver: deps.envCodeResolver, store: deps.store, isShadowed: () => false };
  }
  const listActive = new ListActiveProjectSources({
    store: deps.store,
    tenants: deps.tenants,
    // the tenant id is a UUID, not a secret; the error text is not logged (it may carry connection detail)
    onTenantError: (tenantId) => deps.warn?.("projects_tenant_read_failed", { tenantId }),
  });
  const projects = new ProjectsConnectorInstanceSource({
    listActive: () => listActive.execute(),
    now: deps.now,
    ttlMs: deps.config.instanceCacheTtlMs,
    metrics: deps.metrics,
    schedule: deps.schedule,
    supportedSources: deps.supportedSources ?? new Set(["code"]),
  });
  const composite = new CompositeConnectorInstanceSource({ env: deps.envSource, projects, envClaims: deps.envClaims, warn: deps.warn });
  return {
    instanceSource: composite,
    ...(deps.envSlackResolver && deps.credentialOpener
      ? { slackResolver: new CompositeSlackInstanceResolver(deps.envSlackResolver, new ProjectSlackResolver({ activeSources: () => projects.activeSources(), opener: deps.credentialOpener })) }
      : {}),
    ...(deps.envConfluenceResolver && deps.credentialOpener
      ? { confluenceResolver: new CompositeConfluenceInstanceResolver(deps.envConfluenceResolver, new ProjectConfluenceResolver({ activeSources: () => projects.activeSources(), opener: deps.credentialOpener })) }
      : {}),
    ...(deps.envGitHubResolver && deps.credentialOpener
      ? { githubResolver: new CompositeGitHubInstanceResolver(deps.envGitHubResolver, new ProjectGitHubIssuesResolver({ activeSources: () => projects.activeSources(), opener: deps.credentialOpener })) }
      : {}),
    codeResolver: new CompositeCodeContainerResolver(
      deps.envCodeResolver,
      new ProjectCodeContainerResolver({ activeSources: () => projects.activeSources(), allowedRoots: deps.allowedRoots, realpath: deps.realpath, github: deps.github }),
    ),
    store: new NotifyingProjectStore(deps.store, () => projects.invalidate()),
    isShadowed: (claim) => composite.isShadowed(claim),
  };
}
