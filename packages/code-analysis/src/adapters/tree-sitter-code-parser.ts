// One `CodeParser` implementation covering all four Tier 1 languages
// (TypeScript/JavaScript, PHP, Go, Python), language-dispatched internally — a single class,
// not four separate adapter classes (docs/plans/plan-code-ast-analysis.md's Phase 2: "there is
// exactly one consumer relationship here, so architecture rule 14's 'separate port per
// consumer' doesn't apply; this is 'separate query-pattern file per language' instead").
//
// Consumes the four already-built `adapters/queries/*.ts` files, each documenting its own
// capture-group convention in its own header comment — read those before touching this file's
// per-language extraction functions below, since they implement exactly what each query file's
// header promises.
//
// ---------------------------------------------------------------------------------------------
// DEVIATION FROM THE PLAN TEXT, justified (per this task's own instruction to follow real code
// over stale plan prose and note the discrepancy): the plan directs using web-tree-sitter's
// `Parser.prototype.setTimeoutMicros(microseconds)` as the native, in-parser cancellation
// budget. Verified empirically against the actual pinned dependency
// (`web-tree-sitter@0.25.10`, the version `^0.25.0` in this package's `package.json` resolves
// to): `setTimeoutMicros` is broken in this exact build — every call throws
// `TypeError: Cannot convert 0 to a BigInt` from inside the library's own generated WASM glue
// code (`tree-sitter.js`'s `C._ts_parser_set_timeout_micros(this[0], 0, timeout)`), regardless
// of what's passed in, for every grammar (it's the shared core runtime, not a per-grammar
// issue). The library's own `.d.ts` already marks `setTimeoutMicros`/`getTimeoutMicros` as
// "@deprecated since version 0.25.0, prefer passing a progress callback to `Parser#parse`" —
// this adapter uses that documented, working replacement instead: `parser.parse(content, null,
// { progressCallback })`. This preserves the exact property the plan cares about — a native
// callback invoked periodically *from inside* the C/WASM parse loop itself, which can therefore
// actually abort a synchronous, CPU-bound call the way a `setTimeout`/`Promise.race` wrapper
// structurally cannot (Node's single-threaded event loop never gets a turn while a synchronous
// call is running) — confirmed by direct measurement: a 50,000-function fixture that runs to
// completion in ~537ms is cut to ~7ms when the callback reports the deadline as already passed.
// `timeoutMicros` (the port's required input field) is converted to a wall-clock deadline
// (`performance.now()` at parse start, checked against `timeoutMicros / 1000` milliseconds on
// each callback invocation) rather than being handed to a broken native counter. Empirically
// confirmed the callback fires even for small-but-nontrivial fixtures (10+ top-level
// declarations) but NOT for a single trivial one-liner — this is why the deterministic timeout
// unit test below (like the plan's own Tests subsection anticipates) uses a "moderately
// complex" generated fixture, not a one-line snippet.
// ---------------------------------------------------------------------------------------------

import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";

import { Language, Parser, Query, type Node, type QueryMatch } from "web-tree-sitter";

import { lazyAsync } from "@knowhow/lazy-load";

import type { CodeFileAnalysis, CodeUnit, DeclaredSymbol, ImportReference, SymbolKind } from "../domain/dtos.js";
import type { CodeParser } from "../domain/ports.js";

import { CALLS_QUERY as TS_CALLS_QUERY, DECLARATIONS_QUERY as TS_DECLARATIONS_QUERY, IMPORTS_QUERY as TS_IMPORTS_QUERY } from "./queries/typescript.js";
import { callsQuery as PHP_CALLS_QUERY, declarationsQuery as PHP_DECLARATIONS_QUERY, importsQuery as PHP_IMPORTS_QUERY } from "./queries/php.js";
import { GO_CALLS_QUERY, GO_DECLARATIONS_QUERY, GO_IMPORTS_QUERY } from "./queries/go.js";
import { PYTHON_CALLS_QUERY, PYTHON_DECLARATIONS_QUERY, PYTHON_IMPORTS_QUERY } from "./queries/python.js";
// Tier 2 (Phase 6) — intra-file only, no imports query for any of these (see each file's own
// header comment for why: Tier 2 never resolves imports, so there is nothing for one to feed).
import { RUBY_CALLS_QUERY, RUBY_DECLARATIONS_QUERY } from "./queries/ruby.js";
// Java/Kotlin (Tier 2 originally, promoted to real cross-file resolution by
// docs/plans/plan-extend-graph.md Phase 9) now DO ship an imports query — see each file's own
// header comment.
import { JAVA_CALLS_QUERY, JAVA_DECLARATIONS_QUERY, JAVA_IMPORTS_QUERY } from "./queries/java.js";
import { RUST_CALLS_QUERY, RUST_DECLARATIONS_QUERY } from "./queries/rust.js";
import { C_CALLS_QUERY, C_DECLARATIONS_QUERY } from "./queries/c.js";
import { CPP_CALLS_QUERY, CPP_DECLARATIONS_QUERY } from "./queries/cpp.js";
import { CSHARP_CALLS_QUERY, CSHARP_DECLARATIONS_QUERY } from "./queries/csharp.js";
import { KOTLIN_CALLS_QUERY, KOTLIN_DECLARATIONS_QUERY, KOTLIN_IMPORTS_QUERY } from "./queries/kotlin.js";
import { SWIFT_CALLS_QUERY, SWIFT_DECLARATIONS_QUERY } from "./queries/swift.js";

const require = createRequire(import.meta.url);

// -------------------------------------------------------------------------------------------
// Guards — two independent checks (plan Phase 2: "a byte/line count alone doesn't bound
// adversarial nesting"), both configurable, neither hardcoded inline below. A plain exported
// const object for now; Phase 3's composition-root config file threads real values in via the
// constructor's `guards` option.
// -------------------------------------------------------------------------------------------

export interface CodeParserSizeGuards {
  /** Byte-length pre-check — rejects before any parse attempt at all. */
  maxFileBytes: number;
  /** Line-count pre-check — same "before any parse attempt" guard, independent axis. */
  maxFileLines: number;
  /** AST node-count guard, checked via the parsed tree's own `rootNode.descendantCount`
   *  immediately after a successful parse, before any query/walk work runs — closes the DoS
   *  class the byte/line guard alone misses (a small file's pathological nesting producing a
   *  parser-stack/tree-construction blowup well under the byte/line thresholds). */
  maxNodeCount: number;
}

export const CODE_PARSER_GUARD_DEFAULTS: Readonly<CodeParserSizeGuards> = Object.freeze({
  maxFileBytes: 1_000_000, // ~1MB
  maxFileLines: 20_000,
  maxNodeCount: 500_000,
});

/** Reference default parse-timeout budget (microseconds), NOT auto-applied by this adapter —
 *  `parseFile`'s `timeoutMicros` is a required per-call input (ports.ts), never defaulted
 *  inside the adapter, so every call site makes its own budget choice explicitly. Exported so
 *  Phase 3/4's composition-root config can reference one source of truth instead of
 *  re-hardcoding the number: Phase 3's ingest-time call site deliberately overrides this DOWN
 *  to 500,000 (500ms, a single-file-per-call path with its own natural rate limiting), while
 *  Phase 4's batch job uses this value as-is (5s, looser latency expectations for a bulk
 *  operation) — see plan-code-ast-analysis.md Phase 3's "Ingest-time parse stays on the main
 *  thread". */
