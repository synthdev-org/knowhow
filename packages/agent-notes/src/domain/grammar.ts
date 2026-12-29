/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-type-assertion, no-control-regex, no-unused-vars, security-node/non-literal-reg-expr, security/detect-unsafe-regex -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// #lizard forgives global
// R3 field grammars. Violations are typed errors with the field name, never sanitised silently.
import { fail, ok, type NoteError, type NoteFields, type Result } from "./types.js";

export interface NoteCaps {
  /** Body cap in characters (R3; lowered at build to the single-chunk invariant, R20a). */
  bodyMaxChars: number;
  /** Body cap in UTF-8 bytes. */
  bodyMaxBytes: number;
}
export const DEFAULT_NOTE_CAPS: NoteCaps = { bodyMaxChars: 900, bodyMaxBytes: 32 * 1024 };

const KEY_RE = /^[a-z0-9][a-z0-9._/-]{0,199}$/;
const SLUG = "[a-z0-9][a-z0-9._-]{0,99}";
const REPO_RE = new RegExp(`^${SLUG}(?:/${SLUG})?$`);
const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const PATH_RE = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*(?:#[A-Za-z_$][A-Za-z0-9_$.]{0,99})?$/;
const COMMIT_RE = /^[0-9a-f]{7,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Cc, Cf, line and paragraph separators (U+2028/2029 are Zl/Zp).
const TITLE_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// Control characters other than \n \r \t (and NUL, a Cc).
const BODY_FORBIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const MAX_TAGS = 10;
export const MAX_PATHS = 20;
export const MAX_DISPUTES = 5;
const ALLOWED_FIELDS = new Set(["title", "body", "repo", "tags", "paths", "commit", "disputes"]);

const bad = (field: string, message: string) => fail({ kind: "validation", field, message });

export function isValidKey(key: unknown): key is string {
  return typeof key === "string" && KEY_RE.test(key) && !key.includes("..") && !key.includes("//") && !key.endsWith("/");
}

export function validateKey(key: unknown): Result<string> {
  return isValidKey(key) ? ok(key) : bad("key", "key must match ^[a-z0-9][a-z0-9._/-]{0,199}$ with no '..', '//' or trailing '/'");
}

/** Title grammar: 1-200 chars, NFC, single line, no control/format/separator characters. Also used for the author display name (D14). */
export function validateTitle(raw: unknown, field = "title"): Result<string> {
  if (typeof raw !== "string") return bad(field, `${field} must be a string`);
  const value = raw.normalize("NFC");
  if (value.trim() === "" || [...value].length > 200) return bad(field, `${field} must be 1-200 characters`);
  if (TITLE_FORBIDDEN.test(value)) return bad(field, `${field} must be a single line without control characters`);
  return ok(value);
}

function validateBody(raw: unknown, caps: NoteCaps): Result<string> {
  if (typeof raw !== "string") return bad("body", "body must be a string");
  if (raw.trim() === "") return bad("body", "body must not be empty");
  if (LONE_SURROGATE.test(raw)) return bad("body", "body must be valid UTF-8");
  if (BODY_FORBIDDEN.test(raw)) return bad("body", "body contains control characters");
  if ([...raw].length > caps.bodyMaxChars || Buffer.byteLength(raw, "utf8") > caps.bodyMaxBytes) {
    return fail({ kind: "too_large", field: "body", message: `body is over ${caps.bodyMaxChars} characters` });
  }
  return ok(raw);
}

function validateList(raw: unknown, field: string, max: number, item: (v: string) => boolean, what: string): Result<string[]> {
  if (raw === undefined) return ok([]);
  if (!Array.isArray(raw)) return bad(field, `${field} must be an array`);
  if (raw.length > max) return bad(field, `${field} allows at most ${max} entries`);
  for (const v of raw) if (typeof v !== "string" || !item(v)) return bad(field, `${field} entries must be ${what}`);
  return ok([...new Set(raw as string[])]);
}

function validateOptionalString(raw: unknown, field: string, re: RegExp, message: string): Result<string | undefined> {
  if (raw === undefined) return ok(undefined);
  return typeof raw === "string" && re.test(raw) ? ok(raw) : bad(field, message);
}

const pathOk = (p: string): boolean => {
  if (p.length > 300 || !PATH_RE.test(p)) return false;
  return !p.split("#")[0]!.split("/").some((seg) => seg === "." || seg === "..");
};

/** `<authorUuid>/<key>` */
export const isDisputeRef = (ref: string): boolean => {
  const slash = ref.indexOf("/");
  return slash === 36 && UUID_RE.test(ref.slice(0, 36)) && isValidKey(ref.slice(37));
};

function parseDisputes(raw: unknown, authorUuid: string): Result<string[]> {
  // eslint-disable-next-line xss/no-mixed-html -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
  const disputes = validateList(raw, "disputes", MAX_DISPUTES, isDisputeRef, "<authorUuid>/<key> refs");
  if (!disputes.ok) return disputes;
  if (disputes.value.some((d) => d.startsWith(`${authorUuid}/`))) return bad("disputes", "a note cannot dispute your own note; use forget");

  return disputes;
}

function parsePaths(raw: unknown, repo: string | undefined): Result<string[]> {
  const paths = validateList(raw, "paths", MAX_PATHS, pathOk, "relative POSIX paths with an optional #symbol");
  return paths.ok && paths.value.length > 0 && repo === undefined ? bad("paths", "paths requires repo") : paths;
}

type NoteContext = Pick<NoteFields, "tags" | "paths" | "disputes"> & { repo?: string; commit?: string };

function parseNoteContext(obj: Record<string, unknown>, authorUuid: string): Result<NoteContext> {
  const repo = validateOptionalString(obj.repo, "repo", REPO_RE, "repo must be a lowercase slug, optionally org/repo");
  if (!repo.ok) return repo;
  const tags = validateList(obj.tags, "tags", MAX_TAGS, (v) => TAG_RE.test(v), "lowercase tags");
  if (!tags.ok) return tags;
  const paths = parsePaths(obj.paths, repo.value);
  if (!paths.ok) return paths;
  const commit = validateOptionalString(obj.commit, "commit", COMMIT_RE, "commit must be 7-40 lowercase hex characters");
  if (!commit.ok) return commit;
  if (commit.value !== undefined && repo.value === undefined) return bad("commit", "commit requires repo");
  const disputes = parseDisputes(obj.disputes, authorUuid);
  if (!disputes.ok) return disputes;
  return ok({ ...(repo.value !== undefined && { repo: repo.value }), tags: tags.value, paths: paths.value, ...(commit.value !== undefined && { commit: commit.value }), disputes: disputes.value });
}

/**
 * Validates a parsed JSON note body (R2, R3). `authorUuid` is needed only for the own-namespace dispute rule.
 * Does not check dispute existence (needs the catalog) or the secret tripwire / chunk budget (separate steps).
 */
// #lizard forgives
export function parseNoteFields(raw: unknown, authorUuid: string, caps: NoteCaps = DEFAULT_NOTE_CAPS): Result<NoteFields> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("(body)", "request body must be a JSON object");
  const obj = raw as Record<string, unknown>;
  for (const name of Object.keys(obj)) if (!ALLOWED_FIELDS.has(name)) return fail({ kind: "unknown_field", field: name } satisfies NoteError);

  const title = validateTitle(obj.title);
  if (!title.ok) return title;
  const body = validateBody(obj.body, caps);
  if (!body.ok) return body;

  const context = parseNoteContext(obj, authorUuid);
  if (!context.ok) return context;
  return ok({ title: title.value, body: body.value, ...context.value });
}
