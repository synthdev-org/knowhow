// The GitHub App connection flow (Phase 7B): manifest registration, install, and proof that the installing user owns the
// installation. `state` is random, stored only as a hash, bound to the admin session, single-use. The user access token used
// for the ownership check is held in a local variable for one call and dropped.

import { createHash, randomBytes, randomUUID } from "node:crypto";

import { ValidationError } from "../domain/errors.js";
import type {
  ConnectState,
  GithubApi,
  GithubConnection,
  GithubConnectionAdmin,
  GithubConnectionStore,
  GithubRepoSummary,
  StartConnectionResult,
} from "../domain/github.js";
import type { SecretProtector } from "../domain/secrets.js";
import { buildManifest, installUrl, isGithubLogin, registerUrl } from "./github-manifest.js";
import type { GithubTokenService } from "./github-token-service.js";

export interface GithubConnectionServiceDeps {
  readonly store: GithubConnectionStore;
  readonly api: Pick<GithubApi, "convertManifest" | "exchangeUserCode" | "listUserInstallationIds" | "listInstallationRepos">;
  readonly protector: Pick<SecretProtector, "seal" | "open">;
  readonly tokens: Pick<GithubTokenService, "mint">;
  /** The browser-visible origin of this server (the redirect and setup URLs GitHub sends the admin back to). */
  readonly publicBaseUrl: string;
  /** Where the accounts transport is mounted, e.g. `/api/accounts`. */
  readonly apiPath: string;
  readonly now?: () => Date;
  readonly newState?: () => string;
}

const STATE_TTL_MS = 60 * 60_000;
export const hashState = (state: string): string => createHash("sha256").update(state).digest("hex");

export class GithubConnectionService implements GithubConnectionAdmin {
  constructor(private readonly deps: GithubConnectionServiceDeps) {}

  private now = () => this.deps.now?.() ?? new Date();

  private async mintState(tenantId: string, bindingId: string, state: ConnectState): Promise<string> {
    const value = this.deps.newState?.() ?? randomBytes(32).toString("base64url");
    await this.deps.store.saveState(tenantId, hashState(value), bindingId, state, new Date(this.now().getTime() + STATE_TTL_MS));
    return value;
  }

  async start(input: Parameters<GithubConnectionAdmin["start"]>[0]): Promise<StartConnectionResult> {
    if (!isGithubLogin(input.accountLogin)) throw new ValidationError("account", "is not a valid GitHub account name");
    if (input.accountType !== "organization" && input.accountType !== "user") throw new ValidationError("accountType", "must be organization or user");
    const existing = await this.deps.store.findByAccount(input.tenantId, input.accountLogin);
    if (existing) {
      if (existing.status === "connected") throw new ValidationError("account", "this GitHub account is already connected", "duplicate");
      // The app is already registered but not installed (or was uninstalled): resume at the install page, no second app.
      const state = await this.mintState(input.tenantId, input.bindingId, { purpose: "install", accountLogin: existing.accountLogin, accountType: existing.accountType, connectionId: existing.id });
      return { step: "install", installUrl: installUrl(existing.appSlug, state) };
    }
    const state = await this.mintState(input.tenantId, input.bindingId, { purpose: "manifest", accountLogin: input.accountLogin, accountType: input.accountType });
    const manifest = buildManifest({ accountLogin: input.accountLogin, publicBaseUrl: this.deps.publicBaseUrl, apiPath: this.deps.apiPath });
    return { step: "register", postUrl: registerUrl(input.accountType, input.accountLogin, state), manifest: JSON.stringify(manifest), state };
  }

  async completeManifest(input: Parameters<GithubConnectionAdmin["completeManifest"]>[0]): Promise<{ installUrl: string }> {
    const state = await this.deps.store.consumeState(input.tenantId, hashState(input.state), input.bindingId, "manifest", this.now());
    if (!state) throw new ValidationError("state", "is invalid, expired or already used");
    if (typeof input.code !== "string" || input.code.length === 0 || input.code.length > 200) throw new ValidationError("code", "is invalid");

    const app = await this.deps.api.convertManifest(input.code);
    // The post URL named one account; an app registered under another is not what this admin asked for.
    if (app.ownerLogin.toLowerCase() !== state.accountLogin.toLowerCase()) throw new ValidationError("account", "does not match the account the app was registered under");

    const id = randomUUID();
    const sealedPrivateKey = await this.deps.protector.seal(app.pem, { tenantId: input.tenantId, recordId: id, kind: "github_app_private_key" });
    const sealedClientSecret = await this.deps.protector.seal(app.clientSecret, { tenantId: input.tenantId, recordId: id, kind: "github_app_client_secret" });
    const connection = await this.deps.store.create({
      id,
      tenantId: input.tenantId,
      accountLogin: state.accountLogin,
      accountType: state.accountType,
      appId: app.appId,
      appSlug: app.slug,
      clientId: app.clientId,
      sealedPrivateKey,
      sealedClientSecret,
    });
    const installState = await this.mintState(input.tenantId, input.bindingId, { purpose: "install", accountLogin: connection.accountLogin, accountType: connection.accountType, connectionId: id });
    return { installUrl: installUrl(connection.appSlug, installState) };
  }

  async completeInstall(input: Parameters<GithubConnectionAdmin["completeInstall"]>[0]): Promise<GithubConnection> {
    const state = await this.deps.store.consumeState(input.tenantId, hashState(input.state), input.bindingId, "install", this.now());
    if (!state?.connectionId) throw new ValidationError("state", "is invalid, expired or already used");
    if (!Number.isSafeInteger(input.installationId) || input.installationId <= 0) throw new ValidationError("installation_id", "is invalid");
    if (typeof input.code !== "string" || input.code.length === 0 || input.code.length > 200) throw new ValidationError("code", "is invalid");

    const ids = await this.deps.store.getAppIds(input.tenantId, state.connectionId);
    const sealed = await this.deps.store.getSealedClientSecret(input.tenantId, state.connectionId);
    if (!ids || !sealed) throw new ValidationError("state", "is invalid, expired or already used");
    const clientSecret = await this.deps.protector.open(sealed, { tenantId: input.tenantId, recordId: state.connectionId, kind: "github_app_client_secret" });

    // Ownership proof: the `installation_id` on the setup URL can be forged, so ask GitHub which installations of THIS app the
    // installing user can reach. The user token is a local; it is not stored, logged or returned.
    const userToken = await this.deps.api.exchangeUserCode(ids.clientId, clientSecret, input.code);
    const reachable = await this.deps.api.listUserInstallationIds(userToken);
    if (!reachable.includes(input.installationId)) throw new ValidationError("installation_id", "does not belong to the account that is signed in");

    return this.deps.store.bindInstallation(input.tenantId, state.connectionId, input.installationId);
  }

  list(tenantId: string): Promise<readonly GithubConnection[]> {
    return this.deps.store.list(tenantId);
  }

  /** Deletes this connection's sealed key and client secret; other connections are untouched. Idempotent. */
  disconnect(tenantId: string, connectionId: string): Promise<void> {
    return this.deps.store.delete(tenantId, connectionId);
  }

  async listRepositories(tenantId: string, connectionId: string): Promise<readonly GithubRepoSummary[]> {
    const connection = await this.deps.store.get(tenantId, connectionId);
    if (!connection) throw new ValidationError("connectionId", "is not a connection of this tenant");
    return this.deps.api.listInstallationRepos(await this.deps.tokens.mint(tenantId, connectionId));
  }
}
