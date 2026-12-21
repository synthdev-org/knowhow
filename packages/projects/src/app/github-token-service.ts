// Per-fetch installation tokens (Phase 7B): one token narrowed to a single repo with `contents: read`, kept in memory for
// the call that asked, never stored or logged. The App JWT is signed through the `AppJwtSigner` port, so the private key
// can stay in a vault.

import {
  InstallationRevokedError,
  NOOP_GITHUB_METRICS,
  type GithubApi,
  type GithubConnectionStore,
  type GithubMetrics,
} from "../domain/github.js";
import type { AppJwtSigner } from "../domain/secrets.js";

export interface GithubTokenServiceDeps {
  readonly store: Pick<GithubConnectionStore, "get" | "getAppIds" | "markRevoked">;
  readonly signer: AppJwtSigner;
  readonly api: Pick<GithubApi, "createInstallationToken">;
  readonly metrics?: GithubMetrics;
  readonly now?: () => number;
}

const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 9 * 60;

export class GithubTokenService {
  constructor(private readonly deps: GithubTokenServiceDeps) {}

  /** `repoName` (the repo only, no owner) narrows the token; omit for a repo listing. */
  async mint(tenantId: string, connectionId: string, repoName?: string): Promise<string> {
    const metrics = this.deps.metrics ?? NOOP_GITHUB_METRICS;
    try {
      const connection = await this.deps.store.get(tenantId, connectionId);
      const ids = await this.deps.store.getAppIds(tenantId, connectionId);
      if (!connection || !ids || connection.status === "pending" || connection.installationId === undefined) throw new InstallationRevokedError();
      if (connection.status === "revoked") throw new InstallationRevokedError();
      const nowS = Math.floor((this.deps.now?.() ?? Date.now()) / 1000);
      const jwt = await this.deps.signer.sign({ tenantId, connectionId }, { iat: nowS - JWT_BACKDATE_S, exp: nowS + JWT_LIFETIME_S, iss: String(ids.appId) });
      const { token } = await this.deps.api.createInstallationToken(jwt, connection.installationId, repoName);
      metrics.tokenRequest("ok");
      return token;
    } catch (error) {
      if (error instanceof InstallationRevokedError) {
        metrics.tokenRequest("revoked");
        await this.deps.store.markRevoked(tenantId, connectionId).catch(() => undefined);
      } else {
        metrics.tokenRequest("error");
      }
      throw error;
    }
  }
}
