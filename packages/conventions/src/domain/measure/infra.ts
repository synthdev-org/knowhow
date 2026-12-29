// Entries 39 and 6 (inputs): CI/CD, containers, IaC and multi-deployable (plan-conventions-pattern-catalog.md Phase 4, Wave C).
// Deterministic text scan; no parser, no model. Decisions marked agent-assessed 2026-12-19; owner may overrule.
// Kill switches: `infra:*` and `ci:*` in CONVENTIONS_DISABLED_ITEMS.
// Secrets (plan S-N2): a Dockerfile or CI file is SKIPPED WHOLE (counted nowhere) when it exceeds MAX_INFRA_FILE_CHARS, contains
// `kind: Secret` or `$ANSIBLE_VAULT`, or the redactor flags anything in it (a planted `ENV TOKEN=...`). Only structural facts leave this
// module: counts and file paths. A `USER` or `FROM` value is never copied anywhere (only a boolean or count).
// LIMITS: CI in a non-yaml system is invisible; Jenkinsfile and GitLab script extraction is line-based (shortcut: a Jenkins `sh` block is
// recognised only for `'''`/`"""`/single-line forms, upgrade if it shows up as noise); `FROM $ARG`, `USER $UID` are unresolvable and
// excluded from M; the `test` token is word-bounded (`latest`, `test-fixtures` do not match) but `echo test` does (shortcut). Dockerfiles under test paths are ignored (agent-assessed). `.github/workflows` is read at the repository root only.
import type { MeasuredItem, RepoFile } from "../dtos.js";
import type { FrameworkProbe } from "../extract-frameworks.js";
import { isTestPath } from "../layering.js";
import { contentUnsafe, neutraliseReferences, SECRET_MARKERS, skippedWhole } from "../skip-whole.js";
import type { ClaimTemplate, MeasureContext, MeasureModule } from "./module.js";
import { item } from "./shared.js";

const DOCKERFILE = /^(Dockerfile|.*\.Dockerfile|Dockerfile\..*)$/;
const baseOf = (path: string): string => path.split("/").pop() ?? path;
const GITHUB_WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
const SERVERLESS_CONFIG = /^(serverless\.(ya?ml|json|ts|js)|wrangler\.(toml|jsonc?))$/;

export { neutraliseReferences };

/** Content that may be read for structural facts: size-capped, not sensitive, no secret marker, nothing the redactor flags. */
export function safeInfraContent(path: string, content: string | undefined): string | undefined {
  // Redundant guard: BuildDeterministicEvidence already removed skipped-whole files; this also covers non-infra-class paths a probe passes.
  if (content === undefined) return undefined;
  const text = neutraliseReferences(content);
  return skippedWhole(path, text) || SECRET_MARKERS.test(content) || contentUnsafe(path, text) ? undefined : content;
}

// ---- Dockerfiles ---------------------------------------------------------------------------------------

interface Stage { image: string; alias: string | undefined; user: string | undefined; unresolvedUser: boolean }
interface Docker { path: string; stages: Stage[]; starts: boolean }

const INSTRUCTION_LINE = /^([A-Za-z]+)\s*(.*)$/;
const HEREDOC_START = /<<-?\s*["']?(\w+)["']?/;

function instructions(lines: readonly string[]): { op: string; arg: string }[] {
  const out: { op: string; arg: string }[] = [];
  let buf = "";
  let heredoc: string | undefined;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (heredoc !== undefined) {
      if (line.trim() === heredoc) heredoc = undefined;
      continue;
    }
    if (line.endsWith("\\")) { buf += `${line.slice(0, -1)} `; continue; }
    const full = `${buf}${line}`.trim();
    buf = "";
    const m = INSTRUCTION_LINE.exec(full);
    if (!m) continue;
    const op = (m.at(1) ?? "").toUpperCase();
    const arg = m.at(2) ?? "";
    out.push({ op, arg });
    const h = HEREDOC_START.exec(arg);
    if (h && (op === "RUN" || op === "COPY")) heredoc = h.at(1);
  }
  return out;
}

