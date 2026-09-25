import type { CodeFileAnalysis } from "./dtos.js";

/**
 * Parses a single source file into chunk units plus intra-file symbols/calls and unresolved
 * imports. Owned by the domain (architecture rule 3); implemented by
 * `adapters/tree-sitter-code-parser.ts`.
 */
export interface CodeParser {
  supports(language: string): boolean;
  // Synchronous — tree-sitter's parse() call is CPU-bound, not I/O, once the grammar is
  // loaded (loading itself is async). Returning a plain value rather than a Promise keeps
  // every call site simple and matches DefaultChunker's own existing synchronous
  // Chunker.chunk(doc): Chunk[] port. `repo`/`branch` are required so `qualifiedName` can be
  // genuinely collision-safe (see dtos.ts's DeclaredSymbol.qualifiedName). `timeoutMicros` is
  // required, not defaulted inside the adapter, so every call site makes its own timeout
  // budget choice explicitly rather than silently inheriting one default.
  parseFile(input: {
    content: string;
    language: string;
    path: string;
    repo: string;
    branch: string;
    timeoutMicros: number;
  }): CodeFileAnalysis | null;
  // null = parse failure (malformed syntax, unsupported construct, or the file exceeds this
  // port's own size/complexity guard). Never throws for a parse-quality reason.

  // Optional — warms a language's grammar ahead of the first parseFile() call for it. Purely a
  // latency optimization (parseFile() lazily loads grammars on demand regardless), so it's
  // optional on the port rather than forcing every CodeParser implementation to have a concept
  // of "preloading" (e.g. one with no lazy-load cost at all). Cross-file resolvers call this
  // via `this.codeParser.preloadLanguage?.(...)` — never by reaching past the port with an
  // `instanceof` check against a concrete adapter.
  preloadLanguage?(language: string): Promise<void>;
}

/**
 * Cross-file import resolution — Phase 4 of docs/plans/plan-code-ast-analysis.md. Owned by the
 * domain (architecture rule 3); implemented per-language by e.g.
 * `adapters/typescript-cross-file-resolver.ts`. `resolve-cross-file-edges.ts` (indexing/app, a
 * later phase) is the sole caller: it re-parses every file in one container, aggregates each
 * file's raw `ImportReference`s into `UnresolvedImport`s, calls `resolve()` once per language
 * present, and maps the returned `ResolvedImportEdge[]` onto the EXISTING
 * `EntityExtractionRelationshipWrite` shape for `GraphStore.upsertEntities` — no new write path
 * (see this phase's "Design revised substantially after plan-review" for why).
 */
export interface UnresolvedImport {
  documentSourceID: string; // matches documents.source_id — the file this import came from
  path: string;
  language: string;
  importedName: string;
  fromModule: string;
  usedBy: string[]; // qualifiedNames
}

export interface ResolvedImportEdge {
  fromQualifiedName: string; // the local symbol that referenced the import
  toQualifiedName: string | null; // the resolved target symbol's qualifiedName when
  // determinable, else null (see "target resolution" below)
  toPath: string; // the resolved target file — always present when resolved
  toModule: string; // raw module specifier, kept for traceability/debugging
}

export interface CrossFileResolver {
  supports(language: string): boolean;
  // repoFiles is the current file listing for ONE container (one repository+branch) — this
  // port never reaches across containers. `content` is included (corrected after
  // `plan-review` — the original signature had no way for a resolver to actually read a
  // config file like tsconfig.json/composer.json/go.mod, which every Tier 1 resolver needs;
  // `resolve-cross-file-edges.ts` already reads every file's content for re-parsing, so
  // passing it through here is free, not new I/O).
  //
  // ASYNC (docs/plans/plan-extend-graph.md Phase 9, "Port-signature correction"): widened from a
  // synchronous return to `Promise<ResolvedImportEdge[]>` — a DECIDED call, not re-litigated
  // per-caller. Every other cross-module port in this repo (`Embedder.embed`, `Enricher`'s five
  // methods, `ChatModel.generateJSON`) is already async; a synchronous `CrossFileResolver` was
  // the one outlier. The four Tier 1 resolvers (typescript/php/go/python) gained `async` on this
  // same change (a pure signature change — none of their bodies do any async work); Java/Kotlin
  // (this phase) are async from the start. `resolve-cross-file-edges.ts`'s existing `async
  // execute()` just gained one `await` at its call site.
  resolve(
    imports: UnresolvedImport[],
    repoFiles: { path: string; language: string; content: string }[],
  ): Promise<ResolvedImportEdge[]>;
}
