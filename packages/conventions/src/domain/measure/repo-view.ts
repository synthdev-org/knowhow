// One read-only view of the repository, built ONCE per run and handed to every measure module (plan-conventions-pattern-catalog.md
// Phase 1, deliverable 2). Thirty modules must not mean thirty full scans: a module reads `view.linesOf(file)` and `view.roleOf(path)`
// instead of splitting content or walking paths itself. Pure; the memo is private to the view, so nothing leaks between runs.
import type { RepoFile } from "../dtos.js";
import { isTestPath, layerOf } from "../layering.js";
import { unitOf } from "../workspace-packages.js";
import { isSource, isTestSupportPath, scanLines, SOURCE_EXT, sorted, textImportSpecifiers } from "./shared.js";

export interface RepoView {
  /** Every file, sorted by path. */
  readonly files: readonly RepoFile[];
  /** Non-test source files (the extractors' usual population), sorted. */
  readonly sources: readonly RepoFile[];
  /** Non-test source files that PARSED. A parse-failed file has no units or imports; a module counting "N of M files" uses these so a failed file is excluded from M, never counted as a non-match (Phase 0 V4). */
  readonly parsedSources: readonly RepoFile[];
  /** Test files (source extension, `isTestPath`), sorted. */
  readonly tests: readonly RepoFile[];
  /** Test or test-support files (`isTestSupportPath`), sorted. */
  readonly testSupport: readonly RepoFile[];
  /** The workspace package that owns `path`, or null (the repo root and stray directories own none). */
  unitOf(path: string): string | null;
  /** The directory role of `path` inside its package (`layerOf`), or null when no package owns it. Nested roles (`src/features/x/domain`) are not seen. */
  roleOf(path: string): string | null;
  /** The file's scannable lines: size-capped (a file over the string cap gives none), over-long and comment lines dropped, split once. Any extension, so `.sql` works. */
  linesOf(file: RepoFile): readonly string[];
  /** Module specifiers from the file's TEXT (side-effect, `require`, dynamic and re-export forms included), memoized. */
  specifiersOf(file: RepoFile): readonly string[];
}

export function buildRepoView(input: readonly RepoFile[], units: ReadonlySet<string>): RepoView {
  const files = sorted(input);
  const sources = files.filter(isSource);
  const lines = new Map<string, readonly string[]>();
  const specifiers = new Map<string, readonly string[]>();
  const unit = (path: string): string | null => unitOf(path, units);
  return {
    files,
    sources,
    parsedSources: sources.filter((f) => f.analysis !== undefined),
    tests: files.filter((f) => SOURCE_EXT.test(f.path) && isTestPath(f.path)),
    testSupport: files.filter((f) => SOURCE_EXT.test(f.path) && isTestSupportPath(f.path)),
    unitOf: unit,
    roleOf(path) {
      const pkg = unit(path);
      return pkg === null ? null : layerOf(path, pkg);
    },
    linesOf(file) {
      let cached = lines.get(file.path);
      if (cached === undefined) lines.set(file.path, (cached = [...scanLines(file, true)]));
      return cached;
    },
    specifiersOf(file) {
      let cached = specifiers.get(file.path);
      if (cached === undefined) specifiers.set(file.path, (cached = textImportSpecifiers(file)));
      return cached;
    },
  };
}
