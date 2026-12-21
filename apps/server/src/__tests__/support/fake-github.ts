// Test-only: one local HTTP server standing in for github.com (the REST API, the OAuth exchange AND git smart-HTTP), so the
// project-onboarding e2e exercises the real adapters end to end and never reaches the internet. Git is served by
// `git http-backend` and only for an installation token that was minted narrowed to that repository, so a test proves what
// the server minted and what git sent. Not exported from any barrel.
// (The git half mirrors packages/connectors/code's git-http-server-test-support.ts: architecture rule 14 forbids importing it.)
import { execFile, spawn } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, env: gitEnv });

export interface FakeAccount {
  readonly login: string;
  readonly appId: number;
  readonly installationId: number;
  /** The manifest conversion code and the installing user's OAuth code GitHub would send back. */
  readonly manifestCode: string;
  readonly userCode: string;
}

export interface FakeGitHubServer {
  readonly origin: string;
  /** Every installation-token request body, per installation. */
  readonly tokenRequests: Array<{ installationId: number; body: unknown }>;
  /** Authorization headers git presented. */
  readonly gitAuth: string[];
  addAccount(login: string, installationId: number): FakeAccount;
  createRepo(owner: string, repo: string, branch: string, files: Record<string, string>): Promise<{ commit(files: Record<string, string>): Promise<void> }>;
  close(): Promise<void>;
}

const b64 = (s: string) => Buffer.from(s, "base64url").toString("utf8");

