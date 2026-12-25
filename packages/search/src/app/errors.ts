/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// app/-owned error types for the Search/GetRef/GetRelated use cases
// (docs/plans/plan-phase-4.md "F. mcp-server — tools, resources, identifiers,
// errors, JSON": "INVALID_ARGUMENT (bad ref prefix, depth/limit out of range,
// malformed cursor)"). `search/domain`'s `cursor.ts` already establishes the
// pattern this follows: a malformed/unrecognized input is a typed, named,
// thrown error — never a crash, never a silently-guessed fallback.
//
// JUDGMENT CALL (see this stage's final report): `spec-search.md`'s `Query`
// port signatures (`GetRef(ref: string, ...)`, `GetRelated(entityRef: string,
// ...)`) carry the ref as a raw prefixed string, with no `INVALID_ARGUMENT`
// case in either method's return union — so an unrecognized/malformed ref
// prefix must be a *thrown* error for `mcp-server/` (a later stage) to catch
// and map to its `INVALID_ARGUMENT` error code, mirroring how
// `InvalidCursorError` is thrown (never returned) for the same reason.
export class InvalidRefError extends Error {
  constructor(
    readonly ref: string,
    reason: string,
  ) {
    super(`invalid ref ${JSON.stringify(ref)}: ${reason}`);
    this.name = "InvalidRefError";
  }
}

/**
 * plan-rag-gaps-2026-12.md Phase 2 (INV-S11): a `scope_mode: "strict"` request that cannot be honoured (switch off, empty or
 * oversized scope set). Thrown, never returned as an unscoped result; mcp-server maps it to INVALID_ARGUMENT.
 */
export class StrictScopeError extends Error {
  constructor(
    readonly reason: "flag_off" | "empty" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "StrictScopeError";
  }
}
