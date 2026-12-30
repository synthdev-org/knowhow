export type * from "./sso-provider.js";
export type * from "./group-directory.js";
export type * from "./audit-export.js";

/** Bumped on any breaking change to the plugin handshake; the host refuses a plugin that reports another value. */
export const SSO_PLUGIN_API_VERSION = 1 as const;
