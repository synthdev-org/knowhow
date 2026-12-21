import { describe, expect, it } from "vitest";

import type { EvidenceFile, RepoFile } from "../dtos.js";
import { extractFrameworks } from "../extract-frameworks.js";
import { infraModule, safeInfraContent } from "./infra.js";
import { findTemplate } from "./module.js";
import { testContext } from "./test-context.js";

const f = (path: string, content: string, language = ""): RepoFile => ({ path, language, content });
const pkg = (d: string): RepoFile => f(`${d}/package.json`, `{"name":"${d}"}`, "json");
const ts = (path: string): RepoFile => f(path, "export const x = 1;", "typescript");
const run = (files: RepoFile[]) => Object.fromEntries(infraModule.measure(testContext(files)).map((i) => [i.id, `${i.numerator}/${i.denominator}`]));
const full = (files: RepoFile[]) => Object.fromEntries(infraModule.measure(testContext(files)).map((i) => [i.id, i]));
const wf = (body: string, name = "ci.yml"): RepoFile => f(`.github/workflows/${name}`, body, "yaml");
const only = (id: string, files: RepoFile[]) => run(files)[id];

describe("infra module: Dockerfile items", () => {
  it.each([
    ["USER app", "FROM node:20\nUSER app\nCMD [\"x\"]", "1/1"],
    ["USER root", "FROM node:20\nUSER root", "0/1"],
    ["USER 0:0", "FROM node:20\nUSER 0:0", "0/1"],
    ["no USER", "FROM node:20", "0/1"],
    ["numeric non-root", "FROM node:20\nUSER 1000:1000", "1/1"],
    ["last USER wins", "FROM node:20\nUSER app\nUSER root", "0/1"],
    ["USER only in an earlier stage does not count", "FROM node:20 AS b\nUSER app\nFROM alpine:3.19\nCMD x", "0/1"],
    ["last stage inherits USER from an earlier stage", "FROM node:20 AS b\nUSER app\nFROM b\nCMD x", "1/1"],
    ["variable USER is excluded from M", "FROM node:20\nARG UID\nUSER ${UID}", undefined],
    ["commented USER", "FROM node:20\n# USER app", "0/1"],
    ["USER inside a heredoc is not an instruction", "FROM node:20\nRUN <<EOF\nUSER app\nEOF", "0/1"],
  ])("non-root: %s", (_n, docker, expected) => {
    expect(only("infra:dockerfiles-run-as-non-root", [f("Dockerfile", docker)])).toBe(expected);
  });

  it.each([
    ["one stage", "FROM node:20", "0/1"],
    ["two stages", "FROM node:20 AS b\nFROM alpine:3.19", "1/1"],
    ["a file with no FROM is not a Dockerfile build", "RUN x", undefined],
  ])("multistage: %s", (_n, docker, expected) => {
    expect(only("infra:dockerfiles-multistage", [f("Dockerfile", docker)])).toBe(expected);
  });

  it.each([
    ["tag", "FROM node:20", "1/1"],
    ["latest", "FROM node:latest", "0/1"],
    ["no tag", "FROM node", "0/1"],
    ["digest", "FROM node@sha256:" + "a".repeat(64), "1/1"],
    ["registry port is not a tag", "FROM localhost:5000/img", "0/1"],
    ["registry port with tag", "FROM localhost:5000/img:1.2", "1/1"],
    ["platform flag", "FROM --platform=linux/amd64 node:20", "1/1"],
    ["scratch is excluded", "FROM scratch", undefined],
    ["stage alias reference is excluded", "FROM node:20 AS b\nFROM b", "1/1"],
    ["arg image is excluded", "ARG V\nFROM node:${V}", undefined],
    ["mixed", "FROM node:20 AS b\nFROM alpine", "1/2"],
  ])("base images pinned: %s", (_n, docker, expected) => {
    expect(only("infra:dockerfile-base-images-pinned", [f("Dockerfile", docker)])).toBe(expected);
  });

  it("lists the offending Dockerfiles as examples without any image or user value", () => {
    const m = full([f("a/Dockerfile", "FROM node:latest\nUSER root"), f("b/Dockerfile.dev", "FROM node:20\nUSER app")]);
    expect(m["infra:dockerfile-base-images-pinned"]!.examples).toEqual(["a/Dockerfile"]);
    expect(m["infra:dockerfiles-run-as-non-root"]).toMatchObject({ numerator: 1, denominator: 2, examples: ["a/Dockerfile"] });
  });

  it("recognises Dockerfile.dev, name.Dockerfile and ignores Dockerfiles under test paths", () => {
    const m = run([f("Dockerfile.dev", "FROM a:1"), f("api.Dockerfile", "FROM a:1"), f("test/fixtures/Dockerfile", "FROM a:latest")]);
    expect(m["infra:dockerfile-base-images-pinned"]).toBe("2/2");
  });
});

