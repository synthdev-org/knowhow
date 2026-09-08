// Tree-sitter query patterns for C++ (Tier 2 language, docs/plans/plan-code-ast-analysis.md
// Phase 6 — intra-file extraction only, NO import-statement query: "Tier 2 never resolves
// imports". `CrossFileResolver.supports("cpp")` must always return `false` — enforced
// structurally by there being no C++ adapter file anywhere, not by a runtime check.
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file. `tree-sitter-code-parser.ts`
// is the sole consumer.
//
// ── Capture-group naming convention ──
//
//   declarationsQuery:
//     @declaration.function        whole node, SymbolKind 'function' — a top-level (free)
//                                   function definition, disambiguated from a class/struct member
//                                   function purely by the grammar's own declarator node type:
//                                   tree-sitter-cpp emits a plain `(identifier)` name for a free
//                                   function's declarator, but a `(field_identifier)` for a member
//                                   function's — so this pattern (which only matches `identifier`)
//                                   naturally never fires for a member function, no anchor needed.
//     @declaration.function.name   the function's bare name
//     @declaration.class           whole node, SymbolKind 'class' — a `class` OR `struct`
//                                   declaration WITH a body (a bare forward-declaration has no
//                                   `body:` field and is intentionally not matched).
//     @declaration.class.name      the class/struct's bare name
//     @declaration.method          whole node, SymbolKind 'method' — an in-class method DEFINED
//                                   inline inside its class/struct body (`field_identifier`
//                                   declarator, see above). The dispatch class's generic
//                                   ancestor-containment walk (the same one TypeScript/PHP/Java/
//                                   C#/Ruby use) resolves the enclosing class/struct name for
//                                   `qualifiedName` — the method's own node is always textually
//                                   nested inside its class/struct's range here, so no
//                                   `explicitEnclosingName` is needed (unlike Rust's `impl` block,
//                                   which is a sibling item, not a nested one).
//                                   DOCUMENTED, ACCEPTED LIMITATION: an out-of-line member
//                                   definition (`ReturnType Class::method(...) { ... }`, declared
//                                   separately from the class body) is NOT captured — only the
//                                   in-class inline-definition form is, matching this phase's
//                                   fixtures.
//     @declaration.method.name     the method's bare name
//
//   callsQuery:
//     @call         whole node — a `call_expression` with a bare identifier callee: covers both a
//                    free function call (`helper(x)`) and an implicit-`this` member call from
//                    inside another member function (`add(a, b)` called from `addAndDouble`).
//                    DOCUMENTED, ACCEPTED LIMITATION: an explicit `this->method()`/`obj.method()`
//                    member-call form (a `field_expression` callee) is not captured — not
//                    exercised by this phase's fixtures, same limitation class C's own file notes
//                    for its own simpler grammar.
//     @call.callee  the bare name being called

export const CPP_DECLARATIONS_QUERY = `
(function_definition
  declarator: (function_declarator
    declarator: (identifier) @declaration.function.name)) @declaration.function

(class_specifier
  name: (type_identifier) @declaration.class.name
  body: (field_declaration_list)) @declaration.class

(struct_specifier
  name: (type_identifier) @declaration.class.name
  body: (field_declaration_list)) @declaration.class

(function_definition
  declarator: (function_declarator
    declarator: (field_identifier) @declaration.method.name)) @declaration.method
`;

export const CPP_CALLS_QUERY = `
(call_expression
  function: (identifier) @call.callee) @call
`;
