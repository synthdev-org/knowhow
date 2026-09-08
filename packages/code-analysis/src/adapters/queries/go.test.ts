// Proves GO_DECLARATIONS_QUERY / GO_CALLS_QUERY / GO_IMPORTS_QUERY (go.ts) are correct against
// the REAL Go grammar (`tree-sitter-go`) loaded through the REAL `web-tree-sitter` WASM runtime
// — no fakes — standalone, before `adapters/tree-sitter-code-parser.ts` (a later phase's shared
// dispatch class) exists to consume them. Per docs/plans/plan-code-ast-analysis.md Phase 2's
// "Tests" section.
//
// This file only exercises query correctness (declaration kinds/names/receivers, call callees,
// import specifiers) — it does not assemble `CodeFileAnalysis`/`qualifiedName`/`localCalls`,
// which is the dispatch class's responsibility, not this query file's.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Language, Parser, Query, type Node } from "web-tree-sitter";
import { beforeAll, describe, expect, it } from "vitest";

import { GO_CALLS_QUERY, GO_DECLARATIONS_QUERY, GO_IMPORTS_QUERY } from "./go.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(__dirname, "__fixtures__", "go");

function readFixture(name: string): string {
  return readFileSync(join(FIXTURES_DIR, name), "utf-8");
}

interface DeclarationCapture {
  kind: "function" | "method" | "class" | "interface" | "type";
  name: string;
  receiver?: string;
}

const DECLARATION_KIND_CAPTURES = ["function", "method", "class", "interface", "type"] as const;

function parseDeclarations(query: Query, root: Node): DeclarationCapture[] {
  const results: DeclarationCapture[] = [];
  for (const match of query.matches(root)) {
    const kindCapture = match.captures.find((c) =>
      DECLARATION_KIND_CAPTURES.some((k) => c.name === `declaration.${k}`),
    );
    if (!kindCapture) continue; // shouldn't happen — every pattern above roots on a kind capture
    const kind = kindCapture.name.replace("declaration.", "") as DeclarationCapture["kind"];
    const name = match.captures.find((c) => c.name === "declaration.name")?.node.text;
    const receiver = match.captures.find((c) => c.name === "declaration.receiver")?.node.text;
    if (!name) throw new Error(`declaration match missing @declaration.name (kind=${kind})`);
    results.push(receiver ? { kind, name, receiver } : { kind, name });
  }
  return results;
}

interface CallCapture {
  callee: string;
  qualifier?: string;
}

/** GO_CALLS_QUERY has an identifier-qualified selector pattern that matches the SAME
 *  call_expression node as its broader (no-operand-constraint) selector pattern, so an
 *  identifier-qualified call like `pkg.Func()` produces two matches for one real call — this
 *  merges them by node range, exactly as the real adapter's `extractGoCalls` does, so this
 *  query-level test asserts one call per real call site, not a raw match count. */
function parseCalls(query: Query, root: Node): CallCapture[] {
  const byRange = new Map<string, CallCapture>();
  for (const match of query.matches(root)) {
    const callCapture = match.captures.find((c) => c.name === "call.expression");
    const callee = match.captures.find((c) => c.name === "call.callee")?.node.text;
    if (!callCapture || !callee) throw new Error("call match missing @call.expression/@call.callee");
    const key = `${callCapture.node.startIndex}:${callCapture.node.endIndex}`;
    const qualifier = match.captures.find((c) => c.name === "call.qualifier")?.node.text;
    const existing = byRange.get(key);
    if (existing) {
      if (qualifier && !existing.qualifier) existing.qualifier = qualifier;
      continue;
    }
    byRange.set(key, qualifier ? { callee, qualifier } : { callee });
  }
  return [...byRange.values()];
}

function parseCallees(query: Query, root: Node): string[] {
  return parseCalls(query, root).map((c) => c.callee);
}

interface ImportCapture {
  path: string;
  alias?: string;
}

function parseImports(query: Query, root: Node): ImportCapture[] {
  const results: ImportCapture[] = [];
  for (const match of query.matches(root)) {
    const path = match.captures.find((c) => c.name === "import.path")?.node.text;
    const alias = match.captures.find((c) => c.name === "import.alias")?.node.text;
    if (!path) throw new Error("import match missing @import.path");
    results.push(alias ? { path, alias } : { path });
  }
  return results;
}

