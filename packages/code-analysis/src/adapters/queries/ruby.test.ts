// Proves ruby.ts's query strings are correct against the REAL web-tree-sitter WASM runtime and
// the real tree-sitter-ruby grammar — before tree-sitter-code-parser.ts (this package's shared
// dispatch class) consumes them. Same "unit test against a real, local, offline WASM grammar"
// judgment call every other `adapters/queries/*.test.ts` file in this directory makes. Per
// docs/plans/plan-code-ast-analysis.md Phase 6's "Tests" subsection: a fixture snippet with known
// declarations/calls -> exact expected captures. No imports section — Tier 2 ships no
// import-statement query (ruby.ts's own header comment explains why).

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";
import { Language, Parser, Query, type QueryMatch, type Tree } from "web-tree-sitter";

import { RUBY_CALLS_QUERY, RUBY_DECLARATIONS_QUERY } from "./ruby.js";

const require = createRequire(import.meta.url);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = join(CURRENT_DIR, "__fixtures__", "ruby");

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

describe("ruby.ts query patterns (real web-tree-sitter + real tree-sitter-ruby grammar)", () => {
  let parser: Parser;
  let declarationsQuery: Query;
  let callsQuery: Query;

  beforeAll(async () => {
    await Parser.init();
    const wasmPath = require.resolve("tree-sitter-ruby/tree-sitter-ruby.wasm");
    const grammar = await Language.load(wasmPath);
    parser = new Parser();
    parser.setLanguage(grammar);
    declarationsQuery = new Query(grammar, RUBY_DECLARATIONS_QUERY);
    callsQuery = new Query(grammar, RUBY_CALLS_QUERY);
  });

  describe("declarations", () => {
    it("captures a module and its nested class uniformly as kind 'class'", () => {
      const tree = parseFixture(parser, "calculator.rb");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const classNames = matches.filter((m) => m["declaration.class.name"] !== undefined).map((m) => m["declaration.class.name"]);

      expect(classNames).toEqual(["Payments", "Calculator"]);
    });

    it("captures every def uniformly as kind 'method', nested or top-level alike", () => {
      const tree = parseFixture(parser, "calculator.rb");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const methodNames = matches.filter((m) => m["declaration.method.name"] !== undefined).map((m) => m["declaration.method.name"]);

      expect(methodNames).toEqual(["add", "add_and_double", "helper"]);
    });

    it("captures the whole method node text, not just the name, for CodeUnit.content", () => {
      const tree = parseFixture(parser, "calculator.rb");

      const matches = declarationsQuery.matches(tree.rootNode).map(captureTextsByName);
      const helperMatch = matches.find((m) => m["declaration.method.name"] === "helper");

      expect(helperMatch?.["declaration.method"]).toBe("def helper(x)\n  x * 2\nend");
    });
  });

  describe("calls", () => {
    it("captures a same-file call to another declared method, plus require/require_relative as ordinary (unowned) calls", () => {
      const tree = parseFixture(parser, "calculator.rb");

      const matches = callsQuery.matches(tree.rootNode).map(captureTextsByName);
      const callees = matches.map((m) => m["call.callee"]);

      expect(callees).toEqual(["require", "add", "helper"]);
    });
  });
});
