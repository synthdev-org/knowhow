// Composition of Phase 8's credentialed sources (rule 5). Returns undefined unless PROJECTS_CREDENTIALED_SOURCES_ENABLED is
// on, so with the flag off nothing here is built, no key is read, no descriptor is registered and no table is touched.
// 8A lays the foundation only: the shared protector, the credential opener the per-connector resolvers will read through,
// and an (empty) descriptor registry. Each of 8B-8D registers its type here, and `capabilities` follows the registry, so
// no new source type is visible until its descriptor exists.

import {
  AesGcmSecretProtector,
  ConfluenceSourceDescriptor,
  GithubIssuesSourceDescriptor,
  ProjectSourceCredentialOpener,
  SlackSourceDescriptor,
  type ProbeOutcome,
  type ProjectStore,
  type SecretMetrics,
  type SecretProtector,
  type SourceCredentialOpener,
  type SourceTypeDescriptor,
} from "@knowhow/projects";

import type { ProjectsCredentialedConfig } from "../config/projects-credentialed.config.js";
import type { ProjectsGithubConfig } from "../config/projects-github.config.js";
import { RateLimitedSourceProbe } from "./rate-limited-probe.js";

export const CREDENTIALED_SOURCE_TYPES = ["confluence", "slack", "github"] as const;
export type CredentialedSourceType = (typeof CREDENTIALED_SOURCE_TYPES)[number];

/**
 * The one protector every projects credential feature seals and opens through (pasted GitHub tokens and Phase 8's tokens
 * share PROJECTS_CREDENTIAL_ENCRYPTION_KEY, so they share an instance). Undefined when no feature needing a key is on.
 */
export function composeProjectsProtector(
  configs: { readonly github: Pick<ProjectsGithubConfig, "credentialKey" | "previousKeys">; readonly credentialed: Pick<ProjectsCredentialedConfig, "credentialKey" | "previousKeys"> },
  metrics?: SecretMetrics,
): SecretProtector | undefined {
  const keys = configs.github.credentialKey ? configs.github : configs.credentialed.credentialKey ? configs.credentialed : undefined;
  if (!keys?.credentialKey) return undefined;
  return new AesGcmSecretProtector({ currentKey: keys.credentialKey, previousKeys: keys.previousKeys, metrics });
}

export interface ProjectsCredentialedDeps {
  readonly config: ProjectsCredentialedConfig;
  readonly protector: SecretProtector | undefined;
  readonly projectStore: Pick<ProjectStore, "getSourceSecret">;
  /** Descriptors by source type, registered by 8B-8D. */
  readonly descriptors?: ReadonlyMap<string, SourceTypeDescriptor>;
  /** Live checks by type (adapters live in the connector packages). A type with no probe registers no descriptor. All share one per-tenant limiter. */
  readonly probes?: {
    readonly slack?: (channelId: string, token: string) => Promise<ProbeOutcome>;
    readonly github?: (repo: string, token: string) => Promise<ProbeOutcome>;
    /** `isAllowedHost` is the guard bound to PROJECTS_CONFLUENCE_ALLOW_PRIVATE_NETWORK; `probe` must use the same guarded fetch as the connector. */
    readonly confluence?: {
      readonly isAllowedHost: (url: URL) => Promise<boolean>;
      readonly probe: (target: { readonly baseUrl: string; readonly email?: string; readonly mode: "space" | "page_subtree"; readonly containerKey: string }, token: string) => Promise<ProbeOutcome>;
    };
  };
  readonly now?: () => number;
}

export interface ProjectsCredentialedWiring {
  readonly protector: SecretProtector;
  readonly credentialOpener: SourceCredentialOpener;
  readonly descriptors: ReadonlyMap<string, SourceTypeDescriptor>;
  /** Types with a registered descriptor: what `GET /session` reports and what the runtime may schedule. */
  readonly capabilities: Readonly<Record<CredentialedSourceType, boolean>>;
}

type Probes = NonNullable<ProjectsCredentialedDeps["probes"]>;

async function dispatchProbe(probes: Probes, r: { source: string; target: Record<string, unknown>; token: string }): Promise<ProbeOutcome> {
  const { slack, confluence, github } = probes;
  if (r.source === "slack" && slack) return slack(String(r.target.channelId), r.token);
  if (r.source === "github" && github) return github(String(r.target.repo), r.token);
  if (r.source === "confluence" && confluence) {
    const { baseUrl, email, mode, containerKey } = r.target as { baseUrl: string; email?: string; mode: "space" | "page_subtree"; containerKey: string };
    return confluence.probe({ baseUrl, ...(email !== undefined ? { email } : {}), mode, containerKey }, r.token);
  }
  return "unreachable";
}

function registerProbedDescriptors(descriptors: Map<string, SourceTypeDescriptor>, probes: Probes, now: () => number): void {
  const { slack, confluence, github } = probes;
  if (!slack && !confluence && !github) return;
  const probe = new RateLimitedSourceProbe({ probe: (r) => dispatchProbe(probes, r) }, now);
  if (github) descriptors.set("github", new GithubIssuesSourceDescriptor({ probe }));
  if (slack) descriptors.set("slack", new SlackSourceDescriptor({ probe }));
  if (confluence) descriptors.set("confluence", new ConfluenceSourceDescriptor({ probe, isAllowedHost: confluence.isAllowedHost }));
}

export function composeProjectsCredentialed(deps: ProjectsCredentialedDeps): ProjectsCredentialedWiring | undefined {
  if (!deps.config.enabled) return undefined;
  if (!deps.protector) throw new Error("projects credentialed: the credential key is required (config validation should have stopped boot)");
  const descriptors = new Map<string, SourceTypeDescriptor>(deps.descriptors ?? []);
  registerProbedDescriptors(descriptors, deps.probes ?? {}, deps.now ?? Date.now);
  return {
    protector: deps.protector,
    credentialOpener: new ProjectSourceCredentialOpener({ store: deps.projectStore, protector: deps.protector }),
    descriptors,
    capabilities: { confluence: descriptors.has("confluence"), slack: descriptors.has("slack"), github: descriptors.has("github") },
  };
}
