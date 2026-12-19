// Entry 40 (content): `docs:adr-files-with-status-section`, N of M markdown files directly in an ADR directory whose first 8,000 chars
// carry a Status heading (`## Status`) or a `Status:` line. Reads ADR markdown through `readPaths`; the sibling `docs-conventions.ts`
// owns the names-only items. Decisions agent-assessed 2026-12-19; owner may overrule: README/index files count in M (same population as
// `docs:adr-files-with-numeric-prefix`); a heading of level 2-6 counts (a level-1 `# Status` is a title, not a section); `**Status**:`,
// `Status:` and YAML-style `status:` lines count; the first MAX_ADR_FILES files by path are read; kill switch id `docs:adr-files-with-status-section`.
import type { MeasuredItem } from "../dtos.js";
import { MAX_ADR_FILES } from "../caps.js";
import type { MeasureModule } from "./module.js";
import { isTestSupportPath, item } from "./shared.js";

const ADR_DIR = /^(?:.*\/)?(?:docs\/adr|adr|docs\/decisions|doc\/adr)$/;
const ADR_FILE = /(?:^|\/)(?:docs\/adr|adr|docs\/decisions|doc\/adr)\/[^/]+\.(?:md|mdx|markdown)$/i;
const HEAD_CHARS = 8_000;
const STATUS_HEADING = /^#{2,6}[ \t]+status\b/i;
const STATUS_LINE = /^(?:\*\*|__)?status(?:\*\*|__)?[ \t]*:/i;

const hasStatus = (content: string): boolean =>
  content.slice(0, HEAD_CHARS).split(/\r?\n/).some((l) => STATUS_HEADING.test(l.trimStart()) || STATUS_LINE.test(l.trimStart()));

function measure(ctx: Parameters<MeasureModule["measure"]>[0]): MeasuredItem[] {
  const adr = ctx.view.files
    .filter((f) => !isTestSupportPath(f.path) && f.path.includes("/") && ADR_FILE.test(f.path) && ADR_DIR.test(f.path.slice(0, f.path.lastIndexOf("/"))))
    .slice(0, MAX_ADR_FILES);
  if (adr.length === 0) return [];
  const withStatus = adr.filter((f) => hasStatus(f.content ?? ""));
  return [item("docs:adr-files-with-status-section", "ADR files with a Status section", withStatus.length, adr.length, withStatus.map((f) => f.path))];
}

export const adrContentModule: MeasureModule = {
  id: "adr-content",
  family: "docs",
  languages: ["typescript", "javascript", "go", "php", "python", "java", "kotlin"],
  readPaths: /(?:^|\/)(?:docs\/adr|adr|docs\/decisions|doc\/adr)\/[^/]+\.(?:md|mdx|markdown)$/i,
  status: "experimental",
  maxItems: 1,
  measure,
  templates: [
    { match: "docs:adr-files-with-status-section", kind: "adr-status", title: "ADR status", subject: "ADR files", rest: "have a Status section", exampleKind: "satisfying", nonDiscoverable: true },
  ],
};
