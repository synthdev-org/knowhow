// lexlegis law (plan-agent-memory.md Phase 2 law HL7): the shared-memory feature is inert with its flags off.
//  - config: AGENT_NOTES_PRIVATE_ENABLED / AGENT_NOTES_MCP_WRITE_ENABLED are on only for the literal "true", whatever else the
//    environment holds ("1", "TRUE", " true", "yes", ...), and independent of each other and of AGENT_NOTES_ENABLED;
//  - registry: with no MemoryWritePort bound (what the composition root does with the MCP flag off) none of the four memory
//    tools is registered, whatever the principal's memoryWrite capability says (a capability has no effect with flags off);
//  - private flag off: remember never produces a private note, for any requested visibility; and rolling the flag back never
//    publishes an existing private note (a rewrite keeps the stored visibility), while an explicit share is the only way to org.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import { Readable } from "node:stream";
import { afterAll, expect } from "vitest";

import { loadAgentNotesConfig } from "../apps/server/src/config/agent-notes.config.ts";
import { RememberNote } from "../packages/agent-notes/src/app/remember-note.ts";
import { composeAgentNotesExpiryScheduler } from "../apps/server/src/agent-notes-runtime/compose-agent-notes.ts";
import { createAccountsServer } from "../packages/accounts/src/adapters/http/accounts-http-server.ts";
import { buildDeps } from "../packages/accounts/src/adapters/http/http-test-support.ts";
import { composeObservationsScheduler } from "../apps/server/src/agent-notes-runtime/compose-observations.ts";
import { composeMemoryCosting } from "../apps/server/src/agent-notes-runtime/compose-memory-costing.ts";
import { toonEncoder } from "../packages/mcp-server/src/index.ts";
import { registerTools } from "../packages/mcp-server/src/adapters/http/tool-registrations.ts";
import { AUTHORS, NotesWorld, TENANT } from "./support/agent-notes-world.ts";

