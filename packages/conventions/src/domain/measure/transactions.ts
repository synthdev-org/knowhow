// Entry 33: transaction boundaries (plan-conventions-pattern-catalog.md). Deterministic text scan; no parser, no model.
// Decisions marked agent-assessed 2026-12-19; owner may overrule. Kill switch: `tx:*` in CONVENTIONS_DISABLED_ITEMS.
// LIMIT (entry 33, rule 9): this measures where boundaries sit and whether they stay inside the data-owning package. It cannot show
// that no cross-module call happens inside the transaction callback, so no sentence says so; `tx:boundary-files-importing-no-other-package`
// is only a necessary-condition proxy (the file imports no other workspace package) and its wording says exactly that. ORM-managed transactions without the
// markers below are invisible.
//  - SQL markers (BEGIN [TRANSACTION|WORK], START TRANSACTION, COMMIT, ROLLBACK, SAVEPOINT x) count only as a whole statement: in a
//    `.sql` file a statement at a line start ending in `;` (a bare plpgsql `BEGIN` has no `;`), in source only a string literal that IS the statement.
//  - API markers are matched on comment-free source lines; Go `.Begin(` only in `.go`, `transaction.atomic` only in `.py`.
//    shortcut: a marker inside a string literal on a code line still matches (API call text), upgrade if it shows up as noise.
//  - M = packages (or boundary files) with a non-test source or .sql file. Parse-failed files still count: the scan is text-only.
import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { isTestPath } from "../layering.js";
import { isSensitivePath } from "../sensitive-names.js";
import type { ClaimTemplate, MeasureModule } from "./module.js";
import { getOrSet, byString, creatorsOf, discoverable, item, sqlTexts } from "./shared.js";