export const DEFAULT_TIMEOUT_MICROS = 5_000_000;

/** Distinguishes *why* `parseFile` returned `null` without widening the frozen `CodeParser`
 *  port's own return type (`CodeFileAnalysis | null`) — never crosses the port itself. Surfaced
 *  only via the adapter's own `onParseFailure` callback, so a later phase's composition-root
 *  logging can report it (deliverable 4: "make this a clearly named internal reason"). */
export type CodeParseFailureReason = "guard-size" | "guard-node-count" | "guard-timeout" | "syntax-error";

export interface CodeParseFailureContext {
  readonly path: string;
  readonly language: string;
}

export interface TreeSitterCodeParserOptions {
  /** Partial override of `CODE_PARSER_GUARD_DEFAULTS`; unspecified fields keep their default. */
  guards?: Partial<CodeParserSizeGuards>;
  /** Called once per `null`-returning `parseFile` invocation, with the specific reason. Defaults
   *  to a no-op — Phase 3's composition root wires real logging in later. */
  onParseFailure?: (reason: CodeParseFailureReason, context: CodeParseFailureContext) => void;
}

// -------------------------------------------------------------------------------------------
// Internal per-language extraction shapes. Every `adapters/queries/*.ts` file's capture-group
// convention differs (see each file's own header comment) — these functions are where each
// convention gets translated into one uniform internal shape the rest of this file (ancestor
// nesting, call attribution, qualifiedName/unit assembly) treats generically.
// -------------------------------------------------------------------------------------------

interface RawDeclaration {
  kind: SymbolKind;
  name: string;
  node: Node;
  /** Set only for languages whose grammar doesn't lexically nest a method inside its container
   *  (Go: a method's receiver type isn't an ancestor node) or whose query already resolves the
   *  enclosing name directly (Python: `@declaration.method.className`) — when present, this
   *  bypasses the generic ancestor-containment search entirely for that declaration. */
  explicitEnclosingName?: string;
}

interface RawCall {
  node: Node;
  callee: string;
  /** Set only for a selector-expression call whose object is a plain identifier (`pkg.Func()`,
   *  `c.Method()`) — the object identifier itself, e.g. "pkg"/"c". Go-specific (see
   *  `extractGoCalls`): Go's calling convention always qualifies a cross-package reference with
   *  its package identifier, unlike TS/PHP/Python where an imported symbol is typically called
   *  directly by its own bound name — so `assembleAnalysis` checks this against `importsByName`
   *  BEFORE falling back to matching `callee` (the bare trailing field name) against declared
   *  symbols/imports, letting an idiomatic `pkg.Func()` call correctly attribute usage to its
   *  import even though `callee` alone ("Func") would never match the import's bound name
   *  ("pkg"). Undefined for every other language and for a receiver-qualified method call whose
   *  qualifier doesn't match any import — those still resolve via `callee` exactly as before. */
  qualifier?: string;
}

interface RawImport {
  importedName: string;
  fromModule: string;
}

interface LanguageGrammarSet {
  language: Language;
  declarationsQuery: Query;
  callsQuery: Query;
  // Optional — every Tier 2 language (Phase 6) omits this: "Tier 2 never resolves imports", so
  // there is nothing for an imports query to feed (see e.g. ruby.ts's own header comment).
  // `parseFile` below treats an absent `importsQuery` as "this file's `imports` are always []",
  // never as an error.
  importsQuery?: Query;
  extractDeclarations: (matches: QueryMatch[]) => RawDeclaration[];
  extractCalls: (matches: QueryMatch[]) => RawCall[];
  extractImports?: (matches: QueryMatch[]) => RawImport[];
}

export type SupportedFamily = "typescript" | "php" | "go" | "python" | "ruby" | "java" | "rust" | "c" | "cpp" | "csharp" | "kotlin" | "swift";

/** Every language family `preloadLanguage`/`supports` recognize — the single source of truth for
 *  "which languages exist," so a composition root preloading every supported language (e.g.
 *  `apps/server/src/main.ts`) reads this list instead of hand-maintaining its own copy that can
 *  drift out of sync with `normalizeLanguage`'s own switch below when a language is added. */
export const SUPPORTED_LANGUAGE_FAMILIES: readonly SupportedFamily[] = [
  "typescript",
  "php",
  "go",
  "python",
  "ruby",
  "java",
  "rust",
  "c",
  "cpp",
  "csharp",
  "kotlin",
  "swift",
];

function normalizeLanguage(language: string): SupportedFamily | undefined {
  switch (language) {
    case "typescript":
    case "javascript":
      // DOCUMENTED JUDGMENT CALL: this package's dependency list (per the plan) is
      // `tree-sitter-typescript` only — no separate `tree-sitter-javascript` grammar package is
      // a direct dependency here (it's only a transitive dependency of tree-sitter-typescript
      // itself, per pnpm-lock.yaml). TypeScript's grammar is a syntactic superset of JavaScript,
      // so plain `.js`/`.mjs`/`.cjs` files parse correctly under the same "typescript" grammar
      // family used for `.ts` — matching the plan's own Tier 1 language enumeration, which
      // names "TypeScript/JavaScript" as ONE Tier 1 language, not two.
      return "typescript";
    case "php":
      return "php";
    case "go":
      return "go";
    case "python":
      return "python";
    // Tier 2 (Phase 6) — canonical language strings match
    // packages/connectors/code/src/domain/map-file.ts's own LANGUAGE_BY_EXTENSION table exactly
    // (the single source of truth for what string a `code` document's `metadata.language` holds).
    case "ruby":
      return "ruby";
    case "java":
      return "java";
    case "rust":
      return "rust";
    case "c":
      return "c";
    case "cpp":
      return "cpp";
    case "csharp":
      return "csharp";
    case "kotlin":
      return "kotlin";
    case "swift":
      return "swift";
    default:
      return undefined;
  }
}

function isJsxLikePath(path: string): boolean {
  return path.endsWith(".tsx") || path.endsWith(".jsx");
}

// -- TypeScript/TSX -----------------------------------------------------------------------

/** `export function foo() {}` / `export class Foo {}` / `export default function foo() {}`
 *  captures only the inner `function_declaration`/`class_declaration` node (per
 *  typescript.ts's query — it doesn't capture the wrapping `export_statement`). Widening to the
 *  `export_statement` parent when present keeps `CodeUnit.content` a complete, readable
 *  declaration (including its own `export` keyword) instead of leaking a dangling `export `
 *  token into the previous unit's trailing text. Safe for ancestor/call-containment purposes
 *  too: an `export_statement` wraps exactly one declaration and nothing else, so widening never
 *  changes what a range-containment check would conclude. */
function widenTypeScriptExport(node: Node): Node {
  return node.parent && node.parent.type === "export_statement" ? node.parent : node;
}

function extractTypeScriptDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const defCapture = match.captures.find((c) => c.name.startsWith("definition."));
    const nameCapture = match.captures.find((c) => c.name === "name");
    if (!defCapture || !nameCapture) continue;
    result.push({
      kind: defCapture.name.slice("definition.".length) as SymbolKind,
      name: nameCapture.node.text,
      node: widenTypeScriptExport(defCapture.node),
    });
  }
  return result;
}

