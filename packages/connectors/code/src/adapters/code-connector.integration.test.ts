// The ONE integration contract test for this connector (rule-testing.md:
// "few, one per adapter"; plan-phase-3.md: "Per connector, one integration
// contract test against its real source API"). `code/` is the ONE
// deliberate exception to the recorded+gated-live split every other
// connector uses (plan-phase-3.md: "a real local git repo is cheap to set
// up in a test, so its contract test ALWAYS runs real ... no recorded/live
// split needed for this one") — this test builds a real, throwaway local
// git repository via the actual `git` binary (not a mocked git CLI) and
// drives a real `CodeConnector` (default, un-injected `GitExec`) against
// it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { SyncEvent } from "@knowhow/connectors-runtime";

import { CodeConnector, type CodeContainerConfig, type CodeInstanceConfig } from "./code-connector.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

describe("CodeConnector — real local git repository contract test", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = mkdtempSync(join(tmpdir(), "knowhow-code-connector-"));
    git(repoDir, "init");
    // Set the initial branch explicitly via `symbolic-ref` rather than
    // relying on `git init --initial-branch=main` or a config-dependent
    // default — portable across git versions predating that flag.
    git(repoDir, "symbolic-ref", "HEAD", "refs/heads/main");
    git(repoDir, "config", "user.email", "test@example.com");
    git(repoDir, "config", "user.name", "Test User");

    writeFileSync(join(repoDir, "README.md"), "# Hello\n");
    mkdirSync(join(repoDir, "src"));
    writeFileSync(join(repoDir, "src", "index.ts"), "export const x = 1;\n");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "initial commit");
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  function instanceConfig(containerOverrides: Partial<CodeContainerConfig> = {}): CodeInstanceConfig {
    return {
      connectorInstance: "acme-code",
      tenantId: "acme",
      containers: [{ key: "backend", repo: "backend", repoPath: repoDir, branch: "main", ...containerOverrides }],
    };
  }

  it("enumerates every tracked file at branch head via fetchAll", async () => {
    const connector = new CodeConnector([instanceConfig()]);

    const response = await connector.fetchAll({ tenantId: "acme", containerKey: "backend", cursor: null, limit: 25 });

    expect(response.hasMore).toBe(false);
    const upserts = response.events.filter(
      (event: SyncEvent): event is Extract<SyncEvent, { type: "upsert" }> => event.type === "upsert",
    );
    expect(
      upserts.map((event: Extract<SyncEvent, { type: "upsert" }>) => event.document.sourceId).sort(),
    ).toEqual(["backend:main:README.md", "backend:main:src/index.ts"]);

    const indexFile = upserts.find(
      (event: Extract<SyncEvent, { type: "upsert" }>) => event.document.sourceId === "backend:main:src/index.ts",
    );
    expect(indexFile?.document).toMatchObject({
      content: "export const x = 1;\n",
      format: "code",
      metadata: expect.objectContaining({ language: "typescript" }),
    });
  });

  it("captures a commit as the cursor and reports a later added file plus a deletion via fetchChanges", async () => {
    const connector = new CodeConnector([instanceConfig()]);

    const firstSync = await connector.fetchAll({ tenantId: "acme", containerKey: "backend", cursor: null, limit: 25 });
    expect(firstSync.hasMore).toBe(false);
    const cursorAfterFirstSync = firstSync.cursor;

    writeFileSync(join(repoDir, "src", "new-feature.ts"), "export const y = 2;\n");
    git(repoDir, "rm", "README.md");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-m", "add feature, remove readme");

    const changes = await connector.fetchChanges({
      tenantId: "acme",
      containerKey: "backend",
      cursor: cursorAfterFirstSync,
      limit: 25,
    });

    expect(changes.hasMore).toBe(false);
    expect(changes.events).toEqual(
      expect.arrayContaining([
        { type: "delete", sourceId: "backend:main:README.md" },
        {
          type: "upsert",
          document: expect.objectContaining({
            sourceId: "backend:main:src/new-feature.ts",
            content: "export const y = 2;\n",
          }),
        },
      ]),
    );
    expect(changes.events).toHaveLength(2);
  });

  it("never emits credentials, default-excluded or binary files from a real repo, even with defaultExcludes: false for the non-secret ones", async () => {
    writeFileSync(join(repoDir, ".env"), "TOKEN=abc\n");
    writeFileSync(join(repoDir, ".env.example"), "TOKEN=\n");
    mkdirSync(join(repoDir, "node_modules"));
    writeFileSync(join(repoDir, "node_modules", "dep.js"), "x\n");
    writeFileSync(join(repoDir, "blob.bin"), Buffer.from([0x61, 0x00, 0x62]));
    git(repoDir, "add", "-f", ".");
    git(repoDir, "commit", "-m", "add excluded files");

    const sourceIds = async (containerOverrides: Partial<CodeContainerConfig>): Promise<string[]> => {
      const response = await new CodeConnector([instanceConfig(containerOverrides)]).fetchAll({
        tenantId: "acme",
        containerKey: "backend",
        cursor: null,
        limit: 25,
      });
      return response.events.flatMap((e) => (e.type === "upsert" ? [e.document.sourceId] : [])).sort();
    };

    expect(await sourceIds({})).toEqual(["backend:main:.env.example", "backend:main:README.md", "backend:main:src/index.ts"]);
    expect(await sourceIds({ defaultExcludes: false })).toEqual([
      "backend:main:.env.example",
      "backend:main:README.md",
      "backend:main:node_modules/dep.js",
      "backend:main:src/index.ts",
    ]);
  });

  it("surfaces an unknown branch as a ConnectorError of kind 'permanent'", async () => {
    const connector = new CodeConnector([instanceConfig({ branch: "does-not-exist" })]);

    await expect(
      connector.fetchAll({ tenantId: "acme", containerKey: "backend", cursor: null, limit: 25 }),
    ).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
  });

  it("surfaces a non-existent repository path as a ConnectorError of kind 'permanent'", async () => {
    const connector = new CodeConnector([instanceConfig({ repoPath: join(repoDir, "does-not-exist") })]);

    await expect(
      connector.fetchAll({ tenantId: "acme", containerKey: "backend", cursor: null, limit: 25 }),
    ).rejects.toMatchObject({ name: "ConnectorError", kind: "permanent" });
  });
});
