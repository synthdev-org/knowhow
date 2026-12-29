// Real filesystem (temp dir): permissions, atomic write, tamper refusal, concurrent writers.
import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { emptyQueue, MAX_FILE_BYTES } from "../domain/proposal.js";
import { createProposalStore, defaultQueueDir, ProposalStoreError } from "./proposal-store.js";

let root: string;
let dir: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "axi-prop-"));
  dir = path.join(root, "state");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const add = (title: string) =>
  createProposalStore(dir).update((q) => ({ queue: { ...q, items: [...q.items, { id: title.padStart(8, "0"), title, body: "b", createdAt: 1 }] }, result: undefined }));
const mode = (p: string): number => lstatSync(p).mode & 0o777;

describe("proposal store (real fs)", () => {
  it("creates the dir 0700 and the file 0600, and leaves no tmp or lock behind", async () => {
    await add("a");
    expect(mode(dir)).toBe(0o700);
    expect(mode(path.join(dir, "proposals.json"))).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["proposals.json"]);
  });

  it("tightens a pre-existing loose directory", async () => {
    await add("a");
    chmodSync(dir, 0o755);
    await add("b");
    expect(mode(dir)).toBe(0o700);
  });

  it("refuses to read a group/world-readable queue file", async () => {
    await add("a");
    chmodSync(path.join(dir, "proposals.json"), 0o644);
    await expect(add("b")).rejects.toMatchObject({ code: "permissions" });
  });

  it("refuses a symlinked queue file", async () => {
    await add("a");
    const target = path.join(root, "elsewhere.json");
    writeFileSync(target, JSON.stringify(emptyQueue()), { mode: 0o600 });
    rmSync(path.join(dir, "proposals.json"));
    symlinkSync(target, path.join(dir, "proposals.json"));
    await expect(add("b")).rejects.toBeInstanceOf(ProposalStoreError);
  });

  it("refuses an oversized or corrupt file", async () => {
    await add("a");
    const f = path.join(dir, "proposals.json");
    writeFileSync(f, "x".repeat(MAX_FILE_BYTES + 1), { mode: 0o600 });
    await expect(add("b")).rejects.toMatchObject({ code: "too_large" });
    writeFileSync(f, "{not json", { mode: 0o600 });
    await expect(add("b")).rejects.toMatchObject({ code: "corrupt" });
  });

  it("serialises concurrent writers: no lost update, always valid JSON", async () => {
    await Promise.all(Array.from({ length: 12 }, (_, i) => add(`n${i}`)));
    const q = JSON.parse(readFileSync(path.join(dir, "proposals.json"), "utf8"));
    expect(q.items).toHaveLength(12);
  });

  it("a failing update leaves the previous file intact", async () => {
    await add("a");
    await expect(createProposalStore(dir).update(() => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(JSON.parse(readFileSync(path.join(dir, "proposals.json"), "utf8")).items).toHaveLength(1);
    expect(readdirSync(dir)).toEqual(["proposals.json"]);
  });

  it("defaultQueueDir honours XDG_STATE_HOME and ignores a relative one", () => {
    expect(defaultQueueDir({ XDG_STATE_HOME: "/x/state" }, "/home/u")).toBe("/x/state/knowhow-axi");
    expect(defaultQueueDir({ XDG_STATE_HOME: "rel" }, "/home/u")).toBe("/home/u/.local/state/knowhow-axi");
  });

  it("reaps a stale lock (old mtime) and proceeds, leaving no lock or reap file behind", async () => {
    await add("a");
    const lock = path.join(dir, "proposals.lock");
    writeFileSync(lock, "dead-process-token", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    await add("b");
    expect(readdirSync(dir)).toEqual(["proposals.json"]);
    expect(JSON.parse(readFileSync(path.join(dir, "proposals.json"), "utf8")).items).toHaveLength(2);
  });

  it("two real processes writing at once lose no update and leave no lock", async () => {
    const storeUrl = fileURLToPath(new URL("./proposal-store.ts", import.meta.url));
    const code = `
      import { createProposalStore } from ${JSON.stringify(storeUrl)};
      const [dir, tag] = process.argv.slice(1);
      const store = createProposalStore(dir);
      for (let i = 0; i < 15; i++) await store.update((q) => ({ queue: { ...q, items: [...q.items, { id: (tag + i).padStart(8, "0"), title: tag + i, body: "b", createdAt: 1 }] }, result: undefined }));
    `;
    const run = (tag: string) => promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, dir, tag], { cwd: fileURLToPath(new URL("../../../..", import.meta.url)) });
    await Promise.all([run("a"), run("b")]);
    expect(JSON.parse(readFileSync(path.join(dir, "proposals.json"), "utf8")).items).toHaveLength(30);
    expect(readdirSync(dir)).toEqual(["proposals.json"]);
  }, 30_000);
});
