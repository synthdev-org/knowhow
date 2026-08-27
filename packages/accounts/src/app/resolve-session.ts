// accounts/app's session-resolution use case — the missing piece
// spec-accounts.md's authorization model presupposes ("resolved from their
// Session -> User lookup, never caller-claimed"). Every other mutating use
// case's `actingRole`/`tenantId` input is expected to come from calling this
// first; this is the authorization-RESOLUTION layer, the other use cases are
// the authorization-CHECK layer (spec-accounts.md "Authorization model").

import type { Clock } from "../domain/clock.js";
import { hashOpaqueToken } from "../domain/hash-token.js";
import type { Role } from "../domain/role.js";
import type { SessionStore } from "../domain/session-store.js";

export interface ResolveSessionDeps {
  sessionStore: SessionStore;
  clock: Clock;
}

export interface ResolveSessionInput {
  token: string;
}

export type ResolveSessionResult =
  | { ok: true; userId: string; tenantId: string; role: Role; sessionId: string }
  | { ok: false; reason: "unauthenticated" };

const UNAUTHENTICATED: ResolveSessionResult = { ok: false, reason: "unauthenticated" };

export class ResolveSession {
  constructor(private readonly deps: ResolveSessionDeps) {}

  async execute(input: ResolveSessionInput): Promise<ResolveSessionResult> {
    const tokenHash = hashOpaqueToken(input.token);
    // One round trip for the whole resolution — session + owning user's
    // role/status snapshot come back from a single SECURITY DEFINER call,
    // since this runs on EVERY authenticated management request.
    const resolved = await this.deps.sessionStore.findByTokenHashWithUser(tokenHash);

    if (!resolved) {
      return UNAUTHENTICATED;
    }

    const { session, user } = resolved;

    if (session.revokedAt || new Date(session.expiresAt) < this.deps.clock.now()) {
      return UNAUTHENTICATED;
    }

    if (user.status !== "active") {
      return UNAUTHENTICATED;
    }

    return { ok: true, userId: user.id, tenantId: user.tenantId, role: user.role, sessionId: session.id };
  }
}
