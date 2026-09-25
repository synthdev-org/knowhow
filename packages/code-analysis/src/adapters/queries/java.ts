// Tree-sitter query patterns for Java. Originally a Tier 2 language with intra-file extraction
// only (docs/plans/plan-code-ast-analysis.md Phase 6); promoted to real cross-file resolution by
// docs/plans/plan-extend-graph.md Phase 9 (Workstream C, JVM cluster) — this file now ALSO
// exports `JAVA_IMPORTS_QUERY`, and `JAVA_CALLS_QUERY` gained qualifier/instantiation capture so a
// call through an imported class (`Helper.doubleIt(x)`, `new Calculator()`) actually attributes
// back to its import, mirroring Go's own qualifier fix (`queries/go.ts`'s header comment).
// `CrossFileResolver.supports("java")` now returns `true` — see `../java-cross-file-resolver.ts`.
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
//     @call         whole node — a `method_invocation` (receiver-less or qualified) OR an
//                    `object_creation_expression` (`new Calculator()` — Phase 9: instantiating an
//                    imported/local class is exactly how idiomatic Java code "uses" a cross-file
//                    class, so it counts as a call for `usedBy` attribution purposes).
//     @call.callee  the bare (unqualified) name: a `method_invocation`'s trailing method name
//                    regardless of qualification, or an `object_creation_expression`'s simple
//                    type name.
//     @call.qualifier  present only for a `method_invocation` whose `object:` field is a plain
//                    identifier (`Helper` in `Helper.doubleIt(x)`, `this` is never captured here
//                    since `this`/`super` aren't `identifier` nodes) — checked against the file's
//                    imports BEFORE falling back to `@call.callee` alone, the same
//                    qualifier-then-fallback dispatch Go's own `@call.qualifier` already
//                    established (`tree-sitter-code-parser.ts`'s `assembleAnalysis`). There are
//                    two `method_invocation` patterns below on purpose (the Go precedent's own
//                    reasoning): a broader one with no `object:` constraint, so a call whose
//                    object isn't a plain identifier (a chained/call-returning receiver) is still
//                    captured, just without a qualifier, and a narrower one constrained to an
//                    `object:` identifier, which additionally captures `@call.qualifier` — both
//                    can match the SAME `method_invocation` node when its object is a plain
//                    identifier; the dispatch class's extractor merges those matches by node range
//                    rather than double-counting the call.
//
//   importsQuery:
//     @import.path   the imported symbol's full dotted name as written (e.g.
//                     "com.acme.pricing.Calculator") — a `scoped_identifier` for the common
//                     multi-segment case, or a bare `identifier` for the rare single-segment/
//                     default-package case. `@import.spec` is the whole `import_declaration`,
//                     used only by the extractor to detect (and drop) a wildcard (`import
//                     com.acme.pricing.*;`) or `static` import by inspecting its own source text —
//                     neither of those is captured/resolved by this query itself (a wildcard names
//                     no specific class; a static import's dotted path names a member, not a
//                     class, and this port's own contract is "dropped, never guessed" for anything
//                     it can't confidently resolve).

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

(method_invocation
  object: (identifier) @call.qualifier
  name: (identifier) @call.callee) @call

(object_creation_expression
  type: (type_identifier) @call.callee) @call
`;

export const JAVA_IMPORTS_QUERY = `
(import_declaration
  (scoped_identifier) @import.path) @import.spec

(import_declaration
  (identifier) @import.path) @import.spec
`;