/** Shared by every language whose calls query follows the plain `@call`/`@call.callee`
 *  convention (TypeScript, Ruby, Java, Rust, C, C++, C#) — PHP (`call.name`) and Go (range-dedup
 *  for multiple matching patterns) have their own extractors because their queries differ. */
function extractGenericCalls(matches: QueryMatch[]): RawCall[] {
  const result: RawCall[] = [];
  for (const match of matches) {
    const callCapture = match.captures.find((c) => c.name === "call");
    const calleeCapture = match.captures.find((c) => c.name === "call.callee");
    if (!callCapture || !calleeCapture) continue;
    result.push({ node: callCapture.node, callee: calleeCapture.node.text });
  }
  return result;
}

/** Mirrors typescript.test.ts's own `collectImports` helper: `import_statement`,
 *  `import_clause`/`namespace_import`, and `import_specifier` are three independent top-level
 *  query patterns (per typescript.ts's header comment), correlated here by node-range
 *  containment within the owning `@import` statement node. One statement can produce MULTIPLE
 *  `ImportReference` entries — one per default/namespace/named specifier. */
function extractTypeScriptImports(matches: QueryMatch[]): RawImport[] {
  const statementMatches = matches.filter((m) => m.captures.some((c) => c.name === "import"));
  const statements = statementMatches.map((m) => ({
    node: m.captures.find((c) => c.name === "import")!.node,
    source: m.captures.find((c) => c.name === "import.source")!.node.text,
    imported: [] as string[],
  }));

  const within = (node: Node, statementNode: Node) => node.startIndex >= statementNode.startIndex && node.endIndex <= statementNode.endIndex;
  const owningStatement = (node: Node) => statements.find((s) => within(node, s.node));

  for (const match of matches) {
    const defaultCapture = match.captures.find((c) => c.name === "import.default");
    if (defaultCapture) owningStatement(defaultCapture.node)?.imported.push(defaultCapture.node.text);

    const namespaceCapture = match.captures.find((c) => c.name === "import.namespace");
    if (namespaceCapture) owningStatement(namespaceCapture.node)?.imported.push(namespaceCapture.node.text);

    const namedCapture = match.captures.find((c) => c.name === "import.named");
    if (namedCapture) {
      const aliasCapture = match.captures.find((c) => c.name === "import.alias");
      owningStatement(namedCapture.node)?.imported.push(aliasCapture ? aliasCapture.node.text : namedCapture.node.text);
    }
  }

  return statements.flatMap((s) => s.imported.map((importedName) => ({ importedName, fromModule: s.source })));
}

// -- PHP ------------------------------------------------------------------------------------

const PHP_DECLARATION_KINDS = ["function", "class", "interface", "method"] as const;

function extractPhpDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const kindCapture = match.captures.find((c) => PHP_DECLARATION_KINDS.some((k) => c.name === `declaration.${k}`));
    if (!kindCapture) continue;
    const nameCapture = match.captures.find((c) => c.name === `${kindCapture.name}.name`);
    if (!nameCapture) continue;
    result.push({ kind: kindCapture.name.replace("declaration.", "") as SymbolKind, name: nameCapture.node.text, node: kindCapture.node });
  }
  return result;
}

function extractPhpCalls(matches: QueryMatch[]): RawCall[] {
  const result: RawCall[] = [];
  for (const match of matches) {
    const callCapture = match.captures.find((c) => c.name === "call");
    const nameCapture = match.captures.find((c) => c.name === "call.name");
    if (!callCapture || !nameCapture) continue;
    result.push({ node: callCapture.node, callee: nameCapture.node.text });
  }
  return result;
}

function extractPhpImports(matches: QueryMatch[]): RawImport[] {
  const result: RawImport[] = [];
  for (const match of matches) {
    const sourceCapture = match.captures.find((c) => c.name === "import.source");
    const localCapture = match.captures.find((c) => c.name === "import.local");
    if (!sourceCapture || !localCapture) continue;
    const aliasCapture = match.captures.find((c) => c.name === "import.alias");
    result.push({ importedName: aliasCapture ? aliasCapture.node.text : localCapture.node.text, fromModule: sourceCapture.node.text });
  }
  return result;
}

// -- Go -------------------------------------------------------------------------------------

const GO_DECLARATION_KINDS = ["function", "method", "class", "interface", "type"] as const;
const GO_WIDENABLE_KINDS = new Set<SymbolKind>(["class", "interface", "type"]);

/** `type Name struct {...}`/`interface {...}`/other — the query captures only the `type_spec`
 *  child (per go.ts's header comment), which does NOT include the leading `type` keyword (that
 *  belongs to the parent `type_declaration`). Widen to the parent ONLY when it has exactly one
 *  named child (an ungrouped `type Name ...` statement) — a grouped block (`type (\n A struct{}
 *  \n B interface{} \n)`) has a `type_declaration` parent wrapping MULTIPLE `type_spec` siblings,
 *  where widening would wrongly merge sibling declarations' text together; known, accepted
 *  limitation for that (rarer) grouped form — content stays as the bare `type_spec` text there. */
function widenGoTypeSpec(node: Node): Node {
  const parent = node.parent;
  return parent && parent.type === "type_declaration" && parent.namedChildCount === 1 ? parent : node;
}

function extractGoDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const kindCapture = match.captures.find((c) => GO_DECLARATION_KINDS.some((k) => c.name === `declaration.${k}`));
    if (!kindCapture) continue;
    const nameCapture = match.captures.find((c) => c.name === "declaration.name");
    if (!nameCapture) continue;
    const receiverCapture = match.captures.find((c) => c.name === "declaration.receiver");
    const kind = kindCapture.name.replace("declaration.", "") as SymbolKind;
    const node = GO_WIDENABLE_KINDS.has(kind) ? widenGoTypeSpec(kindCapture.node) : kindCapture.node;
    result.push({ kind, name: nameCapture.node.text, node, explicitEnclosingName: receiverCapture?.node.text });
  }
  return result;
}

function extractGoCalls(matches: QueryMatch[]): RawCall[] {
  // GO_CALLS_QUERY's identifier-qualified selector pattern matches the SAME call_expression node
  // as its broader selector pattern (the broader one exists to still capture calls whose operand
  // isn't a plain identifier, e.g. a chained/call-returning receiver — those never get a
  // `qualifier`). Merge by node range rather than pushing one RawCall per match, or a `pkg.Func()`
  // call would be double-counted (once via each matching pattern) and its usage attributed twice.
  const byRange = new Map<string, RawCall>();
  for (const match of matches) {
    const callCapture = match.captures.find((c) => c.name === "call.expression");
    const calleeCapture = match.captures.find((c) => c.name === "call.callee");
    if (!callCapture || !calleeCapture) continue;
    const key = `${callCapture.node.startIndex}:${callCapture.node.endIndex}`;
    const qualifierCapture = match.captures.find((c) => c.name === "call.qualifier");
    const existing = byRange.get(key);
    if (existing) {
      if (qualifierCapture && !existing.qualifier) existing.qualifier = qualifierCapture.node.text;
      continue;
    }
    byRange.set(key, { node: callCapture.node, callee: calleeCapture.node.text, qualifier: qualifierCapture?.node.text });
  }
  return [...byRange.values()];
}

