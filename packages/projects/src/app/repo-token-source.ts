// What the repo mirror authenticates a fetch with (Phase 7C). Resolves a GitHub source to a short-lived token: an
// installation token narrowed to the repo (`auth: "app"`) or the opened pasted token (`auth: "pat"`). The value is returned
// to the one caller and never stored, cached or logged.

import { InstallationRevokedError, type RepoTokenSource } from "../domain/github.js";
import type { ProjectStore } from "../domain/ports.js";
import type { SecretProtector } from "../domain/secrets.js";
import type { GithubTokenService } from "./github-token-service.js";

export interface ProjectRepoTokenSourceDeps {
  readonly tokens: Pick<GithubTokenService, "mint">;
  readonly store: Pick<ProjectStore, "getSourceSecret">;
  readonly protector: Pick<SecretProtector, "open">;
}

export class ProjectRepoTokenSource implements RepoTokenSource {
  constructor(private readonly deps: ProjectRepoTokenSourceDeps) {}

  async tokenFor(source: { tenantId: string; sourceId: string; config: Readonly<Record<string, unknown>> }): Promise<string> {
    const { config } = source;
    if (config.auth === "pat") {
      const sealed = await this.deps.store.getSourceSecret(source.tenantId, source.sourceId);
      if (!sealed) throw new InstallationRevokedError();
      return this.deps.protector.open(sealed, { tenantId: source.tenantId, recordId: source.sourceId, kind: "github_pat" });
    }
    if (typeof config.connectionId !== "string" || typeof config.name !== "string") throw new InstallationRevokedError();
    return this.deps.tokens.mint(source.tenantId, config.connectionId, config.name);
  }
}
