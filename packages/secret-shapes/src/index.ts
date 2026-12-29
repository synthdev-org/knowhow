/* eslint-disable security-node/non-literal-reg-expr, security/detect-non-literal-regexp, security/detect-unsafe-regex -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// Shared, NAMED secret-shape list (non-module leaf, like crypto/: no domain/app/adapters split).
// Merges what `conventions` kept in two places: `SHAPES` (the rule-quote tripwire) and `KNOWN_SECRET_PATTERNS`
// (the redaction list, which also carries Authorization/Bearer and URL-userinfo). `agent-notes` cannot import
// `conventions`, so both consume this. Debt: connectors/runtime `sanitize-last-error.ts` is a third copy, left alone.
// Every pattern is linear (bounded quantifiers, no nesting). Results name a kind and NEVER echo the matched text.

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

const KEYWORD = String.raw`(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|auth)`;

export interface SecretShape {
  kind: string;
  re: RegExp;
}

/** The tripwire shapes (formerly conventions' `SHAPES`): a hit means "this text carries a secret". */
export const SECRET_SHAPES: readonly SecretShape[] = [
  { kind: "aws-access-key-id", re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA|AIPA)[A-Z0-9]{16}\b/ },
  { kind: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{16,255}/ },
  { kind: "github-fine-grained-token", re: /\bgithub_pat_[A-Za-z0-9_]{16,255}/ },
  { kind: "gitlab-pat", re: /\bglpat-[A-Za-z0-9_-]{12,100}/ },
  { kind: "npm-token", re: /\bnpm_[A-Za-z0-9]{20,100}/ },
  { kind: "slack-api-token", re: /\bxox[abprs]-[A-Za-z0-9-]{8,200}/i },
  { kind: "google-api-key", re: /\bAIza[A-Za-z0-9_-]{30,60}/ },
  { kind: "vendor-prefixed-key", re: /\b(?:sk|pk|rk)[_-](?:live|test|proj|ant)[A-Za-z0-9_-]{8,200}/ },
  { kind: "sk-key", re: /\bsk-[A-Za-z0-9_-]{20,200}/ },
  { kind: "agent-note-key", re: /\bknk_[A-Za-z0-9_-]{8,}/ },
  { kind: "private-key-block", re: /-----BEGIN [A-Z ]{0,30}PRIVATE KEY/ },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,500}\.[A-Za-z0-9_-]{8,500}\./ },
  { kind: "keyword-assignment", re: new RegExp(String.raw`\b${KEYWORD}[ \t]{0,3}=[ \t]{0,3}["']?[^\s"']{4,}`, "i") },
  // eslint-disable-next-line security-node/non-literal-reg-expr -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  { kind: "keyword-json", re: new RegExp(String.raw`\b${KEYWORD}["']?[ \t]{0,3}:[ \t]{0,3}["'][^\s"']{4,}`, "i") },
  // eslint-disable-next-line security/detect-non-literal-regexp -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  { kind: "keyword-cli-flag", re: new RegExp(String.raw`--[a-z-]{0,20}${KEYWORD}[ =]["']?[^\s"'-][^\s"']{3,}`, "i") },
];

// Non-global copies: `.test` on a /g regex is stateful.
const stateless = (re: RegExp): RegExp => new RegExp(re.source, re.flags.replace("g", ""));
const DETECT_LIST: readonly SecretShape[] = [
  ...SECRET_SHAPES,
  ...KNOWN_SECRET_PATTERNS.map(({ kind, re }) => ({ kind, re: stateless(re) })),
];

const MAX_DETECT_CHARS = 20_000;

/** Pre-existing tripwire semantics: true when any `SECRET_SHAPES` entry matches (over-long text is not scanned). */
export const secretShaped = (text: string): boolean =>
  text.length <= MAX_DETECT_CHARS && SECRET_SHAPES.some(({ re }) => re.test(text));

/**
 * Names every secret kind found in `text` (shapes plus Authorization/Bearer/URL-userinfo/token-param), deduped, in list order.
 * Never returns or logs matched text. Text over 20 000 chars is not scanned, matching `secretShaped`.
 */
export function detectSecretKinds(text: string): string[] {
  if (text.length > MAX_DETECT_CHARS) return [];
  const kinds = new Set<string>();
  for (const { kind, re } of DETECT_LIST) if (re.test(text)) kinds.add(kind);
  return [...kinds];
}

// Kinds whose match is a credential-shaped VALUE, not just a word: safe for hard-rejecting free prose (agent notes).
// Excludes `authorization-header`, `bearer`, `token-param` (they fire on "bearer tokens expire", "csrf_token=x") and the bare `keyword-assignment`/`keyword-cli-flag`.
export const PROSE_SAFE_KINDS: ReadonlySet<string> = new Set([
  ...SECRET_SHAPES.map((s) => s.kind).filter((k) => !k.startsWith("keyword-")),
  "keyword-json", // quoted value only (`"secret":"x"`): structured data, not prose
  "slack-webhook", "url-userinfo", "github-pat", "github-fine-grained-pat", "slack-token",
]);
