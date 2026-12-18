// Composition of Phase 3's runtime wiring, kept out of main.ts so the flag-off equivalence is testable: with
// PROJECTS_ENABLED off the runtime gets the env source and env code resolver untouched, and writes are not observed.

import type { CodeContainerResolver, RepoMirror } from "@knowhow/connectors-code";
import type { ConnectorInstanceSource } from "@knowhow/connectors-runtime";
import {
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
  /** Phase 7C: the repo mirror for GitHub sources. Absent = GitHub sources do not resolve (flags off). */
  readonly github?: { readonly mirror: RepoMirror; readonly board: MirrorStatusBoard };
  readonly warn?: (event: string, fields: Readonly<Record<string, string | number>>) => void;
}

export interface ProjectsRuntime {
  readonly instanceSource: ConnectorInstanceSource;
  readonly codeResolver: CodeContainerResolver;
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
  });
  const composite = new CompositeConnectorInstanceSource({ env: deps.envSource, projects, envClaims: deps.envClaims, warn: deps.warn });
  return {
    instanceSource: composite,
    codeResolver: new CompositeCodeContainerResolver(
      deps.envCodeResolver,
      new ProjectCodeContainerResolver({ activeSources: () => projects.activeSources(), allowedRoots: deps.allowedRoots, realpath: deps.realpath, github: deps.github }),
    ),
    store: new NotifyingProjectStore(deps.store, () => projects.invalidate()),
    isShadowed: (claim) => composite.isShadowed(claim),
  };
}
