// Unit test (fast, deterministic, filesystem-only — no network egress; the WASM grammars ship
// inside their npm packages, same rationale as ../__tests__/grammar-smoke.integration.test.ts)
// proving DECLARATIONS_QUERY/CALLS_QUERY/IMPORTS_QUERY from ./typescript.ts capture exactly what
// they should, standalone, BEFORE the shared tree-sitter-code-parser.ts adapter (a later
// phase/agent) is built on top of them. Loads the real TypeScript and TSX grammars directly via
// web-tree-sitter rather than faking anything tree-sitter-shaped, per rule-testing.md rule 4
// ("fakes/mocks only at ports" — there is no port here to fake against, this tests a raw
// grammar/query pairing).

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { type Node, Language, Parser, Query, type QueryMatch } from "web-tree-sitter";
import { beforeAll, describe, expect, it } from "vitest";

import { CALLS_QUERY, DECLARATIONS_QUERY, IMPORTS_QUERY } from "./typescript.js";

const require = createRequire(import.meta.url);

function loadFixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/typescript/${name}`, import.meta.url)), "utf8");
}

// -- capture-shape helpers, mirroring the correlation-by-node-range approach the header comment
// in typescript.ts documents for a real consumer (this proves the captures carry what's needed,
// without building the qualifiedName-construction logic itself — that's tree-sitter-code-
// parser.ts's job, a later phase/agent). --

interface DeclarationCapture {
  kind: string;
  name: string;
  node: Node;
}

function collectDeclarations(query: Query, root: Node): DeclarationCapture[] {
  const results: DeclarationCapture[] = [];
  for (const match of query.matches(root)) {
    const defCapture = match.captures.find((c) => c.name.startsWith("definition."));
    const nameCapture = match.captures.find((c) => c.name === "name");
    if (!defCapture || !nameCapture) {
      throw new Error(`expected both a definition.* and a name capture in match: ${JSON.stringify(match.captures.map((c) => c.name))}`);
    }
    results.push({ kind: defCapture.name.slice("definition.".length), name: nameCapture.node.text, node: defCapture.node });
  }
  return results;
}

interface CallCapture {
  callee: string;
  node: Node;
}

function collectCalls(query: Query, root: Node): CallCapture[] {
  const results: CallCapture[] = [];
  for (const match of query.matches(root)) {
    const callCapture = match.captures.find((c) => c.name === "call");
    const calleeCapture = match.captures.find((c) => c.name === "call.callee");
    if (!callCapture || !calleeCapture) {
      throw new Error(`expected both a call and a call.callee capture in match: ${JSON.stringify(match.captures.map((c) => c.name))}`);
    }
    results.push({ callee: calleeCapture.node.text, node: callCapture.node });
  }
  return results;
}

interface ImportCapture {
  source: string;
  defaultName?: string;
  namespaceName?: string;
  named: { name: string; alias?: string }[];
}

// import_statement, import_clause/namespace_import, and import_specifier are matched by three
// independent top-level patterns in IMPORTS_QUERY (see its header doc for why) — a real consumer
// correlates them by node-range containment, which is what this helper reproduces.
function collectImports(query: Query, root: Node): ImportCapture[] {
  const matches = query.matches(root);
  const statementMatches = matches.filter((m: QueryMatch) => m.captures.some((c) => c.name === "import"));

  const imports: ImportCapture[] = statementMatches.map((m: QueryMatch) => {
    const importNode = m.captures.find((c) => c.name === "import")!.node;
    const sourceNode = m.captures.find((c) => c.name === "import.source")!.node;
    return { source: sourceNode.text, named: [], statementNode: importNode } as ImportCapture & { statementNode: Node };
  });

  const withinStatement = (node: Node, statementNode: Node) => node.startIndex >= statementNode.startIndex && node.endIndex <= statementNode.endIndex;

  for (const match of matches) {
    const defaultCapture = match.captures.find((c) => c.name === "import.default");
    if (defaultCapture) {
      const owner = imports.find((imp) => withinStatement(defaultCapture.node, (imp as ImportCapture & { statementNode: Node }).statementNode));
      if (owner) owner.defaultName = defaultCapture.node.text;
    }

    const namespaceCapture = match.captures.find((c) => c.name === "import.namespace");
    if (namespaceCapture) {
      const owner = imports.find((imp) => withinStatement(namespaceCapture.node, (imp as ImportCapture & { statementNode: Node }).statementNode));
      if (owner) owner.namespaceName = namespaceCapture.node.text;
    }

    const namedCapture = match.captures.find((c) => c.name === "import.named");
    if (namedCapture) {
      const owner = imports.find((imp) => withinStatement(namedCapture.node, (imp as ImportCapture & { statementNode: Node }).statementNode));
      if (owner) {
        const aliasCapture = match.captures.find((c) => c.name === "import.alias");
        owner.named.push({ name: namedCapture.node.text, alias: aliasCapture?.node.text });
      }
    }
  }

  return imports.map(({ source, defaultName, namespaceName, named }) => ({ source, defaultName, namespaceName, named }));
}

describe("TypeScript/TSX query patterns (real web-tree-sitter grammars)", () => {
  let tsLanguage: Language;
  let tsxLanguage: Language;
  let declarationsQuery: Query;
  let callsQuery: Query;
  let importsQuery: Query;
  let declarationsQueryTsx: Query;
  let callsQueryTsx: Query;
  let importsQueryTsx: Query;

  beforeAll(async () => {
    await Parser.init();
    tsLanguage = await Language.load(require.resolve("tree-sitter-typescript/tree-sitter-typescript.wasm"));
    tsxLanguage = await Language.load(require.resolve("tree-sitter-typescript/tree-sitter-tsx.wasm"));

    // Same query strings, reused unchanged against both grammars (per typescript.ts's header
    // comment) — but a compiled Query object is bound to the Language it was compiled against,
    // so each grammar needs its own compiled instance of the same source strings.
    declarationsQuery = new Query(tsLanguage, DECLARATIONS_QUERY);
    callsQuery = new Query(tsLanguage, CALLS_QUERY);
    importsQuery = new Query(tsLanguage, IMPORTS_QUERY);
    declarationsQueryTsx = new Query(tsxLanguage, DECLARATIONS_QUERY);
    callsQueryTsx = new Query(tsxLanguage, CALLS_QUERY);
    importsQueryTsx = new Query(tsxLanguage, IMPORTS_QUERY);
  });

  function parse(language: Language, content: string): Node {
    const parser = new Parser();
    parser.setLanguage(language);
    const tree = parser.parse(content);
    if (!tree) throw new Error("expected a non-null tree");
    return tree.rootNode;
  }

  describe("calculator.ts — top-level function, class+method, same-file call, imports", () => {
    const content = loadFixture("calculator.ts");
    let root: Node;

    beforeAll(() => {
      root = parse(tsLanguage, content);
    });

    it("captures the top-level function and the class's declared members with correct kinds/names", () => {
      const declarations = collectDeclarations(declarationsQuery, root);

      expect(declarations.map((d) => ({ kind: d.kind, name: d.name }))).toEqual([
        { kind: "function", name: "double" },
        { kind: "class", name: "Calculator" },
        { kind: "method", name: "constructor" },
        { kind: "method", name: "add" },
      ]);
    });

    it("captures the same-file call from Calculator.add to the top-level double() function", () => {
      const declarations = collectDeclarations(declarationsQuery, root);
      const calls = collectCalls(callsQuery, root);

      const doubleCall = calls.find((c) => c.callee === "double");
      expect(doubleCall).toBeDefined();

      // Prove nesting info survives in the captures: the call site is contained within the
      // `add` method's node range, and `add` is itself contained within `Calculator`'s class
      // node range — exactly what a later ClassName.methodName qualifiedName builder needs,
      // without this test building that logic itself.
      const addMethod = declarations.find((d) => d.kind === "method" && d.name === "add")!;
      const calculatorClass = declarations.find((d) => d.kind === "class" && d.name === "Calculator")!;

      expect(doubleCall!.node.startIndex).toBeGreaterThanOrEqual(addMethod.node.startIndex);
      expect(doubleCall!.node.endIndex).toBeLessThanOrEqual(addMethod.node.endIndex);
      expect(addMethod.node.startIndex).toBeGreaterThanOrEqual(calculatorClass.node.startIndex);
      expect(addMethod.node.endIndex).toBeLessThanOrEqual(calculatorClass.node.endIndex);
    });

    it("captures the default and aliased-named imports with their raw module specifiers", () => {
      const imports = collectImports(importsQuery, root);

      expect(imports).toEqual([
        { source: "./utils", named: [{ name: "helperUtil", alias: "hu" }] },
        { source: "./default-thing", defaultName: "DefaultThing", named: [] },
      ]);
    });
  });

  describe("shapes.ts — interface/type declarations, namespace + multi-named imports, member call", () => {
    const content = loadFixture("shapes.ts");
    let root: Node;

    beforeAll(() => {
      root = parse(tsLanguage, content);
    });

    it("captures interface and type-alias declarations", () => {
      const declarations = collectDeclarations(declarationsQuery, root);

      expect(declarations.map((d) => ({ kind: d.kind, name: d.name }))).toEqual([
        { kind: "interface", name: "Shape" },
        { kind: "type", name: "Point" },
        { kind: "function", name: "circleArea" },
      ]);
    });

    it("captures a member-expression call's bare property name, not its receiver", () => {
      const calls = collectCalls(callsQuery, root);

      expect(calls.map((c) => c.callee)).toEqual(["circle"]);
    });

    it("captures a namespace import and a named import with an aliased specifier", () => {
      const imports = collectImports(importsQuery, root);

      expect(imports).toEqual([
        { source: "./geometry", namespaceName: "geometry", named: [] },
        {
          source: "./constants",
          named: [
            { name: "PI", alias: undefined },
            { name: "TAU", alias: "tau" },
          ],
        },
      ]);
    });
  });

  describe("widget.tsx — same query patterns against the TSX grammar", () => {
    const content = loadFixture("widget.tsx");
    let root: Node;

    beforeAll(() => {
      root = parse(tsxLanguage, content);
    });

    it("captures function and class+method declarations unaffected by JSX syntax", () => {
      const declarations = collectDeclarations(declarationsQueryTsx, root);

      expect(declarations.map((d) => ({ kind: d.kind, name: d.name }))).toEqual([
        { kind: "function", name: "Greeting" },
        { kind: "function", name: "formatLabel" },
        { kind: "class", name: "Widget" },
        { kind: "method", name: "render" },
      ]);
    });

    it("captures calls to formatLabel from both the function and the class method, even inside JSX expressions", () => {
      const calls = collectCalls(callsQueryTsx, root);

      expect(calls.map((c) => c.callee)).toEqual(["formatLabel", "formatLabel"]);
    });

    it("captures the default and named imports", () => {
      const imports = collectImports(importsQueryTsx, root);

      expect(imports).toEqual([
        { source: "react", defaultName: "React", named: [] },
        { source: "react", named: [{ name: "useState", alias: undefined }] },
      ]);
    });
  });

  describe("guard behavior on malformed input", () => {
    it("never throws on syntactically invalid TypeScript — queries simply find fewer/no matches", () => {
      const root = parse(tsLanguage, "export function broken( {{{ this is not valid typescript");

      expect(() => collectDeclarations(declarationsQuery, root)).not.toThrow();
      expect(() => collectCalls(callsQuery, root)).not.toThrow();
      expect(() => collectImports(importsQuery, root)).not.toThrow();
    });
  });
});
