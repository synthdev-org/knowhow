#!/usr/bin/env node
// Deterministic generator for tools/fixtures/golden-set-corpus.json — the
// real-content corpus half of plan-workstream-2.md Phase 3 ("Real-content
// corpus + 100+ labeled queries"; the query-labeling half is a separate
// deliverable and is deliberately NOT produced here).
//
// Why a generator at all (plan-workstream-2.md Assumptions): "Real content is
// read from the working tree at generation time and snapshotted into
// tools/fixtures/golden-set-corpus.json; regenerating on an unchanged tree
// must be a no-op ... CI never reads the working tree's docs at eval time —
// only the checked-in fixture — so a docs edit can never change CI's
// retrieval inputs without an explicit, reviewable regeneration commit."
// This file is the mechanism for that: it reads real repo files, snapshots
// them verbatim, and `--check` re-derives the fixture in memory and fails
// when the checked-in file no longer matches the tree.
//
// What it reads (docs/plans/plan-workstream-2.md Phase 3 / Open question 1):
// real prose from docs/ (ADRs, rules, specs, ops, tenant guides, research,
// plans) split into moderate-length documents, plus real source files from
// packages/ chosen for stable, well-named public symbols (search/, indexing/,
// embedding/, reranking/) so symbol-like queries have real identifiers to
// hit — the plan's Gap 3 rationale ("exact identifiers ... that 384-dim
// embeddings blur"). The composition is the PRIORITY list below — an explicit,
// hand-ordered list, never a directory glob, so the output cannot drift with
// filesystem ordering or incidental new files.
//
// Size budget (plan-workstream-2.md Phase 3 acceptance: "corpus runtime
// budget measured and under Phase 4's CI ceiling"; this ask: "bias toward
// moderate-length files so the whole corpus stays under ~350,000 characters
// of content in total"): HARD_TOTAL_CONTENT_BUDGET_CHARS is a HARD cap on the
// sum of document content lengths. The walk visits PRIORITY entries in order
// (highest value first) and greedily SKIPS any file whose content would push
// the running total over the budget, then keeps walking — a high-priority
// file that does not fit never starves smaller lower-priority files, and the
// set of dropped files is a deterministic function of the tree's bytes. Every
// include/skip decision is printed at generation time; nothing is silent.
//
// Splitting: prose files at or under MAX_WHOLE_DOC_CHARS become ONE document
// (whole verbatim file content). Larger prose files are split at `## `
// headings (fence-aware — `## ` inside a ```/~~~ code fence never splits)
// into section documents; segments shorter than MIN_SEGMENT_CHARS are merged
// into a neighbor (the first segment forward, the rest backward) so no
// junk-length documents are emitted. Every document's content is a verbatim,
// contiguous slice of its source file — byte-identical to what a reader of
// the file sees. Nothing is ever truncated or summarized: the chunker owns
// sizing at seed time (plan-workstream-2.md Phase 3: "truncates nothing").
//
// Marker hygiene: the harness appends each document's `[[DOC:<sourceID>]]`
// judgment marker at seed time (golden-set-search-eval.ts withDocMarker), and
// SKIPS appending when content already contains one — so a source file with
// marker-like text would silently poison label resolution (its chunks would
// be judged as some other document). buildCorpus therefore THROWS if any
// candidate content matches the harness's own marker regex
// (/\[\[DOC:[a-z0-9-]+\]\]/, golden-set-search-eval.ts MARKER_PATTERN) — a
// loud failure, never a silently mislabeled corpus. (Verified against the
// current tree: no docs/ or packages/ file matches; only
// apps/server/src/__tests__/m8-context-intelligence.e2e.test.ts does, and it
// is not corpus material.)
//
// Identifiers: sourceIDs are slugified from the repo-relative path (plus the
// section heading for split files) into the [a-z0-9-]+ alphabet the harness's
// marker regex requires (golden-set-search-eval.ts:242, :362) — anything else
// would append a marker the eval can never match, i.e. a document that
// silently scores 0 on every query forever. Collisions get a numeric -2/-3
// suffix in walk order (deterministic given the tree).
//
// Temporal structure: assertedAtDaysAgo is derived per document from a stable
// SHA-256 hash of the document's key (path, plus "#<heading-slug>" for
// sections), spread over 1..400 days — deterministic across runs, machines
// and Node versions, and stable under priority-list reordering (a new file
// never shifts an existing document's age), so temporal queries have real
// temporal structure without any wall-clock dependence (plan-workstream-2.md
// Phase 3: "real docs get synthetic-but-fixed assertion ages").
//
// Output shape (the harness's CorpusFile, golden-set-search-eval.ts:290-294):
//   { source: "golden-harness-corpus",
//     contextDefaultsTemplate: <copied verbatim from the legacy fixture's
//       contextDefaultsTemplate, tools/fixtures/golden-set.json:4>,
//     documents: [{ sourceID, title, assertedAtDaysAgo, content }] }
// Unlike the legacy fixture there is no "//" key and NO [[DOC:...]] markers
// anywhere in the content — markers ride in at seed time (plan-workstream-2.md
// Assumptions), which is exactly what keeps this file byte-diffable against
// the real sources it snapshots.
//
// Status: standalone script, same class as tools/smoke-connector-health.mjs —
// run manually via `node tools/build-golden-corpus.mjs`, not part of any
// package's importable barrel (architecture rule 14 governs module public
// surfaces, not one-off tooling). The pure helpers are exported ONLY for
// tools/build-golden-corpus.test.mjs (the tools/**/*.test.mjs vitest glob in
// vitest.config.ts picks that up); importing this file never writes anything
// (see the isMain guard at the bottom, mirroring tools/build-bundle.mjs).
//
// Usage:
//   node tools/build-golden-corpus.mjs            # regenerate the checked-in
//                                                 # fixture + print stats
//   node tools/build-golden-corpus.mjs --check    # regenerate in memory and
//                                                 # compare against the
//                                                 # checked-in file; exit 0
//                                                 # when identical, 1 with a
//                                                 # diff summary when not
// Any other argument fails loudly (a typo'd flag must never silently fall
// back to write mode and clobber the checked-in fixture).

