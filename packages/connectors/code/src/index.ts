// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). The composition root's one registration line
// (`registry.set('code', new CodeConnector(instances))`, wired in a later
// stage) is this module's only external consumer.
export { CodeConnector, type CodeContainerConfig, type CodeInstanceConfig } from "./adapters/code-connector.js";
// `isValidGlobPattern` is exported so `apps/server/src/config/connectors.config.ts`
// (this module's only cross-package consumer for config validation) can
// eagerly validate a container's `include`/`exclude` glob patterns at
// startup without itself taking a direct dependency on `picomatch` — the
// dependency stays encapsulated in this module (architecture rule 14).
export { isValidGlobPattern } from "./domain/path-filter.js";
export type { CodeContainerResolver } from "./domain/container-resolver.js";
export { StaticCodeContainerResolver } from "./adapters/static-container-resolver.js";
// Repo discovery for projects/'s wizard (structurally satisfies projects/'s `GitRepoDiscovery` port; plain DTOs only).
export {
  CodeGitRepoDiscovery,
  DEFAULT_DISCOVERY_LIMITS,
  type CodeGitRepoDiscoveryDeps,
  type DiscoveredRepo,
  type DiscoveryFs,
  type DiscoveryLimits,
  type RepoInspection,
} from "./adapters/git-repo-discovery.js";
// RepoMirror for GitHub-backed project sources (plan-project-onboarding.md Phase 7C).
export {
  MirrorAuthRefusedError,
  MirrorError,
  githubRepoUrl,
  type MirrorCredentials,
  type MirrorFailureReason,
  type MirrorMetrics,
  type MirrorRequest,
  type MirrorResult,
  type RepoMirror,
} from "./domain/repo-mirror.js";
export { DEFAULT_MIRROR_LIMITS, GitRepoMirror, type GitRepoMirrorDeps, type GitRepoMirrorLimits, type RunGit } from "./adapters/git-repo-mirror.js";
// The code connector's own file filters, read-only, so an offline evaluation sees exactly the files the connector would index (conventions Phase 7 tool).
export { matchesDefaultExclude, matchesSecretExclude } from "./domain/default-exclude.js";
export { dataFileSkipReason } from "./domain/data-file-filter.js";
export { inferLanguage } from "./domain/map-file.js";
