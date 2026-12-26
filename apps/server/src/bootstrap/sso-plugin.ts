// Loads the optional SSO plugin (docs/adr/0009-tier1-plugin-loading-mechanism.md). The plugin is trusted in-process code:
// the only protection is that the operator's env var names it. No name means the no-op default and no import is attempted.
// A named plugin that cannot load, fails the handshake or fails to initialise aborts boot.
import { withTimeout } from "@knowhow/timeouts";
import { SSO_PLUGIN_API_VERSION, type SsoPlugin, type SsoPluginDeps, type SsoPluginModule } from "@knowhow/tier1-ports";

import type { SsoPluginConfig } from "../config/sso-plugin.config.js";

export interface LoadedSsoPlugin {
  /** null means no plugin is configured: the caller wires the no-op default. */
  plugin: SsoPlugin | null;
  migrations: SsoPluginModule["migrations"];
}

const LOGIN_METHODS = ["resolveLoginMethod", "completeLogin", "linkIdentity", "abandonLogin", "isSsoEnforced", "isSsoConfigured", "isDomainClaimedByOtherTenant"];
const ADMIN_METHODS = ["configure", "update", "getConfig", "disable"];

// guardSso binds every method, so a missing one would otherwise surface as an opaque TypeError after boot is under way.
const hasMethods = (port: unknown, names: readonly string[]): boolean =>
  typeof port === "object" && port !== null && names.every((n) => typeof (port as Record<string, unknown>)[n] === "function");

// Boot step, so a plugin factory that never settles must not hang the server silently (architecture rule 12).
const INIT_TIMEOUT_MS = 30_000;

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// A variable specifier keeps tsc and esbuild from resolving it at build time; the bare name goes through the normal resolver.
const defaultImport = (specifier: string): Promise<unknown> => import(specifier);

export async function loadSsoPlugin(
  config: Pick<SsoPluginConfig, "pluginName">,
  deps: SsoPluginDeps,
  importModule: (specifier: string) => Promise<unknown> = defaultImport,
): Promise<LoadedSsoPlugin> {
  const name = config.pluginName;
  if (name === null) {
    deps.counter("sso_plugin_load_total", { outcome: "none" });
    return { plugin: null, migrations: [] };
  }

  // Boot aborts on any failure here, so a counter would never be scraped: a structured log naming the stage is what an operator can act on.
  const fail = (stage: "import" | "handshake" | "init", message: string): Error => {
    deps.log.error("sso-plugin: load failed", { name, stage, reason: message });
    return new Error(message);
  };

  let mod: unknown;
  try {
    mod = await importModule(name);
  } catch (e) {
    throw fail("import", `sso-plugin: cannot load ${name}: ${reason(e)}`);
  }

  const m = mod as Partial<SsoPluginModule> | null | undefined;
  if (m === null || typeof m !== "object") throw fail("handshake", `sso-plugin: ${name} does not export a module object`);
  if (m.pluginApiVersion !== SSO_PLUGIN_API_VERSION) {
    throw fail("handshake", `sso-plugin: ${name} reports pluginApiVersion ${String(m.pluginApiVersion)}, host requires ${SSO_PLUGIN_API_VERSION}`);
  }
  if (typeof m.createSsoPlugin !== "function") throw fail("handshake", `sso-plugin: ${name} does not export createSsoPlugin`);
  if (typeof m.manifest?.name !== "string" || typeof m.manifest.version !== "string") throw fail("handshake", `sso-plugin: ${name} has no valid manifest`);
  if (!Array.isArray(m.migrations)) throw fail("handshake", `sso-plugin: ${name} does not export a migrations array`);
  const migrations = m.migrations;
  if (!migrations.every((x) => x !== null && typeof x === "object" && typeof x.name === "string" && typeof x.sql === "string")) {
    throw fail("handshake", `sso-plugin: ${name} exports malformed migrations`);
  }

  let plugin: SsoPlugin;
  try {
    plugin = await withTimeout(Promise.resolve(m.createSsoPlugin(deps)), INIT_TIMEOUT_MS, "createSsoPlugin");
  } catch (e) {
    throw fail("init", `sso-plugin: ${name} failed to initialise: ${reason(e)}`);
  }
  if (plugin === null || typeof plugin !== "object" || !hasMethods(plugin.login, LOGIN_METHODS) || !hasMethods(plugin.admin, ADMIN_METHODS)) {
    throw fail("init", `sso-plugin: ${name} createSsoPlugin did not return { login, admin } with every port method`);
  }
  if (plugin.purgeExpiredAttempts !== undefined && typeof plugin.purgeExpiredAttempts !== "function") {
    throw fail("init", `sso-plugin: ${name} purgeExpiredAttempts is not a function`);
  }

  deps.log.info("sso-plugin: loaded", { name: m.manifest.name, version: m.manifest.version, apiVersion: m.pluginApiVersion });
  deps.counter("sso_plugin_load_total", { outcome: "loaded" });
  return { plugin, migrations };
}