import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CURRENT_DIR, "..");
const OUTPUT_PATH = path.join(CURRENT_DIR, "fixtures", "golden-set-corpus.json");

// --- Corpus composition constants (see header comment for rationale) -------

/** Hard cap on the sum of `content` lengths across the emitted corpus. When
 * the priority walk would exceed it, the offending file is skipped (and
 * recorded as dropped) and the walk continues. "~350,000 characters of
 * content in total" per this ask; also the plan's Phase 4 CI-budget guard. */
// Raised 350_000 -> 352_000 (2026-10-14, plan-workstream-4): doc growth left
// 5,771 chars of tail room, squeezing out the 7,444-char webhook tenant guide
// that the eval queries label (cmp-12, gen-60, ...). Raised again to 354_000
// (2026-10-15, plan-workstream-5): roadmap.md growth re-squeezed it out;
// 366_000 after the roadmap entry grew ~11K (webhook guide + spec-self-hosted).
// 378_000 (2026-10-16, plan-workstream-6): roadmap/indexing doc growth
// again squeezed the webhook guide out; 390_000 after plan-workstream-7's
// spec amendments grew the corpus docs. 394_000 (2026-12-18, plan-project-
// onboarding Phase 2): the spec-connectors "Configuration" amendments again
// squeezed the webhook guide out. 400_000 (2026-12-18, plan-project-onboarding
// Phases 7A-7D): the spec-connectors and spec-accounts GitHub amendments squeezed it out again. Still "~350K".
// 430_000 (2026-12-23, plan-agent-notes Phase 0): the agent-notes spec amendments grew the docs again; raised so the
// existing label set still resolves (regenerating at 400_000 dropped two documents the queries reference).
// 440_000 (2026-12-25, plan-rag-gaps-2026-12): the Phase 0 spec amendments and the scope/evidence code grew the corpus; raised so the
// existing label set still resolves (regenerating at 430_000 dropped four synthesisui documents).
export const HARD_TOTAL_CONTENT_BUDGET_CHARS = 440_000;

/** Prose files at or under this many chars become a single whole-file
 * document; larger ones are split at `## ` headings. The moderate-length bias
 * of the corpus is this constant plus the PRIORITY order. */
