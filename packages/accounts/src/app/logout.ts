// accounts/app's logout use case. Thin wrapper over SessionStore.revoke,
// which is itself idempotent (architecture rule 12) — logging out an
// already-revoked/unknown session never throws.

import type { SessionStore } from "../domain/session-store.js";

export interface LogoutDeps {
  sessionStore: SessionStore;
}

export interface LogoutInput {
  tenantId: string;
  sessionId: string;
}

export class Logout {
  constructor(private readonly deps: LogoutDeps) {}

  async execute(input: LogoutInput): Promise<void> {
    await this.deps.sessionStore.revoke(input.tenantId, input.sessionId);
  }
}
