// Tree-sitter query patterns for Rust (Tier 2 language, docs/plans/plan-code-ast-analysis.md
// Phase 6 — intra-file extraction only, NO import-statement query: "Tier 2 never resolves
// imports". `CrossFileResolver.supports("rust")` must always return `false` — enforced
// structurally by there being no Rust adapter file anywhere, not by a runtime check.
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file. `tree-sitter-code-parser.ts`
// is the sole consumer.
//
// ── Capture-group naming convention ──
//
//   declarationsQuery:
//     @declaration.function        whole node, SymbolKind 'function' — a `fn` that is a DIRECT
//                                   child of `source_file` (top-level, free function). Anchored
//                                   this way because Rust's grammar gives a top-level `fn` and an
//                                   `impl`-block `fn` the IDENTICAL node type (`function_item`) —
//                                   the direct-child-of-`source_file` structural anchor is what
//                                   disambiguates "top-level" here (same node-type-reuse situation
//                                   Ruby's query file documents for `def`). A `fn` nested inside a
//                                   `mod { ... }` block is NOT captured by this pattern — a
//                                   documented, accepted Tier 2 scope limit (not exercised by this
//                                   phase's fixtures).
//     @declaration.function.name   the function's bare name
//     @declaration.class           whole node, SymbolKind 'class' — a `struct` (Rust has no
//                                   `class` keyword; a struct is the closest analog and is exactly
//                                   what an `impl` block's own `type:` field names, playing the
//                                   same "class" role Go's own struct-as-class mapping already
//                                   established for this port)
//     @declaration.class.name      the struct's bare name
//     @declaration.interface       whole node, SymbolKind 'interface' — a `trait` (closest Rust
//                                   analog to an interface)
//     @declaration.interface.name  the trait's bare name. A trait's own method SIGNATURES
//                                   (`function_signature_item`, no body) are NOT captured as
//                                   declarations — there is no callable body to attribute a call
//                                   to, so nothing would ever populate `localCalls` for one; a
//                                   trait's default-body methods (real `function_item`s) are also
//                                   not captured here, mirroring the same `mod`-nesting scope
//                                   limit above (documented, accepted).
//     @declaration.method          whole node, SymbolKind 'method' — a `fn` that is a direct
//                                   child of an `impl` block's own body (`impl Name { fn ... }`).
//     @declaration.method.name     the method's bare name (via `@declaration.name`, shared capture
//                                   name with the receiver pattern below)
//     @declaration.receiver        method declarations only: the bare `impl` target type name
//                                   (`Name` in `impl Name { ... }`) — REQUIRED here (unlike
//                                   TypeScript/PHP/Java/C#/Ruby/C++'s generic ancestor-containment
//                                   walk) because an `impl Name { ... }` block is a SEPARATE
//                                   top-level item from the `struct Name { ... }` declaration
//                                   itself — the two are siblings in the tree, not nested — so
//                                   generic range-containment can never find "Name" as an
//                                   enclosing declaration for a method inside its `impl` block.
//                                   The dispatch class uses this the same way Go's own
//                                   `@declaration.receiver` capture builds a dotted
//                                   `Name.method` qualifiedName segment.
//                                   DOCUMENTED, ACCEPTED LIMITATION: only the plain `impl Name`
//                                   inherent-impl form is captured; a trait impl (`impl Trait for
//                                   Name { ... }`) has a different field shape and is not matched
//                                   here — not exercised by this phase's fixtures.
//
//   callsQuery:
//     @call         whole node — a `call_expression`, receiver-less (`helper(x)`) or a method call
//                    through a field/method-call expression (`self.add(a, b)`)
//     @call.callee  the bare name being called: a plain identifier, or the trailing field name of
//                    a `field_expression` (covers `self.foo(...)`/`obj.foo(...)`)

export const RUST_DECLARATIONS_QUERY = `
(source_file
  (function_item
    name: (identifier) @declaration.function.name) @declaration.function)

(struct_item
  name: (type_identifier) @declaration.class.name) @declaration.class

(trait_item
  name: (type_identifier) @declaration.interface.name) @declaration.interface

(impl_item
  type: (type_identifier) @declaration.receiver
  body: (declaration_list
    (function_item
      name: (identifier) @declaration.name) @declaration.method))
`;

export const RUST_CALLS_QUERY = `
(call_expression
  function: (identifier) @call.callee) @call

(call_expression
  function: (field_expression
    field: (field_identifier) @call.callee)) @call
`;
