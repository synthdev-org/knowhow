import { describe, expect, it } from "vitest";

import { extractBiome, extractCi, extractDepCruiser, extractEslint, extractHooks, extractScripts, extractTsconfig } from "./extract-config.js";

const L = (s: string): string[] => s.split("\n");
const texts = (r: { units: { text: string; startLine: number }[] }): string[] => r.units.map((u) => `${u.startLine}:${u.text}`);

describe("E1 dependency-cruiser", () => {
  const cfg = `module.exports = {
  forbidden: [
    {
      name: 'no-domain-to-adapters',
      comment: 'The domain layer must never import from adapters.',
      severity: 'error',
      from: { path: '^src/domain' },
    },
    {
      name: 'soft',
      comment: 'This is only informational advice here.',
      severity: 'info',
    },
    {
      name: 'multi',
      comment: 'First half of a long' +
        ' comment',
    },
    { name: 'inline', comment: "Inline objects are also read here.", severity: "warn" },
  ],
  options: { comment: 'Outside the forbidden array is ignored.' },
};`;
  it("exact units", () => {
    const got = texts(extractDepCruiser(L(cfg)));
    expect(got[0]).toBe("5:The domain layer must never import from adapters.");
    expect(got.some((g) => g.includes("informational"))).toBe(false);
    expect(got.some((g) => g.includes("Outside"))).toBe(false);
    expect(got.some((g) => g.includes("First half"))).toBe(true); // the first line is a plain literal; the concatenation tail is not scanned
  });
  it("yields nothing for a programmatic config", () => expect(extractDepCruiser(L("const rules = build();\nmodule.exports = { forbidden: rules };")).units).toEqual([]));
});

describe("E2 eslint", () => {
  const cfg = `export default [{ rules: {
  'no-restricted-imports': ['error', { paths: [
    { name: 'lodash', message: 'Use the native array helpers instead.' },
  ] }],
  'no-console': ['error', { message: 'not in a restricted rule here' }],
  'no-restricted-syntax': ['error',
    { selector: 'ForInStatement', message: "Do not use for-in loops here." },
  ],
  'no-restricted-globals': 'off',
}}];`;
  it("reads message literals only inside no-restricted-* entries", () =>
    expect(texts(extractEslint(L(cfg)))).toEqual(["3:Use the native array helpers instead.", "7:Do not use for-in loops here."]));
});

describe("E3 biome", () => {
  const cfg = `{
  "linter": {
    "rules": {
      "recommended": true,
      "style": { "noVar": "error", "useConst": "warn" },
      "suspicious": {
        "noExplicitAny": "error",
        "noDebugger": "error"
      }
    }
  }
}`;
  it("reads one-line error settings under linter.rules", () => expect(texts(extractBiome(L(cfg), 40))).toEqual(['7:"noExplicitAny": "error"', '8:"noDebugger": "error"']));
  it("a file with more than the cap is a rule set, not a curated list", () => {
    const many = `{"linter":{\n"rules":{\n${Array.from({ length: 50 }, (_v, i) => `"r${i}": "error",`).join("\n")}\n}}}`;
    expect(extractBiome(L(many), 40)).toMatchObject({ units: [], tooBroad: true });
  });
});

describe("E4 tsconfig", () => {
  it("takes allowlisted keys set to true on one line, not others, not false", () =>
    expect(texts(extractTsconfig(L('{\n "compilerOptions": {\n  "strict": true,\n  "target": "es2022",\n  "noUnusedLocals": false,\n  "esModuleInterop": true,\n  "noUncheckedIndexedAccess": true, // yes\n }\n}')))).toEqual(['3:"strict": true', '7:"noUncheckedIndexedAccess": true']));
});

describe("E5 CI", () => {
  const wf = `name: ci
on:
  pull_request:
  push:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: pnpm install
      - run: pnpm run lint
      - name: flaky
        run: pnpm test
        continue-on-error: true
      - run: |
          pnpm run typecheck
          echo done
          pnpm run build
  off:
    if: false
    steps:
      - run: pnpm run test:off
  deploy:
    steps:
      - run: pnpm run deploy`;
  it("harvests gate commands of live jobs and steps only", () => expect(texts(extractCi(L(wf), false))).toEqual(["12:pnpm run lint", "17:pnpm run typecheck"]));
  it("ignores a workflow that does not run on pull_request, push or merge_group", () =>
    expect(extractCi(L("on:\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n  a:\n    steps:\n      - run: pnpm run lint"), false).units).toEqual([]));
  it("reads GitLab script lists", () => expect(texts(extractCi(L("lint:\n  script:\n    - pnpm install\n    - pnpm run lint\n"), true))).toEqual(["4:pnpm run lint"]));
});

describe("E6 hooks", () => {
  it("lefthook / pre-commit / husky", () => {
    expect(texts(extractHooks(L("pre-commit:\n  commands:\n    lint:\n      run: pnpm lint {staged_files}\n    fmt:\n      run: echo hi"), false))).toEqual(["4:pnpm lint {staged_files}"]);
    expect(texts(extractHooks(L("repos:\n- repo: local\n  hooks:\n  - id: t\n    entry: npm run test:run\n"), false))).toEqual(["5:npm run test:run"]);
    expect(texts(extractHooks(L('#!/bin/sh\n. "$(dirname "$0")/_/husky.sh"\nnpm run type-check\nexit 0'), true))).toEqual(["3:npm run type-check"]);
  });
});

describe("E7 package scripts", () => {
  const pkg = `{
  "name": "x",
  "scripts": {
    "build": "tsc -b",
    "lint": "eslint .",
    "test": "vitest run",
    "dev": "vite"
  },
  "lint": "not a script"
}`;
  it("keeps gate-named scripts only", () => expect(texts(extractScripts(L(pkg)))).toEqual(['5:"lint": "eslint ."', '6:"test": "vitest run"']));
  it("caps at 12 per file", () =>
    expect(extractScripts(L(`{\n"scripts": {\n${Array.from({ length: 30 }, (_v, i) => `"test:${i}": "vitest ${i}",`).join("\n")}\n}}`)).units).toHaveLength(12));
});
