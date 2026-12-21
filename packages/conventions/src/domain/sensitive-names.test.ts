import { describe, expect, it } from "vitest";

import { isSensitivePath } from "./sensitive-names.js";

describe("isSensitivePath", () => {
  it.each([
    ".env",
    ".env.local",
    "apps/api/.env.production",
    "deploy/.ENV",
    "keys/server.pem",
    "keys/SERVER.PEM",
    "home/.ssh/id_rsa",
    "home/.ssh/ID_RSA.pub",
    "id_ed25519",
    "config/credentials.json",
    "a\\b\\Credentials.JSON",
    "infra/prod.tfvars",
    "infra/PROD.auto.tfvars",
    "infra/terraform.tfstate",
    "infra/terraform.tfstate.backup",
    "ansible/group_vars/all.vault",
    "deploy/secrets.yml",
    "deploy/secrets.yaml",
    "charts/app/values-secret.yaml",
    "home/dev.kubeconfig",
  ])("flags %s", (path) => {
    expect(isSensitivePath(path)).toBe(true);
  });

  it.each(["src/environment.ts", "docs/env.md", "infra/main.tf", "infra/variables.tf", "src/secrets.ts", "docs/secrets-policy.md", "charts/app/values.yaml", "src/pem-utils.ts", "src/credentials.ts", "id_rsa_notes/readme.md", "package.json"])(
    "does not flag %s",
    (path) => {
      expect(isSensitivePath(path)).toBe(false);
    },
  );
});
