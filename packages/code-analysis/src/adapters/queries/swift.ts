// Tree-sitter query patterns for Swift (Tier 2 language, docs/plans/plan-code-ast-analysis.md
// Phase 6 — intra-file extraction only, NO import-statement query: "Tier 2 never resolves
// imports". `CrossFileResolver.supports("swift")` must always return `false` — enforced
// structurally by there being no Swift adapter file anywhere, not by a runtime check.
//
// This file exports ONLY query strings — no parsing, no tree-walking, no DTO construction, same
// convention as every other `adapters/queries/<language>.ts` file. `tree-sitter-code-parser.ts`
// is the sole consumer.
//
// GRAMMAR SOURCE, documented deviation from this package's usual "one grammar package per
// language, its own `.wasm`" convention: the canonical `tree-sitter-swift` npm package ships no
// prebuilt `.wasm` at all (only native `.node` prebuilds + raw C source — building one would
// need the tree-sitter CLI + Emscripten, unavailable in this pipeline), and no legitimate
// single-language Swift-WASM package exists on npm (a targeted search surfaced only
// low-provenance/newly-published packages that were rejected as a supply-chain risk, not used).
// This adapter instead loads Swift's grammar from `tree-sitter-wasms` (Gregoor/tree-sitter-wasms
// on GitHub — an established, actively-maintained, 1M+-monthly-download bundle of prebuilt
// tree-sitter grammar `.wasm` files), consuming ONLY its `out/tree-sitter-swift.wasm` — no other
// language's `.wasm` from that bundle is ever loaded or referenced. `package.json` therefore
// carries `tree-sitter-wasms` as a real, if unusual, dependency for this one language alone.
//
// ── Capture-group naming convention ──
//
//   declarationsQuery:
//     @declaration.class            whole node — a `class` OR a `struct` declaration.
//                                    DOCUMENTED, ACCEPTED LIMITATION: this (older, ~0.4.x-era)
//                                    grammar build represents both with the IDENTICAL
//                                    `class_declaration` node type (verified by direct probe of
//                                    the real grammar — no distinct `struct_declaration` node
//                                    exists to query against), so both are reported as
//                                    `kind: 'class'` (SymbolKind is "display/metadata only —
//                                    entities.type stays 'symbol'", per ports.ts's own
//                                    DeclaredSymbol comment, so this never affects entity
//                                    identity/collision-avoidance). `enum`/`actor`/`extension`
//                                    are likewise not captured here — a documented, accepted
//                                    Tier 2 scope limit, not exercised by this phase's fixtures.
//     @declaration.class.name       the bare name
//     @declaration.interface        whole node — a `protocol` declaration (a genuinely distinct
//                                    node type here, `protocol_declaration`, unlike Kotlin's
//                                    interface-via-class_declaration situation)
//     @declaration.interface.name   the protocol's bare name. A protocol's own requirement
//                                    methods (`protocol_function_declaration`, no body) are NOT
//                                    captured as declarations — same "no callable body to
//                                    attribute a call to" reasoning Rust's trait-signature
//                                    exclusion already documents; structurally excluded here too,
//                                    since this file's method pattern only matches the DIFFERENT
//                                    `function_declaration` node type, never
//                                    `protocol_function_declaration`.
//     @declaration.function         whole node, SymbolKind 'function' — a `func` that is a DIRECT
//                                    child of `source_file` (top-level, free function). Anchored
//                                    this way because Swift's grammar gives a top-level `func` and
//                                    a class-body `func` the IDENTICAL node type
//                                    (`function_declaration`) — the same node-type-reuse situation
//                                    Kotlin's/Rust's/Ruby's own query files document.
//     @declaration.function.name    the function's bare name
//     @declaration.method           whole node, SymbolKind 'method' — a `func` that is a DIRECT
//                                    child of a `class_body` node (covers a class/struct body
//                                    alike, since both share the same `class_body` node type here)
//     @declaration.method.name      the method's bare name
//
//   callsQuery:
//     @call         whole node — a `call_expression`, receiver-less (`helper(a, b)`) or qualified
//                    through a navigation expression (`helper.doSomething(a, b)`)
//     @call.callee  the bare (unqualified) name being called: the call's own leading
//                    `simple_identifier` for the receiver-less form, or the innermost `suffix:`
//                    field of a `navigation_expression`'s `navigation_suffix` for the qualified
//                    form (this grammar names that field chain explicitly, unlike Kotlin's
//                    positional-only `navigation_expression`)

export const SWIFT_DECLARATIONS_QUERY = `
(source_file
  (function_declaration
    name: (simple_identifier) @declaration.function.name) @declaration.function)

(class_body
  (function_declaration
    name: (simple_identifier) @declaration.method.name) @declaration.method)

(class_declaration
  name: (type_identifier) @declaration.class.name) @declaration.class

(protocol_declaration
  name: (type_identifier) @declaration.interface.name) @declaration.interface
`;

export const SWIFT_CALLS_QUERY = `
(call_expression
  . (simple_identifier) @call.callee) @call

(call_expression
  (navigation_expression
    suffix: (navigation_suffix
      suffix: (simple_identifier) @call.callee))) @call
`;