function stripQuotes(raw: string): string {
  return raw.replace(/^["'`]/, "").replace(/["'`]$/, "");
}

/** No alias written (the common case) — Go's default package identifier is the last path
 *  segment (`"math"` -> `math`, `"encoding/json"` -> `json`). DOCUMENTED, ACCEPTED LIMITATION:
 *  this doesn't handle a package whose declared `package` name differs from its import path's
 *  last segment (uncommon, but real, e.g. some `.../v2`-suffixed module paths) — real go.mod-
 *  aware resolution is Phase 4/5's `CrossFileResolver` job, not this intra-file guess. */
function goImportedNameFromPath(path: string): string {
  const segments = path.split("/");
  return segments[segments.length - 1];
}

function extractGoImports(matches: QueryMatch[]): RawImport[] {
  const result: RawImport[] = [];
  for (const match of matches) {
    const pathCapture = match.captures.find((c) => c.name === "import.path");
    if (!pathCapture) continue;
    const path = stripQuotes(pathCapture.node.text);
    const aliasCapture = match.captures.find((c) => c.name === "import.alias");
    const importedName = aliasCapture ? aliasCapture.node.text : goImportedNameFromPath(path);
    result.push({ importedName, fromModule: path });
  }
  return result;
}

// -- Python -----------------------------------------------------------------------------------

function extractPythonDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const functionName = match.captures.find((c) => c.name === "declaration.function.name");
    if (functionName) {
      const node = match.captures.find((c) => c.name === "declaration.function")!.node;
      result.push({ kind: "function", name: functionName.node.text, node });
      continue;
    }
    const className = match.captures.find((c) => c.name === "declaration.class.name");
    if (className) {
      const node = match.captures.find((c) => c.name === "declaration.class")!.node;
      result.push({ kind: "class", name: className.node.text, node });
      continue;
    }
    const methodName = match.captures.find((c) => c.name === "declaration.method.name");
    if (methodName) {
      const node = match.captures.find((c) => c.name === "declaration.method")!.node;
      const enclosingClassName = match.captures.find((c) => c.name === "declaration.method.className")!.node.text;
      result.push({ kind: "method", name: methodName.node.text, node, explicitEnclosingName: enclosingClassName });
    }
  }
  return result;
}

function extractPythonCalls(matches: QueryMatch[]): RawCall[] {
  const result: RawCall[] = [];
  for (const match of matches) {
    const callCapture = match.captures.find((c) => c.name === "call.expression");
    const calleeCapture = match.captures.find((c) => c.name === "call.callee");
    if (!callCapture || !calleeCapture) continue;
    result.push({ node: callCapture.node, callee: calleeCapture.node.text });
  }
  return result;
}

function extractPythonImports(matches: QueryMatch[]): RawImport[] {
  const result: RawImport[] = [];
  for (const match of matches) {
    const specifierCapture = match.captures.find((c) => c.name === "import.specifier");
    if (!specifierCapture) continue;
    const fromModuleCapture = match.captures.find((c) => c.name === "import.fromModule");
    const aliasCapture = match.captures.find((c) => c.name === "import.alias");
    result.push({
      importedName: aliasCapture ? aliasCapture.node.text : specifierCapture.node.text,
      fromModule: fromModuleCapture ? fromModuleCapture.node.text : specifierCapture.node.text,
    });
  }
  return result;
}

// -- Ruby (Tier 2) ----------------------------------------------------------------------------

function extractRubyDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const classCapture = match.captures.find((c) => c.name === "declaration.class");
    const classNameCapture = match.captures.find((c) => c.name === "declaration.class.name");
    if (classCapture && classNameCapture) {
      result.push({ kind: "class", name: classNameCapture.node.text, node: classCapture.node });
      continue;
    }
    const methodCapture = match.captures.find((c) => c.name === "declaration.method");
    const methodNameCapture = match.captures.find((c) => c.name === "declaration.method.name");
    if (methodCapture && methodNameCapture) {
      // Uniformly kind 'method' (ruby.ts's own header comment: no syntactic top-level/nested
      // distinction in this grammar) — qualifiedName nesting is resolved generically via
      // ancestorChain below, same as TypeScript/PHP.
      result.push({ kind: "method", name: methodNameCapture.node.text, node: methodCapture.node });
    }
  }
  return result;
}

// -- Java (Tier 2) ------------------------------------------------------------------------------

const JAVA_DECLARATION_KINDS = ["class", "interface", "method"] as const;

function extractJavaDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const kindCapture = match.captures.find((c) => JAVA_DECLARATION_KINDS.some((k) => c.name === `declaration.${k}`));
    if (!kindCapture) continue;
    const nameCapture = match.captures.find((c) => c.name === `${kindCapture.name}.name`);
    if (!nameCapture) continue;
    result.push({ kind: kindCapture.name.replace("declaration.", "") as SymbolKind, name: nameCapture.node.text, node: kindCapture.node });
  }
  return result;
}

/** docs/plans/plan-extend-graph.md Phase 9: java.ts's `JAVA_CALLS_QUERY` has THREE patterns that
 *  can co-match the same `method_invocation` node (the broad one and the object-identifier-
 *  qualified one) — merge by node range, same technique as Go's own `extractGoCalls`, so a
 *  qualified call isn't double-counted/double-attributed. `object_creation_expression` never
 *  shares a range with any `method_invocation`, so it never collides with the merge below; it
 *  just flows through with no qualifier. */
function extractJavaCalls(matches: QueryMatch[]): RawCall[] {
  const byRange = new Map<string, RawCall>();
  for (const match of matches) {
    const callCapture = match.captures.find((c) => c.name === "call");
    const calleeCapture = match.captures.find((c) => c.name === "call.callee");
    if (!callCapture || !calleeCapture) continue;
    const key = `${callCapture.node.startIndex}:${callCapture.node.endIndex}`;
    const qualifierCapture = match.captures.find((c) => c.name === "call.qualifier");
    const existing = byRange.get(key);
    if (existing) {
      if (qualifierCapture && !existing.qualifier) existing.qualifier = qualifierCapture.node.text;
      continue;
    }
    byRange.set(key, { node: callCapture.node, callee: calleeCapture.node.text, qualifier: qualifierCapture?.node.text });
  }
  return [...byRange.values()];
}

/** docs/plans/plan-extend-graph.md Phase 9: `JAVA_IMPORTS_QUERY` captures every `import
 *  ...;` statement's full dotted path, including a wildcard (`import com.acme.pricing.*;`) or a
 *  `static` member import (`import static com.acme.Utils.helper;`) — neither names one specific,
 *  confidently resolvable class, so both are dropped here rather than guessed at (this port's own
 *  "dropped, never guessed" contract). A wildcard is detected by the enclosing `import_declaration`
 *  node's own source text containing `.*` after the captured path (the query itself can't express
 *  "and there is no trailing `.*`"). A static import isn't distinguished from an ordinary one this
 *  way (its dotted path has no distinguishing syntax at this query's own capture granularity) —
 *  its last segment is a member name, not a class name, so it simply fails to resolve to a real
 *  file later in `JavaCrossFileResolver`/`KotlinCrossFileResolver` (dropped downstream, never a
 *  wrong guess), a documented, accepted limitation rather than a silent miscategorization. */