export const MAX_WHOLE_DOC_CHARS = 12_000;

/** Split segments shorter than this are merged into a neighbor (first segment
 * forward, the rest backward) — no junk-length documents. */
export const MIN_SEGMENT_CHARS = 600;

/** assertedAtDaysAgo spread (inclusive) — "1-400 days" per this ask. */
export const ASSERTED_AT_MIN_DAYS_AGO = 1;
export const ASSERTED_AT_MAX_DAYS_AGO = 400;

/** sourceID alphabet the harness's marker regex requires
 * (golden-set-search-eval.ts MARKER_PATTERN: [a-z0-9-]+). */
export const SOURCE_ID_PATTERN = /^[a-z0-9-]+$/;

/** Upper bound on a derived sourceID before collision suffixes. */
export const SOURCE_ID_MAX_CHARS = 80;

/** The harness's own judgment-marker pattern (golden-set-search-eval.ts:242,
 * MARKER_PATTERN) — mirrored here so the generator can refuse any source
 * content that would collide with seed-time marker appension (see header). */
export const MARKER_PATTERN = /\[\[DOC:[a-z0-9-]+\]\]/;

/** Hard floor on emitted document count — plan-workstream-2.md Phase 3:
 * ">=60 documents of real content". Failing the build beats silently
 * shipping a degenerate corpus (the test suite asserts the same floor). */
export const MIN_DOCUMENTS = 60;

/** Copied verbatim from the legacy fixture's contextDefaultsTemplate
 * (tools/fixtures/golden-set.json:4) — the harness's
 * seedCorpus passes it through to every DocumentIngest call. */
export const CONTEXT_DEFAULTS_TEMPLATE = {
  scopes: ["global"],
  trustTier: 2,
  sensitivity: "internal",
};

/** The corpus file's `source` discriminator (distinct from the legacy
 * fixture's "golden-harness" so a mis-wired harness run is visible in the
 * report's environment block). */
export const CORPUS_SOURCE = "golden-harness-corpus";

