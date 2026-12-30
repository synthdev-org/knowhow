// Loads the optional SSO plugin (docs/adr/0009-tier1-plugin-loading-mechanism.md). The plugin is trusted in-process code:
// the only protection is that the operator's env var names it. No name means the no-op default and no import is attempted.
// A named plugin that cannot load, fails the handshake or fails to initialise aborts boot.
import { withTimeout } from "@knowhow/timeouts";
import { SSO_PLUGIN_API_VERSION, type SsoPlugin, type SsoPluginDeps, type SsoPluginModule } from "@knowhow/tier1-ports";

import type { SsoPluginConfig } from "../config/sso-plugin.config.js";

export interface LoadedSsoPlugin {
  /** null means no plugin is configured: the caller wires the no-op default. */
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- Codacy cannot resolve the cross-package type, so it reads it as any
  plugin: SsoPlugin | null;
  migrations: readonly { name: string; sql: string }[];
  /** null when no plugin is configured. */
  manifest: { name: string; version: string } | null;
}

const LOGIN_METHODS = ["resolveLoginMethod", "completeLogin", "linkIdentity", "abandonLogin", "isSsoEnforced", "isSsoConfigured", "isDomainClaimedByOtherTenant"];
const ADMIN_METHODS = ["configure", "update", "getConfig", "disable"];
const DIRECTORY_METHODS = ["listUserGroups"];
const AUDIT_SINK_METHODS = ["record"];
const AUDIT_ADMIN_METHODS = ["list", "getSiem", "putSiem", "deleteSiem", "testSiem", "getRetention", "putRetention", "status"];

// guardSso binds every method, so a missing one would otherwise surface as an opaque TypeError after boot is under way.
const hasMethods = (port: unknown, names: readonly string[]): boolean =>
  typeof port === "object" && port !== null && names.every((n) => typeof Reflect.get(port, n) === "function");

// Boot step, so a plugin factory that never settles must not hang the server silently (architecture rule 12).
const INIT_TIMEOUT_MS = 30_000;

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// A variable specifier keeps tsc and esbuild from resolving it at build time; the bare name goes through the normal resolver.
// eslint-disable-next-line no-unsanitized/method, no-unused-vars -- the operator-named, regex-validated package name is the whole point of this seam; `specifier` is a type-position parameter name
const defaultImport = (specifier: string): Promise<unknown> => import(specifier);

/** Returns why the module fails the handshake, or null when it is acceptable. */
function checkHandshake(m: Partial<SsoPluginModule>, name: string): string | null {
  if (m.pluginApiVersion !== SSO_PLUGIN_API_VERSION) {
    return `sso-plugin: ${name} reports pluginApiVersion ${String(m.pluginApiVersion)}, host requires ${SSO_PLUGIN_API_VERSION}`;
  }
  if (typeof m.createSsoPlugin !== "function") return `sso-plugin: ${name} does not export createSsoPlugin`;
  if (typeof m.manifest?.name !== "string" || typeof m.manifest.version !== "string") return `sso-plugin: ${name} has no valid manifest`;
  if (!Array.isArray(m.migrations)) return `sso-plugin: ${name} does not export a migrations array`;
  if (!m.migrations.every((x) => x !== null && typeof x === "object" && typeof x.name === "string" && typeof x.sql === "string")) {
    return `sso-plugin: ${name} exports malformed migrations`;
  }
  return null;
}

/** Returns why the created plugin is unusable, or null when it is acceptable. */
function checkPlugin(plugin: SsoPlugin, name: string): string | null {
  if (plugin === null || typeof plugin !== "object" || !hasMethods(plugin.login, LOGIN_METHODS) || !hasMethods(plugin.admin, ADMIN_METHODS)) {
    return `sso-plugin: ${name} createSsoPlugin did not return { login, admin } with every port method`;
  }
  if (plugin.purgeExpiredAttempts !== undefined && typeof plugin.purgeExpiredAttempts !== "function") {
    return `sso-plugin: ${name} purgeExpiredAttempts is not a function`;
  }
  if (plugin.directory !== undefined && !hasMethods(plugin.directory, DIRECTORY_METHODS)) {
    return `sso-plugin: ${name} directory port lacks listUserGroups`;
  }
  const audit = plugin.audit;
  if (audit !== undefined && (audit === null || typeof audit !== "object" || !hasMethods(audit.sink, AUDIT_SINK_METHODS) || !hasMethods(audit.admin, AUDIT_ADMIN_METHODS) || typeof audit.tick !== "function")) {
    return `sso-plugin: ${name} audit facet needs sink.record, every admin method and tick`;
  }
  return null;
}

export async function loadSsoPlugin(
  config: Pick<SsoPluginConfig, "pluginName">,
  deps: SsoPluginDeps,
  // eslint-disable-next-line no-unused-vars -- parameter name in a function type
  importModule: (specifier: string) => Promise<unknown> = defaultImport,
): Promise<LoadedSsoPlugin> {
  const name = config.pluginName;
  if (name === null) {
    deps.counter("load", { outcome: "none" });
    return { plugin: null, migrations: [], manifest: null };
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

  if (mod === null || typeof mod !== "object") throw fail("handshake", `sso-plugin: ${name} does not export a module object`);
  const m = mod as Partial<SsoPluginModule>;
  const handshakeError = checkHandshake(m, name);
  if (handshakeError !== null) throw fail("handshake", handshakeError);
  // checkHandshake proved every field present.
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- Partial to full: Codacy cannot resolve the cross-package type
  const { migrations, manifest, createSsoPlugin } = m as SsoPluginModule;

  let plugin: SsoPlugin;
  try {
    plugin = await withTimeout(Promise.resolve(createSsoPlugin(deps)), INIT_TIMEOUT_MS, "createSsoPlugin");
  } catch (e) {
    throw fail("init", `sso-plugin: ${name} failed to initialise: ${reason(e)}`);
  }
  const pluginError = checkPlugin(plugin, name);
  if (pluginError !== null) throw fail("init", pluginError);

  deps.log.info("sso-plugin: loaded", { name: manifest.name, version: manifest.version, apiVersion: SSO_PLUGIN_API_VERSION });
  deps.counter("load", { outcome: "loaded" });
  return { plugin, migrations, manifest: { name: manifest.name, version: manifest.version } };
}
