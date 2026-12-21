// RewrapSecrets (plan-project-onboarding.md Phase 7A): re-seals every stored secret that is not under the target
// protector's current key. The same job moves secrets into a vault later: `from` opens (by each row's keyId), `to` seals.
// Safe to interrupt and to re-run: each row is replaced only if it still holds what was read, so a crash leaves every row
// openable (either the old or the new seal), and a second run finds nothing left to do.

import type { SealedSecretStore, SecretProtector } from "../domain/secrets.js";

export interface RewrapSecretsDeps {
  readonly store: SealedSecretStore;
  readonly from: Pick<SecretProtector, "open">;
  readonly to: Pick<SecretProtector, "seal" | "currentKeyId">;
}

export interface RewrapResult {
  readonly rewrapped: number;
  readonly alreadyCurrent: number;
  /** Rows that could not be opened or lost a race; they are left untouched and still open with their old key. */
  readonly failed: number;
}

export class RewrapSecrets {
  constructor(private readonly deps: RewrapSecretsDeps) {}

  async execute(tenantIds: readonly string[]): Promise<RewrapResult> {
    let rewrapped = 0;
    let alreadyCurrent = 0;
    let failed = 0;
    for (const tenantId of tenantIds) {
      for (const row of await this.deps.store.list(tenantId)) {
        if (row.sealed.keyId === this.deps.to.currentKeyId()) {
          alreadyCurrent++;
          continue;
        }
        try {
          const context = { tenantId, recordId: row.recordId, kind: row.kind };
          const next = await this.deps.to.seal(await this.deps.from.open(row.sealed, context), context);
          if (await this.deps.store.replace(tenantId, row, row.sealed, next)) rewrapped++;
          else failed++;
        } catch {
          failed++;
        }
      }
    }
    return { rewrapped, alreadyCurrent, failed };
  }
}
