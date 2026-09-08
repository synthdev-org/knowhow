// Unit test for php.ts's query strings — loads the REAL PHP grammar via web-tree-sitter (a
// local .wasm file shipped inside the `tree-sitter-php` package, no network egress, fast/
// deterministic — the same "unit test that happens to use a real, local, in-process
// dependency" judgment call this repo already makes for e.g. a real regex/JSON library) and
// asserts the exact captures produced against small, purpose-built fixtures. This proves query
// correctness standalone, per docs/plans/plan-code-ast-analysis.md Phase 2 — before
// `tree-sitter-code-parser.ts` (a later phase/agent) exists to consume these queries.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import { Language, Node, Parser, Query, QueryMatch } from "web-tree-sitter";

import { callsQuery, declarationsQuery, importsQuery } from "./php.js";

const require = createRequire(import.meta.url);

function loadFixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./__fixtures__/php/${name}`, import.meta.url)), "utf8");
}

/** Groups one query match's captures by capture name → node, for easy per-declaration assertions. */
function captureMap(match: QueryMatch): Record<string, Node> {
  const map: Record<string, Node> = {};
  for (const capture of match.captures) {
    map[capture.name] = capture.node;
  }
  return map;
}

/**
 * Runs `query` against `source`'s parsed tree, returning matches ordered by source position.
 *
 * Deliberately does NOT delete the parser/tree/query afterwards: captured `Node`s read lazily
 * from the underlying WASM tree, so freeing it before assertions run the risk of returning
 * garbage (observed directly: a `delete()`'d tree's captured node `.type` reads back as
 * `"ERROR"` instead of throwing) — not worth the tiny per-test memory cost this process-lifetime
 * test suite would otherwise save.
 */
function runMatches(grammar: Language, query: string, source: string): QueryMatch[] {
  const parser = new Parser();
  parser.setLanguage(grammar);
  const tree = parser.parse(source);
  if (!tree) throw new Error("fixture failed to parse");
  const compiled = new Query(grammar, query);
  const matches = compiled.matches(tree.rootNode);
  return [...matches].sort((a, b) => a.captures[0].node.startIndex - b.captures[0].node.startIndex);
}

describe("php.ts query patterns (real tree-sitter-php grammar)", () => {
  let grammar: Language;

  beforeAll(async () => {
    await Parser.init();
    grammar = await Language.load(require.resolve("tree-sitter-php/tree-sitter-php.wasm"));
  });

  describe("declarationsQuery", () => {
    it("captures a top-level function declaration", () => {
      const matches = runMatches(grammar, declarationsQuery, loadFixture("function.php"));

      expect(matches).toHaveLength(1);
      const captures = captureMap(matches[0]);
      expect(captures["declaration.function"]).toBeDefined();
      expect(captures["declaration.function"].type).toBe("function_definition");
      expect(captures["declaration.function.name"].text).toBe("calculateTotal");
      // No class/method/interface captures leak from this pattern.
      expect(captures["declaration.class"]).toBeUndefined();
      expect(captures["declaration.method"]).toBeUndefined();
    });

    it("captures a class and its methods, proving nested/dotted qualifiedName construction works", () => {
      const matches = runMatches(grammar, declarationsQuery, loadFixture("class.php"));

      // One class + two methods = three declaration matches.
      expect(matches).toHaveLength(3);
      const [classMatch, addMatch, sumMatch] = matches.map(captureMap);

      expect(classMatch["declaration.class"].type).toBe("class_declaration");
      expect(classMatch["declaration.class.name"].text).toBe("Calculator");

      expect(addMatch["declaration.method"].type).toBe("method_declaration");
      expect(addMatch["declaration.method.name"].text).toBe("add");
      expect(sumMatch["declaration.method"].type).toBe("method_declaration");
      expect(sumMatch["declaration.method.name"].text).toBe("sum");

      // The query itself only captures each declaration node — it does not compute the
      // qualifiedName (that's tree-sitter-code-parser.ts's job). This proves the captures
      // carry enough information (the method node's own position, and its enclosing
      // class_declaration ancestor) for that later consumer to build "Calculator.add" /
      // "Calculator.sum" by walking `node.parent`, exactly as it would need to.
      for (const [methodMatch, expectedQualifiedName] of [
        [addMatch, "Calculator.add"],
        [sumMatch, "Calculator.sum"],
      ] as const) {
        let ancestor = methodMatch["declaration.method"].parent;
        while (ancestor && ancestor.type !== "class_declaration") ancestor = ancestor.parent;
        expect(ancestor).not.toBeNull();
        const className = ancestor!.childForFieldName("name")!.text;
        const methodName = methodMatch["declaration.method.name"].text;
        expect(`${className}.${methodName}`).toBe(expectedQualifiedName);
      }
    });

    it("captures an interface declaration and its abstract (bodyless) method", () => {
      const source = `<?php\n\ninterface Formattable\n{\n    public function format(): string;\n}\n`;
      const matches = runMatches(grammar, declarationsQuery, source);

      // The interface declaration itself, plus its one abstract method signature (a
      // method_declaration with no body — proves the query doesn't require a body field).
      expect(matches).toHaveLength(2);
      const [interfaceMatch, methodMatch] = matches.map(captureMap);
      expect(interfaceMatch["declaration.interface"].type).toBe("interface_declaration");
      expect(interfaceMatch["declaration.interface.name"].text).toBe("Formattable");
      expect(methodMatch["declaration.method"].type).toBe("method_declaration");
      expect(methodMatch["declaration.method.name"].text).toBe("format");
    });

    it("captures a trait declaration under the class capture group (PHP has no dedicated trait kind)", () => {
      const source = `<?php\n\ntrait Loggable\n{\n    public function log(string $message): void\n    {\n    }\n}\n`;
      const matches = runMatches(grammar, declarationsQuery, source);

      // One trait declaration + one method declaration inside it.
      expect(matches).toHaveLength(2);
      const [traitMatch, methodMatch] = matches.map(captureMap);
      expect(traitMatch["declaration.class"].type).toBe("trait_declaration");
      expect(traitMatch["declaration.class.name"].text).toBe("Loggable");
      expect(methodMatch["declaration.method.name"].text).toBe("log");
    });
  });

  describe("callsQuery", () => {
    it("captures a call from one declared symbol to another declared symbol in the same file", () => {
      const matches = runMatches(grammar, callsQuery, loadFixture("class.php"));

      // sum() calls $this->add(...) once; add()/the class body contain no other calls.
      expect(matches).toHaveLength(1);
      const captures = captureMap(matches[0]);
      expect(captures["call"].type).toBe("member_call_expression");
      expect(captures["call.name"].text).toBe("add");
    });

    it("captures plain (unqualified) function-call expressions, including nested calls", () => {
      const matches = runMatches(grammar, callsQuery, loadFixture("calls.php"));

      // quadruple() calls double(double($x)) — two nested function_call_expression nodes.
      expect(matches).toHaveLength(2);
      for (const match of matches.map(captureMap)) {
        expect(match["call"].type).toBe("function_call_expression");
        expect(match["call.name"].text).toBe("double");
      }
    });

    it("captures scoped (static) call expressions distinctly from plain function calls", () => {
      const matches = runMatches(grammar, callsQuery, loadFixture("static-call.php"));

      expect(matches).toHaveLength(2);
      const [strtoupperMatch, scopedMatch] = matches.map(captureMap);
      expect(strtoupperMatch["call"].type).toBe("function_call_expression");
      expect(strtoupperMatch["call.name"].text).toBe("strtoupper");
      expect(scopedMatch["call"].type).toBe("scoped_call_expression");
      expect(scopedMatch["call.name"].text).toBe("upper");
    });
  });

  describe("importsQuery", () => {
    it("captures a plain use import and an aliased use import", () => {
      const matches = runMatches(grammar, importsQuery, loadFixture("import.php"));

      expect(matches).toHaveLength(2);
      const [plainImport, aliasedImport] = matches.map(captureMap);

      expect(plainImport["import"].type).toBe("namespace_use_clause");
      expect(plainImport["import.source"].text).toBe("App\\Payments\\PaymentGateway");
      expect(plainImport["import.local"].text).toBe("PaymentGateway");
      expect(plainImport["import.alias"]).toBeUndefined();

      expect(aliasedImport["import.source"].text).toBe("App\\Payments\\Exceptions\\PaymentFailedException");
      expect(aliasedImport["import.local"].text).toBe("PaymentFailedException");
      expect(aliasedImport["import.alias"].text).toBe("PaymentError");
    });
  });
});
