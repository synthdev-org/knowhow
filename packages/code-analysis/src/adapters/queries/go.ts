// Tree-sitter query patterns for the Go grammar (`tree-sitter-go`), one of the four Tier 1
// languages (docs/specs/spec-code-ast-analysis.md, docs/plans/plan-code-ast-analysis.md Phase 2).
//
// This file exports ONLY the query strings, proven correct by go.test.ts against real fixtures
// via the real grammar. It deliberately does not build `CodeFileAnalysis`/`DeclaredSymbol` DTOs
// or assemble `qualifiedName`/`localCalls` — that assembly is
// `adapters/tree-sitter-code-parser.ts`'s job (a later phase's shared per-language dispatch
// class, built by a different agent), which consumes these queries plus the equivalent files for
// the other three Tier 1 languages.
//
// ---------------------------------------------------------------------------------------------
// Capture-group naming convention (read by the dispatch class above; kept identical in shape
// across every `adapters/queries/<language>.ts` file so that class can treat each language
// uniformly rather than special-casing capture names per grammar):
//
// Declarations query (`GO_DECLARATIONS_QUERY`):
//   @declaration.function   whole node, SymbolKind 'function' — a top-level `func name(...) {}`
//   @declaration.method     whole node, SymbolKind 'method'   — `func (recv T) name(...) {}`
//   @declaration.class      whole node, SymbolKind 'class'    — `type Name struct {...}`. Go has
//                            no `class` keyword; a struct is the closest analog and is exactly
//                            what a method's receiver names, so it plays the "class" role needed
//                            for dotted qualifiedName construction (e.g. `Name.Method`).
//   @declaration.interface  whole node, SymbolKind 'interface' — `type Name interface {...}`
//   @declaration.type       whole node, SymbolKind 'type' — any other `type Name ...`
//                            definition/alias (numeric/string aliases, slices, maps, func types,
//                            pointer types, generics, qualified/parenthesized types, ...)
//   @declaration.name       the bare identifier holding the declared name — present on every
//                            match above (function/method/class/interface/type alike), so the
//                            consumer can read it uniformly regardless of which of the five
//                            capture names matched.
//   @declaration.receiver   method declarations only: the bare receiver type name (`Name` in
//                            both `func (c *Name) Method()` and `func (c Name) Method()`) — the
//                            dispatch class uses this to build the dotted `Name.Method`
//                            qualifiedName segment for methods, the same way a class-scoped
//                            method would be qualified in the other Tier 1 languages.
//
// Calls query (`GO_CALLS_QUERY`):
//   @call.expression   whole call_expression node — its source position is how the dispatch
//                       class attributes a call to whichever declared symbol's body contains it.
//   @call.callee        the bare name being called: a plain identifier (`helper(...)`) or the
//                        field name of a selector expression (`c.Method(...)`, `pkg.Func(...)`).
//                        Package-qualified and receiver-qualified calls both collapse to their
//                        bare trailing name, matching `DeclaredSymbol.localCalls`'s "bare names
//                        called, resolved only within this file's own declared symbols" contract
//                        — a call to an unresolvable bare name is simply dropped by the consumer,
//                        never invented as a relationship here.
//   @call.qualifier      FIXED (was a discovered gap): present only when a selector call's own
//                        object is a plain identifier (`pkg` in `pkg.Func()`, `c` in
//                        `c.Method()`) — needed because Go's idiomatic calling convention always
//                        qualifies a cross-package reference with its package identifier, so
//                        `@call.callee` alone ("Func") never matches an import bound as "pkg";
//                        the dispatch class (`tree-sitter-code-parser.ts`'s `assembleAnalysis`)
//                        checks `@call.qualifier` against the file's imports FIRST, falling back
//                        to `@call.callee` (e.g. for a receiver-qualified `c.Method()` call, where
//                        "c" is never an import) exactly as before. There are two selector
//                        patterns below on purpose — a broader one with no operand constraint (so
//                        a call through a non-identifier operand, e.g. a chained/call-returning
//                        receiver, is still captured, just without a qualifier) and a narrower one
//                        constrained to an identifier operand (which additionally captures
//                        `@call.qualifier`) — tree-sitter's query language has no "capture only
//                        if this type, else still match" construct, so both patterns can match the
//                        SAME call_expression node when its operand is a plain identifier; the
//                        dispatch class's `extractGoCalls` merges those matches by node range
//                        rather than double-counting the call.
//
// Imports query (`GO_IMPORTS_QUERY`):
//   @import.spec    whole import_spec node — one match per `import` line/entry.
//   @import.alias    optional: the explicit alias (`m "math"`), blank (`_ "embed"`), or dot
//                     (`. "fmt"`) token, present only when the source actually writes one.
//   @import.path     the raw, still-quoted string literal holding the import path as written
//                     (e.g. `"math"`) — quote-stripping is the consumer's job, not the query's.
// ---------------------------------------------------------------------------------------------

export const GO_DECLARATIONS_QUERY = `
(function_declaration
  name: (identifier) @declaration.name) @declaration.function

(method_declaration
  receiver: (parameter_list
    (parameter_declaration
      type: (pointer_type (type_identifier) @declaration.receiver)))
  name: (field_identifier) @declaration.name) @declaration.method

(method_declaration
  receiver: (parameter_list
    (parameter_declaration
      type: (type_identifier) @declaration.receiver))
  name: (field_identifier) @declaration.name) @declaration.method

(type_declaration
  (type_spec
    name: (type_identifier) @declaration.name
    type: (struct_type)) @declaration.class)

(type_declaration
  (type_spec
    name: (type_identifier) @declaration.name
    type: (interface_type)) @declaration.interface)

(type_declaration
  (type_spec
    name: (type_identifier) @declaration.name
    type: [
      (array_type)
      (channel_type)
      (function_type)
      (generic_type)
      (map_type)
      (negated_type)
      (pointer_type)
      (qualified_type)
      (slice_type)
      (type_identifier)
      (parenthesized_type)
    ]) @declaration.type)
`;

export const GO_CALLS_QUERY = `
(call_expression
  function: (identifier) @call.callee) @call.expression

(call_expression
  function: (selector_expression
    field: (field_identifier) @call.callee)) @call.expression

(call_expression
  function: (selector_expression
    operand: (identifier) @call.qualifier
    field: (field_identifier) @call.callee)) @call.expression
`;

export const GO_IMPORTS_QUERY = `
(import_spec
  name: [
    (package_identifier)
    (blank_identifier)
    (dot)
  ]? @import.alias
  path: [
    (interpreted_string_literal)
    (raw_string_literal)
  ] @import.path) @import.spec
`;
