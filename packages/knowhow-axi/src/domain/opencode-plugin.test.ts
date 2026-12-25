import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { OPENCODE_PLUGIN, OPENCODE_PLUGIN_MARKER } from "./opencode-plugin.js";

describe("opencode plugin template", () => {
  it("starts with the ownership marker and never embeds a key", () => {
    expect(OPENCODE_PLUGIN.startsWith(OPENCODE_PLUGIN_MARKER)).toBe(true);
    expect(OPENCODE_PLUGIN).not.toMatch(/KNOWHOW_API_KEY|Bearer/);
  });

  it("is valid JS", () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), "oc-plugin-")), "p.mjs");
    writeFileSync(f, OPENCODE_PLUGIN);
    expect(spawnSync(process.execPath, ["--check", f]).status).toBe(0);
  });

  it("injects the hook output once per session and fails open", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "oc-plugin-"));
    const bin = path.join(dir, "bin");
    const fake = path.join(bin, "knowhow-axi");
    const { mkdirSync, chmodSync } = await import("node:fs");
    mkdirSync(bin);
    writeFileSync(fake, '#!/bin/sh\ncat >/dev/null\necho "RECALL-BLOCK"\n');
    chmodSync(fake, 0o755);
    const f = path.join(dir, "p.mjs");
    writeFileSync(f, OPENCODE_PLUGIN);
    const prev = process.env.PATH;
    process.env.PATH = `${bin}:${prev}`;
    try {
      const hooks: Record<string, (e: any) => unknown> = {};
      const mod = (await import(f)).default;
      await mod.setup({ location: { directory: dir }, session: { hook: async (n: string, fn: (e: any) => unknown) => void (hooks[n] = fn) } });
      await hooks.prompt!({ sessionID: "s1", prompt: { text: "how does X work" } });
      const ev = { sessionID: "s1", system: [] as unknown[] };
      hooks.context!(ev);
      expect(ev.system).toEqual([{ type: "text", text: "RECALL-BLOCK" }]);
      const other = { sessionID: "s2", system: [] as unknown[] };
      hooks.context!(other);
      expect(other.system).toEqual([]);
      // missing binary: nothing injected, nothing thrown
      process.env.PATH = "/nonexistent";
      await hooks.prompt!({ sessionID: "s3", prompt: { text: "x" } });
      const e3 = { sessionID: "s3", system: [] as unknown[] };
      expect(() => hooks.context!(e3)).not.toThrow();
      expect(e3.system).toEqual([]);
      expect(() => hooks.prompt!({})).not.toThrow();
    } finally {
      process.env.PATH = prev;
    }
  });

  it("caps per-session state: an evicted session recalls again, a recent one does not", async () => {
    const { mkdirSync, chmodSync, readFileSync } = await import("node:fs");
    const dir = mkdtempSync(path.join(tmpdir(), "oc-plugin-"));
    const bin = path.join(dir, "bin");
    const count = path.join(dir, "calls");
    mkdirSync(bin);
    writeFileSync(count, "");
    writeFileSync(path.join(bin, "knowhow-axi"), `#!/bin/sh\ncat >/dev/null\necho x >> ${count}\necho "R"\n`);
    chmodSync(path.join(bin, "knowhow-axi"), 0o755);
    const f = path.join(dir, "p.mjs");
    writeFileSync(f, OPENCODE_PLUGIN);
    const prev = process.env.PATH;
    process.env.PATH = `${bin}:${prev}`;
    try {
      const hooks: Record<string, (e: any) => any> = {};
      await (await import(f)).default.setup({ location: { directory: dir }, session: { hook: async (n: string, fn: (e: any) => unknown) => void (hooks[n] = fn) } });
      const calls = () => readFileSync(count, "utf8").split("\n").filter(Boolean).length;
      const prompt = (id: string) => hooks.prompt!({ sessionID: id, prompt: { text: "q" } });
      for (let i = 0; i < 201; i++) await prompt(`s${i}`);
      expect(calls()).toBe(201);
      await prompt("s200"); // newest is still remembered
      expect(calls()).toBe(201);
      await prompt("s0"); // oldest was evicted: recalls once
      expect(calls()).toBe(202);
      const ev = { sessionID: "s0", system: [] as unknown[] };
      hooks.context!(ev);
      expect(ev.system).toEqual([{ type: "text", text: "R" }]);
    } finally {
      process.env.PATH = prev;
    }
  }, 60_000);
});
