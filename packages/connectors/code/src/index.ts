// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). The composition root's one registration line
// (`registry.set('code', new CodeConnector(instances))`, wired in a later
// stage) is this module's only external consumer.
export { CodeConnector, type CodeContainerConfig, type CodeInstanceConfig } from "./adapters/code-connector.js";
