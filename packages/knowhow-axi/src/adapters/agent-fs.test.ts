import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BACKUP_SUFFIX, createAgentFs } from "./agent-fs.js";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(path.join(tmpdir(), "axi-fs-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("createAgentFs", () => {
  it("creates parent dirs, backs up an existing file once, and replaces it atomically", () => {
    const fs = createAgentFs();
    const file = path.join(dir, "a", "b.json");
    fs.write(file, "one");
    expect(existsSync(file + BACKUP_SUFFIX)).toBe(false);
    fs.write(file, "two");
    fs.write(file, "three");
    expect(readFileSync(file, "utf8")).toBe("three");
    expect(readFileSync(file + BACKUP_SUFFIX, "utf8")).toBe("one");
    expect(existsSync(`${file}.knowhow-tmp-${process.pid}`)).toBe(false);
  });

  it("reads undefined for a missing file; remove keeps a backup; rmdirIfEmpty respects contents", () => {
    const fs = createAgentFs();
    const sub = path.join(dir, "s");
    mkdirSync(sub);
    const file = path.join(sub, "SKILL.md");
    expect(fs.read(file)).toBeUndefined();
    writeFileSync(file, "x");
    fs.remove(file);
    expect(existsSync(file)).toBe(false);
    fs.rmdirIfEmpty(sub);
    expect(existsSync(sub)).toBe(true);
    rmSync(file + BACKUP_SUFFIX);
    fs.rmdirIfEmpty(sub);
    expect(existsSync(sub)).toBe(false);
  });

  it("writes through a symlink and keeps the file mode", () => {
    const real = path.join(dir, "dot.json");
    const link = path.join(dir, "settings.json");
    writeFileSync(real, '{"a":1}', { mode: 0o644 });
    symlinkSync(real, link);
    createAgentFs().write(link, '{"a":2}');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, "utf8")).toBe('{"a":2}');
    expect(readFileSync(real + BACKUP_SUFFIX, "utf8")).toBe('{"a":1}');
    expect(statSync(real).mode & 0o777).toBe(0o644);
  });
});
