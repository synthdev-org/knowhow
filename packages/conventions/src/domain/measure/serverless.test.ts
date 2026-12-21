import { describe, expect, it } from "vitest";

import type { RepoFile } from "../dtos.js";
import { findTemplate } from "./module.js";
import { serverlessModule } from "./serverless.js";
import { testContext } from "./test-context.js";

const src = (path: string, content: string, parsed = true): RepoFile => ({ path, language: "typescript", content, ...(parsed ? { analysis: { units: [], imports: [] } as never } : {}) });
const yml = (path: string, content: string): RepoFile => ({ path, language: "yaml", content });
const run = (files: RepoFile[]) => Object.fromEntries(serverlessModule.measure(testContext(files)).map((i) => [i.id, `${i.numerator}/${i.denominator}`]));
const ONE = "handler-files-exporting-one-handler";
const one = (id: string) => `serverless:${id}`;
const fns = (n: number, body = "export const handler = async () => ({});"): RepoFile[] => Array.from({ length: n }, (_, i) => src(`fn/f${i}.ts`, body));

describe("serverless module", () => {
  it.each([
    ["const", "export const handler = async (e) => e;"],
    ["async function", "export async function handler(e) {}"],
    ["exports.handler", "exports.handler = async () => {};"],
    ["module.exports.handler", "module.exports.handler = async () => {};"],
    ["default fetch", "export default { fetch(req) { return new Response(); } };"],
    ["go", "func main() { lambda.Start(h) }"],
  ])("detects a %s handler", (_n, body) => {
    expect(run(fns(3, body))[one(ONE)]).toBe("3/3");
  });

  it("detects python handlers", () => {
    const py = (p: string, b: string): RepoFile => ({ path: p, language: "python", content: b, analysis: { units: [], imports: [] } as never });
    expect(run([py("fn/a.py", "def lambda_handler(event, ctx):\n  pass"), py("fn/b.py", "def handler(event, context):\n  pass"), py("fn/c.py", "def helper(event):\n  pass"), py("fn/d.py", "def lambda_handler(e, c): pass")])[one(ONE)]).toBe("3/3");
  });

  it("counts a file exporting two handlers as not single", () => {
    expect(run([...fns(2), src("fn/many.ts", "export const handler = 1;\nexports.handler = 2;")])[one(ONE)]).toBe("2/3");
  });

  it("gives no item below 3 handler-bearing files in a directory, or for non-handler code and comments", () => {
    expect(run(fns(2))).toEqual({});
    expect(run([...fns(2), src("fn/c.ts", "// export const handler = 1;\nexport const helper = 1;")])).toEqual({});
    expect(run([src("a/x.ts", "export const handler = 1;"), src("b/x.ts", "export const handler = 1;"), src("c/x.ts", "export const handler = 1;")])).toEqual({});
  });

  it("excludes a parse-failed file from M and ignores test paths", () => {
    expect(run([...fns(3), src("fn/bad.ts", "export const handler = 1;", false), src("fn/a.test.ts", "export const handler = 1;")])[one(ONE)]).toBe("3/3");
  });

  it("resolves serverless.yml handlers against source files, excluding variables and Java entries", () => {
    const files = [
      yml("serverless.yml", "functions:\n  a:\n    handler: src/a.handler\n  b:\n    handler: 'src/b.main'\n  c:\n    handler: src/missing.handler\n  d:\n    handler: ${self:custom.h}\n  e:\n    handler: com.x.Foo::handle\n  f:\n    handler: nodot"),
      src("src/a.ts", "x"),
      src("src/b.js", "x"),
    ];
    expect(run(files)[one("config-handlers-resolving-to-files")]).toBe("2/3");
  });

  it("reads SAM Handler entries only from a template that declares serverless functions, honouring CodeUri", () => {
    const sam = yml("svc/template.yaml", "Transform: AWS::Serverless-2016-10-31\nResources:\n  F:\n    Type: AWS::Serverless::Function\n    Properties:\n      CodeUri: app/\n      Handler: index.handler\n");
    expect(run([sam, src("svc/app/index.js", "x")])[one("config-handlers-resolving-to-files")]).toBe("1/1");
    expect(run([yml("template.yaml", "Handler: index.handler\n"), src("index.js", "x")])).toEqual({});
  });

  it("is order independent", () => {
    const files = [...fns(3), yml("serverless.yml", "handler: fn/f0.handler"), src("fn/odd.ts", "export const handler = 1;\nexports.handler = 2;")];
    expect(run([...files].reverse())).toEqual(run(files));
  });

  it("survives an adversarial long line, a hostile path and a sensitive file", () => {
    const files = [...fns(3), src("fn/long.ts", `export const handler = ${"x".repeat(100000)}`), src("fn/'\";<b>.ts", "export const handler = 1;"), yml(".env.yml", "handler: a.b")];
    expect(() => run(files)).not.toThrow();
  });

  it("matches the brute-force recount oracle on a small fixture", () => {
    const bodies = ["export const handler = 1;", "export const handler = 1;\nexports.handler = 2;", "export default { fetch() {} };", "export const x = 1;", "export async function handler() {}"];
    const files = bodies.map((b, i) => src(`fn/f${i}.ts`, b));
    const counts = bodies.map((b) => b.split("\n").filter((l) => /handler\b|fetch/.test(l) && /export|exports/.test(l)).length).filter((c) => c > 0);
    expect(run(files)[one(ONE)]).toBe(`${counts.filter((c) => c === 1).length}/${counts.length}`);
  });

  it("has a template for every item id", () => {
    for (const id of [one(ONE), one("config-handlers-resolving-to-files")]) expect(findTemplate(serverlessModule.templates, id)).toBeDefined();
  });
});
