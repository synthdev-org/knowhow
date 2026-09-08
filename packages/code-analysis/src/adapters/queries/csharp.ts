// Tree-sitter query patterns for C# (Tier 2 language, docs/plans/plan-code-ast-analysis.md
// Phase 6 — intra-file extraction only, NO import-statement query: "Tier 2 never resolves
// imports". `CrossFileResolver.supports("csharp")` must always return `false` — enforced
// structurally by there being no C# adapter file anywhere, not by a runtime check.
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file. `tree-sitter-code-parser.ts`
// is the sole consumer. Grammar package: `tree-sitter-c-sharp`, whose bundled `.wasm` file is
// named `tree-sitter-c_sharp.wasm` (underscore, not hyphen) — a naming quirk of that npm package,
// mirrored exactly in this adapter's `require.resolve` call, the same "package name and .wasm
// filename can differ" situation this repo's PHP grammar already has (`tree-sitter-php` ships
// `tree-sitter-php.wasm`, matching; C# is the first Tier 1/2 language where they diverge).
//
// ── Capture-group naming convention ──
//
//   declarationsQuery:
//     @declaration.class            whole node — a `class` declaration
//     @declaration.class.name       the class's bare name
//     @declaration.interface        whole node — an `interface` declaration
//     @declaration.interface.name   the interface's bare name
//     @declaration.method           whole node — a method declared inside a class OR interface
//                                    body alike (an interface's own abstract method has no
//                                    `body:` field — still captured, just never produces any
//                                    `@call` matches inside it). C# has no free top-level function
//                                    outside a class/interface/struct, so there is no
//                                    `function`-kind pattern here. The dispatch class's generic
//                                    ancestor-containment walk (the same one TypeScript/PHP/Java/
//                                    Ruby/C++ use) resolves the enclosing class/interface name —
//                                    `method_declaration` is always textually nested inside its
//                                    own class/interface's range (even when that class itself sits
//                                    inside a `namespace` block, which is simply not captured as
//                                    its own declaration and so is transparently skipped by the
//                                    ancestor walk), so no `explicitEnclosingName` is needed.
//     @declaration.method.name      the method's bare name
//     NOT captured: `struct_declaration`/`record_declaration`/`enum_declaration` — a documented,
//     accepted Tier 2 scope limit (not exercised by this phase's fixtures).
//
//   callsQuery:
//     @call         whole node — an `invocation_expression`, receiver-less (`Add(a, b)`, implicit
//                    `this`) or qualified (`Helper.DoubleIt(sum)`)
//     @call.callee  the bare (unqualified) method name — a plain identifier for the receiver-less
//                    form, or the trailing `name:` field of a `member_access_expression` for the
//                    qualified form

export const CSHARP_DECLARATIONS_QUERY = `
(class_declaration
  name: (identifier) @declaration.class.name) @declaration.class

(interface_declaration
  name: (identifier) @declaration.interface.name) @declaration.interface

(method_declaration
  name: (identifier) @declaration.method.name) @declaration.method
`;

export const CSHARP_CALLS_QUERY = `
(invocation_expression
  function: (identifier) @call.callee) @call

(invocation_expression
  function: (member_access_expression
    name: (identifier) @call.callee)) @call
`;