function extractJavaImports(matches: QueryMatch[]): RawImport[] {
  const result: RawImport[] = [];
  for (const match of matches) {
    const pathCapture = match.captures.find((c) => c.name === "import.path");
    if (!pathCapture) continue;
    const specCapture = match.captures.find((c) => c.name === "import.spec");
    if (specCapture && /\.\s*\*/.test(specCapture.node.text)) continue; // wildcard — dropped, not guessed
    const fqn = pathCapture.node.text;
    const lastDot = fqn.lastIndexOf(".");
    const importedName = lastDot === -1 ? fqn : fqn.slice(lastDot + 1);
    result.push({ importedName, fromModule: fqn });
  }
  return result;
}

// -- Rust (Tier 2) --------------------------------------------------------------------------

function extractRustDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const functionCapture = match.captures.find((c) => c.name === "declaration.function");
    const functionNameCapture = match.captures.find((c) => c.name === "declaration.function.name");
    if (functionCapture && functionNameCapture) {
      result.push({ kind: "function", name: functionNameCapture.node.text, node: functionCapture.node });
      continue;
    }
    const classCapture = match.captures.find((c) => c.name === "declaration.class");
    const classNameCapture = match.captures.find((c) => c.name === "declaration.class.name");
    if (classCapture && classNameCapture) {
      result.push({ kind: "class", name: classNameCapture.node.text, node: classCapture.node });
      continue;
    }
    const interfaceCapture = match.captures.find((c) => c.name === "declaration.interface");
    const interfaceNameCapture = match.captures.find((c) => c.name === "declaration.interface.name");
    if (interfaceCapture && interfaceNameCapture) {
      result.push({ kind: "interface", name: interfaceNameCapture.node.text, node: interfaceCapture.node });
      continue;
    }
    // impl-block method — REQUIRES explicitEnclosingName (rust.ts's own header comment: an impl
    // block is a sibling item of its struct, never nested inside it, so generic ancestor
    // containment can never resolve it, unlike every other Tier 1/2 language in this file).
    const methodCapture = match.captures.find((c) => c.name === "declaration.method");
    const methodNameCapture = match.captures.find((c) => c.name === "declaration.name");
    const receiverCapture = match.captures.find((c) => c.name === "declaration.receiver");
    if (methodCapture && methodNameCapture && receiverCapture) {
      result.push({ kind: "method", name: methodNameCapture.node.text, node: methodCapture.node, explicitEnclosingName: receiverCapture.node.text });
    }
  }
  return result;
}

// -- C (Tier 2) -----------------------------------------------------------------------------

function extractCDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const functionCapture = match.captures.find((c) => c.name === "declaration.function");
    const functionNameCapture = match.captures.find((c) => c.name === "declaration.function.name");
    if (functionCapture && functionNameCapture) {
      result.push({ kind: "function", name: functionNameCapture.node.text, node: functionCapture.node });
      continue;
    }
    const classCapture = match.captures.find((c) => c.name === "declaration.class");
    const classNameCapture = match.captures.find((c) => c.name === "declaration.class.name");
    if (classCapture && classNameCapture) {
      result.push({ kind: "class", name: classNameCapture.node.text, node: classCapture.node });
    }
  }
  return result;
}

// -- C++ (Tier 2) ---------------------------------------------------------------------------

function extractCppDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const functionCapture = match.captures.find((c) => c.name === "declaration.function");
    const functionNameCapture = match.captures.find((c) => c.name === "declaration.function.name");
    if (functionCapture && functionNameCapture) {
      result.push({ kind: "function", name: functionNameCapture.node.text, node: functionCapture.node });
      continue;
    }
    const classCapture = match.captures.find((c) => c.name === "declaration.class");
    const classNameCapture = match.captures.find((c) => c.name === "declaration.class.name");
    if (classCapture && classNameCapture) {
      result.push({ kind: "class", name: classNameCapture.node.text, node: classCapture.node });
      continue;
    }
    const methodCapture = match.captures.find((c) => c.name === "declaration.method");
    const methodNameCapture = match.captures.find((c) => c.name === "declaration.method.name");
    if (methodCapture && methodNameCapture) {
      // Generic ancestor-containment (cpp.ts's own header comment: an in-class method definition
      // is textually nested inside its class/struct's own range here, unlike Rust's impl block).
      result.push({ kind: "method", name: methodNameCapture.node.text, node: methodCapture.node });
    }
  }
  return result;
}

// -- C# (Tier 2) ----------------------------------------------------------------------------

const CSHARP_DECLARATION_KINDS = ["class", "interface", "method"] as const;

function extractCsharpDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const kindCapture = match.captures.find((c) => CSHARP_DECLARATION_KINDS.some((k) => c.name === `declaration.${k}`));
    if (!kindCapture) continue;
    const nameCapture = match.captures.find((c) => c.name === `${kindCapture.name}.name`);
    if (!nameCapture) continue;
    result.push({ kind: kindCapture.name.replace("declaration.", "") as SymbolKind, name: nameCapture.node.text, node: kindCapture.node });
  }
  return result;
}

// -- Kotlin (Tier 2) --------------------------------------------------------------------------

const KOTLIN_DECLARATION_KINDS = ["function", "class", "method"] as const;

function extractKotlinDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const kindCapture = match.captures.find((c) => KOTLIN_DECLARATION_KINDS.some((k) => c.name === `declaration.${k}`));
    if (!kindCapture) continue;
    const nameCapture = match.captures.find((c) => c.name === `${kindCapture.name}.name`);
    if (!nameCapture) continue;
    result.push({ kind: kindCapture.name.replace("declaration.", "") as SymbolKind, name: nameCapture.node.text, node: kindCapture.node });
  }
  return result;
}

/** docs/plans/plan-extend-graph.md Phase 9: `KOTLIN_CALLS_QUERY`'s existing qualified pattern and
 *  its new qualifier-capturing pattern can co-match the same `call_expression` node (both fire for
 *  a plain-identifier receiver) — merge by node range, same technique as Go's/Java's own
 *  extractors. */
function extractKotlinCalls(matches: QueryMatch[]): RawCall[] {
  const byRange = new Map<string, RawCall>();
  for (const match of matches) {
    const callCapture = match.captures.find((c) => c.name === "call");
    const calleeCapture = match.captures.find((c) => c.name === "call.callee");
    if (!callCapture || !calleeCapture) continue;
    const key = `${callCapture.node.startIndex}:${callCapture.node.endIndex}`;
    const qualifierCapture = match.captures.find((c) => c.name === "call.qualifier");
    const existing = byRange.get(key);
    if (existing) {
      if (qualifierCapture && !existing.qualifier) existing.qualifier = qualifierCapture.node.text;
      continue;
    }
    byRange.set(key, { node: callCapture.node, callee: calleeCapture.node.text, qualifier: qualifierCapture?.node.text });
  }
  return [...byRange.values()];
}

/** docs/plans/plan-extend-graph.md Phase 9: mirrors `extractJavaImports`'s own wildcard/alias
 *  drop — a wildcard (`import com.acme.pricing.*`) or an `as`-aliased import
 *  (`import com.acme.Helper as H`) doesn't name one confidently resolvable class the way this
 *  port's contract requires, so both are dropped here rather than guessed at. */
