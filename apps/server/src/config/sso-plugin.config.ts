// Config namespace: KNOWHOW_SSO_* only (architecture rule 13). The plugin owns the rest of the namespace
// (KNOWHOW_SSO_ENCRYPTION_KEY and friends); the host reads exactly the three names below.
//
// KNOWHOW_SSO_PLUGIN is the kill switch and the only way a plugin loads: unset means no import is ever attempted.
// The value is a bare npm package name. Paths, URLs and schemes are rejected so the operator can never name a file.

export interface SsoPluginConfig {
  /** KNOWHOW_SSO_PLUGIN: bare npm package name, or null for the no-op default. */
  readonly pluginName: string | null;
  /** KNOWHOW_SSO_REDIRECT_BASE_URL: origin the IdP redirects back to. Required when a plugin is named. Never has a trailing slash. */
  readonly redirectBaseUrl: string | null;
  /** KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK: only the literal "true" lets the plugin reach private-address IdPs (for example an in-network Keycloak). Default off. */
  readonly allowPrivateNetwork: boolean;
}

const NAME_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;

/** A bare npm package name, optionally scoped (`@scope/name`). Split rather than one nested-optional regex, which is ReDoS-prone. */
function isPackageName(raw: string): boolean {
  const parts = raw.startsWith("@") ? raw.slice(1).split("/") : [raw];
  return parts.length === (raw.startsWith("@") ? 2 : 1) && parts.every((p) => NAME_SEGMENT.test(p));
}

export function loadSsoPluginConfig(env: Readonly<Record<string, string | undefined>> = process.env): SsoPluginConfig {
  const rawName = env.KNOWHOW_SSO_PLUGIN?.trim() ?? "";
  const rawBase = env.KNOWHOW_SSO_REDIRECT_BASE_URL?.trim() ?? "";
  const allowPrivateNetwork = env.KNOWHOW_SSO_ALLOW_PRIVATE_NETWORK?.trim() === "true";
  // No plugin named: the base URL is unused, so a malformed value must not abort boot.
  if (rawName === "") return { pluginName: null, redirectBaseUrl: null, allowPrivateNetwork };

  // Reject path-like and scheme-like values explicitly; the regex alone would let "a..b" through.
  if (!isPackageName(rawName) || rawName.includes("..") || rawName.includes(":")) {
    throw new Error("KNOWHOW_SSO_PLUGIN must be a bare npm package name (for example @knowhow/enterprise)");
  }
  if (rawBase === "") throw new Error("KNOWHOW_SSO_REDIRECT_BASE_URL is required when KNOWHOW_SSO_PLUGIN is set");
  return { pluginName: rawName, redirectBaseUrl: parseBase(rawBase), allowPrivateNetwork };
}

function isSecureOrLoopback(url: URL): boolean {
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return url.protocol === "https:" || (url.protocol === "http:" && loopback);
}

function parseBase(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("KNOWHOW_SSO_REDIRECT_BASE_URL must be an absolute URL");
  }
  if (!isSecureOrLoopback(url)) {
    throw new Error("KNOWHOW_SSO_REDIRECT_BASE_URL must use https (http is allowed for loopback only)");
  }
  if (url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") {
    throw new Error("KNOWHOW_SSO_REDIRECT_BASE_URL must not carry a query, fragment or credentials");
  }
  return url.href.replace(/\/+$/, "");
}

const LEGACY_SSO_ENV = ["ACCOUNTS_SSO_ENABLED", "ACCOUNTS_OIDC_ENCRYPTION_KEY", "ACCOUNTS_OIDC_REDIRECT_BASE_URL", "ACCOUNTS_OIDC_ALLOW_PRIVATE_NETWORK"] as const;

/** Names of the removed built-in SSO settings that are still set. ACCOUNTS_SSO_ENABLED=false is the old opt-out, so it is not a leftover. */
export function legacySsoEnvNames(env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  return LEGACY_SSO_ENV.filter((name) => {
    const raw: unknown = Reflect.get(env, name);
    const value = typeof raw === "string" ? raw.trim() : "";
    return value !== "" && !(name === "ACCOUNTS_SSO_ENABLED" && value.toLowerCase() === "false");
  });
}