function parseDockerfile(path: string, lines: readonly string[]): Docker {
  const stages: Stage[] = [];
  let starts = false;
  for (const { op, arg } of instructions(lines)) {
    if (op === "FROM") {
      const t = arg.split(/\s+/).filter((x) => x !== "" && !x.startsWith("--"));
      stages.push({ image: t[0] ?? "", alias: t[1]?.toLowerCase() === "as" ? t[2]?.toLowerCase() : undefined, user: undefined, unresolvedUser: false });
    } else if (op === "USER" && stages.length > 0) {
      const u = (arg.trim().split(":")[0] ?? "").toLowerCase();
      const s = stages.at(-1);
      if (s) {
        s.user = u;
        s.unresolvedUser = u === "" || u.includes("$");
      }
    } else if (op === "CMD" || op === "ENTRYPOINT") starts = true;
  }
  return { path, stages, starts };
}

/** The user a stage ends as, following `FROM <earlier-stage>` inheritance; undefined = never set (root). */
function effectiveUser(stages: readonly Stage[], i: number): { user: string | undefined; unresolved: boolean } {
  const s = stages.at(i);
  if (s === undefined) return { user: undefined, unresolved: false };
  if (s.user !== undefined) return { user: s.user, unresolved: s.unresolvedUser };
  const parent = stages.findIndex((p, j) => j < i && p.alias !== undefined && p.alias === s.image.toLowerCase());
  return parent >= 0 ? effectiveUser(stages, parent) : { user: undefined, unresolved: false };
}

const isPinned = (image: string): boolean => /@[A-Za-z0-9_+.-]+:[0-9a-fA-F]+$/.test(image) || (() => {
  const tag = (image.split("/").pop() ?? "").split(":")[1];
  return tag !== undefined && tag !== "" && tag.toLowerCase() !== "latest";
})();

// ---- CI ------------------------------------------------------------------------------------------------

const TEST_CMD = /(?<!cd\s+)(?<![\w./-])test(?![\w-])|\b(?:vitest|jest|pytest|phpunit|mocha)\b/;
const LINT_CMD = /(?<![\w./-])(?:lint|typecheck|type-check)(?![\w-])|\b(?:eslint|tsc|golangci|ruff|phpstan)\b/;
const indentOf = (l: string): number => l.length - l.trimStart().length;

