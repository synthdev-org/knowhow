import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { createSkillsServer } from "../bootstrap/skills-server.js";

const skillFile = fileURLToPath(new URL("../../public/skills/knowhow/SKILL.md", import.meta.url));

// Drives the request handler directly: no socket (that is the integration test).
function get(url: string): { status?: number; headers?: Record<string, string> } {
  const { server } = createSkillsServer({ skillFile });
  const seen: { status?: number; headers?: Record<string, string> } = {};
  const res = {
    writeHead: (status: number, headers: Record<string, string>) => Object.assign(seen, { status, headers }),
    end: () => undefined,
  };
  server.emit("request", { url } as IncomingMessage, res as unknown as ServerResponse);
  return seen;
}

describe("createSkillsServer", () => {
  it("serves the skill as markdown, ignoring a query string", () => {
    expect(get("/skills/knowhow/SKILL.md?v=1")).toMatchObject({
      status: 200,
      headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-cache" },
    });
  });

  it("redirects the root to the admin UI", () => {
    expect(get("/")).toMatchObject({ status: 302, headers: { location: "/admin/" } });
  });

  it.each(["/pricing", "/skills/knowhow/../../package.json", "//evil.com/"])("answers 404 for %s", (url) => {
    expect(get(url).status).toBe(404);
  });

  it("throws at construction when the skill file is missing", () => {
    expect(() => createSkillsServer({ skillFile: "/nonexistent/SKILL.md" })).toThrow(/ENOENT/);
  });
});
