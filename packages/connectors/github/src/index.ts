// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). The composition root's one registration line
// (`registry.set('github', new GitHubConnector(instances))`, wired in a
// later stage) is this module's only external consumer.
export { GitHubConnector, type GitHubInstanceConfig } from "./adapters/github-connector.js";
