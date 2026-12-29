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
import { MEMBER_GROUP_LOOKUP_CAP, type MemberGroupLookup, type MemberGroupLookupOutcome } from "../domain/member-group-lookup.js";
import type { Principal } from "../domain/principal.js";
import type { Counter } from "./metrics-counter.js";
import { isTenantUsable } from "./tenant-usability-gate.js";

/** Assignable to `Resolved`; carries the key's display name beside the Principal (D14). */
export type AgentKeyResolved =
  | { ok: true; principal: Principal; displayName: string }
  | { ok: false; reason: "unauthenticated" | "tenant_unusable" };

const GROUP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_GROUP_LOOKUP_TIMEOUT_MS = 250;

export interface AgentKeyGroupOptions {
  lookup: MemberGroupLookup;
  /** `memory_group_lookup_total{outcome}`. */
  counter?: Counter;
  timeoutMs?: number;
  /** `memory_group_lookup_duration_seconds`: every lookup, whatever its outcome. */
  duration?: { record(seconds: number, attributes?: Record<string, string>): void };
}

const WARN_EVERY_MS = 60_000;

/** An array within the cap whose every entry is a uuid string; anything else is untrusted and rejected. */
function wellFormedGroupIds(raced: unknown): raced is readonly string[] {
  return Array.isArray(raced) && raced.length <= MEMBER_GROUP_LOOKUP_CAP && raced.every((id) => typeof id === "string" && GROUP_ID.test(id));
}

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
    /** plan-memory-groups.md D1: omitted = no principal ever carries groups (every read is org + own private only). */
    private readonly groups?: AgentKeyGroupOptions,
  ) {}

  private readonly lastWarnAt = new Map<string, number>();

  /** `identity.group_lookup_failed`, at most once per minute per outcome per process; tenant + outcome + error class only. */
  private warnLookupFailed(tenantId: string, outcome: MemberGroupLookupOutcome, errorClass: string): void {
    const at = this.now();
    const last = this.lastWarnAt.get(outcome);
    if (last !== undefined && at - last < WARN_EVERY_MS) return;
    this.lastWarnAt.set(outcome, at);
    console.warn("identity.group_lookup_failed", { tenantId, outcome, error_class: errorClass });
  }

  /** Live group ids for one member. Fail closed: a throw, a timeout, a malformed id or an over-cap answer is `[]` (narrows, never widens). */
  private async groupIdsFor(tenantId: string, userId: string): Promise<readonly string[] | undefined> {
    if (this.groups === undefined) return undefined;
    const { lookup, counter, duration, timeoutMs = DEFAULT_GROUP_LOOKUP_TIMEOUT_MS } = this.groups;
    const started = performance.now();
    const count = (outcome: MemberGroupLookupOutcome, errorClass?: string): void => {
      counter?.add(1, { outcome });
      duration?.record((performance.now() - started) / 1000);
      if (errorClass !== undefined) this.warnLookupFailed(tenantId, outcome, errorClass);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = Symbol("timeout");
      const raced = await Promise.race([
        lookup.groupIdsFor(tenantId, userId),
        new Promise<typeof timedOut>((resolve) => {
          timer = setTimeout(() => {
            resolve(timedOut);
          }, timeoutMs);
        }),
      ]);
      if (raced === timedOut) {
        count("timeout", "timeout");
        return [];
      }
      if (!wellFormedGroupIds(raced)) {
        count("invalid", "invalid");
        return [];
      }
      const ids = [...new Set(raced.map((id) => id.toLowerCase()))].sort();
      count(ids.length === 0 ? "empty" : "ok");
      return ids;
    } catch (err) {
      count("error", err instanceof Error ? err.name : "unknown");
      return [];
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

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
    const groupIds = await this.groupIdsFor(record.tenantId, record.userId);
    return {
      ok: true,
      principal: {
        tenantId: record.tenantId,
        accessLevel: "public",
        subject: `user:${record.userId}`,
        memberId: record.userId,
        memoryWrite: record.memoryWrite,
        ...(groupIds !== undefined && { groupIds }),
        displayName: record.displayName,
      },
      displayName: record.displayName,
    };
  }
}
