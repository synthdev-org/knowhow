// lexlegis law (plan-agent-memory.md Phase 2 law HL7): the shared-memory feature is inert with its remaining flags off.
// (The private-notes and observations flags were removed on 2026-12-28, owner decision: those features are always on; the
// per-tenant `observationsEnabled` setting, default off, is the beliefs job's opt-in.)
//  - config: AGENT_NOTES_MCP_WRITE_ENABLED / AGENT_NOTES_ENABLED are on only for the literal "true", whatever else the
//    environment holds ("1", "TRUE", " true", "yes", ...), and independent of each other;
//  - registry: with no MemoryWritePort bound (what the composition root does with the MCP flag off) none of the four memory
//    tools is registered, whatever the principal's memoryWrite capability says (a capability has no effect with flags off);
//  - observations job: with AGENT_NOTES_ENABLED off nothing is built; with it on but the tenant's own setting off, a tick
//    touches no model, corpus or ingest and records no run.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { Readable } from "node:stream";
import { afterAll, expect } from "vitest";

import { loadAgentNotesConfig } from "../apps/server/src/config/agent-notes.config.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { composeAgentNotesExpiryScheduler } from "../apps/server/src/agent-notes-runtime/compose-agent-notes.ts";
import { createAccountsServer } from "../packages/accounts/src/adapters/http/accounts-http-server.ts";
import { buildDeps } from "../packages/accounts/src/adapters/http/http-test-support.ts";
import { createMemberGroups } from "../apps/server/src/agent-notes-runtime/member-groups.ts";
import { composeGroupReconcileScheduler } from "../apps/server/src/agent-notes-runtime/compose-agent-notes.ts";
import { composeObservationsScheduler } from "../apps/server/src/agent-notes-runtime/compose-observations.ts";
import { toonEncoder } from "../packages/mcp-server/src/index.ts";
import { registerTools } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const VALUES: Array<string | undefined> = [undefined, "true", "TRUE", "True", "1", "yes", " true", "true ", "false", "", "on"];
const ME = AUTHORS[0]!;
// Liveness: the expiry-scheduler action must have exercised BOTH the idle (flag off) and the running (both flags on) arm.
const expiry = { idle: 0, running: 0 };
// Same for the observations scheduler: idle (listener flag off) and running (on).
const observations = { idle: 0, running: 0 };
const reconcile = { idle: 0, running: 0 };

class MemoryFlagsOffLaw extends Law {
  problems: string[] = [];
  w = new NotesWorld();
  events: Array<{ visibility?: string; type: string }> = [];

  given() {
    this.problems = [];
    this.w = new NotesWorld();
    this.events = [];
    const orig = this.w.push.bind(this.w);
    this.w.push = async (t, e) => (this.events.push(e as never), orig(t, e));
  }

  private remember() {
    return new RememberNote({ pusher: this.w, catalog: this.w, inbox: this.w });
  }

