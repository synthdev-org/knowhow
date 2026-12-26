import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSkillSource, MAX_SKILL_BYTES } from "./skill-source.js";

describe("createSkillSource", () => {
  it("reads a local file, fetches from a loopback server, and returns undefined on failure or no source", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "axi-skill-"));
    const server = createServer((req, res) => {
      res.statusCode = req.url === "/skills/knowhow/SKILL.md" ? 200 : 404;
      res.end("served");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const file = path.join(dir, "S.md");
      writeFileSync(file, "local");
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect(await createSkillSource({ file })()).toBe("local");
      expect(await createSkillSource({ file: path.join(dir, "none") })()).toBeUndefined();
      expect(await createSkillSource({ url: base })()).toBe("served");
      expect(await createSkillSource({ url: "http://127.0.0.1:1" })()).toBeUndefined();
      expect(await createSkillSource({ url: "http://example.com" })()).toBeUndefined();
      expect(await createSkillSource({})()).toBeUndefined();
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a path prefix on the base URL, with or without a trailing slash", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (u: URL) => (urls.push(u.href), new Response("ok")));
    try {
      for (const base of ["http://127.0.0.1:1", "http://127.0.0.1:1/", "http://127.0.0.1:1/knowhow", "http://127.0.0.1:1/knowhow/"]) {
        expect(await createSkillSource({ url: base })()).toBe("ok");
      }
      expect(urls).toEqual([
        "http://127.0.0.1:1/skills/knowhow/SKILL.md",
        "http://127.0.0.1:1/skills/knowhow/SKILL.md",
        "http://127.0.0.1:1/knowhow/skills/knowhow/SKILL.md",
        "http://127.0.0.1:1/knowhow/skills/knowhow/SKILL.md",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("body cap", () => {
    afterEach(() => vi.unstubAllGlobals());
    const stub = (body: string, headers: Record<string, string> = {}) =>
      vi.stubGlobal("fetch", async () => new Response(body, { headers }));
    const src = () => createSkillSource({ url: "http://127.0.0.1:1" })();

    it("accepts a body of exactly the cap and a normal one", async () => {
      stub("x".repeat(MAX_SKILL_BYTES));
      expect((await src())?.length).toBe(MAX_SKILL_BYTES);
      stub("# skill");
      expect(await src()).toBe("# skill");
    });

    it("rejects an over-cap body, by streamed length or by declared content-length, never truncating", async () => {
      stub("x".repeat(MAX_SKILL_BYTES + 1));
      expect(await src()).toBeUndefined();
      stub("small", { "content-length": String(MAX_SKILL_BYTES + 1) });
      expect(await src()).toBeUndefined();
    });
  });
});
