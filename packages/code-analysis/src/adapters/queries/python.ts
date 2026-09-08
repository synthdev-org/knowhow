// Tree-sitter query strings for Python, consumed by `adapters/tree-sitter-code-parser.ts` (a
// later, separate change — see docs/plans/plan-code-ast-analysis.md Phase 2's "one query-pattern
// file per language" bullet). This file only produces query strings; it does not walk the tree,
// build `qualifiedName`s, or construct `CodeFileAnalysis`/`DeclaredSymbol`/`ImportReference`
// values — that dispatch/assembly logic belongs to the shared `TreeSitterCodeParser` class.
//
// Capture-group naming convention (the contract the integration agent relies on):
//
// 1. DECLARATIONS (`PYTHON_DECLARATIONS_QUERY`) — three patterns, each producing one match per
//    declared symbol:
//      - `@declaration.function` / `@declaration.function.name` — a module-level (top-level)
//        `def`. The whole-node capture is on `@declaration.function` (use its `.text` for
//        `CodeUnit.content`); the bare name is `@declaration.function.name`.
//      - `@declaration.class` / `@declaration.class.name` — a module-level `class`.
//      - `@declaration.method` / `@declaration.method.name` / `@declaration.method.className`
//        — a `def` that is a direct statement inside a class body. `@declaration.method.className`
//        captures the *immediately* enclosing class's bare name so the consumer can build a
//        dotted `qualifiedName` (`ClassName.methodName`, per the plan's Phase 2 DTO comment).
//    The capture-name suffix after `declaration.` (`function` | `class` | `method`) maps 1:1 onto
//    `DeclaredSymbol.SymbolKind`. Python has no `interface`/`type` construct, so this file never
//    emits those two `SymbolKind` values — that's expected, not a gap.
//    Known, accepted scope limit (matches this phase's fixtures, not a claim of full coverage):
//    a decorated `def`/`class` (`@decorator\ndef foo(): ...`) is wrapped in a `decorated_definition`
//    node one level up, so it is NOT matched by these patterns today — a later phase can extend
//    this query with a `decorated_definition`-aware pattern if/when that gap needs closing.
//    Likewise, only one level of method nesting is matched directly (a method inside a class
//    nested inside another class would need the consumer to walk ancestors itself); Tier 1 Python
//    fixtures never exercise that shape.
//
// 2. CALLS (`PYTHON_CALLS_QUERY`) — two patterns, both producing a `@call.callee` capture holding
//    the BARE name of the thing being called (never a dotted/qualified path): a direct call
//    (`foo()`) and an attribute call (`self.foo()`, `obj.foo()` — only the trailing attribute
//    name is captured, e.g. `foo`). This matches the plan's `localCalls` semantics: "matching
//    call-expression targets against the same file's own declared-symbol names only" — the
//    consumer resolves each `@call.callee` bare name against the file's own declared symbols
//    (`localCalls`) or its `ImportReference`s (`usedBy`), and silently drops anything that
//    matches neither.
//
// 3. IMPORTS (`PYTHON_IMPORTS_QUERY`) — six patterns covering Python's import forms. Every
//    pattern captures `@import.specifier` (the raw dotted module/name text as written) and,
//    where applicable, `@import.fromModule` and `@import.alias`:
//      - `import a.b.c`              → `@import.specifier` = "a.b.c" (no `@import.fromModule`)
//      - `import a.b.c as x`         → `@import.specifier` = "a.b.c", `@import.alias` = "x"
//      - `from a.b import c`        → `@import.fromModule` = "a.b", `@import.specifier` = "c"
//      - `from a.b import c as x`   → `@import.fromModule` = "a.b", `@import.specifier` = "c",
//                                      `@import.alias` = "x"
//      - `from .pricing import c`   → `@import.fromModule` = ".pricing" (the whole
//                                      `relative_import` node's own raw text — dots plus any
//                                      dotted path after them), `@import.specifier` = "c"
//      - `from ..shared import c as x` → `@import.fromModule` = "..shared",
//                                      `@import.specifier` = "c", `@import.alias` = "x"
//    A bare `from . import c` (no dotted path after the dots) still matches the relative
//    patterns — `module_name` is a `relative_import` node containing only an `import_prefix`,
//    whose captured text is just the dots (e.g. "."), which is exactly what
//    `python-cross-file-resolver.ts`'s `parseRelativeSpecifier` expects (a bare "." → level 1,
//    empty remainder → the submodule named by `importedName` itself).
//    Mapping onto `ImportReference`: `fromModule` = `@import.fromModule` when present, else
//    `@import.specifier` (a plain `import a.b.c` has no separate "from" clause — the module IS
//    the specifier); `importedName` = `@import.alias` when present, else `@import.specifier` —
//    i.e. `importedName` is always the LOCAL bound name a call site would actually reference,
//    matching how `ImportReference.usedBy` needs to line up against `localCalls`-style bare
//    names collected elsewhere in the file.
//    Verified against the real `tree-sitter-python` grammar (not assumed from docs): a relative
//    import's `module_name` field is a `relative_import` node — `(relative_import (import_prefix)
//    (dotted_name)?)` — never a plain `dotted_name`, which is why the two patterns below capture
//    `(relative_import)` itself rather than reusing the absolute-import patterns' `(dotted_name)`
//    capture.

export const PYTHON_DECLARATIONS_QUERY = `
(module
  (function_definition
    name: (identifier) @declaration.function.name) @declaration.function)

(module
  (class_definition
    name: (identifier) @declaration.class.name) @declaration.class)

(module
  (class_definition
    name: (identifier) @declaration.method.className
    body: (block
      (function_definition
        name: (identifier) @declaration.method.name) @declaration.method)))
`;

export const PYTHON_CALLS_QUERY = `
(call
  function: (identifier) @call.callee) @call.expression

(call
  function: (attribute
    attribute: (identifier) @call.callee)) @call.expression
`;

export const PYTHON_IMPORTS_QUERY = `
(import_statement
  name: (dotted_name) @import.specifier) @import.statement

(import_statement
  name: (aliased_import
    name: (dotted_name) @import.specifier
    alias: (identifier) @import.alias)) @import.statement

(import_from_statement
  module_name: (dotted_name) @import.fromModule
  name: (dotted_name) @import.specifier) @import.statement

(import_from_statement
  module_name: (dotted_name) @import.fromModule
  name: (aliased_import
    name: (dotted_name) @import.specifier
    alias: (identifier) @import.alias)) @import.statement

(import_from_statement
  module_name: (relative_import) @import.fromModule
  name: (dotted_name) @import.specifier) @import.statement

(import_from_statement
  module_name: (relative_import) @import.fromModule
  name: (aliased_import
    name: (dotted_name) @import.specifier
    alias: (identifier) @import.alias)) @import.statement
`;
