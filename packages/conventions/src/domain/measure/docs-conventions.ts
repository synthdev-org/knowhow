// Entry 40 (names only): documentation conventions. Presence probes (agent instruction files, ADR/spec/rules directories, CONTRIBUTING,
// CHANGELOG) plus two N-of-M items. The ADR CONTENT item (`docs:adr-files-with-status-section`) is `adr-content.ts`, a separate module.
// Decisions agent-assessed 2026-12-19; owner may overrule: README/index files in an ADR directory count in M (the plan defines M as all
// markdown files directly in the directory); kill switch ids are `docs:*` or the two exact ids below.
import type { MeasuredItem } from "../dtos.js";
import type { FrameworkProbe } from "../extract-frameworks.js";
import type { MeasureContext, MeasureModule } from "./module.js";
import { byString, isTestSupportPath, item } from "./shared.js";

const ADR_DIR = /^(?:.*\/)?(?:docs\/adr|adr|docs\/decisions|doc\/adr)$/;
const MARKDOWN = /\.(?:md|mdx|markdown)$/i;
const NUMERIC_PREFIX = /^\d{3,5}[-_]/;
const AGENT_FILES = ["CLAUDE.md", "AGENTS.md"] as const;

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

function measure(ctx: MeasureContext): MeasuredItem[] {
  const out: MeasuredItem[] = [];
  const adr = ctx.view.files.filter((f) => !isTestSupportPath(f.path) && MARKDOWN.test(f.path) && f.path.includes("/") && ADR_DIR.test(dirOf(f.path)));
  const numbered = adr.filter((f) => NUMERIC_PREFIX.test(baseOf(f.path)));
  if (adr.length > 0) out.push(item("docs:adr-files-with-numeric-prefix", "ADR markdown files with a numeric prefix", numbered.length, adr.length, numbered.map((f) => f.path)));

  const paths = new Set(ctx.view.files.map((f) => f.path));
  const units = [...new Set(ctx.view.sources.flatMap((f) => { const u = ctx.view.unitOf(f.path); return u === null ? [] : [u]; }))].sort(byString);
  const withFile = units.filter((u) => AGENT_FILES.some((n) => paths.has(u === "." ? n : `${u}/${n}`)));
  if (units.length > 0) out.push(item("docs:packages-with-agent-file", "packages with a CLAUDE.md or AGENTS.md at their root", withFile.length, units.length, withFile));
  return out;
}

const PROBES: readonly [RegExp, string][] = [
  [/(?:^|\/)(?:CLAUDE|AGENTS|GEMINI)\.md$/, "agent-instructions"],
  [/(?:^|\/)\.cursorrules$/, "agent-instructions"],
  [/^\.cursor\/rules\/[^/]+$/, "agent-instructions"],
  [/^\.github\/copilot-instructions\.md$/, "agent-instructions"],
  [/^(?:docs\/adr|adr|docs\/decisions|doc\/adr)\/[^/]+$/, "adr-directory"],
  [/^docs\/specs\/[^/]+$/, "docs/specs"],
  [/^docs\/rules\/[^/]+$/, "docs/rules"],
  [/^CONTRIBUTING\.md$/i, "contributing"],
  [/^CHANGELOG(?:\.md)?$/i, "changelog"],
];

const docsProbe: FrameworkProbe = ({ file, add }) => {
  for (const [re, name] of PROBES) if (re.test(file.path)) add("docs", name, file.path);
};

export const docsConventionsModule: MeasureModule = {
  id: "docs-conventions",
  family: "docs",
  languages: ["typescript", "javascript", "go", "php", "python", "java", "kotlin"],
  status: "experimental",
  maxItems: 2,
  measure,
  frameworkProbes: [docsProbe],
  templates: [
    { match: "docs:adr-files-with-numeric-prefix", kind: "adr-numbering", title: "ADR naming", subject: "markdown files in an ADR directory", rest: "have a zero-padded numeric prefix", exampleKind: "satisfying", nonDiscoverable: false },
    { match: "docs:packages-with-agent-file", kind: "agent-files", title: "Agent instruction files", subject: "packages with non-test source files", rest: "have a CLAUDE.md or AGENTS.md at their root", exampleKind: "satisfying", nonDiscoverable: false, packageScoped: true },
  ],
};
