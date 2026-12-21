// GitHub connection domain (plan-project-onboarding.md Phases 7B and 7D). Ports owned here (rule 3), plain data only (rule 10).
// github.com only (D19). No type in this file can carry a secret out: sealed values live behind `GithubConnectionStore`'s
// own methods and are never part of `GithubConnection`.

import type { SealedSecret } from "./secrets.js";

export type GithubAccountType = "organization" | "user";
export type GithubConnectionStatus = "pending" | "connected" | "revoked";

/** What a transport may show. No key, no client secret. */
export interface GithubConnection {
  readonly id: string;
  readonly tenantId: string;
  /** The GitHub organisation or user account the app was registered under. */
  readonly accountLogin: string;
  readonly accountType: GithubAccountType;
  readonly appSlug: string;
  readonly installationId?: number;
  readonly status: GithubConnectionStatus;
  readonly createdAt: string;
}

export interface NewGithubConnection {
  readonly id: string;
  readonly tenantId: string;
  readonly accountLogin: string;
  readonly accountType: GithubAccountType;
  readonly appId: number;
  readonly appSlug: string;
  readonly clientId: string;
  readonly sealedPrivateKey: SealedSecret;
  readonly sealedClientSecret: SealedSecret;
}

export type ConnectStatePurpose = "manifest" | "install";

export interface ConnectState {
  readonly purpose: ConnectStatePurpose;
  readonly accountLogin: string;
  readonly accountType: GithubAccountType;
  /** Set for `install`: the connection the installation is for. */
  readonly connectionId?: string;
}

/** Sole door to `github_connection` and `github_connect_state` (rule 11). Tenant-scoped, RLS behind every call. */
export interface GithubConnectionStore {
  create(connection: NewGithubConnection): Promise<GithubConnection>;
  get(tenantId: string, id: string): Promise<GithubConnection | undefined>;
  list(tenantId: string): Promise<readonly GithubConnection[]>;
  findByAccount(tenantId: string, accountLogin: string): Promise<GithubConnection | undefined>;
  /** The app's id and client id (not secrets) for a connection; undefined if gone. */
  getAppIds(tenantId: string, id: string): Promise<{ readonly appId: number; readonly clientId: string } | undefined>;
  getSealedPrivateKey(tenantId: string, id: string): Promise<SealedSecret | undefined>;
  getSealedClientSecret(tenantId: string, id: string): Promise<SealedSecret | undefined>;
  /** Records the installation and marks the connection connected. A second tenant claiming the same installation is a `ValidationError` (duplicate). */
  bindInstallation(tenantId: string, id: string, installationId: number): Promise<GithubConnection>;
  markRevoked(tenantId: string, id: string): Promise<void>;
  /** Deletes the connection and, with it, its sealed key and client secret. Idempotent. */
  delete(tenantId: string, id: string): Promise<void>;
  /** Stores only the hash of `state`. */
  saveState(tenantId: string, stateHash: string, sessionId: string, state: ConnectState, expiresAt: Date): Promise<void>;
  /** Atomically deletes and returns the state if it exists, is unexpired, was minted for this session and purpose. Otherwise undefined and nothing is spent. */
  consumeState(tenantId: string, stateHash: string, sessionId: string, purpose: ConnectStatePurpose, now: Date): Promise<ConnectState | undefined>;
}

export interface GithubRepoSummary {
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly private: boolean;
}

export interface ManifestConversion {
  readonly appId: number;
  readonly slug: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly pem: string;
  /** The account that owns the app. */
  readonly ownerLogin: string;
}

export interface InstallationToken {
  readonly token: string;
  readonly expiresAt: string;
}

