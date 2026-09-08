// Config namespace: CODE_ANALYSIS_* (architecture rule 13 — reads only its
// own module's env vars).
//
// docs/plans/plan-code-ast-analysis.md Phase 3, "Composition root": this
// module's own config surface, threading real values into
// `TreeSitterCodeParser` (`@knowhow/code-analysis`'s already-exported
// `CODE_PARSER_GUARD_DEFAULTS`/size-node-count guards) and into
// `IndexDocument`/`ReindexDocument`'s own `codeAnalysisConfig` dep (the
// ingest-time parse timeout budget) rather than leaving either as a magic
// number hardcoded a second time in this file or inside
// tree-sitter-code-parser.ts itself.
//
// Deliberately a SEPARATE namespace from indexing.config.ts (architecture
// rule 13 — "a module's adapters, credentials, and feature flags are wired
// under that module's own config namespace... never commingled with another
// module's config"): `code-analysis/` is its own leaf module
// (`@knowhow/code-analysis`), not part of `indexing/` — indexing/ only
// CONSUMES its `CodeParser` port, the same "separate config namespace per
// module even when one module is the other's sole real consumer" pattern
// `reranking.config.ts`'s own header comment documents for `reranking/` vs
// `search/`.
//
// `ingestTimeoutMicros` defaults to 500,000 (500ms) — deliberately smaller
// than `TreeSitterCodeParser`'s own `DEFAULT_TIMEOUT_MICROS` (5,000,000 /
// 5s, aimed at Phase 4's batch job): this call site parses exactly ONE file
// per `IndexDocument`/`ReindexDocument` call, naturally rate-limited by the
// code connector's own sync pacing, not a bulk operation with looser latency
// expectations (plan Phase 3, "Ingest-time parse stays on the main thread").

import { CODE_PARSER_GUARD_DEFAULTS, type CodeParserSizeGuards } from "@knowhow/code-analysis";

import { parseOptionalPositiveInteger } from "./parse-number.js";

export interface CodeAnalysisConfig {
  /** Threaded into `IndexDocument`/`ReindexDocument`'s own `codeAnalysisConfig` dep — the ingest-time (single-file-per-call) parse timeout budget, in microseconds. */
  ingestTimeoutMicros: number;
  /** Threaded into `TreeSitterCodeParser`'s constructor `guards` option — the byte/line/node-count guards `CODE_PARSER_GUARD_DEFAULTS` documents. */
  guards: CodeParserSizeGuards;
}

const DEFAULT_INGEST_TIMEOUT_MICROS = 500_000;

export function loadCodeAnalysisConfig(): CodeAnalysisConfig {
  return {
    ingestTimeoutMicros:
      parseOptionalPositiveInteger("CODE_ANALYSIS_INGEST_TIMEOUT_MICROS", process.env.CODE_ANALYSIS_INGEST_TIMEOUT_MICROS) ??
      DEFAULT_INGEST_TIMEOUT_MICROS,
    guards: {
      maxFileBytes:
        parseOptionalPositiveInteger("CODE_ANALYSIS_MAX_FILE_BYTES", process.env.CODE_ANALYSIS_MAX_FILE_BYTES) ??
        CODE_PARSER_GUARD_DEFAULTS.maxFileBytes,
      maxFileLines:
        parseOptionalPositiveInteger("CODE_ANALYSIS_MAX_FILE_LINES", process.env.CODE_ANALYSIS_MAX_FILE_LINES) ??
        CODE_PARSER_GUARD_DEFAULTS.maxFileLines,
      maxNodeCount:
        parseOptionalPositiveInteger("CODE_ANALYSIS_MAX_NODE_COUNT", process.env.CODE_ANALYSIS_MAX_NODE_COUNT) ??
        CODE_PARSER_GUARD_DEFAULTS.maxNodeCount,
    },
  };
}
