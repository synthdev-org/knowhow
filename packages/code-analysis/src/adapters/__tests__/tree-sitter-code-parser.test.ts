// Unit tests (majority, per rule-testing.md's testing-pyramid rule) for TreeSitterCodeParser —
// per docs/plans/plan-code-ast-analysis.md's Phase 2 "Tests" subsection. Loads the REAL
// web-tree-sitter WASM runtime and the real Tier 1 grammar packages directly (no fakes/mocks):
// the same "unit test that happens to use a real, local, in-process, no-network dependency"
// judgment call this package's own ../queries/*.test.ts files already make (see e.g.
// typescript.test.ts's header comment) — every .wasm file ships inside its npm package, so this
// stays fast/deterministic/offline. A SEPARATE, genuinely "realistic, un-trimmed source file per
// language" integration test lives in tree-sitter-code-parser.integration.test.ts, per Phase 2's
// own Tests subsection distinguishing the two.
//
// Reuses the four languages' existing ../queries/__fixtures__/ fixtures (already exercised and
// documented by ../queries/*.test.ts) rather than inventing parallel ones, so this file's
// expected `CodeFileAnalysis` values are independently re-derivable from the same source text —
// exact expected `content` substrings are located in the loaded fixture text via literal anchor
// strings (`indexOf`/`slice`) rather than hand-retyped as long literals, to avoid transcription
// drift while still asserting exact values.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import type { CodeFileAnalysis } from "../../domain/dtos.js";
import { CODE_PARSER_GUARD_DEFAULTS, DEFAULT_TIMEOUT_MICROS, TreeSitterCodeParser, type CodeParseFailureReason } from "../tree-sitter-code-parser.js";

function loadFixture(language: string, name: string): string {
  return readFileSync(fileURLToPath(new URL(`../queries/__fixtures__/${language}/${name}`, import.meta.url)), "utf8");
}

/** Index of the SECOND-to-last occurrence of `needle` in `haystack` — used below to find "the
 *  last method's own closing brace" (as opposed to `lastIndexOf`, which would find the
 *  enclosing class's own trailing closing brace instead, since the class is always the
 *  outermost/last-closing declaration in these fixtures). */
function secondToLastIndexOf(haystack: string, needle: string): number {
  const last = haystack.lastIndexOf(needle);
  return haystack.lastIndexOf(needle, last - 1);
}

const REPO = "acme/repo";
const BRANCH = "main";
const GENEROUS_TIMEOUT_MICROS = DEFAULT_TIMEOUT_MICROS;

