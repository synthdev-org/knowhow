// `git check-ref-format --branch` semantics, in pure TypeScript, plus the hardening S10 asks for: a branch reaches git
// only if it can never be read as an option. Returns the reason, or undefined when the name is acceptable.

const MAX_BRANCH_LENGTH = 255;
// whitespace, ASCII control chars, DEL, and git's forbidden `~ ^ : ? * [ \`
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[\s\u0000-\u001f\u007f~^:?*[\\]/;

export function branchNameProblem(name: unknown): string | undefined {
  if (typeof name !== "string" || name.length === 0) return "must be a non-empty string";
  if (name.length > MAX_BRANCH_LENGTH) return `must be at most ${MAX_BRANCH_LENGTH} characters`;
  if (name.startsWith("-")) return "must not start with '-'";
  if (name === "@") return "must not be '@'";
  if (FORBIDDEN_CHARS.test(name)) return "contains a forbidden character";
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return "contains a forbidden sequence";
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return "has a forbidden leading or trailing character";
  if (name.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))) return "has a forbidden path component";
  return undefined;
}
