// Credential-default scope tags (plan-rag-gaps-2026-12.md Phase 7, INV-S9). Same limits as
// projects/'s per-source scopes (20 entries, 100 characters) and the strict-mode wire check.

export const MAX_DEFAULT_SCOPES = 20;
export const MAX_DEFAULT_SCOPE_LENGTH = 100;

export class InvalidDefaultScopesError extends Error {
  constructor(reason: string) {
    super(`defaultScopes ${reason}`);
    this.name = "InvalidDefaultScopesError";
  }
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f]/;

/** Trims and validates; throws `InvalidDefaultScopesError`. An empty list is rejected (an empty default is "no default": omit it). */
export function normalizeDefaultScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > MAX_DEFAULT_SCOPES) {
    throw new InvalidDefaultScopesError(`must have 1-${MAX_DEFAULT_SCOPES} entries`);
  }
  return scopes.map((tag) => {
    if (typeof tag !== "string") throw new InvalidDefaultScopesError("entries must be strings");
    const trimmed = tag.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_DEFAULT_SCOPE_LENGTH || CONTROL_CHARACTER_RE.test(trimmed)) {
      throw new InvalidDefaultScopesError(`entries must be 1-${MAX_DEFAULT_SCOPE_LENGTH} characters without control characters`);
    }
    return trimmed;
  });
}