// --- PRIORITY list ----------------------------------------------------------
//
// The corpus composition, highest value first. The budget walk includes
// entries in this order and skips any file that would breach
// HARD_TOTAL_CONTENT_BUDGET_CHARS — so the list IS the selection: entries near
// the top are near-guaranteed, entries near the tail are only included when
// the budget has room. Repo-relative paths, POSIX separators.
//
// Deliberately NOT listed (kept out by hand, not by the budget — the budget
// cannot be relied on to exclude them since either could fit on a light
// tree):
//   - docs/documentation_index.md (98K across only 2 `## ` sections -> ~49K
//     per split document; an index whose content duplicates the documents it
//     points at — poor retrieval-eval material at ~6x the moderate-length
//     bias),
//   - docs/plans/plan-extend-graph.md (307K — 88% of the entire content
//     budget in one file).
export const PRIORITY = [
  // Spine: rules, research — small, decision-dense prose.
  "docs/rules/architecture.md",
  "docs/rules/rule-testing.md",
  "docs/research/research-rag-2026.md",

  // ADRs — short, dated decision records (good temporal/narrow query targets).
  "docs/adr/0001-implementation-language-typescript-over-go.md",
  "docs/adr/0002-marketing-site-separate-from-wiki.md",
  "docs/adr/0003-ui-component-library-package.md",
  "docs/adr/0004-rbac-library-casl.md",
  "docs/adr/0005-admin-webapp-package.md",
  "docs/adr/0006-infra-ansible-directory.md",
  "docs/adr/0007-knowhow-axi-non-module-package.md",
  "docs/adr/0008-indexing-scoped-llm-provider.md",

  // Source files with stable public symbols — the symbol-like stratum's real
  // identifiers (plan-workstream-2.md Open question 1: well-named domain/app
  // files from search/, indexing/, embedding/). Included ahead of the big
  // specs so the symbol stratum survives any budget pressure.
  "packages/embedding/src/domain/embedder.ts",
  "packages/embedding/src/domain/embedding-input-window.ts",
  "packages/embedding/src/adapters/xenova-embedder.ts",
  "packages/search/src/domain/ranking-policy.ts",
  "packages/search/src/domain/retrieval-metrics.ts",
  "packages/search/src/domain/query-context.ts",
  "packages/indexing/src/domain/asserted-at.ts",
  "packages/indexing/src/domain/fact-context.ts",
  "packages/indexing/src/domain/chunking/default-chunker.ts",
  "packages/indexing/src/domain/chunking/units.ts",
  "packages/indexing/src/app/index-document.ts",

  // Specs, moderate-length first, highest section density first — each
  // spec's units-per-char ratio decides how many moderate documents it buys
  // for the budget. The retrieval-spine trio's TOPICS stay covered even where
  // a spec itself is dropped: search ranking/query-context/retrieval-metrics
  // content rides in via the packages/ source files above, and
  // spec-mcp-server carries the search tool surface.
  "docs/specs/spec-mcp-server.md",
  "docs/specs/spec-axi.md",
  "docs/specs/spec-tenancy.md",
  "docs/specs/spec-connectors.md",
  "docs/specs/spec-identity.md",
  "docs/specs/spec-llm-observability.md",
  "docs/specs/spec-reconciliation.md",
  "docs/specs/spec-knowhow-axi.md",
  "docs/specs/spec-manage-confluence-index.md",
  "docs/specs/spec-fact-context.md",
  "docs/specs/spec-modules.md",

  // Small non-spec prose (whole-file documents) — cheap units, placed before
  // the large-spec tier so they claim the budget tail.
  "docs/specs/spec-self-hosted.md",
  "docs/ops/hosting.md",
  "docs/tenant-guides/webhook-connector.md",
  "docs/synthesisui.md",

  // Large specs — real candidates, but on any tree resembling this one the
  // budget drops them (each is 47K-106K against a few K of remaining room);
  // the printed include/DROPPED record at generation time shows the actual
  // decision. Kept listed (not hand-excluded) so the budget mechanism, not a
  // hardcoded yes/no, owns the choice.
  "docs/specs/spec-search.md",
  "docs/specs/spec-accounts.md",
  "docs/specs/spec-wiki.md",
  "docs/specs/spec-sso.md",
  "docs/specs/spec-connector-health.md",
  "docs/specs/spec-webhook-connector.md",
  "docs/specs/spec-oidc-machine-credentials.md",
  "docs/specs/spec-llm-usage-dashboard.md",
  "docs/specs/spec-code-ast-analysis.md",
  "docs/specs/spec-indexing.md",
];

// --- Pure helpers (exported for tools/build-golden-corpus.test.mjs) ---------

/** Slugify arbitrary text into the [a-z0-9-]+ alphabet: lowercase, every
 * non-[a-z0-9] run becomes "-", leading/trailing "-" trimmed. Returns ""
 * for input with no alphanumeric characters (callers must handle that). */
export function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Derives a sourceID base slug from a repo-relative path: strips the
 * extension, drops a leading "docs/" segment, and for packages/ files drops
 * both "packages/" and the "src/" segment. Examples:
 *   docs/specs/spec-search.md                  -> specs-spec-search
 *   docs/adr/0008-indexing-scoped-llm-provider.md
 *                                              -> adr-0008-indexing-scoped-llm-provider
 *   packages/search/src/domain/ranking-policy.ts
 *                                              -> search-domain-ranking-policy
 */
export function deriveSourceIdBase(repoRelPath) {
  const withoutExt = repoRelPath.replace(/\.[^./]+$/, "");
  const parts = withoutExt.split("/");
  if (parts[0] === "docs") {
    parts.shift();
  }
  if (parts[0] === "packages") {
    parts.shift();
    const srcIdx = parts.indexOf("src");
    if (srcIdx !== -1) {
      parts.splice(srcIdx, 1);
    }
  }
  return slugify(parts.join("-"));
}

/** Extracts the first column-0 H1 ("# ...") outside code fences as the
 * file-level title, with fence toggling identical to
 * splitMarkdownIntoSegments. Returns undefined when the file has no H1. */
export function extractH1Title(content) {
  const lines = content.split("\n");
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^# /.test(line)) {
      return line.replace(/^#\s+/, "").trim();
    }
  }
  return undefined;
}

