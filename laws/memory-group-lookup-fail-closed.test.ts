// lexlegis law (plan-memory-groups.md G3, G2-review finding b): the REAL membership-lookup path fails CLOSED. The real composition-root bridge
// (`createMemberGroups`) sits under the real `AgentKeyResolver`; the read underneath is made to throw, hang past the timeout, return a malformed
// id, a non-array, or more than the cap. In every failure mode the resolved principal carries NO groups, the QueryContext built from it carries
// no `viewerGroups`, and the SQL parameter (`viewerGroupsParam`) is empty, so a failing accounts read can only narrow a read to org + own private,
// never widen it. A healthy read yields exactly the sorted, lower-cased live ids, and the counter records the right closed outcome. The flag-off
// bridge never calls the read at all. Revocation is per request: a member removed between two requests is not in the second principal.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { afterAll, expect } from "vitest";

import { createMemberGroups } from "../apps/server/src/agent-notes-runtime/member-groups.ts";
import { viewerGroupsParam } from "../packages/indexing/src/adapters/postgres/viewer-filter.ts";
import { AgentKeyResolver } from "../packages/identity/src/app/agent-key-resolver.ts";
import { MEMBER_GROUP_LOOKUP_CAP } from "../packages/identity/src/domain/member-group-lookup.ts";
import { buildQueryContext } from "../packages/mcp-server/src/domain/query-context.ts";
import type { TenantResolver } from "../packages/tenancy/src/index.ts";

const TENANT = "11111111-1111-1111-1111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const G1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const G2 = "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB";
const tenants: TenantResolver = { resolve: async () => ({ ok: true, dbTarget: null }) };
const noop = { add: () => {} };

type Mode = "ok" | "empty" | "throw" | "hang" | "malformed" | "not_array" | "over_cap";
const MODES: Mode[] = ["ok", "empty", "throw", "hang", "malformed", "not_array", "over_cap"];
const WANT: Record<Mode, string> = { ok: "ok", empty: "empty", throw: "error", hang: "timeout", malformed: "error", not_array: "error", over_cap: "error" };
const seen = new Set<Mode>();

class GroupLookupFailClosedLaw extends Law {
  problems: string[] = [];
  given() {
    this.problems = [];
  }
  actions() {
    return [
      action("resolve", { mode: Gen.choice(MODES), enabled: Gen.bool() }, async ({ mode, enabled }) => {
        seen.add(mode);
        let reads = 0;
        const read = {
          execute: async (): Promise<readonly string[]> => {
            reads++;
            if (mode === "throw") throw new Error("accounts db down");
            if (mode === "hang") return new Promise<never>(() => undefined);
            if (mode === "malformed") return [G1, "not-a-uuid"];
            if (mode === "not_array") return "oops" as never;
            if (mode === "over_cap") return Array.from({ length: MEMBER_GROUP_LOOKUP_CAP + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
            return mode === "empty" ? [] : [G2, G1];
          },
        };
        const outcomes: string[] = [];
        const resolver = new AgentKeyResolver(
          { findByKeyHash: async () => ({ tenantId: TENANT, userId: USER, displayName: "A", status: "active", expiresAt: "2999-01-01T00:00:00.000Z", memoryWrite: true }), touchLastUsed: async () => undefined },
          tenants,
          noop,
          () => Date.now(),
          undefined,
          { lookup: createMemberGroups(read, enabled), counter: { add: (_n: number, a?: Record<string, unknown>) => void outcomes.push(String(a?.outcome)) } as never, timeoutMs: 20 },
        );
        const r = await resolver.resolve({ kind: "agent_note_key", token: "knk_abc" });
        if (!r.ok) return void this.problems.push(`${mode}: the credential itself did not resolve (a lookup failure must never fail the request)`);
        const groups = r.principal.groupIds ?? [];
        const ctx = buildQueryContext({ tenantId: r.principal.tenantId, accessLevel: r.principal.accessLevel, memberId: r.principal.memberId, groupIds: r.principal.groupIds, displayName: "A", memoryWrite: true } as never, undefined);
        const param = viewerGroupsParam(ctx.viewer, ctx.viewerGroups ?? []);
        if (!enabled) {
          if (reads !== 0) this.problems.push(`${mode}: groups off but the accounts read ran ${reads}x`);
          if (groups.length !== 0 || param.length !== 0) this.problems.push(`${mode}: groups off but the principal carries groups`);
          return;
        }
        const want = mode === "ok" ? [G1, G2.toLowerCase()] : [];
        if (JSON.stringify(groups) !== JSON.stringify(want)) this.problems.push(`${mode}: principal groups ${JSON.stringify(groups)}, want ${JSON.stringify(want)}`);
        if (JSON.stringify(ctx.viewerGroups) !== JSON.stringify(want)) this.problems.push(`${mode}: QueryContext viewerGroups ${JSON.stringify(ctx.viewerGroups)}, want ${JSON.stringify(want)}`);
        if (JSON.stringify(param) !== JSON.stringify(want)) this.problems.push(`${mode}: SQL parameter ${JSON.stringify(param)}, want ${JSON.stringify(want)}`);
        if (outcomes.length !== 1 || outcomes[0] !== WANT[mode]) this.problems.push(`${mode}: lookup counter ${JSON.stringify(outcomes)}, want [${WANT[mode]}]`);
      }),
      action("revokedBetweenRequests", { remove: Gen.bool() }, async ({ remove }) => {
        let live: string[] = [G1];
        const resolver = new AgentKeyResolver(
          { findByKeyHash: async () => ({ tenantId: TENANT, userId: USER, displayName: "A", status: "active", expiresAt: "2999-01-01T00:00:00.000Z", memoryWrite: true }), touchLastUsed: async () => undefined },
          tenants,
          noop,
          () => Date.now(),
          undefined,
          { lookup: createMemberGroups({ execute: async () => live }, true) },
        );
        const first = await resolver.resolve({ kind: "agent_note_key", token: "knk_abc" });
        if (remove) live = [];
        const second = await resolver.resolve({ kind: "agent_note_key", token: "knk_abc" });
        if (!first.ok || !second.ok) return void this.problems.push("revocation: a credential did not resolve");
        if (JSON.stringify(first.principal.groupIds) !== JSON.stringify([G1])) this.problems.push("revocation: first request lost its group");
        if (remove && (second.principal.groupIds?.length ?? 0) !== 0) this.problems.push("revocation: a removed member still carried the group on the next request (a cache would be a revocation delay)");
        if (!remove && JSON.stringify(second.principal.groupIds) !== JSON.stringify([G1])) this.problems.push("revocation: an unchanged membership changed");
      }),
    ];
  }
  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 4).join(" | "));
  }
}

lawTest(() => new GroupLookupFailClosedLaw());

afterAll(() => {
  // Skipped when a --law filter kept this law from running: otherwise every failure mode must have been exercised.
  if (seen.size > 0) for (const m of MODES) expect(seen.has(m), `failure mode ${m} never ran`).toBe(true);
});
