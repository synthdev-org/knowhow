import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { createSkillsServer } from "../bootstrap/skills-server.js";

const skillFile = fileURLToPath(new URL("../../public/skills/knowhow/SKILL.md", import.meta.url));
const installFile = fileURLToPath(new URL("../../public/install.sh", import.meta.url));

// Drives the request handler directly: no socket (that is the integration test).
function get(url: string, axiBaseUrl?: string): { status?: number; headers?: Record<string, string>; body?: unknown } {
  const { server } = createSkillsServer({ skillFile, installFile, axiBaseUrl });
  const seen: { status?: number; headers?: Record<string, string>; body?: unknown } = {};
  const res = {
    writeHead: (status: number, headers: Record<string, string>) => Object.assign(seen, { status, headers }),
    end: (body?: unknown) => Object.assign(seen, { body }),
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

  it("serves the installer as a shell script, ignoring a query string", () => {
    expect(get("/install.sh?x=1")).toMatchObject({
      status: 200,
      headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-cache" },
    });
  });

  it("bakes the configured base URL into the installer's default", () => {
    const body = String(get("/install.sh", "https://dl.example/axi").body);
    expect(body).toContain("${KNOWHOW_AXI_BASE_URL:-https://dl.example/axi}");
  });

  it("leaves the installer's placeholder (which it rejects at run time) when no base URL is configured", () => {
    expect(String(get("/install.sh").body)).toContain("${KNOWHOW_AXI_BASE_URL:-__KNOWHOW_AXI_BASE_URL__}");
  });

  it("redirects the root to the admin UI", () => {
    expect(get("/")).toMatchObject({ status: 302, headers: { location: "/admin/" } });
  });

  it.each(["/pricing", "/skills/knowhow/../../package.json", "//evil.com/"])("answers 404 for %s", (url) => {
    expect(get(url).status).toBe(404);
  });

  it("throws at construction when the skill file is missing", () => {
    expect(() => createSkillsServer({ skillFile: "/nonexistent/SKILL.md", installFile })).toThrow(/ENOENT/);
  });

  it("throws at construction when the installer file is missing", () => {
    expect(() => createSkillsServer({ skillFile, installFile: "/nonexistent/install.sh" })).toThrow(/ENOENT/);
  });
});
