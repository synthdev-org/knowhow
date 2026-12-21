// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). The composition root's one registration line
// (`registry.set('confluence', new ConfluenceConnector(instances))`, wired
// in a later stage) is this module's only external consumer.
export { ConfluenceConnector, staticConfluenceInstanceResolver, type ConfluenceInstanceConfig } from "./adapters/confluence-connector.js";
export type { ConfluenceInstanceResolver, ResolvedConfluenceContainer } from "./domain/instance-resolver.js";
export type { ConfluenceContainerConfig } from "./domain/cursor.js";
export { probeConfluenceContainer, type ConfluenceProbeOutcome } from "./adapters/confluence-probe.js";

