import { describe, expect, it } from "vitest";

import { matchShape } from "./shapes.js";

const s = (text: string, o: { sourceClass?: "contributor-doc" | "tsconfig" | "ci" | "scripts" | "hooks"; unitKind?: "sentence" | "setting" | "command" } = {}) =>
  matchShape({ text, sourceClass: o.sourceClass ?? "contributor-doc", unitKind: o.unitKind ?? "sentence" });

describe("shape table: accepted phrasings (each resolves every slot to a backticked token)", () => {
  it.each([
    ["`@x/a` must not import `@x/b`.", { shape: "forbid-import", a: "@x/a", b: "@x/b" }],
    ["`src/domain` should never import from `src/adapters`", { shape: "forbid-import", a: "src/domain", b: "src/adapters" }],
    ["`a` may not imports `b`.", { shape: "forbid-import", a: "a", b: "b" }],
    ["Do not import `@x/b` in `@x/a`.", { shape: "forbid-import", a: "@x/a", b: "@x/b" }],
    ["Do not import `@x/b` from `@x/a`.", { shape: "forbid-import", a: "@x/a", b: "@x/b" }],
    ["`@x/b` must not be imported by `@x/a`.", { shape: "forbid-import", a: "@x/a", b: "@x/b" }],
    ["Never use `console.log`.", { shape: "forbid-token", t: "console.log" }],
    ["Avoid commit `.env`", { shape: "forbid-token", t: ".env" }],
    ["Don't call `eval`.", { shape: "forbid-token", t: "eval" }],
    ["`any` is forbidden.", { shape: "forbid-token", t: "any" }],
    ["`moment` is not allowed", { shape: "forbid-token", t: "moment" }],
    ["Use `dayjs` instead of `moment`.", { shape: "prefer-over", x: "dayjs", y: "moment" }],
    ["Use `pnpm` rather than `npm`", { shape: "prefer-over", x: "pnpm", y: "npm" }],
    ["Prefer `fetch` to `axios`.", { shape: "prefer-over", x: "fetch", y: "axios" }],
    ["Prefer `fetch` over `axios`.", { shape: "prefer-over", x: "fetch", y: "axios" }],
    ["Write tests with `vitest`.", { shape: "test-framework", f: "vitest" }],
    ["Run specs using `jest`", { shape: "test-framework", f: "jest" }],
  ])("%s", (text, want) => expect(s(text)).toEqual(want));
  it("class-driven shapes: a tsconfig setting, and every CI, hook and script unit", () => {
    expect(s('"strict": true', { sourceClass: "tsconfig", unitKind: "setting" })).toEqual({ shape: "tsconfig-setting", key: "strict" });
    for (const c of ["ci", "hooks", "scripts"] as const) expect(s("pnpm lint", { sourceClass: c, unitKind: "command" })).toEqual({ shape: "gate-link" });
  });
});

describe("shape table: near-misses match NOTHING (documented-only)", () => {
  it.each([
    "Domain code must not import infrastructure.", // slots not backticked
    "`@x/a` must not import `@x/b` in tests.", // trailing qualifier changes the predicate
    "Never use `console.log` in production code.",
    "Never use `a b`.", // token with a space
    "Never use `x`.", // under 2 characters
    "Never use `a;rm -rf`.", // not a scan token
    "Use `dayjs` instead of moment.",
    "Use `dayjs` or `moment`.",
    "Write tests with `vitest` and `jest`.",
    "Never use `eval` or `Function`.",
    "",
  ])("%j", (text) => expect(s(text)).toBeNull());
  it("a setting or command unit of a prose class never matches a prose shape", () => {
    expect(s("Never use `eval`.", { unitKind: "command" })).toBeNull();
    expect(s('"noUncheckedIndexedAccess": "error"', { sourceClass: "tsconfig", unitKind: "setting" })).toBeNull();
  });
});
