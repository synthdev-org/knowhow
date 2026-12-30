// Test-only: a local git smart-HTTP server (`git http-backend` over CGI) standing in for github.com, so the mirror is tested
// with real git and real HTTP and never reaches the internet. It requires `Authorization: basic base64(x-access-token:<token>)`
// and records the headers of each request so a test can prove what was (and was not) sent. Works on any machine with git.
import { execFile, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface FakeGitHub {
  readonly origin: string;
  /** Root holding `<owner>/<repo>.git` bare repos. */
  readonly root: string;
  token: string;
  requests: Array<{ url: string; authorization?: string; ok: boolean }>;
  /** When set, every request fails with this status (an outage). */
  failWith: number | undefined;
  /** Creates `<owner>/<repo>.git` with one commit on `branch` holding `files`; returns a helper to add commits. */
  createRepo(owner: string, repo: string, branch: string, files: Record<string, string>): Promise<{ commit(files: Record<string, string>, message?: string): Promise<string> }>;
  close(): Promise<void>;
}

const git = (cwd: string, ...args: string[]) =>
  run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

function cgiEnv(req: IncomingMessage, root: string): Record<string, string> {
  const [pathInfo, query = ""] = (req.url ?? "").split("?");
  const header = (name: string) => String(new Map(Object.entries(req.headers)).get(name) ?? "");
  return {
    PATH: process.env.PATH ?? "",
    GIT_PROJECT_ROOT: root,
    GIT_HTTP_EXPORT_ALL: "1",
    REQUEST_METHOD: req.method ?? "GET",
    PATH_INFO: pathInfo ?? "/",
    QUERY_STRING: query,
    CONTENT_TYPE: header("content-type"),
    CONTENT_LENGTH: header("content-length"),
    HTTP_CONTENT_ENCODING: header("content-encoding"),
    REMOTE_USER: "x-access-token",
    REMOTE_ADDR: "127.0.0.1",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function parseCgiHead(raw: string): { status: number; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  let status = 200;
  for (const line of raw.split("\r\n")) {
    const [k, ...v] = line.split(": ");
    if (k!.toLowerCase() === "status") status = Number(v.join(": ").split(" ")[0]);
    else headers[k!] = v.join(": ");
  }
  return { status, headers };
}

/** Pipes one request through `git http-backend` (CGI) and relays the CGI status/headers/body. */
function proxyToBackend(req: IncomingMessage, res: ServerResponse, root: string): void {
  const cgi = spawn("git", ["http-backend"], { env: cgiEnv(req, root) });
  req.pipe(cgi.stdin);
  const chunks: Buffer[] = [];
  cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
  cgi.on("close", () => {
    const out = Buffer.concat(chunks);
    const split = out.indexOf("\r\n\r\n");
    const { status, headers } = parseCgiHead(out.subarray(0, split).toString());
    res.writeHead(status, headers).end(out.subarray(split + 4));
  });
}

export async function startFakeGitHub(token = "test-token-123"): Promise<FakeGitHub> {
  const root = await mkdtemp(path.join(tmpdir(), "fake-github-"));
  const state = { requests: [] as FakeGitHub["requests"], failWith: undefined as number | undefined, token };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const authorization = req.headers.authorization;
    const [scheme, credential] = (authorization ?? "").split(" ");
    const ok = scheme?.toLowerCase() === "basic" && credential === Buffer.from(`x-access-token:${state.token}`).toString("base64");
    state.requests.push({ url: req.url ?? "", authorization, ok });
    if (state.failWith) {
      res.writeHead(state.failWith).end();
      return;
    }
    if (!ok) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
      return;
    }
    proxyToBackend(req, res, root);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    origin,
    root,
    get token() {
      return state.token;
    },
    set token(v: string) {
      state.token = v;
    },
    requests: state.requests,
    get failWith() {
      return state.failWith;
    },
    set failWith(v: number | undefined) {
      state.failWith = v;
    },
    async createRepo(owner, repo, branch, files) {
      const bare = path.join(root, owner, `${repo}.git`);
      const work = await mkdtemp(path.join(tmpdir(), "fake-github-work-"));
      await run("git", ["init", "--bare", "--initial-branch", branch, bare]);
      await git(work, "init", "--initial-branch", branch);
      const commit = async (more: Record<string, string>, message = "commit") => {
        for (const [name, content] of Object.entries(more)) {
          await writeFile(path.join(work, name), content);
        }
        await git(work, "add", "-A");
        await git(work, "commit", "-m", message);
        await git(work, "push", bare, `HEAD:refs/heads/${branch}`, "--force");
        return (await git(work, "rev-parse", "HEAD")).stdout.trim();
      };
      await commit(files, "initial");
      return { commit };
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    },
  };
}
