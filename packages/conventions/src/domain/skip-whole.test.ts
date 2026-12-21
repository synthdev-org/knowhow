import { describe, expect, it } from "vitest";

import { MAX_INFRA_FILE_CHARS } from "./caps.js";
import { skippedWhole, unverifiableUnread } from "./skip-whole.js";

describe("skippedWhole", () => {
  it.each([
    ["sensitive name, no content", ".env.production", undefined, true],
    ["marker in a yaml", "k8s/s.yaml", "kind: Secret\n", true],
    ["vault marker in markdown", "docs/adr/1.md", "$ANSIBLE_VAULT;1.1", true],
    ["marker text inside source code is a detector, not a secret", "src/detector.ts", "const re = /\\$ANSIBLE_VAULT/; // $ANSIBLE_VAULT", false],
    ["oversize infra file", "ci/a.yml", "x".repeat(MAX_INFRA_FILE_CHARS + 1), true],
    ["redactor flag on a Dockerfile", "svc/Dockerfile", "ENV P=1\nRUN x --access_token=s3cr3tvalue", true],
    ["redactor flag on package.json stays (no workspace erasure)", "package.json", '{"a":"--access_token=s3cr3tvalue"}', false],
    ["reference-valued assignment is not a secret (same step as the infra reader)", "svc/Dockerfile", "ENV API_TOKEN=$API_TOKEN\nCMD x", false],
    ["a literal beside a reference still skips", "svc/Dockerfile", "ENV A_TOKEN=$A\nENV B_TOKEN=abc123def456", true],
    ["clean workflow", ".github/workflows/ci.yml", "jobs: {}", false],
    ["lock yaml is not infra-class", "pnpm-lock.yaml", "x".repeat(MAX_INFRA_FILE_CHARS + 1), false],
    ["unread content, clean name", "svc/Dockerfile", undefined, false],
  ])("%s", (_n, path, content, expected) => {
    expect(skippedWhole(path, content)).toBe(expected);
  });
});

describe("unverifiableUnread", () => {
  it.each([
    ["compose", "d/docker-compose.yml", true],
    ["Dockerfile", "svc/Dockerfile", true],
    ["Jenkinsfile", "Jenkinsfile", true],
    ["lock yaml", "pnpm-lock.yaml", false],
    ["package.json", "package.json", false],
    ["source", "src/a.ts", false],
  ])("%s", (_n, path, expected) => expect(unverifiableUnread(path)).toBe(expected));
});
