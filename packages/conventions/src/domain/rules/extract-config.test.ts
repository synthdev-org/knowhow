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

describe("E1/E2 Prettier next-line values (real flat-config shape)", () => {
  const flat = `export default [
  {
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'JSXElement > Literal',
          message:
            'Raw string literals in JSX are not allowed. Use next-intl useTranslations().',
        },
        {
          selector: 'Identifier',
          message: identifierMessage,
        },
        {
          selector: 'ForInStatement',
          message:
            \`Template values are not read ${"$"}{x}\`,
        },
      ],
    },
  },
];`;
  it("reads a plain string literal on the line after `message:`, pointing at that line", () =>
    expect(texts(extractEslint(L(flat)))).toEqual(["9:Raw string literals in JSX are not allowed. Use next-intl useTranslations()."]));
  it("dep-cruiser `comment:` on the next line, double quotes, trailing comma optional", () =>
    expect(texts(extractDepCruiser(L('module.exports = {\n  forbidden: [\n    {\n      name: "a",\n      comment:\n        "The domain layer must never import adapters"\n    },\n  ],\n};')))).toEqual(["6:The domain layer must never import adapters"]));
});

describe("E2 eslint: severity, scope, shapes", () => {
  const rule = (level: string, extra = ""): string[] =>
    L(`module.exports = {\n  ${extra}rules: {\n    'no-restricted-imports': ${level}{ paths: [{ name: 'a', message: 'Use the shared client instead of axios.' }] }],\n  },\n};`);
  it("reads error / 2 and skips warn / off / 0 / 1", () => {
    expect(extractEslint(rule("['error', ")).units).toHaveLength(1);
    expect(extractEslint(rule("[2, ")).units).toHaveLength(0 + 1);
    for (const lv of ["['warn', ", "['off', ", "[0, ", "[1, "]) expect(extractEslint(rule(lv)).units).toEqual([]);
  });
  it("level on its own line (Prettier) is read", () =>
    expect(extractEslint(L("export default [{ rules: {\n  'no-restricted-syntax': [\n    'warn',\n    { selector: 'X', message: 'This is only a warning here.' },\n  ],\n}}];")).units).toEqual([]));
  it("a config object limited by files: abstains and is counted", () => {
    const r = extractEslint(L("export default [{\n  files: ['**/*.test.ts'],\n  rules: {\n    'no-restricted-globals': ['error', { name: 'x', message: 'Do not use globals in tests.' }],\n  },\n}];"));
    expect(r.units).toEqual([]);
    expect(r.scoped).toBe(1);
  });
  it("a sibling object's files: does not scope this one; quoted JSON keys and legacy .eslintrc.json work", () => {
    const json = `{\n  "rules": {\n    "no-restricted-syntax": ["error", { "selector": "X", "message": "Do not use this construct here." }]\n  },\n  "overrides": [{ "files": ["*.ts"], "rules": { "no-restricted-globals": ["error", { "name": "y", "message": "Scoped globals are skipped." }] } }]\n}`;
    expect(texts(extractEslint(L(json)))).toEqual(["3:Do not use this construct here."]);
  });
  it("an off rule does not swallow a following bracket", () =>
    expect(extractEslint(L("module.exports = { rules: {\n  'no-restricted-syntax': 'off',\n  'other': ['error', { message: 'Not inside a restricted rule at all.' }],\n}};")).units).toEqual([]));
  it("a commented-out rule is not read", () =>
    expect(extractEslint(L("module.exports = { rules: {\n  // 'no-restricted-syntax': ['error', { message: 'Commented out rule here for now.' }],\n}};")).units).toEqual([]));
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
  it("reads one-line error settings under linter.rules", () => expect(texts(extractBiome(L(cfg), 40))).toEqual(['5:"noVar": "error"', '7:"noExplicitAny": "error"', '8:"noDebugger": "error"']));
  it("object-form levels (one line and several lines), several to a line, trailing comments", () => {
    const cfg = `{\n  "linter": {\n    "rules": {\n      "suspicious": {\n        "noVar": { "level": "error", "fix": "none" },\n        "noDebugger": {\n          "level": "error"\n        },\n        "noConsole": { "level": "warn" },\n        "noEmptyBlock": "error", // keep\n        "a": {\n          "level": "warn"\n        }\n      }\n    }\n  }\n}`;
    expect(texts(extractBiome(L(cfg), 40))).toEqual(['5:"noVar": { "level": "error", "fix": "none" }', '6:"noDebugger": { "level": "error" }', '10:"noEmptyBlock": "error"']);
  });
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
