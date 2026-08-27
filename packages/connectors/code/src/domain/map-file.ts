// Repository file -> SourceDocument mapping (spec-connectors.md "The four
// v1 connectors" table; plan-phase-3.md's code column). Pure function, no
// I/O — unit-tested directly, mirroring confluence/'s `map-page.ts`.
//
// `SourceDocument` is imported from `@knowhow/connectors-runtime` (never
// redeclared — the same reuse-not-redeclare rule the SPI's own
// `DocumentFormat` re-export follows), since this module has a module-graph
// edge only to connectors-runtime, never to indexing directly.
import type { SourceDocument } from "@knowhow/connectors-runtime";

/** Extension -> language name, recorded in `metadata.language` (never in
 *  `format`, which is always `'code'` for this connector — spec-connectors.md
 *  "`format`: `code` (language in metadata)"). Deliberately a small,
 *  hand-maintained table covering common source languages rather than an
 *  exhaustive registry; an unrecognized or missing extension maps to `null`
 *  rather than guessing. */
const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  go: "go",
  rb: "ruby",
  java: "java",
  rs: "rust",
  php: "php",
  md: "markdown",
  mdx: "markdown",
  sql: "sql",
  sh: "shell",
  bash: "shell",
  yaml: "yaml",
  yml: "yaml",
  json: "json",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  cs: "csharp",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  tf: "terraform",
  proto: "protobuf",
  graphql: "graphql",
  vue: "vue",
  css: "css",
  scss: "scss",
  html: "html",
};

export function inferLanguage(path: string): string | null {
  const dot = path.lastIndexOf(".");
  if (dot === -1 || dot === path.length - 1) return null;
  const extension = path.slice(dot + 1).toLowerCase();
  return LANGUAGE_BY_EXTENSION[extension] ?? null;
}

export interface CodeFileInput {
  readonly repo: string;
  readonly branch: string;
  readonly path: string;
  /** Verbatim file content at the target commit — code is "passed through
   *  verbatim" (spec-connectors.md "Normalization contract"), this
   *  connector's only transformation job being none at all. */
  readonly content: string;
  /** The last commit to touch `path`, author date, ISO-8601
   *  (spec-connectors.md: "last commit touching the file (author date)") —
   *  never the sync/ingestion time. */
  readonly assertedAt: string;
}

export function mapCodeFileToSourceDocument(input: CodeFileInput): SourceDocument {
  return {
    // BARE `repo:branch:path` — the fixed sourceId scheme
    // (spec-connectors.md's table). The runtime instance-qualifies this
    // further (`{connector_instance}:{sourceId}`) before it ever reaches
    // indexing/; that composition is the runtime's job alone.
    sourceId: `${input.repo}:${input.branch}:${input.path}`,
    // No canonical hosting/web-UI URL is known to this connector (unlike
    // confluence's `_links.webui` or github's repo web UI) — deliberately
    // `null` rather than guessed (documented judgment call, this stage's
    // final report).
    sourceUrl: null,
    title: input.path,
    content: input.content,
    format: "code",
    assertedAt: input.assertedAt,
    metadata: {
      repo: input.repo,
      branch: input.branch,
      path: input.path,
      language: inferLanguage(input.path),
    },
  };
}