function extractKotlinImports(matches: QueryMatch[]): RawImport[] {
  const result: RawImport[] = [];
  for (const match of matches) {
    const pathCapture = match.captures.find((c) => c.name === "import.path");
    if (!pathCapture) continue;
    const specCapture = match.captures.find((c) => c.name === "import.spec");
    const specText = specCapture?.node.text ?? "";
    if (/\.\s*\*/.test(specText) || /\bas\b/.test(specText)) continue; // wildcard/aliased — dropped, not guessed
    const fqn = pathCapture.node.text;
    const lastDot = fqn.lastIndexOf(".");
    const importedName = lastDot === -1 ? fqn : fqn.slice(lastDot + 1);
    result.push({ importedName, fromModule: fqn });
  }
  return result;
}

// -- Swift (Tier 2) ---------------------------------------------------------------------------

const SWIFT_DECLARATION_KINDS = ["function", "class", "method", "interface"] as const;

function extractSwiftDeclarations(matches: QueryMatch[]): RawDeclaration[] {
  const result: RawDeclaration[] = [];
  for (const match of matches) {
    const kindCapture = match.captures.find((c) => SWIFT_DECLARATION_KINDS.some((k) => c.name === `declaration.${k}`));
    if (!kindCapture) continue;
    const nameCapture = match.captures.find((c) => c.name === `${kindCapture.name}.name`);
    if (!nameCapture) continue;
    result.push({ kind: kindCapture.name.replace("declaration.", "") as SymbolKind, name: nameCapture.node.text, node: kindCapture.node });
  }
  return result;
}

// -------------------------------------------------------------------------------------------
// Generic assembly — shared across all languages once each has produced the uniform
// RawDeclaration/RawCall/RawImport shapes above.
// -------------------------------------------------------------------------------------------

/** Immediate-enclosing-declaration lookup for every declaration in `all`, computed via one
 *  stack-based sweep rather than an O(n) rescan per declaration — safe because tree-sitter node
 *  ranges are always properly nested (siblings disjoint, a child's range a strict subset of its
 *  parent's), so "smallest range containing `current`, excluding identical-range duplicates" is
 *  exactly the nesting-order immediate parent. `all` need not be pre-sorted; this builds its own
 *  ordering (startIndex ascending, ties broken by endIndex descending so an outer same-start
 *  range is pushed — and can be seen as a parent — before its same-start inner range). */
function buildImmediateParents(all: RawDeclaration[]): Map<RawDeclaration, RawDeclaration | undefined> {
  const forStack = [...all].sort((a, b) => a.node.startIndex - b.node.startIndex || b.node.endIndex - a.node.endIndex);
  const parents = new Map<RawDeclaration, RawDeclaration | undefined>();
  const stack: RawDeclaration[] = [];
  for (const decl of forStack) {
    while (stack.length > 0 && stack[stack.length - 1]!.node.endIndex <= decl.node.startIndex) {
      stack.pop();
    }
    // A duplicate capture of the exact same node is never its own ancestor (mirrors the original
    // walk's identical-range exclusion) — skip past any same-range entries near the stack top.
    let parentIndex = stack.length - 1;
    while (
      parentIndex >= 0 &&
      stack[parentIndex]!.node.startIndex === decl.node.startIndex &&
      stack[parentIndex]!.node.endIndex === decl.node.endIndex
    ) {
      parentIndex--;
    }
    parents.set(decl, parentIndex >= 0 ? stack[parentIndex] : undefined);
    stack.push(decl);
  }
  return parents;
}

function computeSymbolPath(decl: RawDeclaration, parents: Map<RawDeclaration, RawDeclaration | undefined>): string {
  if (decl.explicitEnclosingName !== undefined) {
    return `${decl.explicitEnclosingName}.${decl.name}`;
  }
  const names: string[] = [];
  let current = parents.get(decl);
  while (current) {
    names.unshift(current.name);
    current = parents.get(current);
  }
  return names.length > 0 ? `${[...names, decl.name].join(".")}` : decl.name;
}

/** Innermost declaration whose range contains each call — computed via one merged position-order
 *  sweep over `sortedDecls`/`calls` (both need not be pre-sorted) instead of an O(n) rescan per
 *  call, using the same "properly nested ranges" guarantee `buildImmediateParents` relies on: a
 *  call's owning declaration is always fully nested within it (never partially overlapping), so
 *  the stack's current top at the call's start position is exactly the smallest containing one. */
function findCallOwners(declarations: RawDeclaration[], calls: RawCall[]): Map<RawCall, RawDeclaration | undefined> {
  const declsForStack = [...declarations].sort((a, b) => a.node.startIndex - b.node.startIndex || b.node.endIndex - a.node.endIndex);
  const callsForStack = [...calls].sort((a, b) => a.node.startIndex - b.node.startIndex);

  const owners = new Map<RawCall, RawDeclaration | undefined>();
  const stack: RawDeclaration[] = [];
  let declIndex = 0;
  for (const call of callsForStack) {
    while (declIndex < declsForStack.length && declsForStack[declIndex]!.node.startIndex <= call.node.startIndex) {
      stack.push(declsForStack[declIndex]!);
      declIndex++;
    }
    while (stack.length > 0 && stack[stack.length - 1]!.node.endIndex <= call.node.startIndex) {
      stack.pop();
    }
    owners.set(call, stack.length > 0 ? stack[stack.length - 1] : undefined);
  }
  return owners;
}

function assembleAnalysis(
  declarations: RawDeclaration[],
  calls: RawCall[],
  rawImports: RawImport[],
  content: string,
  path: string,
  repo: string,
  branch: string,
): CodeFileAnalysis {
  const sorted = [...declarations].sort((a, b) => a.node.startIndex - b.node.startIndex);
  const parents = buildImmediateParents(sorted);

  const symbolsByDecl = new Map<RawDeclaration, DeclaredSymbol>();
  for (const decl of sorted) {
    symbolsByDecl.set(decl, {
      kind: decl.kind,
      name: decl.name,
      qualifiedName: `${repo}:${branch}:${path}#${computeSymbolPath(decl, parents)}`,
      localCalls: [],
    });
  }

  const declaredNames = new Set(sorted.map((d) => d.name));

  // First import statement to bind a given local name wins (a real second binding of the same
  // local name would itself be a compile error in every Tier 1 language, so this never needs to
  // pick between competing real-world candidates).
  const importsByName = new Map<string, ImportReference>();
  for (const raw of rawImports) {
    if (!importsByName.has(raw.importedName)) {
      importsByName.set(raw.importedName, { importedName: raw.importedName, fromModule: raw.fromModule, usedBy: [] });
    }
  }

  const callOwners = findCallOwners(sorted, calls);
  for (const call of calls) {
    const owner = callOwners.get(call);
    if (!owner) continue; // a call outside any declared symbol's body — no relationship to invent
    const symbol = symbolsByDecl.get(owner)!;
    // Go-specific: check the selector's own qualifier (e.g. "pkg" in "pkg.Func()") against
    // imports BEFORE falling back to the bare trailing name — see RawCall.qualifier's own doc
    // comment for why `callee` alone ("Func") would never match an import bound as "pkg".
    // Undefined for every other language, and for a Go receiver-qualified call whose qualifier
    // isn't an import (e.g. "c" in "c.Method()"), so this never changes existing behavior there.
    if (call.qualifier) {
      const qualifiedImport = importsByName.get(call.qualifier);
      if (qualifiedImport) {
        qualifiedImport.usedBy.push(symbol.qualifiedName);
        continue;
      }
    }
    if (declaredNames.has(call.callee)) {
      symbol.localCalls.push(call.callee);
      continue;
    }
    const matchingImport = importsByName.get(call.callee);
    if (matchingImport) {
      matchingImport.usedBy.push(symbol.qualifiedName);
    }
    // else: unresolvable bare name — silently dropped, no relationship invented (Phase 2).
  }

  const units: CodeUnit[] = [];
  if (sorted.length === 0) {
    const whole = content.trim();
    if (whole !== "") units.push({ content: whole });
  } else {
    const preamble = content.slice(0, sorted[0].node.startIndex).trim();
    if (preamble !== "") units.push({ content: preamble });
    for (const decl of sorted) {
      units.push({ content: decl.node.text, symbol: symbolsByDecl.get(decl)! });
    }
  }

  return { units, imports: [...importsByName.values()] };
}

