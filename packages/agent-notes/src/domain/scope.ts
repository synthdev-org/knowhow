/* eslint-disable security/detect-unsafe-regex -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Source, reserved container ref and the scopes allow-list (spec-agent-notes.md D2, D3, R12).
// The allow-list is exported for the composition root to hand to the runtime; the runtime never imports this module.

export const AGENT_NOTES_SOURCE = "agent-notes";
/** Reserved container ref (D2): webhook container creation rejects it; `main.ts` dispatches defaults on it. */
export const AGENT_NOTES_CONTAINER_REF = "agent-notes";

// D3: one anchored pattern for a single-entry array. JS `$` (no `m` flag) matches only at end of input.
const NOTE_SCOPE_RE = /^note:(?:[a-z0-9][a-z0-9._-]{0,99}(?:\/[a-z0-9][a-z0-9._-]{0,99})?|_)$/;

/** True only for exactly one `note:<slug>` / `note:_` entry; never `global`, `project:`, `group:` or several entries. */
export const agentNotesScopesAllowed = (scopes: readonly string[]): boolean =>
  scopes.length === 1 && typeof scopes[0] === "string" && NOTE_SCOPE_RE.test(scopes[0]);

/** The scope tag the module computes from a validated repo (R12). */
export const noteScopesFor = (repo: string | undefined): string[] => [`note:${repo ?? "_"}`];

/** Context defaults for the reserved container (D2, R12): never `global`/`project:`, never payload-derived. A fresh object per call. */
export const agentNotesContextDefaults = (): { scopes: string[]; trustTier: 3; sensitivity: "internal" } => ({
  scopes: ["note:_"],
  trustTier: 3,
  sensitivity: "internal",
});