describe("go.ts query patterns (real tree-sitter-go grammar)", () => {
  let grammar: Language;
  let declarationsQuery: Query;
  let callsQuery: Query;
  let importsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    grammar = await Language.load(require.resolve("tree-sitter-go/tree-sitter-go.wasm"));
    declarationsQuery = new Query(grammar, GO_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, GO_CALLS_QUERY);
    importsQuery = new Query(grammar, GO_IMPORTS_QUERY);
  });

  function parseFixture(name: string) {
    const parser = new Parser();
    parser.setLanguage(grammar);
    const tree = parser.parse(readFixture(name));
    if (!tree) throw new Error(`failed to parse fixture ${name}`);
    return { tree, parser };
  }

  describe("service.go — top-level function, struct+pointer-receiver method, local call, import", () => {
    it("captures the struct as a class declaration", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "class", name: "Greeter" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the pointer-receiver method with its dotted receiver name", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "method", name: "Greet", receiver: "Greeter" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the top-level function", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "function", name: "formatGreeting" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures exactly the three declarations in the fixture, nothing extra", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toHaveLength(3);
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the call from Greet (method) to formatGreeting (top-level function) — a call between two declared symbols in the same file", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const callees = parseCallees(callsQuery, tree.rootNode);
        expect(callees).toContain("formatGreeting");
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("also captures the selector-expression call to the imported fmt.Sprintf, as its bare trailing name", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const callees = parseCallees(callsQuery, tree.rootNode);
        expect(callees).toContain("Sprintf");
        expect(callees).toHaveLength(2);
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("also captures fmt.Sprintf's own package identifier as @call.qualifier, merged onto the same call — not a duplicate match", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const calls = parseCalls(callsQuery, tree.rootNode);
        expect(calls).toContainEqual({ callee: "Sprintf", qualifier: "fmt" });
        expect(calls).toHaveLength(2); // formatGreeting (unqualified) + fmt.Sprintf — merged, not 3
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the unaliased fmt import", () => {
      const { tree, parser } = parseFixture("service.go");
      try {
        const imports = parseImports(importsQuery, tree.rootNode);
        expect(imports).toEqual([{ path: '"fmt"' }]);
      } finally {
        tree.delete();
        parser.delete();
      }
    });
  });

  describe("mathutil.go — interface, plain type, value-receiver method, aliased+blank imports", () => {
    it("captures the interface declaration", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "interface", name: "Number" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the plain (non-struct/non-interface) type declaration", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "type", name: "Rounding" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the struct as a class declaration", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "class", name: "Accumulator" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the value-receiver method with its dotted receiver name", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "method", name: "Add", receiver: "Accumulator" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the top-level roundTo2 function", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toContainEqual({ kind: "function", name: "roundTo2" });
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures exactly the five declarations in the fixture, nothing extra", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const declarations = parseDeclarations(declarationsQuery, tree.rootNode);
        expect(declarations).toHaveLength(5);
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the call from Add (value-receiver method) to roundTo2 (top-level function) — a call between two declared symbols in the same file", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const callees = parseCallees(callsQuery, tree.rootNode);
        expect(callees).toContain("roundTo2");
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("also captures the aliased-package selector call to m.Round by its bare trailing name", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const callees = parseCallees(callsQuery, tree.rootNode);
        expect(callees).toContain("Round");
        expect(callees).toHaveLength(2);
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("also captures m.Round's own alias identifier as @call.qualifier, merged onto the same call — not a duplicate match", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const calls = parseCalls(callsQuery, tree.rootNode);
        expect(calls).toContainEqual({ callee: "Round", qualifier: "m" });
        expect(calls).toHaveLength(2); // roundTo2 (unqualified) + m.Round — merged, not 3
      } finally {
        tree.delete();
        parser.delete();
      }
    });

    it("captures the aliased math import and the blank embed import", () => {
      const { tree, parser } = parseFixture("mathutil.go");
      try {
        const imports = parseImports(importsQuery, tree.rootNode);
        expect(imports).toEqual(
          expect.arrayContaining([
            { path: '"math"', alias: "m" },
            { path: '"embed"', alias: "_" },
          ]),
        );
        expect(imports).toHaveLength(2);
      } finally {
        tree.delete();
        parser.delete();
      }
    });
  });
});