describe("infra module: deployable dirs", () => {
  it("counts packages with a process-starting Dockerfile or a serverless/wrangler config, once per directory", () => {
    const files = [
      pkg("a"), pkg("b"), pkg("c"), pkg("d"),
      ts("a/src/x.ts"), ts("b/src/x.ts"), ts("c/src/x.ts"), ts("d/src/x.ts"),
      f("a/Dockerfile", "FROM n:1\nCMD x"), f("a/Dockerfile.dev", "FROM n:1\nENTRYPOINT x"),
      f("b/Dockerfile", "FROM n:1\nRUN x"), // builds but starts nothing
      f("c/wrangler.jsonc", "{}"),
    ];
    const m = full(files)["infra:deployable-dirs"]!;
    expect([m.numerator, m.denominator]).toEqual([2, 4]);
    expect(m.examples).toEqual(["a", "c"]);
  });

  it.each([
    ["root owns no source: neither root nor its Dockerfile counts", [] as RepoFile[], "0/2"],
    ["root owns source, no Dockerfile: root is in M", [ts("scripts/x.ts")], "0/3"],
    ["root owns source and a starting Dockerfile", [ts("scripts/x.ts"), f("Dockerfile", "FROM n:1\nCMD x")], "1/3"],
    ["a Dockerfile at a source-less root adds nothing", [f("Dockerfile", "FROM n:1\nCMD x")], "0/2"],
    ["a test file at the root is not source", [ts("test/x.test.ts")], "0/2"],
  ])("the repository root joins M when it owns non-test source, whatever Dockerfiles exist: %s", (_n, extra, expected) => {
    const base = [pkg("a"), pkg("b"), ts("a/src/x.ts"), ts("b/src/x.ts"), f("pnpm-workspace.yaml", "packages:\n  - a\n  - b")];
    expect(only("infra:deployable-dirs", [...base, ...extra])).toBe(expected);
  });

  // reviewer A 2026-12-19: a SOURCE module named serverless.ts is not a serverless configuration (it flagged this repo's own measure module).
  it.each([
    ["a source module named serverless.ts deep in src", "a/src/domain/serverless.ts", "0/2"],
    ["a source module named serverless.js deep in src", "a/src/serverless.js", "0/2"],
    ["serverless.ts at the package root is a config", "a/serverless.ts", "1/2"],
    ["serverless.yml anywhere in the package is a config", "a/infra/serverless.yml", "1/2"],
  ])("serverless config: %s (agent-assessed 2026-12-19; owner may overrule)", (_n, path, expected) => {
    const files = [pkg("a"), pkg("b"), ts("a/src/x.ts"), ts("b/src/x.ts"), f(path, "x", "typescript")];
    expect(only("infra:deployable-dirs", files)).toBe(expected);
  });

  it("a Dockerfile under a source-less directory adds nothing to M", () => {
    expect(only("infra:deployable-dirs", [pkg("a"), pkg("b"), ts("a/src/x.ts"), ts("b/src/x.ts"), pkg("ops"), f("ops/Dockerfile", "FROM n:1\nCMD x")])).toBe("0/2");
  });
});

