// Entry 30 `test-layout` (plan-conventions-pattern-catalog.md, Phase 2 Wave A): which test frameworks the test files import, how test files
// are named or placed by kind, and how many source files have a test file of the same name beside them. Deterministic; names for kind and
// colocation, import specifiers for the framework. agent-assessed 2026-12-19; owner may overrule.
//
// Test file = source extension, `isTestPath`, and either a test NAME (`.test.`/`.spec.`, `_test.go`, `test_*.py`, `*Test(s).java|kt|php`) or inside
// `__tests__/`; `fixtures`, `__mocks__`, `__snapshots__`, `testing` directories and test-support names (`test-support`, `fake-*`) are not tests, so
// helpers under `test/` are not counted. Kinds partition the test files by precedence e2e > integration > contract > property > unit.
// Limits: a Jest/Mocha file that uses globals without importing them is not counted for that framework (undercount); tests in a top-level
// `tests/` directory are never "beside" their source; `layerOf` roles are not used here.
import { MAX_STRING_CHARS } from "../caps.js";
import type { MeasuredItem, RepoFile } from "../dtos.js";
import { isTestPath } from "../layering.js";
import { matchesFramework, TEST_FRAMEWORKS, type TestFamily, type TestFramework } from "./catalogues/test-frameworks.js";
import { manifestsPredict } from "./library-use.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { byString, discoverable, isTestSupportPath, item, SOURCE_EXT } from "./shared.js";

const TEST_NAME = /\.(test|spec)\.[mc]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]*\.py$|_test\.py$|Tests?\.(java|kt|php)$|(^|\/)__tests__\//;
const NOT_A_TEST_DIR = /(^|\/)(__fixtures__|__mocks__|__snapshots__|test-fixtures?|fixtures|testing)\//;
const SUPPORT_NAME = /(^|\/)(test-support|fake-[^/]*)(\.[^/]*)?$|-test-support\.[^/]+$/;

const familyOf = (path: string): TestFamily | null => {
  if (/\.([mc]?[jt]sx?)$/.test(path)) return "js";
  if (path.endsWith(".go")) return "go";
  if (path.endsWith(".py")) return "py";
  if (path.endsWith(".php")) return "php";
  if (/\.(java|kt)$/.test(path)) return "jvm";
  return null;
};

const isTestFile = (f: RepoFile): boolean => SOURCE_EXT.test(f.path) && isTestPath(f.path) && TEST_NAME.test(f.path) && !NOT_A_TEST_DIR.test(f.path) && !SUPPORT_NAME.test(f.path);

const KINDS = ["e2e", "integration", "contract", "property"] as const;
// Directory markers (the plan names `laws/` for property tests; contract tests are marked by file name only).
const KIND_DIRS: Record<(typeof KINDS)[number], string | null> = { e2e: "e2e", integration: "integration", contract: null, property: "laws" };

/** The kind a test file's name or directory carries; "unit" when it carries no marker. */
export function kindOf(path: string): "unit" | (typeof KINDS)[number] {
  const segments = path.split("/");
  const base = segments.pop() ?? path;
  for (const k of KINDS) if (new RegExp(`\\.${k}\\.|_${k}_test\\.go$`).test(base) || (KIND_DIRS[k] !== null && segments.includes(KIND_DIRS[k]!))) return k;
  return "unit";
}

const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** The same-directory, same-stem key a test file and its source share (`js` family: foo.ts / foo.test.tsx; Go: foo.go / foo_test.go; Python: foo.py / test_foo.py or foo_test.py; JVM/PHP: Foo / FooTest). */
function stemKey(path: string, test: boolean): string | null {
  const family = familyOf(path);
  if (family === null) return null;
  let stem = baseOf(path).replace(/\.[^.]+$/, "");
  if (test) {
    if (family === "js") stem = stem.replace(/\.(test|spec)$/, "");
    else if (family === "go") stem = stem.replace(/_test$/, "");
    else if (family === "py") stem = stem.replace(/^test_/, "").replace(/_test$/, "");
    else stem = stem.replace(/Tests?$/, "");
  }
  return `${family}\0${dirOf(path)}\0${stem}`;
}

const isIndexOrTypes = (path: string): boolean => /^index\.[^.]+$/.test(baseOf(path)) || /\.d\.[mc]?ts$/.test(path);

function importsOf(ctx: MeasureContext, f: RepoFile): readonly string[] {
  const parsed = (f.analysis?.imports ?? []).map((i) => i.fromModule);
  // JS/TS: the parser's list plus the text scan (side-effect, require, re-export). The union, because the text scan's comment stripper can
  // swallow an import after a `/*` that sits inside a `//` line comment (found 2026-12-19 on knowhow: 3 files); shared.ts is not edited here.
  return familyOf(f.path) === "js" ? [...parsed, ...ctx.view.specifiersOf(f)] : parsed;
}