export async function startFakeGitHub(): Promise<FakeGitHubServer> {
  const root = await mkdtemp(path.join(tmpdir(), "fake-github-e2e-"));
  const accounts = new Map<string, FakeAccount & { pem: string; publicKey: string }>();
  const tokens = new Map<string, { installationId: number; repo?: string }>();
  const repos = new Map<string, Array<{ owner: string; name: string; branch: string }>>();
  const tokenRequests: FakeGitHubServer["tokenRequests"] = [];
  const gitAuth: string[] = [];
  let counter = 0;

  const json = (res: import("node:http").ServerResponse, status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const readBody = (req: import("node:http").IncomingMessage) =>
    new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString()));
    });
  const bearer = (req: import("node:http").IncomingMessage) => (req.headers.authorization ?? "").replace(/^Bearer /, "");

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://x");
      const p = url.pathname;
      let m: RegExpExecArray | null;
      if (req.method === "POST" && (m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(p))) {
        const account = [...accounts.values()].find((a) => a.manifestCode === m![1]);
        if (!account) return json(res, 404, {});
        return json(res, 201, { id: account.appId, slug: `knowhow-${account.login}`, client_id: `Iv1.${account.login}`, client_secret: `secret-${account.login}`, pem: account.pem, webhook_secret: "unused", owner: { login: account.login } });
      }
      if (req.method === "POST" && p === "/login/oauth/access_token") {
        const body = JSON.parse(await readBody(req)) as { code?: string };
        const account = [...accounts.values()].find((a) => a.userCode === body.code);
        return account ? json(res, 200, { access_token: `user-${account.userCode}` }) : json(res, 200, { error: "bad_verification_code" });
      }
      if (req.method === "GET" && p === "/user/installations") {
        const account = [...accounts.values()].find((a) => `user-${a.userCode}` === bearer(req));
        return account ? json(res, 200, { installations: [{ id: account.installationId }] }) : json(res, 401, {});
      }
      if (req.method === "POST" && (m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p))) {
        const installationId = Number(m[1]);
        const account = [...accounts.values()].find((a) => a.installationId === installationId);
        const [head, claims, sig] = bearer(req).split(".");
        // The JWT must be signed by that app's private key (RS256) and name the app as issuer.
        const verified = account && head && claims && sig && (JSON.parse(b64(claims)) as { iss?: unknown }).iss === String(account.appId) && createSignVerify(account.publicKey, `${head}.${claims}`, sig);
        if (!verified) return json(res, 401, {});
        const body = JSON.parse(await readBody(req)) as { repositories?: string[] };
        tokenRequests.push({ installationId, body });
        const token = `ghs_fake${++counter}`;
        tokens.set(token, { installationId, repo: body.repositories?.[0] });
        return json(res, 201, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (req.method === "GET" && p === "/installation/repositories") {
        const t = tokens.get(bearer(req));
        if (!t) return json(res, 401, {});
        const list = (repos.get(String(t.installationId)) ?? []).map((r) => ({ name: r.name, default_branch: r.branch, private: true, owner: { login: r.owner } }));
        return json(res, 200, { repositories: list });
      }
      if ((m = /^\/([^/]+)\/([^/]+)\.git\//.exec(p))) {
        const authorization = req.headers.authorization ?? "";
        gitAuth.push(authorization);
        const [, credential] = authorization.split(" ");
        const [user, token] = Buffer.from(credential ?? "", "base64").toString().split(":");
        const t = user === "x-access-token" ? tokens.get(token ?? "") : undefined;
        if (!t || t.repo !== m[2]) return void res.writeHead(401, { "www-authenticate": 'Basic realm="x"' }).end();
        const cgi = spawn("git", ["http-backend"], {
          env: {
            PATH: process.env.PATH ?? "",
            GIT_PROJECT_ROOT: root,
            GIT_HTTP_EXPORT_ALL: "1",
            REQUEST_METHOD: req.method ?? "GET",
            PATH_INFO: p,
            QUERY_STRING: url.search.slice(1),
            CONTENT_TYPE: req.headers["content-type"] ?? "",
            CONTENT_LENGTH: req.headers["content-length"] ?? "",
            HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
            REMOTE_USER: "x-access-token",
            REMOTE_ADDR: "127.0.0.1",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        });
        req.pipe(cgi.stdin);
        const chunks: Buffer[] = [];
        cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
        cgi.on("close", () => {
          const out = Buffer.concat(chunks);
          const split = out.indexOf("\r\n\r\n");
          const headers: Record<string, string> = {};
          let status = 200;
          for (const line of out.subarray(0, split).toString().split("\r\n")) {
            const [k, ...v] = line.split(": ");
            if (k!.toLowerCase() === "status") status = Number(v.join(": ").split(" ")[0]);
            else headers[k!] = v.join(": ");
          }
          res.writeHead(status, headers).end(out.subarray(split + 4));
        });
        return;
      }
      json(res, 404, {});
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    tokenRequests,
    gitAuth,
    addAccount(login, installationId) {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
      const account = { login, appId: 1000 + accounts.size, installationId, manifestCode: `manifest-${login}`, userCode: `usercode-${login}`, pem: privateKey, publicKey };
      accounts.set(login, account);
      repos.set(String(installationId), []);
      return account;
    },
    async createRepo(owner, repo, branch, files) {
      const account = accounts.get(owner);
      if (account) repos.get(String(account.installationId))!.push({ owner, name: repo, branch });
      const bare = path.join(root, owner, `${repo}.git`);
      const work = await mkdtemp(path.join(tmpdir(), "fake-github-work-"));
      await run("git", ["init", "--bare", "--initial-branch", branch, bare], { env: gitEnv });
      await git(work, "init", "--initial-branch", branch);
      const commit = async (more: Record<string, string>) => {
        for (const [name, content] of Object.entries(more)) await writeFile(path.join(work, name), content);
        await git(work, "add", "-A");
        await git(work, "commit", "-m", "c");
        await git(work, "push", bare, `HEAD:refs/heads/${branch}`, "--force");
      };
      await commit(files);
      return { commit };
    },
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    },
  };
}

function createSignVerify(publicKeyPem: string, signed: string, signature: string): boolean {
  return verify("RSA-SHA256", Buffer.from(signed), createPublicKey(publicKeyPem), Buffer.from(signature, "base64url"));
}