// -------------------------------------------------------------------------------------------
// The adapter.
// -------------------------------------------------------------------------------------------

interface TypeScriptGrammarSets {
  ts: LanguageGrammarSet;
  tsx: LanguageGrammarSet;
}

export class TreeSitterCodeParser implements CodeParser {
  private readonly guards: CodeParserSizeGuards;
  private readonly onParseFailure: (reason: CodeParseFailureReason, context: CodeParseFailureContext) => void;

  private readonly ensureRuntimeInitialized: () => Promise<void>;
  private readonly loaders: Record<SupportedFamily, () => Promise<void>>;
  private typescriptGrammars: TypeScriptGrammarSets | undefined;
  private phpGrammar: LanguageGrammarSet | undefined;
  private goGrammar: LanguageGrammarSet | undefined;
  private pythonGrammar: LanguageGrammarSet | undefined;
  // Tier 2 (Phase 6).
  private rubyGrammar: LanguageGrammarSet | undefined;
  private javaGrammar: LanguageGrammarSet | undefined;
  private rustGrammar: LanguageGrammarSet | undefined;
  private cGrammar: LanguageGrammarSet | undefined;
  private cppGrammar: LanguageGrammarSet | undefined;
  private csharpGrammar: LanguageGrammarSet | undefined;
  private kotlinGrammar: LanguageGrammarSet | undefined;
  private swiftGrammar: LanguageGrammarSet | undefined;

