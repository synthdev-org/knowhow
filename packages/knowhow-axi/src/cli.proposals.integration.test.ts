// Public CLI path against a real HTTP listener standing in for the notes service (the repo's real notes listener needs
// Postgres, which this package's tests do not start): propose -> proposals -> accept (refused), as a child process.
// Proves: the state dir is private; accept from a non-TTY child is refused and sends nothing. The happy path (a human typing the
// id) is a unit test with a faked prompt port; a real pty is not exercised.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const TSX = path.join(here, "..", "node_modules", ".bin", "tsx");
const CLI = path.join(here, "cli.ts");

function run(args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, [CLI, ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    const t = setTimeout(() => (child.kill(), reject(new Error("timeout"))), 25_000);
    child.on("close", (status) => (clearTimeout(t), resolve({ status, stdout })));
  });
}

describe("knowhow-axi propose/proposals CLI", () => {
  let server: ReturnType<typeof createServer>;
  let state: string;
  let url: string;
  const requests: Array<{ method?: string; url?: string; body: string }> = [];

  beforeEach(async () => {
    requests.length = 0;
    state = mkdtempSync(path.join(tmpdir(), "axi-cli-"));
    server = createServer((req: IncomingMessage, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, body });
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "accepted", key: "capture/x", visibility: "private" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
    rmSync(state, { recursive: true, force: true });
  });

  it("queues locally and a non-TTY accept is refused: nothing is ever sent", async () => {
    const env = { XDG_STATE_HOME: state, KNOWHOW_NOTES_URL: url, KNOWHOW_NOTES_KEY: "knk_cli_integration_key", KNOWHOW_MCP_URL: "", KNOWHOW_API_KEY: "" };
    const proposed = await run(["propose", "--title", "Retries stop after 5", "--body", "See backoff.ts", "--repo", "acme/payments", "--json"], env);
    expect(proposed.status).toBe(0);
    const id = JSON.parse(proposed.stdout).id as string;
    expect(lstatSync(path.join(state, "knowhow-axi")).mode & 0o777).toBe(0o700);
    expect(lstatSync(path.join(state, "knowhow-axi", "proposals.json")).mode & 0o777).toBe(0o600);

    expect(JSON.parse((await run(["proposals", "--json"], env)).stdout).count).toBe(1);
    const refused = await run(["proposals", "accept", id, "--json"], env); // child stdin/stdout are pipes
    expect(refused.status).toBe(3);
    expect(refused.stdout).toContain("needs_human");
    expect((await run(["proposals", "accept", id, "--yes"], env)).status).toBe(64); // no bypass flag
    expect(requests).toEqual([]);
    expect(JSON.parse((await run(["proposals", "--json"], env)).stdout).count).toBe(1);
  });

  it("drops a secret with exit 3 and writes no queue file", async () => {
    const r = await run(["propose", "--title", "t", "--body", "key " + "ghp" + "_" + "a".repeat(36)], { XDG_STATE_HOME: state });
    expect(r.status).toBe(3);
    expect(r.stdout).toContain("dropped");
    expect(r.stdout).not.toContain("a".repeat(10));
    expect(() => lstatSync(path.join(state, "knowhow-axi", "proposals.json"))).toThrow();
  });
});
