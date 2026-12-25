import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SETUP_SNIPPET } from "../domain/setup-snippet.js";
import { execute } from "./setup-command.js";

describe("setup-command execute", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), "knowhow-axi-setup-command-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("with no --write, prints the snippet to stdout at exit 0 and touches no file", async () => {
    const result = await execute({});

    expect(result).toEqual({ exitCode: 0, stdout: SETUP_SNIPPET });
  });

  it("with --write against a fresh (nonexistent) file, creates it containing the snippet", async () => {
    const target = path.join(tmpDir, "CLAUDE.md");

    const result = await execute({ write: target });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(target);
    expect(readFileSync(target, "utf8")).toBe(`${SETUP_SNIPPET}\n`);
  });

  it("with --write against a file that already contains the snippet, is a no-op (no duplicate)", async () => {
    const target = path.join(tmpDir, "CLAUDE.md");
    writeFileSync(target, `${SETUP_SNIPPET}\n`);

    const result = await execute({ write: target });

    expect(result.exitCode).toBe(0);
    const content = readFileSync(target, "utf8");
    expect(content).toBe(`${SETUP_SNIPPET}\n`);
    expect(content.split(SETUP_SNIPPET).length - 1).toBe(1);
  });

  it("running --write twice in a row does not duplicate the snippet", async () => {
    const target = path.join(tmpDir, "CLAUDE.md");

    await execute({ write: target });
    await execute({ write: target });

    const content = readFileSync(target, "utf8");
    expect(content.split(SETUP_SNIPPET).length - 1).toBe(1);
  });

  it("with --write against a file with unrelated existing content, appends the snippet without disturbing it", async () => {
    const target = path.join(tmpDir, "CLAUDE.md");
    const existing = "# My Project\n\nSome existing instructions.\n";
    writeFileSync(target, existing);

    const result = await execute({ write: target });

    expect(result.exitCode).toBe(0);
    const content = readFileSync(target, "utf8");
    expect(content.startsWith(existing)).toBe(true);
    expect(content).toContain(SETUP_SNIPPET);
    expect(content).toBe(`${existing}\n${SETUP_SNIPPET}\n`);
  });

  it("with --write against a file whose unrelated content does not end with a newline, still separates cleanly", async () => {
    const target = path.join(tmpDir, "CLAUDE.md");
    const existing = "# My Project (no trailing newline)";
    writeFileSync(target, existing);

    await execute({ write: target });

    const content = readFileSync(target, "utf8");
    expect(content).toBe(`${existing}\n\n${SETUP_SNIPPET}\n`);
  });
});

describe("setup-command managed targets", () => {
  it("writes a Cursor rule with alwaysApply frontmatter, idempotently, and AGENTS.md without touching other content", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "knowhow-axi-setup-managed-"));
    try {
      const rule = path.join(dir, ".cursor", "rules", "knowhow.mdc");
      await execute({ write: rule });
      const first = readFileSync(rule, "utf8");
      expect(first.startsWith("---\n")).toBe(true);
      expect(first).toContain("alwaysApply: true");
      expect(first).toContain("knowhow-axi search");
      expect((await execute({ write: rule })).stdout).toContain("nothing to do");
      expect(readFileSync(rule, "utf8")).toBe(first);

      const agents = path.join(dir, "AGENTS.md");
      writeFileSync(agents, "# mine\nkeep me\n");
      await execute({ write: agents });
      await execute({ write: agents });
      const text = readFileSync(agents, "utf8");
      expect(text.startsWith("# mine\nkeep me\n")).toBe(true);
      expect(text.match(/knowhow-axi:begin/g)).toHaveLength(1);
      expect(readFileSync(`${agents}.knowhow-backup`, "utf8")).toBe("# mine\nkeep me\n");

      writeFileSync(agents, "x\n<!-- knowhow-axi:end -->\n");
      expect((await execute({ write: agents })).exitCode).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
