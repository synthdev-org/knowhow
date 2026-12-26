import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createHookState, defaultStateDir, MAX_AGE_MS } from "./hook-state.js";

describe("hook state (temp dir)", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(path.join(tmpdir(), "axi-state-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("defaults to empty and round-trips per session without storing the session id", () => {
    const s = createHookState(dir);
    expect(s.load("a")).toEqual({ prompts: 0, recalled: false, nudged: false });
    s.save("a", { prompts: 2, recalled: true, nudged: false });
    expect(s.load("a")).toEqual({ prompts: 2, recalled: true, nudged: false });
    expect(s.load("b").recalled).toBe(false);
    const files = readdirSync(dir);
    expect(files.join("")).not.toContain("a.json");
    expect(readFileSync(path.join(dir, files[0] as string), "utf8")).toBe('{"prompts":2,"recalled":true,"nudged":false}');
  });

  it("round-trips the optional start timestamp", () => {
    const s = createHookState(dir);
    s.save("k", { prompts: 0, recalled: false, nudged: false, at: 1234 });
    expect(s.load("k").at).toBe(1234);
  });

  it("prunes stale files on save and tolerates corrupt ones", () => {
    const stale = path.join(dir, "old.json");
    writeFileSync(stale, "x");
    const old = new Date(Date.now() - MAX_AGE_MS - 60_000);
    utimesSync(stale, old, old);
    const s = createHookState(dir);
    s.save("a", { prompts: 1, recalled: false, nudged: false });
    expect(readdirSync(dir)).not.toContain("old.json");
    writeFileSync(path.join(dir, readdirSync(dir)[0] as string), "{{");
    expect(s.load("a")).toEqual({ prompts: 0, recalled: false, nudged: false });
  });

  it("keeps pruning when one file vanishes mid-loop (a dangling symlink makes stat throw)", () => {
    const old = new Date(Date.now() - MAX_AGE_MS - 60_000);
    // readdir order is unspecified: many of each so some stale file almost surely follows a dangling one.
    for (let i = 0; i < 20; i++) {
      symlinkSync(path.join(dir, "gone"), path.join(dir, `dangling-${i}.json`));
      const stale = path.join(dir, `stale-${i}.json`);
      writeFileSync(stale, "x");
      utimesSync(stale, old, old);
    }
    createHookState(dir).save("a", { prompts: 1, recalled: false, nudged: false });
    expect(readdirSync(dir).filter((f) => f.startsWith("stale-"))).toEqual([]);
  });

  it("never throws when the directory cannot be created", () => {
    expect(createHookState(path.join(dir, "f", "\0bad")).save("a", { prompts: 1, recalled: false, nudged: false })).toBe(false);
  });

  it("uses a per-user dir", () => {
    expect(defaultStateDir({ XDG_RUNTIME_DIR: "/run/user/1" }, 1)).toBe("/run/user/1/knowhow-axi-hooks");
    expect(defaultStateDir({}, 1234)).toMatch(/knowhow-axi-hooks-1234$/);
  });
});