const VALUES: Array<string | undefined> = [undefined, "true", "TRUE", "True", "1", "yes", " true", "true ", "false", "", "on"];
const ME = AUTHORS[0]!;
// Liveness: the expiry-scheduler action must have exercised BOTH the idle (flag off) and the running (both flags on) arm.
const expiry = { idle: 0, running: 0 };
// Same for the observations scheduler: idle (some flag off, or an invalid combination refused at boot) and running (all three on).
const observations = { idle: 0, running: 0, refused: 0 };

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

  private remember(privateEnabled: boolean) {
    return new RememberNote({ pusher: this.w, catalog: this.w, inbox: this.w, privateEnabled });
  }

  actions() {
    return [
      action("config", { a: Gen.int(0, VALUES.length - 1), b: Gen.int(0, VALUES.length - 1), c: Gen.int(0, VALUES.length - 1) }, async ({ a, b, c }) => {
        const env = { ...(VALUES[a] !== undefined && { AGENT_NOTES_PRIVATE_ENABLED: VALUES[a] }), ...(VALUES[b] !== undefined && { AGENT_NOTES_MCP_WRITE_ENABLED: VALUES[b] }), ...(VALUES[c] !== undefined && { AGENT_NOTES_ENABLED: VALUES[c] }) } as NodeJS.ProcessEnv;
        if (VALUES[b] === "true" && VALUES[a] !== "true") {
          // The one forbidden combination: memory tools without private-by-default would publish org-wide.
          try {
            loadAgentNotesConfig(env);
            this.problems.push(`mcp write without private flag loaded for ${JSON.stringify(env)}`);
          } catch {
            // expected: fails closed
          }
          return;
        }
        const cfg = loadAgentNotesConfig(env);
        if (cfg.privateEnabled !== (VALUES[a] === "true") || cfg.mcpWriteEnabled !== (VALUES[b] === "true") || cfg.enabled !== (VALUES[c] === "true")) this.problems.push(`flags parsed wrongly for ${JSON.stringify(env)}`);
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
      // Observations job (Phase 5): built and started only with AGENT_NOTES_ENABLED + OBSERVATIONS_ADMIN_ENABLED + OBSERVATIONS_JOB_ENABLED
      // all literally "true". Otherwise nothing is constructed, no timer starts, no tenant list is read, no model or ingest is touched. With all
      // three on but the tenant's own `observationsEnabled` off (the default), a tick still touches no model, no corpus and no ingest.
      action("observations_scheduler", { a0: Gen.int(0, VALUES.length - 1), b0: Gen.int(0, VALUES.length - 1), c0: Gen.int(0, VALUES.length - 1), all: Gen.bool() }, async ({ a0, b0, c0, all }) => {
        const [a, b, c] = all ? [1, 1, 1] : [a0, b0, c0]; // VALUES[1] is "true": the running arm is hit on purpose, not by luck
        const env = { ...(VALUES[a] !== undefined && { AGENT_NOTES_ENABLED: VALUES[a] }), ...(VALUES[b] !== undefined && { OBSERVATIONS_ADMIN_ENABLED: VALUES[b] }), ...(VALUES[c] !== undefined && { OBSERVATIONS_JOB_ENABLED: VALUES[c] }) } as NodeJS.ProcessEnv;
        const on = VALUES[a] === "true" && VALUES[b] === "true" && VALUES[c] === "true";
        const invalid = (VALUES[b] === "true" && VALUES[a] !== "true") || (VALUES[c] === "true" && !on);
        let config;
        try {
          config = loadAgentNotesConfig(env);
        } catch {
          observations.refused++;
          if (!invalid) this.problems.push(`valid observation flags refused: ${JSON.stringify(env)}`);
          return;
        }
        if (invalid) return void this.problems.push(`an invalid observation flag combination loaded: ${JSON.stringify(env)}`);
        const trap = new Proxy({}, { get: () => { throw new Error("touched"); } }) as never;
        let timers = 0;
        let listed = 0;
        let recorded = 0;
        const store = { get: async () => ({ observationsEnabled: false, clusterSizeCap: 20, minIntervalMinutes: 60, llmConcurrency: 2, lastRunAt: null, spendLimitMicroUsd: null, period: "daily", perRunTokenCap: null, alertPct: null, modelTier: "indexing", groupingModelTier: null, beliefModelTier: null }) } as never;
        const scheduler = composeObservationsScheduler({ config, costing: on ? { store, runRecorder: { recordRun: async () => void recorded++ }, budgetGuard: { checkBeforeCall: async () => ({ kind: "go" }) as never } } : undefined, corpusReader: trap, beliefLookup: trap, ingest: trap, models: { general: trap, indexing: trap }, instruments: { run: () => undefined, duration: () => undefined, observationsTick: () => undefined, observationsTickError: () => undefined, observationsLastTick: () => undefined } as never, listActiveTenantIds: async () => (listed++, [TENANT]), logger: { info: () => undefined, warn: () => undefined }, scheduleTick: () => (timers++, { cancel: () => undefined }) });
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
      action("registry", { cap: Gen.choice<boolean | undefined>([true, false, undefined]) }, async ({ cap }) => {
        const names: string[] = [];
        const server = { registerTool: (n: string) => void names.push(n), registerResource: () => undefined };
        const deps = { search: {}, getRef: {}, getRelated: {}, identityResolver: {}, compactFactContextEnabled: false, toonEncodingEnabled: true, toonEncoder };
        registerTools(server as never, deps as never, { tenantId: TENANT, accessLevel: "public", memberId: ME, displayName: "d", ...(cap !== undefined && { memoryWrite: cap }) } as never);
        const memory = names.filter((n) => /remember|share|forget|memories/.test(n));
        if (memory.length > 0) this.problems.push(`memory tools registered without a port: ${memory}`);
        if (names.length < 3) this.problems.push("read tools vanished");
      }),
      // Costing flag off: the root passes no tenantSettings, so nothing resolver-shaped is consulted and no tenant expiry is stamped.
      action("no_tenant_resolver", {}, async () => {
        const before = this.events.length;
        const r = await this.remember(false).execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "d", key: `t-${before}`, payload: { title: "t", body: "b" } });
        const ev = this.events[before] as { expiresAt?: string } | undefined;
        if (!r.ok || ev?.expiresAt !== undefined) this.problems.push("tenant ttl stamped without a resolver");
      }),
      // OBSERVATIONS_ADMIN_ENABLED off: the accounts server has no memoryCosting group, so all three routes 404 (any role, any
      // method), and the composition root builds nothing (so the settings table is never touched).
      action("costing_routes_off", { i: Gen.int(0, 2), role: Gen.choice<"admin" | "member">(["admin", "member"]) }, async ({ i, role }) => {
        const [method, url] = [["GET", "/api/accounts/memory-costing"], ["PUT", "/api/accounts/memory-costing"], ["GET", "/api/accounts/memory-costing/spend"]][i]!;
        const resolveSession = { execute: async () => ({ ok: true, userId: "u", tenantId: TENANT, role, sessionId: "s" }) };
        const { server } = createAccountsServer(buildDeps({ resolveSession: resolveSession as never }));
        const status = await new Promise<number>((resolve) => {
          const res = { writeHead: (s: number) => (resolve(s), res), setHeader: () => res, end: () => res, write: () => true, on: () => res, once: () => res, emit: () => true } as never;
          const req = Object.assign(Readable.from([Buffer.from("{}")]), { url, method, headers: { cookie: "knowhow_session=tok" }, socket: { remoteAddress: "203.0.113.1" } });
          (server.listeners("request")[0] as (a: unknown, b: unknown) => void)(req, res);
        });
        if (status !== 404) this.problems.push(`${method} ${url} answered ${status} with the flag off`);
        const composed = composeMemoryCosting({ config: { observationsAdminEnabled: false, expiryEnabled: true }, pools: {} as never, tenantResolver: {} as never, usageQuery: {} as never, usageSummary: {} as never, meter: {} as never });
        if (composed !== undefined) this.problems.push("composeMemoryCosting built something with the flag off");
      }),
      action("flag_off_write", { vis: Gen.choice<"org" | "private" | undefined>(["org", "private", undefined]) }, async ({ vis }) => {
        const r = await this.remember(false).execute({ tenantId: TENANT, authorUuid: ME, authorDisplayName: "d", key: `k-${this.events.length}`, payload: { title: "t", body: "b" }, ...(vis && { visibility: vis }) });
        if (!r.ok || r.value.visibility !== "org" || this.events.at(-1)?.visibility !== "org") this.problems.push(`flag off produced a ${this.events.at(-1)?.visibility ?? "failed"} note for requested ${String(vis)}`);
      }),
      action("rollback", { rewrite: Gen.int(1, 3) }, async ({ rewrite }) => {
        const key = "rolled-back";
        const input = { tenantId: TENANT, authorUuid: ME, authorDisplayName: "d", key, payload: { title: "t", body: "b" } };
        await this.remember(true).execute(input); // flag on: private
        this.w.pending.forEach((_e, id) => this.w.drain(id));
        for (let i = 0; i < rewrite; i++) {
          await this.remember(false).execute({ ...input, payload: { title: `t${i}`, body: "b" } }); // flag rolled back
          this.w.pending.forEach((_e, id) => this.w.drain(id));
        }
        const v = this.events.at(-1)?.visibility;
        if (v !== "private") this.problems.push(`rolling the flag back published a private note (${String(v)})`);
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
  if (observations.idle + observations.running + observations.refused > 0) {
    expect(observations.idle).toBeGreaterThan(0);
    expect(observations.running).toBeGreaterThan(0);
    expect(observations.refused).toBeGreaterThan(0);
  }
});
