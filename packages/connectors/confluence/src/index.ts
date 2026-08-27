// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). The composition root's one registration line
// (`registry.set('confluence', new ConfluenceConnector(instances))`, wired
// in a later stage) is this module's only external consumer.
export { ConfluenceConnector, type ConfluenceInstanceConfig } from "./adapters/confluence-connector.js";