const GOOD = `name: ci
on: push
permissions:
  contents: read
jobs:
  t:
    steps:
      - uses: actions/checkout@${"a".repeat(40)}
      - uses: ./local
      - uses: docker://alpine:3
      - run: pnpm test
      - run: |
          pnpm lint
          echo hi
`;
describe("infra module: CI items", () => {
  it("measures tests, lint, permissions and pinned action references on GitHub workflows", () => {
    const m = run([wf(GOOD), wf("on: push\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n      - run: echo latest\n", "x.yml")]);
    expect(m["ci:workflows-running-tests"]).toBe("1/2");
    expect(m["ci:workflows-running-lint-or-typecheck"]).toBe("1/2");
    expect(m["ci:workflows-declaring-permissions"]).toBe("1/2");
    expect(m["ci:action-references-pinned-to-sha"]).toBe("1/2");
  });

  it.each([
    ["pnpm test", true], ["npm run test:unit", true], ["go test ./...", true], ["vitest run", true], ["pytest -q", true], ["mvn test", true],
    ["echo latest", false], ["docker pull app:latest", false], ["make test-fixtures", false], ["cd test", false], ["npx --yes some-contest", false],
  ])("test command word-boundary: %s", (cmd, expected) => {
    expect(only("ci:workflows-running-tests", [wf(`jobs:\n  a:\n    steps:\n      - run: ${cmd}\n`)])).toBe(expected ? "1/1" : "0/1");
  });

  it.each([
    ["pnpm lint", true], ["npx eslint .", true], ["tsc --noEmit", true], ["pnpm typecheck", true], ["golangci-lint run", true], ["ruff check", true],
    ["echo splinter", false], ["pnpm build", false],
  ])("lint command: %s", (cmd, expected) => {
    expect(only("ci:workflows-running-lint-or-typecheck", [wf(`jobs:\n  a:\n    steps:\n      - run: ${cmd}\n`)])).toBe(expected ? "1/1" : "0/1");
  });

  it("only reads command text from run: values, never from names or env", () => {
    expect(only("ci:workflows-running-tests", [wf("jobs:\n  a:\n    name: test\n    steps:\n      - name: test\n        run: echo hi\n")])).toBe("0/1");
  });

  it("reads GitLab script lists and Jenkins sh steps", () => {
    const gl = f(".gitlab-ci.yml", "test:\n  script:\n    - npm test\n    - npm run lint\n");
    expect(run([gl])).toMatchObject({ "ci:workflows-running-tests": "1/1", "ci:workflows-running-lint-or-typecheck": "1/1" });
    const jk = f("Jenkinsfile", "pipeline { stages { stage('t') { steps {\n sh 'npm test'\n sh '''\n  tsc\n '''\n} } } }");
    expect(run([jk])).toMatchObject({ "ci:workflows-running-tests": "1/1", "ci:workflows-running-lint-or-typecheck": "1/1" });
    expect(run([gl])["ci:workflows-declaring-permissions"]).toBeUndefined(); // GitHub-only items give no GitLab item
  });

  it("matches a brute-force recount of uses: references", () => {
    const body = ["a/b@v1", "a/c@" + "f".repeat(40), "./x", "docker://y", "d/e@main", "g/h@" + "0".repeat(39)].map((r) => `      - uses: ${r}`).join("\n");
    const considered = body.split("\n").map((l) => l.split("uses: ")[1]!).filter((r) => !r.startsWith("./") && !r.startsWith("docker://"));
    const pinnedN = considered.filter((r) => /@[0-9a-f]{40}$/.test(r)).length;
    expect(only("ci:action-references-pinned-to-sha", [wf(`jobs:\n  a:\n    steps:\n${body}\n`)])).toBe(`${pinnedN}/${considered.length}`);
  });
});

describe("infra module: robustness and secrets", () => {
  it("skips a Dockerfile or workflow whole when it holds a secret marker or planted secret, never copying it", () => {
    const planted = "FROM node:20\nENV TOKEN=ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    expect(safeInfraContent("Dockerfile", planted)).toBeUndefined();
    expect(safeInfraContent("x.yml", "kind: Secret\n")).toBeUndefined();
    expect(safeInfraContent("x.yml", "$ANSIBLE_VAULT;1.1;AES256\n")).toBeUndefined();
    expect(safeInfraContent("x.tfvars", "a=1")).toBeUndefined();
    expect(run([f("Dockerfile", planted)])).toEqual({});
    expect(JSON.stringify(full([f("a/Dockerfile", planted), f("Dockerfile", "FROM n:1")]))).not.toContain("ghp_");
  });

  // P1: a value that is a pure reference is not a secret; only a literal may make a file unsafe (agent-assessed 2026-12-19).
  it.each([
    ["$VAR reference", "ENV UPSTASH_REDIS_REST_TOKEN=$UPSTASH_REDIS_REST_TOKEN", true],
    ["${VAR} reference", "ENV API_TOKEN=${API_TOKEN}", true],
    ["quoted reference", 'ENV API_TOKEN="$API_TOKEN"', true],
    ["command reference", "RUN SITE_TOKEN=$(cat /run/secrets/x) build", true],
    ["literal value", "ENV X_TOKEN=abc123def456", false],
    ["literal after a reference prefix", "ENV X_TOKEN=$A-abc123def456", false],
    ["a literal beside a reference", "ENV A_TOKEN=$A\nENV B_TOKEN=abc123def456", false],
  ])("a Dockerfile with a %s: read=%s", (_n, line, read) => {
    const docker = `FROM node:20\n${line}\nCMD ["x"]`;
    expect(safeInfraContent("Dockerfile", docker) !== undefined).toBe(read);
    expect(only("infra:dockerfile-base-images-pinned", [f("Dockerfile", docker)])).toBe(read ? "1/1" : undefined);
  });

  it("skips a file over MAX_INFRA_FILE_CHARS", () => {
    expect(run([f("Dockerfile", "FROM n:1\n" + "# x\n".repeat(60_000))])).toEqual({});
  });

  it("survives an adversarial long line and hostile names without throwing or copying them", () => {
    const evil = "FROM " + "a".repeat(100_000) + "\nUSER " + "b".repeat(100_000);
    expect(() => run([f("Dockerfile", evil), wf("run: " + "x".repeat(50_000))])).not.toThrow();
    const m = full([f("a/Dockerfile.x;rm -rf", "FROM node:latest")]);
    expect(m["infra:dockerfile-base-images-pinned"]!.examples).toEqual(["a/Dockerfile.x;rm -rf"]);
  });

  it("is order-independent", () => {
    const files = [f("Dockerfile", "FROM a:1\nUSER x\nCMD y"), wf(GOOD), pkg("a"), ts("a/src/x.ts"), f("a/Dockerfile", "FROM b\nCMD z")];
    expect(infraModule.measure(testContext([...files].reverse()))).toEqual(infraModule.measure(testContext(files)));
  });

  it("ignores a file whose content was not read", () => {
    expect(run([{ path: "Dockerfile", language: "" }])).toEqual({});
  });
});

