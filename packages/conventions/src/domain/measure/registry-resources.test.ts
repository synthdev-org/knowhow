// Resource law over EVERY registered module (plan S-N3; reviewer B 2026-12-19, agent-assessed; owner may overrule): hostile text built to
// provoke regex backtracking (nested openers, unterminated quotes and comments, runaway separators, near-miss keywords) in lines at the
// line cap, and a file at the string cap, must not make any module slow. The bound is generous (a regression is quadratic or worse, not
// 2x; 20s, as CI runners under load have taken 5.1s on a healthy module) so the test is not flaky; a module added to the registry is covered without edit.
import { describe, expect, it } from "vitest";

import { MAX_LINE_CHARS, MAX_STRING_CHARS } from "../caps.js";
import type { RepoFile } from "../dtos.js";
import { MEASURE_MODULES } from "./registry.js";
import { testContext } from "./test-context.js";

const NASTY = [
  "(", "{", "[", "<", "'", '"', "`", "/*", "import {", "class A implements ", "process.env.", "a.", "  ", "\\", "=>", "export default ", "CREATE TABLE ", "FROM a AS ", "uses: ", "run: ", "- ", "@", ":", "../",
];
const line = (unit: string): string => unit.repeat(Math.ceil(MAX_LINE_CHARS / unit.length)).slice(0, MAX_LINE_CHARS - 1);
const hostileText = NASTY.map(line).join("\n");
const PATHS = [
  "package.json", "packages/a/package.json", "packages/a/src/domain/x.ts", "packages/a/src/adapters/y.ts", "packages/a/src/app/use-case.ts", "packages/a/src/config/index.ts",
  "packages/a/src/features/f/index.ts", "packages/a/src/x.test.ts", "packages/a/migrations/001.sql", "Dockerfile", ".github/workflows/ci.yml", ".gitlab-ci.yml", "Jenkinsfile",
  "docs/adr/0001-x.md", "docs/README.md", "serverless.yml", "wrangler.toml", "docker-compose.yml", "k8s/d.yaml",
];
const files = (content: string): RepoFile[] => PATHS.map((path) => ({ path, language: path.endsWith(".ts") ? "typescript" : "", content }));

describe("every registered measure module stays fast on hostile input", () => {
  it.each(MEASURE_MODULES.map((m) => [m.id, m] as const))("%s: line-cap hostile lines and a string-cap file", (_id, m) => {
    for (const content of [hostileText, "a".repeat(MAX_STRING_CHARS - 1), `${"x\n".repeat(200_000)}`]) {
      const ctx = testContext(files(content));
      const t0 = performance.now();
      m.measure(ctx);
      expect(performance.now() - t0, `${m.id} over ${content.length} chars`).toBeLessThan(20_000);
    }
  }, 60_000);
});