/** Splits markdown into verbatim contiguous segments at column-0 `## `
 * headings, never inside a ```/~~~ code fence. Each returned segment carries
 * its heading text (null for the leading preamble) and its EXACT slice of
 * the file (heading line included). Slicing is offset-based over the raw
 * string — NOT split("\n")/join("\n"), which silently drops the newline
 * terminating a range's last line whenever a segment ends with a blank line
 * (i.e. before every `## ` heading) — so the segments' contents, concatenated
 * in order, reproduce the input byte-for-byte. Segments shorter than
 * MIN_SEGMENT_CHARS are merged into a neighbor — the FIRST segment merges
 * forward into the one after it, every other short segment merges backward
 * into the one before it — so the union of segments still covers every byte
 * of the input and no junk-length documents are emitted. */
export function splitMarkdownIntoSegments(content) {
  // Line-start offsets: line k occupies [offsets[k], next offset or EOF).
  const offsets = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") {
      offsets.push(i + 1);
    }
  }
  const lineCount = offsets.length;
  const boundaries = [0];
  let inFence = false;
  for (let k = 0; k < lineCount; k++) {
    const lineEnd = k + 1 < lineCount ? offsets[k + 1] : content.length;
    const line = content.slice(offsets[k], lineEnd);
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence && /^## /.test(line) && offsets[k] > boundaries[boundaries.length - 1]) {
      boundaries.push(offsets[k]);
    }
  }
  boundaries.push(content.length);

  const ranges = [];
  for (let b = 0; b < boundaries.length - 1; b++) {
    ranges.push({ start: boundaries[b], end: boundaries[b + 1] });
  }

  // Merge pass 1: a too-short leading segment merges FORWARD (it is the
  // preamble ahead of the file's first section; the merged slice stays
  // contiguous). Repeats while the (merged) first segment is still short.
  while (ranges.length > 1 && ranges[0].end - ranges[0].start < MIN_SEGMENT_CHARS) {
    ranges[1].start = ranges[0].start;
    ranges.shift();
  }
  // Merge pass 2: every other too-short segment merges BACKWARD into the
  // previous one (also contiguous).
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].end - ranges[i].start < MIN_SEGMENT_CHARS) {
      ranges[i - 1].end = ranges[i].end;
      ranges.splice(i, 1);
      i--;
    }
  }

  return ranges.map((range) => {
    const lineEnd = content.indexOf("\n", range.start);
    const firstLine = content.slice(range.start, lineEnd === -1 ? range.end : lineEnd);
    const isHeading = /^## /.test(firstLine);
    return {
      heading: isHeading ? firstLine.replace(/^##\s+/, "").trim() : null,
      content: content.slice(range.start, range.end),
    };
  });
}

/** Deterministic per-document assertion age from a stable SHA-256 of the
 * document key — 1..400 days (see header "Temporal structure"). */
export function daysAgoForKey(key) {
  const digest = createHash("sha256").update(key, "utf-8").digest();
  const span = ASSERTED_AT_MAX_DAYS_AGO - ASSERTED_AT_MIN_DAYS_AGO + 1;
  return ASSERTED_AT_MIN_DAYS_AGO + (digest.readUInt32BE(0) % span);
}

/** Builds the corpus units for one file: a single whole-file unit for
 * source files and prose at or under MAX_WHOLE_DOC_CHARS, otherwise `## `
 * heading segments. `title` is the file's H1 (or basename fallback) for
 * prose, the repo-relative path for source files; section titles are
 * "<file title> — <section heading>". Content is always verbatim. */
export function buildUnitsForFile(repoRelPath, content) {
  const isProse = repoRelPath.endsWith(".md");
  if (!isProse || content.length <= MAX_WHOLE_DOC_CHARS) {
    return [
      {
        key: repoRelPath,
        title: isProse ? (extractH1Title(content) ?? path.basename(repoRelPath)) : repoRelPath,
        content,
      },
    ];
  }
  const fileTitle = extractH1Title(content) ?? path.basename(repoRelPath);
  return splitMarkdownIntoSegments(content).map((segment) => {
    if (segment.heading === null) {
      return {
        key: `${repoRelPath}#preamble`,
        title: `${fileTitle} — introduction`,
        content: segment.content,
      };
    }
    return {
      key: `${repoRelPath}#${slugify(segment.heading)}`,
      title: `${fileTitle} — ${segment.heading}`,
      content: segment.content,
    };
  });
}

