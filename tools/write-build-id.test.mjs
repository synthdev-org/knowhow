import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { computeBuildId, writeBuildId, BUILD_ID_FILENAME } from "./write-build-id.mjs";

let dir;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "build-id-"));
  writeFileSync(path.join(dir, "main.js"), "console.log(1)");
  mkdirSync(path.join(dir, "sub"));
  writeFileSync(path.join(dir, "sub", "worker.js"), "w");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("computeBuildId", () => {
  it("is stable for identical contents", () => {
    expect(computeBuildId(dir)).toBe(computeBuildId(dir));
  });

  it("changes when one file's bytes change", () => {
    const before = computeBuildId(dir);
    writeFileSync(path.join(dir, "main.js"), "console.log(2)");
    expect(computeBuildId(dir)).not.toBe(before);
  });

  it("changes when a file is added", () => {
    const before = computeBuildId(dir);
    writeFileSync(path.join(dir, "extra.js"), "x");
    expect(computeBuildId(dir)).not.toBe(before);
  });

  it("changes when a file is renamed with identical bytes", () => {
    const before = computeBuildId(dir);
    writeFileSync(path.join(dir, "sub", "worker2.js"), "w");
    rmSync(path.join(dir, "sub", "worker.js"));
    expect(computeBuildId(dir)).not.toBe(before);
  });

  it("excludes the build-id file itself, so writing it does not change the id", () => {
    const id = writeBuildId(dir);
    expect(readFileSync(path.join(dir, BUILD_ID_FILENAME), "utf8")).toBe(id);
    expect(computeBuildId(dir)).toBe(id);
  });
});