/**
 * FLAG-2: the item is discoverable when every package with a test file importing the framework declares it in its own manifest (importers
 * are a subset of declarers). A test file no package owns, or an importing package whose manifest cannot be read, leaves the flag on.
 */
function manifestPredictsFramework(ctx: MeasureContext, fw: TestFramework, scanned: readonly RepoFile[], users: ReadonlySet<string>): boolean {
  const owners = new Map<string, { uses: boolean; families: ReadonlySet<string> }>();
  for (const f of scanned) {
    if (familyOf(f.path) !== fw.family || !users.has(f.path)) continue;
    const owner = ctx.view.unitOf(f.path);
    if (owner === null) return false;
    owners.set(owner, { uses: true, families: new Set([fw.family]) });
  }
  return manifestsPredict(ctx, owners, [{ family: fw.family, matches: (s) => matchesFramework(fw, s), names: [...fw.exact, ...fw.prefixes] }]);
}

function measure(ctx: MeasureContext): MeasuredItem[] {
  const tests = ctx.view.files.filter(isTestFile);
  if (tests.length === 0) return [];
  const out: MeasuredItem[] = [];

  // Framework: N of M test files that were parsed and are small enough to scan (a parse-failed or oversized file is not a non-match).
  const scanned = tests.filter((f) => f.analysis !== undefined && f.content !== undefined && f.content.length <= MAX_STRING_CHARS);
  if (scanned.length > 0) {
    for (const fw of TEST_FRAMEWORKS) {
      const users = scanned.filter((f) => familyOf(f.path) === fw.family && importsOf(ctx, f).some((s) => matchesFramework(fw, s)));
      if (users.length > 0) {
        const i = item(`test:files-using-framework:${fw.name}`, `test files importing '${fw.name}'`, users.length, scanned.length, users.map((f) => f.path));
        out.push(manifestPredictsFramework(ctx, fw, scanned, new Set(users.map((f) => f.path))) ? discoverable(i) : i);
      }
    }
  }

  // Kind by name or directory: names alone, so every test file counts.
  const kinds = new Map<string, string[]>();
  for (const f of tests) (kinds.get(kindOf(f.path)) ?? kinds.set(kindOf(f.path), []).get(kindOf(f.path))!).push(f.path);
  for (const [k, paths] of [...kinds].sort((a, b) => byString(a[0], b[0]))) out.push(item(`test:kind-by-name:${k}`, `test files carrying the '${k}' kind`, paths.length, tests.length, paths));

  // Colocation: parsed non-test sources (not index or declaration files) with a same-directory same-stem test file.
  const testKeys = new Set(tests.flatMap((t) => stemKey(t.path, true) ?? []));
  const sources = ctx.view.parsedSources.filter((f) => !isIndexOrTypes(f.path) && !isTestSupportPath(f.path) && familyOf(f.path) !== null);
  if (sources.length > 0) {
    const without = sources.filter((f) => !testKeys.has(stemKey(f.path, false)!)).map((f) => f.path);
    out.push(item("test:sources-with-colocated-test", "source files with a test file of the same name beside them", sources.length - without.length, sources.length, without));
  }
  return out.sort((a, b) => byString(a.id, b.id));
}

const KIND_REST = (tail: string): string =>
  tail === "unit" ? "have no integration, e2e, contract or property marker in their file name or directory (so they are unit tests by default)" : `are named or placed as ${tail} tests (by a marker in the file name or directory)`;

const templates: readonly ClaimTemplate[] = [
  { match: /^test:files-using-framework:(.+)$/, kind: "test-framework", title: "Test frameworks", subject: "test files", rest: (t) => `import '${t}' (a test framework)`, exampleKind: "satisfying", nonDiscoverable: true, sameFact: (t) => `test-imports\0${t}` },
  { match: /^test:kind-by-name:(.+)$/, kind: "test-kind", title: "Test kinds", subject: "test files", rest: KIND_REST, exampleKind: "satisfying", nonDiscoverable: false },
  { match: "test:sources-with-colocated-test", kind: "test-colocation", title: "Test colocation", subject: "source files other than index files", rest: "have a test file of the same name beside them", exampleKind: "exceptions", nonDiscoverable: false },
];

export const testLayoutModule: MeasureModule = {
  id: "test-layout",
  family: "test",
  languages: ["typescript", "javascript", "go", "python", "php", "java", "kotlin"],
  status: "experimental",
  maxItems: TEST_FRAMEWORKS.length + KINDS.length + 2,
  templates,
  measure,
};