  actions() {
    return [
      action("config", { b: Gen.int(0, VALUES.length - 1), c: Gen.int(0, VALUES.length - 1) }, async ({ b, c }) => {
        const env = { ...(VALUES[b] !== undefined && { AGENT_NOTES_MCP_WRITE_ENABLED: VALUES[b] }), ...(VALUES[c] !== undefined && { AGENT_NOTES_ENABLED: VALUES[c] }) } as NodeJS.ProcessEnv;
        const cfg = loadAgentNotesConfig(env);
        if (cfg.mcpWriteEnabled !== (VALUES[b] === "true") || cfg.enabled !== (VALUES[c] === "true")) this.problems.push(`flags parsed wrongly for ${JSON.stringify(env)}`);
      }),
      // Expiry flag off (or listener flag off): no scheduler is built, no timer is scheduled, nothing is deleted.
      action("expiry_flag_off", { a: Gen.int(0, VALUES.length - 1), b: Gen.int(0, VALUES.length - 1) }, async ({ a, b }) => {
        const env = { ...(VALUES[a] !== undefined && { AGENT_NOTES_ENABLED: VALUES[a] }), ...(VALUES[b] !== undefined && { AGENT_NOTES_EXPIRY_ENABLED: VALUES[b] }) } as NodeJS.ProcessEnv;
        const config = loadAgentNotesConfig(env);
        let timers = 0;
        const scheduler = composeAgentNotesExpiryScheduler({ config, ingest: { execute: async (e: never) => void this.events.push(e) } as never, inboxStatus: this.w as never, documentCatalog: this.w as never, metrics: {} as never, listActiveTenantIds: async () => [TENANT], scheduleTick: () => (timers++, { cancel: () => undefined }) });
        scheduler?.start();
        const on = VALUES[a] === "true" && VALUES[b] === "true";
        expiry[on ? "running" : "idle"]++;
        if ((scheduler !== undefined) !== on) this.problems.push(`scheduler built=${scheduler !== undefined} for ${JSON.stringify(env)}`);
        if (!on && (timers !== 0 || this.events.some((e) => e.type === "delete"))) this.problems.push(`flag off scheduled ${timers} timers / deleted for ${JSON.stringify(env)}`);
      }),
      // Observations job (Phase 5): built and started only with AGENT_NOTES_ENABLED literally "true". Otherwise nothing is constructed, no timer
      // starts, no tenant list is read, no model or ingest is touched. With it on but the tenant's own `observationsEnabled` off (the default),
      // a tick still touches no model, no corpus and no ingest.
      action("observations_scheduler", { a0: Gen.int(0, VALUES.length - 1), all: Gen.bool() }, async ({ a0, all }) => {
        const a = all ? 1 : a0; // VALUES[1] is "true": the running arm is hit on purpose, not by luck
        const env = { ...(VALUES[a] !== undefined && { AGENT_NOTES_ENABLED: VALUES[a] }) } as NodeJS.ProcessEnv;
        const on = VALUES[a] === "true";
        const config = loadAgentNotesConfig(env);
        const trap = new Proxy({}, { get: () => { throw new Error("touched"); } }) as never;
        let timers = 0;
        let listed = 0;
        let recorded = 0;
        const store = { get: async () => ({ observationsEnabled: false, clusterSizeCap: 20, minIntervalMinutes: 60, llmConcurrency: 2, lastRunAt: null, spendLimitMicroUsd: null, period: "daily", perRunTokenCap: null, alertPct: null, modelTier: "indexing", groupingModelTier: null, beliefModelTier: null }) } as never;
        const scheduler = composeObservationsScheduler({ config, costing: { store, runRecorder: { recordRun: async () => void recorded++ }, budgetGuard: { checkBeforeCall: async () => ({ kind: "go" }) as never } }, corpusReader: trap, beliefLookup: trap, ingest: trap, models: { general: trap, indexing: trap }, instruments: { run: () => undefined, duration: () => undefined, observationsTick: () => undefined, observationsTickError: () => undefined, observationsLastTick: () => undefined } as never, listActiveTenantIds: async () => (listed++, [TENANT]), logger: { info: () => undefined, warn: () => undefined }, scheduleTick: () => (timers++, { cancel: () => undefined }) });
        observations[on ? "running" : "idle"]++;
        if ((scheduler !== undefined) !== on) return void this.problems.push(`observations scheduler built=${scheduler !== undefined} for ${JSON.stringify(env)}`);
        scheduler?.start();
        if (!on) {
          if (timers !== 0 || listed !== 0) this.problems.push(`observations flag off scheduled ${timers} timers / listed ${listed} tenants for ${JSON.stringify(env)}`);
          return;
        }
        if (timers !== 1) this.problems.push(`running scheduler started ${timers} timers`);
        await scheduler!.tick(); // the tenant's own switch is off: skipped before any corpus, model or ingest access (all traps)
        if (listed !== 1 || recorded !== 0) this.problems.push(`tick with the tenant switch off listed ${listed} tenants and recorded ${recorded} runs`);
        scheduler!.stop();
      }),
      // Groups flag (G3): the reconcile scheduler is built only with BOTH flags literally "true"; off means no timer, no tenant list, no catalog read.
      action("group_reconcile_flag", { a: Gen.int(0, VALUES.length - 1), g: Gen.int(0, VALUES.length - 1), both: Gen.bool() }, async ({ a, g, both }) => {
        const ai = both ? 1 : a;
        const gi = both ? 1 : g;
        const env = { ...(VALUES[ai] !== undefined && { AGENT_NOTES_ENABLED: VALUES[ai] }), ...(VALUES[gi] !== undefined && { AGENT_NOTES_GROUPS_ENABLED: VALUES[gi] }) } as NodeJS.ProcessEnv;
        const config = loadAgentNotesConfig(env);
        const on = VALUES[ai] === "true" && VALUES[gi] === "true";
        if (config.groupsEnabled !== (VALUES[gi] === "true")) this.problems.push(`groups flag parsed wrongly for ${JSON.stringify(env)}`);
        let timers = 0;
        let listed = 0;
        const trap = new Proxy({}, { get: () => { throw new Error("touched"); } }) as never;
        const scheduler = composeGroupReconcileScheduler({ config, ingest: trap, inboxStatus: trap, documentCatalog: trap, groupMembership: trap, groupDirectory: trap, metrics: { run: () => undefined, reverted: () => undefined, tick: () => undefined }, listActiveTenantIds: async () => (listed++, [TENANT]), scheduleTick: () => (timers++, { cancel: () => undefined }) } as never);
        reconcile[on ? "running" : "idle"]++;
        if ((scheduler !== undefined) !== on) return void this.problems.push(`group reconcile scheduler built=${scheduler !== undefined} for ${JSON.stringify(env)}`);
        scheduler?.start();
        if (!on && (timers !== 0 || listed !== 0)) this.problems.push(`groups off scheduled ${timers} timers / listed ${listed} tenants for ${JSON.stringify(env)}`);
        scheduler?.stop();
      }),
      // The membership bridge with groups off never reads accounts and reports no groups, no live group, and not a member.
      action("group_bridge_off", {}, async () => {
        const trap = { execute: async () => { throw new Error("accounts touched with groups off"); } };
        const m = createMemberGroups(trap as never, false, { memberGroups: trap as never, existingGroupIds: trap as never });
        const [ids, of, existing, member] = await Promise.all([m.groupIdsFor(TENANT, ME), m.groupsOf(TENANT, ME), m.existing(TENANT, ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"]), m.isMember(TENANT, ME, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")]).catch((e: unknown) => [String(e), [], new Set<string>(), false] as const);
        if (typeof ids === "string" || ids.length !== 0 || of.length !== 0 || existing.size !== 0 || member) this.problems.push("the groups-off bridge reported groups, a live group or membership");
      }),
      // Tool surface with a port bound but groups OFF: a group argument or visibility is refused by the schema, and no description mentions groups.
      action("tools_groups_off", {}, async () => {
        const cfgs = new Map<string, { description?: string; inputSchema?: { safeParse(v: unknown): { success: boolean } } | Record<string, { safeParse(v: unknown): { success: boolean } }> }>();
        const server = { registerTool: (n: string, cfg: never) => void cfgs.set(n, cfg), registerResource: () => undefined };
        const deps = { search: {}, getRef: {}, getRelated: {}, identityResolver: {}, compactFactContextEnabled: false, toonEncodingEnabled: true, toonEncoder, memoryWrite: { remember: async () => ({}), share: async () => ({}), unshare: async () => ({}), forget: async () => ({}), forgetAll: async () => ({}), list: async () => ({}) } };
        registerTools(server as never, deps as never, { tenantId: TENANT, accessLevel: "public", memberId: ME, displayName: "d", memoryWrite: true } as never);
        for (const n of ["knowhow_remember", "knowhow_share", "knowhow_my_memories"]) {
          const cfg = cfgs.get(n);
          if (!cfg) { this.problems.push(`${n} not registered`); continue; }
          if (/group/i.test(cfg.description ?? "")) this.problems.push(`${n} mentions groups with the flag off`);
        }
        const parse = (n: string, v: unknown) => { const s = cfgs.get(n)!.inputSchema as { safeParse?: (x: unknown) => { success: boolean } }; return s.safeParse ? s.safeParse(v).success : false; };
        if (parse("knowhow_share", { key: "k0", visibility: "group", group: "g" }) || parse("knowhow_share", { key: "k0", group: "g" })) this.problems.push("share accepted a group with the flag off");
        if (parse("knowhow_remember", { key: "k0", title: "t", body: "b", visibility: "group", group: "g" })) this.problems.push("remember accepted a group with the flag off");
      }),
      action("registry", { cap: Gen.choice<boolean | undefined>([true, false, undefined]) }, async ({ cap }) => {
        const names: string[] = [];
        const server = { registerTool: (n: string) => void names.push(n), registerResource: () => undefined };
        const deps = { search: {}, getRef: {}, getRelated: {}, identityResolver: {}, compactFactContextEnabled: false, toonEncodingEnabled: true, toonEncoder };
        registerTools(server as never, deps as never, { tenantId: TENANT, accessLevel: "public", memberId: ME, displayName: "d", ...(cap !== undefined && { memoryWrite: cap }) } as never);
        const memory = names.filter((n) => /remember|share|forget|memories/.test(n));
        if (memory.length > 0) this.problems.push(`memory tools registered without a port: ${memory}`);
        if (names.length < 3) this.problems.push("read tools vanished");
      }),
      // No tenantSettings wired (an accounts-less embedding): nothing resolver-shaped is consulted and no tenant expiry is stamped.
      action("no_tenant_resolver", {}, async () => {
        const before = this.events.length;
        const r = await this.remember().execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "d", key: `t-${before}`, payload: { title: "t", body: "b" } });
        const ev = this.events[before] as { expiresAt?: string } | undefined;
        if (!r.ok || ev?.expiresAt !== undefined) this.problems.push("tenant ttl stamped without a resolver");
      }),
      // An accounts server built without the memoryCosting group (the group is optional at the package level): all three routes 404 (any role, any method).
      action("costing_routes_off", { i: Gen.int(0, 2), role: Gen.choice<"admin" | "member">(["admin", "member"]) }, async ({ i, role }) => {
        const [method, url] = [["GET", "/api/accounts/memory-costing"], ["PUT", "/api/accounts/memory-costing"], ["GET", "/api/accounts/memory-costing/spend"]][i]!;
        const resolveSession = { execute: async () => ({ ok: true, userId: "u", tenantId: TENANT, role, sessionId: "s" }) };
        const { server } = createAccountsServer(buildDeps({ resolveSession: resolveSession as never }));
        const status = await new Promise<number>((resolve) => {
          const res = { writeHead: (s: number) => (resolve(s), res), setHeader: () => res, end: () => res, write: () => true, on: () => res, once: () => res, emit: () => true } as never;
          const req = Object.assign(Readable.from([Buffer.from("{}")]), { url, method, headers: { cookie: "knowhow_session=tok" }, socket: { remoteAddress: "203.0.113.1" } });
          (server.listeners("request")[0] as (a: unknown, b: unknown) => void)(req, res);
        });
        if (status !== 404) this.problems.push(`${method} ${url} answered ${status} without the memoryCosting group`);
      }),
    ];
  }

  check(c: C) {
    c.verify(this.problems.length === 0, this.problems.slice(0, 3).join(" | "));
  }
}

lawTest(() => new MemoryFlagsOffLaw());

afterAll(() => {
  // Skipped when a --law filter kept this law from running.
  if (expiry.idle + expiry.running > 0) {
    expect(expiry.idle).toBeGreaterThan(0);
    expect(expiry.running).toBeGreaterThan(0);
  }
  if (reconcile.idle + reconcile.running > 0) {
    expect(reconcile.idle).toBeGreaterThan(0);
    expect(reconcile.running).toBeGreaterThan(0);
  }
  if (observations.idle + observations.running > 0) {
    expect(observations.idle).toBeGreaterThan(0);
    expect(observations.running).toBeGreaterThan(0);
  }
});