describe("TreeSitterCodeParser", () => {
  let parser: TreeSitterCodeParser;

  beforeAll(async () => {
    parser = new TreeSitterCodeParser();
    await Promise.all([
      parser.preloadLanguage("typescript"),
      parser.preloadLanguage("php"),
      parser.preloadLanguage("go"),
      parser.preloadLanguage("python"),
      parser.preloadLanguage("ruby"),
      parser.preloadLanguage("java"),
      parser.preloadLanguage("rust"),
      parser.preloadLanguage("c"),
      parser.preloadLanguage("cpp"),
      parser.preloadLanguage("csharp"),
      parser.preloadLanguage("kotlin"),
      parser.preloadLanguage("swift"),
    ]);
  });

  describe("supports()", () => {
    it("returns true for every Tier 1 language, including the javascript/typescript pairing", () => {
      expect(parser.supports("typescript")).toBe(true);
      expect(parser.supports("javascript")).toBe(true);
      expect(parser.supports("php")).toBe(true);
      expect(parser.supports("go")).toBe(true);
      expect(parser.supports("python")).toBe(true);
    });

    // docs/plans/plan-code-ast-analysis.md Phase 6 — Tier 2 languages ship intra-file
    // extraction only (see the tier-boundary test in
    // typescript-cross-file-resolver.test.ts: no CrossFileResolver is ever registered for any
    // of these, structurally, not merely by omission here).
    it("returns true for every shipped Tier 2 language", () => {
      expect(parser.supports("ruby")).toBe(true);
      expect(parser.supports("java")).toBe(true);
      expect(parser.supports("rust")).toBe(true);
      expect(parser.supports("c")).toBe(true);
      expect(parser.supports("cpp")).toBe(true);
      expect(parser.supports("csharp")).toBe(true);
      expect(parser.supports("kotlin")).toBe(true);
      expect(parser.supports("swift")).toBe(true);
    });

    it("returns false for a language with no Tier 1/2 parser yet", () => {
      expect(parser.supports("cobol")).toBe(false);
    });
  });

  describe("preload contract — parseFile is a programming error without it", () => {
    it("throws for a language never preloaded, even though supports() is true", () => {
      const freshParser = new TreeSitterCodeParser();
      expect(() =>
        freshParser.parseFile({
          content: "function f() {}",
          language: "typescript",
          path: "f.ts",
          repo: REPO,
          branch: BRANCH,
          timeoutMicros: GENEROUS_TIMEOUT_MICROS,
        }),
      ).toThrow(/not loaded yet/);
    });

    it("throws for a language supports() itself rejects", () => {
      expect(() =>
        parser.parseFile({
          content: "print 1",
          language: "cobol",
          path: "f.cbl",
          repo: REPO,
          branch: BRANCH,
          timeoutMicros: GENEROUS_TIMEOUT_MICROS,
        }),
      ).toThrow(/unsupported language/);
    });
  });

  describe("TypeScript — calculator.ts (top-level function, class+method, same-file call, imports)", () => {
    const content = loadFixture("typescript", "calculator.ts");
    let result: CodeFileAnalysis | null;

    beforeAll(() => {
      result = parser.parseFile({ content, language: "typescript", path: "calculator.ts", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });
    });

    it("returns the exact expected CodeFileAnalysis", () => {
      const preamble = content.slice(0, content.indexOf("export function double")).trim();
      const doubleText = content.slice(content.indexOf("export function double"), content.indexOf("export class Calculator")).trim();
      const classText = content.slice(content.indexOf("export class Calculator")).trim();
      const constructorText = content.slice(content.indexOf("constructor(base: number)"), content.indexOf("  add(x: number)")).trim();
      const addText = content.slice(content.indexOf("  add(x: number)"), secondToLastIndexOf(content, "}") + 1).trim();

      const qn = (suffix: string) => `${REPO}:${BRANCH}:calculator.ts#${suffix}`;

      expect(result).toEqual({
        units: [
          { content: preamble },
          { content: doubleText, symbol: { kind: "function", name: "double", qualifiedName: qn("double"), localCalls: [] } },
          { content: classText, symbol: { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] } },
          { content: constructorText, symbol: { kind: "method", name: "constructor", qualifiedName: qn("Calculator.constructor"), localCalls: [] } },
          { content: addText, symbol: { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: ["double"] } },
        ],
        imports: [
          { importedName: "hu", fromModule: "./utils", usedBy: [] },
          { importedName: "DefaultThing", fromModule: "./default-thing", usedBy: [] },
        ],
      });
    });

    it("produces a correctly dotted qualifiedName for a method nested inside a class", () => {
      const addUnit = result!.units.find((u) => u.symbol?.name === "add");
      expect(addUnit!.symbol!.qualifiedName).toBe(`${REPO}:${BRANCH}:calculator.ts#Calculator.add`);
    });
  });

  describe("TypeScript — shapes.ts (interface/type declarations, namespace + multi-named imports, member call)", () => {
    it("returns interface/type/function declarations with no localCalls/usedBy relationships invented for a qualified member call", () => {
      const content = loadFixture("typescript", "shapes.ts");
      const result = parser.parseFile({ content, language: "typescript", path: "shapes.ts", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);
      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name }))).toEqual([
        { kind: "interface", name: "Shape" },
        { kind: "type", name: "Point" },
        { kind: "function", name: "circleArea" },
      ]);

      // circleArea calls geometry.circle(radius, PI) — a member call whose bare callee "circle"
      // matches neither a declared symbol name nor the namespace import's own local name
      // ("geometry"), so it's silently dropped, never invented as a relationship (Phase 2).
      const circleArea = symbols.find((s) => s!.name === "circleArea")!;
      expect(circleArea.localCalls).toEqual([]);
      expect(result!.imports).toEqual([
        { importedName: "geometry", fromModule: "./geometry", usedBy: [] },
        { importedName: "PI", fromModule: "./constants", usedBy: [] },
        { importedName: "tau", fromModule: "./constants", usedBy: [] },
      ]);
    });
  });

  describe("PHP — class.php (class+methods, same-file $this-> call)", () => {
    it("returns the exact expected CodeFileAnalysis", () => {
      const content = loadFixture("php", "class.php");
      const result = parser.parseFile({ content, language: "php", path: "class.php", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const classText = content.slice(content.indexOf("class Calculator")).trim();
      const addText = content.slice(content.indexOf("public function add"), content.indexOf("public function sum")).trim();
      const sumText = content.slice(content.indexOf("public function sum"), secondToLastIndexOf(content, "}") + 1).trim();

      const qn = (suffix: string) => `${REPO}:${BRANCH}:class.php#${suffix}`;

      expect(result).toEqual({
        units: [
          { content: "<?php" },
          { content: classText, symbol: { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] } },
          { content: addText, symbol: { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: [] } },
          { content: sumText, symbol: { kind: "method", name: "sum", qualifiedName: qn("Calculator.sum"), localCalls: ["add"] } },
        ],
        imports: [],
      });
    });
  });

  describe("PHP — import.php (namespace use imports, aliased)", () => {
    it("resolves aliased importedName over the bare local segment", () => {
      const content = loadFixture("php", "import.php");
      const result = parser.parseFile({ content, language: "php", path: "import.php", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      expect(result!.imports).toEqual([
        { importedName: "PaymentGateway", fromModule: "App\\Payments\\PaymentGateway", usedBy: [] },
        { importedName: "PaymentError", fromModule: "App\\Payments\\Exceptions\\PaymentFailedException", usedBy: [] },
      ]);
    });
  });

  describe("PHP — calls.php (duplicate calls to the same declared symbol preserve multiplicity)", () => {
    it("records localCalls once per call-expression occurrence, not deduplicated", () => {
      const content = loadFixture("php", "calls.php");
      const result = parser.parseFile({ content, language: "php", path: "calls.php", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const quadruple = result!.units.find((u) => u.symbol?.name === "quadruple")!;
      expect(quadruple.symbol!.localCalls).toEqual(["double", "double"]);
    });
  });

  describe("Go — service.go (struct+pointer-receiver method, local call, unaliased import)", () => {
    it("returns the exact expected CodeFileAnalysis, including the 'type' keyword restored to struct content", () => {
      const content = loadFixture("go", "service.go");
      const result = parser.parseFile({ content, language: "go", path: "service.go", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const preamble = content.slice(0, content.indexOf("type Greeter")).trim();
      const greeterText = content.slice(content.indexOf("type Greeter"), content.indexOf("// Greet returns")).trim();
      const greetText = content.slice(content.indexOf("func (g *Greeter) Greet"), content.indexOf("// formatGreeting builds")).trim();
      const formatGreetingText = content.slice(content.indexOf("func formatGreeting")).trim();

      const qn = (suffix: string) => `${REPO}:${BRANCH}:service.go#${suffix}`;

      expect(result).toEqual({
        units: [
          { content: preamble },
          { content: greeterText, symbol: { kind: "class", name: "Greeter", qualifiedName: qn("Greeter"), localCalls: [] } },
          { content: greetText, symbol: { kind: "method", name: "Greet", qualifiedName: qn("Greeter.Greet"), localCalls: ["formatGreeting"] } },
          { content: formatGreetingText, symbol: { kind: "function", name: "formatGreeting", qualifiedName: qn("formatGreeting"), localCalls: [] } },
        ],
        // fmt.Sprintf's own package qualifier ("fmt") now correctly attributes usage to the
        // import — fixed gap: the bare trailing callee ("Sprintf") alone never matched the
        // import's own bound name ("fmt"), so this used to stay [] (see RawCall.qualifier's own
        // doc comment in tree-sitter-code-parser.ts).
        imports: [{ importedName: "fmt", fromModule: "fmt", usedBy: [qn("formatGreeting")] }],
      });
    });
  });

  describe("Go — mathutil.go (interface, plain type, value-receiver method, aliased+blank imports)", () => {
    it("returns the exact expected CodeFileAnalysis", () => {
      const content = loadFixture("go", "mathutil.go");
      const result = parser.parseFile({ content, language: "go", path: "mathutil.go", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);
      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName }))).toEqual([
        { kind: "interface", name: "Number", qualifiedName: `${REPO}:${BRANCH}:mathutil.go#Number` },
        { kind: "type", name: "Rounding", qualifiedName: `${REPO}:${BRANCH}:mathutil.go#Rounding` },
        { kind: "class", name: "Accumulator", qualifiedName: `${REPO}:${BRANCH}:mathutil.go#Accumulator` },
        { kind: "method", name: "Add", qualifiedName: `${REPO}:${BRANCH}:mathutil.go#Accumulator.Add` },
        { kind: "function", name: "roundTo2", qualifiedName: `${REPO}:${BRANCH}:mathutil.go#roundTo2` },
      ]);

      const add = symbols.find((s) => s!.name === "Add")!;
      expect(add.localCalls).toEqual(["roundTo2"]);
      const roundTo2 = symbols.find((s) => s!.name === "roundTo2")!;
      // Round() is a selector call on the aliased "m" package — its bare trailing callee
      // ("Round") matches neither a declared symbol nor any import's own local name, so it never
      // contributes to localCalls; the call's own qualifier ("m") is what attributes usage to the
      // import instead (below), not the callee.
      expect(roundTo2.localCalls).toEqual([]);

      expect(result!.imports).toEqual([
        // m.Round's own qualifier ("m") now correctly attributes usage to the aliased import —
        // fixed gap, see RawCall.qualifier's own doc comment in tree-sitter-code-parser.ts.
        { importedName: "m", fromModule: "math", usedBy: [`${REPO}:${BRANCH}:mathutil.go#roundTo2`] },
        { importedName: "_", fromModule: "embed", usedBy: [] },
      ]);

      // Struct/interface/type content includes the restored "type" keyword, not just the bare
      // type_spec text (widenGoTypeSpec).
      const accumulatorUnit = result!.units.find((u) => u.symbol?.name === "Accumulator")!;
      expect(accumulatorUnit.content.startsWith("type Accumulator struct")).toBe(true);
    });
  });

  describe("Python — module_level.py (top-level functions, same-file call, import forms)", () => {
    it("returns the exact expected CodeFileAnalysis", () => {
      const content = loadFixture("python", "module_level.py");
      const result = parser.parseFile({ content, language: "python", path: "module_level.py", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const preamble = content.slice(0, content.indexOf("def helper")).trim();
      const helperText = content.slice(content.indexOf("def helper"), content.indexOf("def calculate")).trim();
      const calculateText = content.slice(content.indexOf("def calculate")).trim();

      const qn = (suffix: string) => `${REPO}:${BRANCH}:module_level.py#${suffix}`;

      expect(result).toEqual({
        units: [
          { content: preamble },
          { content: helperText, symbol: { kind: "function", name: "helper", qualifiedName: qn("helper"), localCalls: [] } },
          { content: calculateText, symbol: { kind: "function", name: "calculate", qualifiedName: qn("calculate"), localCalls: ["helper"] } },
        ],
        imports: [
          { importedName: "os", fromModule: "os", usedBy: [] },
          { importedName: "osp", fromModule: "os.path", usedBy: [] },
          { importedName: "OrderedDict", fromModule: "collections", usedBy: [] },
          { importedName: "Opt", fromModule: "typing", usedBy: [] },
        ],
      });
    });
  });

  describe("Python — class_with_method.py (nested method, no leading preamble)", () => {
    it("returns the exact expected CodeFileAnalysis, with no preamble unit when the file starts with a declaration", () => {
      const content = loadFixture("python", "class_with_method.py");
      const result = parser.parseFile({ content, language: "python", path: "class_with_method.py", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      // The class declaration's OWN node text spans the whole class body, methods included —
      // same "content = the full declaration node's own text" contract every language follows.
      const classText = content.trim();
      const addText = content.slice(content.indexOf("def add("), content.indexOf("def add_and_double")).trim();
      const addAndDoubleText = content.slice(content.indexOf("def add_and_double")).trim();

      const qn = (suffix: string) => `${REPO}:${BRANCH}:class_with_method.py#${suffix}`;

      expect(result).toEqual({
        units: [
          { content: classText, symbol: { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] } },
          { content: addText, symbol: { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: [] } },
          { content: addAndDoubleText, symbol: { kind: "method", name: "add_and_double", qualifiedName: qn("Calculator.add_and_double"), localCalls: ["add"] } },
        ],
        imports: [],
      });
    });
  });

  // Tier 2 languages (docs/plans/plan-code-ast-analysis.md Phase 6) — intra-file extraction only.
  // Each block below proves AC #7's core claim directly at the parser level (an integration-level
  // proof of the same claim, end to end through the real ingest/resolution pipeline, lives in
  // packages/indexing/src/app/tier2-language-boundary.integration.test.ts): two functions in one
  // file where one calls the other produce both a symbol per function/method AND a `calls`-style
  // `localCalls` edge between them. `imports` is always `[]` for every Tier 2 language — no
  // language in this section ships an imports query (see each queries/<lang>.ts file's own header
  // comment for why).

  describe("Ruby (Tier 2) — calculator.rb (module+class+methods, uniform 'method' kind, top-level def)", () => {
    it("returns the exact expected symbols and localCalls, with imports always []", () => {
      const content = loadFixture("ruby", "calculator.rb");
      const result = parser.parseFile({ content, language: "ruby", path: "calculator.rb", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:calculator.rb#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "class", name: "Payments", qualifiedName: qn("Payments"), localCalls: [] },
        { kind: "class", name: "Calculator", qualifiedName: qn("Payments.Calculator"), localCalls: [] },
        { kind: "method", name: "add", qualifiedName: qn("Payments.Calculator.add"), localCalls: [] },
        // "helper" is a top-level def, but declaredNames matching is flat (no scope tracking) —
        // add_and_double calling both "add" (its own sibling method) and "helper" (a top-level
        // def) both count as localCalls, same as every other Tier 1/2 language's assembly.
        { kind: "method", name: "add_and_double", qualifiedName: qn("Payments.Calculator.add_and_double"), localCalls: ["add", "helper"] },
        { kind: "method", name: "helper", qualifiedName: qn("helper"), localCalls: [] },
      ]);
      expect(result!.imports).toEqual([]);
    });
  });

  describe("Java — Calculator.java (class+interface+methods, generic ancestor-containment qualifiedName, imports/qualified calls per Phase 9)", () => {
    it("returns the exact expected symbols, localCalls, and imports", () => {
      const content = loadFixture("java", "Calculator.java");
      const result = parser.parseFile({ content, language: "java", path: "Calculator.java", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:Calculator.java#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] },
        { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: [] },
        // Helper.doubleIt(sum)'s qualifier "Helper" matches no import (only "List" is imported)
        // and its bare callee "doubleIt" matches no declared symbol either, so it's silently
        // dropped — only "add" is a localCall (docs/plans/plan-extend-graph.md Phase 9: adding an
        // imports query doesn't change this file's own localCalls, since Helper is same-package,
        // never imported).
        { kind: "method", name: "addAndDouble", qualifiedName: qn("Calculator.addAndDouble"), localCalls: ["add"] },
        { kind: "interface", name: "Shape", qualifiedName: qn("Shape"), localCalls: [] },
        { kind: "method", name: "area", qualifiedName: qn("Shape.area"), localCalls: [] },
      ]);
      // "List" (from `import java.util.List;`) is never referenced by bare name anywhere in this
      // fixture, so its usedBy stays empty — present in `imports` regardless (every raw import is
      // reported, per assembleAnalysis's own contract), not silently omitted.
      expect(result!.imports).toEqual([{ importedName: "List", fromModule: "java.util.List", usedBy: [] }]);
    });
  });

  describe("Rust (Tier 2) — calculator.rs (struct+impl+trait, explicitEnclosingName for impl-block methods)", () => {
    it("returns the exact expected symbols and localCalls, with imports always []", () => {
      const content = loadFixture("rust", "calculator.rs");
      const result = parser.parseFile({ content, language: "rust", path: "calculator.rs", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:calculator.rs#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "function", name: "helper", qualifiedName: qn("helper"), localCalls: [] },
        { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] },
        { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: [] },
        { kind: "method", name: "add_and_double", qualifiedName: qn("Calculator.add_and_double"), localCalls: ["add", "helper"] },
        { kind: "interface", name: "Shape", qualifiedName: qn("Shape"), localCalls: [] },
      ]);
      expect(result!.imports).toEqual([]);
    });
  });

  describe("C (Tier 2) — calculator.c (two top-level functions, struct-as-class, no methods/interfaces)", () => {
    it("returns the exact expected symbols and localCalls, with imports always []", () => {
      const content = loadFixture("c", "calculator.c");
      const result = parser.parseFile({ content, language: "c", path: "calculator.c", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:calculator.c#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "function", name: "helper", qualifiedName: qn("helper"), localCalls: [] },
        { kind: "function", name: "calculate", qualifiedName: qn("calculate"), localCalls: ["helper"] },
        { kind: "class", name: "Point", qualifiedName: qn("Point"), localCalls: [] },
      ]);
      expect(result!.imports).toEqual([]);
    });
  });

  describe("C++ (Tier 2) — calculator.cpp (free function + class w/ in-class methods, identifier vs field_identifier disambiguation)", () => {
    it("returns the exact expected symbols and localCalls, with imports always []", () => {
      const content = loadFixture("cpp", "calculator.cpp");
      const result = parser.parseFile({ content, language: "cpp", path: "calculator.cpp", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:calculator.cpp#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "function", name: "helper", qualifiedName: qn("helper"), localCalls: [] },
        { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] },
        { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: [] },
        { kind: "method", name: "addAndDouble", qualifiedName: qn("Calculator.addAndDouble"), localCalls: ["add", "helper"] },
        { kind: "class", name: "Point", qualifiedName: qn("Point"), localCalls: [] },
      ]);
      expect(result!.imports).toEqual([]);
    });
  });

  describe("C# (Tier 2) — Calculator.cs (namespaced class+interface, namespace itself not a declaration)", () => {
    it("returns the exact expected symbols and localCalls, with imports always []", () => {
      const content = loadFixture("csharp", "Calculator.cs");
      const result = parser.parseFile({ content, language: "csharp", path: "Calculator.cs", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:Calculator.cs#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] },
        { kind: "method", name: "Add", qualifiedName: qn("Calculator.Add"), localCalls: [] },
        { kind: "method", name: "AddAndDouble", qualifiedName: qn("Calculator.AddAndDouble"), localCalls: ["Add"] },
        { kind: "interface", name: "IShape", qualifiedName: qn("IShape"), localCalls: [] },
        { kind: "method", name: "Area", qualifiedName: qn("IShape.Area"), localCalls: [] },
      ]);
      expect(result!.imports).toEqual([]);
    });
  });

  describe("Kotlin — Calculator.kt (top-level function, class+methods, interface+abstract method, object+method, imports per Phase 9)", () => {
    it("returns the exact expected symbols, localCalls, and imports", () => {
      const content = loadFixture("kotlin", "Calculator.kt");
      const result = parser.parseFile({ content, language: "kotlin", path: "Calculator.kt", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:Calculator.kt#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "function", name: "helper", qualifiedName: qn("helper"), localCalls: [] },
        { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] },
        { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: [] },
        { kind: "method", name: "addAndDouble", qualifiedName: qn("Calculator.addAndDouble"), localCalls: ["add", "helper"] },
        // interface Shape reports as kind 'class' (kotlin.ts's own documented limitation).
        { kind: "class", name: "Shape", qualifiedName: qn("Shape"), localCalls: [] },
        { kind: "method", name: "area", qualifiedName: qn("Shape.area"), localCalls: [] },
        // object Utils reports as kind 'class' too (kotlin.ts's own documented limitation).
        { kind: "class", name: "Utils", qualifiedName: qn("Utils"), localCalls: [] },
        { kind: "method", name: "ping", qualifiedName: qn("Utils.ping"), localCalls: [] },
      ]);
      // "Helper" (from `import com.example.util.Helper`) is never referenced by bare name
      // anywhere in this fixture (the call is to the top-level `helper` function, a different,
      // lowercase name), so its usedBy stays empty — present in `imports` regardless.
      expect(result!.imports).toEqual([{ importedName: "Helper", fromModule: "com.example.util.Helper", usedBy: [] }]);
    });
  });

  describe("Swift (Tier 2) — Calculator.swift (top-level function, class+methods, struct, protocol)", () => {
    it("returns the exact expected symbols and localCalls, with imports always []", () => {
      const content = loadFixture("swift", "Calculator.swift");
      const result = parser.parseFile({ content, language: "swift", path: "Calculator.swift", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      const qn = (suffix: string) => `${REPO}:${BRANCH}:Calculator.swift#${suffix}`;
      const symbols = result!.units.map((u) => u.symbol).filter((s) => s !== undefined);

      expect(symbols.map((s) => ({ kind: s!.kind, name: s!.name, qualifiedName: s!.qualifiedName, localCalls: s!.localCalls }))).toEqual([
        { kind: "function", name: "helper", qualifiedName: qn("helper"), localCalls: [] },
        { kind: "class", name: "Calculator", qualifiedName: qn("Calculator"), localCalls: [] },
        { kind: "method", name: "add", qualifiedName: qn("Calculator.add"), localCalls: [] },
        { kind: "method", name: "addAndDouble", qualifiedName: qn("Calculator.addAndDouble"), localCalls: ["add", "helper"] },
        // struct Point reports as kind 'class' (swift.ts's own documented limitation).
        { kind: "class", name: "Point", qualifiedName: qn("Point"), localCalls: [] },
        { kind: "interface", name: "Shape", qualifiedName: qn("Shape"), localCalls: [] },
      ]);
      expect(result!.imports).toEqual([]);
    });
  });

  describe("Decision 4 collision-avoidance — two same-named symbols in different fixture files get different qualifiedNames", () => {
    it("TS Calculator.add and PHP Calculator.add share an identical bare/dotted suffix but differ by repo:branch:path prefix", () => {
      const tsResult = parser.parseFile({
        content: loadFixture("typescript", "calculator.ts"),
        language: "typescript",
        path: "calculator.ts",
        repo: REPO,
        branch: BRANCH,
        timeoutMicros: GENEROUS_TIMEOUT_MICROS,
      });
      const phpResult = parser.parseFile({
        content: loadFixture("php", "class.php"),
        language: "php",
        path: "class.php",
        repo: REPO,
        branch: BRANCH,
        timeoutMicros: GENEROUS_TIMEOUT_MICROS,
      });

      const tsAdd = tsResult!.units.find((u) => u.symbol?.name === "add")!.symbol!;
      const phpAdd = phpResult!.units.find((u) => u.symbol?.name === "add")!.symbol!;

      expect(tsAdd.qualifiedName.endsWith("#Calculator.add")).toBe(true);
      expect(phpAdd.qualifiedName.endsWith("#Calculator.add")).toBe(true);
      expect(tsAdd.qualifiedName).not.toBe(phpAdd.qualifiedName);
    });
  });

  describe("multi-level nesting — depth beyond one level still concatenates with '.'", () => {
    it("builds a full multi-level dotted qualifiedName for a class declared inside a method inside another class (TypeScript has no directly-nested class-in-class syntax, but this is the realistic shape multi-level lexical nesting takes)", () => {
      const content = `
export class Outer {
  inner() {
    class Inner {
      method() {
        return 1;
      }
    }
    return Inner;
  }
}
`;
      const result = parser.parseFile({ content, language: "typescript", path: "nested.ts", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });
      const method = result!.units.find((u) => u.symbol?.name === "method")!.symbol!;
      // Ancestor-chain walk collects EVERY enclosing declaration, not just the nearest one:
      // method <- Inner <- inner <- Outer.
      expect(method.qualifiedName).toBe(`${REPO}:${BRANCH}:nested.ts#Outer.inner.Inner.method`);
    });
  });

  describe("size/complexity guards", () => {
    it("rejects an oversized file before any parse attempt, without throwing, reporting reason guard-size", () => {
      const failures: { reason: CodeParseFailureReason; context: { path: string; language: string } }[] = [];
      const guardedParser = new TreeSitterCodeParser({
        guards: { maxFileBytes: 10 },
        onParseFailure: (reason, context) => failures.push({ reason, context }),
      });

      let result: CodeFileAnalysis | null = { units: [], imports: [] };
      expect(() => {
        result = guardedParser.parseFile({
          content: "function definitelyLongerThanTenBytes() {}",
          language: "typescript",
          path: "big.ts",
          repo: REPO,
          branch: BRANCH,
          timeoutMicros: GENEROUS_TIMEOUT_MICROS,
        });
      }).not.toThrow();

      expect(result).toBeNull();
      expect(failures).toEqual([{ reason: "guard-size", context: { path: "big.ts", language: "typescript" } }]);
    });

    it("rejects a file over the configured line-count guard", () => {
      const guardedParser = new TreeSitterCodeParser({ guards: { maxFileLines: 3 } });
      const content = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n";
      const result = guardedParser.parseFile({ content, language: "typescript", path: "lines.ts", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });
      expect(result).toBeNull();
    });

    it("rejects a small, deeply-nested pathological fixture via the node-count guard specifically, well under the byte/line threshold", async () => {
      const failures: CodeParseFailureReason[] = [];
      const guardedParser = new TreeSitterCodeParser({
        guards: { maxNodeCount: 50 },
        onParseFailure: (reason) => failures.push(reason),
      });
      await guardedParser.preloadLanguage("typescript");

      // Deeply nested unary expressions: each "!" is one more `unary_expression` AST node
      // wrapping the rest, so a couple thousand of them comfortably exceeds a maxNodeCount of 50
      // while the fixture itself is trivially small (well under the default ~1MB/20k-line guard,
      // which this test leaves at its default, unmodified, value).
      const content = `const x = ${"!".repeat(2000)}true;\n`;
      expect(content.length).toBeLessThan(CODE_PARSER_GUARD_DEFAULTS.maxFileBytes);
      expect(content.split("\n").length).toBeLessThan(CODE_PARSER_GUARD_DEFAULTS.maxFileLines);

      const result = guardedParser.parseFile({ content, language: "typescript", path: "pathological.ts", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });

      expect(result).toBeNull();
      expect(failures).toEqual(["guard-node-count"]);
    });
  });

  describe("malformed syntax", () => {
    it("returns null, never throws, for syntactically invalid TypeScript, reporting reason syntax-error", () => {
      const failures: CodeParseFailureReason[] = [];
      const guardedParser = new TreeSitterCodeParser({ onParseFailure: (reason) => failures.push(reason) });
      // preload before use, since this is a fresh instance
      return guardedParser.preloadLanguage("typescript").then(() => {
        let result: CodeFileAnalysis | null = { units: [], imports: [] };
        expect(() => {
          result = guardedParser.parseFile({
            content: "export function broken( {{{ this is not valid typescript",
            language: "typescript",
            path: "broken.ts",
            repo: REPO,
            branch: BRANCH,
            timeoutMicros: GENEROUS_TIMEOUT_MICROS,
          });
        }).not.toThrow();
        expect(result).toBeNull();
        expect(failures).toEqual(["syntax-error"]);
      });
    });
  });

  describe("parse timeout guard", () => {
    function moderatelyComplexFixture(): string {
      let content = "";
      for (let i = 0; i < 300; i++) {
        content += `function f${i}(x) { return x + ${i}; }\n`;
      }
      return content;
    }

    it("returns null deterministically (not sleep-based) when setTimeoutMicros' budget is exceeded, reporting reason guard-timeout", () => {
      const failures: CodeParseFailureReason[] = [];
      const guardedParser = new TreeSitterCodeParser({ onParseFailure: (reason) => failures.push(reason) });
      return guardedParser.preloadLanguage("typescript").then(() => {
        const result = guardedParser.parseFile({
          content: moderatelyComplexFixture(),
          language: "typescript",
          path: "slow.ts",
          repo: REPO,
          branch: BRANCH,
          timeoutMicros: 1, // artificially tiny — 1 microsecond
        });

        expect(result).toBeNull();
        expect(failures).toEqual(["guard-timeout"]);
      });
    });

    it("completes normally, well within a generous budget, for the same moderately-complex fixture", () => {
      const result = parser.parseFile({
        content: moderatelyComplexFixture(),
        language: "typescript",
        path: "fast-enough.ts",
        repo: REPO,
        branch: BRANCH,
        timeoutMicros: GENEROUS_TIMEOUT_MICROS,
      });

      expect(result).not.toBeNull();
      expect(result!.units.length).toBeGreaterThan(0);
    });
  });

  describe("default timeout budget constant", () => {
    it("is 5,000,000 microseconds (5s) — the value Phase 4's batch job wiring uses as-is; Phase 3's ingest call site overrides it down to 500,000", () => {
      expect(DEFAULT_TIMEOUT_MICROS).toBe(5_000_000);
    });
  });

  describe("javascript/typescript grammar-variant dispatch by path extension", () => {
    it("parses a .jsx path under the javascript language using the JSX-capable grammar", () => {
      const content = `
export function Greeting(name) {
  return <span>{name}</span>;
}
`;
      const result = parser.parseFile({ content, language: "javascript", path: "widget.jsx", repo: REPO, branch: BRANCH, timeoutMicros: GENEROUS_TIMEOUT_MICROS });
      expect(result).not.toBeNull();
      const greeting = result!.units.find((u) => u.symbol?.name === "Greeting");
      expect(greeting).toBeDefined();
    });
  });
});
