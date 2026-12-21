// What a connector's per-call resolver reads a project source's credential with (Phase 8). The AAD context is built here
// from the source's type, so no caller rebuilds a `SecretContext`. The plaintext goes to the one caller, never stored,
// cached or logged. A source type without a credential kind, or without a stored secret, is "cannot open".

import type { SourceCredentialOpener, ProjectStore } from "../domain/ports.js";
import { SOURCE_SECRET_KIND, SecretOpenError, type SecretProtector } from "../domain/secrets.js";

export interface ProjectSourceCredentialOpenerDeps {
  readonly store: Pick<ProjectStore, "getSourceSecret">;
  readonly protector: Pick<SecretProtector, "open">;
}

export class ProjectSourceCredentialOpener implements SourceCredentialOpener {
  constructor(private readonly deps: ProjectSourceCredentialOpenerDeps) {}

  async open(source: { tenantId: string; id: string; source: string }): Promise<string> {
    const kind = SOURCE_SECRET_KIND[source.source];
    if (!kind) throw new Error(`source type "${source.source}" has no credential kind`);
    const sealed = await this.deps.store.getSourceSecret(source.tenantId, source.id);
    if (!sealed) throw new SecretOpenError(kind);
    return this.deps.protector.open(sealed, { tenantId: source.tenantId, recordId: source.id, kind });
  }
}