describe("infra module: probes and templates", () => {
  const probe = (files: { path: string; content?: string }[]) => {
    const ev: EvidenceFile[] = files.map((x) => ({ path: x.path, language: "", ...(x.content === undefined ? {} : { content: x.content }) }) as EvidenceFile);
    return extractFrameworks(ev, infraModule.frameworkProbes).frameworks.filter((x) => ["iac", "orchestrator", "serverless"].includes(x.kind)).map((x) => `${x.kind}:${x.name}@${x.proofPath}`);
  };

  it.each([
    [[{ path: "infra/main.tf" }], ["iac:terraform@infra/main.tf"]],
    [[{ path: "Chart.yaml" }], ["orchestrator:helm@Chart.yaml"]],
    [[{ path: "docker-compose.prod.yml" }], ["orchestrator:docker-compose@docker-compose.prod.yml"]],
    [[{ path: "k8s/d.yaml", content: "apiVersion: apps/v1\nkind: Deployment\n" }], ["orchestrator:kubernetes@k8s/d.yaml"]],
    [[{ path: "k8s/s.yaml", content: "apiVersion: v1\nkind: Secret\n" }], []],
    [[{ path: "t.yml", content: "Resources:\n  X:\n    Type: AWS::S3::Bucket\n" }], ["iac:cloudformation@t.yml"]],
    [[{ path: "t.yml", content: "Transform: AWS::Serverless-2016-10-31\n" }], ["iac:cloudformation@t.yml", "serverless:aws-sam@t.yml"]],
    [[{ path: "serverless.yml" }, { path: "wrangler.toml" }], ["serverless:cloudflare-workers@wrangler.toml", "serverless:serverless-framework@serverless.yml"]],
    [[{ path: "ops/roles/web/tasks/main.yml" }], ["iac:ansible@ops/roles/web/tasks/main.yml"]],
    [[{ path: "playbook.yml", content: "- hosts: all\n" }], ["iac:ansible@playbook.yml"]],
    [[{ path: "playbook.yml", content: "notes: x\n" }], []],
    [[{ path: ".github/workflows/ci.yml", content: "apiVersion: x\nkind: y\n" }], []],
  ])("presence probes %#", (files, expected) => {
    expect(probe(files).sort()).toEqual([...expected].sort());
  });

  it.each([
    ["infra:deployable-dirs", false],
    ["infra:dockerfiles-run-as-non-root", true],
    ["infra:dockerfiles-multistage", true],
    ["infra:dockerfile-base-images-pinned", true],
    ["ci:workflows-running-tests", true],
  ])("template %s nonDiscoverable=%s (a path and a CMD check are names; the rest read content)", (id, want) => {
    expect(findTemplate(infraModule.templates, id)!.template.nonDiscoverable).toBe(want);
  });

  it("every emitted item id has a template", () => {
    const ids = ["infra:deployable-dirs", "infra:dockerfiles-run-as-non-root", "infra:dockerfiles-multistage", "infra:dockerfile-base-images-pinned", "ci:workflows-running-tests", "ci:workflows-running-lint-or-typecheck", "ci:workflows-declaring-permissions", "ci:action-references-pinned-to-sha"];
    for (const id of ids) expect(findTemplate(infraModule.templates, id), id).toBeDefined();
    expect(infraModule).toMatchObject({ id: "infra", status: "experimental", maxItems: ids.length });
  });
});
