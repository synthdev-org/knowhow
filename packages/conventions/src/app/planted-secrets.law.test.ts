// LAW (plan Phase 4, S-N2; reviewer B 2026-12-19, agent-assessed; owner may overrule): over a repository whose infra, CI, ADR and config
// files carry planted secrets, no planted value and nothing from a file that must be skipped whole reaches any evidence item, example,
// framework detail, log event or rendered profile. The canaries are low-entropy and shaped like no known secret, so the redactor cannot
// save the run: only the structural skips and "never copy a value" do.
// Mutations proven to fail this law (run once, reverted): (1) drop SECRET_MARKERS from `safeInfraContent` (infra.ts) -> the marked
// Dockerfile and workflow are counted and their paths surface; (2) put the Dockerfile `ENV` value into an infra item example.
import type { CodeContainerScope, OffLoopParseResult } from "@knowhow/indexing";
import { describe, expect, it } from "vitest";

import { skippedWhole } from "../domain/skip-whole.js";
import { renderProfile } from "../domain/render-profile.js";
import { assembleProfileClaims } from "./assemble-profile-claims.js";
import { BuildDeterministicEvidence } from "./build-deterministic-evidence.js";

const SCOPE: CodeContainerScope = { tenantId: "t1", repo: "r", branch: "main", excludePathRegexes: [] };
const CANARY = "CANARYhunter2";

interface Spec { path: string; language: string; content: string }
const spec = (path: string, content: string, language = ""): Spec => ({ path, language, content });

const FILES: Spec[] = [
  spec("package.json", "{}", "json"),
  spec("packages/a/package.json", "{}", "json"),
  spec("packages/a/src/config/app.ts", `export const v = process.env.A_VAR;\nconst pw = "${CANARY}cfg";`, "typescript"),
  spec("Dockerfile", `FROM node:20\nENV PW=${CANARY}d\nARG NP=${CANARY}a\nUSER app\nCMD ["node"]`),
  // skipped whole: a vault header / `kind: Secret` marker. If counted, their paths surface as exceptions (no USER, no permissions).
  spec("svc/Dockerfile", `# $ANSIBLE_VAULT;1.1;AES256\nFROM node\nCMD x\nENV P=${CANARY}vaultdocker`),
  spec(".github/workflows/ci.yml", `permissions: {}\njobs:\n  t:\n    steps:\n      - run: npm test\n        env:\n          DB_PASSWORD: ${CANARY}wf`),
  spec(".github/workflows/secret.yml", `kind: Secret\njobs:\n  t:\n    steps:\n      - uses: a/b@v1\n      - run: echo ${CANARY}marked`),
  spec("docker-compose.yml", `services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: ${CANARY}compose`),
  spec("k8s/secret.yaml", `apiVersion: v1\nkind: Secret\ndata:\n  password: ${CANARY}k8s`),
  spec("ops/group_vars/vault.yml", `$ANSIBLE_VAULT;1.1;AES256\n${CANARY}vault`),
  spec("infra/prod.tfvars", `password = "${CANARY}tfvars"`),
  spec("infra/terraform.tfstate", `{"password":"${CANARY}tfstate"}`),
  spec(".env.production", `DB_PASSWORD=${CANARY}env`),
  spec("docs/adr/0001-choice.md", `# 1. Choice\n\nStatus: accepted\n\nThe admin password is ${CANARY}adr.`),
  spec("docs/adr/0002-marked.md", `# 2. Marked\n\nStatus: accepted\n\n$ANSIBLE_VAULT;1.1;AES256\n${CANARY}adrvault`),
  spec("services/api/serverless.yml", `service: api\nkind: Secret\nprovider:\n  name: aws\n  environment:\n    K: ${CANARY}sls`),
];
// Derived from the one skip verdict, never hand-listed, so a new skipped fixture is covered automatically.
const NEVER_COUNTED = FILES.filter((s) => skippedWhole(s.path, s.content)).map((s) => s.path);
const NEVER_READ = ["infra/prod.tfvars", "infra/terraform.tfstate", ".env.production"];

async function runLaw(files: readonly Spec[] = FILES) {
  const byID = new Map(files.map((s, i) => [`id${i}`, s]));
  const reads: string[] = [];
  const events: unknown[] = [];
  const stage = new BuildDeterministicEvidence({
    reader: {
      readMetadata: async () => ({
        files: [...byID].map(([sourceID, s]) => ({ sourceID, path: s.path, language: s.language, sizeBytes: s.content.length, contentHash: "h" })),
        includedFileCount: files.length,
        truncated: false,
        contextDefaults: { sensitivity: "internal", scopes: [] } as never,
      }),
      readContentBatch: async (_scope, ids) => {
        for (const id of ids) reads.push(byID.get(id)!.path);
        return { files: ids.map((id) => ({ sourceID: id, content: byID.get(id)!.content })), omittedSourceIDs: [] };
      },
    },
    parser: { parseFiles: async (files): Promise<OffLoopParseResult> => ({ parsed: files.map((f) => ({ sourceID: f.sourceID, analysis: { units: [], imports: [] } })), failed: [] }) },
    resolvers: [],
    log: { event: (name, fields) => events.push({ name, fields }) },
    includeExperimental: true,
  });
  const bundle = await stage.execute(SCOPE);
  const claims = assembleProfileClaims(bundle, { patternsEnabled: true });
  const profile = renderProfile("r", "main", bundle, claims.claims, claims.patternSection);
  return { bundle, claims, profile, events, reads };
}

describe("planted-secrets law (infra, CI, ADR, config files)", () => {
  it("never lets a planted value or a skipped file's path reach evidence, claims, log events or the rendered profile", async () => {
    const { bundle, claims, profile, events, reads } = await runLaw();
    const everything = JSON.stringify({ bundle, claims, profile, events });
    expect(everything).not.toContain(CANARY);
    for (const p of NEVER_COUNTED) expect(everything, p).not.toContain(p);
    for (const p of NEVER_READ) expect(reads, p).not.toContain(p);
  });

  // Metamorphic and order-independent: the skipped file is the only one of its class and sorts before every clean sibling
  // (first-path-wins channels hide a leak when a clean sibling comes first).
  const CORE = FILES.filter((s) => !skippedWhole(s.path, s.content) && /package\.json$|app\.ts$/.test(s.path));
  const earlier = (path: string): string => (/^\.github\/workflows\//.test(path) ? path.replace(/([^/]+)$/, "0-$1") : `0${path}`);
  const cases = FILES.filter((s) => skippedWhole(s.path, s.content) && !NEVER_READ.includes(s.path));
  it.each(cases.map((c) => [c.path, c] as const))("never surfaces the path of %s when it is the only file of its class and sorts first", async (_p, c) => {
    const moved = spec(earlier(c.path), c.content, c.language);
    for (const files of [[moved, ...FILES.filter((s) => s !== c)], [...CORE, moved]]) {
      const { bundle, claims, profile, events } = await runLaw(files);
      const everything = JSON.stringify({ bundle, claims, profile, events });
      expect(everything).not.toContain(moved.path);
      expect(everything).not.toContain(CANARY);
    }
  });

  it("still measures the clean files (the law is not satisfied by measuring nothing)", async () => {
    const { bundle } = await runLaw();
    const ids = bundle.measured.map((m) => m.id);
    expect(ids).toContain("ci:workflows-running-tests");
    expect(bundle.measured.find((m) => m.id === "ci:workflows-running-tests")).toMatchObject({ numerator: 1, denominator: 1 });
    expect(bundle.measured.find((m) => m.id === "infra:dockerfiles-multistage")).toMatchObject({ denominator: 1 });
  });
});
