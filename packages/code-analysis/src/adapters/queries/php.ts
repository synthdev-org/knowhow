// Tree-sitter query patterns for PHP (Tier 1 language, docs/plans/plan-code-ast-analysis.md
// Phase 2's "one query-pattern file per language" bullet). Grammar: `tree-sitter-php`'s
// `tree-sitter-php.wasm` (the PHP-with-HTML grammar, not `tree-sitter-php_only.wasm` — this
// repo's connectors ingest real-world `.php` files, which may contain inline HTML, so the
// broader grammar is the correct one for `tree-sitter-code-parser.ts` to load for this
// language).
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction.
// `tree-sitter-code-parser.ts` (a later phase/agent) is the single consumer that runs these
// queries against a parsed tree and builds `CodeFileAnalysis`/`CodeUnit`/`DeclaredSymbol`/
// `ImportReference` from the captures. `php.test.ts` in this directory proves each query's
// captures against real fixtures, standalone, before that consumer exists.
//
// ── Capture-group naming convention (shared shape every other language's query file in this
//    directory should follow, so `tree-sitter-code-parser.ts` can dispatch generically rather
//    than special-casing each language) ──
//
//   declarationsQuery:
//     @declaration.function        whole node — a top-level (or nested, non-method) function
//     @declaration.function.name   the function's bare name
//     @declaration.class           whole node — a class OR trait declaration (PHP has no
//                                   `SymbolKind` slot for "trait"; a trait is, for this port's
//                                   purposes, a named container of methods just like a class —
//                                   see the "Traits" note below)
//     @declaration.class.name      the class/trait's bare name
//     @declaration.interface       whole node — an interface declaration
//     @declaration.interface.name  the interface's bare name
//     @declaration.method          whole node — a method declared inside a class/interface/trait
//                                   body (its enclosing declaration is NOT resolved by this
//                                   query — the consumer walks `node.parent` to find it, same as
//                                   it would for any other language; that's how the nested/dotted
//                                   `ClassName.methodName` qualifiedName gets built)
//     @declaration.method.name     the method's bare name
//     (no `@declaration.type` capture — PHP has no standalone type-alias construct analogous to
//     TypeScript's `type X = ...`, so `SymbolKind`'s `'type'` variant is simply unused for PHP)
//
//   callsQuery:
//     @call         whole node — a call expression (plain function call, `$obj->method()`, or
//                   `Class::method()`/`self::method()`/`parent::method()`)
//     @call.name    the bare (unqualified) name of the thing being called — this is what the
//                   consumer matches against a file's own `DeclaredSymbol.name`s to populate
//                   `localCalls`, and against `ImportReference.importedName` to populate
//                   `ImportReference.usedBy`, per Phase 2's "collect `localCalls`" bullet
//
//   importsQuery:
//     @import           whole node — one `use` clause (one imported class/interface/trait/
//                       function/const per clause, even inside a grouped `use A\{B, C};`)
//     @import.source    the raw namespace path as written, e.g. "App\Payments\PaymentGateway"
//                       (maps to `ImportReference.fromModule`)
//     @import.local     the bare final segment of that path, e.g. "PaymentGateway" — the name
//                       code in this file would reference if the import isn't aliased
//     @import.alias     optional — the `as X` alias name, when present; when present this (not
//                       `@import.local`) is the name code in this file actually references
//                       (the consumer resolves `ImportReference.importedName` as
//                       `alias ?? local`, mirroring how `usedBy`/`localCalls` resolution needs
//                       the name as it's actually written at call sites)
//
// ── Traits ──
// PHP's `use SomeTrait;` *inside a class body* (trait composition, grammar node
// `use_declaration`) is a different construct from a namespace `use` import (grammar node
// `namespace_use_clause`) and is deliberately NOT captured by `importsQuery` — it doesn't
// reference another file/module the way a namespace import or a JS/Go/Python import does; the
// trait's own methods are already visible as if declared in the class per PHP's own semantics,
// which is an intra-file concern `localCalls` already handles once trait declarations are
// captured by `declarationsQuery` in their own right.

export const declarationsQuery = `
(function_definition
  name: (name) @declaration.function.name) @declaration.function

(class_declaration
  name: (name) @declaration.class.name) @declaration.class

(trait_declaration
  name: (name) @declaration.class.name) @declaration.class

(interface_declaration
  name: (name) @declaration.interface.name) @declaration.interface

(method_declaration
  name: (name) @declaration.method.name) @declaration.method
`;

export const callsQuery = `
(function_call_expression
  function: (name) @call.name) @call

(function_call_expression
  function: (qualified_name (name) @call.name)) @call

(member_call_expression
  name: (name) @call.name) @call

(scoped_call_expression
  name: (name) @call.name) @call
`;

// The leading `.` anchor pins each pattern's first alternative to `namespace_use_clause`'s
// FIRST child specifically — without it, the bare `(name)` pattern also matches an aliased
// clause's `alias:`-field name node (tree-sitter's unfielded child patterns match any
// positionally-eligible child, not just the one that lacks a field name), producing a spurious
// third match for e.g. `use A\B as C;` (confirmed empirically while building this query).
export const importsQuery = `
(namespace_use_clause
  . (name) @import.local @import.source
  alias: (name)? @import.alias) @import

(namespace_use_clause
  . (qualified_name (name) @import.local) @import.source
  alias: (name)? @import.alias) @import
`;
