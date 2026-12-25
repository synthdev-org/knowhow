// Runs the real install.sh under sh against a local http fixture. HOME and the
// install dir are temp dirs; `uname` is shimmed via PATH for platform cases.
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../public/install.sh", import.meta.url));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

let server: Server;
let base: string;
const files = new Map<string, string>();
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "install-sh-"));
  dirs.push(d);
  return d;
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const body = files.get(req.url ?? "");
    res.writeHead(body === undefined ? 404 : 200);
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
afterEach(() => {
  files.clear();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function serve(asset: string, content: string, sumsFor = content): void {
  files.set(`/${asset}`, content);
  files.set("/SHA256SUMS", `${sha(sumsFor)}  ${asset}\n`);
}

// Async spawn: the fixture server shares this event loop, so a sync spawn would deadlock.
async function run(opts: { os?: string; arch?: string; env?: Record<string, string> } = {}) {
  const home = tmp();
  const shim = tmp();
  const uname = path.join(shim, "uname");
  writeFileSync(uname, `#!/bin/sh\ncase "$1" in -s) echo ${opts.os ?? "Linux"};; -m) echo ${opts.arch ?? "x86_64"};; esac\n`);
  chmodSync(uname, 0o755);
  const installDir = path.join(home, "bin");
  const r = await new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    execFile("sh", [script], {
    env: {
      PATH: `${shim}:${process.env.PATH}`,
      HOME: home,
      KNOWHOW_AXI_INSTALL_DIR: installDir,
      KNOWHOW_AXI_BASE_URL: base,
      KNOWHOW_AXI_ALLOW_INSECURE: "1",
      ...opts.env,
    },
    }, (err, stdout, stderr) => resolve({ status: err ? Number(err.code ?? 1) : 0, stdout, stderr }));
  });
  return { ...r, installDir, installed: path.join(installDir, "knowhow-axi") };
}

describe("install.sh", async () => {
  it("installs an executable binary when the checksum matches", async () => {
    serve("knowhow-axi-linux-x64", "#!/bin/sh\necho hello-axi\n");
    const r = await run();
    expect(r.status).toBe(0);
    expect(spawnSync(r.installed, { encoding: "utf8" }).stdout).toBe("hello-axi\n");
  });

  it("refuses a tampered binary and installs nothing", async () => {
    serve("knowhow-axi-linux-x64", "#!/bin/sh\necho evil\n", "the original bytes");
    const r = await run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/checksum mismatch/);
    expect(existsSync(r.installed)).toBe(false);
    expect(existsSync(r.installDir) ? readdirSync(r.installDir) : []).toEqual([]);
  });

  it("fails when SHA256SUMS lacks the target's line", async () => {
    serve("knowhow-axi-linux-x64", "x");
    files.set("/SHA256SUMS", `${sha("x")}  knowhow-axi-darwin-arm64\n`);
    const r = await run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/not listed in SHA256SUMS/);
  });

  it("picks the darwin-arm64 asset on a Mac", async () => {
    serve("knowhow-axi-darwin-arm64", "#!/bin/sh\necho mac\n");
    const r = await run({ os: "Darwin", arch: "arm64" });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/knowhow-axi-darwin-arm64/);
  });

  it.each([
    ["FreeBSD", "x86_64", /unsupported OS/],
    ["Linux", "riscv64", /unsupported CPU/],
  ])("rejects %s/%s with a clear message", async (os, arch, msg) => {
    const r = await run({ os, arch });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(msg);
  });

  it("refuses an http base URL without the insecure flag", async () => {
    serve("knowhow-axi-linux-x64", "x");
    const r = await run({ env: { KNOWHOW_AXI_ALLOW_INSECURE: "" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/refusing http/);
  });

  it("fails when the server answers 404", async () => {
    const r = await run();
    expect(r.status).not.toBe(0);
    expect(existsSync(r.installed)).toBe(false);
  });

  it("fails clearly when no base URL is set and the placeholder was never filled in", async () => {
    const r = await run({ env: { KNOWHOW_AXI_BASE_URL: "" } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/no release base URL/);
  });
});
