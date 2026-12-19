// R1: frameworks, languages and build/test tooling from manifests and config files, each with the
// file that proves it. Pure and order-independent: input is sorted first, output is sorted.
// Content-derived detail (CI commands, base images) passes redaction (R30) before it is returned.
import { checkManifestSizeCap, DEFAULT_MAX_MANIFEST_BYTES } from "@knowhow/code-analysis";

import type { SkippedTooLarge } from "./caps.js";
import { isTestPath } from "./layering.js";
import type { EvidenceFile, ExtractFrameworksResult, FrameworkEvidence, FrameworkKind } from "./dtos.js";
import { mergeRedactionCounts, redact, type RedactionCounts } from "./redaction.js";

type Rule = readonly [kind: FrameworkKind, name: string];

// package.json dependency name -> evidence. A table, not code: extending it is a data change.
const NPM_DEPS: Record<string, Rule> = {
  react: ["framework", "react"],
  vue: ["framework", "vue"],
  svelte: ["framework", "svelte"],
  next: ["framework", "next.js"],
  express: ["framework", "express"],
  fastify: ["framework", "fastify"],
  "@nestjs/core": ["framework", "nestjs"],
  hono: ["framework", "hono"],
  typescript: ["build-tool", "typescript"],
  vite: ["build-tool", "vite"],
  esbuild: ["build-tool", "esbuild"],
  webpack: ["build-tool", "webpack"],
  vitest: ["test-tool", "vitest"],
  jest: ["test-tool", "jest"],
  mocha: ["test-tool", "mocha"],
  playwright: ["test-tool", "playwright"],
  eslint: ["lint-tool", "eslint"],
  "@biomejs/biome": ["lint-tool", "biome"],
  prettier: ["lint-tool", "prettier"],
  "dependency-cruiser": ["lint-tool", "dependency-cruiser"],
};

// Text markers in non-JSON manifests: [file basename, pattern, evidence].
const TEXT_MARKERS: readonly (readonly [string, RegExp, Rule])[] = [
  ["go.mod", /github\.com\/gin-gonic\/gin\b/, ["framework", "gin"]],
  ["go.mod", /github\.com\/labstack\/echo\b/, ["framework", "echo"]],
  ["composer.json", /"laravel\/framework"/, ["framework", "laravel"]],
  ["composer.json", /"phpunit\/phpunit"/, ["test-tool", "phpunit"]],
  ["pyproject.toml", /\bdjango\b/i, ["framework", "django"]],
  ["pyproject.toml", /\bfastapi\b/i, ["framework", "fastapi"]],
  ["pyproject.toml", /\bflask\b/i, ["framework", "flask"]],
  ["pyproject.toml", /\bpytest\b/i, ["test-tool", "pytest"]],
  ["requirements.txt", /^\s*django\b/im, ["framework", "django"]],
  ["requirements.txt", /^\s*fastapi\b/im, ["framework", "fastapi"]],
  ["requirements.txt", /^\s*flask\b/im, ["framework", "flask"]],
  ["requirements.txt", /^\s*pytest\b/im, ["test-tool", "pytest"]],
  ["pom.xml", /<artifactId>spring-boot/, ["framework", "spring-boot"]],
  ["pom.xml", /<artifactId>junit/, ["test-tool", "junit"]],
  ["build.gradle", /spring-boot/, ["framework", "spring-boot"]],
  ["build.gradle.kts", /spring-boot/, ["framework", "spring-boot"]],
];

// File-name presence alone proves these.
const BASENAME_MARKERS: Record<string, Rule> = {
  "pnpm-workspace.yaml": ["package-manager", "pnpm"],
  "pnpm-lock.yaml": ["package-manager", "pnpm"],
  "yarn.lock": ["package-manager", "yarn"],
  "package-lock.json": ["package-manager", "npm"],
  "go.mod": ["build-tool", "go modules"],
  "composer.json": ["package-manager", "composer"],
  "pom.xml": ["build-tool", "maven"],
  "build.gradle": ["build-tool", "gradle"],
  "build.gradle.kts": ["build-tool", "gradle"],
  "Cargo.toml": ["build-tool", "cargo"],
  "tsconfig.json": ["build-tool", "typescript"],
  "vitest.config.ts": ["test-tool", "vitest"],
  "jest.config.js": ["test-tool", "jest"],
  "jest.config.ts": ["test-tool", "jest"],
};

const CI_COMMAND = /\b(pnpm|npm|yarn|npx|go|cargo|mvn|gradle|pytest|phpunit|make|just|docker)\b.*\b(test|build|lint|check|run|compose)\b/;

const NON_LANGUAGES = new Set(["unknown", "json", "yaml", "toml", "xml", "text", "plaintext", "markdown", "html", "dockerfile", "ini", "csv"]);

function basename(path: string): string {
  return path.split("/").pop() ?? path;
}

function isCiFile(path: string): boolean {
  return /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path) || path === ".gitlab-ci.yml" || path === "Jenkinsfile";
}

