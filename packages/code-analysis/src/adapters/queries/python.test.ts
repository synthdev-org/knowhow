// Proves python.ts's query strings are correct against the REAL web-tree-sitter WASM runtime
// and the real tree-sitter-python grammar — before adapters/tree-sitter-code-parser.ts (a later,
// separate change) exists to consume them. Per docs/plans/plan-code-ast-analysis.md Phase 2's
// Tests section: "a fixture snippet with known functions/classes/calls/imports → ... exact
// expected captures". This does not construct qualifiedName/CodeFileAnalysis — that assembly
// logic belongs to the shared adapter class, not this query file.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { PYTHON_CALLS_QUERY, PYTHON_DECLARATIONS_QUERY, PYTHON_IMPORTS_QUERY } from "./python.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "python");

/** Reduces one query match's captures into a simple {captureName: nodeText} map, for terse
 * per-match assertions. Loses nothing test-relevant here since python.ts never emits the same
 * capture name twice within a single pattern. */
function captureTextsByName(match: QueryMatch): Record<string, string> {
  const result: Record<string, string> = {};
  for (const capture of match.captures) {
    result[capture.name] = capture.node.text;
  }
  return result;
}

function parseFixture(parser: Parser, fileName: string): Tree {
  const content = readFileSync(join(FIXTURES_DIR, fileName), "utf8");
  const tree = parser.parse(content);
  if (!tree) {
    throw new Error(`failed to parse fixture ${fileName}`);
  }
  return tree;
}

describe("python.ts query patterns (real web-tree-sitter + real tree-sitter-python grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;
  let importsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-python/tree-sitter-python.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, PYTHON_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, PYTHON_CALLS_QUERY);
    importsQuery = new Query(grammar, PYTHON_IMPORTS_QUERY);
  });

  describe("declarations", () => {
    it("captures a top-level function's name and kind", () => {
      const tree = parseFixture(parser, "module_level.py");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const functionNames = matches
        .filter((m) => m["declaration.function.name"] !== undefined)
        .map((m) => m["declaration.function.name"]);

      expect(functionNames).toEqual(["helper", "calculate"]);
    });

    it("does not mistake a top-level function for a class or method", () => {
      const tree = parseFixture(parser, "module_level.py");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);

      expect(matches.some((m) => m["declaration.class.name"] !== undefined)).toBe(false);
      expect(matches.some((m) => m["declaration.method.name"] !== undefined)).toBe(false);
    });

    it("captures a class name and each of its methods with the enclosing class name", () => {
      const tree = parseFixture(parser, "class_with_method.py");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);

      const classNames = matches
        .filter((m) => m["declaration.class.name"] !== undefined)
        .map((m) => m["declaration.class.name"]);
      expect(classNames).toEqual(["Calculator"]);

      const methods = matches
        .filter((m) => m["declaration.method.name"] !== undefined)
        .map((m) => ({
          name: m["declaration.method.name"],
          className: m["declaration.method.className"],
        }));
      expect(methods).toEqual([
        { name: "add", className: "Calculator" },
        { name: "add_and_double", className: "Calculator" },
      ]);

      // No top-level function pattern should fire for a file containing only a class.
      expect(matches.some((m) => m["declaration.function.name"] !== undefined)).toBe(false);
    });

    it("captures the whole declaration node text, not just the name, for CodeUnit.content", () => {
      const tree = parseFixture(parser, "module_level.py");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const helperMatch = matches.find((m) => m["declaration.function.name"] === "helper");

      expect(helperMatch?.["declaration.function"]).toBe("def helper(x):\n    return x * 2");
    });
  });

  describe("calls", () => {
    it("captures a bare-name call from one declared symbol to another in the same file", () => {
      const tree = parseFixture(parser, "module_level.py");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["helper"]);
    });

    it("captures only the trailing bare name of an attribute (method) call", () => {
      const tree = parseFixture(parser, "class_with_method.py");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["add"]);
    });
  });

  describe("imports", () => {
    it("captures every import form with the documented capture-group mapping", () => {
      const tree = parseFixture(parser, "module_level.py");

      const matches = importsQuery.matches(tree.rootNode).map(captureTextsByName);

      expect(matches).toEqual([
        { "import.specifier": "os", "import.statement": "import os" },
        {
          "import.specifier": "os.path",
          "import.alias": "osp",
          "import.statement": "import os.path as osp",
        },
        {
          "import.fromModule": "collections",
          "import.specifier": "OrderedDict",
          "import.statement": "from collections import OrderedDict",
        },
        {
          "import.fromModule": "typing",
          "import.specifier": "Optional",
          "import.alias": "Opt",
          "import.statement": "from typing import Optional as Opt",
        },
      ]);
    });

    it("captures every relative-import form, including a bare 'from . import x'", () => {
      const tree = parseFixture(parser, "relative_imports.py");

      const matches = importsQuery.matches(tree.rootNode).map(captureTextsByName);

      expect(matches).toEqual([
        {
          "import.fromModule": ".pricing",
          "import.specifier": "Calculator",
          "import.statement": "from .pricing import Calculator",
        },
        {
          "import.fromModule": ".",
          "import.specifier": "calculator",
          "import.statement": "from . import calculator",
        },
        {
          "import.fromModule": "..shared",
          "import.specifier": "util",
          "import.statement": "from ..shared import util",
        },
        {
          "import.fromModule": "..shared.deep",
          "import.specifier": "util",
          "import.alias": "u",
          "import.statement": "from ..shared.deep import util as u",
        },
      ]);
    });
  });
});
