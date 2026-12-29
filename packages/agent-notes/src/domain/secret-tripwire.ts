/* eslint-disable security/detect-object-injection -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// R20b: high-confidence secret tripwire on key, title and body. Names the pattern, never echoes the text.
import { detectSecretKinds, PROSE_SAFE_KINDS } from "@knowhow/secret-shapes";

import { fail, ok, type Result } from "./types.js";

// Notes are prose: "bearer tokens expire" or "csrf_token=x" must pass, so only value-shaped kinds (an explicit
// allowlist in secret-shapes) reject. A tripwire, not a guarantee.
const isHighConfidence = (kind: string): boolean => PROSE_SAFE_KINDS.has(kind);

export function firstSecretPattern(text: string): string | null {
  return detectSecretKinds(text).find(isHighConfidence) ?? null;
}

export function checkNoSecrets(fields: { key?: string; title: string; body: string }): Result<null> {
  for (const field of ["key", "title", "body"] as const) {
    const pattern = firstSecretPattern(fields[field] ?? "");
    if (pattern) return fail({ kind: "possible_secret", field, pattern });
  }
  return ok(null);
}
