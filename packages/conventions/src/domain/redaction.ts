// Content redaction (PRD R30, plan decision 3). Applied to ANY content-derived evidence string
// (CI commands, Dockerfile lines, later excerpts and LLM output) before it is published, logged or sent.
//
// Two layers:
//  1. Known secret shapes - `@knowhow/secret-shapes`' `KNOWN_SECRET_PATTERNS` (originally copied from connectors/runtime's
//     `sanitize-last-error.ts`; `apps/server`'s parity test keeps that copy aligned).
//  2. An entropy scan for what no named shape anticipates, with named false-positive exemptions.
//
// Safety: every pattern is bounded-quantifier or linear (no nested/ambiguous repetition), and every
// string is length-capped first (`caps.ts`), so a hostile long line cannot stall the main loop.
import { KNOWN_SECRET_PATTERNS, REDACTED, type SecretPattern } from "@knowhow/secret-shapes";
import { MAX_LINE_CHARS, MAX_STRING_CHARS, type SkippedTooLarge } from "./caps.js";

// The pattern list lives in the shared `@knowhow/secret-shapes` leaf; re-exported so the barrel and parity tests are unchanged.
export { REDACTED, KNOWN_SECRET_PATTERNS, type SecretPattern };

const ENTROPY_CANDIDATE = /[A-Za-z0-9+/=_-]{24,200}/g;
export const ENTROPY_MIN_BITS = 4.2;

function shannonBitsPerChar(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  return bits;
}

/** Named false positives: high-entropy but not secret. Each is covered by a test case. */
export function isEntropyFalsePositive(token: string, before: string): boolean {
  if (/^[0-9a-f]+$/i.test(token)) return true; // git sha / md5 / sha256 hex digest
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return true; // uuid
  if (/^sha(1|256|384|512)-/i.test(token) || /data:[^,]{0,100};base64,$/i.test(before)) return true; // lockfile integrity / data URI
  // Needs lower + upper + digit: a plain identifier, path or SCREAMING_CASE constant has no digit-mixed randomness.
  return !(/[a-z]/.test(token) && /[A-Z]/.test(token) && /\d/.test(token));
}

export interface RedactionCounts {
  [kind: string]: number;
}

export type RedactionResult =
  | { status: "ok"; text: string; redactions: RedactionCounts }
  | (SkippedTooLarge & { status: "skipped_too_large" });

/** Redacts one string. `subject` names it in a `skipped_too_large` outcome (a path, never content). */
export function redact(text: string, subject: string): RedactionResult {
  if (text.length > MAX_STRING_CHARS) return { status: "skipped_too_large", outcome: "skipped_too_large", subject, reason: "string" };
  if (text.split("\n").some((line) => line.length > MAX_LINE_CHARS)) {
    return { status: "skipped_too_large", outcome: "skipped_too_large", subject, reason: "line" };
  }
  const redactions: RedactionCounts = {};
  const bump = (kind: string): void => {
    redactions[kind] = (redactions[kind] ?? 0) + 1;
  };

  let out = text;
  for (const { kind, re, replacement } of KNOWN_SECRET_PATTERNS) {
    out = out.replace(re, (...args: unknown[]) => {
      bump(kind);
      // Expand `$1` ourselves: the replacer form disables the template syntax.
      const groups = args.slice(1, -2) as string[];
      return replacement.replace(/\$(\d)/g, (_m, i: string) => groups[Number(i) - 1] ?? "");
    });
  }
  out = out.replace(ENTROPY_CANDIDATE, (token, offset: number, whole: string) => {
    if (token === REDACTED) return token;
    if (shannonBitsPerChar(token) < ENTROPY_MIN_BITS) return token;
    if (isEntropyFalsePositive(token, whole.slice(Math.max(0, offset - 12), offset))) return token;
    bump("high-entropy");
    return REDACTED;
  });
  return { status: "ok", text: out, redactions };
}

export function mergeRedactionCounts(into: RedactionCounts, from: RedactionCounts): void {
  for (const [kind, n] of Object.entries(from)) into[kind] = (into[kind] ?? 0) + n;
}
