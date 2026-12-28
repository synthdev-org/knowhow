// Structured MCP tool errors (spec-mcp-server.md "Error semantics";
// docs/plans/plan-phase-4.md "F. mcp-server — tools, resources, identifiers,
// errors, JSON"). Exactly four codes exist, no more:
//
//   NOT_FOUND           — ref absent OR present-but-hard-filtered (a
//                          confidential document's mere EXISTENCE must not
//                          leak by using a different code).
//   AMBIGUOUS_REFERENCE — a bare-name entity match resolved to >1 candidate.
//   INVALID_ARGUMENT    — bad ref prefix, depth/limit out of range, a
//                          malformed cursor.
//   CAPABILITY_REQUIRED — a member credential lacks `memory_write` (or is not
//                          a member / not the note's owner) on a memory tool
//                          (spec-shared-memory.md Phase 2 decision 2). The
//                          notes use-case codes (possible_secret,
//                          limit_reached, unavailable, inbox_backlog) are NOT
//                          codes: they ride in `details.code` of one of the
//                          codes above.
//
// There is deliberately NO `ACCESS_DENIED` anywhere in this module — that is
// normative, not an oversight (see domain/auth-error.ts for the SEPARATE,
// pre-query authentication axis this does not cover).
//
// `McpToolError` is thrown by app/-layer tool handlers and caught exactly
// once, at the adapters/http/ boundary, where it is turned into the SDK's
// `{ isError: true, content: [...] }` tool-result shape. Any OTHER thrown
// error (e.g. search/'s `SearchUnavailable`/`IndexQueryUnavailable`,
// `TimeoutError`) is NOT one of these three codes and is deliberately left
// to propagate past this module's handlers — genuine backend unavailability
// is a transport-level failure, not a fourth structured tool-error code
// (spec-mcp-server.md's error table is closed at four codes).
export type ToolErrorCode = "NOT_FOUND" | "AMBIGUOUS_REFERENCE" | "INVALID_ARGUMENT" | "CAPABILITY_REQUIRED";

export type CapabilityDeniedReason = "no_capability" | "no_member" | "not_owner" | "not_configured";

export class McpToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "McpToolError";
  }
}

export function notFound(message = "not found"): McpToolError {
  return new McpToolError("NOT_FOUND", message);
}

export function invalidArgument(message: string): McpToolError {
  return new McpToolError("INVALID_ARGUMENT", message);
}

export function capabilityRequired(deniedReason: CapabilityDeniedReason, message: string): McpToolError {
  return new McpToolError("CAPABILITY_REQUIRED", message, { denied_reason: deniedReason });
}

// A notes use-case failure carried as `details.code` under an existing code
// (e.g. possible_secret, limit_reached, unavailable, inbox_backlog).
export function notesFailure(
  code: "INVALID_ARGUMENT" | "NOT_FOUND",
  noteCode: string,
  message: string,
  extra: Record<string, unknown> = {},
): McpToolError {
  return new McpToolError(code, message, { code: noteCode, ...extra });
}

export function ambiguousReference(
  message: string,
  candidates: Array<{ ref: string; type: string }>,
): McpToolError {
  return new McpToolError("AMBIGUOUS_REFERENCE", message, { candidates });
}

// docs/plans/plan-axi-mcp-adaptation.md Phase 3 Step 3 (spec-axi.md
// Reliability NFR: "degrades to an explicit INVALID_ARGUMENT/structured
// error ... if encoding fails for any reason", which itself names
// `INVALID_ARGUMENT` as the sanctioned choice). A FLAGGED, deliberate reuse
// of the existing `INVALID_ARGUMENT` code for a not-quite-literal "invalid
// argument" case — the caller's `response_format: "toon"` value was itself
// perfectly valid; encoding the ALREADY-VALID output failed (a thrown
// `ToonInputTooLargeError`, a raw `@toon-format/toon` encoder error, or the
// `toonEncodingEnabled: false` kill-switch short-circuit) — chosen
// specifically to avoid a spec-mcp-server.md "Error semantics" table
// amendment beyond what that table already lists (this module's error-code
// set is closed at exactly three values — see this file's own header
// comment — and this plan does not propose a fourth).
//
// `cause` is typed `unknown` (not `Error`) because `encodeToon`
// (adapters/toon-encoding.ts) can itself throw a non-Error value in
// principle (e.g. if `@toon-format/toon`'s own `encode` ever does — not
// assumed, just not ruled out), and this helper must not itself throw while
// trying to build a message FROM a thrown value. `cause instanceof Error`
// narrows to `.message`; anything else is stringified directly rather than
// assuming a `.message` property exists.
export function encodingFailed(cause: unknown): McpToolError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return invalidArgument(`response encoding failed: ${detail}`);
}

// NOT one of the three tool-error codes above — this is a RESOURCE-level
// (not tool-level) signal, thrown by `knowhow://documents`/`knowhow://stats`
// (spec-mcp-server.md "Resources" phasing note; docs/plans/plan-phase-4.md
// item 5: "Do not wire a handler for these two that returns anything but an
// explicit 'not yet implemented until Phase 6' — never a fake empty-success
// response that looks like it works"). Their sole data path is the
// `Inventory` port / `IndexQuery`'s `list*` inventory arm, deferred to
// Phase 6 (seam M) — `mcp-server/` holds no `Query` method that could serve
// either even degraded, unlike `knowhow://graph/{ref}` (which routes through
// the already-existing `GetRelated`).
export class NotImplementedUntilPhase6Error extends Error {
  constructor(resourceUri: string) {
    super(
      `${resourceUri}: not implemented until Phase 6 (its data path is search/'s Inventory port over indexing/'s IndexQuery list* inventory arm, which does not exist yet)`,
    );
    this.name = "NotImplementedUntilPhase6Error";
  }
}
