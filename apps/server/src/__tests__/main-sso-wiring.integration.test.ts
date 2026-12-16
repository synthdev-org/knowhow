// The SSO wiring of the real composition root: `main.ts` runs as its own
// process against its own database, and is observed over HTTP. The SSO e2e (m9)
// builds its own composition, so it cannot see main.ts dropping a dependency.
// An integration test, not an e2e: it seeds rows directly (rule-testing rule 8).

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DATABASE = `knowhow_test_main_${randomBytes(6).toString("hex")}`;
const PASSWORD = "correct-horse-battery";
const DOMAIN = `${randomUUID()}.test`;
const ADMIN = `admin@${DOMAIN}`;
const INVITEE = `invitee@${DOMAIN}`;
const HOST = process.env.POSTGRES_HOST ?? "localhost";
const PORT = Number(process.env.POSTGRES_PORT ?? 5432);

function databaseUrl(database: string): string {
  const url = new URL(`postgres://${HOST}:${PORT}/${database}`);
  url.username = process.env.POSTGRES_USER!;
  url.password = process.env.POSTGRES_PASSWORD!;
  return url.href;
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  return port;
}

async function query(database: string, sql: string, values: unknown[] = []) {
  const client = new Client({ connectionString: databaseUrl(database) });
  await client.connect();
  try {
    return await client.query(sql, values);
  } finally {
    await client.end();
  }
}

describe("main.ts SSO wiring", () => {
  let server: ChildProcess;
  let output = "";
  let base: string;
  let adminSession: string;
  let inviteToken: string;

  async function call(path: string, { method, body, cookie = "" }: { method?: string; body?: unknown; cookie?: string } = {}) {
    const csrf = await fetch(new URL("/api/accounts/csrf", base));
    const { csrfToken } = (await csrf.json()) as { csrfToken: string };
    return fetch(new URL(path, base), {
      method: method ?? (body ? "POST" : "GET"),
      headers: { "content-type": "application/json", cookie: `${cookie}; ${csrf.headers.get("set-cookie")!.split(";")[0]}`, "x-csrf-token": csrfToken },
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  beforeAll(async () => {
    await query(process.env.POSTGRES_DB!, `CREATE DATABASE ${DATABASE}`);
    await query(DATABASE, "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS age");

    const accountsPort = await freePort();
    base = `http://127.0.0.1:${accountsPort}`;
    const ports = Object.fromEntries(
      await Promise.all(
        ["MCP_SERVER_PORT", "WIKI_HTTP_PORT", "SKILLS_HTTP_PORT", "ADMIN_HTTP_PORT", "CONNECTORS_WEBHOOK_HTTP_PORT"].map(
          async (name) => [name, String(await freePort())] as const,
        ),
      ),
    );
    // Not the tsx CLI: it runs the script in a child, which the SIGKILL below would orphan.
    server = spawn(process.execPath, ["--import", "tsx", "apps/server/src/main.ts"], {
      cwd: ROOT,
      // Not inherited: a developer's own settings must not reach this process.
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ...ports,
        TENANCY_DEFAULT_DB_URL: databaseUrl(DATABASE),
        ACCOUNTS_HTTP_PORT: String(accountsPort),
        ACCOUNTS_OIDC_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
        CONNECTORS_WEBHOOK_SIGNING_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
        ACCOUNTS_OIDC_REDIRECT_BASE_URL: base,
        ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK: "true",
        ACCOUNTS_OIDC_LOGIN_ATTEMPT_PURGE_INTERVAL_MS: "200",
      },
    });
    for (const stream of [server.stdout!, server.stderr!]) stream.on("data", (chunk) => (output += chunk));

    await vi.waitFor(
      async () => {
        if (server.exitCode !== null) throw new Error(`main.ts exited ${server.exitCode}:\n${output}`);
        expect((await fetch(new URL("/ready", base))).status).toBe(200);
      },
      { timeout: 90_000, interval: 250 },
    );

    const registered = await call("/api/accounts/register", {
      body: { companyKey: `m24-${randomUUID()}`, companyName: "M24 Co", adminEmail: ADMIN, adminPassword: PASSWORD },
    });
    adminSession = registered.headers.get("set-cookie")!.split(";")[0]!;
    await call("/api/accounts/members/invite", { body: { email: INVITEE, role: "member" }, cookie: adminSession });
    inviteToken = await vi.waitFor(() => /"template":"invitation".*?"token":"([^"]+)"/.exec(output)![1]!);
  }, 120_000);

  afterAll(async () => {
    if (server?.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
      await once(server, "exit");
    }
    await query(process.env.POSTGRES_DB!, `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
  });

  it("passes ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK to the issuer host guard", async () => {
    await call("/api/accounts/oidc-config", {
      body: { issuer: "https://127.0.0.1:1", clientId: "c", clientSecret: "s", allowedEmailDomain: DOMAIN },
      cookie: adminSession,
    });

    // Past the guard, so the failure is the closed port; refused by it would be "disallowed_host".
    await vi.waitFor(() => expect(output).toMatch(/OIDC discovery failed[\s\S]*?reason: 'unreachable'/));
  });

  it("starts the purge sweep for expired login attempts", async () => {
    const { rows } = await query(
      DATABASE,
      `INSERT INTO accounts.oidc_login_attempt (tenant_id, state_hash, pkce_verifier, expires_at)
       SELECT id, $1, 'verifier', now() - interval '1 day' FROM tenancy.tenant LIMIT 1 RETURNING id`,
      [randomBytes(32)],
    );
    expect(rows).toHaveLength(1);

    await vi.waitFor(
      async () => expect((await query(DATABASE, "SELECT 1 FROM accounts.oidc_login_attempt WHERE id = $1", [rows[0].id])).rowCount).toBe(0),
      { timeout: 10_000, interval: 200 },
    );
  });

  describe("under Require SSO", () => {
    beforeAll(async () => {
      expect((await call("/api/accounts/login", { body: { email: ADMIN, password: PASSWORD } })).status).toBe(200);
      // Set directly: enforcing over HTTP needs a real sign-in against an https IdP.
      await query(
        DATABASE,
        `INSERT INTO accounts.oidc_config (tenant_id, issuer, client_id, client_secret_ciphertext, allowed_email_domain, sso_enforced, has_been_used_successfully)
         SELECT id, 'https://idp.example.com', 'c', '\\x00', $1, true, true FROM tenancy.tenant LIMIT 1`,
        [DOMAIN],
      );
    });

    it("refuses password login", async () => {
      expect((await call("/api/accounts/login", { body: { email: ADMIN, password: PASSWORD } })).status).toBe(401);
    });

    it("refuses an invitee setting a password", async () => {
      const accepted = await call("/api/accounts/invitations/accept", { body: { token: inviteToken, password: PASSWORD } });

      expect(accepted.status).toBe(403);
      expect(await accepted.json()).toEqual({ error: "sso_required" });
    });
  });
});