/** The GitHub REST calls this module makes. An HTTP adapter implements it; tests use a fake server or a fake of the port. */
export interface GithubApi {
  convertManifest(code: string): Promise<ManifestConversion>;
  /** Exchanges the installing user's OAuth code for a user token. The caller must discard it after one use. */
  exchangeUserCode(clientId: string, clientSecret: string, code: string): Promise<string>;
  /** Installation ids the user can access (`GET /user/installations`), all pages. */
  listUserInstallationIds(userToken: string): Promise<readonly number[]>;
  /** `contents: read` token; narrowed to `repoName` when given. Throws `InstallationRevokedError` when the installation is gone. */
  createInstallationToken(appJwt: string, installationId: number, repoName?: string): Promise<InstallationToken>;
  listInstallationRepos(installationToken: string): Promise<readonly GithubRepoSummary[]>;
  /** A fine-grained token's view of one repo, with the expiry GitHub reports for it (undefined = none reported). */
  inspectPat(token: string, owner: string, repo: string): Promise<{ readonly defaultBranch: string; readonly expiresAt?: string }>;
}

export class InstallationRevokedError extends Error {
  constructor() {
    super("the GitHub installation is gone or was revoked");
    this.name = "InstallationRevokedError";
  }
}

/** A GitHub call failed. Carries a bounded kind and an HTTP status only, never a body (a body can echo a credential). */
export type GithubApiErrorKind = "unauthorized" | "not_found" | "rate_limited" | "unavailable" | "bad_response";

export class GithubApiError extends Error {
  constructor(
    readonly kind: GithubApiErrorKind,
    readonly status?: number,
  ) {
    super(`GitHub API call failed: ${kind}${status === undefined ? "" : ` (${status})`}`);
    this.name = "GithubApiError";
  }
}

export type TokenOutcome = "ok" | "revoked" | "error";

export interface GithubMetrics {
  /** `projects_github_token_requests_total{outcome}` */
  tokenRequest(outcome: TokenOutcome): void;
  /** `projects_github_api_requests_total{operation,outcome}`: every GitHub call, so a rate limit or outage on any step shows. */
  apiRequest(operation: GithubOperation, outcome: "ok" | GithubApiErrorKind): void;
}
export type GithubOperation = "convert_manifest" | "exchange_code" | "list_installations" | "create_token" | "list_repos" | "inspect_pat";
export const NOOP_GITHUB_METRICS: GithubMetrics = { tokenRequest: () => undefined, apiRequest: () => undefined };

/** What the manifest-flow start returns: the form the browser posts to GitHub, or (an unfinished connection exists) where to resume. */
export type StartConnectionResult =
  | { readonly step: "register"; readonly postUrl: string; readonly manifest: string; readonly state: string }
  | { readonly step: "install"; readonly installUrl: string };

/** Driving port the accounts wrappers call. `bindingId` is the admin session id the single-use `state` is bound to. */
export interface GithubConnectionAdmin {
  start(input: { tenantId: string; bindingId: string; accountLogin: string; accountType: GithubAccountType }): Promise<StartConnectionResult>;
  /** The manifest redirect (`code`, `state`). Returns where to send the browser next (GitHub's install page). */
  completeManifest(input: { tenantId: string; bindingId: string; code: string; state: string }): Promise<{ readonly installUrl: string }>;
  /** The setup URL (`installation_id`, `code`, `state`): proves the installing user owns the installation before recording it. */
  completeInstall(input: { tenantId: string; bindingId: string; installationId: number; code: string; state: string }): Promise<GithubConnection>;
  list(tenantId: string): Promise<readonly GithubConnection[]>;
  disconnect(tenantId: string, connectionId: string): Promise<void>;
  listRepositories(tenantId: string, connectionId: string): Promise<readonly GithubRepoSummary[]>;
}

/** What the repo mirror needs to authenticate one fetch. The token lives in memory for that call only. */
export interface RepoTokenSource {
  /** Throws `InstallationRevokedError` or a `SecretOpenError`; the caller fails that one source. */
  tokenFor(source: { tenantId: string; sourceId: string; config: Readonly<Record<string, unknown>> }): Promise<string>;
}
