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

// -----------------------------------------------------------------------
// Secondary confirming signal (docs/plans/plan-extend-graph.md Phase 6,
// "Build minimal queryable per-tenant, per-language code-corpus telemetry")
// — distinguishes "labeled as language X" (Phase 6's own
// getCodeLanguageDistribution, a count over `documents.metadata->>'language'`)
// from "actually reaching a successful AST parse for language X" (this
// aggregate, over `ingest-pipeline.ts`'s own `logCodeAnalysisBranch` event).
// Reuses that existing log event's shape verbatim — no new telemetry emission,
// just a new, pure, DB-free aggregation over it (same "kept here, DB-free and
// I/O-free, so it is unit-testable directly" rationale as
// `determineCodeAnalysisBranch` above). Feeding this real `console.info` NDJSON
// output through it (e.g. piped through a log-shipping/parsing step) is a
// later, out-of-scope concern (Phase 8's usage ranking) — this phase only
// builds the aggregation itself.
// -----------------------------------------------------------------------

/** The subset of `logCodeAnalysisBranch`'s logged fields this aggregation
 * needs — `language` mirrors that function's own `codeMetadata.language ??
 * null` field exactly (a `null` language is grouped under `"unknown"`, same
 * convention `PgDocumentStore.getCodeLanguageDistribution` uses for a
 * missing `language` key). */
export interface CodeAnalysisBranchLogEvent {
  language: string | null;
  branch: CodeAnalysisBranch;
}

export interface CodeAnalysisBranchCount {
  language: string;
  branch: CodeAnalysisBranch;
  count: number;
}

/** Every `CodeAnalysisBranch` value, enumerated once here so the aggregation
 * below can report a real zero for a language that never hit a given branch
 * (e.g. a language with zero successful `"ast"` parses) instead of silently
 * omitting that `{language, branch}` pair from the result. */
const ALL_CODE_ANALYSIS_BRANCHES: readonly CodeAnalysisBranch[] = [
  "ast",
  "fallback-unsupported-language",
  "fallback-parse-failed",
];

/**
 * Groups `logCodeAnalysisBranch` events by `{language, branch}`, counting
 * occurrences. For every DISTINCT language seen across `events` (regardless
 * of which branch(es) it actually hit), the result carries one entry per
 * `CodeAnalysisBranch` value — including a `count: 0` entry for a
 * language/branch pair that never occurred — so "zero successful parses for
 * language X" is a visible, real zero rather than an absent row a caller
 * could misread as "no data for X at all".
 */
export function aggregateCodeAnalysisBranchCounts(
  events: readonly CodeAnalysisBranchLogEvent[],
): CodeAnalysisBranchCount[] {
  const languages = new Set<string>();
  const counts = new Map<string, number>();

  for (const event of events) {
    const language = event.language ?? "unknown";
    languages.add(language);
    const key = `${language}:::${event.branch}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const result: CodeAnalysisBranchCount[] = [];
  for (const language of languages) {
    for (const branch of ALL_CODE_ANALYSIS_BRANCHES) {
      result.push({ language, branch, count: counts.get(`${language}:::${branch}`) ?? 0 });
    }
  }
  return result;
}