const STATEMENT = "(?:BEGIN(?:\\s+(?:TRANSACTION|WORK))?|START\\s+TRANSACTION|COMMIT|ROLLBACK|SAVEPOINT\\s+\\w+)";
const SQL_FILE_MARKER = new RegExp(`^[ \\t]*${STATEMENT}[ \\t]*;`, "im");
const WHOLE_LITERAL = new RegExp(`^${STATEMENT}\\s*;?$`); // upper case only: a lower-case literal "commit" is a git/CLI word, not SQL
const API_MARKERS: readonly RegExp[] = [/\.(?:beginTransaction|transaction|\$transaction|startTransaction)\(/, /\b(?:withTransaction|runInTransaction)\(/, /@Transactional\b/];
const GO_MARKER = /\.(?:Begin|BeginTx)\(/;
const PY_MARKER = /\btransaction\.atomic\b/;
const TABLE_REF = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:ONLY\s+|IF\s+(?:NOT\s+)?EXISTS\s+)?(?:"?\w+"?\.)?"?([A-Za-z_]\w*)"?/gi;

const eligible = (f: RepoFile): boolean =>
  !isTestPath(f.path) && !isSensitivePath(f.path) && f.content !== undefined && f.content.length <= MAX_STRING_CHARS;

function hasMarker(f: RepoFile, lines: readonly string[]): boolean {
  if (f.path.endsWith(".sql")) return SQL_FILE_MARKER.test((f.content ?? "").replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((l) => !/^\s*--/.test(l)).join("\n"));
  if (sqlTexts(f).some((t) => WHOLE_LITERAL.test(t.slice(1, -1).trim()))) return true;
  const go = f.path.endsWith(".go");
  const py = f.path.endsWith(".py");
  return lines.some((l) => API_MARKERS.some((re) => re.test(l)) || (go && GO_MARKER.test(l)) || (py && PY_MARKER.test(l)));
}

function roleItems(ctx: Parameters<MeasureModule["measure"]>[0], boundary: readonly RepoFile[]): MeasuredItem[] {
  const out: MeasuredItem[] = [];
  const byRole = new Map<string, string[]>();
  for (const f of boundary) {
    const role = ctx.view.roleOf(f.path);
    if (role !== null) getOrSet(byRole, role, () => []).push(f.path);
  }
  for (const role of [...byRole.keys()].sort(byString)) {
    const n = (byRole.get(role)?.length ?? 0);
    const it = item(`tx:boundary-files-in-role:${role}`, `transaction boundary files in a '${role}' directory`, n, boundary.length, byRole.get(role));
    // FLAG-4: a slice of at most half is an enumeration of examples that names already show; only a majority concentration says more.
    out.push(n * 2 <= boundary.length ? discoverable(it) : it);
  }
  return out;
}

function ownTableItems(ctx: Parameters<MeasureModule["measure"]>[0], boundary: readonly RepoFile[]): MeasuredItem[] {
  const out: MeasuredItem[] = [];
  const creators = creatorsOf(ctx.view.files, ctx.units);
  const naming: { path: string; own: boolean }[] = [];
  for (const f of boundary) {
    const pkg = ctx.view.unitOf(f.path);
    if (pkg === null) continue;
    const tables = new Set<string>();
    for (const text of sqlTexts(f)) for (const m of text.matchAll(TABLE_REF)) if (creators.has(m[1].toLowerCase())) tables.add(m[1].toLowerCase());
    if (tables.size > 0) naming.push({ path: f.path, own: [...tables].every((t) => creators.get(t)?.has(pkg) === true) });
  }
  if (naming.length > 0) {
    const own = naming.filter((n) => n.own).length;
    out.push(item("tx:boundary-files-touching-only-own-tables", "transaction boundary files naming a repo-created table that reference only tables created by their own package", own, naming.length, naming.filter((n) => !n.own).map((n) => n.path)));
  }
  return out;
}

function measure(ctx: Parameters<MeasureModule["measure"]>[0]): MeasuredItem[] {
  const candidates = ctx.view.files.filter((f) => eligible(f) && (f.path.endsWith(".sql") || ctx.view.sources.includes(f)));
  const boundary = candidates.filter((f) => hasMarker(f, ctx.view.linesOf(f)));
  if (boundary.length === 0) return [];
  const out: MeasuredItem[] = [];

  const owned = new Set<string>();
  for (const f of candidates) {
    const pkg = ctx.view.unitOf(f.path);
    if (pkg !== null) owned.add(pkg);
  }
  const withBoundary = new Set(boundary.flatMap((f) => ctx.view.unitOf(f.path) ?? []));
  if (withBoundary.size > 0) out.push(item("tx:packages-with-transaction-boundaries", "packages with non-test source files that contain a database transaction boundary", withBoundary.size, owned.size, withBoundary));

  out.push(...roleItems(ctx, boundary));

  // C9: the closest honest proxy for "no cross-module call inside a transaction" (necessary condition only, never callee behaviour).
  // Parsed files only: `workspaceImports` knows nothing of a file without an import list (go, py, sql), which must not count as "imports none".
  const crossing = new Set(ctx.workspaceImports.map((i) => i.fromPath));
  const inPackage = boundary.filter((f) => ctx.view.unitOf(f.path) !== null && f.analysis !== undefined);
  if (inPackage.length > 0) out.push(item("tx:boundary-files-importing-no-other-package", "transaction boundary files in a package that import no other workspace package", inPackage.filter((f) => !crossing.has(f.path)).length, inPackage.length, inPackage.filter((f) => crossing.has(f.path)).map((f) => f.path)));

  out.push(...ownTableItems(ctx, boundary));
  return out;
}

const subject = "files containing a database transaction boundary";
const templates: readonly ClaimTemplate[] = [
  { match: "tx:packages-with-transaction-boundaries", kind: "tx-packages", title: "Transaction boundaries", subject: "packages with non-test source files", rest: "contain a database transaction boundary (BEGIN or COMMIT text, or a transaction API call)", exampleKind: "satisfying", nonDiscoverable: true, packageScoped: true },
  { match: /^tx:boundary-files-in-role:(.+)$/, kind: "tx-role", title: "Transaction boundaries", subject, rest: (r) => `are located in a '${r}' directory`, exampleKind: "satisfying", nonDiscoverable: true },
  { match: "tx:boundary-files-importing-no-other-package", kind: "tx-no-cross-package-import", title: "Transaction boundaries", subject: `${subject} inside a package`, rest: "import no other workspace package (so the boundary does not span modules)", exampleKind: "exceptions", nonDiscoverable: true },
  { match: "tx:boundary-files-touching-only-own-tables", kind: "tx-own-tables", title: "Transaction boundaries", subject: `${subject} and naming a repo-created SQL table`, rest: "reference only tables created by their own package", exampleKind: "exceptions", nonDiscoverable: true },
];

export const transactionsModule: MeasureModule = {
  id: "transactions",
  family: "tx",
  languages: ["typescript", "javascript", "go", "python", "java", "kotlin", "php", "sql"],
  status: "experimental",
  maxItems: 30,
  measure,
  templates,
};
