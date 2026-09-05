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