/** Assigns unique [a-z0-9-]+ sourceIDs for a file's units, in order: the
 * path-derived base (plus slugified heading for sections), capped at
 * SOURCE_ID_MAX_CHARS, with a deterministic -2/-3/... suffix on collision.
 * Throws if slugification ever produces an empty ID — a silent "" sourceID
 * would be a marker the harness can never match. */
export function assignSourceIds(repoRelPath, units, seen) {
  const fileBase = deriveSourceIdBase(repoRelPath);
  if (fileBase === "") {
    throw new Error(`build-golden-corpus: path "${repoRelPath}" slugifies to an empty sourceID`);
  }
  return units.map((unit) => {
    let base = fileBase;
    if (units.length > 1) {
      const headingSlug = unit.key.includes("#") ? unit.key.slice(unit.key.indexOf("#") + 1) : "";
      base = slugify(`${fileBase}-${headingSlug}`);
      if (base === "") {
        base = fileBase;
      }
      if (base.length > SOURCE_ID_MAX_CHARS) {
        base = base.slice(0, SOURCE_ID_MAX_CHARS).replace(/-+$/g, "");
      }
    }
    let sourceID = base;
    let suffix = 2;
    while (seen.has(sourceID)) {
      sourceID = `${base}-${suffix}`;
      suffix++;
    }
    seen.add(sourceID);
    return sourceID;
  });
}

/**
 * Builds the full corpus from the PRIORITY list.
 *
 * readFile(repoRelPath) -> string (injected so tests can run against
 * fixtures; the real one reads from REPO_ROOT and THROWS on a listed file
 * that no longer exists — the priority list is a contract with the tree, and
 * a silently skipped entry would rot the corpus without a trace).
 *
 * Returns { corpus, included, dropped, totalContentChars } where `included`
 * lists per-file { path, documents, contentChars } in walk order, `dropped`
 * lists { path, contentChars, reason } for budget-skipped files, and
 * totalContentChars is the sum of document content lengths (the number the
 * budget governs). Throws when:
 *   - a PRIORITY file is missing from the tree (stale list — fail loudly);
 *   - any candidate content matches MARKER_PATTERN (see header "Marker
 *     hygiene" — a marker-like file would silently poison label judgment);
 *   - the built corpus has fewer than MIN_DOCUMENTS documents;
 *   - the budget was breached anyway (internal invariant — must not happen).
 */
export function buildCorpus({ priority = PRIORITY, readFile = defaultReadFile } = {}) {
  const seen = new Set();
  const documents = [];
  const included = [];
  const dropped = [];
  let totalContentChars = 0;

  for (const repoRelPath of priority) {
    let content;
    try {
      content = readFile(repoRelPath);
    } catch (error) {
      throw new Error(
        `build-golden-corpus: PRIORITY-listed file "${repoRelPath}" could not be read ` +
          `(${error instanceof Error ? error.message : String(error)}) — the priority list is a ` +
          `contract with the tree; fix the list or restore the file, never skip silently.`,
      );
    }
    if (MARKER_PATTERN.test(content)) {
      throw new Error(
        `build-golden-corpus: "${repoRelPath}" contains [[DOC:...]] marker text matching the harness's ` +
          `MARKER_PATTERN — withDocMarker would skip appending this document's own marker and label ` +
          `resolution would silently misjudge it. Exclude the file from PRIORITY or sanitize the source.`,
      );
    }
    const fileChars = content.length;
    if (totalContentChars + fileChars > HARD_TOTAL_CONTENT_BUDGET_CHARS) {
      dropped.push({
        path: repoRelPath,
        contentChars: fileChars,
        reason: `content ${fileChars} chars would push the running total ${totalContentChars} over the ` +
          `${HARD_TOTAL_CONTENT_BUDGET_CHARS}-char budget`,
      });
      continue;
    }
    const units = buildUnitsForFile(repoRelPath, content);
    const ids = assignSourceIds(repoRelPath, units, seen);
    for (let i = 0; i < units.length; i++) {
      documents.push({
        sourceID: ids[i],
        title: units[i].title,
        assertedAtDaysAgo: daysAgoForKey(units[i].key),
        content: units[i].content,
      });
    }
    totalContentChars += fileChars;
    included.push({ path: repoRelPath, documents: units.length, contentChars: fileChars });
  }

  if (documents.length < MIN_DOCUMENTS) {
    throw new Error(
      `build-golden-corpus: built only ${documents.length} documents (< MIN_DOCUMENTS ${MIN_DOCUMENTS}) — ` +
        `the budget or the PRIORITY list has degenerated; fix the constants rather than shipping a ` +
        `degenerate corpus (plan-workstream-2.md Phase 3 requires >=60 real-content documents).`,
    );
  }
  if (totalContentChars > HARD_TOTAL_CONTENT_BUDGET_CHARS) {
    throw new Error(
      `build-golden-corpus: internal invariant violated — totalContentChars ${totalContentChars} exceeds ` +
        `budget ${HARD_TOTAL_CONTENT_BUDGET_CHARS} despite per-file gating`,
    );
  }
  for (const doc of documents) {
    if (!SOURCE_ID_PATTERN.test(doc.sourceID)) {
      throw new Error(
        `build-golden-corpus: sourceID "${doc.sourceID}" does not match ${SOURCE_ID_PATTERN} — the harness's ` +
          `marker regex would never match it (golden-set-search-eval.ts MARKER_PATTERN)`,
      );
    }
  }

  return {
    corpus: {
      source: CORPUS_SOURCE,
      contextDefaultsTemplate: CONTEXT_DEFAULTS_TEMPLATE,
      documents,
    },
    included,
    dropped,
    totalContentChars,
  };
}

