// Pure classification of which ingest-time code-analysis outcome a document
// hit (docs/plans/plan-code-ast-analysis.md Phase 3, "Composition root":
// "Every IndexDocument/ReindexDocument call still logs which branch it
// took... closing the original draft's 'invisible until someone reads code'
// gap"). Kept here, DB-free and I/O-free, so it is unit-testable directly
// (rule-testing rule 1) and reused verbatim by both `app/index-document.ts`
// and `app/reindex-document.ts` — a plain pure function, not the kind of
// "independently duplicated" try/catch degrade LOGIC those two files'
// `enrichmentLayerConfigResolver` blocks are (see their own doc comments for
// why THAT stays duplicated); this is ordinary DRY reuse of a pure
// classifier, same convention as `index-query-filters.ts`'s exported pure
// functions.

import type { CodeParser } from "@knowhow/code-analysis";

/** `document.metadata` is typed `Record<string, unknown>` — read via an
 * explicit `Partial<...>` cast plus presence check (this codebase's existing
 * convention, `document-mapper.ts`'s `stored.metadata.format as
 * DocumentFormat | undefined`), never a bare unchecked cast. */
export interface CodeDocumentMetadata {
  language: string;
  path: string;
  repo: string;
  branch: string;
}

/** Only meaningful for `format === "code"` documents — `null` for every
 * other format, since "unsupported language"/"parse failed" has no meaning
 * for a non-code document (no log is emitted for those). `codeAnalysis ===
 * null` (a real parse attempt failed) is distinguished from
 * `codeParser`/metadata/`supports()` never letting a parse attempt happen at
 * all — a distinct, more specific `failureReason`
 * (guard-size/guard-node-count/guard-timeout/syntax-error) for the former is
 * separately logged by the composition root's own `onParseFailure` callback
 * wired into `TreeSitterCodeParser` (correlatable by `path`/`language`),
 * since `CodeParser.parseFile`'s frozen return type (`CodeFileAnalysis |
 * null`) carries no failure-reason data across the port itself. */
export type CodeAnalysisBranch = "ast" | "fallback-unsupported-language" | "fallback-parse-failed";

export function determineCodeAnalysisBranch(
  documentFormat: string,
  codeMetadata: Partial<CodeDocumentMetadata>,
  codeParser: CodeParser | undefined,
  codeAnalysis: unknown,
): CodeAnalysisBranch | null {
  if (documentFormat !== "code") {
    return null;
  }
  if (codeAnalysis !== null && codeAnalysis !== undefined) {
    return "ast";
  }
  const parseWasAttempted =
    !!codeParser &&
    typeof codeMetadata.language === "string" &&
    typeof codeMetadata.path === "string" &&
    typeof codeMetadata.repo === "string" &&
    typeof codeMetadata.branch === "string" &&
    codeParser.supports(codeMetadata.language);
  return parseWasAttempted ? "fallback-parse-failed" : "fallback-unsupported-language";
}
