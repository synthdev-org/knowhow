// Fakes at the GitHub ports, shared by unit tests and laws (rule-testing rule 4). NOT exported from the barrel. The in-memory
// store enforces the same rules the Postgres store gets from its constraints: unique account per tenant, one tenant per
// installation (global), single-use session-bound state, tenant scoping.

import { createHash, generateKeyPairSync } from "node:crypto";

import { ValidationError } from "../domain/errors.js";
import {
  GithubApiError,
  InstallationRevokedError,
  type ConnectState,
  type ConnectStatePurpose,
  type GithubApi,
  type GithubConnection,
  type GithubConnectionStore,
  type GithubRepoSummary,
  type NewGithubConnection,
} from "../domain/github.js";
import type { SealedSecret } from "../domain/secrets.js";

interface Row {
  conn: GithubConnection;
  appId: number;
  clientId: string;
  sealedPrivateKey: SealedSecret;
  sealedClientSecret: SealedSecret;
}

export class InMemoryGithubConnectionStore implements GithubConnectionStore {
  readonly rows = new Map<string, Row>();
  readonly states = new Map<string, { tenantId: string; sessionId: string; state: ConnectState; expiresAt: Date }>();
  private readonly installationOwner = new Map<number, string>();

  private row(tenantId: string, id: string): Row | undefined {
    const r = this.rows.get(id);
    return r && r.conn.tenantId === tenantId ? r : undefined;
  }

  create(c: NewGithubConnection): Promise<GithubConnection> {
    return settle(() => {
      for (const r of this.rows.values()) {
        if (r.conn.tenantId === c.tenantId && r.conn.accountLogin.toLowerCase() === c.accountLogin.toLowerCase()) {
          throw new ValidationError("account", "this GitHub account is already connected", "duplicate");
        }
      }
      const conn: GithubConnection = { id: c.id, tenantId: c.tenantId, accountLogin: c.accountLogin, accountType: c.accountType, appSlug: c.appSlug, status: "pending", createdAt: new Date(0).toISOString() };
      this.rows.set(c.id, { conn, appId: c.appId, clientId: c.clientId, sealedPrivateKey: c.sealedPrivateKey, sealedClientSecret: c.sealedClientSecret });
      return conn;
    });
  }
  get(tenantId: string, id: string) {
    return settle(() => {
      return this.row(tenantId, id)?.conn;
    });
  }
  list(tenantId: string) {
    return settle(() => {
      return [...this.rows.values()].filter((r) => r.conn.tenantId === tenantId).map((r) => r.conn);
    });
  }
  async findByAccount(tenantId: string, login: string) {
    return (await this.list(tenantId)).find((c) => c.accountLogin.toLowerCase() === login.toLowerCase());
  }
  getAppIds(tenantId: string, id: string) {
    return settle(() => {
      const r = this.row(tenantId, id);
      return r && { appId: r.appId, clientId: r.clientId };
    });
  }
  getSealedPrivateKey(tenantId: string, id: string) {
    return settle(() => {
      return this.row(tenantId, id)?.sealedPrivateKey;
    });
  }
  getSealedClientSecret(tenantId: string, id: string) {
    return settle(() => {
      return this.row(tenantId, id)?.sealedClientSecret;
    });
  }
  bindInstallation(tenantId: string, id: string, installationId: number) {
    return settle(() => {
      const r = this.row(tenantId, id);
      if (!r) throw new ValidationError("connection", "does not exist");
      const owner = this.installationOwner.get(installationId);
      if (owner !== undefined && owner !== id) throw new ValidationError("installation_id", "this installation is already bound", "duplicate");
      this.installationOwner.set(installationId, id);
      r.conn = { ...r.conn, installationId, status: "connected" };
      return r.conn;
    });
  }
  markRevoked(tenantId: string, id: string) {
    return settle(() => {
      const r = this.row(tenantId, id);
      if (r) r.conn = { ...r.conn, status: "revoked" };
    });
  }
  delete(tenantId: string, id: string) {
    return settle(() => {
      const r = this.row(tenantId, id);
      if (!r) return;
      this.rows.delete(id);
      for (const [inst, owner] of this.installationOwner) if (owner === id) this.installationOwner.delete(inst);
    });
  }
  saveState(tenantId: string, hash: string, sessionId: string, state: ConnectState, expiresAt: Date) {
    return settle(() => {
      this.states.set(`${tenantId}\0${hash}`, { tenantId, sessionId, state, expiresAt });
    });
  }
  consumeState(tenantId: string, hash: string, sessionId: string, purpose: ConnectStatePurpose, now: Date) {
    return settle(() => {
      const key = `${tenantId}\0${hash}`;
      const s = this.states.get(key);
      if (!s || s.sessionId !== sessionId || s.state.purpose !== purpose || s.expiresAt <= now) return undefined;
      this.states.delete(key);
      return s.state;
    });
  }
}

/** Runs `f` as an already-settled promise: throws become rejections. */
const settle = <T>(f: () => T): Promise<T> => new Promise((resolve) => resolve(f()));

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

/** A fresh RSA key in PEM form, for signer tests. */
export function testPem(): string {
  return generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
}

/** A scriptable GithubApi: records calls, answers from tables. */
export class FakeGithubApi implements GithubApi {
  calls: { method: string; args: unknown[] }[] = [];
  manifest = { appId: 7, slug: "knowhow-acme", clientId: "Iv1.client", clientSecret: "client-secret-value", pem: "PEM", ownerLogin: "acme" };
  /** installation ids per user code */
  userInstallations = new Map<string, number[]>();
  repos: GithubRepoSummary[] = [{ owner: "acme", name: "widgets", defaultBranch: "main", private: true }];
  revokedInstallations = new Set<number>();
  pat: { defaultBranch: string; expiresAt?: string } | Error = { defaultBranch: "main", expiresAt: "2099-01-01T00:00:00.000Z" };
  tokenCounter = 0;

  private note(method: string, ...args: unknown[]) {
    this.calls.push({ method, args });
  }
  convertManifest(code: string) {
    return settle(() => {
      this.note("convertManifest", code);
      return this.manifest;
    });
  }
  exchangeUserCode(clientId: string, clientSecret: string, code: string) {
    return settle(() => {
      this.note("exchangeUserCode", clientId, clientSecret, code);
      if (!this.userInstallations.has(code)) throw new GithubApiError("unauthorized", 401);
      return `user-token:${code}`;
    });
  }
  listUserInstallationIds(userToken: string) {
    return settle(() => {
      this.note("listUserInstallationIds", userToken);
      return this.userInstallations.get(userToken.replace("user-token:", "")) ?? [];
    });
  }
  createInstallationToken(appJwt: string, installationId: number, repoName?: string) {
    return settle(() => {
      this.note("createInstallationToken", appJwt, installationId, repoName);
      if (this.revokedInstallations.has(installationId)) throw new InstallationRevokedError();
      return { token: `inst-token-${++this.tokenCounter}`, expiresAt: "2099-01-01T00:00:00Z" };
    });
  }
  listInstallationRepos(token: string) {
    return settle(() => {
      this.note("listInstallationRepos", token);
      return this.repos;
    });
  }
  inspectPat(token: string, owner: string, repo: string) {
    return settle(() => {
      this.note("inspectPat", token, owner, repo);
      if (this.pat instanceof Error) throw this.pat;
      return this.pat;
    });
  }
}