/** Command text of a CI file: `run:` values for GitHub, `script:` lists for GitLab, `sh`/`bat` lines for Jenkins. */
function commandsOf(path: string, lines: readonly string[]): string[] {
  const out: string[] = [];
  const base = baseOf(path);
  if (base === "Jenkinsfile") {
    let close: string | undefined;
    for (const l of lines) {
      if (close !== undefined) { if (l.includes(close)) close = undefined; else out.push(l); continue; }
      const m = /\b(?:sh|bat|powershell|pwsh)\b\s*\(?\s*(?:script:\s*)?(?:('''|""")|['"`])/.exec(l);
      if (!m) continue;
      out.push(l.slice(m.index));
      if (m[1] !== undefined && l.indexOf(m[1], m.index + m[0].length) < 0) close = m[1];
    }
    return out;
  }
  const github = GITHUB_WORKFLOW.test(path);
  const key = github ? /^(\s*)(-\s+)?run:\s*(.*)$/ : /^(\s*)(-\s+)?(?:before_|after_)?script:\s*(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const m = key.exec(lines.at(i) ?? "");
    if (!m) continue;
    const keyIndent = (m.at(1) ?? "").length + (m[2]?.length ?? 0);
    const value = (m.at(3) ?? "").trim();
    if (value !== "" && !/^[|>][+-]?\d*$/.test(value)) { out.push(value); continue; }
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines.at(j) ?? "";
      if (l.trim() === "") continue;
      const ind = indentOf(l);
      if (ind > keyIndent || (!github && ind === keyIndent && l.trimStart().startsWith("- "))) out.push(l.trim());
      else break;
    }
  }
  return out;
}

const isCiPath = (path: string): boolean => GITHUB_WORKFLOW.test(path) || path === ".gitlab-ci.yml" || path === "Jenkinsfile";

// ---- measure -------------------------------------------------------------------------------------------

function measure(ctx: MeasureContext): MeasuredItem[] {
  const out: MeasuredItem[] = [];
  const view = ctx.view;
  const safe = (f: RepoFile): boolean => safeInfraContent(f.path, f.content) !== undefined;

  const dockers = view.files.filter((f) => DOCKERFILE.test(baseOf(f.path)) && !isTestPath(f.path) && safe(f)).map((f) => parseDockerfile(f.path, view.linesOf(f)));
  const staged = dockers.filter((d) => d.stages.length > 0);

  // deployable dirs: units owning non-test source, the root included when it owns source (P2: independent of any Dockerfile)
  const dirs = new Set<string>();
  for (const f of view.sources) dirs.add(view.unitOf(f.path) ?? ".");
  const deployable = new Set<string>();
  for (const d of dockers) if (d.starts) deployable.add(view.unitOf(d.path) ?? ".");
  // A `serverless.ts`/`.js` is a config only at its package root; deeper it is an ordinary source module (reviewer A 2026-12-19).
  const isCode = (p: string): boolean => /\.(ts|js)$/.test(p);
  const dirOf = (p: string): string => p.split("/").slice(0, -1).join("/") || ".";
  for (const f of view.files) {
    if (!SERVERLESS_CONFIG.test(baseOf(f.path)) || isTestPath(f.path)) continue;
    const u = view.unitOf(f.path) ?? ".";
    if (!isCode(f.path) || dirOf(f.path) === u) deployable.add(u);
  }
  const deployed = [...dirs].filter((d) => deployable.has(d));
  if (dirs.size > 0) out.push(item("infra:deployable-dirs", "packages (and the repository root) with source files", deployed.length, dirs.size, deployed));

  const nonRoot = staged.map((d) => ({ d, u: effectiveUser(d.stages, d.stages.length - 1) })).filter((x) => !x.u.unresolved);
  const good = nonRoot.filter((x) => x.u.user !== undefined && x.u.user !== "root" && x.u.user !== "0");
  if (nonRoot.length > 0) out.push(item("infra:dockerfiles-run-as-non-root", "Dockerfiles", good.length, nonRoot.length, nonRoot.filter((x) => !good.includes(x)).map((x) => x.d.path)));

  const multi = staged.filter((d) => d.stages.length >= 2);
  if (staged.length > 0) out.push(item("infra:dockerfiles-multistage", "Dockerfiles", multi.length, staged.length, staged.filter((d) => !multi.includes(d)).map((d) => d.path)));

  let refs = 0;
  let pinned = 0;
  const unpinned: string[] = [];
  for (const d of staged) {
    const aliases = new Set<string>();
    for (const s of d.stages) {
      const img = s.image;
      if (img !== "" && img.toLowerCase() !== "scratch" && !img.includes("$") && !aliases.has(img.toLowerCase())) {
        refs++;
        if (isPinned(img)) pinned++;
        else unpinned.push(d.path);
      }
      if (s.alias !== undefined) aliases.add(s.alias);
    }
  }
  if (refs > 0) out.push(item("infra:dockerfile-base-images-pinned", "base-image references in Dockerfiles", pinned, refs, unpinned));

  const ci = view.files.filter((f) => isCiPath(f.path) && safe(f));
  if (ci.length > 0) {
    const cmds = new Map(ci.map((f) => [f.path, commandsOf(f.path, view.linesOf(f)).join("\n")] as const));
    const lacking = (re: RegExp): string[] => ci.filter((f) => !re.test(cmds.get(f.path) ?? "")).map((f) => f.path);
    const noTests = lacking(TEST_CMD);
    const noLint = lacking(LINT_CMD);
    out.push(item("ci:workflows-running-tests", "CI workflow files", ci.length - noTests.length, ci.length, noTests));
    out.push(item("ci:workflows-running-lint-or-typecheck", "CI workflow files", ci.length - noLint.length, ci.length, noLint));
  }

  const gh = ci.filter((f) => GITHUB_WORKFLOW.test(f.path));
  if (gh.length > 0) {
    const noPerm = gh.filter((f) => !view.linesOf(f).some((l) => /^\s*permissions\s*:/.test(l))).map((f) => f.path);
    out.push(item("ci:workflows-declaring-permissions", "CI workflow files", gh.length - noPerm.length, gh.length, noPerm));
    let total = 0;
    let sha = 0;
    const loose: string[] = [];
    for (const f of gh) for (const l of view.linesOf(f)) {
      const m = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(l);
      const ref = m?.[1]?.replace(/^["']|["']$/g, "");
      if (ref === undefined || ref.startsWith("./") || ref.startsWith("docker://")) continue;
      total++;
      if (/@[0-9a-f]{40}$/i.test(ref)) sha++;
      else loose.push(f.path);
    }
    if (total > 0) out.push(item("ci:action-references-pinned-to-sha", "GitHub Actions references", sha, total, loose));
  }
  return out;
}

// ---- presence probes (kind + proof path only, never content) --------------------------------------------

const infraProbe: FrameworkProbe = ({ file, base, content, add }) => {
  const p = file.path;
  const text = safeInfraContent(p, content);
  if (base.endsWith(".tf")) add("iac", "terraform", p);
  else if (/^Pulumi\.ya?ml$/.test(base)) add("iac", "pulumi", p);
  else if (base === "Chart.yaml") add("orchestrator", "helm", p);
  else if (/^(docker-compose[^/]*|compose)\.ya?ml$/.test(base)) add("orchestrator", "docker-compose", p);
  else if (/^serverless\.(ya?ml|json|ts|js)$/.test(base)) add("serverless", "serverless-framework", p);
  else if (/^wrangler\.(toml|jsonc?)$/.test(base)) add("serverless", "cloudflare-workers", p);
  else if (base === "netlify.toml") add("serverless", "netlify", p);
  else if (base === "vercel.json") add("serverless", "vercel", p);
  else if (base === "fly.toml") add("orchestrator", "fly", p);
  if (/(^|\/)roles\/[^/]+\/tasks\/main\.ya?ml$/.test(p) || (/^playbook[^/]*\.ya?ml$/.test(base) && text !== undefined && /^\s*-?\s*hosts:/m.test(text))) add("iac", "ansible", p);
  if (text !== undefined && /\.(ya?ml|json|template)$/.test(base) && base !== "Chart.yaml" && !GITHUB_WORKFLOW.test(p)) {
    if (text.includes("AWS::Serverless")) add("serverless", "aws-sam", p);
    if (/\bAWS::/.test(text)) add("iac", "cloudformation", p);
    if (/^apiVersion:\s*\S+/m.test(text) && /^kind:\s*\w+/m.test(text)) add("orchestrator", "kubernetes", p);
  }
};

const T = (match: string, kind: string, title: string, subject: string, rest: string, exampleKind: ClaimTemplate["exampleKind"], nonDiscoverable = true): ClaimTemplate => ({ match, kind, title, subject, rest, exampleKind, nonDiscoverable });
const templates: readonly ClaimTemplate[] = [
  // Dockerfile/config presence is a path fact and CMD/ENTRYPOINT is a one-token check: names show it (T4/FLAG-7).
  { ...T("infra:deployable-dirs", "infra-deployable-dirs", "Deployable units", "packages (and the repository root) with source files", "contain a Dockerfile that starts a process (CMD or ENTRYPOINT) or a serverless configuration", "satisfying", false), packageScoped: true },
  T("infra:dockerfiles-run-as-non-root", "infra-non-root", "Container hardening", "Dockerfiles", "end with a USER instruction other than root", "exceptions"),
  T("infra:dockerfiles-multistage", "infra-multistage", "Container builds", "Dockerfiles", "use more than one build stage", "exceptions"),
  T("infra:dockerfile-base-images-pinned", "infra-pinned-images", "Container base images", "base-image references in Dockerfiles", "use an explicit version tag or digest", "exceptions"),
  T("ci:workflows-running-tests", "ci-tests", "Continuous integration", "CI workflow files", "run a test command", "exceptions"),
  T("ci:workflows-running-lint-or-typecheck", "ci-lint", "Continuous integration", "CI workflow files", "run a lint or typecheck command", "exceptions"),
  T("ci:workflows-declaring-permissions", "ci-permissions", "Continuous integration", "CI workflow files", "declare a permissions block", "exceptions"),
  T("ci:action-references-pinned-to-sha", "ci-pinned-actions", "Continuous integration", "GitHub Actions references", "are pinned to a full commit SHA", "exceptions"),
];

export const infraModule: MeasureModule = {
  id: "infra",
  family: "infra",
  languages: ["typescript", "javascript", "go", "python", "java", "kotlin", "php"],
  status: "experimental",
  maxItems: 8,
  readPaths: /\.ya?ml$/,
  measure,
  templates,
  frameworkProbes: [infraProbe],
};
