import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConnectorsConfig } from "../apps/server/src/config/connectors.config.js";

const lib = new URL("../docker/demo/lib.sh", import.meta.url).pathname;
const read = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const bash = (script: string, env: Record<string, string> = {}) =>
  spawnSync("bash", ["-c", `. ${lib}; ${script}`], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" });

describe("demo_check_bind", () => {
  it.each(["127.0.0.1", "::1", "localhost"])("accepts loopback %s", (host) => {
    expect(bash(`demo_check_bind ${host}`).status).toBe(0);
  });

  it.each(["0.0.0.0", "192.168.1.5"])("refuses %s without the override", (host) => {
    const r = bash(`demo_check_bind ${host}`);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/refusing/);
  });

  it("accepts a non-loopback host with the explicit override", () => {
    expect(bash("demo_check_bind 0.0.0.0", { DEMO_ALLOW_NON_LOOPBACK: "1" }).status).toBe(0);
  });
});

describe("demo_code_instances", () => {
  it("emits JSON the server's real connector config loader accepts", () => {
    const json = execFileSync("bash", ["-c", `. ${lib}; demo_code_instances tenant-1 main`], { encoding: "utf8" });
    vi.stubEnv("CONNECTORS_CODE_INSTANCES", json);
    const code = loadConnectorsConfig().code.instances;
    vi.unstubAllEnvs();
    expect(code[0]).toMatchObject({ tenantId: "tenant-1" });
    expect(code[0]?.containers[0]).toMatchObject({ repoPath: "/repo", branch: "main" });
  });
});

describe("demo Caddyfile", () => {
  const caddy = read("docker/demo/Caddyfile");

  it.each(["/mcp*", "/wiki*", "/api/accounts*", "/admin*", "/webhooks*", "/skills* /install.sh"])("routes %s", (path) => {
    expect(caddy).toContain(`path ${path}`);
  });

  it("uses handle, never handle_path, for the prefixed surfaces", () => {
    expect(caddy.replace(/^\s*#.*$/gm, "")).not.toMatch(/handle_path\s+\/(mcp|wiki|api\/accounts)/);
  });
});

describe("production Dockerfile stays demo-free", () => {
  it("mentions no postgres, caddy or demo", () => {
    expect(read("Dockerfile").replace(/^\s*#.*$/gm, "")).not.toMatch(/postgres|caddy|demo/i);
  });
});

describe("demo_claim (resumable first-run claim)", () => {
  let server: Server | undefined;
  afterEach(() => void server?.close());

  // Fake accounts API: `registered` makes register answer 409; login accepts only `goodPassword`; api-keys needs the session cookie.
  async function claim(opts: { registered: boolean; goodPassword: string; keyOk?: boolean }) {
    const seen: string[] = [];
    server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const reply = (status: number, body: object, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        if (req.url === "/api/accounts/csrf") return reply(200, { csrfToken: "tok" });
        if (req.url === "/api/accounts/register") return opts.registered ? reply(409, { error: "already_registered" }) : reply(201, { tenantId: "t1" }, { "set-cookie": "knowhow_session=s1; Path=/" });
        if (req.url === "/api/accounts/login") {
          return (JSON.parse(raw) as { password: string }).password === opts.goodPassword ? reply(200, { tenantId: "t1" }, { "set-cookie": "knowhow_session=s2; Path=/" }) : reply(401, { error: "unauthenticated" });
        }
        if (req.url === "/api/accounts/api-keys") return opts.keyOk === false || !req.headers.cookie?.includes("knowhow_session=s") ? reply(500, {}) : reply(201, { token: "key1" });
        reply(404, {});
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return new Promise<{ code: number; stdout: string; stderr: string; seen: string[] }>((resolve) =>
      execFile("bash", ["-c", `. ${lib}; demo_claim ${base} admin@example.com demo-pw`], { env: { PATH: process.env.PATH ?? "" } }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr, seen }),
      ),
    );
  }

  it("claims a fresh install", async () => {
    const r = await claim({ registered: false, goodPassword: "demo-pw" });
    expect(r).toMatchObject({ code: 0, stdout: "TENANT=t1\nAPI_KEY=key1\n" });
  });

  it("resumes after a 409 when login with the script's own password succeeds", async () => {
    const r = await claim({ registered: true, goodPassword: "demo-pw" });
    expect(r).toMatchObject({ code: 0, stdout: "TENANT=t1\nAPI_KEY=key1\n" });
    expect(r.seen).toContain("POST /api/accounts/login");
  });

  it("refuses a 409 when the login fails (someone else's claim) and mints no key", async () => {
    const r = await claim({ registered: true, goodPassword: "other" });
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/already claimed by someone else/);
    expect(r.seen).not.toContain("POST /api/accounts/api-keys");
  });

  it("fails clearly, without output, when key creation fails (the next start resumes)", async () => {
    const r = await claim({ registered: false, goodPassword: "demo-pw", keyOk: false });
    expect(r.code).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/creating the API key failed/);
  });
});
