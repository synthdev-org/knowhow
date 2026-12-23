/* eslint-disable security/detect-object-injection -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// R20b: high-confidence secret tripwire on key, title and body. Names the pattern, never echoes the text.
import { detectSecretKinds } from "@knowhow/secret-shapes";

import { fail, ok, type Result } from "./types.js";

const AGENT_KEY_RE = /\bknk_[A-Za-z0-9_-]{8,}/;

// The generic keyword shapes ("password = x") are too noisy for a hard reject of free text; the rest are
// token-shaped. A tripwire, not a guarantee.
const isHighConfidence = (kind: string): boolean => !kind.startsWith("keyword-");

export function firstSecretPattern(text: string): string | null {
  if (AGENT_KEY_RE.test(text)) return "agent-note-key";
  return detectSecretKinds(text).find(isHighConfidence) ?? null;
}

export function checkNoSecrets(fields: { key?: string; title: string; body: string }): Result<null> {
  for (const field of ["key", "title", "body"] as const) {
    const pattern = firstSecretPattern(fields[field] ?? "");
    if (pattern) return fail({ kind: "possible_secret", field, pattern });
  }
  return ok(null);
}