  constructor(options: TreeSitterCodeParserOptions = {}) {
    this.guards = { ...CODE_PARSER_GUARD_DEFAULTS, ...options.guards };
    this.onParseFailure = options.onParseFailure ?? (() => {});

    // `lazyAsync` (`@knowhow/lazy-load`) owns the "cache the load, but never cache a rejection"
    // fix — Phase 2's own reused primitive (docs/plans/plan-code-ast-analysis.md Phase 2: "the
    // same fix already extracted after embedding/'s and reranking/'s ONNX-pipeline lazy-loads
    // independently drifted"). `Parser.init()` (the WASM runtime bootstrap) is itself memoized
    // the same way, once, shared by every language's own lazy grammar loader below.
    this.ensureRuntimeInitialized = lazyAsync(() => Parser.init());

    this.loaders = {
      typescript: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const [tsLanguage, tsxLanguage] = await Promise.all([
          Language.load(require.resolve("tree-sitter-typescript/tree-sitter-typescript.wasm")),
          Language.load(require.resolve("tree-sitter-typescript/tree-sitter-tsx.wasm")),
        ]);
        this.typescriptGrammars = {
          ts: buildGrammarSet(tsLanguage, TS_DECLARATIONS_QUERY, TS_CALLS_QUERY, TS_IMPORTS_QUERY, extractTypeScriptDeclarations, extractGenericCalls, extractTypeScriptImports),
          tsx: buildGrammarSet(tsxLanguage, TS_DECLARATIONS_QUERY, TS_CALLS_QUERY, TS_IMPORTS_QUERY, extractTypeScriptDeclarations, extractGenericCalls, extractTypeScriptImports),
        };
      }),
      php: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-php/tree-sitter-php.wasm"));
        this.phpGrammar = buildGrammarSet(language, PHP_DECLARATIONS_QUERY, PHP_CALLS_QUERY, PHP_IMPORTS_QUERY, extractPhpDeclarations, extractPhpCalls, extractPhpImports);
      }),
      go: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-go/tree-sitter-go.wasm"));
        this.goGrammar = buildGrammarSet(language, GO_DECLARATIONS_QUERY, GO_CALLS_QUERY, GO_IMPORTS_QUERY, extractGoDeclarations, extractGoCalls, extractGoImports);
      }),
      python: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-python/tree-sitter-python.wasm"));
        this.pythonGrammar = buildGrammarSet(language, PYTHON_DECLARATIONS_QUERY, PYTHON_CALLS_QUERY, PYTHON_IMPORTS_QUERY, extractPythonDeclarations, extractPythonCalls, extractPythonImports);
      }),
      // Tier 2 (Phase 6) — same lazy-load mechanism, no imports query for any of these (see
      // LanguageGrammarSet's own comment and each queries/<lang>.ts file's header).
      ruby: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-ruby/tree-sitter-ruby.wasm"));
        this.rubyGrammar = buildGrammarSet(language, RUBY_DECLARATIONS_QUERY, RUBY_CALLS_QUERY, undefined, extractRubyDeclarations, extractGenericCalls, undefined);
      }),
      java: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-java/tree-sitter-java.wasm"));
        this.javaGrammar = buildGrammarSet(language, JAVA_DECLARATIONS_QUERY, JAVA_CALLS_QUERY, JAVA_IMPORTS_QUERY, extractJavaDeclarations, extractJavaCalls, extractJavaImports);
      }),
      rust: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-rust/tree-sitter-rust.wasm"));
        this.rustGrammar = buildGrammarSet(language, RUST_DECLARATIONS_QUERY, RUST_CALLS_QUERY, undefined, extractRustDeclarations, extractGenericCalls, undefined);
      }),
      c: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-c/tree-sitter-c.wasm"));
        this.cGrammar = buildGrammarSet(language, C_DECLARATIONS_QUERY, C_CALLS_QUERY, undefined, extractCDeclarations, extractGenericCalls, undefined);
      }),
      cpp: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        const language = await Language.load(require.resolve("tree-sitter-cpp/tree-sitter-cpp.wasm"));
        this.cppGrammar = buildGrammarSet(language, CPP_DECLARATIONS_QUERY, CPP_CALLS_QUERY, undefined, extractCppDeclarations, extractGenericCalls, undefined);
      }),
      csharp: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        // Package name (tree-sitter-c-sharp) and .wasm filename (tree-sitter-c_sharp.wasm) differ
        // by separator — an upstream naming quirk of this specific npm package (csharp.ts's own
        // header comment), not a typo here.
        const language = await Language.load(require.resolve("tree-sitter-c-sharp/tree-sitter-c_sharp.wasm"));
        this.csharpGrammar = buildGrammarSet(language, CSHARP_DECLARATIONS_QUERY, CSHARP_CALLS_QUERY, undefined, extractCsharpDeclarations, extractGenericCalls, undefined);
      }),
      kotlin: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        // `@tree-sitter-grammars/tree-sitter-kotlin`, NOT the plain `tree-sitter-kotlin` package
        // — see kotlin.ts's own header comment for why (the plain package ships no `.wasm`).
        const language = await Language.load(require.resolve("@tree-sitter-grammars/tree-sitter-kotlin/tree-sitter-kotlin.wasm"));
        this.kotlinGrammar = buildGrammarSet(language, KOTLIN_DECLARATIONS_QUERY, KOTLIN_CALLS_QUERY, KOTLIN_IMPORTS_QUERY, extractKotlinDeclarations, extractKotlinCalls, extractKotlinImports);
      }),
      swift: lazyAsync(async () => {
        await this.ensureRuntimeInitialized();
        // `tree-sitter-wasms`'s bundled Swift grammar, NOT a single-language `tree-sitter-swift`
        // package — see swift.ts's own header comment for why (no legitimate single-language
        // Swift-WASM package exists on npm at the time this was written).
        const language = await Language.load(require.resolve("tree-sitter-wasms/out/tree-sitter-swift.wasm"));
        this.swiftGrammar = buildGrammarSet(language, SWIFT_DECLARATIONS_QUERY, SWIFT_CALLS_QUERY, undefined, extractSwiftDeclarations, extractGenericCalls, undefined);
      }),
    };
  }

  supports(language: string): boolean {
    return normalizeLanguage(language) !== undefined;
  }

  /** Async grammar warmup — deliberately NOT part of the `CodeParser` port (ports.ts's
   *  `parseFile` is synchronous by design, matching `DefaultChunker`'s own `Chunker.chunk`
   *  port). A caller (a composition root, or this file's own tests) must `await` this for a
   *  given language before the first `parseFile` call for that language; `parseFile` throws a
   *  clear, named error otherwise (a genuine programming error, per ports.ts's own "only a
   *  programming error... throws"). Memoized via `lazyAsync`, so calling this more than once, or
   *  concurrently, for the same language is always safe and only ever loads the grammar once. */
  async preloadLanguage(language: string): Promise<void> {
    const family = normalizeLanguage(language);
    if (!family) {
      throw new Error(`TreeSitterCodeParser.preloadLanguage: unsupported language "${language}"`);
    }
    await this.loaders[family]();
  }

  parseFile(input: { content: string; language: string; path: string; repo: string; branch: string; timeoutMicros: number }): CodeFileAnalysis | null {
    const { content, language, path, repo, branch, timeoutMicros } = input;

    // Language validation runs BEFORE the size guard below: an unsupported language is a genuine
    // caller/programming error (per this class's own port-level contract — "only a programming
    // error... throws") and must always throw, even for an oversized file. Checking size first
    // would silently swallow that caller bug as an ordinary "guard-size" rejection instead.
    const family = normalizeLanguage(language);
    if (!family) {
      throw new Error(`TreeSitterCodeParser.parseFile: unsupported language "${language}" — check supports() first`);
    }

    // (a) byte/line pre-check — rejects before any parse attempt.
    const byteLength = Buffer.byteLength(content, "utf8");
    const lineCount = content === "" ? 0 : content.split("\n").length;
    if (byteLength > this.guards.maxFileBytes || lineCount > this.guards.maxFileLines) {
      this.onParseFailure("guard-size", { path, language });
      return null;
    }
    const grammarSet = this.resolveGrammarSet(family, path);
    if (!grammarSet) {
      throw new Error(
        `TreeSitterCodeParser.parseFile: grammar for language "${language}" is not loaded yet — ` +
          `await preloadLanguage("${language}") before calling parseFile()`,
      );
    }

    const parser = new Parser();
    parser.setLanguage(grammarSet.language);

    const timeoutMs = timeoutMicros / 1000;
    const startedAt = performance.now();

    try {
      // (c) parse timeout guard — see this file's header comment for why this uses
      // `progressCallback` (a real, working, native in-parser cancellation check) rather than
      // the plan's originally-named `setTimeoutMicros` (confirmed broken in the pinned
      // dependency version). Checked cooperatively from INSIDE the WASM parse loop, not via a
      // setTimeout/Promise.race wrapper around the synchronous `parse()` call — see the header
      // comment for the measured proof this actually preempts a long parse.
      const tree = parser.parse(content, null, {
        progressCallback: () => performance.now() - startedAt >= timeoutMs,
      });

      if (tree === null) {
        this.onParseFailure("guard-timeout", { path, language });
        return null;
      }

      try {
        // (b) node-count guard — `rootNode.descendantCount` is web-tree-sitter's own count of
        // the already-produced tree, not a separate manually-walked mechanism (Phase 2: "is what
        // this counts against, not a separate mechanism"). Checked before any query/walk work.
        if (tree.rootNode.descendantCount > this.guards.maxNodeCount) {
          this.onParseFailure("guard-node-count", { path, language });
          return null;
        }

        if (tree.rootNode.hasError) {
          this.onParseFailure("syntax-error", { path, language });
          return null;
        }

        const declarations = grammarSet.extractDeclarations(grammarSet.declarationsQuery.matches(tree.rootNode));
        const calls = grammarSet.extractCalls(grammarSet.callsQuery.matches(tree.rootNode));
        // Tier 2 grammar sets carry no importsQuery/extractImports (see LanguageGrammarSet's own
        // comment) — such a file's imports are always [], never an error.
        const rawImports =
          grammarSet.importsQuery && grammarSet.extractImports ? grammarSet.extractImports(grammarSet.importsQuery.matches(tree.rootNode)) : [];

        return assembleAnalysis(declarations, calls, rawImports, content, path, repo, branch);
      } finally {
        tree.delete();
      }
    } finally {
      parser.delete();
    }
  }

  private resolveGrammarSet(family: SupportedFamily, path: string): LanguageGrammarSet | undefined {
    if (family === "typescript") {
      if (!this.typescriptGrammars) return undefined;
      return isJsxLikePath(path) ? this.typescriptGrammars.tsx : this.typescriptGrammars.ts;
    }
    if (family === "php") return this.phpGrammar;
    if (family === "go") return this.goGrammar;
    if (family === "python") return this.pythonGrammar;
    // Tier 2 (Phase 6).
    if (family === "ruby") return this.rubyGrammar;
    if (family === "java") return this.javaGrammar;
    if (family === "rust") return this.rustGrammar;
    if (family === "c") return this.cGrammar;
    if (family === "cpp") return this.cppGrammar;
    if (family === "csharp") return this.csharpGrammar;
    if (family === "kotlin") return this.kotlinGrammar;
    if (family === "swift") return this.swiftGrammar;
    // Exhaustiveness check, not a runtime-reachable branch: if `SupportedFamily` ever gains a
    // member without a matching `if` above, this line fails to COMPILE (not silently falls
    // through to whichever grammar happened to be last) — the previous unconditional
    // `return this.csharpGrammar` catch-all here silently returned the wrong grammar for any
    // language the branches above didn't cover.
    const exhaustive: never = family;
    throw new Error(`TreeSitterCodeParser.resolveGrammarSet: unhandled language family "${exhaustive}"`);
  }
}

function buildGrammarSet(
  language: Language,
  declarations: string,
  calls: string,
  imports: string | undefined,
  extractDeclarations: (matches: QueryMatch[]) => RawDeclaration[],
  extractCalls: (matches: QueryMatch[]) => RawCall[],
  extractImports: ((matches: QueryMatch[]) => RawImport[]) | undefined,
): LanguageGrammarSet {
  return {
    language,
    declarationsQuery: new Query(language, declarations),
    callsQuery: new Query(language, calls),
    importsQuery: imports !== undefined ? new Query(language, imports) : undefined,
    extractDeclarations,
    extractCalls,
    extractImports,
  };
}
