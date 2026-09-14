// Barrel (architecture rule 14 — a module's importable surface is exactly
// its declared exports). This is a non-module leaf (no domain/app/adapters
// split — a contract-free primitive, not a capability with a plausible
// second backing technology), same carve-out as packages/crypto and
// packages/net-guards.
export { TimeoutError, withTimeout } from "./timeout.js";
