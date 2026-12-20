// The closed set of source classes (plan-conventions-sourced-rules.md "Source classes"). Detectors match on repo-relative PATH only, never on `language`.
import type { RuleSourceClass } from "../dtos.js";

export interface RuleClass {
  id: RuleSourceClass;
  /** `experimental` classes are harvested only on request and never stored or rendered (R27). The gate (G1) is what releases a class. */
  status: "experimental" | "released";
  /** Cluster priority (R17), ascending: 1 is the strongest source. */
  prio: number;
  detect: RegExp[];
  kind: "config" | "doc";
}

export const RULE_CLASSES: readonly RuleClass[] = [
  { id: "dep-cruiser", status: "experimental", prio: 1, kind: "config", detect: [/(^|\/)\.dependency-cruiser\.(?:c|m)?js$/, /(^|\/)\.dependency-cruiser\.json$/] },
  { id: "eslint", status: "experimental", prio: 1, kind: "config", detect: [/(^|\/)(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.[a-z]+)?)$/] },
  { id: "biome", status: "experimental", prio: 1, kind: "config", detect: [/(^|\/)biome\.jsonc?$/] },
  { id: "tsconfig", status: "experimental", prio: 1, kind: "config", detect: [/(^|\/)tsconfig[^/]*\.json$/] },
  { id: "ci", status: "experimental", prio: 1, kind: "config", detect: [/^\.github\/workflows\/[^/]+\.ya?ml$/, /^\.gitlab-ci\.yml$/] },
  { id: "hooks", status: "experimental", prio: 1, kind: "config", detect: [/(^|\/)lefthook\.ya?ml$/, /(^|\/)\.pre-commit-config\.ya?ml$/, /(^|\/)\.husky\/[^/.][^/]*$/] },
  { id: "scripts", status: "experimental", prio: 2, kind: "config", detect: [/(^|\/)package\.json$/] },
  {
    id: "agent-doc",
    status: "experimental",
    prio: 3,
    kind: "doc",
    detect: [/(^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/, /(^|\/)\.claude\/rules\/[^/]+\.md$/, /(^|\/)\.cursor\/rules\/[^/]+\.mdc?$/, /(^|\/)\.cursorrules$/, /^\.github\/copilot-instructions\.md$/, /(^|\/)CONVENTIONS\.md$/],
  },
  {
    id: "contributor-doc",
    status: "experimental",
    prio: 2,
    kind: "doc",
    detect: [
      /(^|\/)(?:CONTRIBUTING|DEVELOPMENT|HACKING)(?:\.[a-z]+)?$/,
      /^docs?\/(?:contributing|development|rules?|conventions?|guidelines?|style)[^/]*\.md$/,
      /^docs?\/(?:rules?|conventions?|guidelines?)\/.+\.md$/,
      /^\.github\/(?:PULL_REQUEST_TEMPLATE|pull_request_template)\.md$/,
    ],
  },
  { id: "adr", status: "experimental", prio: 2, kind: "doc", detect: [/^(?:docs?\/)?(?:adr|adrs|decisions|architecture\/decisions)\/.*[0-9]{2,4}[-_].+\.md$/] },
];

/** X12 (vendored / generated / fixture trees), X8 (boilerplate files) and X3 (changelog files): a rule there is not this repository's rule. */
const EXCLUDED_DIR = /(?:^|\/)(?:node_modules|vendor|third_party|dist|build|\.git|fixtures?|testdata|__snapshots__|examples?|test-fixtures|releases?|changes?)\//;
const EXCLUDED_FILE = /(?:^|\/)(?:(?:LICENSE|CODE_OF_CONDUCT|NOTICE|PATENTS|CITATION|CHANGELOG|HISTORY|RELEASES|NEWS)[^/]*|SECURITY\.md|CLA(?:[.-][^/]*)?)$/i;

export const excludedRulePath = (path: string): boolean => EXCLUDED_DIR.test(path) || EXCLUDED_FILE.test(path);

/** The class of a path (the first matching, in table order), or null. */
export function classOf(path: string): RuleClass | null {
  if (excludedRulePath(path)) return null;
  return RULE_CLASSES.find((c) => c.detect.some((re) => re.test(path))) ?? null;
}

/** For `readPaths` (the read-set seam): any path a class detects. */
export const RULE_SOURCE_PATHS: RegExp = new RegExp([...RULE_CLASSES.flatMap((c) => c.detect.map((re) => re.source)), "^README(?:\\.[A-Za-z]+)?$"].map((s) => `(?:${s})`).join("|"));
