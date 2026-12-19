// Content redaction (PRD R30, plan decision 3). Applied to ANY content-derived evidence string
// (CI commands, Dockerfile lines, later excerpts and LLM output) before it is published, logged or sent.
//
// Two layers:
//  1. Known secret shapes - the list in connectors/runtime's `sanitize-last-error.ts`, COPIED here
//     because that module is not an allowed edge. `apps/server`'s parity test keeps the two aligned.
//  2. An entropy scan for what no named shape anticipates, with named false-positive exemptions.
//
// Safety: every pattern is bounded-quantifier or linear (no nested/ambiguous repetition), and every
// string is length-capped first (`caps.ts`), so a hostile long line cannot stall the main loop.
import { MAX_LINE_CHARS, MAX_STRING_CHARS, type SkippedTooLarge } from "./caps.js";

export const REDACTED = "[REDACTED]";

export interface SecretPattern {
  /** Stable label for counters and logs; never the matched value. */
  kind: string;
  re: RegExp;
  /** Replacement; `$1` keeps a safe prefix such as `Authorization: `. */
  replacement: string;
}

// Order matters: the Authorization header runs before the standalone Bearer rule, as in the original.
export const KNOWN_SECRET_PATTERNS: readonly SecretPattern[] = [
  { kind: "slack-webhook", re: /(hooks\.slack\.com\/services\/)[a-z0-9/]{1,200}/gi, replacement: `$1${REDACTED}` },
  { kind: "url-userinfo", re: /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s:@]{1,200}:[^/\s:@]{1,200}@/gi, replacement: `$1${REDACTED}@` },
  { kind: "github-pat", re: /\bghp_[A-Za-z0-9]{10,200}\b/g, replacement: REDACTED },
  { kind: "github-fine-grained-pat", re: /\bgithub_pat_[A-Za-z0-9_]{10,200}\b/g, replacement: REDACTED },
  { kind: "slack-token", re: /\bxox[bp]-[a-z0-9-]{1,200}/gi, replacement: REDACTED },
  { kind: "authorization-header", re: /\b(Authorization)[ \t]{0,20}:[ \t]{0,20}\S{1,500}(?:[ \t]{1,20}\S{1,500})?/gi, replacement: `$1: ${REDACTED}` },
  { kind: "bearer", re: /\bBearer[ \t]{1,20}\S{1,500}/gi, replacement: `Bearer ${REDACTED}` },
  { kind: "token-param", re: /\b(\w{0,40}(?:token|apikey)=)[^&\s]{1,500}/gi, replacement: `$1${REDACTED}` },
];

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
