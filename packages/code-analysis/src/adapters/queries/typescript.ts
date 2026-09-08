// Tree-sitter query strings for TypeScript/TSX, per
// docs/plans/plan-code-ast-analysis.md's Phase 2 ("one query-pattern file per language").
//
// `tree-sitter-typescript` ships two grammars — `typescript` (.ts) and `tsx` (.tsx) — but their
// node shapes for everything these queries touch (declarations, calls, imports) are identical;
// the difference is JSX-only syntax these queries never match. So this ONE set of query strings
// is reused unchanged for both grammars — the caller (a later phase's
// `tree-sitter-code-parser.ts`) is responsible for loading the right grammar/parser for the
// language it was asked to parse and running these same query strings against either tree.
//
// Capture-group naming convention (binding contract for whoever consumes these queries):
//
// DECLARATIONS_QUERY
//   - `@definition.function` / `@definition.class` / `@definition.method` /
//     `@definition.interface` / `@definition.type` — the whole declaration node. The suffix
//     after "definition." is exactly a `SymbolKind` value from domain/dtos.ts — use the capture
//     name itself to determine `DeclaredSymbol.kind`, no separate lookup needed.
//   - `@name` — the identifier/type_identifier/property_identifier node holding the declared
//     symbol's bare name, present in the same match as whichever `@definition.*` capture fired.
//   - Nesting (e.g. a `@definition.method` inside a `@definition.class`) is NOT resolved by this
//     query — a method's enclosing class must be found by walking the method node's ancestors
//     for the nearest `class_declaration`/`abstract_class_declaration`, which is the caller's
//     job (this is how `qualifiedName`'s dotted `ClassName.methodName` form gets built).
//     `abstract_class_declaration`/`abstract_method_signature` (TS's abstract-member syntax)
//     report under the same `@definition.class`/`@definition.method` captures as their concrete
//     counterparts — callers don't need to special-case them.
//
// CALLS_QUERY
//   - `@call` — the whole `call_expression` node (its position/ancestors are what a caller uses
//     to decide which declared symbol a call happened inside).
//   - `@call.callee` — the identifier or property_identifier node naming what's being called.
//     For a bare call (`helper(x)`) this is the called function's own name. For a method call on
//     an object (`obj.method()`) this is only the trailing property name (`method`), never the
//     object/receiver — matching `DeclaredSymbol.localCalls`'s "bare names called" contract in
//     domain/dtos.ts.
//
// IMPORTS_QUERY
//   - `@import` — the whole `import_statement` node.
//   - `@import.source` — the string_fragment node holding the raw, unquoted module specifier
//     (e.g. `./utils`), matching `ImportReference.fromModule`.
//   - `@import.default` — the bound identifier of a default import (`import Foo from "x"`).
//   - `@import.namespace` — the bound identifier of a namespace import (`import * as ns from
//     "x"`).
//   - `@import.named` — a named import specifier's imported name as exported by the module
//     (`import { a } from "x"` → `a`; for `import { a as b } from "x"` this is still `a`, the
//     name being imported, matching `ImportReference.importedName`).
//   - `@import.alias` — present only when a named import specifier has an `as` alias; the local
//     binding name (`import { a as b } from "x"` → `b`).
//   Every `@import.default`/`@import.namespace`/`@import.named` capture appears within the same
//   overall `import_statement` as an `@import`/`@import.source` pair; a caller correlates them by
//   node range (is the specifier node a descendant of this `@import` node's range) since one
//   query match only covers one alternative at a time — `import_statement`,
//   `import_clause`/`namespace_import`, and `import_specifier` are matched as three separate
//   top-level patterns below, not one nested pattern, because `import_specifier` and
//   `namespace_import`/default-identifier need independent optional-alias handling that a single
//   nested pattern can't express cleanly in tree-sitter's query language.

export const DECLARATIONS_QUERY = `
(function_declaration name: (identifier) @name) @definition.function

(class_declaration name: (type_identifier) @name) @definition.class

(abstract_class_declaration name: (type_identifier) @name) @definition.class

(method_definition name: (property_identifier) @name) @definition.method

(abstract_method_signature name: (property_identifier) @name) @definition.method

(interface_declaration name: (type_identifier) @name) @definition.interface

(type_alias_declaration name: (type_identifier) @name) @definition.type
`;

export const CALLS_QUERY = `
(call_expression
  function: (identifier) @call.callee) @call

(call_expression
  function: (member_expression
    property: (property_identifier) @call.callee)) @call
`;

export const IMPORTS_QUERY = `
(import_statement
  source: (string (string_fragment) @import.source)) @import

(import_clause
  (identifier) @import.default)

(namespace_import
  (identifier) @import.namespace)

(import_specifier
  name: (identifier) @import.named
  alias: (identifier)? @import.alias)
`;
