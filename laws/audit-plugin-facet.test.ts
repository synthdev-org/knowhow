// lexlegis law (low level): the boot-time check of the plugin's audit facet (docs/tenant-guides/audit-export.md: "the loader checks the facet by method name
// and refuses to boot when it is present but incomplete"). The REAL loadSsoPlugin runs over a fake module whose audit facet is built piece by piece:
// absent, null, not an object, or an object whose sink, each of the eight admin methods, and tick are a function, missing, or something else.
// Properties:
//  - with no facet the plugin loads and `audit` stays undefined (an older plugin keeps working);
//  - with a facet the plugin loads iff the sink has `record`, the admin port has every one of the eight methods, and `tick` is a function, whatever else is on it;
//  - a facet that loads reaches the host as the very object the plugin made (not wrapped, not copied), and a refused one aborts boot with the audit message
//    and never counts as loaded;
//  - a secret in the plugin's own configuration never reaches the log of a refusal.
import { action, Gen, Law, type C } from "@quodlex/lexlegis";
import { lawTest } from "@quodlex/lexlegis/vitest";
import type { SsoPluginDeps } from "@knowhow/tier1-ports";

import { loadSsoPlugin } from "../apps/server/src/bootstrap/sso-plugin.ts";

const ADMIN = ["list", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"];
const fns = (...names: string[]) => Object.fromEntries(names.map((n) => [n, async () => ({})]));
const BASE = {
  login: fns("resolveLoginMethod", "completeLogin", "linkIdentity", "abandonLogin", "isSsoEnforced", "isSsoConfigured", "isDomainClaimedByOtherTenant"),
  admin: fns("configure", "update", "getConfig", "disable"),
};
type Piece = "fn" | "missing" | "string" | "null" | "object";
const PIECES: Piece[] = ["fn", "fn", "fn", "missing", "string", "null", "object"];
const piece = (p: Piece): unknown => (p === "fn" ? async () => ({}) : p === "string" ? "record" : p === "null" ? null : p === "object" ? {} : undefined);

class AuditPluginFacetLaw extends Law {
  violations: string[] = [];
  given() { this.violations = []; }

  actions() {
    return [
      action(
        "load",
        { shape: Gen.choice(["absent", "absent", "null", "string", "array", "facet", "facet", "facet", "facet"] as const), sink: Gen.choice(["object", "object", "object", "null", "missing", "string"] as const), record: Gen.choice(PIECES), tick: Gen.choice(PIECES), which: Gen.int(0, ADMIN.length - 1), broken: Gen.choice(PIECES), allBroken: Gen.bool(), extra: Gen.bool() },
        async (i) => {
          const logs: string[] = [];
          const counters: string[] = [];
          const log = (m: string, f?: Record<string, unknown>) => void logs.push(JSON.stringify([m, f]));
          const deps: SsoPluginDeps = {
            db: { connect: async () => { throw new Error("unused"); } }, isAllowedHost: async () => true, env: { KNOWHOW_SSO_ENCRYPTION_KEY: "PLANTED-SECRET-KEY" }, now: () => new Date(0),
            log: { info: log, warn: log, error: log }, counter: (n, l) => void counters.push(JSON.stringify([n, l])),
          } as SsoPluginDeps;
          const admin: Record<string, unknown> = Object.fromEntries(ADMIN.map((n) => [n, async () => ({})]));
          const brokenName = ADMIN[i.which]!;
          for (const n of i.allBroken ? ADMIN : [brokenName]) { const v = piece(i.broken); if (v === undefined) delete admin[n]; else admin[n] = v; }
          const sink: unknown = i.sink === "object" ? (() => { const s: Record<string, unknown> = {}; const v = piece(i.record); if (v !== undefined) s.record = v; return s; })() : i.sink === "null" ? null : i.sink === "string" ? "sink" : undefined;
          const tick = piece(i.tick);
          const facetObject: Record<string, unknown> = { ...(sink !== undefined && { sink }), admin, ...(tick !== undefined && { tick }), ...(i.extra && { surprise: 1 }) };
          const audit: unknown = i.shape === "absent" ? undefined : i.shape === "null" ? null : i.shape === "string" ? "audit" : i.shape === "array" ? [] : facetObject;
          const plugin = { ...BASE, ...(audit !== undefined && { audit }) };
          const mod = { pluginApiVersion: 1, manifest: { name: "@x/p", version: "1.0.0" }, migrations: [], createSsoPlugin: async () => plugin };
          const okFn = (v: unknown) => typeof v === "function";
          const validFacet =
            i.shape === "absent" ||
            (i.shape === "facet" && i.sink === "object" && okFn(piece(i.record)) && okFn(tick) && ADMIN.every((n) => okFn(admin[n])));
          const label = JSON.stringify({ shape: i.shape, sink: i.sink, record: i.record, tick: i.tick, broken: i.broken, which: brokenName, all: i.allBroken });
          let loaded: Awaited<ReturnType<typeof loadSsoPlugin>> | undefined;
          let error: unknown;
          try { loaded = await loadSsoPlugin({ pluginName: "@x/p" }, deps, async () => mod); } catch (e) { error = e; }
          if (validFacet) {
            if (error !== undefined) this.violations.push(`${label}: refused a complete facet: ${String(error)}`);
            else if (loaded?.plugin !== plugin) this.violations.push(`${label}: the loaded plugin is not the object the plugin made`);
            else if (loaded.plugin.audit !== audit) this.violations.push(`${label}: the audit facet was wrapped or replaced`);
            if (!counters.includes(JSON.stringify(["load", { outcome: "loaded" }]))) this.violations.push(`${label}: a loaded plugin was not counted as loaded`);
          } else {
            if (error === undefined) this.violations.push(`${label}: booted with an incomplete facet`);
            else if (!String((error as Error).message).includes("audit facet")) this.violations.push(`${label}: refused with ${String((error as Error).message)}`);
            if (counters.includes(JSON.stringify(["load", { outcome: "loaded" }]))) this.violations.push(`${label}: a refused plugin was counted as loaded`);
          }
          if (logs.join().includes("PLANTED-SECRET-KEY")) this.violations.push(`${label}: a secret reached the log`);
        },
      ),
    ];
  }

  check(c: C) {
    c.verify(this.violations.length === 0, this.violations.slice(0, 4).join("; "));
  }
}

lawTest(() => new AuditPluginFacetLaw());
