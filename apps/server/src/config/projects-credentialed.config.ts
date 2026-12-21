// Config namespace: PROJECTS_CREDENTIALED_SOURCES_* / PROJECTS_CONFLUENCE_* (architecture rule 13; composition root only).
// Phase 8 of plan-projects-phase8.md. Default-off: PROJECTS_CREDENTIALED_SOURCES_ENABLED needs the literal "true", and then
// needs PROJECTS_ENABLED and the credential key, or boot fails (a half-configured secret store must never run). It does
// NOT need PROJECTS_MIRROR_ROOT: these sources keep nothing on disk.

import { loadCredentialKeys } from "./projects-credentials.config.js";
import type { ProjectsConfig } from "./projects.config.js";

export interface ProjectsCredentialedConfig {
  readonly enabled: boolean;
  /** Present whenever `enabled`. */
  readonly credentialKey?: Buffer;
  readonly previousKeys: readonly Buffer[];
  /** Confluence only: let a project's baseUrl resolve to a private network (Data Center is often private). Link-local stays blocked. */
  readonly confluenceAllowPrivateNetwork: boolean;
}

export function loadProjectsCredentialedConfig(projects: Pick<ProjectsConfig, "enabled">, env: NodeJS.ProcessEnv = process.env): ProjectsCredentialedConfig {
  const enabled = env.PROJECTS_CREDENTIALED_SOURCES_ENABLED === "true";
  const confluenceAllowPrivateNetwork = env.PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK === "true";
  if (!enabled) return { enabled, previousKeys: [], confluenceAllowPrivateNetwork };
  if (!projects.enabled) throw new Error("PROJECTS_CREDENTIALED_SOURCES_ENABLED: requires PROJECTS_ENABLED=true");
  const { credentialKey, previousKeys } = loadCredentialKeys(env, "PROJECTS_CREDENTIALED_SOURCES_ENABLED");
  return { enabled, credentialKey, previousKeys, confluenceAllowPrivateNetwork };
}