function defaultReadFile(repoRelPath) {
  return readFileSync(path.join(REPO_ROOT, repoRelPath), "utf-8");
}

/** Serializes the corpus exactly as it is written to disk (2-space JSON plus
 * trailing newline) — the byte-level contract --check compares against. */
export function serializeCorpus(corpus) {
  return `${JSON.stringify(corpus, null, 2)}\n`;
}

/** Builds a human-readable diff summary between the regenerated fixture text
 * and the checked-in file's text. Returns { identical, message } — identical
 * is true only for byte equality (parse-equal-but-differently-formatted files
 * still fail: the checked-in bytes ARE the CI input). */
export function compareCorpusTexts(regeneratedText, checkedInText) {
  if (regeneratedText === checkedInText) {
    return { identical: true, message: "regenerated corpus is byte-identical to the checked-in file" };
  }
  const lines = ["regenerated corpus DIFFERS from the checked-in file:"];
  let regenerated;
  let checkedIn;
  try {
    regenerated = JSON.parse(regeneratedText);
  } catch {
    return { identical: false, message: `${lines[0]}\n  (regenerated text is not valid JSON — generator bug)` };
  }
  try {
    checkedIn = JSON.parse(checkedInText);
  } catch {
    return {
      identical: false,
      message: `${lines[0]}\n  (checked-in file is not valid JSON — regenerate it with node tools/build-golden-corpus.mjs)`,
    };
  }
  if (regenerated.source !== checkedIn.source) {
    lines.push(`  source: checked-in=${JSON.stringify(checkedIn.source)} regenerated=${JSON.stringify(regenerated.source)}`);
  }
  if (JSON.stringify(regenerated.contextDefaultsTemplate) !== JSON.stringify(checkedIn.contextDefaultsTemplate)) {
    lines.push(
      `  contextDefaultsTemplate: checked-in=${JSON.stringify(checkedIn.contextDefaultsTemplate)} ` +
        `regenerated=${JSON.stringify(regenerated.contextDefaultsTemplate)}`,
    );
  }
  const checkedInDocs = indexBySourceId(checkedIn.documents);
  const regeneratedDocs = indexBySourceId(regenerated.documents);
  const onlyCheckedIn = [...checkedInDocs.keys()].filter((id) => !regeneratedDocs.has(id));
  const onlyRegenerated = [...regeneratedDocs.keys()].filter((id) => !checkedInDocs.has(id));
  const changed = [...checkedInDocs.keys()]
    .filter((id) => regeneratedDocs.has(id))
    .filter((id) => JSON.stringify(checkedInDocs.get(id)) !== JSON.stringify(regeneratedDocs.get(id)));
  lines.push(
    `  documents: checked-in=${checkedInDocs.size} regenerated=${regeneratedDocs.size} ` +
      `(${onlyCheckedIn.length} only-in-checked-in, ${onlyRegenerated.length} only-in-regenerated, ` +
      `${changed.length} changed)`,
  );
  for (const id of onlyCheckedIn.slice(0, 10)) {
    lines.push(`  only in checked-in: ${id}`);
  }
  for (const id of onlyRegenerated.slice(0, 10)) {
    lines.push(`  only in regenerated: ${id}`);
  }
  for (const id of changed.slice(0, 5)) {
    const before = checkedInDocs.get(id);
    const after = regeneratedDocs.get(id);
    const fields = ["title", "assertedAtDaysAgo", "content"]
      .filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
      .map((field) =>
        field === "content"
          ? `content (${before.content.length} -> ${after.content.length} chars)`
          : `${field} (${JSON.stringify(before[field])} -> ${JSON.stringify(after[field])})`,
      );
    lines.push(`  changed: ${id} — ${fields.join(", ")}`);
  }
  lines.push("  regenerate the checked-in file: node tools/build-golden-corpus.mjs");
  return { identical: false, message: lines.join("\n") };
}

