// Tree-sitter query patterns for C (Tier 2 language, docs/plans/plan-code-ast-analysis.md
// Phase 6 — intra-file extraction only, NO import-statement query: "Tier 2 never resolves
// imports" (a C `#include` is a textual preprocessor directive, not a language-level import
// construct anyway — there is nothing meaningful an imports query could resolve even if Tier 2
// wanted one). `CrossFileResolver.supports("c")` must always return `false` — enforced
// structurally by there being no C adapter file anywhere, not by a runtime check.
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file. `tree-sitter-code-parser.ts`
// is the sole consumer.
//
// ── Capture-group naming convention ──
//
//   declarationsQuery:
//     @declaration.function        whole node, SymbolKind 'function' — a function definition
//                                   (`int foo(int x) { ... }`). C is purely procedural — there is
//                                   no `method`/`interface` concept, so those SymbolKinds are
//                                   simply unused here, matching Python's own "some SymbolKind
//                                   values never emitted for this language" precedent. TWO
//                                   patterns cover the common declarator shapes: a direct
//                                   `function_declarator` (`int foo(...)`), and one wrapped in a
//                                   single `pointer_declarator` (`char* foo(...)`).
//                                   DOCUMENTED, ACCEPTED LIMITATION: a declarator wrapped in MORE
//                                   than one `pointer_declarator` (`char** foo(...)`) is not
//                                   matched — not exercised by this phase's fixtures.
//     @declaration.function.name   the function's bare name
//     @declaration.class           whole node, SymbolKind 'class' — a `struct` WITH a body
//                                   (`struct Point { ... };`) — a bare forward-declaration
//                                   (`struct Point;`) has no `body:` field and is intentionally
//                                   not matched (nothing to attribute member fields to). C has no
//                                   `class` keyword; a struct is the closest analog, same mapping
//                                   Go's own file already established for this port.
//     @declaration.class.name      the struct's bare name
//
//   callsQuery:
//     @call         whole node — a `call_expression` with a bare identifier callee (the only call
//                    shape C's grammar has — no method/member-call syntax to distinguish, unlike
//                    every OO Tier 1/2 language's query file in this directory)
//     @call.callee  the bare name being called

export const C_DECLARATIONS_QUERY = `
(function_definition
  declarator: (function_declarator
    declarator: (identifier) @declaration.function.name)) @declaration.function

(function_definition
  declarator: (pointer_declarator
    declarator: (function_declarator
      declarator: (identifier) @declaration.function.name))) @declaration.function

(struct_specifier
  name: (type_identifier) @declaration.class.name
  body: (field_declaration_list)) @declaration.class
`;

export const C_CALLS_QUERY = `
(call_expression
  function: (identifier) @call.callee) @call
`;
