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