function indexBySourceId(documents) {
  const map = new Map();
  for (const doc of Array.isArray(documents) ? documents : []) {
    if (doc && typeof doc.sourceID === "string") {
      map.set(doc.sourceID, doc);
    }
  }
  return map;
}

/** --check: rebuilds the corpus in memory from the current tree and compares
 * the serialized bytes against the checked-in fixture file. Never writes. */
export function checkCheckedInFixture({ readFile = defaultReadFile, readOutput = defaultReadOutput } = {}) {
  let checkedInText;
  try {
    checkedInText = readOutput();
  } catch {
    return {
      ok: false,
      message: `checked-in fixture ${outputDisplayPath()} does not exist — run: node tools/build-golden-corpus.mjs`,
    };
  }
  const { corpus, included, dropped, totalContentChars } = buildCorpus({ readFile });
  const { identical, message } = compareCorpusTexts(serializeCorpus(corpus), checkedInText);
  const stats = `documents=${corpus.documents.length} totalContentChars=${totalContentChars} ` +
    `filesIncluded=${included.length} filesDroppedByBudget=${dropped.length}`;
  return identical ? { ok: true, message: `--check passed (${stats})` } : { ok: false, message: message };
}

function defaultReadOutput() {
  return readFileSync(OUTPUT_PATH, "utf-8");
}

function outputDisplayPath() {
  return path.relative(REPO_ROOT, OUTPUT_PATH);
}

// --- Main -------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--check") {
    const result = checkCheckedInFixture();
    if (result.ok) {
      console.info(`build-golden-corpus: ${result.message}`);
      return 0;
    }
    console.error(`build-golden-corpus: --check FAILED — ${result.message}`);
    return 1;
  }
  if (args.length !== 0) {
    console.error(
      `build-golden-corpus: unrecognized argument(s) ${JSON.stringify(args)} — ` +
        `usage: node tools/build-golden-corpus.mjs [--check]`,
    );
    return 1;
  }

  const { corpus, included, dropped, totalContentChars } = buildCorpus();
  writeFileSync(OUTPUT_PATH, serializeCorpus(corpus));
  console.info(`build-golden-corpus: wrote ${outputDisplayPath()}`);
  console.info(
    `build-golden-corpus: docCount=${corpus.documents.length} totalContentChars=${totalContentChars} ` +
      `(hard budget ${HARD_TOTAL_CONTENT_BUDGET_CHARS})`,
  );
  for (const entry of included) {
    console.info(
      `  included ${entry.path} — ${entry.documents} document(s), ${entry.contentChars} chars`,
    );
  }
  for (const entry of dropped) {
    console.info(`  DROPPED  ${entry.path} — ${entry.reason}`);
  }
  return 0;
}

// Only run when executed directly (node tools/build-golden-corpus.mjs), not
// when imported by the unit tests — same guard as tools/build-bundle.mjs.
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`build-golden-corpus: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
