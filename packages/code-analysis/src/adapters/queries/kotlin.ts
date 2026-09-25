// Tree-sitter query patterns for Kotlin. Originally a Tier 2 language with intra-file extraction
// only (docs/plans/plan-code-ast-analysis.md Phase 6); promoted to real cross-file resolution by
// docs/plans/plan-extend-graph.md Phase 9 (Workstream C, JVM cluster) — this file now ALSO
// exports `KOTLIN_IMPORTS_QUERY`, and `KOTLIN_CALLS_QUERY` gained qualifier capture so a call
// through an imported name (`Helper.transform(x)`) attributes back to its import, mirroring
// Go's/Java's own qualifier fix. `CrossFileResolver.supports("kotlin")` now returns `true` — see
// `../kotlin-cross-file-resolver.ts`. Kotlin has no separate `new` keyword — a constructor call
// (`Calculator()`) is already syntactically identical to an ordinary function call, so it's
// already covered by the existing receiver-less `call_expression` pattern below with no dedicated
// "instantiation" pattern needed (unlike Java's `object_creation_expression`).
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file. `tree-sitter-code-parser.ts`
// is the sole consumer. Grammar package: `@tree-sitter-grammars/tree-sitter-kotlin` (the
// tree-sitter-grammars org's maintained fork), NOT the plain `tree-sitter-kotlin` npm package —
// verified the plain package ships no prebuilt `.wasm` at all (only native `.node` prebuilds and
// raw C source, which would need the tree-sitter CLI + Emscripten to build, unavailable in this
// pipeline); the org package ships `tree-sitter-kotlin.wasm` directly at its package root, same
// "one grammar package per language, ships its own `.wasm`" shape every other Tier 1/2 language
// dependency already follows.
//
// ── Capture-group naming convention ──
//
//   declarationsQuery:
//     @declaration.class            whole node — a `class`, an `interface`, OR an `object`
//                                    declaration. DOCUMENTED, ACCEPTED LIMITATION: this grammar
//                                    represents `class` and `interface` with the IDENTICAL
//                                    `class_declaration` node type (verified by direct probe of
//                                    the real grammar — no distinct `interface` node exists to
//                                    query against), so this port's `kind: 'interface'` value is
//                                    unreachable for Kotlin; every one of these three forms is
//                                    reported as `kind: 'class'` (SymbolKind is "display/metadata
//                                    only — entities.type stays 'symbol'", per ports.ts's own
//                                    DeclaredSymbol comment, so this never affects entity
//                                    identity/collision-avoidance). `enum class`/`data class`/
//                                    `typealias` are likewise not distinguished — same node type,
//                                    same accepted limitation, not exercised by this phase's
//                                    fixtures.
//     @declaration.class.name       the bare name (identical field shape on `object_declaration`)
//     @declaration.function         whole node, SymbolKind 'function' — a `fun` that is a DIRECT
//                                    child of `source_file` (top-level, free function). Anchored
//                                    this way because Kotlin's grammar gives a top-level `fun`
//                                    and a class-body `fun` the IDENTICAL node type
//                                    (`function_declaration`) — the same node-type-reuse
//                                    situation Rust's/Ruby's own query files document for
//                                    `fn`/`def`.
//     @declaration.function.name    the function's bare name
//     @declaration.method           whole node, SymbolKind 'method' — a `fun` that is a DIRECT
//                                    child of any `class_body` node (covers a class/interface/
//                                    object body alike, since all three share the same
//                                    `class_body` node type here — including a nested
//                                    `companion_object`'s own `class_body`: DOCUMENTED, ACCEPTED
//                                    LIMITATION — a companion method's `qualifiedName` collapses
//                                    to `ClassName.methodName` via the generic ancestor-
//                                    containment walk, silently dropping "Companion" from the
//                                    path, since `companion_object` itself is never captured as
//                                    its own declaration).
//     @declaration.method.name      the method's bare name
//
//   callsQuery:
//     @call         whole node — a `call_expression`, receiver-less (`helper(a, b)`) or qualified
//                    through a navigation expression (`helper.doSomething(a, b)`,
//                    `this.internalCall()`)
//     @call.callee  the bare (unqualified) name being called: the call's own leading identifier
//                    for the receiver-less form, or the trailing identifier of a
//                    `navigation_expression`'s own `(object) (fieldName)` positional shape (this
//                    grammar defines no named fields on `navigation_expression`, unlike C#'s
//                    `member_access_expression`) for the qualified form
//     @call.qualifier  present only when a qualified call's own receiver is a plain identifier
//                    (`Helper` in `Helper.transform(x)`) — checked against the file's imports
//                    BEFORE falling back to `@call.callee` alone, same dispatch order as Go/Java's
//                    own `@call.qualifier`. This pattern co-matches the same `call_expression` node
//                    the existing qualified pattern above already matches (both fire for a
//                    plain-identifier receiver) — the dispatch class's extractor merges by node
//                    range rather than double-counting the call.
//
//   importsQuery:
//     @import.path   the imported symbol's full dotted name as written (e.g.
//                     "com.acme.pricing.Calculator"). `@import.spec` is the whole `import` node,
//                     used only by the extractor to detect (and drop) a wildcard
//                     (`import com.acme.pricing.*`) or an `as`-aliased import by inspecting its
//                     own source text — neither is resolved by this query itself (this port's own
//                     contract: "dropped, never guessed" for anything it can't confidently
//                     resolve to one specific class).

export const KOTLIN_DECLARATIONS_QUERY = `
(source_file
  (function_declaration
    name: (identifier) @declaration.function.name) @declaration.function)

(class_body
  (function_declaration
    name: (identifier) @declaration.method.name) @declaration.method)

(class_declaration
  name: (identifier) @declaration.class.name) @declaration.class

(object_declaration
  name: (identifier) @declaration.class.name) @declaration.class
`;

export const KOTLIN_CALLS_QUERY = `
(call_expression
  . (identifier) @call.callee) @call

(call_expression
  (navigation_expression
    (_)
    (identifier) @call.callee)) @call

(call_expression
  (navigation_expression
    (identifier) @call.qualifier
    (identifier) @call.callee)) @call
`;

export const KOTLIN_IMPORTS_QUERY = `
(import
  (qualified_identifier) @import.path) @import.spec
`;
