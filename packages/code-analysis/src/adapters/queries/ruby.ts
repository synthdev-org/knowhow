// Tree-sitter query patterns for Ruby (Tier 2 language, docs/plans/plan-code-ast-analysis.md
// Phase 6 — intra-file extraction only, NO import-statement query: "Tier 2 never resolves
// imports" (Phase 6's own bullet). `CrossFileResolver.supports("ruby")` must always return
// `false` — enforced structurally by there being no Ruby adapter file anywhere, not by a runtime
// check.
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file in this directory.
// `tree-sitter-code-parser.ts` is the sole consumer.
//
// ── Capture-group naming convention ──
//
//   declarationsQuery:
//     @declaration.method        whole node — EVERY `def` (Ruby's `method` grammar node),
//                                 top-level or nested inside a class/module alike. DOCUMENTED
//                                 JUDGMENT CALL: unlike Python's split into `function`/`method`
//                                 SymbolKinds, Ruby's grammar gives a top-level `def` and a
//                                 nested `def` the IDENTICAL node type (`method`) — there is no
//                                 syntactic marker distinguishing them the way Python's own
//                                 `class_definition`-body containment does cheaply. Uniformly
//                                 emitting `SymbolKind` `'method'` for every Ruby `def` keeps this
//                                 query to one pattern instead of two anchor-dependent ones; `kind`
//                                 is "display/metadata only" (dtos.ts) and never affects
//                                 `qualifiedName` construction, which the shared dispatch class's
//                                 generic ancestor-containment walk (the same one TypeScript/PHP
//                                 use) already handles correctly regardless of `kind`.
//     @declaration.method.name   the def's bare name
//     @declaration.class         whole node — a `class` OR `module` declaration (Ruby's `module`
//                                 has no direct `SymbolKind` analog; treated as a `'class'`-kind
//                                 namespace container, same judgment call PHP's file makes for
//                                 traits)
//     @declaration.class.name    the class/module's bare name (only the simple `(constant)` form
//                                 — a `Foo::Bar` scoped/reopened class name is not captured here,
//                                 a documented, accepted Tier 2 scope limit)
//     NOT captured: `singleton_method` (`def self.foo`) and `alias` — an accepted, documented
//     Tier 2 scope limit (mirrors PHP's own trait-composition exclusion note).
//
//   callsQuery:
//     @call         whole node — a Ruby `call` (receiver-less `helper(x)`, `self.foo(x)`, or
//                    `obj.foo(x)`/`Mod::Const.foo(x)`) — NOTE Ruby's own `require`/
//                    `require_relative` are ordinary `call` nodes too (there is no import
//                    statement grammar construct in Ruby); they get matched by this same pattern
//                    like any other call, then silently dropped downstream by the shared dispatch
//                    class exactly like any other call to an unresolvable bare name (no
//                    special-casing needed here or there).
//     @call.callee  the bare (unqualified) method name being called — this is what the consumer
//                    matches against the file's own declared symbol names for `localCalls`
//
// ── Known, accepted scope limits (fixture-driven, not a claim of full coverage) ──
// - A paren-less call with no arguments (bare `helper`) cannot be syntactically distinguished
//   from a local-variable reference by tree-sitter-ruby's grammar alone (real disambiguation
//   needs scope tracking); this query only matches calls the grammar itself resolves to a `call`
//   node (has parens, and/or has a receiver, and/or has arguments) — the same real-world
//   trade-off tags.scm (this grammar's own upstream reference query file) documents.

export const RUBY_DECLARATIONS_QUERY = `
(method
  name: (identifier) @declaration.method.name) @declaration.method

(class
  name: (constant) @declaration.class.name) @declaration.class

(module
  name: (constant) @declaration.class.name) @declaration.class
`;

export const RUBY_CALLS_QUERY = `
(call
  method: (identifier) @call.callee) @call
`;
