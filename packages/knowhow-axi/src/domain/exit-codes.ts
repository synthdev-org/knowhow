// The exit-code contract from docs/specs/spec-knowhow-axi.md R6.1/R6.2 — "this
// table is itself the pass/fail contract a test asserts against." Every
// `mcp-server/` `error_code` maps to its own distinct, fixed exit code, and
// codes 10-12 (transport/auth/license) are numerically and semantically
// distinct from codes 1-3 (tool-level errors) per R6.2.
//
// Extended with two entries not in the PRD's own table (docs/plans/
// plan-deliver-axi-cli.md Phase 1 step 10): `70` ("unexpected internal
// error" — the top-level safety net `cli.ts` installs) and `71`
// ("malformed/unexpected response from mcp-server/" — a successful HTTP
// response whose body doesn't have the shape a tool response should have).
// Kept distinct from each other so a caller can triage "the server sent
// something unexpected" (71) separately from "our own code has a bug" (70),
// rather than collapsing both into one code. Both continue the
// `sysexits.h`-style numbering `64`/`EX_USAGE` already establishes.
//
// The three tool-level kinds below reuse the exact literal strings
// `packages/mcp-server/src/domain/errors.ts`'s own `ToolErrorCode` union
// uses (`NOT_FOUND` | `AMBIGUOUS_REFERENCE` | `INVALID_ARGUMENT`) — so a
// later phase's error-code mapping can pass an `mcp-server/` `error_code`
// straight into `exitCodeFor` with no separate translation table to drift
// out of sync.

export type ExitCodeKind =
  | "SUCCESS"
  | "NOT_FOUND"
  | "AMBIGUOUS_REFERENCE"
  | "INVALID_ARGUMENT"
  | "TRANSPORT_FAILURE"
  | "AUTH_FAILURE"
  | "LICENSE_INVALID"
  | "USAGE_ERROR"
  | "INTERNAL_ERROR"
  | "UNEXPECTED_RESPONSE_SHAPE";

export const EXIT_CODES: Readonly<Record<ExitCodeKind, number>> = Object.freeze({
  SUCCESS: 0,
  NOT_FOUND: 1,
  AMBIGUOUS_REFERENCE: 2,
  INVALID_ARGUMENT: 3,
  TRANSPORT_FAILURE: 10,
  AUTH_FAILURE: 11,
  LICENSE_INVALID: 12,
  USAGE_ERROR: 64,
  INTERNAL_ERROR: 70,
  UNEXPECTED_RESPONSE_SHAPE: 71,
});

/** Pure lookup against `EXIT_CODES` above — the one place a `kind` becomes a process exit code. */
export function exitCodeFor(kind: ExitCodeKind): number {
  return EXIT_CODES[kind];
}

// docs/plans/plan-deliver-axi-cli.md Phase 3 — the tool-level subset of
// `ExitCodeKind` a `packages/mcp-server/src/domain/errors.ts` `ToolErrorCode`
// maps onto 1:1 (same three literal strings, see this file's own header
// comment). `Extract<>`, not a hand-typed second union, so the two can never
// drift apart.
export type ToolErrorKind = Extract<ExitCodeKind, "NOT_FOUND" | "AMBIGUOUS_REFERENCE" | "INVALID_ARGUMENT">;

/** `mcp-server/`'s own `error_code` (R6.1) straight to its exit code — `NOT_FOUND` -> 1, `AMBIGUOUS_REFERENCE` -> 2, `INVALID_ARGUMENT` -> 3. Distinct from the transport-layer codes (10/11/12/64/70/71) `exitCodeFor` above also serves. */
export function mapToolError(errorCode: ToolErrorKind): number {
  return exitCodeFor(errorCode);
}
