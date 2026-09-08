// Tree-sitter query patterns for Java (Tier 2 language, docs/plans/plan-code-ast-analysis.md
// Phase 6 — intra-file extraction only, NO import-statement query: "Tier 2 never resolves
// imports". `CrossFileResolver.supports("java")` must always return `false` — enforced
// structurally by there being no Java adapter file anywhere, not by a runtime check.
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file. `tree-sitter-code-parser.ts`
// is the sole consumer.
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
//                                    `@call` matches inside it). Java has no free top-level
//                                    function outside a class/interface, so there is no
//                                    `function`-kind pattern here (nothing would ever match it).
//                                    The dispatch class's generic ancestor-containment walk (the
//                                    same one TypeScript/PHP/C#/Ruby use) resolves the enclosing
//                                    class/interface name for `qualifiedName` — `method_declaration`
//                                    is always textually nested inside its own class/interface's
//                                    range, so no `explicitEnclosingName` is needed.
//     @declaration.method.name      the method's bare name
//     NOT captured: `enum_declaration`/`record_declaration`/`annotation_type_declaration` — a
//     documented, accepted Tier 2 scope limit (not exercised by this phase's fixtures).
//
//   callsQuery:
//     @call         whole node — a `method_invocation`, receiver-less (`add(a, b)`) or qualified
//                    (`Helper.doubleIt(sum)`, `this.add(a, b)`)
//     @call.callee  the bare (unqualified) method name — the `name:` field is present on every
//                    `method_invocation` regardless of whether an `object:` field is also present,
//                    so one pattern covers both forms uniformly.

export const JAVA_DECLARATIONS_QUERY = `
(class_declaration
  name: (identifier) @declaration.class.name) @declaration.class

(interface_declaration
  name: (identifier) @declaration.interface.name) @declaration.interface

(method_declaration
  name: (identifier) @declaration.method.name) @declaration.method
`;

export const JAVA_CALLS_QUERY = `
(method_invocation
  name: (identifier) @call.callee) @call
`;