function isDockerfile(path: string): boolean {
  return /^(Dockerfile|.*\.Dockerfile|Dockerfile\..*)$/.test(basename(path));
}

/** What a probe may record: the same two writers `extractFrameworks` uses (first, smallest proof path wins; detail is redacted). */
export interface FrameworkProbeContext {
  file: EvidenceFile;
  base: string;
  /** Present only for files whose content was read. A path-only probe ignores it. */
  content: string | undefined;
  add(kind: FrameworkKind, name: string, proofPath: string): void;
  addDetail(kind: FrameworkKind, name: string, path: string, raw: string): void;
}
/** A per-file presence probe. Pure; it must tolerate any content and never throw. */
export type FrameworkProbe = (ctx: FrameworkProbeContext) => void;

const textMarkerProbe: FrameworkProbe = ({ file, base, content, add }) => {
  if (content === undefined) return;
  for (const [markerBase, re, rule] of TEXT_MARKERS) {
    if (base === markerBase && re.test(content)) add(rule[0], rule[1], file.path);
  }
};

const ciProbe: FrameworkProbe = ({ file, base, content, addDetail }) => {
  if (content === undefined || !isCiFile(file.path)) return;
  const name = file.path.startsWith(".github/") ? "github-actions" : base === "Jenkinsfile" ? "jenkins" : "gitlab-ci";
  const commands = content.split("\n").map((l) => l.replace(/^\s*(-\s*)?(run:\s*)?/, "").trim()).filter((l) => CI_COMMAND.test(l));
  addDetail("ci", name, file.path, commands.slice(0, 5).join("\n"));
};

const dockerProbe: FrameworkProbe = ({ file, content, addDetail }) => {
  if (content === undefined || !isDockerfile(file.path) || isTestPath(file.path)) return;
  const images = content.split("\n").filter((l) => /^\s*FROM\s/i.test(l)).map((l) => l.trim());
  addDetail("container", "docker", file.path, images.slice(0, 5).join("\n"));
};

/** The built-in probes, in the order they ran before the seam existed. Module probes (`MeasureModule.frameworkProbes`) run after these. */
export const FRAMEWORK_PROBES: readonly FrameworkProbe[] = [textMarkerProbe, ciProbe, dockerProbe];

export function extractFrameworks(files: readonly EvidenceFile[], extraProbes: readonly FrameworkProbe[] = []): ExtractFrameworksResult {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const found = new Map<string, FrameworkEvidence>();
  const skipped: SkippedTooLarge[] = [];
  const redactions: RedactionCounts = {};

  // First (smallest) proof path wins, because input is sorted.
  const add = (kind: FrameworkKind, name: string, proofPath: string, detail?: string): void => {
    const key = `${kind}\0${name}`;
    if (!found.has(key)) found.set(key, detail === undefined ? { kind, name, proofPath } : { kind, name, proofPath, detail });
  };
  const addDetail = (kind: FrameworkKind, name: string, path: string, raw: string): void => {
    if (raw === "") {
      add(kind, name, path);
      return;
    }
    const result = redact(raw, path);
    if (result.status === "skipped_too_large") {
      skipped.push({ outcome: result.outcome, subject: result.subject, reason: result.reason });
      add(kind, name, path); // still proven by the file; only the content-derived detail is dropped
      return;
    }
    mergeRedactionCounts(redactions, result.redactions);
    add(kind, name, path, result.text);
  };

  const addPackageJson = (path: string, content: string): void => {
    if (!checkManifestSizeCap(content, DEFAULT_MAX_MANIFEST_BYTES).withinCap) {
      skipped.push({ outcome: "skipped_too_large", subject: path, reason: "bytes" });
      return;
    }
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(content) as Record<string, unknown>;
    } catch {
      return; // malformed manifest: no evidence, not an error
    }
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const deps = pkg[field];
      if (deps && typeof deps === "object") {
        for (const dep of Object.keys(deps)) {
          const rule = NPM_DEPS[dep];
          if (rule) add(rule[0], rule[1], path);
        }
      }
    }
    const pm = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
    if (pm === "pnpm" || pm === "yarn" || pm === "npm") add("package-manager", pm, path);
  };

  // Languages: from file metadata, no content needed. Data/markup formats are not languages of the codebase.
  for (const file of sorted) {
    if (file.language && !NON_LANGUAGES.has(file.language)) add("language", file.language, file.path);
  }

  for (const file of sorted) {
    const base = basename(file.path);
    const marker = BASENAME_MARKERS[base];
    if (marker) add(marker[0], marker[1], file.path);

    const content = file.content;
    if (base === "package.json" && content !== undefined) addPackageJson(file.path, content);
    const probeContext: FrameworkProbeContext = { file, base, content, add, addDetail };
    for (const probe of FRAMEWORK_PROBES) probe(probeContext);
    for (const probe of extraProbes) {
      try {
        probe(probeContext);
      } catch {
        // a module's probe is third-party to this stage: a failing one gives no evidence, never a failed profile
      }
    }
  }

  const frameworks = [...found.values()].sort(
    (a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  return { frameworks, skipped, redactions };
}
