/* eslint-disable no-unused-vars -- Codacy runs ESLint without TS type info: false positives on parameter names in signatures and type-aware rules; repo typecheck is authoritative */
// The agent_note_key credential adapter (spec-agent-notes.md R6/R7/R9/R9b/D8/D14).
// Same skeleton as WebhookTokenResolver (store lookup -> TenantResolver gate ->
// Principal) plus expiry, the display name, a bounded rejection counter, and
// the OAuth resolver's fire-and-forget last_used_at touch. All failures are
// the same `unauthenticated` outcome (no oracle between unknown/revoked/expired).
// There is deliberately no user-status check here (rule 11): revoke-all on user
// removal (R9a) and expiry are the controls.

import type { TenantResolver } from "@knowhow/tenancy";

import { AGENT_KEY_PREFIX, type AgentKeyStore } from "../domain/agent-key-store.js";
import type { Credential } from "../domain/credential.js";
import { hashAgentKey } from "../domain/hash-token.js";
import type { IdentityResolver } from "../domain/identity-resolver.js";
import type { Principal } from "../domain/principal.js";
import type { Counter } from "./metrics-counter.js";
import { isTenantUsable } from "./tenant-usability-gate.js";

/** Assignable to `Resolved`; carries the key's display name beside the Principal (D14). */
export type AgentKeyResolved =
  | { ok: true; principal: Principal; displayName: string }
  | { ok: false; reason: "unauthenticated" | "tenant_unusable" };

export class AgentKeyResolver implements IdentityResolver {
  constructor(
    private readonly store: AgentKeyStore,
    // eslint-disable-next-line no-unused-vars -- Codacy false positive (no type info / TS parameter property); repo typecheck is authoritative
    private readonly tenantResolver: TenantResolver,
    /** `agent_key_rejected_total{reason=expired|revoked|unknown}` */
    private readonly rejected: Counter,
    private readonly now: () => number = Date.now,
    /** `agent_key_resolved_total{memory_write}`: the denominator for the rejection ratio. */
    private readonly resolved?: Counter,
  ) {}

  /** `found` is set only when (the stored record has no key id; the owning user identifies it)  a stored record matched; the unknown case is counted, never logged (attacker-controlled, would flood). */
  private reject(reason: "expired" | "revoked" | "unknown", found?: { tenantId: string; userId: string }): AgentKeyResolved {
    this.rejected.add(1, { reason });
    if (found) console.warn("identity.agent_key_rejected", { reason, tenantId: found.tenantId, userId: found.userId });
    return { ok: false, reason: "unauthenticated" };
  }

  async resolve(credential: Credential): Promise<AgentKeyResolved> {
    if (credential.kind !== "agent_note_key") {
      return { ok: false, reason: "unauthenticated" };
    }
    // Cheap kind-isolation guard: other credential kinds never carry this prefix.
    if (!credential.token.startsWith(AGENT_KEY_PREFIX)) {
      return this.reject("unknown");
    }

    const keyHash = hashAgentKey(credential.token);
    const record = await this.store.findByKeyHash(keyHash);
    if (!record) {
      return this.reject("unknown");
    }
    if (record.status !== "active") {
      return this.reject("revoked", record);
    }
    if (Date.parse(record.expiresAt) <= this.now()) {
      return this.reject("expired", record);
    }
    if (!(await isTenantUsable(this.tenantResolver, record.tenantId))) {
      return { ok: false, reason: "tenant_unusable" };
    }

    // Fire-and-forget, as in OAuthResolver: a failed touch never changes the outcome.
    void this.store.touchLastUsed({ tenantId: record.tenantId, keyHash }).catch((err: unknown) => {
      console.warn("identity: agent key last_used_at best-effort write failed", { err: String(err) });
    });

    this.resolved?.add(1, { memory_write: String(record.memoryWrite) });
    return {
      ok: true,
      principal: {
        tenantId: record.tenantId,
        accessLevel: "public",
        subject: `user:${record.userId}`,
        memberId: record.userId,
        memoryWrite: record.memoryWrite,
        displayName: record.displayName,
      },
      displayName: record.displayName,
    };
  }
}
